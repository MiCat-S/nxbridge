import {claimDirectWindow} from './support/takeover-direct.js';
import test,{type TestContext} from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {RpcClient} from '../ipc/rpc.js';
import {CodexOwnedRoutes} from '../hosts/codex/codex-owned-routes.js';
import {Takeovers} from '../broker/recovery/takeover.js';
import {identityHold} from '../broker/lifecycle/codex-identity.js';
import {CodexForegroundWindows} from '../hosts/codex/codex-foreground.js';
import {saveManagedRuntime} from '../hosts/managed-runtimes.js';
import {managedCodexRegistration} from '../hosts/managed-registration.js';
import {managedMarker} from '../install/installation.js';
import {processIdentity} from '../process/process.js';
import {codexDeliveryHoldText} from '../broker/delivery/codex-delivery-hold-text.js';
import {hostingRecord,writeHosting,type SessionTransfers} from '../broker/recovery/session-hosting.js';
import {AgyForegroundBindings} from '../broker/rooms/agy-foreground.js';
import {formatGlobalStatus} from '../integration/mcp/presentation.js';
import {BridgeError,RuntimeRecoveryHold} from '../shared/errors.js';
import {type Peer,type Endpoint} from '../types.js';
import {fixture,lifecycle} from './support/broker-fixture.js';
import {registration} from './support/registration.js';
import type {BrokerHealthCoordinator} from '../broker/health/coordinator.js';
import type {StartupRoutes} from '../broker/startup-routes.js';

async function setup(t:TestContext){
  const f=fixture(t),pair=f.store.pair(f.c.id,f.x.id),identity=await processIdentity(process.pid),runtimeId=randomUUID();
  f.store.updatePeer(f.x.id,{owner:'nxbridge',state:'ready'});
  f.store.saveEndpoint({...f.store.endpoint(f.x.id)!,mode:'app-server',address:'ws://127.0.0.1:9123',
    active:true,runtimeId,pid:process.pid,procStart:identity.startedAt,configHome:f.broker.home});
  saveManagedRuntime(f.broker.home,{id:runtimeId,peerId:f.x.id,owner:managedMarker(f.broker.home),kind:'owned',state:'ready',
    endpoint:'ws://127.0.0.1:9123',authenticatedLoopback:true,pid:process.pid,procStart:identity.startedAt,createdAt:Date.now()});
  const routes=new CodexOwnedRoutes(),rpc=new RpcClient(()=>{},()=>{});
  t.after(()=>rpc.close());
  routes.bind(id=>lifecycle(f.broker).ownedCodexRoute(id));
  const peer=()=>f.store.peer(f.x.id),endpoint=()=>f.store.endpoint(f.x.id)!;
  const confirm=()=>routes.subscribed({peer:peer(),endpoint:endpoint()},rpc);
  f.codex.hasSubscription=(p,e)=>routes.permits({peer:p,endpoint:e},rpc);
  Object.assign(f.codex,{attach:async(p:Peer,e:Endpoint,options?:{prepare?:()=>void})=>{
    options?.prepare?.();f.codex.attached.push({peer:p,endpoint:e});
    if(f.codex.attachFailure)throw f.codex.attachFailure;
    f.store.saveEndpoint({...e,active:true});confirm();return rpc;
  }});
  confirm();
  const takeovers=new Takeovers(f.store),lease=()=>takeovers.begin(peer(),endpoint());
  const wake=()=>((f.broker as unknown as {signalCodexWake(p:Peer,e:Endpoint):Promise<unknown>}).signalCodexWake(peer(),endpoint()));
  const hosting=()=>((f.broker.status() as any).peers.find((p:Peer)=>p.id===f.x.id).hosting);
  return{...f,pair,routes,rpc,peer,endpoint,confirm,takeovers,lease,wake,hosting};
}

test('远程窗口打开后保留原后台的物理订阅许可',async t=>{
  const f=await setup(t),route=lifecycle(f.broker).ownedCodexRoute(f.x.id)!;
  assert.ok(route);assert.equal(f.routes.permits(route,f.rpc),true);
  f.lease();
  assert.equal(f.routes.permits(route,f.rpc),true,'接管窗口沿用同一后台时，已核验订阅不能因此失效');
});

test('声明前的外窗冲突不能授权恢复 Codex 订阅，已取得的授权也在提交前失效',async t=>{
  const f=await setup(t),entry={pid:51011,procStart:'原前台'},other={pid:51012,procStart:'外窗'};
  const leases=new Takeovers(f.store,async rows=>rows.map(()=>'alive'),undefined,async(_lease,_host,row)=>row,()=>true);
  const lease=leases.begin(f.peer(),f.endpoint());
  claimDirectWindow(f.store,leases,lease,entry);
  const check=()=>leases.codexSubscriptionGuard(f.peer(),f.endpoint());
  const guard=await check();guard();
  const key='takeover:'+f.x.id,current=leases.get(f.x.id)!;
  f.store.setSetting(key,{...current,wait:{since:Date.now(),reason:'missing'}});
  const {address,runtimeId}=f.endpoint(),sessionId=f.peer().sessionId!;
  new CodexForegroundWindows(f.store,async()=>{}).register({sessionId,endpoint:address,runtimeId,foreground:other});
  await leases.remoteWindow(sessionId,address,other,runtimeId);
  assert.equal(leases.wait(f.x.id)?.reason,'foreign');
  assert.throws(guard,{code:'takeover_unverified'});
  await assert.rejects(check(),{code:'takeover_unverified'});
});

