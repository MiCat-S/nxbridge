import assert from 'node:assert/strict';
import {writeFileSync} from 'node:fs';
import path from 'node:path';
import test,{type TestContext} from 'node:test';
import {Broker,type Adapters} from '../broker/coordinator.js';
import {restoreState} from '../broker/pairing/pair-restore.js';
import type {StartupRoutes} from '../broker/startup-routes.js';
import {deliveryHealthKey,type RuntimeNotice} from '../broker/health/contracts.js';
import {managedRecoveryKey,type ManagedIncident} from '../broker/recovery/managed-recovery.js';
import {writeHosting} from '../broker/recovery/session-hosting.js';
import type {Takeover} from '../broker/recovery/takeover.js';
import {formationActivation,type FormationActivation} from '../broker/rooms/formation-activation.js';
import {formationActivationKey} from '../storage/settings.js';
import {AgyAdapter} from '../hosts/agy/adapter.js';
import {exitedOwnedCodexRoute} from '../hosts/codex/codex-owned-routes.js';
import {managedMarker} from '../install/installation.js';
import {managedCodexRegistration} from '../hosts/managed-registration.js';
import {runtimeFor,saveManagedRuntime,reconcileManagedRuntimeConflicts,managedRuntimeNativeState,type ManagedRuntime} from '../hosts/managed-runtimes.js';
import {generationFormat,processIdentity} from '../process/process.js';
import {BridgeError,RuntimeRecoveryHold} from '../shared/errors.js';
import type {Actor} from '../types.js';
import {fixture,lifecycle} from './support/broker-fixture.js';
import {FakeAdapter} from './support/fake-adapter.js';
import {recordFixtureLaunch} from './support/native-launch.js';
import {registration} from './support/registration.js';

function previousGeneration(native:{pid:number;startedAt:string}){
  return {pid:native.pid,generationFormat,procStart:process.platform==='darwin'?'Mon Jan  1 00:00:00 2001':String(BigInt(native.startedAt)+1n)};
}
function setup(t:TestContext,kind:'room'|'pair'='room'){
  const f=fixture(t),home=f.broker.home;
  if(kind==='pair')f.store.pair(f.c.id,f.x.id);
  else f.store.rooms.create([f.c.id,f.x.id]);
  const original={...f.store.endpoint(f.x.id)!,configHome:home};
  f.store.saveEndpoint(original);
  f.store.updatePeer(f.x.id,{owner:'nxbridge',state:'offline'});
  f.store.updatePeer(f.c.id,{state:'ready'});
  f.store.deactivate(f.x.id);
  recordFixtureLaunch(f.store,home,f.store.peer(f.x.id));

  t.mock.method(f.codex,'routeExited',async(...[_peer,endpoint]:Parameters<FakeAdapter['routeExited']>)=>endpoint.address===original.address);
  const membership=f.store.cooperationFor(f.x.id)!;
  const actor:Actor={host:f.c.host,memberId:f.c.id,sessionId:f.c.sessionId!,callId:'恢复原会话'};
  return{...f,home,original,membership,actor};
}
type RecoveryFixture=ReturnType<typeof setup>;
type RecoveryResult={member_id:string;incident?:Pick<ManagedIncident,'id'|'state'|'sessionId'|'attempts'>|null};

async function patrol(f:Pick<RecoveryFixture,'broker'|'x'>){
  const pumping=f.broker.pump(),recovering=lifecycle(f.broker).recoveryWork(f.x.id);
  await Promise.all([pumping,recovering]);
}
function openIncident(f:RecoveryFixture){
  return f.broker.managedRecovery.observe(f.store.peer(f.x.id),f.membership,f.original,{configHome:f.home});
}
function receiverActor(f:RecoveryFixture,callId:string):Actor{
  const peer=f.store.peer(f.c.id),binding=f.store.bindings.current(peer.id);
  return{host:peer.host,sessionId:peer.sessionId!,memberId:peer.id,callId,
    ...(binding?{binding:{key:binding.key,epoch:binding.epoch}}:{})};
}
function uncertainCopy(f:RecoveryFixture){
  const room=f.store.rooms.room(f.membership.id)!;
  const {message}=f.store.rooms.accept({roomId:room.id,expectedRevision:room.revision,senderId:f.c.id,
    callId:'原生接收结果未知',body:'已经提交的任务不能重发',addressees:[{peerId:f.x.id,replyRequired:false}]});
  const copy=f.store.rooms.deliveryFor(message.id,f.x.id)!;
  assert.ok(f.store.rooms.claim(copy,f.original.epoch,copy.attempts));
  assert.ok(f.store.rooms.transition(copy,'unknown',{evidence:'旧原生代次未返回接收回执'}));
  return f.store.rooms.deliveryFor(message.id,f.x.id)!;
}
function noTaskReplay(f:Pick<RecoveryFixture,'codex'|'x'>){
  assert.deepEqual(f.codex.created,[]);
  assert.deepEqual(f.codex.injected,[]);
  assert.deepEqual(f.codex.continuations,[]);
  assert.deepEqual(f.codex.woken,[]);
  assert.ok(f.codex.attached.every(({peer})=>peer.id===f.x.id&&peer.sessionId===f.x.sessionId));
}

test('断线先停用原端点，接回时只按已核验的原生退出结算旧尝试',async t=>{
  const f=setup(t),{store,x,c,broker}=f,copy=uncertainCopy(f);
  const visible=()=>store.oldestOutgoing(c.id,Date.now())?.id;
  assert.equal(store.endpoint(x.id),undefined);
  assert.equal(visible(),copy.messageId);
  await lifecycle(broker).prepareRoomMember(store.peer(x.id));
  assert.equal(visible(),undefined);
  assert.deepEqual(store.rooms.deliveryFor(copy.messageId,x.id),copy);
  assert.equal(store.restartUnsettled(x.id)?.id,copy.messageId);
  noTaskReplay(f);
});

