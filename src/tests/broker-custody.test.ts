import test,{type TestContext} from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {Broker,type Adapters} from '../broker/coordinator.js';
import {reserveBrokerStartup} from '../broker/broker-startup.js';
import {UpgradeFence} from '../broker/upgrade-fence.js';
import type {CustodyAcquisition,ParkedCustody} from '../broker/broker-custody.js';
import {ownedCodexLease} from '../hosts/codex/codex-owned-routes.js';
import {acquireCodexGroups} from '../hosts/codex/codex-handoff.js';
import {modelTraces} from './support/model-traces.js';
import {DEFAULT_CONFIG} from '../config/defaults.js';
import {Questions} from '../integration/mcp/questions.js';
import {Store} from '../storage/store.js';
import {delay} from '../shared/time.js';
import {FakeAdapter} from './support/fake-adapter.js';
import {registration} from './support/registration.js';
import {temporaryDirectory} from './support/temporary.js';
import {ensureHome} from '../ipc/home.js';
import {listenBroker} from '../ipc/ipc.js';
import {waitForPartnerQuestion} from '../integration/mcp/question-wait.js';
import {once} from 'node:events';
import {WebSocketServer,type WebSocket} from 'ws';
import {CodexAdapter} from '../hosts/codex/adapter.js';
import {AgyAdapter} from '../hosts/agy/adapter.js';
import type {RoomServices} from '../broker/rooms/services.js';
import {StartupRoutes} from '../broker/startup-routes.js';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {existsSync,mkdirSync,writeFileSync} from 'node:fs';
import {setImmediate as yieldToIo} from 'node:timers/promises';
import {readCodexHistory} from '../hosts/codex/codex-history.js';
import type {BrokerHealthCoordinator} from '../broker/health/coordinator.js';
import {markerUntil} from '../broker/health/mod-inbox.js';
import type {BrokerLifecycleCoordinator} from '../broker/lifecycle/coordinator.js';
import {turnNativeScope} from '../broker/turn-end-evidence.js';
import {saveManagedRuntime} from '../hosts/managed-runtimes.js';
import {managedMarker} from '../install/installation.js';
import {processIdentity} from '../process/process.js';
import {codexRuntimeRoute} from '../hosts/codex/codex-lineage.js';
import type {CodexHooks} from '../broker/lifecycle/codex-hooks.js';
import {randomUUID} from 'node:crypto';
import {acquireHostControl} from '../hosts/host-control.js';
import type {CodexHookTrust} from '../hosts/codex/codex-hook-trust.js';

class HandoffAdapter extends FakeAdapter{
  pending=false;
  paused=false;
  failure?:Error;
  promoted:readonly string[]=[];
  pauseHandoff(){this.paused=true;return{pending:()=>this.pending,resume:()=>{this.paused=false;}};}
  async prepareHandoff(){}
  parkHandoff():ParkedCustody{
    if(this.failure)throw this.failure;
    return{offers:[],live:()=>false,release:()=>{},close:()=>{}};
  }
  async acquireHandoff(...[custody,,settled]:Parameters<CodexAdapter['acquireHandoff']>){
    for(const offer of custody.offers)settled?.([offer.memberId],this.promoted.includes(offer.memberId));
    return{promoted:this.promoted,transferred:this.promoted.length,held:custody.offers.length-this.promoted.length};
  }
  async connect(address:string){
    this.connected.push(address);
    return{request:async(...args:any[])=>({thread:{id:args[1]?.threadId,status:{type:'idle'},turns:[]}})};
  }
}
function incoming(f:ReturnType<typeof fixture>,ids=[f.x.id]):CustodyAcquisition{
  const controller=new AbortController();
  return {offers:ids.map(id=>({id,groupId:id,...ownedCodexLease({peer:f.store.peer(id),endpoint:f.store.endpoint(id)!})!})),
    signal:controller.signal,verify:async()=>true,resolve:async()=>{},close:()=>controller.abort()};
}

async function caughtUp(f:ReturnType<typeof fixture>,id=f.x.id){
  await (f.broker as unknown as {startupCatchups:Map<string,Promise<void>>}).startupCatchups.get(id);
}

function fixture(t:TestContext,handoffInProgress=()=>false,runtime?:ConstructorParameters<typeof Broker>[5]){
  const temp=temporaryDirectory(),home=temp.directory,file=path.join(home,'nxbridge.db'),store=new Store(file),codex=new HandoffAdapter(),claude=new FakeAdapter();
  const broker=new Broker(store,{...DEFAULT_CONFIG,implicit:'never'},{codex,claude} as unknown as Adapters,home,undefined,runtime,undefined,undefined,handoffInProgress);
  const c=store.register(registration('claude','c')),x=store.register(registration('codex','x')),pair=store.pair(c.id,x.id);

  store.saveEndpoint({...store.endpoint(x.id)!,runtimeId:'custody-fixture'});
  t.after(async()=>{await broker.stop();store.close();await temp.cleanup();});
  const cx={host:'codex' as const,sessionId:'x',callId:'ask'};
  const question=()=>broker.dispatch('question.create',{actor:cx,questions:[{id:'one',header:'方向',question:'如何继续？',options:[{label:'甲',description:'说明甲'},{label:'乙',description:'说明乙'}]}]}) as Promise<{request_id:string;expires_at:string}>;
  return{home,file,broker,store,codex,claude,c,x,pair,cx,question};
}


async function bindNativeFixture(f:ReturnType<typeof fixture>){
  const native=await processIdentity(process.pid);
  f.store.saveEndpoint({...f.store.endpoint(f.x.id)!,pid:native.pid,procStart:native.startedAt});
  return native;
}

test('交接预约与准备期间只暂缓过时协调器的模型提醒，状态和自动重启门禁保留',async t=>{
  let offering=false;
  const f=fixture(t,()=>offering,{entry:'fixture',generation:'old',buildId:'serving',windowsIndependent:true});
  const {home,store,broker,pair,x}=f;
  mkdirSync(path.join(home,'bin'));
  writeFileSync(path.join(home,'bin','runtime.json'),JSON.stringify({owner:managedMarker(home),buildId:'installed'}));
  const peer=store.updatePeer(x.id,{owner:'nxbridge'}),endpoint={...store.endpoint(x.id)!,configHome:home};
  store.saveEndpoint(endpoint);
  broker.pairAnomalies.integration(peer,{hookError:'hooks refresh',hookRuntime:codexRuntimeRoute(endpoint),hookTrustIssue:'hooks_restart_required'});
  const guard=(broker as unknown as {codexHooks:CodexHooks}).codexHooks;
  const status=()=>broker.status() as {capabilities:{integrationIssues:{state?:string;retry_command?:string}[]}};
  const observe=()=>broker.pairAnomalies.observe(pair,peer);
  const alertCount=()=>store.events().filter(event=>event.type==='health.pair.alert'&&(event.data as {factKey?:string}).factKey==='service_outdated').length;
  const release=await reserveBrokerStartup(home,await processIdentity(process.pid));t.after(release);
  const deferred=()=>{
    observe();assert.equal(alertCount(),0);
    assert.equal(broker.pairAnomalies.issues(peer.id).find(issue=>issue.factKey==='service_outdated')?.tier,1);
    assert.ok(status().capabilities.integrationIssues.some(issue=>issue.state==='service_outdated'&&issue.retry_command==='nxbridge update'));
    assert.throws(()=>guard.guard(peer,endpoint),{code:'service_outdated'});
  };
  deferred();await yieldToIo();
  const lock=new DatabaseSync(path.join(home,'run','broker-startup.db'));
  try{lock.exec('BEGIN EXCLUSIVE');deferred();}
  finally{if(lock.isTransaction)lock.exec('ROLLBACK');lock.close();}
  await release();await yieldToIo();
  observe();assert.equal(alertCount(),1);
  offering=true;
  observe();assert.equal(alertCount(),1);
  assert.equal(broker.deliveryHealth.peek(pair.id,f.c.id).some(notice=>notice.factKey==='service_outdated'),false);
  offering=false;
  observe();observe();assert.equal(alertCount(),2);
});

function publishedUpgrade(home:string){
  const buildId='new',directory=path.join(home,'runtime',buildId),entry=path.join(directory,'nxbridge.mjs');
  const owner=managedMarker(home),intent={buildId,createdAt:Date.now()-300000};
  mkdirSync(directory,{recursive:true});mkdirSync(path.join(home,'bin'),{recursive:true});
  writeFileSync(entry,'','utf8');
  writeFileSync(path.join(directory,'.nxbridge-runtime.json'),JSON.stringify({owner}));
  writeFileSync(path.join(directory,'publish.json'),JSON.stringify({owner:'nxbridge-publish-v1',buildId,version:'fixture',files:{'nxbridge.mjs':'test'},dependencies:{}}));
  writeFileSync(path.join(home,'bin','runtime.json'),JSON.stringify({owner,buildId,directory,entry}));
  writeFileSync(path.join(home,'setup-state.json'),JSON.stringify({brokerUpgradePending:intent}));
  return intent;
}