test('关窗声明保留原订阅的观察能力，暂停直投和唤醒，恢复后只投递一次',async t=>{
  const f=await setup(t),lease=f.lease(),key='takeover:'+f.x.id;
  const message=f.store.accept(f.pair,f.c,'等待接续','pending-resume');
  f.store.setSetting(key,{...lease,assertedAt:0});
  assert.equal(lifecycle(f.broker).deliveryActivationHold(f.x.id),'takeover_unverified');
  assert.ok(f.routes.permissionReadLease({peer:f.peer(),endpoint:f.endpoint()},f.rpc));
  f.codex.emit('state',f.x.sessionId,'busy',f.endpoint().address,f.endpoint());
  assert.equal(f.peer().state,'busy');
  f.codex.emit('state',f.x.sessionId,'ready',f.endpoint().address,f.endpoint());
  await f.wake();
  assert.equal(f.store.message(message.id).attempts,0);
  assert.deepEqual(f.codex.injected,[]);assert.deepEqual(f.codex.woken,[]);
  f.store.deleteSetting(key);
  f.store.setSetting('takeoverAsserted:'+f.x.id,{sessionId:f.x.sessionId});
  await f.wake();await f.wake();
  assert.equal(f.store.message(message.id).state,'contextObserved');
  assert.equal(f.codex.injected.length,1);assert.equal(f.codex.woken.length,1);
});

test('Codex 直投预检期间关窗，即使适配器仍报告已有订阅也不投递',async t=>{
  const f=await setup(t),lease=f.lease(),read=f.codex.injectionState.bind(f.codex);
  const pending=f.store.accept(f.pair,f.c,'预检尚未结束','pending-injection');
  f.codex.hasSubscription=()=>true;
  f.codex.injectionState=async(...args)=>{
    const state=await read(...args);
    f.store.setSetting('takeover:'+f.x.id,{...lease,assertedAt:Date.now()});
    return state;
  };
  await f.wake();
  assert.ok(f.takeovers.get(f.x.id)?.assertedAt);
  assert.equal(f.store.message(pending.id).attempts,0);
  assert.deepEqual(f.codex.injected,[]);assert.deepEqual(f.codex.woken,[]);
});

test('关窗待核验仅续登同一自有后台，迟到登记不替换代次或撤销用户窗口',async t=>{
  const f=await setup(t),id=f.x.id,original=f.endpoint();
  const input=()=>registration('codex',f.x.sessionId!,{state:'busy',endpoint:{...original,epoch:original.address}});
  await managedCodexRegistration(f.store,f.broker.home,input());
  f.store.setSetting('takeover:'+id,{...f.lease(),assertedAt:0});
  f.store.updatePeer(id,{state:'ready'});
  const observed=await managedCodexRegistration(f.store,f.broker.home,input());
  assert.equal(observed?.state,'busy');
  const stale=input();stale.endpoint.runtimeId='stale';
  f.codex.emit('register',stale,id);f.codex.emit('register',stale);
  assert.equal(f.endpoint().runtimeId,original.runtimeId);
  f.store.updatePeer(id,{owner:'user'});
  f.store.adopt(id,registration('codex',f.x.sessionId!,{endpoint:{mode:'embedded',address:'',epoch:'user',pid:1234,procStart:'user',configHome:f.broker.home}}));
  const binding=f.store.bindings.current(id);assert.ok(binding);
  await assert.rejects(managedCodexRegistration(f.store,f.broker.home,input()),{code:'foreground_active'});
  assert.equal(f.peer().owner,'user');assert.deepEqual(f.store.bindings.current(id),binding);
});