test('核验期间复用原地址和端点编号的新进程不继承退出证明',async t=>{
  const f=setup(t),{store,x,c,broker}=f,copy=uncertainCopy(f),replacement={...f.original,procStart:'新进程',active:true};
  const inactive=store.endpoints(x.id).find(ep=>ep.epoch===replacement.epoch)!;
  t.mock.method(f.codex,'routeExited',async()=>{
    store.saveEndpoint(replacement);
    return true;
  });
  await assert.rejects(lifecycle(broker).prepareRoomMember(store.peer(x.id)),RuntimeRecoveryHold);
  const {deliveryRevision,...saved}=store.endpoint(x.id)!;
  assert.ok(deliveryRevision);
  assert.notEqual(deliveryRevision,inactive.deliveryRevision,'同一端点编号重新激活时分配新线路代次');
  assert.deepEqual(saved,replacement);
  assert.equal(store.oldestOutgoing(c.id,Date.now())?.id,copy.messageId);
  assert.equal(f.codex.ensured,0);
});

test('批量退出结算失败时回滚端点，重试仍可保留原尝试',async t=>{
  const f=setup(t),{store,x,c,broker}=f,life=lifecycle(broker),copy=uncertainCopy(f);
  const native=await processIdentity(process.pid),source={...f.original,active:true,native:previousGeneration(native)};
  store.saveEndpoint(source);store.updatePeer(x.id,{state:'ready'});
  const fail=t.mock.method(store.rooms,'recordClosedGeneration',()=>{
    assert.equal(store.endpoint(x.id),undefined);
    throw Error('模拟关闭记录提交失败');
  });
  await life.observeManagedExits();
  assert.equal(fail.mock.callCount(),1);
  assert.equal(store.endpoint(x.id)?.epoch,source.epoch);
  assert.equal(store.oldestOutgoing(c.id,Date.now())?.id,copy.messageId);
  fail.mock.restore();
  await life.observeManagedExits();
  assert.equal(store.endpoint(x.id),undefined);
  assert.equal(store.oldestOutgoing(c.id,Date.now()),undefined);
  assert.deepEqual(store.rooms.deliveryFor(copy.messageId,x.id),copy);
  noTaskReplay(f);
});

test('房间有来信和普通巡检共用托管历史的复核期限，文件找回后接回同一会话',async t=>{
  t.mock.timers.enable({apis:['Date'],now:Date.now()});
  const f=setup(t),life=lifecycle(f.broker),room=f.store.rooms.room(f.membership.id)!,peer=()=>f.store.peer(f.x.id);
  const {message}=f.store.rooms.accept({roomId:room.id,expectedRevision:room.revision,senderId:f.c.id,callId:'历史暂不可用',body:'等待原会话',addressees:[{peerId:f.x.id,replyRequired:false}]});
  const pending=f.store.rooms.deliveryFor(message.id,f.x.id),ensure=f.codex.ensureEndpoint.bind(f.codex);
  let found=false;
  const lookup=t.mock.method(f.codex,'ensureEndpoint',async(...args:Parameters<typeof ensure>)=>{
    if(!found)throw new BridgeError('session_not_found','原会话文件暂不可用');
    return ensure(...args);
  });
  await assert.rejects(life.prepareRoomMember(peer()),{code:'session_not_found'});
  const incident=f.broker.managedRecovery.get(f.x.id)!;assert.equal(incident.nextAt,Date.now()+30000);
  t.mock.timers.tick(10000);await assert.rejects(life.prepareRoomMember(peer()),RuntimeRecoveryHold);
  assert.equal(lookup.mock.callCount(),1);
  t.mock.timers.tick(20000);assert.equal(await life.recover(peer()),false);
  const deadline=Date.now()+600000;assert.equal(f.broker.managedRecovery.get(f.x.id)?.nextAt,deadline);
  t.mock.timers.tick(599999);assert.equal(await life.recover(peer()),false);
  await assert.rejects(life.prepareRoomMember(peer()),RuntimeRecoveryHold);
  assert.equal(lookup.mock.callCount(),2);
  const timings=f.store.events().filter(event=>event.type==='codex.restart.timing');
  assert.equal(timings.length,2);
  for(const event of timings)assert.partialDeepStrictEqual(event.data,{kind:'managed_restore',outcome:'failed',code:'session_not_found'});
  assert.equal(f.broker.managedRecovery.get(f.x.id)?.attempts.length,0);
  found=true;t.mock.timers.tick(1);await life.prepareRoomMember(peer());
  const restored=f.broker.managedRecovery.get(f.x.id)!;
  assert.equal(restored.id,incident.id);assert.equal(restored.state,'ready');assert.equal(restored.attempts.length,1);
  assert.equal(f.codex.ensured,1);assert.equal(peer().sessionId,f.x.sessionId);
  assert.deepEqual(f.store.rooms.deliveryFor(message.id,f.x.id),pending);noTaskReplay(f);
});

test('房间旧 Codex 仅恢复磁盘历史后巡检接回原成员，未送达原文可取一次，未知投递不重放',async t=>{
  t.mock.timers.enable({apis:['Date'],now:Date.now()});
  const f=setup(t),{broker,store,x,c,home,codex}=f,life=lifecycle(broker),unknown=uncertainCopy(f);
  const room=store.rooms.room(f.membership.id)!,peer=()=>store.peer(x.id);
  const {message}=store.rooms.accept({roomId:room.id,expectedRevision:room.revision,senderId:c.id,callId:'等待找回',body:'继续原任务',
    addressees:[{peerId:x.id,replyRequired:true}]});
  const pending=store.rooms.deliveryFor(message.id,x.id),ensure=codex.ensureEndpoint.bind(codex);
  t.mock.method(life,'nativeSessionState',async()=>'dead' as const);
  t.mock.method(codex,'ensureEndpoint',async(...args:Parameters<typeof ensure>)=>{
    if(await restoreState(peer(),home)!=='resumable')throw new BridgeError('session_not_found','原配置目录找不到会话');
    return ensure(...args);
  });
  await assert.rejects(life.prepareRoomMember(peer()),{code:'session_not_found'});
  const incident=broker.managedRecovery.get(x.id)!;
  await broker.deletedSessions.sweep(true);assert.equal(life.roomLaunchHeld(peer()),true);
  assert.equal(broker.deletedSessions.availability.view(peer())?.state,'missing');
  const original=store.setting<{runtimeId:string}>('managedLaunchProof:'+x.id)!;
  store.setSetting('managedLaunchProof:'+x.id,{...original,runtimeId:'another-generation'});
  assert.equal(broker.deletedSessions.availability.view(peer()),undefined);
  store.setSetting('managedLaunchProof:'+x.id,original);
  writeFileSync(path.join(home,'sessions',x.sessionId+'.jsonl'),JSON.stringify({type:'session_meta',payload:{id:x.sessionId}})+'\n','utf8');
  t.mock.timers.tick(30_000);await broker.deletedSessions.sweep(true);
  assert.equal(life.roomLaunchHeld(peer()),false);
  await patrol(f);
  const resumed=broker.managedRecovery.get(x.id)!;
  assert.equal(resumed.id,incident.id);assert.equal(resumed.state,'ready');assert.equal(resumed.attempts.length,1);
  assert.equal(codex.ensured,1);assert.equal(peer().sessionId,x.sessionId);
  assert.deepEqual(store.rooms.deliveryFor(message.id,x.id),pending);
  noTaskReplay(f);
  Object.assign(broker.adapters,{agy:new AgyAdapter(home,{},async()=>{throw new Error('恢复测试不启动原生模型。');})});
  broker.installRoomSupport();
  const pickup=async(callId:string)=>(await broker.dispatch('receive',{host:x.host,memberId:x.id,sessionId:x.sessionId,callId}) as
    {messages:{message_id:string}[]}).messages.map(m=>m.message_id);
  assert.deepEqual(await pickup('原会话取件'),[message.id]);
  assert.deepEqual(await pickup('再次取件'),[]);
  assert.deepEqual(store.rooms.deliveryFor(unknown.messageId,x.id),unknown);
});

