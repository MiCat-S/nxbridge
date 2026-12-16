import test from 'node:test';
import assert from 'node:assert/strict';
import {appendFileSync,mkdirSync,writeFileSync} from 'node:fs';
import path from 'node:path';
import { CodexWakeSignals, CODEX_WAKE_RETRY_MS, codexWakeScope } from '../hosts/codex/codex-wake.js';
import { codexContextReceipts } from '../hosts/codex/adapter.js';
import {catchUpCodexTurnEvidence,readCodexTurnEvidence} from '../hosts/codex/codex-turn-evidence.js';
import {patrolHeader,PatrolReads} from '../hosts/codex/codex-patrol-reads.js';
import {roomNoticeScope} from '../broker/health/contracts.js';
import {registration} from './support/registration.js';
import { fixture } from './support/broker-fixture.js';
import {temporary} from './support/temporary.js';

test('历史路径发现共用短期命中与未命中，显式路径和代次改变立即生效，歧义不能被吞掉',t=>{
  t.mock.timers.enable({apis:['Date'],now:1000000});
  const {store,broker,x}=fixture(t),home=temporary(t),sessions=path.join(home,'sessions');
  const {codexTranscript}=broker as unknown as {codexTranscript(peer:typeof x,limited?:boolean):string|undefined};
  const endpoint={...store.endpoint(x.id)!,configHome:home};
  store.saveEndpoint(endpoint);
  mkdirSync(sessions);const file=path.join(sessions,x.sessionId+'.jsonl');
  assert.equal(codexTranscript(x,true),undefined);
  writeFileSync(file,'');
  assert.equal(codexTranscript(x),undefined);
  t.mock.timers.tick(5001);
  assert.equal(codexTranscript(x),file);
  store.setSetting('codexTranscript:'+x.id,{sessionId:x.sessionId,file:'explicit'});
  assert.equal(codexTranscript(x),'explicit');
  store.setSetting('codexTranscript:'+x.id,null);
  writeFileSync(path.join(sessions,'rollout-later-'+x.sessionId+'.jsonl'),'');
  assert.equal(codexTranscript(x),file);
  store.deactivate(x.id,endpoint.epoch);
  store.saveEndpoint({...endpoint,epoch:'next'});
  assert.equal(codexTranscript(x,true),undefined);
  assert.throws(()=>codexTranscript(x),{code:'session_ambiguous'});
});

test('专用宿主一批只唤醒一次；忽略取件后有限重试，重启协调器也不能无限重试',async t=>{
  t.mock.timers.enable({apis:['Date'],now:1000000});
  const f=fixture(t),pair=f.store.pair(f.c.id,f.x.id),first=f.store.accept(pair,f.c,'正文甲','a');f.store.accept(pair,f.c,'正文乙','b');
  f.store.saveEndpoint({...f.store.endpoint(f.x.id)!,address:'ws://remote-test'});
  await f.broker.pump();await f.broker.pump();assert.equal(f.codex.woken.length,1);assert.equal(f.store.message(first.id).state,'accepted');assert.equal(f.store.message(first.id).attempts,0);
  for(let i=0;i<3;i++){t.mock.timers.tick(CODEX_WAKE_RETRY_MS);await f.broker.pump();}
  assert.equal(f.codex.woken.length,3);assert.equal(f.store.pendingCount(f.x.id),2);
  const resumed=new CodexWakeSignals(f.store);let repeated=0;
  t.mock.timers.tick(CODEX_WAKE_RETRY_MS);await resumed.signal(f.x.id,resumed.status(f.x.id)!.scope,first.id,async()=>{repeated++;});assert.equal(repeated,0);
  await f.broker.pump();assert.ok(JSON.stringify(f.broker.status()).includes('pickup_exhausted'));
});

test('部分取件保留整批退避，末条被原生回执结清后新来信立即获得自己的预约',async t=>{
  t.mock.timers.enable({apis:['Date'],now:1000000});
  const {store,broker,c,x,codex}=fixture(t),pair=store.pair(c.id,x.id);
  store.saveEndpoint({...store.endpoint(x.id)!,address:'ws://remote-test'});
  const first=store.accept(pair,c,'第一条','first'),last=store.accept(pair,c,'第二条','last');
  await broker.pump();
  store.transition(first.id,'contextObserved');
  const next=store.accept(pair,c,'新来信','new');
  await broker.pump();assert.equal(codex.woken.length,1);
  store.transition(last.id,'contextObserved');
  await broker.pump();assert.equal(codex.woken.length,2);
  const wake=new CodexWakeSignals(store).status(x.id)!;
  assert.equal(wake.anchor,next.id);assert.equal(wake.attempts,1);
});

test('旧未读保留时只有新到的配对正文能重开取件，部分取走不补次数',async t=>{
  t.mock.timers.enable({apis:['Date'],now:1000000});
  const {store,broker,c,x,codex}=fixture(t),pair=store.pair(c.id,x.id);
  store.saveEndpoint({...store.endpoint(x.id)!,address:'ws://remote-test'});
  const send=(id:string)=>store.accept(pair,c,id,id);
  const old=send('old');send('same-batch');
  await broker.pump();
  send('during-backoff');await broker.pump();assert.equal(codex.woken.length,1);
  const tick=async()=>{t.mock.timers.tick(CODEX_WAKE_RETRY_MS);await broker.pump();};
  await tick();await tick();await tick();
  assert.equal(codex.woken.length,3);
  const next=send('next'),last=send('last');
  const restored=new CodexWakeSignals(store),scope=restored.status(x.id)!.scope;
  assert.equal(restored.pairPickup(x.id,scope)?.anchor,next.id);
  await broker.pump();await broker.pump();
  assert.equal(codex.woken.length,4);
  store.transition(next.id,'contextObserved');
  await tick();await tick();await tick();
  assert.equal(codex.woken.length,6);
  store.transition(last.id,'contextObserved');await tick();
  assert.equal(codex.woken.length,6,'不能退回更早的未读消息再次唤醒');
  assert.equal(store.message(old.id).state,'accepted');
  assert.equal(store.message(old.id).attempts,0);
  send('later');await broker.pump();assert.equal(codex.woken.length,7);
});