for(const during of [false,true])test('原生操作在预取'+(during?'期间':'之前')+'提交时，其他成员不停派，最后结算触发升级',async t=>{
  const {broker,store,x,home,codex}=fixture(t);
  const intent=publishedUpgrade(home),controls=broker.adapters.codex.nativeControls,epoch=controls.epoch;
  const changes:boolean[]=[],rooms={handoffReady:()=>true,drain:(value:boolean)=>changes.push(value),nativeBusy:()=>!!controls.pending};
  const internal=broker as unknown as {roomServices?:typeof rooms;upgradeFence:UpgradeFence;handoffRoutes():unknown[];
    upgradeStatus(ids:string[]):{waiting_for?:string;operation?:string}};
  let wakes=0,release:(()=>void)|undefined;
  internal.upgradeFence=new UpgradeFence(home,rooms,()=>intent,()=>{wakes++;});
  const start=()=>{release=controls.begin({memberId:x.id,operation:'restart'});};
  const prefetched=t.mock.method(codex,'prepareHandoff',async()=>{await yieldToIo();start();});
  const pause=t.mock.method(codex,'pauseHandoff');
  t.mock.method(internal,'handoffRoutes',()=>[{peer:x,endpoint:store.endpoint(x.id)}]);
  internal.roomServices=rooms;
  if(!during)start();
  await assert.rejects(broker.sealForHandoff({buildId:intent.buildId,updateId:'busy',signal:new AbortController().signal,
    commit:()=>assert.fail('不可转交的提交尚未完成')}),{code:'handoff_busy'});
  assert.equal(prefetched.mock.callCount(),Number(during));assert.equal(pause.mock.callCount(),0);
  assert.deepEqual(changes,[]);assert.equal(controls.epoch,epoch);assert.ok(controls.current(epoch));
  internal.roomServices=undefined;
  const other=store.register(registration('codex','other-actor'));
  const partner=store.register(registration('claude','another'));
  store.pair(partner.id,other.id);
  const scoped=internal.upgradeStatus([other.id,partner.id]);
  assert.equal(scoped.waiting_for,undefined);assert.equal(scoped.operation,'restart','其他房间只显示操作类型，不透露成员身份');
  const local=internal.upgradeStatus([x.id]);
  assert.ok(local.waiting_for);assert.equal(local.operation,'restart');
  const status=await broker.dispatch('status',{}) as {problems:{zh:string;quiet?:boolean}[]};
  const rows=status.problems.filter(value=>value.zh.includes('正在升级'));
  assert.equal(rows.length,1);assert.equal(rows[0]!.quiet,false);
  assert.ok(rows[0]!.zh.startsWith(`nxbridge 正在升级，等 ${local.waiting_for} 重启结束后自动完成，无需操作`));
  assert.match(rows[0]!.zh,/（已持续 \d+ 分钟）。$/);
  const finish=broker.adapters.claude.nativeControls.begin({memberId:partner.id,operation:'settings'});
  release!();release!();assert.equal(wakes,0);finish();finish();assert.equal(wakes,1);
});

test('已核验的升级跨交接重试保留同一时限，超时立即放行并保留原生转交门禁',async t=>{
  const {broker,store,x,home}=fixture(t,()=>false,{entry:'old',generation:'before',buildId:'old',windowsIndependent:true});
  const intent=publishedUpgrade(home),{buildId}=intent;
  const peer=store.updatePeer(x.id,{owner:'nxbridge'}),endpoint={...store.endpoint(x.id)!,configHome:home};
  store.saveEndpoint(endpoint);
  broker.pairAnomalies.integration(peer,{hookError:'hooks refresh',hookRuntime:codexRuntimeRoute(endpoint),hookTrustIssue:'hooks_restart_required'});
  let idle=false,now=0,paused=false;
  const changes:boolean[]=[],rooms={handoffReady:()=>idle,drain:(value:boolean)=>{paused=value;changes.push(value);}};
  const internal=broker as unknown as {roomServices:typeof rooms;upgradeFence:UpgradeFence;codexHooks:CodexHooks;
    upgradeIdle():boolean;admitted:number;hookReceipts:Map<string,unknown>};
  const {codexHooks}=internal;
  const issue=codexHooks.runtimeIssues([peer.id])[0]!;
  assert.equal(issue.state,'service_upgrading');assert.equal(issue.since,intent.createdAt);assert.equal(issue.retry_command,undefined);
  assert.doesNotMatch(issue.message,/nxbridge update/);assert.throws(()=>codexHooks.guard(peer,endpoint),{code:'handoff_retry'});
  internal.roomServices=rooms;
  internal.upgradeFence=new UpgradeFence(home,{...rooms,handoffReady:()=>internal.upgradeIdle()},()=>intent,()=>assert.fail('已有交接请求'),()=>now);
  const seal=(updateId:string,signal=new AbortController().signal)=>broker.sealForHandoff({updateId,signal,buildId,commit:()=>assert.ok(idle)});
  const abort=new AbortController(),first=assert.rejects(seal('one',abort.signal),{code:'handoff_drain_interrupted'});
  await yieldToIo();abort.abort();await first;assert.equal(paused,true);

  const second=assert.rejects(seal('two'),{code:'handoff_busy'});
  await yieldToIo();now+=120000;await second;assert.equal(paused,false);
  changes.length=0;
  const routes=t.mock.method(broker as any,'handoffRoutes',()=>[{peer,endpoint}]);
  const prepare=t.mock.method(broker.adapters.codex,'prepareHandoff',async()=>{});
  await assert.rejects(seal('three'),{code:'handoff_busy'});assert.deepEqual(changes,[]);
  assert.equal(routes.mock.callCount(),0);assert.equal(prepare.mock.callCount(),0);
  routes.mock.restore();prepare.mock.restore();
  await broker.dispatch('ping',{});
  idle=true;

  internal.admitted++;
  const clear=t.mock.method(globalThis,'clearTimeout'),timer=setTimeout(()=>assert.fail('旧回执定时器没有撤销'),5000);
  internal.hookReceipts.set('pending',{timer});
  assert.equal(internal.upgradeIdle(),true);
  try{(await seal('four')).close();assert.equal(internal.hookReceipts.size,0);assert.ok(clear.mock.calls.some(call=>call.arguments[0]===timer));}
  finally{clearTimeout(timer);}
  assert.throws(()=>store.setSetting('late','blocked'));
});

test('房间长操作在私有交接凭据到期前明确暂缓，沿用原停派预算',async t=>{
  const {home,broker}=fixture(t),intent=publishedUpgrade(home);
  let idle=false;
  const changes:boolean[]=[],rooms={handoffReady:()=>idle,drain:(paused:boolean)=>changes.push(paused)};
  const internal=broker as unknown as {roomServices:typeof rooms;upgradeFence:UpgradeFence};
  internal.roomServices=rooms;
  const request=()=>broker.sealForHandoff({updateId:'rooms',buildId:intent.buildId,signal:new AbortController().signal,
    commit:()=>assert.ok(idle)});
  await assert.rejects(request(),{code:'handoff_busy'});
  assert.equal(internal.upgradeFence.since,intent.createdAt);
  assert.deepEqual(changes,[true]);await broker.dispatch('ping',{});
  idle=true;(await request()).close();assert.deepEqual(changes,[true]);
});

test('旧入口接手已停派的房间后只有本次封存能放行，旧升级计时器不得抢先放行',async t=>{
  const {broker,home}=fixture(t);
  const changes:boolean[]=[],rooms={handoffReady:()=>false,drain:(value:boolean)=>changes.push(value)};
  const internal=broker as unknown as {roomServices:typeof rooms;upgradeFence:UpgradeFence};
  internal.roomServices=rooms;
  const intent={buildId:'new',createdAt:1};
  t.mock.timers.enable({apis:['setTimeout']});
  const fence=internal.upgradeFence=new UpgradeFence(home,rooms,()=>undefined);
  fence.begin(intent);
  const abort=new AbortController();
  const sealing=assert.rejects(broker.sealForHandoff({updateId:'legacy',signal:abort.signal,commit:()=>assert.fail()}),
    {code:'handoff_drain_interrupted'});
  t.mock.timers.tick(1000);
  assert.deepEqual(changes,[true]);
  abort.abort();t.mock.timers.tick(20);await sealing;
  assert.deepEqual(changes,[true,false]);
  t.mock.timers.reset();
});

test('交接进行时同步巡检阶段给身份查询留出 I/O，常态阶段不等待',async t=>{
  let offering=false,io=false;
  const {broker}=fixture(t,()=>offering);
  const internal=broker as unknown as {pumpStage:(stage:string,work:()=>void)=>Promise<boolean>};
  setImmediate(()=>{io=true;});
  await internal.pumpStage('fixture_fast',()=>{});assert.equal(io,false);
  offering=true;
  await internal.pumpStage('fixture_handoff',()=>{});assert.equal(io,true);
});

const barrier=()=>{
  let open!:()=>void;
  const wait=new Promise<void>(resolve=>{open=resolve;});
  return {wait,open};
};

function holdNativeProbe(f:ReturnType<typeof fixture>,entered:ReturnType<typeof barrier>,resume:ReturnType<typeof barrier>){
  const health=(f.broker as unknown as {runtimeHealth:BrokerHealthCoordinator}).runtimeHealth,probe=health.probeTurnHealth.bind(health);
  let first=true;
  health.probeTurnHealth=async(peer,endpoint)=>{
    const value=await probe(peer,endpoint);
    if(first){first=false;entered.open();await resume.wait;}
    return value;
  };
}

test('交接取消正在控制队列等待的只读信任检查，不需要原租约先释放',async t=>{
  const f=fixture(t),unlock=await acquireHostControl(process.execPath);
  const broker=f.broker as unknown as {hookTrust:CodexHookTrust;hookChecks:Map<string,Promise<void>>};
  f.broker.config.codexBinary=process.execPath;
  const check=broker.hookTrust.check(f.home,f.home).then(value=>{assert.equal(value,'unknown');});
  broker.hookChecks.set(f.x.id,check);
  void check.finally(()=>broker.hookChecks.delete(f.x.id));
  try{
    await delay(20);
    assert.equal(broker.hookChecks.size,1);
    const parked=await f.broker.sealForHandoff({updateId:'cancel-probe',signal:AbortSignal.timeout(3000),commit:()=>{}});
    parked.close();await check;assert.equal(broker.hookChecks.size,0);
  }finally{unlock();}
});

test('房间先排空时工具仍可结算；取消交接恢复派工，再次交接才封存',async t=>{
  const f=fixture(t),abort=new AbortController();
  let idle=false,draining=false,committed=false;
  const internal=f.broker as unknown as {scheduling:boolean;armSchedulers():void;roomServices:{drain(paused:boolean):void;handoffReady():boolean}};
  internal.roomServices={drain:paused=>{draining=paused;},handoffReady:()=>idle};
  internal.scheduling=true;
  const arms=t.mock.method(internal,'armSchedulers',()=>{});
  const pending=assert.rejects(f.broker.sealForHandoff({updateId:'room-wait',signal:abort.signal,
    commit:()=>{committed=true;}}),{code:'handoff_drain_interrupted'});
  assert.equal(draining,true);assert.equal(f.codex.paused,false);
  await f.broker.dispatch('ping',{});
  await assert.rejects(f.broker.sealForHandoff({updateId:'concurrent',signal:new AbortController().signal,commit:()=>{}}),{code:'handoff_busy'});
  abort.abort();await pending;
  assert.equal(draining,false);assert.equal(committed,false);assert.equal(f.codex.paused,false);
  assert.equal(arms.mock.callCount(),0);
  await f.broker.dispatch('ping',{});
  idle=true;
  (await f.broker.sealForHandoff({updateId:'room-ready',signal:new AbortController().signal,
    commit:()=>{committed=true;}})).close();
  assert.equal(committed,true);
});

