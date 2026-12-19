import assert from 'node:assert/strict';
import test,{type TestContext} from 'node:test';
import {GroupHealthNotices} from '../broker/health/group-health-notices.js';
import {DeliveryHealth} from '../broker/health/delivery.js';
import {deliveryHealthKey,roomNoticeScope,type RuntimeNotice} from '../broker/health/contracts.js';
import type {ProviderPause} from '../broker/health/provider-pause.js';
import type {BrokerHealthCoordinator} from '../broker/health/coordinator.js';
import type {CodexDeliveryGate} from '../broker/delivery/codex-delivery-gate.js';
import type {PairIssue} from '../broker/pairing/pair-anomalies.js';
import {hookPairIssues} from '../broker/pairing/pair-anomalies.js';
import {AgyAdapter} from '../hosts/agy/adapter.js';
import {codexWakeScope} from '../hosts/codex/codex-wake.js';
import type {Peer} from '../types.js';
import {fixture} from './support/broker-fixture.js';
import {registration} from './support/registration.js';

function setup(t:TestContext){
  t.mock.timers.enable({apis:['Date'],now:10000000});
  const f=fixture(t),{store,c,x}=f,y=store.register(registration('codex','y'));
  for(const peer of [c,x,y])store.updatePeer(peer.id,{state:'ready',owner:'nxbridge'});
  const room=store.rooms.create([c.id,x.id,y.id]),delivery=new DeliveryHealth(store),group=new GroupHealthNotices(store,delivery);
  const send=(sender:Peer,target:Peer,callId:string,replyRequired=false,inReplyTo?:string)=>{
    const message=store.rooms.accept({roomId:room.id,expectedRevision:store.rooms.room(room.id)!.revision,senderId:sender.id,
      callId,body:'原文 '+callId,inReplyTo,addressees:[{peerId:target.id,replyRequired}]}).message;
    return store.rooms.deliveryFor(message.id,target.id)!;
  };
  const peers=(include?:(id:string)=>boolean)=>store.rooms.members(room.id).filter(m=>!include||include(m.peerId))
    .map(m=>({peer:store.peer(m.peerId),scope:m.id}));
  const refresh=(issues:PairIssue[],pause?:ProviderPause)=>group.refresh({id:room.id,kind:'room',subject:store.peer(x.id),
    membershipId:store.rooms.membership(room.id,x.id)!.id,peers,issues,pause});
  const pending=(member:Peer)=>delivery.peek(room.id,member.id);
  return {...f,y,room,delivery,group,send,refresh,pending};
}

test('端点重叠期间不显示或改写原代次的故障，只有原端点恢复时才能继续使用',t=>{
  const {store,x,refresh,group}=setup(t),peer=store.peer(x.id),endpoint=store.endpoint(x.id)!;
  refresh([{kind:'provider_retry',message:'原代次的故障'}]);
  const original=group.issues(peer);
  assert.equal(original.length,1);
  const other={...endpoint,epoch:'另一代次'};
  store.saveEndpoint(other);refresh([]);
  assert.deepEqual(group.issues(peer),[]);
  store.deactivate(x.id,other.epoch);
  assert.deepEqual(group.issues(peer),original);
  store.deactivate(x.id);store.saveEndpoint(other);
  assert.deepEqual(group.issues(peer),[]);
});

test('插件刷新等待同一唤醒回执时，只给有依赖的发件人一次被动提醒',t=>{
  const {x,c,y,send,refresh,pending}=setup(t);
  send(c,x,'waiting',true);
  const at=Date.now(),issues=hookPairIssues([{code:'hooks_refresh_pending',message:'',state:'blocked',error_code:'wake_turn_unverified'}],
    undefined,undefined,()=>({turnId:'waiting-turn',at}));
  refresh(issues);assert.deepEqual(pending(c),[]);
  t.mock.timers.tick(300000);refresh(issues);
  const notice=pending(c)[0]!;
  assert.match(notice.message,/wake turn ended/);assert.doesNotMatch(notice.message,/waiting-turn/);assert.equal(notice.wake,false);
  assert.deepEqual(pending(y),[]);assert.deepEqual(pending(x),[]);
  refresh(issues);assert.deepEqual(pending(c).map(n=>n.id),[notice.id]);
  refresh([]);assert.deepEqual(pending(c),[]);
});

