import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {once} from 'node:events';
import {writeFileSync} from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import test from 'node:test';
import {RuntimeIncidents} from '../broker/health/runtime-incidents.js';
import {probePeerRuntime,verifiedRuntimeTransport} from '../broker/health/probe.js';
import type {BrokerHealthCoordinator} from '../broker/health/coordinator.js';
import {processIdentity} from '../process/process.js';
import type {HostRuntimeProbe} from '../hosts/host-contract.js';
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

test('房间回执可以单独恢复原收件线路，发送人重入不能借用旧的双方通信证据',t=>{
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
  assert.equal(broker.incidents.current(x,endpoint)?.state,'recovering');
});

for(const next of ['held','retired','contextObserved','reply'] as const)test('同一排队证明后续补证和答复不重复授信 '+next,t=>{
  t.mock.timers.enable({apis:['Date'],now:1000000});
  const {store,broker,x,c}=fixture(t),pair=store.pair(c.id,x.id),ep=store.endpoint(c.id)!;
  const message=store.accept(pair,x,'原文','原文'),claim=store.claimPair(message.id,0,ep);
  assert.ok(claim);assert.ok(store.settlePairAttempt(message.id,claim,'runtimeQueued'));
  const contact=functionalDeliveryAt(store,c.id);
  t.mock.timers.tick(1);
  broker.incidents.failed(c,ep,new DeliveryError('timeout','新尝试超时'));
  if(next==='retired')store.retireQueuedDelivery(store.pairAttempt(message.id)!,'旧队列为空');
  if(next==='held')store.transition(message.id,'held');
  if(next!=='reply')assert.ok(store.settlePairAttempt(message.id,claim,'contextObserved'));
  store.accept(pair,c,'确认','答复',message.id);
  assert.equal(store.message(message.id).state,'responded');
  assert.equal(broker.incidents.current(c,ep)?.state,'observing');
  assert.equal(functionalDeliveryAt(store,c.id),contact);
});

test('房间原文领取前发件人已离开再加入，回执仍可恢复收件人且不更新新成员的通信时间',t=>{
  const {store,broker,c,x}=fixture(t),other=store.register(registration('codex','其他成员'));
  const room=store.rooms.create([c.id,x.id,other.id]),ep=store.endpoint(c.id)!;
  const {message}=store.rooms.accept({roomId:room.id,expectedRevision:room.revision,senderId:x.id,
    body:'离场前的原文',callId:'离场',addressees:[{peerId:c.id,replyRequired:false}]});
  store.rooms.leave(room.id,x.id);store.rooms.join(room.id,x.id);
  const copy=store.rooms.deliveryFor(message.id,c.id)!,token={id:randomUUID(),anchor:message.id};
  const target={membershipId:copy.membershipId,transport:'claude' as const,epoch:ep.epoch,bindingEpoch:ep.bindingEpoch,sessionId:c.sessionId!};
  claimRoomBatch(store,target,[copy],token);
  broker.incidents.failed(c,ep,new DeliveryError('timeout','临时中断'));
  assert.ok(observeRoomBatch(store,target,token,[message.id],'原生回执'));
  assert.equal(broker.incidents.current(c,ep)?.state,'recovering');
  assert.equal(store.setting('functionalDelivery:'+c.id),undefined);
  store.rooms.leave(room.id,c.id);store.rooms.join(room.id,c.id);
  assert.equal(store.rooms.claimParticipants(message.id,copy.membershipId),undefined);
});

test('发件地址在同一端点代次内换出再换回，仅收件线路可使用原回执',t=>{
  const {store,broker,c,x}=fixture(t),pair=store.pair(c.id,x.id),ep=store.endpoint(c.id)!,sender=store.endpoint(x.id)!;
  const message=store.accept(pair,x,'原文','原始线路'),claim=store.claimPair(message.id,0,ep);
  assert.ok(claim);
  store.saveEndpoint({...sender,address:'新地址'});store.saveEndpoint(sender);
  broker.incidents.failed(c,ep,new DeliveryError('timeout','临时中断'));
  assert.ok(store.settlePairAttempt(message.id,claim,'contextObserved'));
  assert.equal(broker.incidents.current(c,ep)?.state,'recovering');
  assert.equal(store.setting('functionalDelivery:'+c.id),undefined);
});