test('不可转交的启停超过预算即撤销全局停派，结算后可以正常交接',async t=>{
  const f=fixture(t),changes:boolean[]=[];
  const internal=f.broker as unknown as {roomServices:{drain(value:boolean):void;handoffReady():boolean}};
  internal.roomServices={drain:value=>changes.push(value),handoffReady:()=>true};
  f.codex.pending=true;
  await assert.rejects(f.broker.sealForHandoff({updateId:'starting',signal:new AbortController().signal,
    commit:()=>assert.fail('不可转交的提交尚在进行')}),{code:'handoff_busy'});
  assert.deepEqual(changes,[true,false]);assert.equal(f.codex.paused,false);
  await f.broker.dispatch('ping',{});
  f.codex.pending=false;
  (await f.broker.sealForHandoff({updateId:'started',signal:new AbortController().signal,commit:()=>{}})).close();
  assert.deepEqual(changes,[true,false,true]);
});

test('房间回执读取挂起时封存已领取原文，迟到结果不能改写接班者账本',async t=>{
  const f=fixture(t),entered=barrier(),resume=barrier();
  f.store.unpair(f.pair.id);
  const y=f.store.register(registration('codex','room-y'));
  for(const peer of [f.c,f.x,y])f.store.updatePeer(peer.id,{state:'ready'});
  const room=f.store.rooms.create([f.c.id,f.x.id,y.id]);
  Object.assign(f.broker.adapters,{agy:new AgyAdapter(f.home,{},async()=>{throw Error('夹具不启动宿主');})});
  f.broker.installRoomSupport();
  const {runtime}=(f.broker as unknown as {roomServices:RoomServices}).roomServices;
  const send=(callId:string)=>f.store.rooms.accept({roomId:room.id,senderId:f.c.id,callId,body:callId,
    expectedRevision:f.store.rooms.room(room.id)!.revision,addressees:[{peerId:f.x.id,replyRequired:false}]}).message;
  const initial=send('submitted');
  const pickup=runtime.received({host:'codex',sessionId:'x',callId:'pickup'},f.store.peer(f.x.id));
  assert.ok('room_receipt' in pickup&&pickup.room_receipt);
  const receipt=pickup.room_receipt;
  f.codex.reconcile=async()=>{entered.open();await resume.wait;return[{messageId:initial.id,turnId:'old',itemId:'old',roomReceipt:receipt}];};
  runtime.poll({only:f.x.id});
  const reading=f.broker.reconcile(f.x.id);await entered.wait;
  const queued=send('unsubmitted');
  try{
    (await f.broker.sealForHandoff({updateId:'room-read',signal:AbortSignal.timeout(5000),commit:()=>{}})).close();
    const next=new Store(f.file);
    try{
      next.recover();
      const actual=()=>[initial,queued].map(({id})=>{const copy=next.rooms.deliveryFor(id,f.x.id)!;return [copy.state,copy.attempts];});
      const expected=[['unknown',1],['accepted',0]];
      assert.deepEqual(actual(),expected);
      resume.open();assert.equal(await reading,false);
      assert.deepEqual(actual(),expected);assert.equal(f.codex.injected.length,0);
    }finally{next.close();}
  }finally{resume.open();await reading;}
});

for(const submitted of [false,true])test('Claude 配对投递在封存时'+(submitted?'已提交不能重发':'尚未提交退回待发'),async t=>{
  const f=fixture(t),entered=barrier(),resume=barrier();
  f.store.updatePeer(f.c.id,{state:'ready'});f.store.updatePeer(f.x.id,{state:'ready'});
  const original=f.store.accept(f.pair,f.x,'原文','pair-send'),sent:string[]=[];
  const broker=f.broker as unknown as {deliverPair(id:string,messages:ReturnType<Store['pendingFacts']>,recovery:Promise<boolean>):Promise<boolean>};
  f.claude.deliver=async(_peer,_endpoint,message)=>{
    if(!submitted){entered.open();await resume.wait;}
    if(!await message.beforeSubmit!())return{state:'expired',evidence:'已撤销'};
    sent.push(message.id);entered.open();await resume.wait;
    return{state:'runtimeQueued',evidence:'原生迟到回执'};
  };
  const delivery=broker.deliverPair(f.c.id,f.store.pendingFacts(f.c.id),Promise.resolve(true));
  try{
    await Promise.race([entered.wait,delivery.then(()=>assert.fail('未进入原生发送'))]);
    assert.equal(f.store.message(original.id).state,'sending');
    const source=f.store.endpoint(f.c.id)!;
    (await f.broker.sealForHandoff({updateId:'inbox',signal:AbortSignal.timeout(5000),commit:()=>{}})).close();
    const next=new Store(f.file);
    try{
      next.recover();
      const restored=next.message(original.id);
      assert.equal(restored.state,submitted?'unknown':'accepted');assert.equal(restored.attempts,1);
      const until=markerUntil(next,'换绑后的成员',source);
      assert.equal(until>0,submitted);
      assert.ok(until<=Date.now()+3200,'交接不能延长原生写入期限');
      resume.open();await delivery;
      assert.deepEqual(sent,submitted?[original.id]:[]);assert.deepEqual(next.message(original.id),restored);
    }finally{next.close();}
  }finally{resume.open();await delivery;}
});

test('封存宽限内允许公开请求和 Mod 的实际内层工作结算，丢弃迟到生产者写入',async t=>{
  const f=fixture(t),actual=barrier(),outer=barrier(),entered=barrier();

  const broker=f.broker as unknown as {dispatchRequest(method:string,raw:unknown):Promise<unknown>;dispatchAdmitted(method:string,raw:unknown):Promise<unknown>};
  const original=broker.dispatchRequest.bind(broker);
  broker.dispatchRequest=async(method,raw)=>{
    if(method==='fixture.mod'){
      await Promise.race([broker.dispatchAdmitted('fixture.inner',{}),outer.wait]);
      return{timedOut:true};
    }
    if(method==='fixture.inner'){entered.open();await actual.wait;f.store.setSetting('admitted-internal','settled');return{};}
    return original(method,raw);
  };
  const request=f.broker.dispatch('fixture.mod',{});await entered.wait;
  let committed=false;
  const handoff=f.broker.sealForHandoff({updateId:'sealed',signal:new AbortController().signal,commit:()=>{committed=true;}});
  try{
    outer.open();assert.deepEqual(await request,{timedOut:true});
    await assert.rejects(f.broker.dispatch('ping',{}),{code:'handoff_retry'});
    f.codex.emit('providerRetries',{address:'fake-address',budget:{value:1}});
    assert.equal(f.store.setting('providerRetries:fake-address'),undefined);
    assert.equal(committed,false);
  }finally{actual.open();}
  const parked=await handoff;parked.close();assert.equal(committed,true);
  assert.throws(()=>f.store.setSetting('late','forbidden'));
  assert.equal(f.codex.listenerCount('providerRetries'),0);
  await assert.rejects(f.broker.dispatch('ping',{}),{code:'stopping'});
  const read=new Store(f.file);try{assert.equal(read.setting('admitted-internal'),'settled');assert.equal(read.setting('late'),undefined);}finally{read.close();}
});

test('排空等待进行中的完成结算，新协调器接续后不能重复返还提醒次数',async t=>{
  const f=fixture(t),entered=barrier(),complete=barrier(),authority=f.c.id,scope='custody-scope',id='completion-during-drain';
  const budget=f.broker.turnEnds.budget;
  assert.ok(budget.admit(authority,id,scope));assert.ok(budget.started(authority,id,scope,'foreground-turn'));
  const broker=f.broker as unknown as {dispatchRequest(method:string,raw:unknown):Promise<unknown>};
  const original=broker.dispatchRequest.bind(broker);
  broker.dispatchRequest=async(method,raw)=>{
    if(method!=='fixture.completion')return original(method,raw);
    entered.open();await complete.wait;
    assert.ok(budget.completed(authority,id,scope,'foreground-turn',true));return{};
  };
  const completion=f.broker.dispatch('fixture.completion',{});await entered.wait;
  let committed=false;
  const handoff=f.broker.sealForHandoff({updateId:'budget-drain',signal:new AbortController().signal,commit:()=>{committed=true;}});
  try{
    await assert.rejects(f.broker.dispatch('ping',{}),{code:'handoff_retry'});
    assert.equal(committed,false);assert.equal(budget.status(authority).used,1);
  }finally{complete.open();}
  await completion;(await handoff).close();assert.equal(committed,true);
  const store=new Store(f.file),next=new Broker(store,DEFAULT_CONFIG,{codex:new HandoffAdapter(),claude:new FakeAdapter()} as unknown as Adapters,path.dirname(f.file));
  try{
    const resumed=next.turnEnds.budget;
    assert.deepEqual(resumed.status(authority),{used:0,limit:4,remaining:4,awaitingProof:0});
    assert.equal(resumed.completed(authority,id,scope,'foreground-turn',true),false);
    assert.equal(resumed.admit(authority,id,scope),undefined,'已经进入过宿主的提醒不能因返还次数再提交');
    assert.equal(store.setting<{version:number}>('completionWakeBudget:'+authority)?.version,2);
  }finally{await next.stop();store.close();}
});

for(const phase of ['reserved','retryable','started'] as const)test(`旧版 ${phase} 预约经过封存交接后由新版继续结算`,async t=>{
  const f=fixture(t),authority=f.c.id,scope='legacy-custody',id='legacy-completion',key='completionWakeBudget:'+authority;
  const legacy={version:1,epoch:'human-before-update',human:{id:'human-before-update',at:10},limit:4,used:1,
    reservations:[{id,scope,at:20,...(phase==='retryable'?{retryable:true as const}:{}),...(phase==='started'?{turnId:'bound-turn'}:{})}]};
  f.store.setSetting(key,legacy);
  (await f.broker.sealForHandoff({updateId:'legacy-budget-'+phase,signal:new AbortController().signal,commit:()=>{}})).close();
  const store=new Store(f.file),next=new Broker(store,DEFAULT_CONFIG,{codex:new HandoffAdapter(),claude:new FakeAdapter()} as unknown as Adapters,path.dirname(f.file));
  try{
    const budget=next.turnEnds.budget;
    assert.equal(budget.status(authority).used,1);assert.deepEqual(store.setting(key),legacy,'新版先读取，不提前改写旧记录');
    if(phase==='retryable')assert.deepEqual(budget.admit(authority,id,scope),{epoch:legacy.epoch});
    else assert.equal(budget.admit(authority,id,scope),undefined,'没有明确写入前失败证明时不重投');
    assert.ok(budget.started(authority,id,scope,'bound-turn'));
    assert.equal(budget.completed(authority,id,scope,'bound-turn',true),true);
    assert.equal(budget.status(authority).used,0);
    const saved=store.setting<{version:number;epoch:string;reservations:{state:string;turnId?:string}[]}>(key)!;
    assert.equal(saved.version,2);assert.equal(saved.epoch,legacy.epoch);assert.equal(saved.reservations[0]?.state,'refunded');
    assert.equal(saved.reservations[0]?.turnId,'bound-turn');
    assert.equal(budget.completed(authority,id,scope,'bound-turn',true),false);
  }finally{await next.stop();store.close();}
});