test('额度暂停按实际等待升降档，只有欠回复时被动提示，无关成员不收，已领取的过时通知也撤销',t=>{
  const f=setup(t),{x,c,y,store,send,refresh,pending}=f;
  const pause:ProviderPause={kind:'quota',attempts:1,observedAt:Date.now(),resumeAt:Date.now()+60000,configFingerprint:'test'};
  refresh([],pause);assert.deepEqual(pending(c),[]);
  const owed=send(x,c,'owed',true);
  store.rooms.transition(owed,'contextObserved');
  refresh([],pause);
  const passive=pending(c)[0]!;
  assert.equal(passive.tier,3);assert.equal(passive.wake,false);
  assert.deepEqual(pending(x),[]);assert.deepEqual(pending(y),[]);
  const held=send(c,x,'waiting');
  refresh([],pause);
  const active=pending(c)[0]!;
  assert.equal(active.id,passive.id);assert.equal(active.wake,true);
  assert.match(active.message,/Reassign urgent work or wait until/);
  store.rooms.transition(held,'contextObserved');refresh([],pause);
  assert.equal(pending(c)[0]!.wake,false);
  const [claimed]=f.delivery.take(f.room.id,c.id);
  store.rooms.transition(send(c,x,'answered',false,owed.messageId),'contextObserved');
  refresh([],pause);
  assert.equal(f.delivery.prepare(f.room.id,c.id,claimed!.id,claimed!.scope),undefined);
  assert.deepEqual(pending(y),[]);
});

test('配对暂停不唤醒无依赖的后台，已通知且确实有原文待送才被动提示恢复',t=>{
  const {store,c,x}=fixture(t),pair=store.pair(c.id,x.id);
  store.updatePeer(c.id,{owner:'nxbridge'});
  const delivery=new DeliveryHealth(store),group=new GroupHealthNotices(store,delivery);
  const refresh=(pause?:ProviderPause)=>group.refresh({id:pair.id,kind:'pair',subject:x,issues:[],pause,
    peers:()=>[c,x].map(peer=>({peer,scope:peer.id}))});
  const pause:ProviderPause={kind:'auth_required',attempts:1,observedAt:Date.now(),configFingerprint:'test'};
  refresh(pause);assert.deepEqual(delivery.peek(pair.id,c.id),[]);
  const task=store.accept(pair,c,'任务','waiting');
  refresh(pause);
  const [notice]=delivery.peek(pair.id,c.id);
  assert.equal(notice?.wake,true);
  assert.ok(delivery.prepare(pair.id,c.id,notice!.id,c.id));
  delivery.outcome(pair.id,c.id,notice!.id,'submitted');
  refresh();
  const resumed=delivery.recordedForSource(pair.id,c.id,'pair_anomaly').find(n=>n.kind?.endsWith(':provider_resumed'));
  assert.equal(resumed?.tier,3);
  store.transition(task.id,'contextObserved');refresh();
  assert.equal(delivery.get(pair.id,c.id,resumed!.id),undefined);
});

test('房间巡检沿用本次额度观察，只有确实停滞的待送消息才查询一次阻塞原因',t=>{
  const {store,broker,room,c,x,y,send,group}=setup(t);
  const {runtimeHealth,codexDelivery}=broker as unknown as {runtimeHealth:BrokerHealthCoordinator;codexDelivery:CodexDeliveryGate};
  send(c,x,'first');send(y,x,'second');

  store.onDeliveryChange=undefined;
  const hold=t.mock.method(codexDelivery,'hold',()=>({code:'pending_user' as const,status:'等待确认',model:'pending'}));
  let pause:ProviderPause|undefined;
  const effective=t.mock.method(broker.providerPauses,'effective',()=>pause);
  const check=()=>{
    runtimeHealth.recheckRoomHealthNotices(room.id,c,new Set([x.id]));
    return group.issues(store.peer(x.id));
  };
  check();assert.equal(effective.mock.callCount(),1);
  t.mock.timers.tick(120000);
  pause={kind:'quota',attempts:1,observedAt:Date.now(),configFingerprint:'test'};
  const paused=check();
  assert.equal(effective.mock.callCount(),2);
  assert.ok(paused.some(issue=>issue.kind==='provider_pause'));
  assert.ok(!paused.some(issue=>issue.kind==='delivery_accepted'));
  pause=undefined;
  broker.pairAnomalies.roomIssues(room,store.peer(x.id),undefined,undefined,store.deliveryIssueFacts(room.id,x.id),()=>true);
  assert.equal(hold.mock.callCount(),0,'有进展时仍在等待当前轮次');
  const delayed=check().find(issue=>issue.kind==='delivery_accepted');
  assert.match(delayed!.message,/pending \[pending_user\]/);
  assert.equal(hold.mock.callCount(),1);
});

