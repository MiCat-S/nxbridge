import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {appendFileSync,mkdirSync,renameSync,writeFileSync} from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import {Broker,type Adapters} from '../broker/coordinator.js';
import type {Takeovers} from '../broker/recovery/takeover.js';
import {DEFAULT_CONFIG} from '../config/defaults.js';
import {saveManagedRuntime} from '../hosts/managed-runtimes.js';
import {prepareWindowScope,type WindowProcess} from '../hosts/takeover-window.js';
import {sameWindowProcess} from '../hosts/window-evidence.js';
import type {verifiedWindowProcess} from '../hosts/window-identity.js';
import {managedMarker} from '../install/installation.js';
import {generationFormat,processIdentity,type probeProcesses} from '../process/process.js';
import {currentWindowScope} from '../process/window-scope.js';
import {Store} from '../storage/store.js';
import type {Endpoint,Peer} from '../types.js';
import {fixture,lifecycle} from './support/broker-fixture.js';
import {FakeAdapter} from './support/fake-adapter.js';
import {modelTraces} from './support/model-traces.js';
import {registration} from './support/registration.js';
import {claimDirectWindow} from './support/takeover-direct.js';
import {historicalMembership} from './support/takeover-membership.js';
import {temporaryDirectory} from './support/temporary.js';

interface Resume {phase:string;age:number;foreign:{'#set':string[]};mail:string;successor:boolean;pending:boolean}

test('Codex 原后台死亡后接续到新地址，其他前台按新路由取证并暂停发送',async t=>{
  const {broker,store,c,x}=fixture(t);
  const {takeovers}=broker as unknown as {takeovers:Takeovers};
  const pair=store.pair(c.id,x.id),peer=store.updatePeer(x.id,{owner:'nxbridge',state:'ready'});
  const old={...store.endpoint(x.id)!,runtimeId:randomUUID(),configHome:broker.home};
  store.setSetting('takeoverResumed:'+x.id,{leaseId:randomUUID(),sessionId:x.sessionId,pairId:pair.id,
    peerId:x.id,backend:old,configHome:broker.home,startedAt:Date.now(),assertedAt:Date.now()});
  store.deactivate(x.id);
  const next={...old,epoch:randomUUID(),address:'ws://127.0.0.1:9234',pid:51020,procStart:'新后台',runtimeId:randomUUID()};
  store.saveEndpoint(next);
  const verify:typeof verifiedWindowProcess=async(lease,_host,p)=>lease.endpoint?.address===next.address?p:undefined;
  t.mock.method(takeovers as unknown as {verify:typeof verifiedWindowProcess},'verify',verify);
  const other={pid:51021,procStart:'外部窗口',generationFormat};
  await takeovers.remoteWindow(peer.sessionId!,next.address,next,next.runtimeId);
  await takeovers.remoteWindow(peer.sessionId!,next.address,other,old.runtimeId);
  assert.equal(takeovers.get(x.id),undefined);
  await takeovers.remoteWindow(peer.sessionId!,next.address,other,next.runtimeId);
  assert.equal(takeovers.wait(x.id)?.reason,'foreign');
  assert.equal(lifecycle(broker).deliveryActivationHold(x.id),'takeover_unverified');
});