for(const traffic of ['没有来信','只有未知副本'] as const)test('房间巡检无需新任务即可接回原有 Codex：'+traffic,async t=>{
  const f=setup(t),unknown=traffic==='只有未知副本'?uncertainCopy(f):undefined;
  if(unknown)f.store.updatePeer(f.x.id,{kind:'fork'});
  await patrol(f);
  const incident=f.broker.managedRecovery.get(f.x.id)!;
  assert.equal(f.store.peer(f.x.id).sessionId,f.x.sessionId);
  assert.equal(f.store.peer(f.x.id).state,'ready');
  assert.equal(f.store.endpoint(f.x.id)?.address,'new-endpoint');
  assert.equal(f.codex.ensured,1);
  assert.equal(incident.state,'ready');assert.equal(incident.attempts.length,1);assert.equal(incident.attempts[0]!.extra,false);
  assert.equal(f.store.events().filter(event=>event.type==='recovery.opened').length,1);
  if(unknown)assert.deepEqual(f.store.rooms.deliveryFor(unknown.messageId,f.x.id),unknown);
  await patrol(f);assert.equal(f.codex.ensured,1,'健康的原会话不会在下一轮巡检重复启动');
  noTaskReplay(f);
});

for(const path of ['首次故障先观察','已准入闲置通知后先观察','已准入闲置通知后消息泵先退役'] as const)
test('活动轮次退出在退役前保存证据，沿用原事故只向存活成员提供一次恢复提醒：'+path,async t=>{
  const f=setup(t),manager=lifecycle(f.broker),unknown=uncertainCopy(f),native=await processIdentity(process.pid);
  let previous:ManagedIncident|undefined;
  if(path!=='首次故障先观察'){
    await patrol(f);previous=f.broker.managedRecovery.get(f.x.id)!;
    assert.equal(previous.notice?.interrupted,undefined);

    const key=deliveryHealthKey(f.membership.id,f.c.id),record=f.store.setting<{notices:RuntimeNotice[]}>(key)!;
    const idle=record.notices.find(notice=>notice.source==='managed_recovery')!;
    idle.admitted=true;idle.state='submitted';idle.batchId=idle.id;f.store.setSetting(key,record);
    f.store.setSetting(managedRecoveryKey(f.x.id),{...previous,noticeAdmitted:true});
    previous=f.broker.managedRecovery.get(f.x.id)!;
    assert.equal(previous.noticeAdmitted,true);assert.equal(previous.wakeAdmitted,undefined);
  }
  const before=f.codex.ensured,current=f.store.endpoint(f.x.id)??f.original;
  f.store.deactivate(f.x.id);
  f.store.saveEndpoint({...current,epoch:'退出的活动代次',active:true,pid:path==='已准入闲置通知后消息泵先退役'?2147483647:native.pid,
    procStart:native.startedAt,native:previousGeneration(native),seenAt:Date.now()});
  f.store.updatePeer(f.x.id,{state:'busy'});
  f.broker.health.read(current.address,{id:f.x.sessionId!,turns:[{id:'中断的原生轮次',status:'inProgress',items:[]}]});
  t.mock.method(f.codex,'routeExited',(...[peer,endpoint]:Parameters<FakeAdapter['routeExited']>)=>exitedOwnedCodexRoute(f.home,{peer,endpoint}));
  if(path==='已准入闲置通知后消息泵先退役')await patrol(f);
  else{
    await manager.observeManagedExits();
    assert.equal(f.store.endpoint(f.x.id),undefined,'MCP 仍存活时也按原生进程的精确代次退役');
    assert.equal(f.codex.ensured,before,'退出观察不会直接启动后台或重放任务');
  }
  const captured=f.broker.managedRecovery.get(f.x.id)!;
  assert.equal(captured.notice?.interrupted?.turn_id,'中断的原生轮次');
  if(previous){assert.equal(captured.id,previous.id);assert.notEqual(captured.noticeId,previous.noticeId);}
  await patrol(f);
  const recovered=f.broker.managedRecovery.get(f.x.id)!;
  assert.equal(recovered.state,'ready');assert.equal(recovered.attempts.length,(previous?.attempts.length??0)+1);
  if(previous)assert.deepEqual(recovered.attempts.slice(0,previous.attempts.length),previous.attempts);
  const wakes=f.broker.deliveryHealth.recordedForSource(f.membership.id,f.c.id,'managed_recovery').filter(notice=>notice.recovery?.wake);
  assert.equal(wakes.length,1);assert.equal(wakes[0]!.recovery?.interrupted?.turn_id,'中断的原生轮次');

  Object.assign(f.broker.adapters,{agy:new AgyAdapter(f.home,{},async()=>{throw new Error('恢复回归不启动原生模型。');})});
  f.broker.installRoomSupport();
  const read=await f.broker.dispatch('receive',receiverActor(f,'读取恢复提醒')) as {messages:unknown[];notices?:{notice_id:string}[]};
  assert.deepEqual(read.messages,[]);assert.deepEqual(read.notices?.map(notice=>notice.notice_id),[recovered.noticeId]);
  const repeat=await f.broker.dispatch('receive',receiverActor(f,'再次取件')) as {notices?:unknown[]};
  assert.deepEqual(repeat.notices??[],[]);
  await patrol(f);
  assert.equal(f.broker.managedRecovery.get(f.x.id)?.wakeAdmitted,true);
  assert.equal(f.codex.ensured,before+1);
  assert.deepEqual(f.store.rooms.deliveryFor(unknown.messageId,f.x.id),unknown);
  noTaskReplay(f);
  if(path!=='已准入闲置通知后消息泵先退役'){
    const known=f.broker.managedRecovery.get(f.x.id)!,route=f.store.endpoint(f.x.id)!;
    const missingId=path==='已准入闲置通知后先观察';
    if(missingId){

      t.mock.timers.enable({apis:['Date'],now:Date.now()});t.mock.timers.tick(60001);
      const get=f.broker.health.get.bind(f.broker.health);
      t.mock.method(f.broker.health,'get',(...[address,id]:Parameters<typeof get>)=>address===route.address&&id===f.x.sessionId?
        {turnId:'',lastProgressAt:Date.now(),lastEventAt:Date.now(),state:'running' as const,tools:[]}:get(address,id));
    }
    f.store.deactivate(f.x.id);
    f.store.saveEndpoint({...route,epoch:'再次退出的活动代次',active:true,pid:native.pid,procStart:native.startedAt,
      native:previousGeneration(native)});
    f.store.updatePeer(f.x.id,{state:'busy'});
    if(!missingId)f.broker.health.read(route.address,{id:f.x.sessionId!,turns:[{id:'中断的原生轮次',status:'inProgress',items:[]}]});
    await manager.observeManagedExits();await patrol(f);
    const repeated=f.broker.managedRecovery.get(f.x.id)!;
    assert.equal(repeated.id,known.id);assert.equal(repeated.attempts.length,known.attempts.length+1);
    if(missingId){
      assert.notEqual(repeated.noticeId,known.noticeId,'恢复后新的无编号活动退出仍需独立提醒');
      assert.equal(repeated.notice?.interrupted?.turn_id,'');
      const next=await f.broker.dispatch('receive',receiverActor(f,'读取无编号中断提醒')) as {notices?:{notice_id:string}[]};
      assert.deepEqual(next.notices?.map(notice=>notice.notice_id),[repeated.noticeId]);
    }else{assert.equal(repeated.noticeId,known.noticeId,'同一已知轮次不生成新的提醒身份');assert.equal(repeated.wakeAdmitted,true);}
    const noDuplicate=await f.broker.dispatch('receive',receiverActor(f,'同轮故障不重复提醒')) as {notices?:unknown[]};
    assert.deepEqual(noDuplicate.notices??[],[]);noTaskReplay(f);
  }
});

