import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdirSync} from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import {Broker,type Adapters} from '../broker/coordinator.js';
import type {Takeover,Takeovers} from '../broker/recovery/takeover.js';
import {DEFAULT_CONFIG} from '../config/defaults.js';
import {claudeChild,claudeChildFile,claudeChildGeneration,type ClaudeChildRecord,type ClaudeHandoffResult} from '../hosts/claude/claude-child.js';
import type {ClaudeHandoffProbe} from '../hosts/claude/claude-handoff.js';
import {gatedWindow} from '../hosts/window-gate.js';
import {sameWindowProcess} from '../hosts/window-evidence.js';
import type {verifiedWindowProcess} from '../hosts/window-identity.js';
import {formatGlobalStatus,formatStatus} from '../integration/mcp/presentation.js';
import type {StatusProblem} from '../integration/room-copy.js';
import type {probeProcesses} from '../process/process.js';
import {atomicJson} from '../shared/files.js';
import {visibleStatusProblems} from '../shared/status-visibility.js';
import {Store} from '../storage/store.js';
import type {Peer} from '../types.js';
import {lifecycle} from './support/broker-fixture.js';
import {FakeAdapter} from './support/fake-adapter.js';
import {modelTraces} from './support/model-traces.js';
import {registration} from './support/registration.js';
import {historicalMembership} from './support/takeover-membership.js';
import {windowRequest} from './support/takeover-controller.js';
import {temporaryDirectory} from './support/temporary.js';

interface Patrol {scope:string;condition:string;age:number;asserted:boolean;enabled:boolean;reservation:string}
interface Projection {problems:StatusProblem[];status_bar:{user?:string}}
interface GlobalView extends Projection {pairs:Projection[];rooms?:Projection[];peers:{id:string;takeover_wait?:unknown}[]}


function visibility(broker:Broker,observer:Peer,id:string,scope:'quiet'|'absent'|'member'|'global',token:string|undefined,where:string,asserted=false){
  const global=broker.status() as GlobalView;
  const local=broker.status({host:observer.host,sessionId:observer.sessionId!,memberId:observer.id,callId:randomUUID()}) as Projection;
  const waits=(view:Projection)=>view.problems.filter(p=>p.member_id===id&&
    (p.code==='takeover_wait'||p.code==='detached_takeover_wait'));
  const shown=(view:Projection)=>visibleStatusProblems(waits(view)).map(p=>p.code);
  const member=scope==='member'?['takeover_wait']:[];
  assert.deepEqual(shown(global),scope==='global'?['detached_takeover_wait']:member,where);
  if(scope==='absent')assert.deepEqual(waits(global),[],where);
  assert.deepEqual([...global.pairs,...(global.rooms??[])].flatMap(shown),member,where);
  assert.deepEqual(shown(local),member,where);
  if(!asserted&&member.length&&global.problems.some(p=>p.member_id===id&&p.code==='disabled')){
    for(const view of [global,local]){
      assert.ok(!view.status_bar.user?.includes(waits(view)[0]!.zh),where);
      assert.doesNotMatch(view.status_bar.user??'',/confirm-closed|另有 1 项/,where);
    }
  }
  if(scope==='global'){
    assert.equal(global.peers.find(peer=>peer.id===id)?.takeover_wait,undefined,where);
    assert.doesNotMatch(JSON.stringify(local),/takeover_wait|confirm-closed/,where);
  }
  const command='nxbridge confirm-closed --member '+id+' --lease ';
  for(const [text,eligible,acknowledged] of [[formatGlobalStatus(global),token,asserted],
    [formatStatus(local),scope==='member'?token:undefined,scope==='member'&&asserted]] as const){
    assert.equal(text.split(command).length,eligible?2:1,where);
    if(eligible)assert.ok(text.includes(command+eligible),where);
    assert.equal(text.split('已收到你的关窗确认').length,acknowledged?2:1,where);
  }
}

