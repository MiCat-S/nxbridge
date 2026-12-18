import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {existsSync,mkdirSync,writeFileSync} from 'node:fs';
import {setTimeout as delay} from 'node:timers/promises';
import path from 'node:path';
import test from 'node:test';
import {closeClaudeProcess} from '../broker/lifecycle/closed-generation.js';
import {Takeovers,type Takeover} from '../broker/recovery/takeover.js';
import {childHandoff,claudeChild,claudeChildFile,claudeChildGeneration,claudeHandoffTarget,claudeWorkerPublication,
  recordClaudeForeground,type ClaudeChildRecord} from '../hosts/claude/claude-child.js';
import {acceptClaudeHandoff,armClaudeHandoff} from '../hosts/claude/claude-handoff.js';
import {sameWindowProcess} from '../hosts/window-evidence.js';
import {gatedWindow} from '../hosts/window-gate.js';
import {observeWindow} from '../hosts/takeover-window.js';
import {windowRequest} from './support/takeover-controller.js';
import {generationFormat,type probeProcesses} from '../process/process.js';
import {atomicJson} from '../shared/files.js';
import type {Endpoint} from '../types.js';
import {fixture,lifecycle} from './support/broker-fixture.js';
import {modelTraces} from './support/model-traces.js';
import {registration} from './support/registration.js';
import {claimDirectWindow} from './support/takeover-direct.js';
import {historicalMembership} from './support/takeover-membership.js';

interface Lease {
  phase:string;origin:string;authorized:boolean;asserted:boolean;opaque:boolean;settled:boolean;
  backendClosed:boolean;foregroundClosed:boolean;recovered:boolean;
}