test('只为耗尽的房间预约核对范围，同次故障共用待答状态，已读和换代后不再提醒',t=>{
  const {store,broker,room,c,x,send,group}=setup(t);
  const runtime=(broker as unknown as {runtimeHealth:BrokerHealthCoordinator}).runtimeHealth;
  const copy=send(c,x,'pickup');
  store.updatePeer(x.id,{state:'busy'});
  const peer=store.peer(x.id),scope=codexWakeScope(peer,store.endpoint(x.id)!,store.cooperationFor(x.id)!);
  const reserve=(scope:string,exhausted:boolean)=>store.setSetting('roomCodexWake:'+x.id,
    {scope,items:[{scope,anchor:copy.messageId,attempts:exhausted?3:1,exhausted,at:Date.now()}]});
  const check=()=>{
    runtime.recheckRoomHealthNotices(room.id,c,new Set([x.id]));
    return group.issues(peer).find(issue=>issue.kind==='pickup_exhausted');
  };
  const context=t.mock.method(broker.subagentCompletions,'context'),questions=t.mock.method(store,'questions');
  check();reserve(scope,false);check();
  assert.equal(context.mock.callCount(),0);
  reserve('旧代次',true);assert.equal(check(),undefined);
  assert.equal(questions.mock.callCount(),0);
  reserve(scope,true);
  store.setSetting('codexDirect:'+x.id,{scope,attempts:[],continuation:{anchor:'原轮次',attempts:3}});
  store.saveQuestion({id:'待答',pairId:room.id,from:c.id,to:x.id,format:'claude',actorKey:'问答',status:'pending',
    createdAt:Date.now(),expiresAt:Date.now()+60000,messageId:copy.messageId,items:[],original:[]});
  assert.equal(check()!.terminal,undefined);
  assert.equal(questions.mock.callCount(),1,'续跑和取件同时耗尽，只查一次待答问题');
  store.saveQuestion({...store.question('待答'),status:'answered'});
  assert.equal(check()?.terminal,true);
  store.rooms.transition(copy,'contextObserved');
  assert.equal(check(),undefined);
});

test('房间投递持续满两分钟后再稳定三分钟，各发件人独立计时和接收编号，验证进展后及时撤销',t=>{
  const {store,broker,room,c,x,y,send,refresh,pending}=setup(t);
  const check=(progress=false)=>refresh(broker.pairAnomalies.roomIssues(room,store.peer(x.id),undefined,undefined,
    store.deliveryIssueFacts(room.id,x.id),()=>progress));
  const first=send(c,x,'first');
  t.mock.timers.tick(120000);check();
  const later=send(y,x,'second');
  t.mock.timers.tick(179999);check();assert.deepEqual(pending(c),[]);
  t.mock.timers.tick(1);check();
  assert.ok(pending(c)[0]?.message.includes(first.messageId));assert.deepEqual(pending(y),[]);
  t.mock.timers.tick(120000);check();
  for(const [member,own,other] of [[c,first,later],[y,later,first]] as const){
    const text=pending(member)[0]!.message;
    assert.ok(text.includes(own.messageId));assert.ok(!text.includes(other.messageId));
    assert.doesNotMatch(text,/\p{Script=Han}|partner|doctor/u);
  }
  check(true);assert.deepEqual(pending(c),[]);assert.deepEqual(pending(y),[]);
  assert.ok(store.rooms.claim(first,'probe'));
  assert.ok(store.rooms.transition(first,'unknown'));check(true);
  assert.deepEqual(pending(c),[],'刚进入未确认状态，仍在两分钟观察期内');
  t.mock.timers.tick(120000);check(true);
  assert.ok(pending(c)[0]?.message.includes(first.messageId),'提交不明仍给发信人防重发提示');
  assert.deepEqual(pending(y),[]);
});

test('房间重试与沉默分别按依赖和最后进展计时，短暂缺样不重置，回复结清后撤销',t=>{
  const {store,room,c,x,y,send,refresh,pending}=setup(t);
  const issues=[{kind:'provider_retry',message:'本地诊断'},{kind:'tool_wait',message:'工具等待'}];
  refresh(issues);t.mock.timers.tick(1200000);
  const task=send(c,x,'expected',true);store.rooms.transition(task,'contextObserved');refresh(issues);
  t.mock.timers.tick(240000);refresh([]);t.mock.timers.tick(59999);refresh(issues);
  assert.deepEqual(pending(c),[]);
  t.mock.timers.tick(1);refresh(issues);assert.match(pending(c)[0]!.message,/retrying the model request/);
  assert.doesNotMatch(pending(c)[0]!.message,/native tool|\p{Script=Han}/u);
  t.mock.timers.tick(600000);refresh(issues);
  assert.match(pending(c)[0]!.message,/native tool/);assert.deepEqual(pending(y),[]);
  send(x,c,'answer',false,task.messageId);refresh(issues);assert.deepEqual(pending(c),[]);
  const terminal={kind:'turn_failed',terminal:true,factKey:'turn',message:'失败'};
  const next=send(c,x,'new',true);store.rooms.transition(next,'contextObserved');
  refresh([terminal]);t.mock.timers.tick(30000);refresh([terminal]);
  assert.equal(pending(c)[0]?.wake,true);assert.deepEqual(pending(y),[]);
  store.rooms.leave(room.id,c.id);store.rooms.join(room.id,c.id);refresh([terminal]);
  assert.deepEqual(pending(c),[],'同一窗口重新加入不继承旧资格');
});