test('旧版已耗尽预约遇到新来信后沿用原收件顺序，提交前已取走新消息则撤销',async t=>{
  t.mock.timers.enable({apis:['Date'],now:1000000});
  const {store,broker,c,x,codex}=fixture(t),pair=store.pair(c.id,x.id);
  const endpoint={...store.endpoint(x.id)!,address:'ws://remote-test'};
  store.saveEndpoint(endpoint);
  const first=store.accept(pair,c,'旧未读','legacy');
  store.accept(pair,c,'旧批次第二条','legacy-second');
  const old={scope:codexWakeScope(x,endpoint,pair),anchor:first.id,attempts:3,at:Date.now(),exhausted:true};
  store.setSetting('codexWake:'+x.id,old);
  await broker.pump();assert.equal(codex.woken.length,0);
  t.mock.timers.tick(1);
  const fresh=store.accept(pair,c,'新消息','fresh');
  const wake=codex.wake.bind(codex);
  t.mock.method(codex,'wake',async(...args:Parameters<typeof wake>)=>{
    store.transition(fresh.id,'contextObserved');
    await wake(...args);
  });
  await broker.pump();
  assert.equal(store.message(fresh.id).state,'contextObserved');
  assert.equal(codex.woken.length,0);
  assert.deepEqual(store.setting('codexWake:'+x.id),old);
});

test('忙碌轮次中断不认领消息；原窗口下一次取件只消费一次，旧 queued 不自动重放',async t=>{
  const f=fixture(t),pair=f.store.pair(f.c.id,f.x.id),old=f.store.accept(pair,f.c,'旧版本不确定输出','old');f.store.claim(old.id);f.store.transition(old.id,'runtimeQueued');
  f.store.updatePeer(f.x.id,{state:'busy'});const pending=f.store.accept(pair,f.c,'新协议正文','new');
  await f.broker.pump();assert.equal(f.codex.woken.length,0);assert.equal(f.store.message(pending.id).state,'accepted');
  f.codex.emit('interrupted','x','unix://test-server');await f.broker.pump();assert.equal(f.store.message(pending.id).state,'accepted');
  f.store.updatePeer(f.x.id,{state:'ready'});await f.broker.pump();assert.equal(f.codex.woken.length,1);
  const actor={host:'codex' as const,sessionId:'x',callId:'real-pickup'},result=f.broker.receive(actor) as any;
  assert.deepEqual(result.messages,[]);assert.equal(f.store.message(pending.id).state,'contextObserved');assert.deepEqual(f.broker.receive(actor),result);assert.equal((f.broker.receive({...actor,callId:'next'}) as any).messages.length,0);assert.equal(f.store.message(old.id).state,'runtimeQueued');
});

test('旧配对 Codex 等待原生投递状态期间开始额度暂停，最后准入不会认领或提交',async t=>{
  const f=fixture(t),pair=f.store.pair(f.c.id,f.x.id),message=f.store.accept(pair,f.c,'等额度恢复','provider-race');
  f.store.updatePeer(f.x.id,{state:'ready'});
  const original=f.codex.injectionState.bind(f.codex);
  const probe=t.mock.method(f.codex,'injectionState',async(...args:Parameters<typeof original>)=>{
    const state=await original(...args);
    f.broker.providerPauses.ledger.setMember(f.x.id,{kind:'quota',attempts:1,configFingerprint:'fixture',
      observedAt:Date.now(),resumeAt:Date.now()+60000});
    return state;
  });
  await f.broker.pump();
  assert.ok(probe.mock.callCount()>0);
  assert.equal(f.codex.injected.length,0);
  assert.equal(f.store.message(message.id).state,'accepted');
  assert.equal(f.store.message(message.id).attempts,0);
  const pickup=f.broker.receive({host:'codex',sessionId:f.x.sessionId!,callId:'active-pickup'}) as {messages:unknown[]};
  assert.equal(pickup.messages.length,1,'已运行的轮次仍可主动取件');
});

for(const nativeState of ['alive','dead'] as const)test('短时探测失败只在原生进程已退出时撤销线路 '+nativeState,async t=>{
  const f=fixture(t),pair=f.store.pair(f.c.id,f.x.id);
  f.store.accept(pair,f.c,'探测后实际投递','after-probe');
  f.store.saveEndpoint({...f.store.endpoint(f.x.id)!,address:'ws://remote-test'});
  t.mock.method(f.codex,'probe',async()=>({state:'blocked',nativeState,reasons:['timeout'],checked_at:Date.now()}));
  await f.broker.pump();
  assert.equal(f.codex.woken.length,nativeState==='alive'?1:0);
  assert.equal(!!f.store.endpoint(f.x.id)?.active,nativeState==='alive');
});