test('可回滚排空只唤醒支持重连的等待，恢复原接入和问题',async t=>{
  const f=fixture(t),created=await f.question(),abort=new AbortController();
  const q={actor:f.cx,request_id:created.request_id,handoff:1};
  const waiting=assert.rejects(f.broker.dispatch('question.wait',q),{code:'handoff_retry'});
  f.codex.pending=true;
  let committed=false;
  const seal=assert.rejects(f.broker.sealForHandoff({updateId:'aborted',signal:abort.signal,commit:()=>{committed=true;}}),{code:'handoff_drain_interrupted'});
  await waiting;assert.equal(f.codex.paused,true);assert.equal(f.store.question(created.request_id).status,'pending');
  await assert.rejects(f.broker.dispatch('question.cancel',q),{code:'handoff_retry'});
  abort.abort();await seal;
  assert.equal(committed,false);assert.equal(f.codex.paused,false);assert.equal(f.store.setting('questionContinuity'),undefined);
  assert.equal((await f.broker.dispatch('question.get',q) as any).expires_at,created.expires_at);
  await f.broker.dispatch('question.cancel',q);
});

test('普通关闭立即结束等待，维持非计划重启的问题失效行为',async t=>{
  const f=fixture(t),created=await f.question();
  const waiting=assert.rejects(f.broker.dispatch('question.wait',{actor:f.cx,request_id:created.request_id}),{code:'stopping'});
  await f.broker.stop();await waiting;
  assert.equal(f.store.question(created.request_id).terminalReason,'broker_restarted');
});

test('实际 IPC 问题等待跨封存后完成正常长轮询并继续等待同一答案',async t=>{
  const f=fixture(t),home=path.dirname(f.file),created=await f.question(),admitted=barrier();
  await ensureHome(home);
  const old=await listenBroker(home,async(method,params)=>{
    const work=f.broker.dispatch(method,params);
    if(method==='question.wait')admitted.open();
    return work;
  });
  t.after(old.close);
  const wait=waitForPartnerQuestion<{status:string;expires_at?:string;answers?:Record<string,unknown>}>({actor:f.cx,request_id:created.request_id},home);

  void wait.catch(()=>{});
  await admitted.wait;
  (await f.broker.sealForHandoff({updateId:'ipc-question',signal:new AbortController().signal,commit:()=>{}})).close();
  await old.close();await delay(300);
  const store=new Store(f.file),next=new Broker(store,DEFAULT_CONFIG,{codex:new HandoffAdapter(),claude:new FakeAdapter()} as unknown as Adapters,home);
  const roundtrip=barrier(),secondPoll=barrier();let calls=0,first:unknown;
  const listener=await listenBroker(home,async(method,params)=>{
    const index=++calls;if(index===2)secondPoll.open();
    const value=await next.dispatch(method,params);
    if(index===1){first=value;roundtrip.open();}return value;
  });
  try{
    next.questions.recoverAfterStart();
    await roundtrip.wait;await secondPoll.wait;
    assert.equal(calls,2,'长轮询应该完成一次，不应每两秒留下一个孤立等候');
    assert.equal((first as {status:string}).status,'pending');
    await next.dispatch('question.answer',{actor:{host:'claude',sessionId:'c',callId:'actual-answer'},input:{request_id:created.request_id,answers:{'如何继续？':'甲'},rationale:'沿用原问题。'}});
    const result=await wait;
    assert.equal(result.status,'answered');assert.equal(result.expires_at,created.expires_at);
    assert.deepEqual(result.answers,{one:{answers:['甲']}});
  }finally{await listener.close();await next.stop();store.close();}
});

for(const overflow of [false,true])test(`实际用户窗口连接在${overflow?'大帧到达并撤销':'取消排空'}后保留审批、完成和读件回执`,async t=>{
  const temp=temporaryDirectory(),home=temp.directory,store=new Store(':memory:'),codex=new CodexAdapter(DEFAULT_CONFIG,home);
  const native=new WebSocketServer({host:'127.0.0.1',port:0});await once(native,'listening');
  const broker=new Broker(store,DEFAULT_CONFIG,{codex,claude:new FakeAdapter()} as unknown as Adapters,home);
  const endpoint='ws://127.0.0.1:'+(native.address() as {port:number}).port;
  let connected:WebSocket|undefined,active=false;const writes:string[]=[],observed:string[]=[];
  codex.on('native',({message})=>observed.push(message.method));
  native.on('connection',socket=>socket.on('message',bytes=>{
    const message=JSON.parse(bytes.toString());
    if(message.method==='initialize'&&message.params.clientInfo.name==='codex-tui')connected=socket;
    if(!message.method&&message.id==='native-approval')writes.push('answered');
    if(message.method==='thread/resume')writes.push('resume');
    if(!message.method||message.id===undefined)return;
    const result=message.method==='initialize'?{userAgent:'codex-tui/0.170.0 (test) (codex-tui; 0.170.0)'}:
      ['thread/read','thread/resume'].includes(message.method)?{thread:{id:'user-window',cwd:home,status:{type:active?'active':'idle'}}}:{data:[]};
    socket.send(JSON.stringify({id:message.id,result}));
  }));
  const preparing=barrier(),abort=new AbortController(),abortSecond=new AbortController();
  const pause=codex.pauseHandoff.bind(codex);
  codex.pauseHandoff=()=>{
    const paused=pause();
    preparing.open();return{...paused,pending:()=>true};
  };
  let sealing:Promise<unknown>|undefined,secondSealing:Promise<unknown>|undefined;
  try{
    const x=store.register(registration('codex','user-window',{cwd:home,endpoint:{mode:'app-server',address:endpoint,epoch:endpoint,pid:null,procStart:null}}));
    const c=store.register(registration('claude','partner')),pair=store.pair(c.id,x.id);
    const message=store.accept(pair,c,'原消息','test-receipt');store.claim(message.id);store.transition(message.id,'runtimeQueued');
    const rpc=await codex.attach(x,store.endpoint(x.id)!);
    assert.deepEqual(writes.splice(0),['resume']);

    const now=performance.now();
    t.mock.method(performance,'now',()=>now);
    sealing=assert.rejects(broker.sealForHandoff({updateId:'user-rollback',signal:abort.signal,commit:()=>assert.fail('排空不能提交')}),{code:'handoff_drain_interrupted'});
    await preparing.wait;
    const send=(method:string,fields:Record<string,unknown>,id?:string)=>connected!.send(JSON.stringify({id,method,params:{threadId:x.sessionId,...fields}}));
    active=true;send('turn/started',{turn:{id:'real-turn'}});
    send('item/commandExecution/requestApproval',{turnId:'real-turn',itemId:'tool'},'native-approval');
    send('item/reasoning/textDelta',{turnId:'real-turn',delta:'较早的进展'});
    send('error',{turnId:'real-turn',willRetry:true,error:{message:'retry 1/3'}});
    for(let i=0;i<1050;i++)send('item/agentMessage/delta',{turnId:'real-turn',delta:'过程文本'});
    send('error',{turnId:'real-turn',willRetry:true,error:{message:'retry 2/3'}});
    await rpc.request('config/read');
    assert.equal(broker.health.get(endpoint,x.sessionId!)?.state,undefined);
    assert.deepEqual(observed,[]);
    send('item/completed',{turnId:'real-turn',item:{id:'get',type:'functionCallOutput',namespace:'claude',name:'receive_messages',output:JSON.stringify({messages:[{message_id:message.id}]})}});
    active=false;send('turn/completed',{turn:{id:'real-turn',status:'completed'}});
    await rpc.request('config/read');
    assert.equal(store.message(message.id).state,'runtimeQueued');
    if(overflow){
      const received=once(rpc,'notification');
      send('thread/fixture-observation',{turnId:'real-turn',data:'x'.repeat(4*1024*1024)});
      assert.equal((await received)[0].method,'thread/fixture-observation');
    }
    const blocked=rpc.request('config/read');
    abort.abort();await sealing;await blocked;
    if(overflow){
      secondSealing=assert.rejects(broker.sealForHandoff({updateId:'next-drain',signal:abortSecond.signal,commit:()=>assert.fail('第二次排空不能提交')}),{code:'handoff_drain_interrupted'});
      await assert.rejects(broker.dispatch('ping',{}),{code:'handoff_retry'});
      abortSecond.abort();await secondSealing;
    }
    assert.deepEqual(observed,['turn/started','item/commandExecution/requestApproval','error','item/agentMessage/delta','error','item/completed','turn/completed',...(overflow?['thread/fixture-observation']:[])]);
    assert.equal(broker.health.get(endpoint,x.sessionId!)?.state,'ready',JSON.stringify(store.events().filter(e=>e.type==='pump.failed')));
    assert.equal(store.message(message.id).state,'contextObserved');
    assert.equal(codex.listenerCount('native')>0,true);assert.equal((await codex.connect(endpoint))===rpc,true);
    assert.deepEqual(writes,[]);
  }finally{
    abort.abort();await sealing?.catch(()=>{});
    abortSecond.abort();await secondSealing?.catch(()=>{});
    await broker.stop();store.close();for(const socket of native.clients)socket.terminate();await new Promise<void>(resolve=>native.close(()=>resolve()));await temp.cleanup();
  }
});