test('接续后遇到外窗时保留历史和在途回执，暂停首次取件、托管切换和再次开窗',async t=>{
  const {store,broker,c,x}=fixture(t),pair=store.pair(c.id,x.id),peer=store.updatePeer(x.id,{owner:'nxbridge'});
  const actor={host:'codex' as const,memberId:x.id,sessionId:x.sessionId!,callId:'pickup'};
  const previous=store.accept(pair,c,'到达窗口','before-hold'),receipt=broker.receive(actor);
  assert.equal(store.message(previous.id).state,'unknown');
  const pending=store.accept(pair,c,'等待外窗结束','after-hold'),lease=new Takeovers(store).begin(peer,store.endpoint(x.id));
  store.setSetting('takeover:'+x.id,{...lease,assertedAt:Date.now()});
  await broker.dispatch('hook',{actor,session_id:x.sessionId,hook_event_name:'PostToolUse',tool_name:'claude.receive_messages',tool_response:receipt});
  assert.equal(store.message(previous.id).state,'contextObserved');
  await broker.dispatch('messages.read',{actor,message_ids:[previous.id]});
  await assert.rejects(broker.dispatch('messages.read',{actor,message_ids:[pending.id]}),{code:'takeover_unverified'});
  const facts=await broker.dispatch('recovery.facts',{actor,include_messages:true,message_ids:[pending.id]}) as {text:string};
  assert.doesNotMatch(facts.text,/等待外窗结束/);
  assert.deepEqual(await broker.dispatch('receive',{...actor,callId:'again'}),{messages:[],status:'held',reason:'takeover_unverified'});
  assert.deepEqual(await broker.dispatch('messages.pending-hint',actor),{});
  assert.equal(store.message(pending.id).attempts,0);
  const {transfers}=broker as unknown as {transfers:SessionTransfers};
  for(const action of ['adopt','wait','release'] as const)await assert.rejects(transfers[action](peer),{code:'holder_unknown'});
  await assert.rejects(broker.dispatch('open',{host:'codex',peer_id:peer.id}),{code:'foreground_active'});
  assert.equal(store.peer(x.id).owner,'nxbridge');
});

test('Claude 预检中出现关窗声明时不写出，也不领取同批下一条',async t=>{
  const {store,broker,c,x,claude}=fixture(t),pair=store.pair(c.id,x.id),lease=new Takeovers(store).begin(c,store.endpoint(c.id));
  const first=store.accept(pair,x,'预检中','preflight'),next=store.accept(pair,x,'还没领取','next');
  const deliver=claude.deliver.bind(claude);
  const mock=t.mock.method(claude,'deliver',async(...args:Parameters<typeof deliver>)=>{
    store.setSetting('takeover:'+c.id,{...lease,assertedAt:Date.now()});
    return deliver(...args);
  });
  const sender=broker as unknown as {deliverPair(id:string,rows:ReturnType<typeof store.pendingFacts>,ready:Promise<boolean>):Promise<boolean>};
  await sender.deliverPair(c.id,store.pendingFacts(c.id),Promise.resolve(true));
  assert.equal(mock.mock.callCount(),1);assert.deepEqual(claude.delivered,[]);
  assert.equal(store.message(first.id).state,'accepted');assert.equal(store.message(next.id).attempts,0);
});

test('Gemini 前台租约即使仍匹配进程和房间，关窗声明后也不能继续取件',t=>{
  const {store,broker,c,x}=fixture(t),pair=store.pair(c.id,x.id);
  const agy=store.register(registration('agy','g',{endpoint:{mode:'agy-foreground',address:'g',epoch:'g',pid:1234,procStart:'agy'}}));
  store.rooms.promotePair(pair.id,agy.id,store.rooms.room(pair.id)!.revision);
  const takeovers=new Takeovers(store),endpoint=store.endpoint(agy.id)!;
  const foreground=new AgyForegroundBindings(store,broker.config,broker.home,takeovers,()=>undefined);
  const lease={...takeovers.begin(agy,endpoint,undefined,undefined,undefined,undefined,{configHome:broker.home,ready:true}),foreground:{pid:endpoint.pid,procStart:endpoint.procStart}};
  store.setSetting('takeover:'+agy.id,lease);assert.equal(foreground.takeoverPickup(agy,endpoint),true);
  store.setSetting('takeover:'+agy.id,{...lease,assertedAt:0});assert.equal(foreground.takeoverPickup(agy,endpoint),false);
});

for(const ordinary of [false,true])test('租约结束只撤下本次接管的核验失败，不清除后来普通恢复的门禁：'+ordinary,async t=>{
  const f=await setup(t),foreground={pid:91231,procStart:'ended-window'};
  const takeovers=new Takeovers(f.store,async rows=>rows.map(row=>row.pid===foreground.pid?'dead':'alive'),undefined,undefined,()=>false);
  const lease=takeovers.begin(f.peer(),f.endpoint());claimDirectWindow(f.store,takeovers,lease,foreground);
  const event={memberId:f.x.id,sessionId:f.peer().sessionId,runtimeId:f.endpoint().runtimeId,endpoint:f.endpoint().address};
  f.codex.emit('sessionVerificationFailed',{...event,takeover:true,error:{code:'takeover_profile_unverified',message:'原窗口记录尚未确认'}});
  assert.equal(f.hosting().phase,'blocked');
  if(ordinary){
    f.codex.emit('sessionVerifying',{...event,runtimeId:'ordinary-restart'});
    f.codex.emit('sessionVerificationFailed',{...event,runtimeId:'ordinary-restart',error:{code:'policy_verification_failed',message:'普通恢复仍待核验'}});
  }
  assert.equal(await takeovers.returned(f.x.id,lease.id),true);
  assert.equal(f.hosting().phase,ordinary?'blocked':'background');
  assert.equal(hostingRecord(f.store,f.peer())?.verificationError?.code,ordinary?'policy_verification_failed':undefined);
  assert.equal(f.codex.ensured,0);assert.deepEqual(f.codex.created,[]);assert.deepEqual(f.codex.released,[]);
});