test('唤醒预约有轮次编号时必须核对同一轮终态；提交中的回调不能覆盖完成',async t=>{
  const {store,x}=fixture(t),signals=new CodexWakeSignals(store,()=>1000);
  await signals.signal(x.id,'scope','anchor',async accepted=>{
    assert.equal(signals.complete(x.id,'scope','native-turn'),false);
    accepted('native-turn');assert.equal(signals.status(x.id)?.turnId,'native-turn');
    assert.equal(signals.pending(x.id),undefined);
    assert.equal(signals.inFlight(x.id),true);
    assert.equal(signals.restartCandidate(x.id,'scope'),undefined);
    accepted('later-turn');
    throw Error('提交后的额外确认失败');
  });
  assert.equal(signals.inFlight(x.id),false);
  assert.deepEqual(signals.status(x.id),{scope:'scope',anchor:'anchor',attempts:1,at:1000,turnId:'native-turn',completed:true});
  assert.deepEqual(store.events().filter(event=>String(event.type).startsWith('wake.')).map(event=>event.type),['wake.completed']);
});

for(const room of [false,true])test('完成原生唤醒后仍然保留未读锚点的重试退避及上限：'+room,async t=>{
  const {store,x}=fixture(t),scope='scope',anchor='anchor';
  let now=1000;
  const clock=()=>now,first=new CodexWakeSignals(store,clock);
  const signal=(signals:CodexWakeSignals,submit:(accepted:(turnId:string)=>void)=>Promise<void>)=>
    room?signals.signalRoom(x.id,scope,anchor,submit):signals.signal(x.id,scope,anchor,submit);
  await signal(first,async accepted=>accepted('first'));
  const restored=new CodexWakeSignals(store,clock);
  assert.equal(restored.complete(x.id,'old-scope','first'),false);
  assert.equal(restored.complete(x.id,scope,'different-turn'),false);
  assert.deepEqual(restored.pendingTurnIds(x.id,scope),['first']);
  assert.equal(restored.complete(x.id,scope,'first'),true);
  assert.equal(restored.complete(x.id,scope,'first'),false);
  assert.deepEqual(restored.pendingTurnIds(x.id,scope),[]);
  assert.equal(restored.pending(x.id),undefined);
  let retries=0;
  const submit=async(accepted:(id:string)=>void)=>accepted('retry-'+ ++retries);
  await signal(restored,submit);
  assert.equal(retries,0);
  for(let attempt=0;attempt<3;attempt++){
    now+=CODEX_WAKE_RETRY_MS;
    await signal(restored,submit);
    if(attempt<2)assert.equal(restored.complete(x.id,scope,'retry-'+retries),true);
  }
  assert.equal(retries,2);
  if(room)assert.equal(restored.roomChoice(x.id,scope,[anchor],()=>true).hasBudget,false);
  else assert.equal(restored.status(x.id)?.exhausted,true);
});

test('原生通知只结算当前运行时订阅上成功结束的精确轮次',async t=>{
  const {store,broker,codex,x,c}=fixture(t),endpoint=store.endpoint(x.id)!;
  store.pair(c.id,x.id);
  const scope=codexWakeScope(x,endpoint,store.cooperationFor(x.id)!);
  const key='codexWake:'+x.id,wake={scope,anchor:'anchor',attempts:2,at:1,turnId:'wake-turn'};
  const subscription={},runtime={pid:endpoint.pid,procStart:endpoint.procStart};
  codex.deliveryTurnSubscription=()=>subscription;
  store.setSetting(key,wake);
  const complete=(turnId:string,status:string,lease=subscription,source=runtime,threadId=x.sessionId)=>
    codex.emit('native',{address:endpoint.address,runtime:source,subscription:lease,message:{method:'turn/completed',params:{threadId,turn:{id:turnId,status}}}});
  complete('other-turn','completed');
  complete('wake-turn','interrupted');complete('wake-turn','failed');
  complete('wake-turn','completed',{});
  complete('wake-turn','completed',subscription,{...runtime,procStart:'other-process'});
  complete('wake-turn','completed',subscription,runtime,'other-thread');
  store.saveEndpoint({...endpoint,bindingEpoch:'other-binding'});
  complete('wake-turn','completed');
  assert.deepEqual(store.setting(key),wake);
  store.saveEndpoint(endpoint);
  complete('wake-turn','completed');
  assert.deepEqual(store.setting(key),{...wake,completed:true});
  await broker.pump();
});

test('重启预检从旧持久预约补证，可跨过之后多轮历史并保留无证的请求',async t=>{
  const {store,broker,x,c}=fixture(t);
  store.pair(c.id,x.id);store.updatePeer(x.id,{owner:'nxbridge'});
  const scope=codexWakeScope(x,store.endpoint(x.id)!,store.cooperationFor(x.id)!);
  const key='codexWake:'+x.id,wake={scope,anchor:'anchor',attempts:2,at:1,turnId:'original-wake'};
  store.setSetting(key,wake);
  const file=path.join(temporary(t),'rollout.jsonl');
  store.setSetting('codexTranscript:'+x.id,{sessionId:x.sessionId,file});
  const line=(type:string,turn_id:string,thread_id=x.sessionId)=>JSON.stringify({
    timestamp:'2026-12-01T08:34:12.000Z',type:'event_msg',payload:{type,turn_id,thread_id},
  })+'\n';
  const target=()=>broker.dispatch('codex.restart.target',{peer_id:x.id});
  writeFileSync(file,JSON.stringify({type:'session_meta',payload:{id:x.sessionId}})+'\n'+line('task_started',wake.turnId)
    +line('task_complete',wake.turnId,'other-thread')+line('turn_aborted',wake.turnId),'utf8');
  await assert.rejects(target,{code:'delivery_unsettled'});
  assert.deepEqual(store.setting(key),wake);
  appendFileSync(file,line('task_started',wake.turnId)+line('task_complete',wake.turnId)
    +Array.from({length:12},(_,i)=>line('task_started','other-'+i)+line('task_complete','other-'+i)).join('')
    +line('task_started','latest')+line('turn_aborted','latest'),'utf8');
  await target();
  assert.deepEqual(store.setting(key),{...wake,completed:true});
});