function busyClock(t:TestContext,{broker,store,room,x}:ReturnType<typeof setup>){
  const tips=broker.communicationTips,kind='room:health:'+x.id+':busy_unanswered';
  const worker=store.updatePeer(x.id,{state:'busy',effort:'xhigh'}),address=store.endpoint(x.id)!.address;
  broker.config.syncTipMinutes=15;
  const period=broker.config.syncTipMinutes*60000;
  const notice=(peer:Peer)=>broker.deliveryHealth.peek(room.id,peer.id,false,n=>n.kind===kind)[0];
  const tip=()=>assert.ok(tips.syncTip(worker,broker.config.syncTipMinutes));
  const work=(ms:number)=>{

    for(;ms>0;ms-=60000){
      t.mock.timers.tick(Math.min(ms,60000));
      broker.health.observe(address,{method:'item/agentMessage/delta',params:{threadId:x.sessionId,turnId:'work'}});
      tips.cooperation.observe(worker);
    }
    broker['runtimeHealth'].refreshRoomNotices();
  };
  return {kind,period,notice,tip,work};
}

test('房间成员持续忙碌且有进展，收到同步提示后再过一个周期只被动提醒等待者，取件前撤回或答复即撤销',t=>{
  const f=setup(t),{broker,store,room,c,x,y,send}=f;
  const other=store.register(registration('codex','other',{state:'ready'}));
  store.rooms.join(room.id,other.id);
  const first=send(c,x,'first',true),second=send(y,x,'second',true),info=send(other,x,'info');
  for(const copy of [first,second,info])assert.ok(store.rooms.transition(copy,'contextObserved'));
  const unread=send(other,x,'unread',true);
  const {period,notice,tip,work}=busyClock(t,f);
  work(2*period);
  assert.equal(notice(c),undefined,'仅有忙碌时长不能代替实际同步提示');
  tip();
  work(period-1);assert.equal(notice(c),undefined);
  work(1);
  const a=notice(c),b=notice(y);
  assert.ok(a&&b);
  for(const [alert,own,foreign] of [[a,first,second],[b,second,first]] as const){
    assert.equal(alert.wake,false);
    assert.ok(alert.message.includes(own.messageId));
    for(const copy of [foreign,info,unread])assert.ok(!alert.message.includes(copy.messageId));
  }
  assert.equal(notice(other),undefined,'知会已读或明确请求尚未读到都不算欠答');
  assert.equal(notice(x),undefined);
  work(60000);
  assert.deepEqual([notice(c)?.componentIds,notice(y)?.componentIds],[[a.id],[b.id]],'新进展既不撤销也不重复登记');


  broker.enableRooms().resolveOnly({actor:{host:y.host,sessionId:y.sessionId!,memberId:y.id,callId:'withdraw',
    binding:store.bindings.current(y.id)},message:'',resolves:[second.messageId]});
  assert.equal(broker['prepareRoomNotice'](store.peer(y.id),b.id),undefined);
  assert.equal(notice(y),undefined);
  assert.equal(notice(c)?.id,a.id);
  send(x,c,'answer',false,first.messageId);
  assert.equal(broker['prepareRoomNotice'](store.peer(c.id),a.id),undefined);
  assert.equal(notice(c),undefined);
});

function busyRequests(t:TestContext){
  const f=setup(t),{broker,store,x,y,send}=f;
  t.mock.method(broker,'pump',async()=>{});
  Object.assign(broker.adapters,{agy:new AgyAdapter(broker.home,{},async()=>{throw new Error('不启动原生宿主');})});
  broker.installRoomSupport();
  const runtime=broker['roomServices']!.runtime;
  const {kind,period,work,tip,notice}=busyClock(t,f);
  const actor=(callId:string)=>({host:y.host,sessionId:y.sessionId!,memberId:y.id,callId,binding:store.bindings.current(y.id)});
  const request=(callId:string)=>{
    const copy=send(y,x,callId,true);
    assert.ok(store.rooms.transition(copy,'contextObserved'));
    return copy.messageId;
  };
  const withdraw=(id:string)=>broker.enableRooms().resolveOnly({actor:actor('withdraw-'+id),message:'',resolves:[id]});
  const wait=()=>{work(period);tip();work(period);};
  const claimPair=()=>{
    const a=request('a'),b=request('b');
    wait();
    const offered=notice(y);
    assert.ok(offered);
    const claim=broker['prepareRoomNotice'](store.peer(y.id),offered.id,false,n=>n.kind===kind);
    assert.ok(claim?.attemptId&&claim.message.includes(a)&&claim.message.includes(b));
    return {a,b,claim};
  };
  return {...f,runtime,kind,period,work,notice,actor,request,withdraw,wait,claimPair};
}