test('接管前台结局未知仍沿用原订阅投递，退出租约后不重复送信或唤醒',async t=>{
  const f=await setup(t);let foreground:'unknown'|'dead'='unknown';
  const takeovers=new Takeovers(f.store,async rows=>rows.map(row=>row.pid===91231?foreground:'alive'),undefined,undefined,()=>false);
  const lease=takeovers.begin(f.peer(),f.endpoint());claimDirectWindow(f.store,takeovers,lease,{pid:91231,procStart:'foreground'});
  const message=f.store.accept(f.pair,f.c,'原任务继续','held-task');
  assert.equal(await takeovers.returned(f.x.id,lease.id),false);
  await f.wake();assert.equal(f.store.message(message.id).state,'contextObserved');assert.equal(f.store.message(message.id).attempts,1);
  assert.equal(f.codex.injected.length,1);assert.equal(f.codex.woken.length,1);
  foreground='dead';assert.equal(await takeovers.returned(f.x.id,lease.id),true);
  await f.wake();assert.equal(f.codex.injected.length,1);assert.equal(f.codex.woken.length,1);
  assert.equal(f.codex.ensured,0);assert.deepEqual(f.codex.created,[]);assert.deepEqual(f.codex.released,[]);
});

test('接管中的忙碌会话保持既有取件语义，空闲后只接续一次',async t=>{
  const f=await setup(t);f.lease();f.store.updatePeer(f.x.id,{state:'busy'});
  const message=f.store.accept(f.pair,f.c,'忙碌时到达','busy-task');
  await f.wake();assert.equal(f.store.message(message.id).state,'accepted');assert.equal(f.codex.woken.length,0);
  assert.equal(f.hosting().delivery_hold.code,'session_busy');
  f.store.updatePeer(f.x.id,{state:'ready'});await f.wake();await f.wake();
  assert.equal(f.store.message(message.id).state,'contextObserved');assert.equal(f.store.message(message.id).attempts,1);
  assert.equal(f.codex.injected.length,1);assert.equal(f.codex.woken.length,1);
});

for(const boundary of ['ledger','event','patrol','inflight','register','handoff'] as const)test('窗口新输入与来信竞态不另开轮次，原生空闲后按原消息投递：'+boundary,async t=>{
  const f=await setup(t);f.lease();const read=f.codex.injectionState.bind(f.codex);
  const broker=f.broker as unknown as {scheduling:boolean;runtimeHealth:BrokerHealthCoordinator;startupRoutes:StartupRoutes;catchUpOwnedRoutes(ids:Iterable<string>):Promise<void>};
  t.mock.timers.enable({apis:['Date'],now:Date.now()});
  const message=f.store.accept(f.pair,f.c,'与人工输入同时到达','input-race');
  let idle=false,reads=0;
  f.codex.injectionState=async(...args)=>{
    reads++;const value=await read(...args);
    if(idle)return value;
    if(boundary!=='patrol'&&boundary!=='handoff')f.store.updatePeer(f.x.id,{state:'busy'});
    if(boundary==='inflight')f.store.updatePeer(f.x.id,{state:'ready'});
    return{...value,thread:{...value.thread,status:{type:'active'},turns:[{id:'user-turn',status:'inProgress'}]}};
  };
  await f.wake();assert.equal(f.store.message(message.id).state,'accepted');assert.equal(f.store.message(message.id).attempts,0);
  assert.equal(f.codex.injected.length,0);assert.equal(f.codex.woken.length,0);
  idle=true;
  if(boundary==='ledger')f.store.updatePeer(f.x.id,{state:'ready'});
  if(boundary==='event'){
    const stale={...f.endpoint(),epoch:'historical-route',address:'ws://127.0.0.1:9124',active:false};
    f.store.saveEndpoint(stale);
    f.codex.emit('state',f.peer().sessionId,'ready',stale.address,stale);
    assert.equal(f.peer().state,'busy','历史端点的空闲事件不能替代当前原生路线的证据');
    f.codex.emit('state',f.peer().sessionId,'ready',f.endpoint().address,f.endpoint());
  }
  if(boundary==='register'||boundary==='handoff'){
    broker.scheduling=true;
    if(boundary==='register')f.codex.emit('register',registration('codex',f.peer().sessionId!,{state:'ready',endpoint:f.endpoint()}),f.x.id);
    else{
      broker.startupRoutes.begin([f.x.id]);
      t.mock.method(f.codex,'connect',async()=>({request:async(method:string)=>method==='thread/turns/list'
        ?{data:[{id:'user-turn',status:'completed'}]}
        :{thread:{id:f.peer().sessionId,status:{type:'idle'}}}}));
      await broker.catchUpOwnedRoutes([f.x.id]);
      assert.equal(broker.startupRoutes.blocked(f.x.id),false);
    }
    await broker.runtimeHealth.waitForIdle();
    assert.equal(f.store.message(message.id).state,'contextObserved','未推进模拟时钟也应完成投递');
    broker.scheduling=false;
  }
  if(boundary==='patrol'){
    t.mock.timers.tick(9999);await f.wake();
    assert.equal(reads,1,'没有新的空闲证据时保留重查间隔');
    assert.equal(f.store.message(message.id).state,'accepted');
    t.mock.timers.tick(1);
  }
  await f.wake();await f.wake();
  assert.equal(f.store.message(message.id).state,'contextObserved');assert.equal(f.codex.injected.length,1);assert.equal(f.codex.woken.length,1);
});