test('旧等待中的问题延后交接，已签发的本地回执仍可完成排空',async t=>{
  const f=fixture(t),created=await f.question(),q={actor:f.cx,request_id:created.request_id};
  const legacy=f.broker.dispatch('question.wait',q);
  const options={updateId:'with-receipt',signal:new AbortController().signal,commit:()=>{}};
  await assert.rejects(f.broker.sealForHandoff(options),{code:'handoff_legacy_wait'});
  assert.equal(f.codex.paused,false);await f.broker.dispatch('question.cancel',q);await legacy;
  const receipts=(f.broker as unknown as {hookReceipts:Map<string,{ack:()=>Promise<void>;timer:NodeJS.Timeout}>}).hookReceipts;
  const id='025768e0-5dfe-491b-993a-d427f6fac30b',callback=barrier(),entered=barrier();
  receipts.set(id,{timer:setTimeout(()=>receipts.delete(id),1000),ack:async()=>{entered.open();await callback.wait;f.store.setSetting('receipt','settled');}});
  let finished=false;
  const handoff=f.broker.sealForHandoff(options).then(value=>{finished=true;return value;});
  const ack=f.broker.dispatch('hook.client.ack',{receipt:id});await entered.wait;
  await delay(30);assert.equal(finished,false);
  const now=performance.now.bind(performance),lines:string[]=[];
  t.mock.method(performance,'now',()=>now()+3100);
  const output=process.stderr.write.bind(process.stderr);
  t.mock.method(process.stderr,'write',(chunk:string|Uint8Array)=>{
    if(String(chunk).includes('"broker.seal"')){lines.push(String(chunk));return true;}
    return output(chunk);
  });
  callback.open();await ack;(await handoff).close();
  const trace=JSON.parse(lines[0]!);
  assert.ok(trace.phases.drain>=3000);assert.ok(trace.waiting.includes('receipts'));assert.equal(trace.rolledBack,false);
  assert.equal(trace.counts.peakReceipts,1);assert.ok(trace.counts.workChecks>1);
  for(const phase of ['prepare_routes','park','close_rooms','seal_store','close_hosts'])assert.ok(trace.phases[phase]>=0);
  assert.ok(!lines[0]!.includes(id));
  const read=new Store(f.file);try{assert.equal(read.setting('receipt'),'settled');}finally{read.close();}
});

test('不可逆封存期间出错也关闭旧写入句柄，问题连续性只消费一次',async t=>{
  const f=fixture(t),created=await f.question();
  f.codex.failure=Error('原生停放失败');
  await assert.rejects(f.broker.sealForHandoff({updateId:'failed-after-commit',signal:new AbortController().signal,commit:()=>{}}),/原生停放失败/);
  assert.throws(()=>f.store.setSetting('late','forbidden'));
  const restarted=new Store(f.file);
  try{
    assert.equal(restarted.setting<{updateId:string}>('questionContinuity')?.updateId,'failed-after-commit');
    new Questions(restarted,DEFAULT_CONFIG).recoverAfterStart();
    assert.equal(restarted.question(created.request_id).status,'pending');
    assert.equal(new Date(restarted.question(created.request_id).expiresAt).toISOString(),created.expires_at);
    assert.equal(restarted.setting('questionContinuity'),undefined);
    new Questions(restarted,DEFAULT_CONFIG).recoverAfterStart();
    assert.equal(restarted.question(created.request_id).terminalReason,'broker_restarted');
  }finally{restarted.close();}
});

test('接班补证期间仍响应 IPC，新原生轮次胜过先前探针，控制请求立即重试',async t=>{
  const f=fixture(t);
  await bindNativeFixture(f);
  f.store.updatePeer(f.x.id,{owner:'nxbridge',state:'ready'});
  const endpoint=f.store.endpoint(f.x.id)!;
  f.store.saveEndpoint({...endpoint,mode:'app-server',address:'隔离原生连接'});
  const sender=f.store.endpoint(f.x.id)!;
  f.codex.promoted=[f.x.id];
  const raced=barrier(),resume=barrier();holdNativeProbe(f,raced,resume);
  const start=f.broker.start(incoming(f));
  await raced.wait;
  try{
    assert.equal((await f.broker.dispatch('ping',{}) as any).pid,process.pid);
    await assert.rejects(f.question(),{code:'starting'});
    f.codex.emit('native',{address:'隔离原生连接',sender,message:{method:'turn/started',params:{threadId:'x',turn:{id:'newer'}}}});
    assert.equal(f.store.peer(f.x.id).state,'ready');
  }finally{resume.open();}
  await start;await caughtUp(f);assert.equal((await f.broker.dispatch('ping',{}) as any).pid,process.pid);assert.equal(f.store.peer(f.x.id).state,'busy');
});

test('接班占位后先放行查询，首轮同步维护让出 I/O 后才发起一次私有核验',async t=>{
  const f=fixture(t),resume=barrier(),order:string[]=[];
  await bindNativeFixture(f);
  f.store.updatePeer(f.x.id,{owner:'nxbridge',state:'ready'});
  const b=f.broker as unknown as {startupRoutes:StartupRoutes;maintain():void;pumpStage(stage:string,work:()=>void):Promise<boolean>};
  const maintain=b.maintain.bind(b);
  t.mock.method(b,'maintain',()=>{maintain();setImmediate(()=>order.push('维护已让出'));});
  let ping:Promise<unknown>|undefined;
  f.codex.acquireHandoff=async()=>{
    order.push('核验');await resume.wait;
    return{promoted:[],transferred:0,held:1};
  };
  try{
    await f.broker.start(incoming(f),undefined,()=>setImmediate(()=>{
      if(b.startupRoutes.claiming(f.x.id))order.push('已占位');
      ping=f.broker.dispatch('ping',{});
    }));
    assert.deepEqual(order,['已占位','维护已让出','核验']);
    assert.equal((await ping as {pid:number}).pid,process.pid);

    let received=false;setImmediate(()=>{received=true;});
    await b.pumpStage('fixture_acquire',()=>{});
    assert.equal(received,true);
  }finally{resume.open();await yieldToIo();}
});

test('慢路由认领不挡住查询和既有配对排队，控制与 hook 不等待认领，也不隐式创建搭档',async t=>{
  const f=fixture(t),entered=barrier(),resume=barrier(),serving=barrier();
  await bindNativeFixture(f);
  f.codex.acquireHandoff=async()=>{entered.open();await resume.wait;return{promoted:[],transferred:0,held:0};};
  const original=f.store.accept(f.pair,f.c,'原投递','original');f.store.claim(original.id);
  const start=f.broker.start(incoming(f),undefined,serving.open);
  await serving.wait;await entered.wait;await start;
  try{
    assert.equal((await f.broker.dispatch('ping',{}) as any).pid,process.pid);
    assert.equal(f.store.message(original.id).state,'unknown');
    const actor={host:'claude',sessionId:'c',callId:'startup-send'},input={actor,message:'认领期间保存的新消息'};
    const first:any=await f.broker.dispatch('send',input),again:any=await f.broker.dispatch('send',input);
    assert.equal(first.persisted,true);assert.equal(first.route_recovery_pending,true);assert.equal(first.message_id,again.message_id);
    assert.equal(f.store.message(first.message_id).attempts,0);
    assert.equal((await f.broker.dispatch('status',{actor}) as any).paired,true);
    await f.broker.dispatch('receive',{...actor,callId:'startup-receive'});
    const {startupRoutes,memberLifecycle}=f.broker as unknown as {startupRoutes:StartupRoutes;memberLifecycle:BrokerLifecycleCoordinator};
    assert.equal(startupRoutes.claiming(f.x.id),true);assert.equal(startupRoutes.claimCheck(f.x.id),false);
    assert.equal(await memberLifecycle.schedulePairedRecovery(f.x.id,true),false);
    await assert.rejects(f.question(),{code:'starting'});
    f.store.register(registration('claude','unpaired'));
    await assert.rejects(f.broker.dispatch('send',{actor:{host:'claude',sessionId:'unpaired',callId:'new'},message:'不能创建新搭档'}),{code:'partner_missing'});
    assert.equal(f.store.pairs().length,1);assert.equal(f.codex.created.length,0);assert.equal(f.claude.created.length,0);
    assert.deepEqual(f.codex.injected,[]);assert.deepEqual(f.codex.woken,[]);
  }finally{resume.open();await start;}
});

test('上一代的认领在再次交接暂停时完成，撤销暂停后仍晋升且只核对一次',async t=>{
  const f=fixture(t),acquired=barrier(),paused=barrier(),settled=barrier(),abort=new AbortController();
  await bindNativeFixture(f);
  f.store.updatePeer(f.x.id,{owner:'nxbridge',state:'ready'});
  f.codex.acquireHandoff=async(_custody,_trace,notify)=>{
    await acquired.wait;notify!([f.x.id],true);settled.open();
    return{promoted:[f.x.id],transferred:1,held:0};
  };
  const pause=f.codex.pauseHandoff.bind(f.codex);
  f.codex.pauseHandoff=()=>{const result=pause();paused.open();return result;};
  const custody=incoming(f),internal=f.broker as unknown as {startupRoutes:StartupRoutes};
  const begin=t.mock.method(internal.startupRoutes,'begin');
  await f.broker.start(custody);
  f.codex.pending=true;
  const sealing=assert.rejects(f.broker.sealForHandoff({signal:abort.signal,updateId:'interrupted',
    commit:()=>assert.fail('不得越过可撤销区段')}),{code:'handoff_drain_interrupted'});
  try{
    await paused.wait;acquired.open();await settled.wait;await yieldToIo();
    assert.equal(internal.startupRoutes.claiming(f.x.id),true);
    assert.equal(custody.signal.aborted,false);
  }finally{acquired.open();abort.abort();await sealing;f.codex.pending=false;}
  await caughtUp(f);
  assert.equal(custody.signal.aborted,true);assert.equal(begin.mock.callCount(),1);
  assert.equal(internal.startupRoutes.blocked(f.x.id),false);
  await f.broker.dispatch('ping',{});
});