test('旧唤醒回合在八兆字节尾部之外时，重启预检跨批读取并在完整历史核验后放行',async t=>{
  const {store,broker,x,c}=fixture(t);
  store.pair(c.id,x.id);store.updatePeer(x.id,{owner:'nxbridge'});
  const scope=codexWakeScope(x,store.endpoint(x.id)!,store.cooperationFor(x.id)!);
  const key='codexWake:'+x.id,wake={scope,anchor:'anchor',attempts:2,at:1,turnId:'original-wake'};
  const file=path.join(temporary(t),'rollout.jsonl');
  store.setSetting(key,wake);store.setSetting('codexTranscript:'+x.id,{sessionId:x.sessionId,file});
  const row=(payload:object)=>JSON.stringify({type:'event_msg',timestamp:'2026-12-01T08:34:12.000Z',payload})+'\n';
  writeFileSync(file,JSON.stringify({type:'session_meta',payload:{id:x.sessionId}})+'\n'
    +row({type:'task_started',turn_id:wake.turnId})+row({type:'task_complete',turn_id:wake.turnId})
    +row({type:'token_count',padding:'x'.repeat(1024*1024)}).repeat(9),'utf8');
  const tail=await readCodexTurnEvidence(file,x.sessionId!);
  assert.deepEqual(tail.turns,[]);
  const target=()=>broker.dispatch('codex.restart.target',{peer_id:x.id});
  await assert.rejects(target,{code:'delivery_unsettled'});
  assert.deepEqual(store.setting(key),wake);
  await assert.rejects(target,{code:'delivery_unsettled'});
  assert.deepEqual(store.setting(key),wake);
  await target();
  assert.deepEqual(store.setting(key),{...wake,completed:true});
});

test('冷历史巡检共享硬上限，跨轮分摊并在下一轮优先处理小追加',t=>{
  let now=0;
  t.mock.method(performance,'now',()=>now);
  const reads=new PatrolReads(),chunk=64*1024,large=8*1024*1024;
  const first=reads.claim(large);
  assert.equal(first,6*1024*1024);assert.equal(reads.claim(large),0);
  assert.equal(reads.claim(275,'small'),0);
  now+=5000;
  const next=reads.claim(large);
  assert.equal(next,first/2);assert.equal(reads.claim(large),next-275);
  assert.equal(reads.claim(275,'small'),275);
  for(let i=0;i<150;i++)assert.equal(reads.claim(chunk,'peer'+i),0);
  now+=5000;
  assert.equal(reads.claim(1,'later'),0);
  for(let i=0;i<150;i++)assert.equal(reads.claim(chunk,'peer'+i),i<96?chunk:0);
  now+=5000;
  for(let i=96;i<150;i++)assert.equal(reads.claim(chunk,'peer'+i),chunk);
  now+=15000;assert.equal(reads.claim(large),first);
});

test('大首行与其他读取竞争时仍能在有限轮次完成身份核验',async t=>{
  let now=0;t.mock.method(performance,'now',()=>now);
  const reads=new PatrolReads(),limit=6*1024*1024,chunk=64*1024;
  const bytes=Buffer.from(JSON.stringify({type:'session_meta',payload:{id:'busy',text:'x'.repeat(3*chunk)}})+'\n');
  const read=()=>patrolHeader(async(start,n)=>bytes.subarray(start,start+n),bytes.length,'busy',reads);
  reads.claim(limit-chunk);
  assert.equal(await read(),null);
  now+=5000;
  assert.equal(reads.claim(limit),limit-bytes.length);
  assert.equal((await read())?.end,bytes.length);
  assert.equal(reads.claim(1),0);
});

test('巡检无额度与回扫旧唤醒都保留扫描状态，并发维护能接续读完',async t=>{
  const {broker,x}=fixture(t),history=(broker as any).codexWake.history,patrol=new PatrolReads();
  t.mock.method(performance,'now',()=>0);
  const file=path.join(temporary(t),'wake.jsonl'),targets=['first'];
  const event=(payload:object)=>JSON.stringify({type:'event_msg',timestamp:'2026-12-01T08:34:12.000Z',payload})+'\n';
  writeFileSync(file,JSON.stringify({type:'session_meta',payload:{id:x.sessionId}})+'\n'
    +event({type:'task_started',turn_id:'first'})+event({type:'task_complete',turn_id:'first'})
    +event({type:'token_count',padding:'x'.repeat(1024*1024)}).repeat(9));
  const read=(mode:string,limit?:PatrolReads)=>history.read(x.id,'scope',file,x.sessionId,targets,()=>true,mode,limit);
  assert.equal((await read('patrol')).caughtUp,true);
  assert.equal(history.state(x.id),'scanning');
  patrol.claim(8*1024*1024);
  assert.equal((await read('patrol',patrol)).bytesRead,0);
  assert.equal(history.state(x.id),'scanning');
  const [deferred,verified]=await Promise.all([read('patrol',patrol),read('verify')]);
  assert.equal(deferred.bytesRead,0);assert.ok(verified.bytesRead>0);
  await read('verify');assert.equal(history.state(x.id),'closed');
});