test('接管期间修复订阅失败保留原路由的身份阻挡，不停止接管中的后台',async t=>{
  const f=await setup(t),lease=f.lease();
  f.routes.revoke(f.endpoint().address,f.peer().sessionId!);
  const conflict=new BridgeError('codex_identity_conflict','接管窗口身份冲突');
  f.codex.attachFailure=conflict;
  await lifecycle(f.broker).schedulePairedRecovery(f.x.id,true);
  assert.equal(identityHold(f.store,f.peer())?.code,conflict.code);
  assert.equal(f.takeovers.get(f.x.id)?.id,lease.id);
  assert.equal(f.codex.attached.length,1);
  assert.deepEqual(f.store.faults.status(),[]);
});

test('接管期间丢失订阅时仅修复原连接，完整准备及重启和接班认领仍被拦住',async t=>{
  const f=await setup(t);f.lease();f.routes.revoke(f.endpoint().address,f.peer().sessionId!);
  await lifecycle(f.broker).schedulePairedRecovery(f.x.id,true);
  assert.equal(f.codex.hasSubscription(f.peer(),f.endpoint()),true);assert.equal(f.codex.attached.length,1);
  await assert.rejects(lifecycle(f.broker).prepare(f.peer()),{code:'foreground_active'});
  await assert.rejects((f.broker as any).restartCodex({peer_id:f.x.id}),{code:'foreground_active'});
  assert.deepEqual((f.broker as any).handoffRoutes(),[]);
  assert.equal(f.codex.ensured,0);assert.deepEqual(f.codex.created,[]);assert.deepEqual(f.codex.released,[]);
});

test('未取得订阅的真实原因同时显示在托管状态和发送方既有提醒中',async t=>{
  const f=await setup(t);f.lease();f.routes.revoke(f.endpoint().address,f.peer().sessionId!);
  t.mock.timers.enable({apis:['Date'],now:Date.now()});
  f.store.accept(f.pair,f.c,'等待已核验订阅','unsubscribed');t.mock.timers.tick(120001);
  assert.equal(f.hosting().delivery_hold.code,'owned_subscription_waiting','尚未尝试重接，不能先断言窗口归属无法核验');
  f.codex.attachFailure=new RuntimeRecoveryHold('takeover_unverified','持有者尚未确认');
  await lifecycle(f.broker).schedulePairedRecovery(f.x.id,true);
  const status=f.hosting(),direct=await f.broker.dispatch('hosting.status',{peer_id:f.x.id}) as any;
  assert.equal(status.wake_capable,true);assert.equal(status.delivery_hold.code,'takeover_unverified');
  assert.equal(status.delivery_hold.status,codexDeliveryHoldText('takeover_unverified').status);
  assert.equal(status.delivery_hold.model,codexDeliveryHoldText('takeover_unverified').model);
  assert.deepEqual(direct.hosting.delivery_hold,status.delivery_hold);
  f.broker.pairAnomalies.observe(f.pair,f.peer());
  const issue=f.broker.pairAnomalies.issues(f.x.id).find(row=>row.kind==='delivery_accepted')!;
  assert.ok(issue);assert.ok(issue.message.includes(codexDeliveryHoldText('takeover_unverified').model));
  assert.ok(issue.message.includes('takeover_unverified'));
  const visible=()=>formatGlobalStatus(f.broker.status()).includes('消息暂缓：'+status.delivery_hold.status);
  assert.equal(visible(),false,'自动重连期间不打扰用户');
  t.mock.timers.tick(299999);
  assert.equal(visible(),false,'核验结果改变了暂缓原因，不借用先前等待订阅的两分钟');
  t.mock.timers.tick(1);
  assert.equal(visible(),true,'当前暂缓原因满五分钟后显示');
  await f.wake();assert.equal(f.codex.woken.length,0,'有唤醒通道不代表本次已取得订阅许可');
  f.confirm();assert.equal(f.hosting().wake_capable,true);assert.equal(f.hosting().delivery_hold,undefined);
});

test('过期接管租约不能借用同地址的新原生代次',async t=>{
  const f=await setup(t);f.lease();f.store.saveEndpoint({...f.endpoint(),procStart:'replacement',native:{pid:process.pid,procStart:'replacement'}});
  assert.equal(lifecycle(f.broker).ownedCodexRoute(f.x.id),undefined);
  assert.equal(await lifecycle(f.broker).schedulePairedRecovery(f.x.id,true),false);
  assert.equal(f.codex.attached.length,0);assert.equal(f.hosting().delivery_hold.code,'takeover_unverified');
  assert.equal(f.codex.ensured,0);
});