test('审批阻塞一组时按 Quint 轨迹独立认领、投递另一组，迟到认领不能晋升',async t=>{
  const frames=modelTraces<{phase:string;a:string;b:string}>('brokerHandoff').find(([name])=>name==='approval')![1];
  const f=fixture(t),native=await bindNativeFixture(f);
  const other=f.store.register(registration('codex','slow')),sender=f.store.register(registration('claude','other'));
  f.store.pair(sender.id,other.id);
  for(const peer of [f.x,other]){
    f.store.updatePeer(peer.id,{owner:'nxbridge',state:'ready'});
    f.store.saveEndpoint({...f.store.endpoint(peer.id)!,address:'unix://'+peer.id,runtimeId:peer.id,pid:native.pid,procStart:native.startedAt});
  }
  const custody=incoming(f,[f.x.id,other.id]);
  for(const offer of custody.offers)offer.profile={sessionId:offer.sessionId,offset:1,complete:true,verified:true,meta:{},settings:{}};
  const fast=barrier(),slow=barrier(),connected=barrier(),complete=barrier();
  const reading=barrier(),history=barrier();
  holdNativeProbe(f,reading,history);
  const promoted=new Set<string>(),closed=new Set<string>();
  f.codex.hasSubscription=peer=>promoted.has(peer.id);
  f.codex.acquireHandoff=async(client,measure,settled)=>acquireCodexGroups(client,async ([offer])=>{
    const id=offer!.memberId;
    return{acquire:async()=>{await (id===f.x.id?fast:slow).wait;},validate:()=>{},promote:()=>{promoted.add(id);},
      close:async()=>{closed.add(id);}};
  },measure,undefined,undefined,(ids,active)=>{
    settled!(ids,active);
    if(active)connected.open();
  }).finally(complete.open);
  const b=f.broker as unknown as {startupRoutes:StartupRoutes};
  const send=(sessionId:string)=>f.broker.dispatch('send',{actor:{host:'claude',sessionId,callId:'deliver-'+sessionId},message:'交接期间的原文'}) as Promise<{message_id:string}>;
  const serving=frames.findIndex(row=>row.state.phase==='serving');
  assert.ok(serving>0);
  await f.broker.start(custody);
  try{
    const queued=await send('other');
    let sent:string|undefined;
    for(const {event,state} of frames.slice(serving)){
      if(event==='aconnected'){fast.open();await connected.wait;await reading.wait;}
      if(event==='ahistory'){history.open();await caughtUp(f);}
      if(event==='adeliver'){
        sent??=(await send('c')).message_id;
        await f.broker.pump();
        assert.equal(f.store.message(sent).attempts,state.a==='catchup'?0:1);
        assert.equal(f.codex.injected.filter(call=>call.output.includes(sent!)).length,state.a==='catchup'?0:1);
      }
      if(event==='tick'&&state.b==='held'){custody.close!();await complete.wait;assert.ok(closed.has(other.id));}
      if(event==='blate'||event==='bconnected'){slow.open();await yieldToIo();}
      if(state.b==='attaching'){
        assert.equal(b.startupRoutes.claiming(other.id),true);assert.equal(f.store.message(queued.message_id).attempts,0);
      }
      if(state.a==='ready'||state.a==='delivered')assert.equal(b.startupRoutes.blocked(f.x.id),false);
      assert.equal(promoted.has(other.id),false);
      assert.equal(promoted.has(f.x.id),state.a!=='attaching');
    }
  }finally{history.open();fast.open();slow.open();custody.close!();await complete.wait;}
});

test('认领与历史核对使用同一静默起点，认领中不能提前降级或被周期修复抢走',t=>{
  t.mock.timers.enable({apis:['Date'],now:1000000});
  const routes=new StartupRoutes(()=>{});t.after(()=>routes.close());
  routes.reserve(['waiting']);routes.fail('waiting');
  assert.equal(routes.claimCheck('waiting'),false);
  t.mock.timers.tick(290000);
  assert.equal(routes.status()[0]!.quiet,true);
  routes.begin(['waiting']);routes.fail('waiting');
  t.mock.timers.tick(10000);
  const row=routes.status()[0]!;
  assert.equal(row.phase,'degraded');assert.equal(row.quiet,false);
  assert.match(row.status_text.zh,/5 分钟/);assert.match(row.status_text.en,/5 min/);
});

test('认领期间的交接失败写入既有故障事件与阶段记录，不带原始错误正文',async t=>{
  const f=fixture(t),entered=barrier(),resume=barrier();
  await bindNativeFixture(f);
  f.codex.acquireHandoff=async()=>{
    f.codex.emit('handoffFailed',{memberId:f.x.id,stage:'route_resume',code:'policy_verification_failed'});
    entered.open();await resume.wait;return{promoted:[],transferred:0,held:1};
  };
  const start=f.broker.start(incoming(f));
  await entered.wait;
  try{
    const stage='handoff_route_resume:'+f.x.id,fault=f.store.faults.status().find(value=>value.stage===stage);
    assert.equal(fault?.count,1);
    const events=f.store.events(0,1000).filter(event=>event.type==='pump.failed'&&(event.data as {stage?:string}).stage===stage);
    assert.equal(events.length,1);
    assert.equal((events[0]!.data as {code:string}).code,'policy_verification_failed');
    assert.equal(fault?.error,'原生订阅交接未完成，原任务已保留（policy_verification_failed）。');
  }finally{resume.open();await start;}
});

test('认领转为订阅复核后沿用原计时，只在本组显示，不延长启动门禁',async t=>{
  const f=fixture(t),id=f.x.id;
  await bindNativeFixture(f);
  const peer=f.store.updatePeer(id,{owner:'nxbridge',state:'ready'}),endpoint={...f.store.endpoint(id)!,runtimeId:randomUUID()};
  f.store.saveEndpoint(endpoint);
  saveManagedRuntime(f.home,{id:endpoint.runtimeId,owner:managedMarker(f.home),kind:'owned',state:'ready',dedicated:true,endpoint:endpoint.address,
    peerId:id,sessionId:peer.sessionId!,pid:endpoint.pid!,procStart:endpoint.procStart!,configHome:f.home,createdAt:Date.now()});
  const b=f.broker as unknown as {startupRoutes:StartupRoutes;runtimeHealth:BrokerHealthCoordinator;restoreOwnedCodexRoutes():Promise<void>};
  const since=Date.now();
  t.mock.timers.enable({apis:['Date'],now:since});
  f.codex.attachFailure=Error('原连接暂时不可用');
  const acquire=f.codex.acquireHandoff.bind(f.codex);
  f.codex.acquireHandoff=async(...args)=>{t.mock.timers.tick(1000);return acquire(...args);};
  await f.broker.start(incoming(f));
  await b.runtimeHealth.waitForIdle();
  assert.equal(b.startupRoutes.blocked(id),false);
  const route=(status:any)=>status.startupRoutes.find((row:any)=>row.memberId===id&&row.phase==='subscription_pending');
  const problem=(status:any)=>status.problems.find((row:any)=>row.member_id===id&&row.phase==='subscription_pending');
  const global=f.broker.status() as any;
  assert.equal(route(global.capabilities)?.since,since);
  assert.equal(problem(global)?.quiet,true);
  assert.doesNotMatch(problem(global).zh,/nxbridge doctor/);
  f.store.register(registration('claude','unrelated'));
  assert.equal(route(f.broker.status({host:'claude',sessionId:'unrelated',callId:'no-leak'})),undefined);
  t.mock.timers.tick(298999);
  await b.restoreOwnedCodexRoutes();
  assert.equal(problem(f.broker.status(f.cx))?.quiet,true);
  t.mock.timers.tick(1);
  const visible=problem(f.broker.status(f.cx));
  assert.equal(visible?.quiet,false);assert.equal(visible.since,since);assert.equal(visible.owner,'auto');
  assert.match(visible.zh,/重新连接.*5 分钟.*nxbridge doctor/);assert.match(visible.en,/Reconnecting.*5 min.*nxbridge doctor/);
  f.store.setPaused(true,f.pair.id);
  assert.equal(problem(f.broker.status(f.cx)),undefined);
  f.store.unpair(f.pair.id);
  assert.equal(route((f.broker.status() as any).capabilities),undefined);
});

test('补证期间 hook 立即回退，稍后的原生历史结算回执；早到消息在补证结束前不提交',async t=>{
  const f=fixture(t),entered=barrier(),resume=barrier();
  await bindNativeFixture(f);
  f.store.updatePeer(f.x.id,{owner:'nxbridge',state:'ready'});
  f.store.saveEndpoint({...f.store.endpoint(f.x.id)!,mode:'app-server',address:'unix://隔离接班连接'});f.codex.promoted=[f.x.id];
  const original=f.store.accept(f.pair,f.c,'hook 之前已提交','native-output');f.store.claim(original.id);
  const transcript=path.join(f.home,'native-hook-history.jsonl');

  const historyRead=t.mock.method(f.codex,'reconcile',async (peer:typeof f.x)=>
    (await readCodexHistory(transcript,peer.sessionId!)).receipts);
  holdNativeProbe(f,entered,resume);
  await ensureHome(f.home);
  const server=await listenBroker(f.home,(method,params)=>f.broker.dispatch(method,params));
  const start=f.broker.start(incoming(f));
  await entered.wait;
  let queued:string|undefined;
  try{

    await f.broker.pump();
    assert.equal(historyRead.mock.callCount(),0);
    const at=new Date().toISOString(),history=[
      {type:'session_meta',payload:{id:f.x.sessionId}},
      {type:'event_msg',timestamp:at,payload:{type:'task_started',turn_id:'native-turn'}},
      {type:'response_item',timestamp:at,payload:{type:'function_call',namespace:'claude',name:'receive_messages',call_id:'native-receive'}},
      {type:'response_item',timestamp:at,payload:{type:'function_call_output',id:'native-tool-output',call_id:'native-receive',output:JSON.stringify({messages:[{message_id:original.id}]})}},
    ].map(row=>JSON.stringify(row)).join('\n')+'\n';

    const program="import {hookClient} from "+JSON.stringify(new URL('../integration/hooks/hook-client.js',import.meta.url).href)+";\n"+
      "import {writeFileSync} from 'node:fs';\n"+
      "const output=await hookClient('codex',{hook_event_name:'Stop',session_id:'x'},()=>{throw Error('未提供回执');},async()=>{writeFileSync("+
      JSON.stringify(transcript)+","+JSON.stringify(history)+",'utf8');return{};});\nprocess.stdout.write(JSON.stringify(output));";
    const result=await promisify(execFile)(process.execPath,['--input-type=module','-e',program],{
      encoding:'utf8',windowsHide:true,timeout:5000,env:{...process.env,NXBRIDGE_HOME:f.home,NXBRIDGE_HOOK_STARTED_AT:String(Date.now())},
    });
    assert.deepEqual(JSON.parse(result.stdout),{});assert.equal(existsSync(transcript),true);assert.equal(f.store.message(original.id).state,'unknown');
    const saved:any=await f.broker.dispatch('send',{actor:{host:'claude',sessionId:'c',callId:'catchup-queue'},message:'补证期间新消息'});
    queued=saved.message_id;await f.broker.pump();
    assert.equal(historyRead.mock.callCount(),0);
    assert.equal(f.store.message(queued!).attempts,0);assert.equal(f.codex.injected.length,0);assert.equal(f.codex.woken.length,0);
  }finally{
    resume.open();await start;await caughtUp(f);await server.close();
  }
  assert.equal(f.store.message(original.id).state,'contextObserved');assert.equal(f.store.message(original.id).attempts,1);
  await f.broker.pump();assert.equal(f.store.message(queued!).attempts,1);
  assert.ok(f.codex.injected.some(call=>call.output.includes(queued!)));
});