test('失败和中断只证明唤醒已结束，巡检续扫与重建协调器共用边界，空闲不回扫',async t=>{
  const {store,broker,x,c}=fixture(t);
  store.pair(c.id,x.id);store.updatePeer(x.id,{owner:'nxbridge'});
  const endpoint=store.endpoint(x.id)!,peer=store.peer(x.id),sessionId=x.sessionId!;
  const scope=codexWakeScope(x,endpoint,store.cooperationFor(x.id)!);
  const file=path.join(temporary(t),'rollout.jsonl'),targets=['failed','interrupted'];
  const event=(payload:object)=>JSON.stringify({type:'event_msg',timestamp:'2026-12-01T08:34:12.000Z',payload})+'\n';
  const header=JSON.stringify({type:'session_meta',payload:{id:sessionId}})+'\n';
  const pad=event({type:'token_count',padding:'x'.repeat(1024*1024)});
  writeFileSync(file,header+event({type:'task_started',turn_id:'failed'})+event({type:'task_complete',turn_id:'failed',status:'failed'})
    +event({type:'task_started',turn_id:'interrupted'})+pad.repeat(9)+event({type:'turn_aborted',turn_id:'interrupted'})+pad.repeat(8));
  const wake={scope,anchor:'anchor',attempts:1,at:1,turnId:'failed'};
  store.setSetting('codexWake:'+x.id,wake);
  store.setSetting('subagentCompletions:'+x.id,{scope,seen:[],pending:[],unclosed:[{id:'prior',turnId:'interrupted'}]});
  const adapter=broker as any,history=adapter.codexWake.history;
  const refresh=adapter.refreshDelivery(undefined,false,true);
  const verify=()=>refresh.verify(peer,endpoint,{id:sessionId,path:file,turns:[]},undefined,()=>refresh.guard(peer,false));
  assert.deepEqual(refresh.deliveryTurns(peer),targets);
  await assert.rejects(verify,{code:'wake_turn_unverified'});
  assert.equal(history.state(x.id),'scanning');
  const checkpoint=()=>store.setting<{checkpoint:import('../hosts/codex/codex-turn-evidence.js').WakeScanCheckpoint}>('codexWakeScan:'+x.id)!.checkpoint;
  const first=checkpoint();
  assert.ok(first.position.offset>0&&first.position.offset<=8*1024*1024+header.length&&!first.complete);

  const clock=performance.now.bind(performance);let elapsed=0;
  t.mock.method(performance,'now',()=>clock()+elapsed);
  for(let i=0;i<32&&history.state(x.id)==='scanning';i++){
    elapsed+=5000;await adapter.observeCodexHistory(peer);
  }
  assert.equal(history.state(x.id),'closed');
  assert.deepEqual(store.setting('codexWake:'+x.id),wake);
  assert.equal(checkpoint().complete,true);
  const fresh=async(suffix:string):Promise<typeof import('../hosts/codex/codex-turn-evidence.js')>=>import('../hosts/codex/codex-turn-evidence.js?'+suffix);
  const cold=await fresh('cold'),resumed=await cold.catchUpCodexTurnEvidence(file,sessionId,undefined,targets,{checkpoint:checkpoint()});
  assert.equal(resumed.bytesRead,0);
  assert.deepEqual(resumed.wakeClosure?.closed,targets);
  assert.deepEqual(resumed.completedTargets,[]);
  const interrupted=await fresh('partial');
  let evidence=await interrupted.catchUpCodexTurnEvidence(file,sessionId,undefined,targets,{checkpoint:first});
  for(let i=0;i<16&&!evidence.caughtUp;i++)evidence=await interrupted.catchUpCodexTurnEvidence(file,sessionId,undefined,targets);
  assert.deepEqual(evidence.wakeClosure?.closed,targets);
  for(let i=0;i<3;i++)assert.equal((await history.read(x.id,scope,file,sessionId,targets,()=>true,'patrol')).bytesRead,0);
  await verify();refresh.guard(peer,true);
  const added=event({type:'task_started',turn_id:'new'})+event({type:'task_complete',turn_id:'new'});
  appendFileSync(file,added);
  const next=await fresh('extended');
  const extended=await next.catchUpCodexTurnEvidence(process.platform==='win32'?path.toNamespacedPath(file):file,sessionId,undefined,
    [...targets,'new'],{checkpoint:checkpoint(),requireClosure:true});
  assert.equal(extended.bytesRead,Buffer.byteLength(added));
  assert.deepEqual(extended.wakeClosure?.closed,[...targets,'new']);
  appendFileSync(file,event({type:'thread_rolled_back',num_turns:1}));
  assert.throws(()=>refresh.guard(peer,true),{code:'delivery_unsettled'});
  const revoked=await cold.catchUpCodexTurnEvidence(file,sessionId,undefined,targets);
  assert.deepEqual(revoked.wakeClosure?.closed,[]);
  assert.ok(revoked.bytesRead<1024);
  await assert.rejects(verify,{code:'wake_turn_unverified'});
});

