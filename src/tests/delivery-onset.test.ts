import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import type {DatabaseSync} from 'node:sqlite';
import {Broker,type Adapters} from '../broker/coordinator.js';
import type {DeliveryOnsets} from '../broker/delivery/delivery-onset.js';
import type {BrokerHealthCoordinator} from '../broker/health/coordinator.js';
import type {StartupRoutes} from '../broker/startup-routes.js';
import {DEFAULT_CONFIG} from '../config/defaults.js';
import {CodexDirectDelivery,directScope} from '../hosts/codex/codex-direct.js';
import {observeDaemonContext} from '../hosts/codex/daemon-wake.js';
import {QUIET_MS} from '../shared/status-visibility.js';
import {Store} from '../storage/store.js';
import {fixture} from './support/broker-fixture.js';
import {FakeAdapter} from './support/fake-adapter.js';
import {registration} from './support/registration.js';
import {temporaryDirectory} from './support/temporary.js';

const internals=(broker:Broker)=>broker as unknown as {
  runtimeHealth:BrokerHealthCoordinator;deliveryOnsets:DeliveryOnsets;startupRoutes:StartupRoutes;
};
const view=(broker:Broker,store:Store,id:string)=>internals(broker).runtimeHealth.deliveryGuidance(store.peer(id));
const daemon=(store:Store,id:string)=>store.saveEndpoint({...store.endpoint(id)!,mode:'embedded',daemon:{address:'unix://fixture'}});
const changes=(store:Store)=>(store as unknown as {db:DatabaseSync}).db.prepare('SELECT total_changes() AS n').get()!.n;

test('两人房间从真实等待起算，队列持续非空时不重置，认领清空后立即重新入队也不能借时',t=>{
  t.mock.timers.enable({apis:['Date'],now:Date.now()});
  const {broker,store,c,x}=fixture(t);
  broker.enableRooms();
  const rooms=store.rooms,room=rooms.create([c.id,x.id]);
  daemon(store,x.id);
  const send=(callId:string)=>rooms.accept({roomId:room.id,senderId:c.id,callId,body:'原任务',
    expectedRevision:rooms.room(room.id)!.revision,addressees:[{peerId:x.id,replyRequired:true}]}).deliveries[0]!;
  const actor={host:c.host,sessionId:c.sessionId!,memberId:c.id,callId:'status',binding:store.bindings.current(c.id)};
  const problem=()=>{
    const wait=current().delivery_wait!;
    const code=wait.reason==='native_context_changed'?wait.reason:wait.state;
    const {problems}=broker.status(actor) as {problems:{member_id:string;code:string;quiet?:boolean;since?:number;zh:string}[]};
    const row=problems.find(row=>row.member_id===x.id&&row.code===code);
    assert.ok(row,code);
    return row;
  };
  const current=()=>view(broker,store,x.id);
  const first=send('first');
  t.mock.timers.tick(420000000);
  store.updatePeer(x.id,{state:'busy'});
  const start=Date.now();
  assert.equal(current().delivery_wait?.since,start);
  assert.equal(current().hosting?.delivery_hold?.since,start);
  assert.equal(problem().quiet,true);
  const before=changes(store);
  internals(broker).deliveryOnsets.patrol();problem();current();
  assert.equal(changes(store),before,'重复巡检和状态读取均不续写起点');
  t.mock.timers.tick(QUIET_MS-1);
  const second=send('second');
  assert.equal(current().delivery_wait?.pending,2);
  rooms.transition(first,'contextObserved');
  assert.equal(problem().since,start);assert.equal(problem().quiet,true);
  t.mock.timers.tick(1);
  assert.match(problem().zh,/已持续 5 分钟/);
  const changed=t.mock.method(internals(broker).deliveryOnsets,'changed');
  assert.throws(()=>store.transaction(()=>{assert.ok(rooms.claim(second,'x'));throw Error('回滚');}),/回滚/);
  assert.equal(changed.mock.callCount(),0);
  assert.equal(current().delivery_wait?.since,start);
  store.transaction(()=>{
    assert.ok(rooms.claim(second,'x'));
    assert.ok(rooms.cancelClaim(second,{attempts:1,epoch:'x'},second));
  });
  assert.equal(current().delivery_wait?.since,start,'同一事务认领后撤回不结束队列');
  const another=send('another');
  changed.mock.resetCalls();
  store.transaction(()=>{
    assert.ok(rooms.claim(second,'x'));
    assert.ok(rooms.claim(another,'x'));
  });
  assert.equal(changed.mock.callCount(),1,'同批领取只观察一次提交后的状态');
  changed.mock.restore();
  assert.equal(current().delivery_wait,undefined);
  send('third');
  assert.equal(current().delivery_wait?.since,Date.now());
  assert.equal(problem().quiet,true);
  t.mock.timers.tick(QUIET_MS);
  const endpoint={...store.endpoint(x.id)!,configHome:broker.home};
  store.saveEndpoint({...endpoint,pendingContext:true});
  assert.equal(current().delivery_wait?.state,'context_changing');
  assert.equal(problem().quiet,true);
  store.saveEndpoint(endpoint);
  assert.equal(current().delivery_wait?.since,Date.now());
  assert.equal(current().hosting?.delivery_hold?.since,Date.now());
  t.mock.timers.tick(QUIET_MS);
  observeDaemonContext(store,{sessionId:'other',cwd:x.cwd},endpoint);
  assert.equal(current().delivery_wait?.reason,'native_context_changed');
  assert.notEqual(problem().quiet,true);
  observeDaemonContext(store,x,endpoint);
  assert.equal(current().delivery_wait?.since,Date.now());
  assert.equal(problem().quiet,true);
  store.updatePeer(x.id,{enabled:false});
  assert.equal(store.setting('deliveryOnset:'+x.id),undefined);
  store.updatePeer(x.id,{enabled:true});
  assert.equal(problem().quiet,true);
  const old=rooms.leave(room.id,x.id)!;
  assert.equal(store.settingKeys('deliveryOnset').length,0);
  rooms.join(room.id,x.id);
  assert.notEqual(rooms.membership(room.id,x.id)?.id,old.id);
  assert.equal(current().delivery_wait,undefined);
});