for(const nativeState of ['alive','unknown'] as const)test('原生代次'+nativeState+'时退出观察不撤销仍存活的 MCP 端点',async t=>{
  const f=setup(t),identity=await processIdentity(process.pid);
  f.store.updatePeer(f.x.id,{state:'ready'});
  f.store.saveEndpoint({...f.original,active:true,pid:identity.pid,procStart:identity.startedAt,
    native:{pid:identity.pid,procStart:nativeState==='alive'?identity.startedAt:'legacy-unknown'}});
  await lifecycle(f.broker).observeManagedExits();
  assert.equal(f.store.endpoint(f.x.id)?.epoch,f.original.epoch);
  assert.equal(f.store.peer(f.x.id).state,'ready');assert.equal(f.broker.managedRecovery.get(f.x.id),undefined);
  assert.equal(f.codex.ensured,0);noTaskReplay(f);
});

test('房间慢恢复合并同成员并发，另一成员的原会话可以独立接回',async t=>{
  const f=setup(t),other=f.store.register(registration('codex','另一个原会话',{
    endpoint:{...f.original,address:'unix://另一原生端点',epoch:'另一代次'}}));
  f.store.rooms.join(f.membership.id,other.id);f.store.updatePeer(other.id,{owner:'nxbridge',state:'offline'});f.store.deactivate(other.id);
  recordFixtureLaunch(f.store,f.home,f.store.peer(other.id));
  t.mock.method(f.codex,'routeExited',async()=>true);
  let entered!:()=>void,release!:()=>void;
  const started=new Promise<void>(resolve=>entered=resolve),gate=new Promise<void>(resolve=>release=resolve),ensure=f.codex.ensureEndpoint.bind(f.codex);
  t.mock.method(f.codex,'ensureEndpoint',async(...args:Parameters<typeof ensure>)=>{
    if(args[1]===f.x.id){entered();await gate;}
    const address=await ensure(...args);return address+':'+args[1];
  });
  const manager=lifecycle(f.broker),first=manager.schedulePairedRecovery(f.x.id,false);
  try{
    await started;assert.equal(manager.schedulePairedRecovery(f.x.id,true),first);
    await manager.schedulePairedRecovery(other.id,false);
    assert.equal(f.store.peer(other.id).state,'ready');assert.equal(f.store.peer(other.id).sessionId,'另一个原会话');
    assert.equal(f.codex.ensured,1);
  }finally{release();await first;}
  assert.equal(f.codex.ensured,2);assert.equal(f.broker.managedRecovery.get(f.x.id)?.attempts.length,1);
  assert.equal(f.broker.managedRecovery.get(other.id)?.attempts.length,1);assert.deepEqual(f.codex.created,[]);
});