test('同一委派人的两项欠答一起准入后撤回一项，旧正文不能提交或重放，明确未发后只补余项',t=>{
  const {broker,room,y,runtime,claimPair,withdraw,work,notice}=busyRequests(t);
  const {a,b,claim}=claimPair();
  const current=(phase:'submit'|'replay')=>runtime['ports'].noticeCurrent!(room.id,y.id,claim.id,claim.attemptId,phase);
  assert.ok(current('submit'));
  withdraw(a);

  assert.equal(current('submit'),false);
  assert.equal(current('replay'),false);
  broker.deliveryHealth.acknowledge(room.id,y.id,claim.id,'pending',undefined,claim.attemptId);
  work(0);
  const next=notice(y);
  assert.ok(next?.message.includes(b)&&!next.message.includes(a));
});

for(const outcome of ['submitted','unknown'] as const)test('忙碌成员离房立即重入，已结算为 '+outcome+' 的旧提醒解除保留且不重发',t=>{
  const {broker,store,room,x,y,claimPair,work,request,wait,notice}=busyRequests(t);
  const {a,b,claim}=claimPair();
  assert.ok(broker.deliveryHealth.acknowledge(room.id,y.id,claim.id,outcome,undefined,claim.attemptId).length);

  const retained=()=>store.setting<{notices:RuntimeNotice[]}>(deliveryHealthKey(room.id,y.id))?.notices
    .filter(n=>n.attemptId===claim.attemptId&&n.retainUntilReconciled).map(n=>n.state)??[];
  assert.deepEqual(retained(),[outcome,outcome]);
  const previous=store.rooms.leave(room.id,x.id)!;
  const current=store.rooms.join(room.id,x.id);
  assert.notEqual(current.id,previous.id);
  work(0);
  broker['roomNotices'](store.peer(y.id));
  assert.deepEqual(retained(),[]);
  const added=request('rejoined');
  assert.equal(store.rooms.deliveryFor(added,x.id)?.membershipId,current.id);
  wait();
  const next=notice(y);
  assert.ok(next&&next.message.includes(added)&&!next.message.includes(a)&&!next.message.includes(b));
});

for(const outcome of ['submitted','unknown'] as const)test('忙碌提醒结算为 '+outcome+' 后，部分撤回和新的静默段不重复旧任务',t=>{
  const {broker,store,room,x,y,claimPair,withdraw,work,period,notice,request,wait}=busyRequests(t);
  const {a,b,claim}=claimPair();
  const settled=broker.deliveryHealth.acknowledge(room.id,y.id,claim.id,outcome,undefined,claim.attemptId);
  assert.equal(settled.find(n=>n.id===claim.id)?.state,outcome);
  withdraw(a);
  work(period);
  assert.equal(notice(y),undefined,'超过同类冷却后，余项仍不重复');
  store.updatePeer(x.id,{state:'ready'});
  store.updatePeer(x.id,{state:'busy'});
  const added=request('c');
  wait();
  assert.deepEqual(store.rooms.replyDuties({owingMemberId:x.id}).map(d=>d.messageId),[b,added]);
  const next=notice(y);
  assert.ok(next&&next.message.includes(added));
  assert.ok(!next.message.includes(a)&&!next.message.includes(b));
});