test('话题延迟副本在释放后才进入暂缓，未读旧信与其他成员互不借时',t=>{
  t.mock.timers.enable({apis:['Date'],now:Date.now()});
  const {broker,store,c,x}=fixture(t),y=store.register(registration('codex','y'));
  const ledger=store.rooms,room=ledger.create([c.id,x.id,y.id]);
  for(const id of [x.id,y.id])store.updatePeer(id,{state:'busy'});
  const member=ledger.membership(room.id,y.id)!,first=Date.now();
  const accepted=ledger.accept({roomId:room.id,senderId:c.id,expectedRevision:room.revision,callId:'one',body:'第一条',
    topic:{id:'topic'},deferredMembershipIds:[member.id],addressees:[{peerId:x.id,replyRequired:false}]});
  const current=()=>view(broker,store,y.id);
  t.mock.timers.tick(QUIET_MS);
  internals(broker).deliveryOnsets.patrol();
  assert.equal(current().hosting?.held_unsent,0);assert.equal(current().hosting?.delivery_hold?.since,undefined);
  assert.deepEqual(store.readyCodexRecipients(),[x.id]);
  const next=Date.now();
  ledger.releaseTopic({topicId:'topic',revision:ledger.topic('topic')!.revision,throughOrder:accepted.message.order});
  assert.equal(current().hosting?.held_unsent,1);
  assert.equal(current().hosting?.delivery_hold?.since,next);
  assert.equal(view(broker,store,x.id).hosting?.delivery_hold?.since,first);
  t.mock.timers.tick(20000);
  ledger.setPaused(room.id,true);
  assert.equal(current().hosting?.delivery_hold?.since,Date.now());
  ledger.setPaused(room.id,false);
  assert.equal(current().hosting?.delivery_hold?.since,Date.now());
  t.mock.timers.tick(QUIET_MS);
  store.setSetting('managedSessionConflict:'+y.id,{sessionId:y.sessionId});
  assert.equal(current().hosting?.delivery_hold?.code,'session_conflict');
  store.deleteSetting('managedSessionConflict:'+y.id);
  assert.equal(current().hosting?.delivery_hold?.since,Date.now(),'两次巡检之间原因往返仍重新计时');
  ledger.archive(room.id);
  assert.deepEqual(store.settingKeys('deliveryOnset'),[]);
});

for(const legacy of [false,true])test('配对恢复同一编号不复用旧时钟，缺失起点由巡检补记，旧版账本 '+legacy,t=>{
  t.mock.timers.enable({apis:['Date'],now:Date.now()});
  const {broker,store,c,x}=fixture(t,{},undefined,legacy);
  daemon(store,x.id);
  const pair=store.pair(c.id,x.id);
  store.updatePeer(x.id,{state:'busy'});
  const message=store.accept(pair,c,'早期任务','first');
  const current=()=>view(broker,store,x.id);
  t.mock.timers.tick(QUIET_MS);
  store.unpair(pair.id);
  assert.deepEqual(store.settingKeys('deliveryOnset'),[]);
  store.restorePair(pair.id);
  assert.equal(current().delivery_wait?.since,Date.now());
  store.deleteSetting('deliveryOnset:'+x.id);
  t.mock.timers.tick(QUIET_MS);
  const before=changes(store);
  assert.equal(current().delivery_wait?.since,undefined);
  assert.equal(current().hosting?.delivery_hold?.since,undefined);
  assert.equal(changes(store),before);
  internals(broker).deliveryOnsets.patrol();
  assert.equal(current().delivery_wait?.since,Date.now());
  assert.equal(current().hosting?.delivery_hold?.since,Date.now());
  assert.ok(store.claim(message.id));
  assert.equal(current().delivery_wait,undefined);
  assert.deepEqual(store.settingKeys('deliveryOnset'),[]);
});