test('协调器重启后先将已认领的启动转为 UNKNOWN，证明旧代次缺席之前不再次启动',async t=>{
  t.mock.timers.enable({apis:['Date'],now:Date.now()});
  const f=setup(t),unknown=uncertainCopy(f),incident=openIncident(f),engine=f.broker.managedRecovery;
  engine.claim(incident);const claimed=engine.get(f.x.id)!.attempts[0]!;
  await f.broker.stop();
  const codex=new FakeAdapter(),claude=new FakeAdapter(),broker=new Broker(f.store,f.broker.config,{codex,claude} as unknown as Adapters,f.home);
  const recovering={broker,x:f.x},manager=lifecycle(broker);
  t.mock.method(codex,'attach',async()=>{throw new RuntimeRecoveryHold('owned_route_unverified','原代次尚待核验，未重复恢复。');});
  try{
    await patrol(recovering);
    const pending=broker.managedRecovery.get(f.x.id)!;
    assert.equal(pending.id,incident.id);assert.equal(pending.state,'unknown');assert.equal(pending.attempts.length,1);
    assert.equal(pending.attempts[0]!.id,claimed.id);assert.equal(pending.attempts[0]!.state,'unknown');assert.equal(codex.ensured,0);
    await Promise.all([patrol(recovering),manager.schedulePairedRecovery(f.x.id,false)]);
    assert.equal(broker.managedRecovery.get(f.x.id)?.attempts.length,1);assert.equal(codex.ensured,0);
    t.mock.timers.tick(120001);
    t.mock.method(codex,'routeExited',async()=>true);
    t.mock.method(codex,'attach',FakeAdapter.prototype.attach);
    await patrol(recovering);
    const restored=broker.managedRecovery.get(f.x.id)!;
    assert.equal(restored.id,incident.id);assert.equal(restored.state,'ready');assert.equal(restored.attempts.length,2);
    assert.equal(restored.attempts[0]!.state,'failed');assert.equal(restored.attempts[1]!.extra,false);assert.equal(codex.ensured,1);
    assert.equal(f.store.peer(f.x.id).sessionId,f.x.sessionId);assert.deepEqual(f.store.rooms.deliveryFor(unknown.messageId,f.x.id),unknown);
    noTaskReplay({codex,x:f.x});
  }finally{await broker.stop();}
});

for(const prior of ['没有事故','尚未启动','已经关闭','按原编号重试已关闭事故'] as const)
test('公开恢复重试先使用普通额度并记录原因：'+prior,async t=>{
  const f=setup(t),reason='核对原会话已退出后继续恢复';let previous:ManagedIncident|undefined;
  if(prior!=='没有事故'){
    previous=openIncident(f);
    if(prior!=='尚未启动')f.store.setSetting(managedRecoveryKey(f.x.id),{...previous,state:'closed'});
  }
  const result=await f.broker.dispatch('partner.recover',{actor:f.actor,action:'retry',reason,
    ...(prior==='按原编号重试已关闭事故'?{incident_id:previous!.id}:{})}) as RecoveryResult;
  const current=f.broker.managedRecovery.get(f.x.id)!;
  assert.equal(result.member_id,f.x.id);assert.equal(result.incident?.id,current.id);assert.equal(current.state,'ready');
  assert.equal(current.attempts.length,1);assert.equal(current.attempts[0]!.extra,false);assert.equal(current.attempts[0]!.reason,reason);
  if(prior==='尚未启动')assert.equal(current.id,previous!.id);
  else if(previous)assert.notEqual(current.id,previous.id);
  await f.broker.dispatch('partner.recover',{actor:{...f.actor,callId:'重复核对'},action:'retry',incident_id:current.id,reason});
  assert.equal(f.codex.ensured,1);assert.equal(f.broker.managedRecovery.get(f.x.id)?.attempts.length,1);noTaskReplay(f);
});

test('房间普通恢复三次后退避期间须凭当前事故编号，只允许搭档再恢复一次',async t=>{
  t.mock.timers.enable({apis:['Date'],now:Date.now()});
  const f=setup(t);f.codex.attachFailure=new Error('替代后台尚未登记');t.mock.method(f.codex,'routeExited',async()=>true);
  for(let count=1;count<=3;count++){
    await patrol(f);const current=f.broker.managedRecovery.get(f.x.id)!;
    assert.equal(current.attempts.length,count);assert.equal(f.codex.ensured,count);
    if(count<3)t.mock.timers.tick(Math.max(0,current.nextAt-Date.now()));
  }
  const exhausted=f.broker.managedRecovery.get(f.x.id)!;
  assert.equal(exhausted.state,'exhausted');await patrol(f);assert.equal(f.codex.ensured,3);
  await assert.rejects(f.broker.dispatch('partner.recover',{actor:f.actor,action:'retry',reason:'需额外一次'}),{code:'invalid_arguments'});
  await assert.rejects(f.broker.dispatch('partner.recover',{actor:f.actor,action:'retry',incident_id:'过期编号',reason:'需额外一次'}),{code:'incident_changed'});
  f.codex.attachFailure=undefined;
  await f.broker.dispatch('partner.recover',{actor:f.actor,action:'retry',incident_id:exhausted.id,reason:'本地入口已经修复'});
  const restored=f.broker.managedRecovery.get(f.x.id)!;
  assert.equal(restored.id,exhausted.id);assert.equal(restored.state,'ready');assert.equal(restored.attempts.length,4);
  assert.deepEqual(restored.attempts.slice(0,3),exhausted.attempts);assert.equal(restored.attempts[3]!.extra,true);
  await f.broker.dispatch('partner.recover',{actor:f.actor,action:'retry',incident_id:restored.id,reason:'重复额外请求'});
  assert.equal(f.codex.ensured,4);assert.equal(f.broker.managedRecovery.get(f.x.id)?.attempts.length,4);noTaskReplay(f);
});