for(const second of ['alive','unknown'] as const)test('同会话另一窗口仍为 '+second+' 时不结束接管租约',async t=>{
  const f=await setup(t);
  const first={pid:91231,procStart:'first'},other={pid:91232,procStart:'second'};
  const probe=async(rows:{pid:number;procStart:string}[])=>rows.map(row=>row.pid===first.pid?'dead' as const:row.pid===other.pid?second:'alive' as const);
  const takeovers=new Takeovers(f.store,probe,undefined,undefined,()=>false),lease=takeovers.begin(f.peer(),f.endpoint());
  claimDirectWindow(f.store,takeovers,lease,first);
  const windows=new CodexForegroundWindows(f.store,async()=>assert.fail('另一个窗口尚未确认退出'),probe);
  windows.register({endpoint:f.endpoint().address,sessionId:f.peer().sessionId!,foreground:first});
  windows.register({endpoint:f.endpoint().address,sessionId:f.peer().sessionId!,foreground:other});
  assert.equal(await takeovers.returned(f.x.id,lease.id),false);
  assert.ok(takeovers.get(f.x.id));
  assert.equal(f.routes.permits(lifecycle(f.broker).ownedCodexRoute(f.x.id)!,f.rpc),true);
});

test('核验前台退出期间新增同会话窗口，旧快照不结清租约',async t=>{
  const f=await setup(t),first={pid:91231,procStart:'first'},other={pid:91232,procStart:'second'};
  let enter!:()=>void,resume!:()=>void;
  const entered=new Promise<void>(resolve=>{enter=resolve;}),release=new Promise<void>(resolve=>{resume=resolve;});
  const takeovers=new Takeovers(f.store,async rows=>{
    enter();await release;return rows.map(row=>row.pid===first.pid?'dead' as const:'alive' as const);
  },undefined,undefined,()=>false),lease=takeovers.begin(f.peer(),f.endpoint());
  claimDirectWindow(f.store,takeovers,lease,first);
  const returning=takeovers.returned(f.x.id,lease.id);await entered;
  const windows=new CodexForegroundWindows(f.store,async()=>{});
  windows.register({endpoint:f.endpoint().address,sessionId:f.peer().sessionId!,foreground:other});
  resume();assert.equal(await returning,false);assert.ok(takeovers.get(f.x.id));
  assert.equal(f.codex.ensured,0);assert.deepEqual(f.codex.released,[]);
});

for(const state of ['alive','unknown','dead'] as const)test('追加订阅仅由同代次存活持有者授权：'+state,async t=>{
  const f=await setup(t),foreground={pid:91231,procStart:'verified-holder'};
  const takeovers=new Takeovers(f.store,async rows=>rows.map(row=>row.pid===foreground.pid?state:'alive'),undefined,undefined,()=>true);
  const lease=takeovers.begin(f.peer(),f.endpoint());claimDirectWindow(f.store,takeovers,lease,foreground);
  f.routes.revoke(f.endpoint().address,f.peer().sessionId!);
  if(state!=='alive'){
    await assert.rejects(takeovers.codexSubscriptionGuard(f.peer(),f.endpoint()),{code:'takeover_unverified'});
    assert.equal(f.hosting().delivery_hold.code,'owned_subscription_waiting');return;
  }
  const guard=await takeovers.codexSubscriptionGuard(f.peer(),f.endpoint());guard();
  f.store.saveEndpoint({...f.endpoint(),procStart:'new-generation'});
  assert.throws(guard,{code:'takeover_unverified'});
});

test('另一明确同会话窗口可授权追加订阅，未知会话窗口只保护租约不授予许可',async t=>{
  const f=await setup(t),foreground={pid:91231,procStart:'other-holder'};
  let native=false;
  const takeovers=new Takeovers(f.store,async rows=>rows.map(()=>'alive'),undefined,
    async(_lease,_host,row)=>native?row:undefined,()=>true);
  takeovers.begin(f.peer(),f.endpoint());
  const windows=new CodexForegroundWindows(f.store,async()=>{});
  const entry={endpoint:f.endpoint().address,runtimeId:f.endpoint().runtimeId,foreground};
  windows.register(entry);
  await assert.rejects(takeovers.codexSubscriptionGuard(f.peer(),f.endpoint()),{code:'takeover_unverified'});
  windows.register({...entry,sessionId:f.peer().sessionId!});
  await assert.rejects(takeovers.codexSubscriptionGuard(f.peer(),f.endpoint()),{code:'takeover_unverified'});
  native=true;
  const guard=await takeovers.codexSubscriptionGuard(f.peer(),f.endpoint());guard();
  f.store.setSetting('codexForegroundWindows',[]);assert.throws(guard,{code:'takeover_unverified'});
});

