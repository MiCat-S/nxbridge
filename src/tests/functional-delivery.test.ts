import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import test from 'node:test';
import {RuntimeIncidents} from '../broker/health/runtime-incidents.js';
import {claimRoomBatch,observeRoomBatch} from '../broker/rooms/batch-receipt.js';
import {DeliveryError} from '../shared/errors.js';
import {functionalDeliveryAt} from '../storage/effect-scope.js';
import {fixture} from './support/broker-fixture.js';
import {registration} from './support/registration.js';

test('功能恢复从首次成功开始，稳定三十秒后即使未查状态也开启新事件',t=>{
  let now=0;
  const {store,c,x}=fixture(t),ledger=new RuntimeIncidents(store,()=>now),endpoint=store.endpoint(c.id)!;
  store.pair(c.id,x.id);
  const fail=()=>ledger.failed(c,endpoint,new DeliveryError('timeout','投递超时'));
  const first=fail();
  ledger.succeeded(c,endpoint);
  now=29999;
  assert.equal(ledger.current(c,endpoint)?.state,'recovering');
  const repeated=fail();
  assert.equal(repeated.id,first.id);
  assert.equal(repeated.attempts,2);
  now=30000;
  assert.equal(ledger.current(c,endpoint)?.state,'observing');
  ledger.succeeded(c,endpoint);
  now=59999;ledger.succeeded(c,endpoint);
  assert.equal(ledger.current(c,endpoint)?.since,30000,'恢复提示从第一次成功计时');
  now=60000;
  const next=fail();
  assert.notEqual(next.id,first.id);
  assert.equal(next.attempts,1);
  assert.equal(next.since,now);
});

for(const state of ['unknown','held','refused','runtimeQueued'] as const)test('只有原生正向回执开启稳定期 '+state,async t=>{
  t.mock.timers.enable({apis:['Date'],now:1000000});
  const {store,broker,c,x,claude}=fixture(t),pair=store.pair(c.id,x.id),endpoint=store.endpoint(c.id)!;
  const message=store.accept(pair,x,'原文','提交');
  broker.incidents.failed(c,endpoint,new DeliveryError('timeout','传输中断'));
  t.mock.timers.tick(10001);
  t.mock.method(claude,'deliver',async()=>({state,evidence:'模拟原生结果'}));
  await broker.pump();
  assert.equal(store.message(message.id).state,state);
  const success=state==='runtimeQueued';
  assert.equal(broker.incidents.current(c,endpoint)?.state,success?'recovering':'observing');
  assert.equal(functionalDeliveryAt(store,c.id,x.id),success?Date.now():undefined);
  t.mock.timers.tick(30000);
  assert.equal(broker.incidents.current(c,endpoint)?.state,success?undefined:'observing');
});

test('同一绑定换端点后，旧尝试只能结清原文，不能为新端点解除退避',t=>{
  const {store,broker,c,x}=fixture(t),pair=store.pair(c.id,x.id),endpoint=store.endpoint(c.id)!;
  const message=store.accept(pair,x,'正文','旧端点'),claim=store.claimPair(message.id,0,endpoint);
  assert.ok(claim);
  const first=broker.incidents.failed(c,endpoint,new DeliveryError('timeout','旧端点'));
  store.deactivate(c.id);store.saveEndpoint({...endpoint,epoch:'新端点'});
  const active=store.endpoint(c.id)!;
  assert.equal(active.bindingEpoch,endpoint.bindingEpoch);
  assert.equal(broker.incidents.current(c,active),undefined);
  const next=broker.incidents.failed(c,active,new DeliveryError('timeout','新端点'));
  assert.notEqual(first.id,next.id);
  assert.ok(store.settlePairAttempt(message.id,claim,'runtimeQueued','原端点的受理回执'));
  assert.equal(store.setting('functionalDelivery:'+c.id),undefined);
  assert.equal(broker.incidents.current(c,active)?.state,'observing');
});

test('房间回执只证明原两端，第三人重入不影响成功，发送人重入不能借用旧证据',t=>{
  t.mock.timers.enable({apis:['Date'],now:1000000});
  const {store,broker,c,x}=fixture(t),other=store.register(registration('codex','other'));
  const room=store.rooms.create([c.id,x.id,other.id]),endpoint=store.endpoint(x.id)!;
  const target={membershipId:store.rooms.membership(room.id,x.id)!.id,transport:'codex' as const,
    epoch:endpoint.epoch,bindingEpoch:endpoint.bindingEpoch,sessionId:x.sessionId!};
  const submit=()=>{
    const saved=store.rooms.accept({roomId:room.id,expectedRevision:store.rooms.room(room.id)!.revision,
      senderId:c.id,body:'正文',callId:randomUUID(),addressees:[{peerId:x.id,replyRequired:false}]});
    const token={id:randomUUID(),anchor:saved.message.id};
    claimRoomBatch(store,target,[store.rooms.deliveryFor(saved.message.id,x.id)!],token);
    return()=>observeRoomBatch(store,target,token,[token.anchor],'原生正文回执');
  };
  const live=submit();
  broker.incidents.failed(x,endpoint,new DeliveryError('timeout','暂时断连'));
  store.rooms.leave(room.id,other.id);store.rooms.join(room.id,other.id);
  assert.throws(()=>store.transaction(()=>{assert.ok(live());throw Error('回滚');}),/回滚/);
  assert.equal(functionalDeliveryAt(store,x.id),undefined);
  assert.ok(live());
  const successAt=Date.now();
  assert.equal(functionalDeliveryAt(store,x.id,c.id),successAt);
  assert.equal(broker.incidents.current(x,endpoint)?.state,'recovering');
  t.mock.timers.tick(1);assert.ok(live());
  assert.equal(functionalDeliveryAt(store,x.id),successAt,'重复回执不延长稳定期');
  const stale=submit();
  store.rooms.leave(room.id,c.id);store.rooms.join(room.id,c.id);
  assert.equal(functionalDeliveryAt(store,x.id),undefined);
  broker.incidents.failed(x,endpoint,new DeliveryError('timeout','再次断连'));
  assert.ok(stale());
  assert.equal(functionalDeliveryAt(store,x.id),undefined);
  assert.equal(broker.incidents.current(x,endpoint)?.state,'observing');
});