test('公开重试跨已关闭事故仍遵守同一会话每小时六次上限',async t=>{
  const f=setup(t);t.mock.method(f.codex,'routeExited',async()=>true);
  for(let count=1;count<=6;count++){
    f.store.deactivate(f.x.id);f.store.updatePeer(f.x.id,{state:'offline'});
    await f.broker.dispatch('partner.recover',{actor:f.actor,action:'retry',reason:'原代次已退出，恢复同一会话'});
    const completed=f.broker.managedRecovery.get(f.x.id)!;
    assert.equal(completed.state,'ready');assert.equal(f.codex.ensured,count);
    f.store.setSetting(managedRecoveryKey(f.x.id),{...completed,state:'closed'});
  }
  f.store.deactivate(f.x.id);f.store.updatePeer(f.x.id,{state:'offline'});
  await f.broker.dispatch('partner.recover',{actor:f.actor,action:'retry',reason:'仍需核对原会话'});
  const limited=f.broker.managedRecovery.get(f.x.id)!;
  assert.equal(limited.state,'exhausted');assert.equal(limited.attempts.length,0);assert.match(limited.error??'',/一小时内已启动六次/);
  await f.broker.dispatch('partner.recover',{actor:f.actor,action:'retry',incident_id:limited.id,reason:'不能绕过小时额度'});
  assert.equal(f.codex.ensured,6);assert.equal(f.store.peer(f.x.id).sessionId,f.x.sessionId);noTaskReplay(f);
});

for(const fence of ['成员关闭','宿主关闭','房间暂停','成员暂停','人工事项','用户窗口','接管窗口','托管释放','回收围栏','启动补证','没有会话'] as const)
test('房间自动巡检和公开重试保留恢复围栏：'+fence,async t=>{
  const f=setup(t),manager=lifecycle(f.broker);let rejection:string|undefined;
  switch(fence){
    case '成员关闭':f.store.updatePeer(f.x.id,{enabled:false});rejection='member_disabled';break;
    case '宿主关闭':f.broker.config.enabledHosts={codex:false};rejection='host_disabled';break;
    case '房间暂停':f.store.rooms.setPaused(f.membership.id,true);rejection='paused';break;
    case '成员暂停':f.store.updatePeer(f.x.id,{state:'paused',pauseReason:'interrupted'});break;
    case '人工事项':f.store.updatePeer(f.x.id,{state:'needsHuman'});break;
    case '用户窗口':f.store.updatePeer(f.x.id,{owner:'user'});rejection='process_owned_by_user';break;
    case '接管窗口':{
      const lease:Takeover={id:'仍在使用的接管',peerId:f.x.id,pairId:f.membership.id,membershipId:f.membership.membershipId,
        sessionId:f.x.sessionId!,kind:'remote',startedAt:Date.now(),endpoint:f.original,foreground:{pid:process.pid,procStart:'已登记前台'}};
      f.store.setSetting('takeover:'+f.x.id,lease);break;
    }
    case '托管释放':writeHosting(f.store,f.store.peer(f.x.id),{released:true,background:false});break;
    case '回收围栏':{
      const incident=openIncident(f),old={runtimeId:'旧运行时',endpoint:f.original.address,pid:process.pid,procStart:'旧代次'};
      incident.recycle={step:'已有回收',trigger:'native_thread_wedged',phase:'preflight',basis:{old,
        profile:{sourceId:old.runtimeId,sessionId:f.x.sessionId!,file:'原历史',settingsKey:'原设置'},
        decision:{revision:'原证据',facts:'原事实',since:Date.now(),noticeId:'原通知',autoEligible:false,
          work:{activeTurnIds:[],progress:'unknown',roles:[],unresolved:[]}}}};
      f.store.setSetting(managedRecoveryKey(f.x.id),incident);break;
    }
    case '启动补证':{
      const routes=(f.broker as unknown as {startupRoutes:StartupRoutes}).startupRoutes;routes.begin([f.x.id]);
      t.mock.method(f.broker as unknown as {startupBlocked(id:string):boolean},'startupBlocked',()=>true);break;
    }
    case '没有会话':f.store.updatePeer(f.x.id,{sessionId:null});rejection='session_missing';break;
  }
  const before=f.store.peer(f.x.id),lease=f.store.setting<Takeover>('takeover:'+f.x.id);
  await patrol(f);
  assert.equal(f.codex.ensured,0);
  if(fence!=='用户窗口'&&fence!=='启动补证')assert.equal(manager.queuedRecoveryDue(f.x.id),false);
  const retry=f.broker.dispatch('partner.recover',{actor:f.actor,action:'retry',reason:'重试不能绕过原有围栏'});
  if(rejection)await assert.rejects(retry,{code:rejection});else await retry;
  assert.equal(f.codex.ensured,0);assert.equal(f.store.peer(f.x.id).sessionId,before.sessionId);
  assert.equal(f.store.peer(f.x.id).owner,before.owner);
  if(lease)assert.equal(f.store.setting<Takeover>('takeover:'+f.x.id)?.id,lease.id);
  assert.equal(f.broker.managedRecovery.get(f.x.id)?.attempts.length??0,0);noTaskReplay(f);
});

test('房间恢复等待退出证明时换成员资格，旧任务不能退役新端点或启动原会话',async t=>{
  const f=setup(t);let entered!:()=>void,release!:()=>void;
  const started=new Promise<void>(resolve=>entered=resolve),gate=new Promise<void>(resolve=>release=resolve);
  t.mock.method(f.codex,'routeExited',async()=>{entered();await gate;return true;});
  const work=lifecycle(f.broker).schedulePairedRecovery(f.x.id,false);
  try{
    await started;f.store.rooms.leave(f.membership.id,f.x.id);f.store.rooms.join(f.membership.id,f.x.id);
    f.store.saveEndpoint({...f.original,epoch:'重新加入后的端点',active:true});f.store.updatePeer(f.x.id,{state:'ready'});
  }finally{release();await work;}
  assert.notEqual(f.store.cooperationFor(f.x.id)?.membershipId,f.membership.membershipId);
  assert.equal(f.store.endpoint(f.x.id)?.epoch,'重新加入后的端点');assert.equal(f.store.peer(f.x.id).state,'ready');
  assert.equal(f.codex.ensured,0);assert.equal(f.broker.managedRecovery.get(f.x.id)?.attempts.length??0,0);noTaskReplay(f);
});