test('混批领取的忙碌提醒撤销后，保留的批次锚点不能复活缓存正文，普通原件和回执仍可重放',t=>{
  const {broker,store,room,c,y,send,runtime,actor,kind,request,wait,withdraw,work}=busyRequests(t);
  assert.ok(broker['enqueueRoomNotice'](y.id,'anchor','独立通知','fixture',false,{retainUntilReconciled:true}));
  const id=request('mixed-task');
  wait();
  const ordinary=send(c,y,'ordinary');
  const receive=()=>{
    const packet=runtime.received(actor('mixed'),store.peer(y.id));
    assert.ok('room_receipt' in packet&&packet.room_receipt);
    assert.ok(packet.messages.some(m=>m.message_id===ordinary.messageId));
    return packet;
  };
  const first=receive();
  assert.ok(first.notices?.some(n=>n.notice_id==='anchor'&&n.message.includes('独立通知')&&n.message.includes(id)));
  const busy=broker.deliveryHealth.recordedForSource(room.id,y.id,'pair_anomaly').find(n=>n.kind===kind);
  assert.ok(busy?.batchId==='anchor'&&busy.attemptId);
  const settled=broker.deliveryHealth.acknowledge(room.id,y.id,busy.batchId,'submitted',undefined,busy.attemptId);
  assert.ok(settled.some(n=>n.id===busy.id));
  withdraw(id);
  work(0);

  assert.ok(broker['enqueueRoomNotice'](y.id,'later','后续通知','fixture',false));
  const replay=receive();
  assert.deepEqual(replay.room_receipt,first.room_receipt);
  assert.ok(!replay.notices?.some(n=>n.message.includes(id)));
});

test('前台只为所等成员的终止事实唤醒，旧版排队记录重算后和其他提示合并仍保留唤醒资格',t=>{
  const {store,room,c,x,y,send,refresh,delivery,pending}=setup(t);
  for(const peer of [c,y]){
    store.updatePeer(peer.id,{owner:'user'});
    store.rooms.transition(send(peer,x,peer.id,true),'contextObserved');
  }
  const issue={kind:'turn_failed',terminal:true,factKey:'failure',message:'失败',firstSeenAt:Date.now()-31000};
  const extra={kind:'hooks_restart_required',message:'恢复中'};
  refresh([extra,issue]);
  for(const peer of [c,y]){
    const notice=pending(peer)[0]!;
    assert.equal(notice.tier,4);assert.equal(notice.wakeComponentIds?.length,1);
    const id=notice.wakeComponentIds![0]!;
    delivery.updatePending(room.id,peer.id,id,'旧版',notice.scope,issue.factKey,{waitingOnFailure:undefined});
    assert.equal(pending(peer)[0]!.wake,false);
    refresh([extra,issue]);
    assert.deepEqual(pending(peer)[0]!.wakeComponentIds,[id]);
    store.updatePeer(peer.id,{state:'busy'});assert.equal(pending(peer)[0]!.wake,false);
    store.updatePeer(peer.id,{state:'ready'});
  }
  refresh([extra]);assert.equal(pending(c)[0]?.wake,false);
});

test('待发的投递提醒合并编号，已送出的提醒只在新增消息后再发',t=>{
  const {store,room,c,x,delivery,send,refresh,pending}=setup(t);
  store.setSetting('healthNoticeAdmission:'+c.id,{kinds:{['room:health:'+x.id+':delivery_unknown']:{at:0,severity:1,factKey:'delivery_unknown'}}});
  const check=()=>refresh([{kind:'delivery_unknown',message:'未确认'}]);
  const add=(id:string)=>{
    const row=send(c,x,id);store.rooms.transition(row,'unknown');t.mock.timers.tick(120000);check();return row;
  };
  const first=add('a'),notice=pending(c)[0]!;
  const second=add('b');
  assert.equal(pending(c)[0]!.id,notice.id);
  assert.ok(pending(c)[0]!.message.includes(second.messageId));
  assert.ok(delivery.prepare(room.id,c.id,notice.id,store.rooms.membership(room.id,c.id)!.id));
  delivery.outcome(room.id,c.id,notice.id,'submitted');
  t.mock.timers.tick(610000);
  store.rooms.transition(first,'contextObserved');check();assert.deepEqual(pending(c),[]);
  const third=add('c');
  assert.ok(pending(c)[0]!.message.includes(third.messageId));
  store.rooms.transition(third,'contextObserved');check();assert.deepEqual(pending(c),[]);
});

test('插件刷新只提醒当前后台本人，在安全点结束轮次，旧代次已读后不重复',t=>{
  const {store,room,x,c,y,delivery,refresh,pending}=setup(t);
  const since=Date.now(),check=()=>refresh(hookPairIssues([{code:'hooks_refresh_pending',state:'waiting_idle',message:'更新中',since}],undefined,()=>'generation'));
  t.mock.timers.tick(299999);check();assert.deepEqual(pending(x),[]);
  t.mock.timers.tick(1);check();
  const hint=pending(x)[0]!;
  assert.equal(hint.wake,false);assert.equal(hint.tier,3);assert.match(hint.message,/safe point/);
  assert.deepEqual(pending(c),[]);assert.deepEqual(pending(y),[]);
  assert.ok(delivery.prepare(room.id,x.id,hint.id,store.rooms.membership(room.id,x.id)!.id));
  delivery.outcome(room.id,x.id,hint.id,'submitted');
  refresh([]);t.mock.timers.tick(610000);check();assert.deepEqual(pending(x),[]);
});