test('房间无待发原文时主动核验真实 Claude 收件入口，恢复不制造双方联系',async t=>{
  const f=fixture(t),{store,broker,c,x}=f,health=broker['runtimeHealth'];
  store.rooms.create([c.id,x.id]);
  const address=process.platform==='win32'?'\\\\.\\pipe\\nxbridge-idle-'+randomUUID():path.join(broker.home,'idle.sock');
  const proc=await processIdentity(process.pid);
  const server=net.createServer(socket=>socket.destroy());
  server.listen(address);await once(server,'listening');t.after(()=>new Promise<void>(resolve=>server.close(()=>resolve())));
  store.saveEndpoint({...store.endpoint(c.id)!,address,native:{pid:proc.pid,procStart:proc.startedAt}});
  const ep=store.endpoint(c.id)!;
  f.claude.probe=peer=>probePeerRuntime(peer,ep);
  broker.incidents.failed(c,ep,new DeliveryError('claude_inbox_missing','原入口缺失'));
  await health.checkDeliveryHealth();
  assert.equal(broker.incidents.current(c,ep)?.state,'recovering');
  assert.equal(functionalDeliveryAt(store,c.id),undefined);
  assert.equal(f.claude.delivered.length,0);
});

test('Codex 的路径必须由原进程监听，已有连接和普通文件都不能代替新入口',{skip:process.platform==='win32'},async t=>{
  const {store,broker,x}=fixture(t),file=path.join(broker.home,'codex.sock'),proc=await processIdentity(process.pid);
  const ep={...store.endpoint(x.id)!,address:'unix://'+file,pid:proc.pid,procStart:proc.startedAt};
  const check=async()=>verifiedRuntimeTransport(x,ep,await probePeerRuntime(x,ep,undefined,async()=>true));
  const server=net.createServer(socket=>socket.destroy());
  server.listen(file);await once(server,'listening');
  try{assert.ok(await check());}finally{await new Promise<void>(resolve=>server.close(()=>resolve()));}
  assert.equal(await check(),false);
  writeFileSync(file,'非监听文件','utf8');
  assert.equal(await check(),false);
});

test('重叠探测、安全回执和换线路都使先出发的探测失效',async t=>{
  const {store,broker,c,x,claude}=fixture(t),pair=store.pair(c.id,x.id);
  const health:BrokerHealthCoordinator=broker['runtimeHealth'],ep=store.endpoint(c.id)!;
  const blocked:HostRuntimeProbe={state:'blocked',nativeState:'alive',deliveryIssue:'claude_inbox_missing',checked_at:Date.now(),reasons:[]};
  const healthy:HostRuntimeProbe={state:'reachable',nativeState:'alive',checked_at:Date.now(),reasons:[]};
  let release!:(value:HostRuntimeProbe)=>void;
  claude.probe=()=>new Promise(done=>{release=done;});
  const older=health.probeRuntime(c,true),first=release;
  const newer=health.probeRuntime(c,true);release(blocked);await newer;first(healthy);await older;
  assert.equal(broker.incidents.current(c,ep)?.state,'blocked');
  const delayed=health.probeRuntime(c,true);
  const message=store.accept(pair,x,'原文','成功'),claim=store.claimPair(message.id,0,ep);
  assert.ok(claim);assert.ok(store.settlePairAttempt(message.id,claim,'contextObserved'));
  release(blocked);await delayed;
  assert.equal(broker.incidents.current(c,ep)?.state,'recovering');
  const stale=health.probeRuntime(c,true);
  store.deactivate(c.id);store.saveEndpoint(ep);
  release(blocked);await stale;
  assert.equal(broker.incidents.current(c,store.endpoint(c.id)),undefined);
  assert.equal(functionalDeliveryAt(store,c.id),undefined);
});