test('其他房间成员的端点歧义不会阻止批量观察已确认退出的原生代次',async t=>{
  const f=setup(t),native=await processIdentity(process.pid);
  const ambiguous=f.store.register(registration('codex','端点尚待选择',{
    endpoint:{...f.original,address:'unix://歧义甲',epoch:'歧义甲'}}));
  f.store.rooms.join(f.membership.id,ambiguous.id);f.store.updatePeer(ambiguous.id,{owner:'nxbridge',state:'ready'});
  f.store.saveEndpoint({...f.store.endpoint(ambiguous.id)!,address:'unix://歧义乙',epoch:'歧义乙'});
  assert.throws(()=>f.store.endpoint(ambiguous.id),{code:'ambiguous_endpoint'});
  f.store.saveEndpoint({...f.original,active:true,pid:native.pid,procStart:native.startedAt,
    native:previousGeneration(native)});
  f.store.updatePeer(f.x.id,{state:'busy'});
  f.broker.health.read(f.original.address,{id:f.x.sessionId!,turns:[{id:'独立原生轮次',status:'inProgress',items:[]}]});
  await lifecycle(f.broker).observeManagedExits();
  assert.equal(f.store.endpoint(f.x.id),undefined);
  assert.equal(f.broker.managedRecovery.get(f.x.id)?.notice?.interrupted?.turn_id,'独立原生轮次');
  assert.equal(f.store.activeEndpoints(ambiguous.id).length,2,'保留另一成员自己的歧义证据');
  assert.equal(f.codex.ensured,0);noTaskReplay(f);
});
for(const legacy of ['同一代次','无格式的数字差异','旧版未知格式'] as const)
test('升级时原端点和运行时必须同时核验，重新登记才补写代次格式：'+legacy,async t=>{
  const f=setup(t),native=await processIdentity(process.pid),unknown=uncertainCopy(f),sid=f.x.sessionId!;
  const procStart=legacy==='同一代次'?native.startedAt:legacy==='旧版未知格式'?'legacy-start':previousGeneration(native).procStart;
  const runtime:ManagedRuntime={id:crypto.randomUUID(),kind:'owned',owner:managedMarker(f.home),state:'ready',createdAt:Date.now(),
    pid:native.pid,procStart,endpoint:f.original.address,peerId:f.x.id,sessionId:sid,configHome:f.home};
  const saved=()=>runtimeFor(f.home,{id:runtime.id})!.value;
  saveManagedRuntime(f.home,runtime);
  const endpoint={...f.original,active:true,runtimeId:runtime.id,pid:native.pid,procStart,native:{pid:native.pid,procStart}};
  f.store.saveEndpoint(endpoint);f.store.updatePeer(f.x.id,{state:'ready'});
  t.mock.method(f.codex,'routeExited',(...[peer,endpoint]:Parameters<FakeAdapter['routeExited']>)=>exitedOwnedCodexRoute(f.home,{peer,endpoint}));
  const snapshot=await reconcileManagedRuntimeConflicts(f.home,{id:runtime.id},{probeAll:true});
  const state=legacy==='同一代次'?'alive':'unknown';
  assert.equal(snapshot.states.get(runtime.id),state);assert.equal(await managedRuntimeNativeState(f.home,saved()),state);
  await lifecycle(f.broker).observeManagedExits();await patrol(f);
  await f.broker.dispatch('partner.recover',{actor:f.actor,action:'retry',reason:'升级后核验旧进程'});
  assert.equal(f.store.endpoint(f.x.id)?.epoch,endpoint.epoch);
  assert.equal(saved().nativeExited,undefined);assert.equal(saved().generationFormat,undefined);
  assert.equal(f.codex.ensured,0);assert.equal(f.store.peer(f.x.id).sessionId,sid);
  assert.deepEqual(f.store.rooms.deliveryFor(unknown.messageId,f.x.id),unknown);
  if(legacy!=='同一代次')return;
  await managedCodexRegistration(f.store,f.home,registration('codex',sid,{state:'ready',endpoint}));
  const registered=f.store.endpoint(f.x.id)!;
  assert.equal(registered.native?.generationFormat,generationFormat);assert.equal(saved().generationFormat,generationFormat);
  const changed=previousGeneration(native);
  saveManagedRuntime(f.home,{...saved(),...changed});
  f.store.saveEndpoint({...registered,...changed,native:changed});
  await lifecycle(f.broker).observeManagedExits();await patrol(f);
  assert.equal(f.codex.ensured,1);assert.equal(f.store.peer(f.x.id).sessionId,sid);
  assert.equal(f.broker.managedRecovery.get(f.x.id)?.attempts[0]?.extra,false);
  assert.deepEqual(f.store.rooms.deliveryFor(unknown.messageId,f.x.id),unknown);noTaskReplay(f);
});

for(const exited of [false,true])test('实际断连先于退出核验时保留轮次事实，只在确认原生退出后唤醒一次：'+(exited?'原生已退出':'仅连接断开'),async t=>{
  const f=setup(t),manager=lifecycle(f.broker),native=await processIdentity(process.pid),unknown=uncertainCopy(f);
  f.store.saveEndpoint({...f.original,active:true,pid:native.pid,procStart:native.startedAt,
    native:exited?{pid:2147483647,procStart:'1'}:{pid:native.pid,procStart:native.startedAt}});
  f.store.updatePeer(f.x.id,{state:'busy'});
  f.broker.health.read(f.original.address,{id:f.x.sessionId!,turns:[{id:'连接断开前的轮次',status:'inProgress',items:[]}]});
  t.mock.method(f.codex,'routeExited',(...[peer,endpoint]:Parameters<FakeAdapter['routeExited']>)=>exitedOwnedCodexRoute(f.home,{peer,endpoint}));

  f.codex.emit('disconnected',f.original.address);
  f.codex.emit('disconnected',f.original.address);
  assert.equal(f.codex.ensured,0);
  assert.equal(f.broker.deliveryHealth.recordedForSource(f.membership.id,f.c.id,'managed_recovery').filter(notice=>notice.recovery?.wake).length,0);
  await manager.observeManagedExits();await patrol(f);
  const wakes=f.broker.deliveryHealth.recordedForSource(f.membership.id,f.c.id,'managed_recovery').filter(notice=>notice.recovery?.wake);
  if(exited){
    const incident=f.broker.managedRecovery.get(f.x.id)!;
    assert.equal(incident.state,'ready');assert.equal(f.codex.ensured,1);
    assert.equal(incident.notice?.interrupted?.turn_id,'连接断开前的轮次');assert.equal(wakes.length,1);
    Object.assign(f.broker.adapters,{agy:new AgyAdapter(f.home,{},async()=>{throw Error('断连回归不启动原生模型。');})});f.broker.installRoomSupport();
    const first=await f.broker.dispatch('receive',receiverActor(f,'读取断连后恢复提醒')) as {notices?:{notice_id:string}[]};
    assert.deepEqual(first.notices?.map(notice=>notice.notice_id),[incident.noticeId]);
    await manager.observeManagedExits();await patrol(f);
    const repeat=await f.broker.dispatch('receive',receiverActor(f,'断连恢复提醒只取一次')) as {notices?:unknown[]};
    assert.deepEqual(repeat.notices??[],[]);assert.equal(f.codex.ensured,1);
  }else{assert.equal(wakes.length,0,'连接可重新接回时不把旧轮次当作已中断');assert.equal(f.codex.ensured,0);}
  assert.deepEqual(f.store.rooms.deliveryFor(unknown.messageId,f.x.id),unknown);noTaskReplay(f);
});