test('房间直投使用当前资格和原生路由，补齐轮次保留等待，换轮重计，原生审批立即提示',async t=>{
  t.mock.timers.enable({apis:['Date'],now:Date.now()});
  const {broker,store,c,x,codex}=fixture(t);
  const rooms=store.rooms,room=rooms.create([c.id,x.id]),member=rooms.membership(room.id,x.id)!;
  const copy=rooms.accept({roomId:room.id,senderId:c.id,expectedRevision:room.revision,callId:'first',body:'任务',
    addressees:[{peerId:x.id,replyRequired:false}]}).deliveries[0]!;
  const read=codex.injectionState.bind(codex),endpoint=store.endpoint(x.id)!;
  let turn='',flags=['busy','active'];
  codex.injectionState=async(...args)=>({...await read(...args),thread:{id:x.sessionId!,cwd:x.cwd,
    status:{type:'active',activeFlags:flags},turns:turn?[{id:turn,status:'inProgress'}]:[]}});
  const delivery=new CodexDirectDelivery(store,codex,{scope:()=>directScope(room.id,member.id),
    message:()=>assert.fail(),claim:()=>assert.fail(),transition:()=>assert.fail()},true);
  const message={id:copy.messageId,pairId:room.id,from:c.id,to:x.id,body:'任务',via:null,callId:'first',inReplyTo:null,
    replyExpected:false,state:copy.state,attempts:0,createdAt:copy.updatedAt,updatedAt:copy.updatedAt,evidence:null,error:null};
  const run=()=>delivery.deliver(x,endpoint,[message],
    async()=>assert.fail(),()=>true,()=>assert.fail());
  const current=()=>view(broker,store,x.id).delivery_wait;
  t.mock.timers.tick(QUIET_MS);
  const start=Date.now();
  await run();
  assert.equal(current()?.reason,'native_thread_state');
  assert.equal(current()?.since,start);
  t.mock.timers.tick(10000);turn='new';flags.reverse();await run();
  assert.equal(current()?.since,start);
  t.mock.timers.tick(10000);turn='';await run();
  assert.equal(current()?.since,undefined,'先有轮次再缺证时只保留，不能按未知轮次显示');
  t.mock.timers.tick(10000);turn='new';await run();assert.equal(current()?.since,start);
  broker.health.observe(endpoint.address,{method:'item/agentMessage/delta',params:{threadId:x.sessionId,turnId:turn,delta:'新进展'}});
  assert.equal(current()?.since,undefined,'原生进展立即撤销旧起点');
  internals(broker).deliveryOnsets.patrol();assert.equal(current()?.since,Date.now());
  t.mock.timers.tick(QUIET_MS);turn='next';await run();
  assert.equal(current()?.since,Date.now());
  t.mock.timers.tick(10000);flags=['waitingOnApproval'];await run();
  assert.equal(current()?.state,'needs_human');
  assert.equal(current()?.since,undefined);
  store.saveEndpoint({...endpoint,procStart:'replacement'});
  assert.equal(current(),undefined);
});

test('重新打开账本和接班临时门禁不覆盖持续等待，接班期间读空仍能结算',async t=>{
  t.mock.timers.enable({apis:['Date'],now:Date.now()});
  const tmp=temporaryDirectory(),home=tmp.directory,file=path.join(home,'isolated.db');
  const open=()=>{
    const store=Store.openBroker(file);
    const broker=new Broker(store,{...DEFAULT_CONFIG,codexHome:home,claudeHome:home},
      {codex:new FakeAdapter(),claude:new FakeAdapter()} as unknown as Adapters,home);
    return{store,broker,close:async()=>{await broker.stop();store.close();}};
  };
  let f=open();
  t.after(async()=>{await f.close();await tmp.cleanup();});
  const c=f.store.register(registration('claude','c')),x=f.store.register(registration('codex','x'));
  const pair=f.store.pair(c.id,x.id),start=Date.now();
  f.store.updatePeer(x.id,{state:'busy'});
  const first=f.store.accept(pair,c,'第一条','first');
  const current=()=>view(f.broker,f.store,x.id).hosting?.delivery_hold;
  assert.equal(current()?.since,start);
  await f.close();t.mock.timers.tick(QUIET_MS);f=open();
  const {startupRoutes,deliveryOnsets}=internals(f.broker);
  startupRoutes.begin([x.id]);
  assert.equal(current()?.code,'startup_route_pending');
  deliveryOnsets.patrol();
  startupRoutes.finish(x.id);deliveryOnsets.patrol();
  assert.equal(current()?.since,start);
  startupRoutes.begin([x.id]);
  f.store.transition(first.id,'contextObserved');
  f.store.accept(pair,c,'后续任务','next');
  startupRoutes.finish(x.id);deliveryOnsets.patrol();
  assert.equal(current()?.since,Date.now());
});