test('Codex 失联外窗和远程登记只按同一代合并取证，换轮次和异步重登记使静默期失效',async t=>{
  const {broker,store,c,x}=fixture(t),{takeovers}=broker as unknown as {takeovers:Takeovers};
  const pair=store.pair(c.id,x.id),peer=store.updatePeer(x.id,{owner:'nxbridge',state:'ready'}),sessionId=peer.sessionId!;
  const file=path.join(broker.home,'sessions','rollout-2026-'+sessionId+'.jsonl');
  writeFileSync(file,JSON.stringify({type:'session_meta',payload:{id:sessionId}})+'\n');
  const route={...store.endpoint(x.id)!,runtimeId:randomUUID(),configHome:broker.home,nativeSession:{transcriptPath:file}};
  store.saveEndpoint(route);
  const marker={leaseId:randomUUID(),sessionId,pairId:pair.id,peerId:x.id,backend:{...route,runtimeId:randomUUID()},
    configHome:broker.home,startedAt:Date.now(),assertedAt:Date.now()};
  store.setSetting('takeoverResumed:'+x.id,marker);
  const {runtimeId,address}=route,other={pid:51412,procStart:'外窗',generationFormat};
  const register=()=>takeovers.remoteWindow(sessionId,address,other,runtimeId);
  const mocks=takeovers as unknown as {verify:typeof verifiedWindowProcess;probe:typeof probeProcesses};
  t.mock.method(mocks,'verify',async(_lease:unknown,_host:unknown,row:WindowProcess)=>row);
  const sampled:number[]=[];
  t.mock.method(mocks,'probe',async(rows:WindowProcess[])=>rows.map(row=>{sampled.push(row.pid);return 'unknown';}));
  let now=1000,turn='原轮',conflict=false;
  t.mock.method(performance,'now',()=>now);t.mock.timers.enable({apis:['Date'],now:Date.now()});
  takeovers.codexIdle=async(_peer,backend,capture)=>{
    assert.equal(backend.runtimeId,runtimeId);capture(turn);
    if(conflict)await register();
    return true;
  };
  await register();
  const lease=takeovers.get(x.id)!,foreign={...other,localBroker:randomUUID(),address,runtimeId};
  store.setSetting('takeover:'+x.id,{...lease,foreign:[foreign]});
  const row={endpoint:address,runtimeId,sessionId,foreground:{...other,localBroker:foreign.localBroker}};
  const poll=(ms:number)=>{now+=ms;t.mock.timers.tick(ms);return takeovers.returned(x.id,lease.id);};
  const token=()=>takeovers.wait(x.id)?.token;
  store.setSetting('codexForegroundWindows',[row,{...row,foreground:{...row.foreground,localBroker:randomUUID()}}]);
  await poll(300_000);assert.equal(token(),undefined);
  store.setSetting('codexForegroundWindows',[row]);
  await poll(1);assert.ok(token());assert.deepEqual(sampled,[]);
  await takeovers.confirmClosed(x.id,token()!,()=>{});
  for(let i=0;i<8;i++)assert.equal(await poll(15_000),false);
  turn='巡检之间结束的新一轮';
  assert.equal(await poll(15_000),false);assert.equal(takeovers.wait(x.id)?.readiness,'active');
  for(let i=0;i<8;i++)assert.equal(await poll(15_000),false);
  conflict=true;assert.equal(await poll(15_000),false);conflict=false;
  assert.equal(takeovers.get(x.id)?.foreignConfirmed,undefined);
  assert.equal(takeovers.get(x.id)?.foreign?.length,2);
  await poll(3_600_000);assert.ok(token());
  await takeovers.confirmClosed(x.id,token()!,()=>{});
  for(let i=0;i<8;i++)assert.equal(await poll(15_000),false);
  assert.equal(await poll(15_000),true);
  assert.deepEqual(store.setting('takeoverResumed:'+x.id),marker);
  assert.deepEqual(store.setting('codexForegroundWindows'),[row]);
  assert.equal(store.events().some(e=>e.type==='takeover.returned'||e.type==='takeover.resumed'),false);
});