test('失败轮次位于大历史尾部时，普通巡检不为取得成功回执而重新扫首部',async t=>{
  const file=path.join(temporary(t),'rollout.jsonl'),sessionId='tail-failed';
  const row=(payload:object)=>JSON.stringify({type:'event_msg',timestamp:'2026-12-01T08:34:12.000Z',payload})+'\n';
  writeFileSync(file,JSON.stringify({type:'session_meta',payload:{id:sessionId}})+'\n'
    +row({type:'token_count',padding:'x'.repeat(1024*1024)}).repeat(9)
    +row({type:'task_started',turn_id:'wake'})+row({type:'task_complete',turn_id:'wake',error:{message:'失败'}}));
  const read=()=>catchUpCodexTurnEvidence(file,sessionId,undefined,['wake']);
  const tail=await read();
  assert.equal(tail.caughtUp,true);assert.deepEqual(tail.completedTargets,[]);
  assert.equal((await read()).bytesRead,0);
});

test('指定轮次在大历史的尾部时，首批即可取得完成证据',async t=>{
  const file=path.join(temporary(t),'rollout.jsonl'),sessionId='old-session',target='new-wake';
  const row=(payload:object)=>JSON.stringify({type:'event_msg',timestamp:'2026-12-01T08:34:12.000Z',payload})+'\n';
  writeFileSync(file,JSON.stringify({type:'session_meta',payload:{id:sessionId}})+'\n'
    +row({type:'token_count',padding:'x'.repeat(1024*1024)}).repeat(17)
    +row({type:'task_started',turn_id:target})+row({type:'task_complete',turn_id:target}),'utf8');
  const evidence=await catchUpCodexTurnEvidence(file,sessionId,undefined,[target]);
  assert.equal(evidence.caughtUp,true);
  assert.equal(evidence.bytesRead,8*1024*1024);
  assert.deepEqual(evidence.completedTargets,[target]);
});

for(const later of ['overlapping-start','mismatched-completion'] as const)test('后续轮次缺少终态不撤销更早已结束的唤醒：'+later,async t=>{
  const file=path.join(temporary(t),'rollout.jsonl'),sessionId='completed-before-crash',target='settled-wake';
  const row=(payload:object)=>JSON.stringify({type:'event_msg',timestamp:'2026-12-01T08:34:12.000Z',payload})+'\n';
  const finish=later==='overlapping-start'?{type:'task_started',turn_id:'after-crash'}:{type:'task_complete',turn_id:'unmatched-end'};
  writeFileSync(file,JSON.stringify({type:'session_meta',payload:{id:sessionId}})+'\n'
    +row({type:'task_started',turn_id:target})+row({type:'task_complete',turn_id:target})
    +row({type:'task_started',turn_id:'crashed-open'})+row(finish),'utf8');
  const read=()=>catchUpCodexTurnEvidence(file,sessionId,undefined,[target,'crashed-open',finish.turn_id]);
  const evidence=await read();
  assert.equal(evidence.caughtUp,true);
  assert.deepEqual(evidence.completedTargets,[target],'上下文边界不确定只否定涉及的轮次，不能抹掉独立完成事实');
  assert.equal((await read()).bytesRead,0);
  assert.deepEqual((await read()).completedTargets,[target]);
  appendFileSync(file,row({type:'task_started',turn_id:target}),'utf8');
  assert.deepEqual((await read()).completedTargets,[],'目标轮次自身重新开始时，不能继承上下文重置前的完成证明');
});

for(const change of ['rollback','rollback-missing-count','rollback-invalid-time','truncate','corrupt'] as const)test('物理唤醒完成不被上下文回滚撤销，历史截断或损坏仍使证据失效：'+change,async t=>{
  const file=path.join(temporary(t),'rollout.jsonl'),sessionId='old-session',target='old-wake';
  const header=JSON.stringify({type:'session_meta',payload:{id:sessionId}})+'\n';
  const row=(payload:object)=>JSON.stringify({type:'event_msg',timestamp:'2026-12-01T08:34:12.000Z',payload})+'\n';
  const large=row({type:'token_count',padding:'x'.repeat(1024*1024)}).repeat(9);
  writeFileSync(file,header+row({type:'task_started',turn_id:target})+row({type:'task_complete',turn_id:target})+large,'utf8');
  const read=()=>catchUpCodexTurnEvidence(file,sessionId,undefined,[target]);
  const tail=await read();
  assert.equal(tail.caughtUp,true);
  assert.deepEqual(tail.completedTargets,[]);
  const partial=await read();
  assert.equal(partial.caughtUp,false);
  assert.equal(partial.bytesRead,8*1024*1024);
  assert.deepEqual(partial.completedTargets,[target]);
  if(change==='rollback')appendFileSync(file,row({type:'thread_rolled_back',num_turns:1}),'utf8');
  else if(change==='rollback-missing-count')appendFileSync(file,row({type:'thread_rolled_back'}),'utf8');
  else if(change==='rollback-invalid-time')appendFileSync(file,JSON.stringify({type:'event_msg',timestamp:'invalid',payload:{type:'thread_rolled_back',num_turns:1}})+'\n','utf8');
  else if(change==='corrupt')appendFileSync(file,'{"broken":\n','utf8');
  else writeFileSync(file,header+row({type:'token_count'}),'utf8');
  const complete=await read();
  assert.equal(complete.caughtUp,true);
  assert.deepEqual(complete.completedTargets,change==='rollback'?[target]:[]);
  assert.deepEqual(complete.turns,[],'上下文来源仍然重置，不能把完成证明当作任务来源');
  assert.equal((await read()).bytesRead,0);
});