test('核验存活期间接管租约结束，迟到证明不能授权追加订阅',async t=>{
  const f=await setup(t),foreground={pid:91231,procStart:'old-holder'};
  let enter!:()=>void,resume!:()=>void;
  const entered=new Promise<void>(resolve=>{enter=resolve;}),release=new Promise<void>(resolve=>{resume=resolve;});
  const takeovers=new Takeovers(f.store,async rows=>{enter();await release;return rows.map(()=>'alive');},undefined,undefined,()=>true);
  const lease=takeovers.begin(f.peer(),f.endpoint());claimDirectWindow(f.store,takeovers,lease,foreground);
  const proof=assert.rejects(takeovers.codexSubscriptionGuard(f.peer(),f.endpoint()),{code:'takeover_unverified'});
  await entered;f.store.setSetting('takeover:'+f.x.id,null);resume();await proof;
});

test('恢复原订阅途中打开接手窗口，交给接手路径而不记录启动失败或中断投递',async t=>{
  const f=await setup(t),attach=f.codex.attach.bind(f.codex);let enter!:()=>void,resume!:()=>void;
  const entered=new Promise<void>(resolve=>{enter=resolve;}),release=new Promise<void>(resolve=>{resume=resolve;});
  Object.assign(f.codex,{attach:async(...args:Parameters<typeof attach>)=>{enter();await release;return attach(...args);}});
  const preparing=lifecycle(f.broker).prepare(f.peer());await entered;f.lease();resume();await preparing;
  assert.equal(f.peer().state,'ready');assert.equal(f.peer().launchFailure,undefined);
  assert.notEqual(f.broker.managedRecovery.get(f.x.id)?.state,'blocked');
  const message=f.store.accept(f.pair,f.c,'接手竞态后的来信','takeover-prepare-race');await f.wake();
  assert.equal(f.store.message(message.id).state,'contextObserved');assert.equal(f.store.message(message.id).attempts,1);
  assert.equal(f.codex.ensured,0);assert.deepEqual(f.codex.created,[]);assert.deepEqual(f.codex.released,[]);
});

test('会话暂停与配对暂停分别说明，原生冲突展示不被暂停原因遮住',async t=>{
  const f=await setup(t);f.lease();f.store.updatePeer(f.x.id,{state:'paused',pauseReason:'restart_incomplete'});
  f.store.setSetting('managedRuntimeConflict:'+f.x.id,{sessionId:'other-root'});
  assert.equal(f.hosting().delivery_hold.code,'restart_incomplete');assert.equal(f.hosting().phase,'blocked');assert.equal(f.hosting().reason,'session_conflict');
  assert.equal(f.hosting().delivery_hold.model,codexDeliveryHoldText('restart_incomplete',{peerId:f.x.id}).model);
  assert.match(f.hosting().delivery_hold.status,new RegExp(`在独立终端运行 nxbridge restart codex --member ${f.x.id} 按原设置重新启动，核对通过后会自动恢复投递。$`));
  assert.doesNotMatch(f.hosting().delivery_hold.status,/doctor/);
  assert.doesNotMatch(f.hosting().delivery_hold.model,/doctor/);
  f.store.updatePeer(f.x.id,{pauseReason:'interrupted'});assert.equal(f.hosting().delivery_hold.code,'peer_paused');
  f.store.setPaused(true,f.pair.id);
  assert.equal(f.hosting().delivery_hold.code,'pair_paused');assert.equal(f.hosting().phase,'blocked');assert.equal(f.hosting().reason,'session_conflict');
  assert.match(f.hosting().delivery_hold.status,new RegExp(`在独立终端运行 nxbridge resume --member ${f.x.id}`));
});

test('接管期间模型设置等待生效时原有连接继续投递',async t=>{
  const f=await setup(t),lease=f.lease();claimDirectWindow(f.store,f.takeovers,lease,{pid:2147483647,procStart:'1'});f.broker.profiles.set(f.peer(),{model:'requested-model'});
  const message=f.store.accept(f.pair,f.c,'等设置生效再处理','takeover-profile');await f.wake();
  assert.equal(f.hosting().delivery_hold,undefined);assert.equal(f.store.message(message.id).state,'contextObserved');assert.equal(f.codex.woken.length,1);
  assert.equal(await f.takeovers.returned(f.x.id,lease.id),true);assert.equal(f.broker.profiles.view(f.peer()).delivery_held,false);
});

for(const state of ['window_closed','awaiting_window','blocked','transition'] as const)test('托管等待原因保留实际下一步：'+state,async t=>{
  const f=await setup(t);
  if(state==='window_closed'){f.store.updatePeer(f.x.id,{owner:'user',state:'offline'});f.store.deactivate(f.x.id);}
  if(state==='awaiting_window'){f.store.updatePeer(f.x.id,{owner:'user',state:'offline'});writeHosting(f.store,f.peer(),{phase:'awaiting_window',released:true});}
  if(state==='blocked')writeHosting(f.store,f.peer(),{reason:'bootstrap_policy_unsupported'});
  if(state==='transition')writeHosting(f.store,f.peer(),{phase:'adopting',reason:undefined});
  const expected={window_closed:'hosting_window_closed',awaiting_window:'hosting_awaiting_window',blocked:'hosting_blocked',transition:'hosting_transition'};
  assert.equal(f.hosting().delivery_hold.code,expected[state]);
});

