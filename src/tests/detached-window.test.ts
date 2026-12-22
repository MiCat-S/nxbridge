import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdirSync,writeFileSync} from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import {Broker,type Adapters} from '../broker/coordinator.js';
import {detachedArchive,hasDetachedConflict,recordArchivedWindow,relinquishDetached} from '../broker/recovery/detached-archive.js';
import {currentJoinRequest,type DetachedEvidence} from '../broker/recovery/detached-window.js';
import type {Takeover,Takeovers} from '../broker/recovery/takeover.js';
import {DEFAULT_CONFIG} from '../config/defaults.js';
import {prepareWindowScope,windowLocation} from '../hosts/takeover-window.js';
import {generationFormat,type probeProcesses} from '../process/process.js';
import {BridgeError} from '../shared/errors.js';
import {Store} from '../storage/store.js';
import {fixture,lifecycle} from './support/broker-fixture.js';
import {recordFixtureLaunch} from './support/native-launch.js';
import {FakeAdapter} from './support/fake-adapter.js';
import {modelTraces} from './support/model-traces.js';
import {registration} from './support/registration.js';
import {claimDirectWindow} from './support/takeover-direct.js';
import {temporary,temporaryDirectory} from './support/temporary.js';

interface Frame {phase:string;age:number;quiet:number;pending:boolean;request:string;failedNotice:boolean}
const unavailable={code:'takeover_confirmation_unavailable'};

for(const action of ['pair','pair.restore','pair.selection.commit','switch'] as const)
test('离房后仅显式 '+action+' 可在最后一次核验后归档旧窗口',async t=>{
  await prepareWindowScope();
  const {store,broker,c,x,codex}=fixture(t),home=temporary(t);
  const {takeovers}=broker as unknown as {takeovers:Takeovers};
  t.mock.method(broker,'pump',async()=>{});
  const source={pid:34911,procStart:'原窗口',generationFormat};
  const endpoint={mode:'embedded' as const,address:'',configHome:home,...source,epoch:'old'};
  const peer=action==='switch'?store.register(registration('codex','first',{endpoint})):x;
  const {id}=store.updatePeer(peer.id,{owner:'nxbridge',state:'ready'});
  if(action!=='switch'){
    mkdirSync(path.join(home,'sessions'));
    writeFileSync(path.join(home,'sessions',peer.sessionId+'.jsonl'),'{}\n','utf8');
    store.saveEndpoint({...store.endpoint(id)!,configHome:home});
    recordFixtureLaunch(store,broker.home,store.peer(id));
  }
  const pair=store.pair(c.id,id),lease=takeovers.begin(store.peer(id),store.endpoint(id));
  claimDirectWindow(store,takeovers,lease,source);
  store.unpair(pair.id,{reason:'broker_shutdown'});
  if(action!=='switch'){store.deactivate(id);store.updatePeer(id,{state:'offline'});}
  let now=performance.now(),stamp='initial';
  t.mock.method(performance,'now',()=>now);
  t.mock.timers.enable({apis:['Date'],now:Date.now()});
  const advance=(ms:number)=>{now+=ms;t.mock.timers.tick(ms);};
  const evidence=t.mock.method(takeovers as unknown as {detachedEvidence():Promise<DetachedEvidence>},'detachedEvidence',
    async():Promise<DetachedEvidence>=>({proof:{identity:'原窗口',stamp,configHome:home,after:300_000},modifiedAt:0}));
  advance(300_000);
  const actor={host:c.host,sessionId:c.sessionId!,callId:randomUUID()};
  const select=async()=>{
    const view=await broker.dispatch('send',{actor,message:'继续原任务'}) as {selection_id:string;candidates:{member_id:string;key:string}[]};
    const candidate=view.candidates.find(row=>row.member_id===id);
    assert.ok(candidate);
    return{actor,selection_id:view.selection_id,key:candidate.key};
  };
  const choice=action==='pair.selection.commit'?await select():undefined;
  const input=registration('codex','second',{contextStart:true,contextReason:'switch',endpoint:{...endpoint,epoch:'second'}});
  const run=()=>action==='switch'?broker.dispatch('mcp.register',input):
    broker.dispatch(action,choice??(action==='pair'?{claude:c.id,codex:id}:{pair_id:pair.id}));
  const refused=async()=>run().then(()=>assert.fail('未有有效证明就取得新资格'),(error:BridgeError)=>{
    assert.equal(error.code,'foreground_active',error.message);
    return error.message.match(/--lease ([a-f0-9-]+)/)?.[1];
  });
  const ready=async()=>{
    const token=await refused();assert.ok(token);
    assert.equal(await refused(),token);
    const result=await takeovers.confirmClosed(id,token,()=>{});
    assert.equal(result.detached?.notify,false);
    for(let sample=0;sample<=4;sample++){
      if(sample)advance(30_000);
      await takeovers.detached.observe(takeovers.get(id)!);
    }
    assert.ok(takeovers.detached.ready(takeovers.get(id)!));
    assert.equal(store.cooperationFor(id),undefined);
    assert.equal(detachedArchive(store,id,lease.id),undefined);
  };
  await ready();
  assert.throws(()=>store.restorePair(pair.id),{code:'foreground_active'});
  if(action==='switch'){
    assert.throws(()=>store.adopt(id,input),{code:'foreground_active'});
    stamp='新写入';
    assert.equal(await refused(),undefined);
    assert.equal(store.peer(id).sessionId,peer.sessionId);
    advance(300_000);
    await ready();
  }
  const reads=evidence.mock.callCount();
  await run();
  assert.ok(evidence.mock.callCount()>reads);
  assert.equal(takeovers.get(id),undefined);
  assert.ok(detachedArchive(store,id,lease.id));
  assert.equal(lifecycle(broker).retirementHeld(id),true);
  if(action==='switch'){
    assert.equal(store.bindings.current(id)?.sessionId,'second');
    assert.equal(store.cooperationFor(id),undefined);
  }else{
    assert.equal(store.pairFor(c.id)?.codex,id);
    if(action!=='pair')assert.equal(store.pairFor(c.id)?.id,pair.id);
    if(choice)await run();
    assert.equal(store.messages().length,choice?1:0);
    assert.equal(codex.created.length,0);
  }
});