for(const state of ['ready','offline'] as const)test(state+' 成员的原投递未结算时只有相应发件人收到自己的未确认编号，恢复后撤销',t=>{
  const {broker,store,room,c,x,y,send}=setup(t);
  const runtime=(broker as unknown as {runtimeHealth:BrokerHealthCoordinator}).runtimeHealth;
  const notice=(who:Peer)=>broker.deliveryHealth.peek(room.id,who.id,false,n=>n.kind?.endsWith(':delivery_unsettled')===true)[0];
  const a=send(c,x,'a'),b=send(y,x,'b');
  store.rooms.transition(a,'unknown');store.rooms.transition(b,'unknown');
  if(state==='offline'){
    store.updatePeer(x.id,{state});
    const facts=t.mock.method(store,'deliveryIssueFacts');
    runtime.refreshRoomNotices();
    assert.equal(facts.mock.calls.some(call=>call.arguments[1]===x.id),false,'离线且无恢复提醒时不查投递明细');
  }
  const incident=broker.managedRecovery.observe(store.peer(x.id),store.cooperationFor(x.id)!,store.endpoint(x.id));
  broker.managedRecovery.blocked(incident,Object.assign(new Error('等待回执'),{code:'delivery_unsettled'}));
  runtime.refreshRoomNotices();
  for(const [who,own,other] of [[c,a,b],[y,b,a]] as const){
    assert.ok(notice(who)?.message.includes(own.messageId));assert.ok(!notice(who)?.message.includes(other.messageId));
    assert.equal(notice(who)?.wake,false);
  }
  store.rooms.transition(a,'contextObserved');runtime.refreshRoomNotices();
  assert.equal(notice(c),undefined);assert.ok(notice(y));
});

test('巡检在发布任何告警前核对全房间的端点歧义，恢复后按现行收件人投递',t=>{
  const {broker,store,room,c,x,y,send}=setup(t);
  const runtime=(broker as unknown as {runtimeHealth:BrokerHealthCoordinator}).runtimeHealth;
  const notice=()=>broker.deliveryHealth.peek(room.id,c.id,false,n=>n.kind==='room:health:'+x.id+':delivery_unknown')[0];
  store.rooms.transition(send(c,x,'unconfirmed'),'unknown');t.mock.timers.tick(120000);
  store.saveEndpoint({...store.endpoint(y.id)!,epoch:'overlap'});
  assert.throws(()=>runtime.refreshRoomNotices(),{code:'ambiguous_endpoint'});
  assert.equal(notice(),undefined);
  store.deactivate(y.id,'overlap');runtime.refreshRoomNotices();
  assert.ok(notice());
});

test('多个成员的提醒发往同一窗口时，稳定复核只生成一次收件范围',t=>{
  const {broker,store,room,c,x,y,send}=setup(t);
  const runtime=(broker as unknown as {runtimeHealth:BrokerHealthCoordinator}).runtimeHealth;
  for(const peer of [x,y])store.rooms.transition(send(c,peer,peer.id),'unknown');
  t.mock.timers.tick(120000);
  const check=()=>runtime.recheckRoomHealthNotices(room.id,store.peer(c.id),new Set([x.id,y.id]));
  const alerts=()=>broker.deliveryHealth.recordedForSource(room.id,c.id,'pair_anomaly')
    .filter(n=>n.kind?.endsWith(':delivery_unknown')).map(n=>n.id);
  check();
  const before=alerts();
  assert.equal(before.length,2);
  const route=t.mock.method(store,'endpoint');
  check();
  assert.equal(route.mock.calls.filter(call=>call.arguments[0]===c.id).length,2,'全房间歧义预检一次，两个主体共享一次只读范围');
  assert.deepEqual(alerts(),before);
});

test('提醒从只读比较进入写锁时重新读取收件范围',t=>{
  const {broker,store,room,c,x,send}=setup(t);
  const runtime=(broker as unknown as {runtimeHealth:BrokerHealthCoordinator}).runtimeHealth;
  store.rooms.transition(send(c,x,'waiting'),'unknown');
  t.mock.timers.tick(120000);
  const next={...store.endpoint(c.id)!,epoch:'locked'};
  const transaction=store.transaction.bind(store);
  t.mock.method(store,'transaction',<T>(project:()=>T,deferred?:boolean)=>transaction(()=>{
    store.deactivate(c.id);store.saveEndpoint(next);
    return project();
  },deferred),{times:1});
  runtime.recheckRoomHealthNotices(room.id,store.peer(c.id),new Set([x.id]));
  const alert=broker.deliveryHealth.peek(room.id,c.id,false,n=>n.kind==='room:health:'+x.id+':delivery_unknown')[0];
  assert.equal(alert?.scope,roomNoticeScope(room.id,store.rooms.membership(room.id,c.id)!.id,c,next.epoch,store.bindings.current(c.id)?.epoch));
});