test('原生历史超过启动等待预算后显式降级，新投递继续而未知消息不重放',async t=>{
  const f=fixture(t),entered=barrier(),resume=barrier();
  await bindNativeFixture(f);
  f.store.updatePeer(f.x.id,{owner:'nxbridge',state:'ready'});f.store.saveEndpoint({...f.store.endpoint(f.x.id)!,mode:'app-server',address:'unix://慢历史连接'});
  f.codex.promoted=[f.x.id];
  const old=f.store.accept(f.pair,f.c,'旧未知投递','unknown-before');f.store.claim(old.id);
  holdNativeProbe(f,entered,resume);
  const start=f.broker.start(incoming(f));
  await entered.wait;
  try{
    await start;
    const startup=(f.broker as unknown as {startupRoutes:StartupRoutes}).startupRoutes;startup.fail(f.x.id);
    const status:any=await f.broker.dispatch('status',{actor:{host:'claude',sessionId:'c',callId:'degraded'}});
    assert.ok(status.startupRoutes.some((route:any)=>route.phase==='degraded'));
    const sent:any=await f.broker.dispatch('send',{actor:{host:'claude',sessionId:'c',callId:'after-ceiling'},message:'降级后新消息'});
    await f.broker.pump();
    assert.equal(f.store.message(sent.message_id).attempts,1);assert.equal(f.store.message(old.id).state,'unknown');assert.equal(f.store.message(old.id).attempts,1);
    assert.equal(f.codex.injected.some(call=>call.output.includes(old.id)),false);
  }finally{resume.open();await start;}
  for(let i=0;i<20&&(f.broker as unknown as {startupCatchups:Map<string,unknown>}).startupCatchups.size;i++)await delay(10);
  assert.equal(f.store.message(old.id).state,'unknown');
});

test('首次回执核对只读到一片时，后续协调器对账沿同一游标继续核验且不重放未知消息',async t=>{
  t.mock.timers.enable({apis:['Date'],now:1000000});
  const f=fixture(t),found=f.store.accept(f.pair,f.c,'稍后能证明已接收','progress-found'),unknown=f.store.accept(f.pair,f.c,'仍无回执','progress-unknown');
  f.store.claim(found.id);f.store.claim(unknown.id);f.store.recover();
  const file=path.join(f.home,'progressive-receipts.jsonl'),call='progressive-call';
  writeFileSync(file,[
    {type:'session_meta',payload:{id:f.x.sessionId}},
    {type:'event_msg',payload:{type:'agent_message',message:'x'.repeat(10*1024*1024)}},
    {type:'event_msg',payload:{type:'task_started',turn_id:'progressive-turn'}},
    {type:'response_item',payload:{type:'function_call',namespace:'claude',name:'receive_messages',call_id:call}},
    {type:'response_item',payload:{type:'function_call_output',call_id:call,output:JSON.stringify({messages:[{message_id:found.id}]})}},
  ].map(row=>JSON.stringify(row)).join('\n')+'\n','utf8');
  f.codex.reconcile=async(peer,_endpoint,options:{since?:number}={})=>(await readCodexHistory(file,peer.sessionId!,{since:options.since})).receipts;
  assert.equal(await f.broker.reconcile(f.x.id),true);assert.equal(f.store.message(found.id).state,'unknown');
  for(let pass=0;pass<20&&f.store.message(found.id).state==='unknown';pass++)await f.broker.reconcile(f.x.id);
  assert.equal(f.store.message(found.id).state,'contextObserved');assert.equal(f.store.message(found.id).attempts,1);
  assert.equal(f.store.message(unknown.id).state,'unknown');assert.equal(f.store.message(unknown.id).attempts,1);
  assert.equal(f.codex.woken.length,0);assert.equal(f.codex.injected.length,0);assert.equal(f.codex.created.length,0);
});

test('普通重启的完成核对不阻止投递，新的原生轮次撤掉门禁后交接脱离旧读取',async t=>{
  const f=fixture(t),entered=barrier(),resume=barrier();
  await bindNativeFixture(f);
  f.store.updatePeer(f.x.id,{owner:'nxbridge',state:'ready'});
  const runtimeId=randomUUID(),previous=f.store.endpoint(f.x.id)!;
  f.store.saveEndpoint({...previous,address:'unix://held-completion-source',configHome:f.home,runtimeId});
  const peer=f.store.peer(f.x.id),endpoint=f.store.endpoint(f.x.id)!;

  saveManagedRuntime(f.home,{id:runtimeId,owner:managedMarker(f.home),kind:'owned',state:'ready',dedicated:true,endpoint:endpoint.address,
    peerId:peer.id,sessionId:peer.sessionId!,pid:endpoint.pid!,procStart:endpoint.procStart!,configHome:f.home,createdAt:Date.now()});
  f.store.setSetting('turnEndFact:'+peer.id,{version:1,pairId:f.pair.id,sessionId:peer.sessionId,scope:turnNativeScope(peer,endpoint),state:'completed',turnId:'before-restart',at:Date.now(),reason:'unverified'});
  const reader=f.broker.turnEnds as unknown as {read(peer:typeof f.x,current?:()=>boolean):Promise<boolean>};
  const finished=barrier();
  t.mock.method(reader,'read',async(_peer:typeof f.x,current?:()=>boolean)=>{entered.open();await resume.wait;assert.equal(current?.(),false);finished.open();return true;});
  const old=f.store.accept(f.pair,f.c,'旧回执','receipt-before-check');f.store.claim(old.id);
  f.codex.reconcile=async()=>[{messageId:old.id,turnId:'before-restart',itemId:'persisted-receipt'}];
  const start=f.broker.start();await Promise.all([start,entered.wait]);
  try{
    const status:any=await f.broker.dispatch('status',{actor:{host:'claude',sessionId:'c',callId:'normal-restart'}});
    assert.ok(status.startupRoutes.some((route:any)=>route.memberId===f.x.id&&route.phase==='completion_pending'));
    assert.equal(status.startupRoutes.some((route:any)=>route.phase==='pending'),false);
    const saved:any=await f.broker.dispatch('send',{actor:{host:'claude',sessionId:'c',callId:'normal-start-send'},message:'正常重启期间排队'});
    await f.broker.pump();await f.broker.reconcile();
    assert.equal(f.store.message(saved.message_id).attempts,1);assert.equal(f.store.message(old.id).state,'contextObserved');
    assert.equal(f.broker.turnEnds.startupStatus().length,1);
    assert.equal(f.broker.turnEnds.begin(f.store.peer(f.x.id),'new-turn'),true);
    assert.deepEqual(f.broker.turnEnds.startupStatus(),[]);
    let committed=false;
    const sealing=f.broker.sealForHandoff({updateId:'completion-still-checking',signal:new AbortController().signal,commit:()=>{committed=true;}});
    (await sealing).close();
    assert.equal(committed,true);
    const next=new Store(f.file);
    try{
      next.setSetting('generation','next');resume.open();await finished.wait;
      assert.equal(next.setting('generation'),'next');assert.equal(next.message(saved.message_id).attempts,1);
    }finally{next.close();}
  }finally{resume.open();await start;}
});

test('巡检首次发起的慢恢复只占用本成员，其他配对仍能核验身份',async t=>{
  const f=fixture(t),entered=barrier(),resume=barrier(),id=randomUUID();
  const other=f.store.register(registration('codex','peer2',{state:'ready'}));
  f.store.pair(f.store.register(registration('claude','sender2')).id,other.id);
  f.store.saveEndpoint({...f.store.endpoint(other.id)!,address:'unix://other'});
  f.store.updatePeer(f.x.id,{owner:'nxbridge',state:'ready'});
  const endpoint={...f.store.endpoint(f.x.id)!,runtimeId:id};
  f.store.saveEndpoint(endpoint);
  saveManagedRuntime(f.home,{id,owner:managedMarker(f.home),kind:'owned',state:'ready',endpoint:endpoint.address,
    peerId:f.x.id,sessionId:f.x.sessionId!,pid:endpoint.pid!,procStart:endpoint.procStart!,configHome:f.home,createdAt:Date.now()});
  f.store.accept(f.pair,f.c,'等订阅恢复','restore');
  f.codex.hasSubscription=peer=>peer.id!==f.x.id;
  const b=f.broker as unknown as {restoreManagedIngress():Promise<void>;checkCodexIdentities():Promise<void>};
  const restore=t.mock.method(b,'restoreManagedIngress',async()=>{entered.open();await resume.wait;});
  const first=b.checkCodexIdentities();
  try{
    await entered.wait;await first;await b.checkCodexIdentities();
    assert.equal(restore.mock.callCount(),1);assert.deepEqual(f.codex.connected,['unix://other','unix://other']);
  }finally{resume.open();await first;await yieldToIo();}
});

test('关闭协调器等待正在进行的原生路由补证',async t=>{
  const f=fixture(t),requested=barrier(),resume=barrier(),runtimeId=randomUUID();
  await bindNativeFixture(f);
  f.store.updatePeer(f.x.id,{owner:'nxbridge',state:'ready'});
  const endpoint={...f.store.endpoint(f.x.id)!,configHome:f.home,runtimeId};
  f.store.saveEndpoint(endpoint);
  saveManagedRuntime(f.home,{id:runtimeId,owner:managedMarker(f.home),kind:'owned',state:'ready',dedicated:true,endpoint:endpoint.address,
    peerId:f.x.id,sessionId:f.x.sessionId!,pid:endpoint.pid!,procStart:endpoint.procStart!,configHome:f.home,createdAt:Date.now()});
  const b=f.broker as unknown as {startupRoutes:StartupRoutes;runtimeHealth:BrokerHealthCoordinator;catchUpOwnedRoutes(ids:Iterable<string>):Promise<void>};
  b.startupRoutes.begin([f.x.id]);
  t.mock.method(b.runtimeHealth,'probeTurnHealth',async()=>{requested.open();await resume.wait;f.store.setSetting('startup-test','finished');});
  const catching=b.catchUpOwnedRoutes([f.x.id]);
  await requested.wait;
  let closed=false;
  const stopping=f.broker.stop().then(()=>{closed=true;});
  await delay(30);
  try{assert.equal(closed,false);}finally{resume.open();await catching;await stopping;}
  assert.equal(f.store.setting('startup-test'),'finished');
});