for(const [name,frames] of modelTraces<Lease>('takeoverLease')){
  const last=frames.at(-1)!.state;
  const grouped=name==='registeredGroup';
  if(!grouped&&!['assertion','assertedExit','early','revoked'].includes(name))continue;
  test('Claude 已发布子进程租约 '+name,{skip:grouped&&process.platform==='win32'},async t=>{
    if(!grouped)t.mock.timers.enable({apis:['Date'],now:Date.now()});
    const {broker,store,c,x,claude}=fixture(t),{home}=broker,coordinator=lifecycle(broker);
    const {takeovers}=broker as unknown as {takeovers:Takeovers};
    const pair=store.pair(c.id,x.id),peer=store.updatePeer(c.id,{owner:'nxbridge',state:'ready'});
    const {id}=peer,sessionId=peer.sessionId!,backend=store.endpoint(id)!,handoffId=randomUUID();
    const controller=grouped?(await windowRequest()).controller:{pid:51001,procStart:'控制器'},wrapper={pid:51002,procStart:'接管入口'};
    const native={pid:2147483647,procStart:'1',generationFormat};
    const input=registration('claude',sessionId,{cwd:peer.cwd,state:'ready',model:'旧窗口选择',endpoint:{
      mode:'claude-inbox',address:'接管窗口',epoch:randomUUID(),configHome:home,...native,
    }});
    const record:ClaudeChildRecord={version:1,peerId:id,sessionId,address:'原控制地址',cwd:peer.cwd,configHome:home,
      phase:'active',launchId:randomUUID(),updatedAt:1,hasSession:true,handoffProtocol:last.origin==='current'?1:undefined,
      worker:{pid:3001,parentPid:1,startedAt:'worker',name:'原 worker'},
      native:{pid:backend.pid!,parentPid:3001,startedAt:backend.procStart!,name:'原生进程'}};
    mkdirSync(path.join(home,'run'),{recursive:true});
    const file=claudeChildFile(home,id),read=()=>claudeChild(home,id)!;
    const target=claudeHandoffTarget(record,handoffId),publication=claudeWorkerPublication(home,record);
    const closed=t.mock.method(store.rooms,'recordClosedGeneration');
    const follow=t.mock.method(broker.profiles,'foregroundReturned');

    let evidence:'controller'|'unknown'|'exited'='controller';
    const probe:typeof probeProcesses=async rows=>rows.map(row=>{
      if(sameWindowProcess(row,controller))return evidence==='controller'?'alive':'dead';
      return evidence==='exited'&&(sameWindowProcess(row,wrapper)||sameWindowProcess(row,native))?'dead':'unknown';
    });
    if(!grouped)t.mock.method(takeovers as any,'probe',probe);
    t.mock.method(takeovers as any,'ancestors',async()=>[
      {pid:native.pid,startedAt:native.procStart,parentPid:wrapper.pid,name:'claude'},
      {pid:wrapper.pid,startedAt:wrapper.procStart,parentPid:controller.pid,name:'包装器'},
      {pid:controller.pid,startedAt:controller.procStart,parentPid:1,name:'控制器'},
    ]);
    function pending(endpoint:Endpoint){
      const {message}=store.rooms.accept({roomId:pair.id,expectedRevision:store.rooms.room(pair.id)!.revision,
        senderId:x.id,callId:randomUUID(),body:'已提交，结果未知',addressees:[{peerId:id,replyRequired:true}]});
      const copy=store.rooms.deliveryFor(message.id,id)!;
      assert.ok(store.rooms.claim(copy,endpoint.epoch));
      assert.ok(store.rooms.transition(copy,'unknown'));
      return Object.assign(()=>{
        assert.equal(store.rooms.delivery(copy)?.state,'unknown');
        return !!store.setting<Record<string,unknown>>('roomPastDelivery:'+message.id)?.[copy.membershipId];
      },{copy});
    }
    let lease!:Takeover,active:Endpoint|undefined,saved:ClaudeChildRecord|undefined;
    let work:Promise<number>|undefined;
    const done=path.join(home,'已归还');
    async function launchWrapper(){
      const folder=path.join(home,'node_modules','@anthropic-ai','claude-code'),script=path.join(folder,'cli.js');
      mkdirSync(folder,{recursive:true});
      atomicJson(path.join(folder,'package.json'),{name:'@anthropic-ai/claude-code',bin:{claude:'cli.js'}});
      const ready=path.join(home,'原生就绪');
      writeFileSync(script,"const fs=require('node:fs');fs.writeFileSync('原生就绪','');"+
        "const timer=setInterval(()=>{if(fs.existsSync('已归还'))clearInterval(timer);},30);setTimeout(()=>process.exit(9),15000).unref();",'utf8');
      const start="require('node:child_process').spawn(process.execPath,process.argv.slice(1),{stdio:'inherit'})";
      work=gatedWindow(process.execPath,['-e',start,script,'--resume',sessionId],home,process.env,home,lease.id,
        entry=>takeovers.admit(takeovers.get(id)!,{foreground:entry,window_mode:'opaque'},()=>{}));
      t.after(async()=>{if(work){writeFileSync(done,'');await work;}});
      const deadline=performance.now()+10000;
      await Promise.race([work.then(()=>assert.fail('包装器提前退出')),(async()=>{
        while(!existsSync(ready)){assert.ok(performance.now()<deadline);await delay(25);}
      })()]);
      const claimed=takeovers.get(id)!;
      Object.assign(wrapper,claimed.window!.entry);
      const found=await observeWindow(claimed,'claude',{home});
      assert.ok(found.native);assert.notEqual(found.native.pid,wrapper.pid);
      assert.equal(found.window?.registeredInGroup,undefined);
      Object.assign(native,found.native);Object.assign(input.endpoint,native);
      store.setSetting('takeover:'+id,{...claimed,window:found.window});
    }
    let past:ReturnType<typeof pending>|undefined,assertedAt:number|undefined;
    const check=()=>coordinator.returnTakeover(id,lease.id);
    const noSpawn=()=>coordinator.returnTakeover(id,lease.id,{controller,outcome:'not_started'});
    for(const {event,state} of frames){
      const where=name+' / '+event;
      switch(event){
        case'init':break;
        case'importLegacyChild':

          atomicJson(file,{...record,phase:'handoff',handoffId});
          lease=name==='early'?takeovers.begin(peer,undefined,handoffId,controller):
            takeovers.beginClaude(peer,handoffId,controller,claudeChildGeneration(record));
          if(lease.claude)takeovers.readyClaude(lease);
          store.deactivate(id);
          store.updatePeer(id,{state:'needsHuman'});
          break;
        case'child':atomicJson(file,record);past=pending(backend);break;
        case'reserve':lease=takeovers.beginClaude(peer,handoffId,controller,claudeChildGeneration(record),target,true);break;
        case'arm':armClaudeHandoff(home,target,publication.guard);break;
        case'submit':acceptClaudeHandoff(home,target,true,publication.current);break;
        case'stopConfirmed':
          record.phase='handoff';record.handoffId=handoffId;
          assert.ok(publication.save());
          break;
        case'publish':

          store.transaction(()=>{
            closeClaudeProcess(store,peer,lease.membershipId,record.native!);
            takeovers.readyClaude(lease);
            store.updatePeer(id,{state:'needsHuman'});
          });
          assert.equal(takeovers.get(id)?.claude?.ready,true);
          assert.equal(takeovers.get(id)?.wait,undefined);
          assert.ok(past!());

          assert.equal(store.restartUnsettled(id)?.state,'unknown');
          if(frames.some(frame=>frame.state.asserted))assert.ok(store.rooms.transition(past!.copy,'contextObserved'));
          break;
        case'opaque':break;
        case'claim':
          if(grouped)await launchWrapper();
          else if(state.origin==='legacy')takeovers.claim(id,lease.id,wrapper);
          else claimDirectWindow(store,takeovers,lease,native);
          childHandoff(home,id,'user',handoffId,undefined,lease.claude?.target);
          break;
        case'revoke':{
          store.unpair(pair.id);
          historicalMembership(store,id,()=>store.rooms.create([x.id,id]));
          assert.notEqual(store.cooperationFor(id)?.membershipId,lease.membershipId);
          const next={pid:51003,procStart:'后继代次'};
          const binding=store.bindings.activate({host:'claude',configHome:home,...next},id,sessionId,'后继窗口');
          store.saveEndpoint({...backend,...next,epoch:randomUUID(),address:'后继收件箱',bindingEpoch:binding.epoch});
          store.updatePeer(id,{state:'ready',model:'后继选择'});
          active=store.endpoint(id)!;
          break;
        }
        case'register':
          if(!state.authorized){
            await assert.rejects(takeovers.registration(input),{code:'session_changed'});
            assert.equal(takeovers.get(id)?.claude?.foreground,undefined);
            break;
          }
          assert.equal((await takeovers.registration(input))?.id,id);
          recordClaudeForeground(home,id,native.pid,native.procStart);
          active=store.endpoint(id)!;
          assert.equal(active.epoch,input.endpoint.epoch);

          past=frames.some(frame=>frame.state.asserted)?undefined:pending(active);
          if(state.phase==='earlyNative')assert.equal(await noSpawn(),false);
          break;
        case'noSpawn':assert.equal(await noSpawn(),false);break;
        case'unknown':
          evidence='unknown';
          assert.equal(await check(),false);
          assert.equal(takeovers.wait(id)?.token,undefined);
          t.mock.timers.tick(3_600_000);
          assert.equal(await check(),false);
          assert.ok(takeovers.wait(id)?.token);
          break;
        case'staleAssertion':
          await assert.rejects(takeovers.confirmClosed(id,randomUUID(),()=>assert.fail('过期令牌不能进入授权')),
            {code:'takeover_confirmation_unavailable'});
          break;
        case'asserted':{
          const token=takeovers.wait(id)?.token;assert.ok(token);
          assertedAt=Date.now();
          assert.deepEqual(await takeovers.confirmClosed(id,token,()=>{}),{confirmed:true});
          past=pending(active!);
          t.mock.timers.tick(1);
          await assert.rejects(takeovers.confirmClosed(id,token,()=>assert.fail('已用令牌不能再次授权')),
            {code:'takeover_confirmation_unavailable'});
          break;
        }
        case'writeStopped':assert.equal(await check(),false);break;
        case'patrol':
          if(state.phase==='stopping'){

            const release=coordinator.beginRestart(id);
            try{assert.equal(await check(),false);}finally{release();}
            assert.equal(takeovers.get(id)?.wait?.reason,'stopping');
            break;
          }
          assert.equal(await check(),false);
          await (broker as unknown as {syncClaudePair:(value:typeof pair)=>Promise<void>}).syncClaudePair(pair);
          break;
        case'recover':assert.equal(await coordinator.recover(store.peer(id)),state.recovered);break;
        case'ended':assert.equal(await coordinator.returnTakeover(id,lease.id,'ended'),false);break;
        case'staleGroup':assert.equal(await coordinator.returnTakeover(id,randomUUID()),false);break;
        case'groupExited':
          if(state.settled){
            assert.equal(takeovers.get(id)?.window?.registeredInGroup,true);
            writeFileSync(done,'');assert.equal(await work,0);work=undefined;
          }
          assert.equal(await check(),state.settled);
          break;
        case'exited':
          evidence='exited';

          assert.equal(await check(),state.settled);
          break;
        case'restart':
        case'reboot':{
          const restarted=new Takeovers(store,probe,undefined,undefined,undefined,undefined,home);
          assert.equal(await restarted.returned(id,lease.id),false);
          break;
        }
        default:assert.fail('未回放的子进程接管事件 '+where);
      }
      const current=takeovers.get(id);
      assert.equal(current?.id,state.settled?undefined:lease?.id,where);
      assert.equal(current?.assertedAt,state.asserted?assertedAt:undefined,where);
      if(state.asserted)assert.equal(takeovers.wait(id)?.token,undefined,where);
      assert.equal(store.setting('takeoverAsserted:'+id),undefined,where);
      assert.equal(store.events().filter(row=>row.type==='takeover.returned').length,state.settled?1:0,where);
      if(['earlyNative','registered','passive'].includes(state.phase)){
        const window=current?.window;
        assert.ok(window&&window.natives.some(row=>sameWindowProcess(row,native)),where);
        assert.equal(window.notStarted,undefined,where);
        if(state.opaque){
          assert.equal(window.mode,'opaque',where);
          if(!grouped)assert.equal(window.scope,undefined,where);
          if(state.phase==='registered')assert.ok(sameWindowProcess(window.entry,wrapper),where);
        }
      }
      if(active){
        const returned=state.foregroundClosed&&state.authorized;
        assert.equal(store.endpoint(id)?.epoch,returned?undefined:active.epoch,where);
        assert.equal(store.bindings.current(id)?.epoch,returned?undefined:active.bindingEpoch,where);
        assert.equal(store.peer(id).state,returned?'offline':'ready',where);
        if(state.authorized){
          if(state.phase==='registered'&&!saved){
            saved=read();assert.equal(saved.phase,'user');
            if(name!=='early')assert.equal(saved.foreground?.pid,native.pid);
          }
          if(returned)assert.equal(read().phase,'stopped',where);
          else if(saved)assert.deepEqual(read(),saved,where);
          if(past)assert.equal(past(),state.foregroundClosed,where);
          else assert.ok(!state.asserted&&!state.foregroundClosed,where);

          assert.equal(closed.mock.callCount(),Number(state.origin==='current')+Number(returned),where);
        }else{
          assert.equal(store.peer(id).model,'后继选择',where);
          assert.equal(read().phase,state.foregroundClosed?'stopped':'user',where);
          assert.equal(!!store.setting('membershipSettled:'+lease.membershipId),state.foregroundClosed,where);
          if(state.backendClosed)assert.ok(past!(),where);
        }
      }
    }
    if(last.authorized)assert.ok(past);
    assert.equal(follow.mock.callCount(),Number(last.foregroundClosed&&last.authorized));
    assert.deepEqual([claude.created.length,claude.woken.length,claude.delivered.length,claude.released.length],[0,0,0,0]);
  });
}