test('接手订阅暂缺安静退避，不累积故障，接回后沿用原消息一次投递',async t=>{
  const f=await setup(t);f.lease();f.routes.revoke(f.endpoint().address,f.peer().sessionId!);
  t.mock.timers.enable({apis:['Date'],now:Date.now()});
  f.codex.attachFailure=new RuntimeRecoveryHold('takeover_unverified','持有者尚未确认');
  const message=f.store.accept(f.pair,f.c,'等接回原连接','takeover-quiet');
  for(let tick=0;tick<5;tick++){assert.equal(await lifecycle(f.broker).schedulePairedRecovery(f.x.id,true),false);t.mock.timers.tick(1000);}
  assert.equal(f.codex.attached.length,1);assert.deepEqual(f.store.faults.status(),[]);assert.equal(f.peer().launchFailure,undefined);
  assert.equal(f.hosting().delivery_hold.code,'takeover_unverified');assert.equal(f.store.message(message.id).attempts,0);
  assert.match(f.hosting().delivery_hold.reason,/持有者尚未确认/);
  f.codex.attachFailure=new RuntimeRecoveryHold('owned_subscription_waiting','原生订阅回执尚未到达');
  assert.equal(await lifecycle(f.broker).schedulePairedRecovery(f.x.id,true),false);
  assert.equal(f.hosting().delivery_hold.code,'owned_subscription_waiting');assert.match(f.hosting().delivery_hold.reason,/原生订阅回执尚未到达/);
  t.mock.timers.tick(5000);
  f.codex.attachFailure=undefined;assert.equal(await lifecycle(f.broker).schedulePairedRecovery(f.x.id,true),true);await f.wake();
  assert.equal(f.codex.attached.length,3);assert.equal(f.hosting().delivery_hold,undefined);assert.equal(f.store.message(message.id).state,'contextObserved');assert.equal(f.store.message(message.id).attempts,1);
});

test('带恢复事故的准备竞态尚未接回订阅时，不提前公布同会话恢复成功',async t=>{
  const f=await setup(t),attach=f.codex.attach.bind(f.codex);let enter!:()=>void,resume!:()=>void;
  const entered=new Promise<void>(resolve=>{enter=resolve;}),release=new Promise<void>(resolve=>{resume=resolve;});
  f.broker.managedRecovery.observe(f.peer(),f.pair,f.endpoint());
  const settled=t.mock.method(f.broker.managedRecovery,'settled');
  (f.broker as any).runtimeHealth.probeRuntime=async()=>({});
  Object.assign(f.codex,{attach:async(...args:Parameters<typeof attach>)=>{enter();await release;return attach(...args);}});
  const recovering=lifecycle(f.broker).recover(f.peer(),{reason:'隔离夹具核验接手竞态'});await entered;
  f.lease();f.routes.revoke(f.endpoint().address,f.peer().sessionId!);
  f.codex.attachFailure=new RuntimeRecoveryHold('takeover_unverified','窗口归属仍未核验');resume();
  assert.equal(await recovering,false);assert.equal(settled.mock.callCount(),0);
  assert.equal(f.codex.hasSubscription(f.peer(),f.endpoint()),false);assert.equal(f.hosting().delivery_hold.code,'takeover_unverified');
});

test('接手期间显式轮次恢复不发送中断或继续输入，预览也不提供恢复命令',async t=>{
  const f=await setup(t);f.lease();
  const recover=(f.broker as any).recoverTurn.bind(f.broker);
  await assert.rejects(recover('stalled',false,'lease-recover',{peer_id:f.x.id}),{code:'foreground_active'});
  (f.broker as any).runtimeHealth.probeTurnHealth=async()=>({turnId:'stalled',state:'running',lastProgressAt:Date.now()-60000,tools:[]});
  const preview=await recover(undefined,true,undefined,{peer_id:f.x.id});
  assert.equal(preview.recoveryCommand,null);assert.equal(preview.recoveryBlocked,'foreground_active');
  assert.equal(f.codex.connected.length,0);assert.equal(f.codex.woken.length,0);assert.equal(f.codex.injected.length,0);
});

test('轮次恢复连接期间出现接手窗口，副作用前的复核阻止中断和继续输入',async t=>{
  const f=await setup(t);let requests=0;
  (f.broker as any).runtimeHealth.probeTurnHealth=async()=>({turnId:'stalled',state:'running',lastProgressAt:Date.now()-60000,tools:[]});
  Object.assign(f.codex,{connect:async()=>{f.lease();return{request:async()=>{requests++;assert.fail('接手之后不能提交轮次控制请求');}};}});
  await assert.rejects((f.broker as any).recoverTurn('stalled',false,'race-recover',{peer_id:f.x.id}),{code:'foreground_active'});
  assert.equal(requests,0);assert.equal(f.codex.woken.length,0);assert.equal(f.codex.injected.length,0);
});