test('补证连续失败在硬期限前保持排队，降级后仍取通知、检查静默并处理原生完成，稍后成功才解除完成门禁',async t=>{
  t.mock.timers.enable({apis:['Date'],now:1000000});
  const f=fixture(t),b=f.broker as unknown as {startupRoutes:StartupRoutes;runtimeHealth:BrokerHealthCoordinator;catchUpOwnedRoutes(ids:Iterable<string>):Promise<void>};
  f.store.updatePeer(f.x.id,{owner:'nxbridge',state:'busy'});f.store.updatePeer(f.c.id,{state:'ready'});
  b.startupRoutes.close();b.startupRoutes=new StartupRoutes(()=>{},250);b.startupRoutes.begin([f.x.id]);
  let reconciles=0;
  const probe=t.mock.method(b.runtimeHealth,'probeTurnHealth',async()=>{throw Error('原生读取暂时失败');});
  const old=f.store.accept(f.pair,f.c,'尚待核对的旧回执','failed-probe-receipt');f.store.claim(old.id);f.store.recover();
  f.codex.reconcile=async()=>{reconciles++;return[];};
  const availability=t.mock.method(b.runtimeHealth,'deliveryAvailability',async()=>({state:'reachable' as const,reasons:[],checked_at:Date.now()}));
  f.broker.deliveryHealth.enqueue(f.pair.id,f.c.id,{id:'stored-notice',message:'已保存的独立提醒',state:'pending',wake:false});
  const actor={host:'claude' as const,sessionId:'c',callId:'degraded-notices'};
  await b.catchUpOwnedRoutes([f.x.id]);t.mock.timers.tick(5001);await b.catchUpOwnedRoutes([f.x.id]);
  assert.equal(reconciles,2,'健康探针失败不应跳过消息回执补证');assert.equal(b.startupRoutes.blocked(f.x.id),true);
  assert.deepEqual(await b.runtimeHealth.prepareNotices(actor,undefined,false),[]);
  await b.runtimeHealth.checkTurnHealth();await b.runtimeHealth.checkDeliveryHealth();
  assert.equal(probe.mock.callCount(),2);assert.equal(availability.mock.callCount(),0);
  await delay(300);assert.equal(b.startupRoutes.status()[0]?.phase,'degraded');
  assert.ok((await b.runtimeHealth.prepareNotices(actor,undefined,false)).some(notice=>notice.id==='stored-notice'));
  t.mock.timers.tick(30001);await b.runtimeHealth.checkTurnHealth();await b.runtimeHealth.checkDeliveryHealth();
  assert.equal(probe.mock.callCount(),3,'降级仍检查原生任务是否静默');assert.ok(availability.mock.callCount()>=3);
  assert.equal(b.startupRoutes.incomplete(f.x.id),true);
  f.store.updatePeer(f.x.id,{state:'needsHuman'});
  const sender=f.store.endpoint(f.x.id)!;
  f.codex.emit('native',{address:sender.address,sender,message:{method:'turn/completed',params:{threadId:f.x.sessionId,turn:{id:'after-ceiling',status:'completed'}}}});
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(f.store.peer(f.x.id).state,'ready','降级期间的原生业务回调仍应执行');
  probe.mock.restore();t.mock.timers.tick(5001);await b.catchUpOwnedRoutes([f.x.id]);
  assert.deepEqual(b.startupRoutes.status(),[]);
});

for(const died of [false,true])test(died?'交接后运行时已退出的路由仍允许普通恢复，新订阅出现后补证解除栅栏':'交接路由的订阅暂缺时允许普通恢复，订阅稍后出现时由周期消息泵重试补证',async t=>{
  t.mock.timers.enable({apis:['Date'],now:1000000});
  const f=fixture(t),b=f.broker as unknown as {startupRoutes:StartupRoutes;startupCatchups:Map<string,unknown>;memberLifecycle:BrokerLifecycleCoordinator};
  const native=await bindNativeFixture(f);
  f.store.updatePeer(f.x.id,{owner:'nxbridge',state:'ready'});
  if(died)f.store.saveEndpoint({...f.store.endpoint(f.x.id)!,native:{pid:2147483647,procStart:'died-during-downtime'}});
  f.codex.promoted=[f.x.id];
  let subscribed=false;
  t.mock.method(f.codex,'hasSubscription',()=>subscribed);
  const recover=t.mock.method(b.memberLifecycle as unknown as {recoverPairedPeer(id:string,pending:boolean):Promise<boolean>},'recoverPairedPeer',async()=>true);
  await f.broker.start(incoming(f));await caughtUp(f);assert.equal(b.startupRoutes.blocked(f.x.id),true);
  await b.memberLifecycle.schedulePairedRecovery(f.x.id,false);assert.ok(recover.mock.callCount()>0);

  await f.broker.pump();
  if(died)f.store.saveEndpoint({...f.store.endpoint(f.x.id)!,native:{pid:native.pid,procStart:native.startedAt}});
  subscribed=true;t.mock.timers.tick(5001);await f.broker.pump();
  for(let i=0;i<20&&b.startupCatchups.size;i++)await delay(10);
  assert.deepEqual(b.startupRoutes.status(),[]);
  assert.equal(f.codex.created.length,0);
});

test('未接上的旧路由沿用普通健康和原生回调，完成检查单独等待且不取得新的写入权限',async t=>{
  t.mock.timers.enable({apis:['Date'],now:1000000});
  const f=fixture(t),b=f.broker as unknown as {startupRoutes:StartupRoutes;runtimeHealth:BrokerHealthCoordinator};
  await bindNativeFixture(f);
  f.store.updatePeer(f.x.id,{owner:'nxbridge',state:'busy'});f.store.updatePeer(f.c.id,{state:'ready'});
  f.store.saveEndpoint({...f.store.endpoint(f.x.id)!,runtimeId:undefined});
  t.mock.method(f.codex,'hasSubscription',()=>false);
  const endpoint=f.store.endpoint(f.x.id)!;
  f.store.setSetting('turnEndFact:'+f.x.id,{version:1,pairId:f.pair.id,sessionId:f.x.sessionId,scope:turnNativeScope(f.x,endpoint),state:'completed',turnId:'old-legacy',at:Date.now(),reason:'unverified'});
  const probe=t.mock.method(b.runtimeHealth,'probeTurnHealth',async()=>undefined);
  t.mock.method(b.runtimeHealth,'deliveryAvailability',async()=>({state:'reachable' as const,reasons:[],checked_at:Date.now()}));
  await f.broker.start();await f.broker.pump();
  assert.equal(b.startupRoutes.blocked(f.x.id),false);assert.equal(b.startupRoutes.incomplete(f.x.id),false);

  assert.deepEqual(f.broker.turnEnds.startupStatus(),[]);
  assert.ok(f.broker.turnEnds['startupChecks'].has(f.x.id));
  b.runtimeHealth.resetTurnCheck();await b.runtimeHealth.checkTurnHealth();assert.ok(probe.mock.callCount()>0);
  f.broker.deliveryHealth.enqueue(f.pair.id,f.c.id,{id:'legacy-independent',message:'独立健康提醒',state:'pending',wake:false});
  const notices=await b.runtimeHealth.prepareNotices({host:'claude',sessionId:'c',callId:'legacy-notices'},undefined,false);
  assert.ok(notices.some(notice=>notice.id==='legacy-independent'));
  f.store.updatePeer(f.x.id,{state:'needsHuman'});
  f.codex.emit('native',{address:f.store.endpoint(f.x.id)!.address,message:{method:'turn/completed',params:{threadId:f.x.sessionId,turn:{id:'legacy-end',status:'completed'}}}});
  await new Promise(resolve=>setImmediate(resolve));assert.equal(f.store.peer(f.x.id).state,'ready');
  assert.equal(f.codex.created.length,0);assert.equal(f.codex.released.length,0);assert.equal(f.codex.woken.length,0);assert.equal(f.codex.injected.length,0);
  assert.deepEqual(b.startupRoutes.status(),[]);
});

test('公开管道创建时屏蔽不兼容参数，创建后恢复且子进程仍看到用户原环境',{skip:process.platform!=='win32'},async t=>{
  const f=fixture(t),previous=process.env.NODE_PENDING_PIPE_INSTANCES;
  await ensureHome(f.home);
  let server:Awaited<ReturnType<typeof listenBroker>>|undefined;
  try{
    for(const value of [undefined,'32']){
      if(value===undefined)delete process.env.NODE_PENDING_PIPE_INSTANCES;else process.env.NODE_PENDING_PIPE_INSTANCES=value;
      server=await listenBroker(f.home,async()=>({ok:true}));
      assert.equal(process.env.NODE_PENDING_PIPE_INSTANCES,value);
      const result=await promisify(execFile)(process.execPath,['-p','JSON.stringify(process.env.NODE_PENDING_PIPE_INSTANCES??null)'],{encoding:'utf8',windowsHide:true});
      assert.equal(JSON.parse(result.stdout),value??null);
      await server.close();server=undefined;
    }
  }finally{await server?.close();if(previous===undefined)delete process.env.NODE_PENDING_PIPE_INSTANCES;else process.env.NODE_PENDING_PIPE_INSTANCES=previous;}
});

test('历史补证栅栏到达硬期限后只降级一次，迟到成功会撤下可见恢复状态',async()=>{
  const degraded:string[]=[],routes=new StartupRoutes(id=>{degraded.push(id);},20);
  try{
    routes.begin(['slow']);assert.equal(routes.blocked('slow'),true);
    await delay(35);assert.equal(routes.blocked('slow'),false);assert.equal(routes.status()[0]?.phase,'degraded');assert.deepEqual(degraded,['slow']);
    routes.fail('slow');assert.deepEqual(degraded,['slow']);routes.finish('slow');assert.deepEqual(routes.status(),[]);
  }finally{routes.close();}
});