test('发布前一主体的提醒时收件端点切换，后一个主体立即按新端点刷新旧提醒',t=>{
  const {broker,store,room,c,x,y,send}=setup(t);
  const runtime=(broker as unknown as {runtimeHealth:BrokerHealthCoordinator}).runtimeHealth;
  for(const peer of [x,y])store.rooms.transition(send(c,peer,peer.id),'unknown');
  t.mock.timers.tick(120000);
  const check=(subjects:string[])=>runtime.recheckRoomHealthNotices(room.id,store.peer(c.id),new Set(subjects));
  const alert=()=>broker.deliveryHealth.peek(room.id,c.id,false,n=>n.kind==='room:health:'+y.id+':delivery_unknown')[0];
  check([y.id]);
  const before=alert()!;
  assert.ok(before);
  const enqueue=broker.deliveryHealth.enqueue.bind(broker.deliveryHealth);
  const next={...store.endpoint(c.id)!,epoch:'reconnected'};
  t.mock.method(broker.deliveryHealth,'enqueue',(...args:Parameters<typeof enqueue>)=>{
    const queued=enqueue(...args);
    if(args[2].kind==='room:health:'+x.id+':delivery_unknown'){
      store.deactivate(c.id);store.saveEndpoint(next);
    }
    return queued;
  });
  check([x.id,y.id]);
  const after=alert()!;
  assert.equal(after?.scope,roomNoticeScope(room.id,store.rooms.membership(room.id,c.id)!.id,c,next.epoch,store.bindings.current(c.id)?.epoch));
  assert.notEqual(after.id,before.id);
});

test('配对恢复检测到设置变化时向发件人提供不一致字段，消息结清后撤销',t=>{
  const {store,broker,c,x}=fixture(t),pair=store.pair(c.id,x.id);
  store.updatePeer(x.id,{owner:'nxbridge',state:'ready'});
  const message=store.accept(pair,c,'待送消息','profile');
  const incident=broker.managedRecovery.observe(store.peer(x.id),store.cooperationFor(x.id)!,store.endpoint(x.id));
  broker.managedRecovery.blocked(incident,Object.assign(new Error('核对失败'),{code:'restart_profile_changed',changedFields:['approvalPolicy']}));
  const runtime=(broker as unknown as {runtimeHealth:BrokerHealthCoordinator}).runtimeHealth;
  const check=()=>{
    runtime.refreshNoticeConditions(pair,'test');
    return broker.deliveryHealth.peek(pair.id,c.id,false,n=>n.kind?.endsWith(':settings_unverified')===true)[0];
  };
  const notice=check()!;
  assert.ok(notice.message.includes(message.id));assert.match(notice.message,/approvalPolicy/);assert.equal(notice.wake,false);
  store.transition(message.id,'contextObserved');assert.equal(check(),undefined);
});

test('房间巡检会撤销已停用成员的待发提醒',t=>{
  const {store,broker,room,c,x,send}=setup(t);
  const runtime=(broker as unknown as {runtimeHealth:BrokerHealthCoordinator}).runtimeHealth;
  const notice=()=>broker.deliveryHealth.peek(room.id,c.id,false,n=>n.kind==='room:health:'+x.id+':delivery_unknown')[0];
  store.rooms.transition(send(c,x,'off'),'unknown');t.mock.timers.tick(120000);
  runtime.refreshRoomNotices();assert.ok(notice());
  store.updatePeer(x.id,{enabled:false});runtime.refreshRoomNotices();assert.equal(notice(),undefined);
});

test('房间原生提交前重新核对：目标已读或退出，不再送出巡检排队的异常',t=>{
  const {store,broker,room,c,x,send}=setup(t);
  const runtime=(broker as unknown as {runtimeHealth:BrokerHealthCoordinator}).runtimeHealth;
  const notice=()=>broker.deliveryHealth.peek(room.id,c.id,false,n=>n.kind==='room:health:'+x.id+':delivery_unknown')[0];
  for(const step of ['read','leave']){
    const delivery=send(c,x,step);
    store.rooms.transition(delivery,'unknown');t.mock.timers.tick(120000);
    runtime.refreshRoomNotices();assert.ok(notice());
    if(step==='read')store.rooms.transition(delivery,'contextObserved');
    else store.rooms.leave(room.id,x.id);
    runtime.recheckRoomHealthNotices(room.id,store.peer(c.id),new Set([x.id]));
    assert.equal(notice(),undefined);
  }
});