test('未取得轮次编号的旧房间预约只因当前可见的待投递通知阻止重启核验',async t=>{
  const {store,broker,x,c}=fixture(t),endpoint=store.endpoint(x.id)!;
  const other=store.register(registration('claude','room-member'));
  const room=store.rooms.create([x.id,c.id,other.id]),member=store.cooperationFor(x.id)!;
  store.updatePeer(x.id,{owner:'nxbridge'});
  const scope=codexWakeScope(x,endpoint,member);
  const key='codexWake:'+x.id,wake={scope,anchor:'anchor',attempts:1,at:1};
  store.setSetting(key,wake);
  const noticeScope=roomNoticeScope(room.id,member.membershipId,x,endpoint.epoch);
  const pending={state:'pending',tier:4,wake:true,message:'待处理通知'} as const;
  broker.deliveryHealth.enqueue(room.id,x.id,{...pending,id:'old-pair',kind:'delivery',scope:noticeScope});
  const target=()=>broker.dispatch('codex.restart.target',{peer_id:x.id});
  await target();
  assert.deepEqual(store.setting(key),wake,'只有原生停机前核验可以结算没有轮次编号的预约');
  broker.deliveryHealth.enqueue(room.id,x.id,{...pending,id:'current-room',kind:'room:question_result',scope:noticeScope});
  await assert.rejects(target,{code:'delivery_unsettled'});
  assert.deepEqual(store.setting(key),wake);
});

test('同一会话的新轮次只解除已完成取件的重启阻塞，保留原预算和未知投递',async t=>{
  const {store,broker,x,c}=fixture(t),pair=store.pair(c.id,x.id);
  const peer=store.updatePeer(x.id,{owner:'nxbridge'}),endpoint=store.endpoint(x.id)!;
  const scope=codexWakeScope(peer,endpoint,store.cooperationFor(x.id)!);
  const key='codexWake:'+x.id,file=path.join(temporary(t),'rollout.jsonl');
  store.setSetting('codexTranscript:'+x.id,{sessionId:x.sessionId,file});
  const a=store.accept(pair,c,'先到','first'),b=store.accept(pair,c,'后到','second');
  const wake={scope,anchor:a.id,at:Date.now()-10000,attempts:3,through:store.lastPendingOrder(x.id),exhausted:true,error:'未收到确认'};
  store.setSetting(key,wake);
  const observe=()=>(broker as any).observeCodexWake(peer,endpoint);
  const start=(at:number,thread_id=x.sessionId)=>JSON.stringify({type:'session_meta',payload:{id:x.sessionId}})+'\n'+
    JSON.stringify({type:'event_msg',timestamp:new Date(at).toISOString(),payload:{type:'task_started',turn_id:'new',thread_id}})+'\n';
  const later=JSON.stringify({type:'event_msg',timestamp:new Date(wake.at+3).toISOString(),payload:{type:'task_complete',turn_id:'new'}})+'\n'+
    JSON.stringify({type:'event_msg',timestamp:new Date(wake.at+4).toISOString(),payload:{type:'task_started',turn_id:'later'}})+'\n';
  writeFileSync(file,start(wake.at+1)+later);
  store.transition(a.id,'contextObserved','已收取');store.transition(b.id,'unknown','等待补证');
  await observe();assert.deepEqual(store.setting(key),wake);
  assert.equal(store.message(b.id).state,'unknown');
  store.transition(b.id,'contextObserved','已收取');
  for(const row of [start(wake.at)+later,start(wake.at+1,'other')+later,start(wake.at+1)]){
    writeFileSync(file,row);
    await observe();assert.deepEqual(store.setting(key),wake);
  }
  writeFileSync(file,start(wake.at+2)+later);
  store.saveEndpoint({...endpoint,bindingEpoch:'other-binding'});
  await observe();assert.deepEqual(store.setting(key),wake);
  store.saveEndpoint(endpoint);
  await observe();assert.deepEqual(store.setting(key),{...wake,completed:true});
});

test('配对升级后仍检查原批次内的每份投递，旧进程退出证明只适用于原绑定和原预约',async t=>{
  const {store,broker,x,c}=fixture(t),pair=store.pair(c.id,x.id);
  const peer=store.updatePeer(x.id,{owner:'nxbridge',state:'ready'}),endpoint=store.endpoint(x.id)!;
  const old={...endpoint,epoch:'previous',active:false,pid:2147483647,procStart:'1',managedSessionId:x.sessionId!};
  const a=store.accept(pair,c,'先到','first'),b=store.accept(pair,c,'后到','second');
  const key='codexWake:'+x.id,member=store.cooperationFor(x.id)!;
  const wake={scope:codexWakeScope(peer,old,member),anchor:a.id,at:1,attempts:1,through:store.lastPendingOrder(x.id)};
  store.setSetting(key,wake);store.transition(a.id,'contextObserved');
  const third=store.register(registration('claude','third'));
  store.rooms.promotePair(pair.id,third.id,store.rooms.room(pair.id)!.revision);
  const proof=()=>(broker as any).priorWakeProof(peer,endpoint);
  store.saveEndpoint({...old,bindingEpoch:'other'});
  assert.equal(await proof(),undefined);
  store.saveEndpoint(old);
  const priorWake=await proof();
  const guard=()=>(broker as any).restartGuard(peer,endpoint,undefined,false,undefined,{priorWake});
  assert.throws(guard,{code:'delivery_unsettled'});
  const copy=store.rooms.deliveryFor(b.id,peer.id)!;
  assert.ok(store.rooms.transition(copy,'contextObserved',{}));
  guard();assert.deepEqual(store.setting(key),wake);
  store.setSetting(key,{...wake,at:2});
  assert.throws(guard,{code:'delivery_unsettled'});
});