for(const [name,frames] of modelTraces<Patrol>('takeoverPatrol')){

  if(frames.some(({state})=>state.reservation!=='none'))continue;
  const wrapper=frames.some(({event})=>event==='incomplete');
  test('接管巡检保留原等待的时钟和可见范围 '+name,{skip:wrapper&&process.platform==='win32'},async t=>{
    t.mock.timers.enable({apis:['Date'],now:Date.now()});
    const tmp=temporaryDirectory(),home=tmp.directory,file=path.join(home,'patrol.db');
    const config={...DEFAULT_CONFIG,implicit:'never' as const,codexHome:home,claudeHome:home,
      codexBinary:process.execPath,claudeBinary:process.execPath};
    let store=new Store(file),healthy=false,observations=0;
    const c=store.register(registration('claude','c')),x=store.register(registration('codex','x'));
    const worker=name==='oldWorker',observer=worker?x:c;
    const peer=store.updatePeer(worker?c.id:x.id,{owner:'nxbridge',state:'ready'}),{id}=peer;
    const room=frames.some(({event})=>event==='detached');
    const group=room?store.rooms.create([c.id,x.id]):store.pair(c.id,x.id);
    const endpoint=store.endpoint(id)!,controller=wrapper?(await windowRequest()).controller:{pid:31001,procStart:'启动器'};
    let entry={pid:31002,procStart:'接管入口'},launcherAlive=true;
    const record:ClaudeChildRecord={version:1,peerId:id,sessionId:peer.sessionId!,address:'旧控制地址',cwd:home,
      phase:'active',hasSession:true,updatedAt:Date.now(),worker:{pid:31003,startedAt:'旧代次',parentPid:1,name:'旧 worker'}};
    const child=claudeChildFile(home,id);
    if(worker){mkdirSync(path.dirname(child),{recursive:true});atomicJson(child,record);}
    const adapters:FakeAdapter[]=[];
    function start(){
      const codex=new FakeAdapter(),claude=new FakeAdapter();
      adapters.push(codex,claude);
      const broker=new Broker(store,config,{codex,claude} as unknown as Adapters,home);
      if(room)broker.enableRooms();
      const {takeovers}=broker as unknown as {takeovers:Takeovers};

      const probe:typeof probeProcesses=async rows=>rows.map(row=>{
        if(sameWindowProcess(row,controller)){
          observations++;
          if(wrapper)return launcherAlive?'alive':'dead';
        }
        if(wrapper&&sameWindowProcess(row,entry))return'dead';
        if(row.pid===endpoint.pid&&row.procStart===endpoint.procStart)return'alive';
        if(sameWindowProcess(row,entry)&&healthy)return'alive';
        return'unknown';
      });
      const verify:typeof verifiedWindowProcess=async(lease,host,candidate)=>
        healthy&&host===peer.host&&lease.sessionId===peer.sessionId&&sameWindowProcess(candidate,entry)?candidate:undefined;
      const system=takeovers as unknown as {probe:typeof probeProcesses;verify:typeof verifiedWindowProcess};
      t.mock.method(system,'probe',probe);
      t.mock.method(system,'verify',verify);
      if(worker){
        const service=lifecycle(broker) as unknown as {reconcileClaudeStop:(value:Takeover,probe?:ClaudeHandoffProbe)=>Promise<ClaudeHandoffResult>};
        const observe=service.reconcileClaudeStop.bind(service);
        t.mock.method(service,'reconcileClaudeStop',(value:Takeover)=>observe(value,async()=>'unknown'));
      }
      return{broker,takeovers};
    }
    let {broker,takeovers}=start();
    t.after(async()=>{await broker.stop();store.close();await tmp.cleanup();});

    const claimed=frames.some(({event})=>event==='healthy');
    const lease=worker?takeovers.beginClaude(peer,randomUUID(),controller,claudeChildGeneration(record)):
      takeovers.begin(peer,endpoint,undefined,controller,undefined,undefined,undefined,!claimed);
    if(claimed)takeovers.claim(id,lease.id,entry);
    const sweep=async()=>{
      const before=observations;
      await lifecycle(broker).observeManagedExits();
      if(!worker)assert.ok(observations>before,'停用、离房或重入后仍须巡检原租约');
    };
    const reject=(token:string)=>assert.rejects(takeovers.confirmClosed(id,token,()=>assert.fail('没有确认资格')),
      {code:'takeover_confirmation_unavailable'});
    let token:string|undefined,revoked:string|undefined,assertedSince:number|undefined,assertedAt:number|undefined;
    for(const [index,{event,state}] of frames.entries()){
      const where=name+' / '+event;
      switch(event){
        case'init':break;
        case'disabled':store.updatePeer(id,{enabled:false});break;
        case'incomplete':{
          assert.equal(await gatedWindow(process.execPath,['-e','0'],home,process.env,home,lease.id,async foreground=>{
            entry=foreground;
            await takeovers.admit(lease,{foreground,window_mode:'opaque'},()=>{});
          }),0);
          const params={peer_id:id,lease_id:lease.id,session_id:lease.sessionId,window_report:{controller,entry,outcome:'waited'}};
          assert.deepEqual(await broker.dispatch('open.return',{...params,lease_id:randomUUID()}),{returned:false});
          assert.deepEqual(await broker.dispatch('open.return',params),{returned:false,reason:'opaque'});
          assert.equal(takeovers.wait(id)?.token,undefined);
          launcherAlive=false;await sweep();break;
        }
        case'unknown':case'stopping':healthy=false;await sweep();break;
        case'almost':t.mock.timers.tick(299_999);break;
        case'tick':case'hour':{

          const age=frames[index-1]!.state.age;
          const remaining=(event==='hour'?3_600_000:300_000)-Math.max(age,0);
          if(remaining>1){
            t.mock.timers.tick(remaining-1);
            await sweep();
            assert.equal(takeovers.wait(id)?.token,undefined,where);
            const show=event==='hour'||state.asserted&&Date.now()-assertedSince!>=300_000;
            visibility(broker,observer,id,show?'member':'quiet',undefined,where+' 前一毫秒',state.asserted&&show);
          }
          t.mock.timers.tick(1);
          if(!worker||event==='hour')await sweep();
          break;
        }
        case'restart':{
          const previous=takeovers.get(id);
          await broker.stop();store.close();store=new Store(file);
          ({broker,takeovers}=start());
          assert.deepEqual(takeovers.get(id),previous,where);
          break;
        }
        case'defer':

          atomicJson(child,{...record,version:2});
          try{await assert.rejects(lifecycle(broker).returnTakeover(id,lease.id),{code:'claude_child_unverified'});}
          finally{atomicJson(child,record);}
          break;
        case'healthy':
          healthy=true;await sweep();
          if(state.asserted){
            assert.equal(takeovers.get(id)?.window?.live,true,where);
            break;
          }
          assert.ok(token,where);
          assert.ok(sameWindowProcess(takeovers.get(id)?.verifiedNative,entry),where);
          await reject(token);
          break;
        case'detached':
          revoked=token;
          store.rooms.leave(group.id,id);
          assert.equal(takeovers.wait(id)?.token,undefined,where);
          if(revoked)await reject(revoked);
          await sweep();break;
        case'settleFailed':case'repeatedFailure':{
          const fail=()=>takeovers.noteWaiting(takeovers.get(id)!,'settleFailed',Object.assign(Error('磁盘已满'),{code:'ENOSPC'}));
          if(event==='repeatedFailure'){
            fail();visibility(broker,observer,id,'absent',undefined,where+' 第二次');
          }
          fail();
          assert.equal(takeovers.wait(id)?.failures,event==='repeatedFailure'?3:1,where);
          break;
        }
        case'asserted':
          if(!state.asserted){await reject(revoked??randomUUID());break;}
          assert.ok(token,where);
          assertedSince=takeovers.wait(id)!.since;assertedAt=Date.now();
          await takeovers.confirmClosed(id,token,()=>{});
          await reject(token);
          break;
        default:assert.fail('未处理的巡检事件 '+where);
      }
      const current=takeovers.get(id),wait=takeovers.wait(id);
      assert.equal(current?.id,lease.id,where);
      assert.equal(store.peer(id).enabled!==false,state.enabled,where);
      assert.equal(store.endpoint(id)?.epoch,endpoint.epoch,where);
      assert.equal(!!store.cooperationFor(id),state.scope==='current',where);
      assert.equal(current?.assertedAt,assertedAt,where);
      assert.equal(wait?.since,state.asserted?assertedSince:state.age<0?undefined:Date.now()-state.age,where);
      if(state.asserted)assert.equal(wait?.reason,'asserted',where);
      if(worker){
        assert.equal(current?.claude?.ready,false,where);
        assert.equal(wait?.reason,state.condition==='preparing'?undefined:state.condition,where);
        assert.deepEqual(claudeChild(home,id),record,where);
      }
      token=wait?.token;
      const eligible=state.scope==='current'&&!state.asserted&&
        (state.condition==='incomplete'||state.condition==='unknown'&&state.age>=(claimed?300_000:3_600_000));
      assert.equal(!!token,eligible,where);
      assert.equal(current?.wait?.token,token,where);
      const scope=state.scope==='detached'?(state.condition==='repeatedFailure'?'global':'absent'):
        !eligible&&state.age<300_000?'quiet':'member';
      visibility(broker,observer,id,scope,token,where,state.asserted&&scope==='member');
      if(state.condition==='repeatedFailure')assert.match(formatGlobalStatus(broker.status()),/磁盘空间不足.*腾出/,where);
      if(event==='hour'&&token){

        const now=Date.now();
        t.mock.timers.setTime(now-1);
        try{assert.equal(takeovers.wait(id)?.token,undefined);await reject(token);}
        finally{t.mock.timers.setTime(now);}
      }
    }
    if(name==='healthy'){
      healthy=false;await sweep();
      assert.equal(takeovers.wait(id)?.since,Date.now());
      assert.equal(takeovers.wait(id)?.token,undefined);
      visibility(broker,observer,id,'quiet',undefined,'核验成功后的新一轮等待');
    }
    if(name==='hour'){
      assert.ok(revoked);
      await reject(revoked);

      const joined=historicalMembership(store,id,()=>store.rooms.join(group.id,id));
      assert.notEqual(joined.id,lease.membershipId);
      await reject(revoked);
      assert.equal(takeovers.wait(id)?.token,undefined);
      visibility(broker,observer,id,'global',undefined,'旧资格重入');
      await sweep();
      assert.equal(takeovers.get(id)?.wait?.since,lease.startedAt);
      visibility(broker,observer,id,'global',undefined,'重入后再巡检');
    }
    assert.equal(store.setting('takeoverAsserted:'+id),undefined);
    const outcomes=store.events().map(row=>row.type).filter(type=>type==='takeover.returned'||type==='takeover.asserted');
    assert.deepEqual(outcomes,assertedAt===undefined?[]:['takeover.asserted']);
    assert.ok(adapters.every(adapter=>!adapter.created.length&&!adapter.woken.length&&!adapter.delivered.length&&!adapter.runtimeReleased));
  });
}