for(const [name,frames] of modelTraces<Resume>('takeoverResume')){
  test('关窗声明后的接续、冲突与原投递 '+name,async t=>{
    await prepareWindowScope();
    const scope=currentWindowScope();
    if(!scope&&frames.some(f=>f.event==='reboot'&&f.state.phase==='settled')){
      t.skip('不能核对当前开机标识');return;
    }
    const tmp=temporaryDirectory(),home=tmp.directory,db=path.join(home,'接续.db'),sessionId=randomUUID();
    const file=path.join(home,'sessions','2026','rollout-2026-'+sessionId+'.jsonl');
    mkdirSync(path.dirname(file),{recursive:true});
    const header=JSON.stringify({type:'session_meta',payload:{id:sessionId}})+'\n';
    writeFileSync(file,header);
    let store=new Store(db),now=1000;
    const sender=store.register(registration('claude','sender',{cwd:home}));
    const backend={pid:process.pid,procStart:(await processIdentity(process.pid)).startedAt,generationFormat};
    const entry={pid:53002,procStart:'入口',generationFormat};
    const controller={pid:53005,procStart:'启动器',generationFormat};
    const other={A:{pid:53003,procStart:'甲',generationFormat},B:{pid:53004,procStart:'乙',generationFormat}};
    const {id}=store.register(registration('codex',sessionId,{cwd:home,endpoint:{
      ...backend,mode:'app-server',epoch:randomUUID(),address:'ws://127.0.0.1:9123',runtimeId:randomUUID(),configHome:home,
      nativeSession:{transcriptPath:file}}}));
    store.updatePeer(id,{owner:'nxbridge',state:'ready'});
    const peer=()=>store.peer(id),route=store.endpoint(id)!;
    saveManagedRuntime(home,{id:route.runtimeId!,peerId:id,owner:managedMarker(home),kind:'owned',state:'ready',
      endpoint:route.address,authenticatedLoopback:true,pid:backend.pid,procStart:backend.procStart,createdAt:Date.now()});
    let pair=store.pair(sender.id,id);
    const config={...DEFAULT_CONFIG,implicit:'never' as const,claudeHome:home,codexHome:home,codexBinary:process.execPath,claudeBinary:process.execPath};
    const exited=new Set<number>(),adapters:FakeAdapter[]=[];
    let busy=false,stale=false,live=false;
    t.mock.timers.enable({apis:['Date'],now:Date.now()});
    t.mock.method(performance,'now',()=>now);

    function start(){
      const codex=Object.assign(new FakeAdapter(),{takeoverIdle:async()=>{
        if(stale)store.setSetting('takeover:'+id,{...takeovers.get(id),nextObservation:Date.now()});
        return !busy;
      }});
      adapters.push(codex);
      const broker=new Broker(store,config,{codex,claude:new FakeAdapter()} as unknown as Adapters,home);
      const {takeovers}=broker as unknown as {takeovers:Takeovers};
      const probe:typeof probeProcesses=async rows=>rows.map(row=>exited.has(row.pid)?'dead':
        (sameWindowProcess(row,entry)||sameWindowProcess(row,controller))&&!live?'unknown':'alive');
      const verify:typeof verifiedWindowProcess=async(lease,host,row)=>host==='codex'&&lease.sessionId===sessionId&&
        [other.A,other.B,entry].some(p=>sameWindowProcess(row,p))?row:undefined;
      const system=takeovers as unknown as {probe:typeof probeProcesses;verify:typeof verifiedWindowProcess};
      t.mock.method(system,'probe',probe);
      t.mock.method(system,'verify',verify);
      return{broker,takeovers};
    }
    let {broker,takeovers}=start();
    t.after(async()=>{await broker.stop();store.close();await tmp.cleanup();});
    const lease=takeovers.begin(peer(),route,undefined,frames.some(f=>f.event==='notStarted')?controller:undefined);
    if(!frames.some(f=>f.event==='notStarted'))claimDirectWindow(store,takeovers,lease,entry);
    const held=()=>takeovers.get(id);
    const advance=(ms:number)=>{now+=ms;t.mock.timers.tick(ms);};
    const poll=async(ms=0)=>{
      advance(ms);
      return lifecycle(broker).returnTakeover(id,held()?.id??lease.id);
    };
    const register=(row:WindowProcess,session=sessionId)=>takeovers.remoteWindow(session,route.address,row,route.runtimeId);
    const pending=()=>{
      const {message}=store.rooms.accept({roomId:pair.id,expectedRevision:store.rooms.room(pair.id)!.revision,
        senderId:sender.id,callId:randomUUID(),body:'原轮次已发送',addressees:[{peerId:id,replyRequired:false}]});
      const delivery=store.rooms.deliveryFor(message.id,id)!;
      assert.ok(store.rooms.claim(delivery,route.epoch));assert.ok(store.rooms.transition(delivery,'unknown'));
      return delivery;
    };
    let prior:ReturnType<typeof pending>|undefined,token:string|undefined,messageId:string|undefined;
    await poll();await poll(3_600_000);
    assert.ok(takeovers.wait(id)?.token);
    for(const [index,{event,state}] of frames.entries()){
      const where=name+' / '+index+' / '+event;
      switch(event){
        case'init':break;
        case'declare':case'reusedToken':{
          const confirm=()=>takeovers.confirmClosed(id,token!,()=>{});
          if(event==='declare'&&frames[index-1]!.state.phase==='open'&&state.phase==='asserted'){
            await poll();token=takeovers.wait(id)?.token;assert.ok(token,where);await confirm();
          }else await assert.rejects(confirm(),{code:'takeover_confirmation_unavailable'},where);
          break;
        }
        case'reopen':assert.throws(()=>takeovers.begin(peer(),route),{code:'foreground_active'});break;
        case'poll':await poll(15_000);break;
        case'repeat':await poll();break;
        case'almost':await poll(14_999);break;
        case'tick':await poll(1);break;
        case'clockJump':t.mock.timers.tick(86_400_000);break;
        case'gap':await poll(60_000);break;
        case'restart':
          await broker.stop();store.close();store=new Store(db);
          ({broker,takeovers}=start());break;
        case'changed':appendFileSync(file,'{}\n');await poll();break;
        case'replaced':renameSync(file,file+'.old');writeFileSync(file,header);await poll();break;
        case'readError':
          renameSync(file,file+'.hidden');await poll();renameSync(file+'.hidden',file);
          assert.equal(takeovers.wait(id)?.readiness,'unreadable',where);break;
        case'live':live=true;await poll();live=false;break;
        case'otherWindow':busy=true;await poll();busy=false;break;
        case'staleRead':stale=true;await poll();stale=false;break;
        case'pending':prior=pending();await poll();break;
        case'cleared':assert.ok(store.rooms.transition(prior!,'contextObserved'));break;
        case'successor':
          store.unpair(pair.id);
          pair=historicalMembership(store,id,()=>store.pair(sender.id,id));break;
        case'A':case'B':await register(other[event]);break;
        case'own':await register(backend);break;
        case'wrongSession':await register(other.A,randomUUID());break;
        case'exitA':case'exitB':exited.add(event==='exitA'?other.A.pid:other.B.pid);await poll();break;
        case'staleExit':assert.equal(await lifecycle(broker).returnTakeover(id,randomUUID()),false);break;
        case'exit':exited.add(entry.pid);await poll();break;
        case'notStarted':live=true;await lifecycle(broker).returnTakeover(id,lease.id,{controller,outcome:'not_started'});break;
        case'reboot':{
          const current=held();
          if(current&&scope){
            const before=scope.domain==='windows'?{...scope,uptime:scope.uptime!+3600}:{...scope,bootId:randomUUID()};
            store.setSetting('takeover:'+id,{...current,window:{...current.window,scope:before}});
          }
          await poll();break;
        }
        case'rollback':{
          const original=store.event.bind(store);
          const failure=t.mock.method(store,'event',(...args:Parameters<Store['event']>)=>{
            if(args[0]==='takeover.resumed')throw Object.assign(Error('磁盘已满'),{code:'ENOSPC'});
            return original(...args);
          });
          await assert.rejects(poll(15_000),{code:'ENOSPC'});failure.mock.restore();
          assert.equal(takeovers.wait(id)?.cause,'space');break;
        }
        case'queue':messageId=store.accept(pair,sender,'待接续的新消息',randomUUID()).id;break;
        case'send':
          await (broker as unknown as {signalCodexWake(p:Peer,e:Endpoint):Promise<unknown>}).signalCodexWake(peer(),route);
          break;
        default:assert.fail('没有回放 '+where);
      }
      const current=held(),marker=store.setting<{leaseId:string}>('takeoverResumed:'+id);
      assert.equal(marker?.leaseId,state.phase==='resumed'?lease.id:undefined,where);
      assert.equal(current?.id===lease.id,state.phase==='asserted'||state.phase==='open',where);
      assert.deepEqual(current?.foreign?.map(p=>p.procStart).sort()??[],state.foreign['#set'].map(k=>other[k as 'A'|'B'].procStart).sort(),where);
      assert.equal(takeovers.wait(id)?.reason==='foreign',!!state.foreign['#set'].length,where);
      if(state.phase==='asserted')assert.ok(current?.assertedAt,where);
      if(state.successor&&event==='poll')assert.ok(current?.resumeRevoked,where);

      const {quiet}=takeovers as unknown as {quiet:{samples:Map<string,{since:number;last:number}>}};
      const sample=quiet.samples.get(lease.id);
      assert.equal(sample?sample.last-sample.since:-1,state.age,where);
      if(state.pending)assert.equal(store.rooms.delivery(prior!)?.state,'unknown',where);
      if(messageId)assert.equal(store.message(messageId).state,state.mail==='submitted'?'contextObserved':'accepted',where);
      assert.equal(adapters.reduce((sum,a)=>sum+a.injected.length,0),state.mail==='submitted'?1:0,where);
      assert.equal(store.events().filter(e=>e.type==='takeover.returned').length,state.phase==='settled'?1:0,where);
      assert.ok(adapters.every(a=>!a.runtimeReleased),where);
    }
  });
}