for(const outcome of ['恢复成功','自动额度耗尽'] as const)test('房间有待投递正文时的成员准备入口也发布恢复结果：'+outcome,async t=>{
  t.mock.timers.enable({apis:['Date'],now:Date.now()});
  const f=setup(t),manager=lifecycle(f.broker),room=f.store.rooms.room(f.membership.id)!;
  const {message}=f.store.rooms.accept({roomId:room.id,expectedRevision:room.revision,senderId:f.c.id,callId:'准备入口待投递',body:'仍待正常投递的原文',addressees:[{peerId:f.x.id,replyRequired:false}]});
  const pending=f.store.rooms.deliveryFor(message.id,f.x.id)!,unknown=uncertainCopy(f);
  if(outcome==='自动额度耗尽'){
    const incident=openIncident(f);
    for(let attempt=0;attempt<3;attempt++){
      f.broker.managedRecovery.claim(incident);f.broker.managedRecovery.settled(incident,new Error('先前自动启动失败'));
      if(attempt<2)t.mock.timers.tick(Math.max(0,incident.nextAt-Date.now()));
    }
  }
  const before=f.broker.managedRecovery.get(f.x.id),result=await Promise.allSettled([manager.prepareRoomMember(f.store.peer(f.x.id))]);
  const incident=f.broker.managedRecovery.get(f.x.id)!;
  assert.equal(incident.state,outcome==='恢复成功'?'ready':'exhausted');
  if(outcome==='恢复成功'){assert.equal(result[0]!.status,'fulfilled');assert.equal(f.codex.ensured,1);}
  else{
    assert.equal(result[0]!.status,'rejected');
    assert.ok(result[0]!.status==='rejected'&&result[0]!.reason instanceof BridgeError);
    assert.equal(f.codex.ensured,0);assert.deepEqual(incident.attempts,before!.attempts);
  }
  const notices=f.broker.deliveryHealth.recordedForSource(f.membership.id,f.c.id,'managed_recovery');
  assert.ok(notices.some(notice=>notice.incidentId===incident.id),'实际准备入口必须把恢复/耗尽事实交给存活成员');
  if(outcome==='自动额度耗尽')assert.equal(notices.filter(notice=>notice.recovery?.wake).length,1);
  assert.deepEqual(f.store.rooms.deliveryFor(message.id,f.x.id),pending);
  assert.deepEqual(f.store.rooms.deliveryFor(unknown.messageId,f.x.id),unknown);noTaskReplay(f);
});

for(const kind of ['pair','room'] as const)for(const fence of ['成员暂停','人工事项','重启中'] as const)
test('公开重试被状态围栏阻止时不新建恢复事故：'+kind+' '+fence,async t=>{
  const f=setup(t,kind),manager=lifecycle(f.broker);
  if(fence==='成员暂停')f.store.updatePeer(f.x.id,{state:'paused',pauseReason:'interrupted'});
  if(fence==='人工事项')f.store.updatePeer(f.x.id,{state:'needsHuman'});
  const release=fence==='重启中'?manager.beginRestart(f.x.id):undefined,before=f.store.peer(f.x.id);
  try{
    await f.broker.dispatch('partner.recover',{actor:f.actor,action:'retry',reason:'明确重试也不能绕过成员状态'});
    assert.equal(f.broker.managedRecovery.get(f.x.id),undefined,'被围栏拒绝不能制造没有启动的故障事故');
    assert.equal(f.codex.ensured,0);
    const after=f.store.peer(f.x.id);assert.equal(after.state,before.state);assert.equal(after.pauseReason,before.pauseReason);
    assert.equal(after.owner,before.owner);assert.equal(after.sessionId,before.sessionId);noTaskReplay(f);
  }finally{release?.();}
});

for(const hold of ['组队被阻止','组队退避','创建结果未知'] as const)test('组队启动预约保留自身等待，不被普通房间恢复或搭档重试覆盖：'+hold,async t=>{
  const f=setup(t),manager=lifecycle(f.broker),creating=hold==='创建结果未知';
  if(creating)f.store.updatePeer(f.x.id,{sessionId:null});
  const activation:FormationActivation={planId:'原组队启动预约',roomId:f.membership.id,membershipId:f.membership.membershipId!,sessionId:creating?null:f.x.sessionId,
    kind:creating?'new':'restore',permission:'prompting',state:hold==='组队被阻止'?'blocked':creating?'submitted':'pending',
    ...(hold==='组队退避'?{nextAt:Date.now()+30000}:{}),
    source:{peerId:f.c.id,membershipId:f.store.cooperationFor(f.c.id)!.membershipId!,sessionId:f.c.sessionId}};
  f.store.setSetting(formationActivationKey(f.x.id),activation);
  await assert.rejects(manager.prepareRoomMember(f.store.peer(f.x.id)),error=>error instanceof BridgeError);
  const retry=f.broker.dispatch('partner.recover',{actor:f.actor,action:'retry',reason:'普通重试不能消费组队预约的资格'});
  if(creating)await assert.rejects(retry,{code:'session_missing'});else await retry;
  assert.deepEqual(formationActivation(f.store,f.x.id),activation);
  assert.equal(f.broker.managedRecovery.get(f.x.id),undefined);assert.equal(f.codex.ensured,0);noTaskReplay(f);
});