for(const oldRoom of [true,false])test('维护逐条核实已退役的端点与当前唤醒，收件箱积压和迟到的预约均保留：'+oldRoom,async t=>{
  const {store,broker,x,c}=fixture(t),pair=store.pair(c.id,x.id);
  const peer=store.updatePeer(x.id,{owner:'nxbridge',state:'ready'}),endpoint=store.endpoint(x.id)!;
  const old={...endpoint,epoch:'previous',active:false,pid:2147483647,procStart:'1',managedSessionId:x.sessionId!};
  store.saveEndpoint(old);
  const member=store.cooperationFor(x.id)!,a=store.accept(pair,c,'等待取件','first'),b=store.accept(pair,c,'排队中','second');
  const common='codexWake:'+x.id,room='roomCodexWake:'+x.id,scope=codexWakeScope(peer,old,member),current=codexWakeScope(peer,endpoint,member);
  const shared={scope:oldRoom?current:scope,anchor:a.id,at:1,attempts:1,turnId:'common'};
  const items=[a,b].map((m,index)=>({scope:oldRoom?scope:current,anchor:m.id,at:2,attempts:1,turnId:'room-'+index}));
  store.setSetting(common,shared);store.setSetting(room,{scope:items[0]!.scope,items});
  const prior=await (broker as any).priorWakeProof(peer,endpoint,true);
  const gate=(broker as any).refreshDelivery(prior);
  const turns=[shared,...items].map(item=>({id:item.turnId,status:'completed',items:[]}));
  await gate.verify(peer,endpoint,{id:x.sessionId,turns},undefined,()=>{});
  gate.guard(peer,true);
  const later={...items[1]!,at:3};
  store.setSetting(room,{scope:later.scope,items:[items[0],later]});
  assert.throws(()=>gate.guard(peer,true),{code:'delivery_unsettled'});
  gate.completed();
  const remaining=store.setting<any>(room).items;
  assert.deepEqual(remaining,oldRoom?[later]:[{...items[0],completed:true},later]);
  assert.deepEqual(store.setting(common)??null,oldRoom?{...shared,completed:true}:null);
  for(const m of [a,b])assert.equal(store.message(m.id).state,'accepted');
});

test('子结果唤醒不被无关的旧投递阻塞，也不能用同轮开始或待处理通知补证',async t=>{
  const {store,broker,x,c}=fixture(t),other=store.register(registration('claude','room-member'));
  const room=store.rooms.create([x.id,c.id,other.id]),member=store.cooperationFor(x.id)!;
  const peer=store.updatePeer(x.id,{owner:'nxbridge'}),endpoint=store.endpoint(x.id)!;
  const scope=codexWakeScope(peer,endpoint,member),key='codexWake:'+x.id,file=path.join(temporary(t),'rollout.jsonl');
  const wake={scope,anchor:'children',at:Date.now()-10000,attempts:2,turnId:'wake-turn'};
  store.setSetting('codexTranscript:'+x.id,{sessionId:x.sessionId,file});
  store.setSetting(key,wake);
  const observe=()=>(broker as any).observeCodexWake(peer,endpoint);
  const start=(turn_id:string)=>JSON.stringify({type:'event_msg',timestamp:new Date().toISOString(),payload:{type:'task_started',turn_id}})+'\n';
  const header=JSON.stringify({type:'session_meta',payload:{id:x.sessionId}})+'\n';
  writeFileSync(file,header+start(wake.turnId));await observe();assert.deepEqual(store.setting(key),wake);
  const noticeScope=roomNoticeScope(room.id,member.membershipId,x,endpoint.epoch);
  broker.deliveryHealth.enqueue(room.id,x.id,{scope:noticeScope,id:'waiting',kind:'room:question_result',state:'pending',tier:4,wake:true,message:'待处理通知'});
  const waiting={...wake,anchor:'waiting'};
  store.setSetting(key,waiting);
  writeFileSync(file,header+start('later-turn'));await observe();assert.deepEqual(store.setting(key),waiting);
  store.setSetting(key,wake);await observe();assert.deepEqual(store.setting(key),{...wake,completed:true});
});

test('真实 MCP 工具完成历史能补证；失败工具、其他服务器及正文引用不能冒充回执',()=>{
  const item={type:'mcpToolCall',id:'native-mcp',server:'claude',tool:'receive_messages',status:'completed',result:{content:[{type:'text',text:JSON.stringify({messages:[{message_id:'one',message:'quoted-id'}]})}]}};
  assert.deepEqual(codexContextReceipts(item,'turn'),[{messageId:'one',turnId:'turn',itemId:'native-mcp'}]);
  for(const change of [{server:'other'},{tool:'send_message'},{status:'failed'},{error:{message:'失败'}},{result:{content:[{type:'text',text:'quoted-id'}]}}])assert.deepEqual(codexContextReceipts({...item,...change},'turn'),[]);
});