for(const [name,frames] of modelTraces<Frame>('detachedWindow')){
  test('离房旧租约的授权与后继隔离 '+name,async t=>{
    await prepareWindowScope();
    const tmp=temporaryDirectory(),home=tmp.directory,file=path.join(home,'old.db');
    const config={...DEFAULT_CONFIG,implicit:'never' as const,claudeHome:home,codexHome:home,
      codexBinary:process.execPath,claudeBinary:process.execPath};
    let store=new Store(file),now=1000,after=300_000,stamp=0,identity=0,dead=false,foreignDead=false;
    const endpoint={mode:'embedded' as const,address:'',configHome:home,pid:34901,procStart:'原窗口',epoch:'original'};
    const c=store.register(registration('claude','holder')),x=store.register(registration('codex','original',{endpoint}));
    const {id}=store.updatePeer(x.id,{owner:'nxbridge',state:'ready'}),pair=store.pair(c.id,id);
    const actor=store.register(registration('claude','requester')),other=store.register(registration('codex','other'));
    const room=store.rooms.create([actor.id,other.id]),request={target:id,roomId:room.id,revision:room.revision,
      peerId:actor.id,sessionId:actor.sessionId!,membershipId:store.rooms.membership(room.id,actor.id)!.id};
    const source={pid:34901,procStart:'原窗口',generationFormat};
    const external={pid:34902,procStart:'外窗',generationFormat,...windowLocation()};
    t.mock.timers.enable({apis:['Date'],now:Date.now()});
    t.mock.method(performance,'now',()=>now);
    let interrupt=false,active=false;
    const notices:{noticeId:string;result:string;needsQuiet?:boolean}[]=[];
    function start(){
      const broker=new Broker(store,config,{claude:new FakeAdapter(),codex:new FakeAdapter()} as unknown as Adapters,home);
      broker.enableRooms();
      const {takeovers}=broker as unknown as {takeovers:Takeovers};

      const system=takeovers as unknown as {detachedEvidence(lease:Takeover):Promise<DetachedEvidence>;probe:typeof probeProcesses};
      t.mock.method(system,'detachedEvidence',async():Promise<DetachedEvidence>=>interrupt?'interrupted':active?'active':
        {proof:{identity:String(identity),stamp:String(stamp),configHome:home,after},modifiedAt:0});
      t.mock.method(system,'probe',async(rows:{pid:number}[])=>rows.map(p=>dead||foreignDead&&p.pid===external.pid?'dead':'unknown'));
      takeovers.detached.onResult((r,noticeId,result,needsQuiet,previous)=>{
        if(previous){
          const index=notices.findIndex(row=>row.noticeId===previous);
          if(index<0)return;
          notices.splice(index,1);
        }
        if(currentJoinRequest(store,r))notices.push({noticeId,result,needsQuiet});
      });
      return{broker,takeovers};
    }
    let {broker,takeovers}=start();
    t.after(async()=>{await broker.stop();store.close();await tmp.cleanup();});
    const lease=takeovers.begin(store.peer(id),store.endpoint(id));
    claimDirectWindow(store,takeovers,lease,source);
    const oldToken=randomUUID(),original=takeovers.get(id)!;
    store.setSetting('takeover:'+id,{...original,wait:{since:Date.now()-3_600_000,reason:'legacy',token:oldToken,assertAfterMs:300_000},
      ...(frames.some(f=>f.event==='priorAssertion')?{assertedAt:Date.now()-180_000}:{})});
    if(frames[0]!.event!=='inRoom')store.unpair(pair.id);
    const current=()=>takeovers.get(id);
    const archived=()=>detachedArchive(store,id,lease.id);
    const advance=(ms:number)=>{now+=ms;t.mock.timers.tick(ms);};
    const poll=async()=>{const held=current();if(held?.detached)await takeovers.detached.observe(held);};
    const attempt=async(ai:boolean)=>{
      try{
        await takeovers.detached.acquire([id],()=>store.rooms.join(room.id,id,room.revision),ai?request:undefined);
        return;
      }catch(error){
        assert.ok(error instanceof BridgeError&&error.code==='foreground_active');
        return takeovers.detached.explain(error);
      }
    };
    let token:string=oldToken,receipt:string|undefined,previous:Frame|undefined;
    const delivered=new Set<string>();
    for(const {event,state} of frames){
      const where=name+' / '+event,service=takeovers.detached;
      switch(event){
        case'init':case'inRoom':break;
        case'priorAssertion':
          assert.ok(current()?.assertedAt);
          await assert.rejects(takeovers.confirmClosed(id,oldToken,()=>{}),unavailable);break;
        case'candidate':case'rollbackMember':{

          let refusal:BridgeError|undefined;
          try{store.transaction(()=>{store.unpair(pair.id);store.rooms.join(room.id,id);});}
          catch(error){assert.ok(error instanceof BridgeError);refusal=await service.explain(error);}
          assert.equal(refusal?.code,'foreground_active');assert.equal(store.pairFor(id)?.id,pair.id);
          assert.equal(current()?.detached,undefined);break;
        }
        case'rollbackDetached':store.unpair(pair.id);break;
        case'five':advance(300_000);break;
        case'hour':advance(3_600_000);break;
        case'cliFast':case'cliSlow':case'refuseSlow':case'refuseFast':{
          after=event.endsWith('Fast')?300_000:3_600_000;
          if(store.cooperationFor(id)){
            assert.equal(current()?.detached,undefined);break;
          }
          const refused=await attempt(event.startsWith('refuse'));
          assert.equal(refused?.code,'foreground_active',where);
          const issued=current()?.detached?.offer?.token;
          if(issued){token=issued;assert.ok(refused?.message.includes('--lease '+token),where);}
          else assert.doesNotMatch(refused!.message,/--lease/,where);
          break;
        }
        case'oldToken':case'wrongToken':case'wrongLease':case'wrongSession':
          await assert.rejects(takeovers.confirmClosed(event==='wrongLease'?c.id:id,event==='oldToken'?oldToken:randomUUID(),()=>{}),unavailable);break;
        case'missingToken':
          await assert.rejects(broker.dispatch('open.confirm-closed',{peer_id:id}));break;
        case'aiConfirm':case'confirm':
          if(!current()?.detached?.offer)await assert.rejects(takeovers.confirmClosed(id,token,()=>{}),unavailable);
          else{
            const result=await broker.dispatch('open.confirm-closed',{peer_id:id,lease_token:token}) as Awaited<ReturnType<Takeovers['confirmClosed']>>;
            assert.ok(result.detached);receipt=result.detached.receipt;
            assert.equal(result.detached.notify,state.request==='watch',where);
            assert.equal(service.status(id,randomUUID()).status,'unavailable');
          }
          break;
        case'poll':advance(previous!.quiet<0?0:30_000);await poll();break;
        case'almost':advance(29_999);await poll();break;
        case'tick':advance(1);await poll();break;
        case'gap':advance(45_001);break;
        case'rollback':case'unreadable':case'staleSample':interrupt=true;await poll();interrupt=false;break;
        case'stricter':after=3_600_000;await poll();break;
        case'changedSet':identity++;await poll();break;
        case'writer':case'fileChanged':stamp++;await poll();break;
        case'pending':store.setSetting('takeoverPermission:'+id,{sessionId:x.sessionId,inFlight:{}});await poll();break;
        case'settled':store.deleteSetting('takeoverPermission:'+id);break;
        case'ownerChanged':store.updatePeer(id,{owner:'user'});await poll();break;
        case'identityRestored':store.updatePeer(id,{owner:'nxbridge'});break;
        case'retirementQueued':lifecycle(broker).queueRetirements([id]);break;
        case'restart':
          await broker.stop();store.close();store=new Store(file);({broker,takeovers}=start());break;
        case'wrongActor':assert.ok(!currentJoinRequest(store,{...request,peerId:other.id}));break;
        case'wrongOperation':assert.ok(!currentJoinRequest(store,{...request,revision:request.revision+1}));break;
        case'moved':store.rooms.leave(room.id,actor.id);break;
        case'notify':
          for(const notice of notices.splice(0)){
            if(notice.needsQuiet&&service.notice(id,notice.noticeId)!=='ready'){
              if(service.notice(id,notice.noticeId)==='waiting')notices.push(notice);
              assert.notEqual(previous?.request,'retry',where);
              continue;
            }
            assert.ok(!delivered.has(notice.noticeId));delivered.add(notice.noticeId);
            if(currentJoinRequest(store,request))assert.equal(notice.result==='ready',previous?.request==='retry',where);
          }
          break;
        case'autoJoin':assert.throws(()=>store.restorePair(pair.id),{code:'foreground_active'});break;
        case'acquire':
          if(state.phase==='joined'){
            assert.equal(await attempt(false),undefined);assert.ok(store.cooperationFor(id));
          }else assert.throws(()=>store.rooms.join(room.id,id),{code:'foreground_active'});
          break;
        case'restorePair':
          await service.acquire([id],()=>store.restorePair(pair.id));
          assert.equal(store.cooperationFor(id)?.membershipId,lease.membershipId);
          break;
        case'switch':
          if(state.phase==='switched'){
            const input=registration('codex','second',{contextStart:true,contextReason:'switch',endpoint:{...endpoint,epoch:'second'}});
            if(current()?.detached){
              assert.throws(()=>store.adopt(id,input),{code:'foreground_active'});
              await assert.rejects(service.acquire([id],()=>store.adopt(id,input),undefined,'switch'),{code:'foreground_active'});
            }
            await broker.dispatch('mcp.register',input);
            assert.equal(store.peer(id).sessionId,'second');
          }else assert.throws(()=>store.restorePair(pair.id),{code:'foreground_active'});
          break;
        case'registered':{
          const row=archived();
          if(row)store.transaction(()=>recordArchivedWindow(store,row,external));
          else{active=true;await poll();active=false;}
          break;
        }
        case'foreignExit':foreignDead=true;await takeovers.inspectArchive(id,lease.id);break;
        case'relinquish':relinquishDetached(store,store.peer(id));break;
        case'stop':assert.ok(lifecycle(broker).retirementHeld(id));break;
        case'resumePermit':case'claimHandoff':case'restoreBaseline':case'transfer':case'closeHistory':
          assert.equal(store.setting('agyForegroundResume:'+id),undefined);
          assert.equal(store.setting('takeoverResumed:'+id),undefined);
          assert.equal(store.setting('membershipSettled:'+lease.membershipId),undefined);
          assert.equal(store.peer(id).owner,'nxbridge');
          assert.equal(current()?.permissionBaseline,undefined);break;
        case'unknownExit':assert.ok(lifecycle(broker).retirementHeld(id));break;
        case'exit':
          dead=true;
          if(archived())await takeovers.inspectArchive(id,lease.id);
          else await takeovers.returned(id,lease.id);
          break;
        default:assert.fail('未回放的事件 '+event);
      }
      const held=current(),data=held?.detached;
      assert.equal(!!data?.offer,['short','long'].includes(state.phase),where);
      assert.equal(!!data?.observation,['checking','checkingShort','clear'].includes(state.phase),where);
      if(receipt&&data?.observation)assert.equal(takeovers.detached.status(id,receipt).status,state.phase==='clear'?'ready':'observing',where);
      if(data)assert.equal(takeovers.wait(id)?.token,undefined,where);
      assert.equal(lifecycle(broker).retirementHeld(id),state.phase!=='exited',where);
      assert.equal(!!archived(),['joined','switched','conflict','oldConflict','relinquished'].includes(state.phase),where);
      assert.equal(hasDetachedConflict(store,id,x.sessionId!),['conflict','oldConflict'].includes(state.phase),where);
      assert.equal(!!held?.archivedConflict,state.phase==='conflict',where);
      if(state.phase==='conflict'){
        assert.equal(takeovers.wait(id,'member')?.reason,'foreign',where);
        assert.equal(takeovers.wait(id,'detached'),undefined,where);
        const status=broker.status() as {problems:{member_id?:string;code:string;owner:string;quiet?:boolean;zh:string}[]};
        const rows=status.problems.filter(row=>row.member_id===id&&row.code==='takeover_wait'&&!row.quiet);
        assert.equal(rows.length,1,where);
        assert.equal(rows[0]!.owner,'user',where);
        assert.match(rows[0]!.zh,/关掉/,where);
      }
      previous=state;
    }
  });
}
