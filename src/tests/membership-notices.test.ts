import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import {deliveryHealthKey,noticeScope,roomNoticeScope,type RuntimeNotice} from '../broker/health/contracts.js';
import {DeliveryHealth} from '../broker/health/delivery.js';
import {HealthNoticePolicy} from '../broker/health/notice-policy.js';
import type {BrokerHealthCoordinator} from '../broker/health/coordinator.js';
import {readHealthSnapshot,updateHealthSnapshot} from '../broker/health/snapshot.js';
import {AgyAdapter} from '../hosts/agy/adapter.js';
import {claimRoomBatch,observeDetachedReceipt} from '../broker/rooms/batch-receipt.js';
import {changeNotices,settleChangedPair} from '../broker/pairing/pair-changes.js';
import {lossNotices,pairLoss} from '../broker/pairing/pair-loss.js';
import {Store} from '../storage/store.js';
import {effectReader} from '../storage/effect-scope.js';
import {fixture} from './support/broker-fixture.js';
import {registration} from './support/registration.js';
import {temporaryDirectory} from './support/temporary.js';

function claudeWindow(configHome:string,session:string,procStart:string){
  const input=registration('claude',session,{contextStart:true});
  Object.assign(input.endpoint,{configHome,procStart,epoch:session+':'+procStart});
  return input;
}

test('等待原生提交时新事实到达，明确未写出仍可退还旧准入，不丢正文',t=>{
  const {broker,store,c,x}=fixture(t),health=broker.deliveryHealth,pair=store.pair(c.id,x.id);
  const enqueue=(id:string)=>health.enqueue(pair.id,c.id,{id,message:id,kind:id,tier:3,state:'pending'});
  enqueue('首条');
  const first=health.prepare(pair.id,c.id,'首条')!;
  enqueue('后续');
  health.acknowledge(pair.id,c.id,first.id,'pending',undefined,first.attemptId);
  const next=health.prepare(pair.id,c.id,'后续')!;
  assert.equal(next.message,'后续\n首条');
  assert.notEqual(next.attemptId,first.attemptId);
  health.acknowledge(pair.id,c.id,next.id,'pending',undefined,next.attemptId);
  health.cancel(pair.id,c.id,'首条');
  const retry=health.prepare(pair.id,c.id,next.id)!;
  assert.equal(retry.message,'后续');
  assert.equal(health.submissionCurrent(pair.id,c.id,retry.id,retry.attemptId,'replay'),true,'退还后单独重领不沿用旧批次大小');
});

test('合并通知的非锚点分量结清并清理后，原批次可以续跑但不能重放旧正文',t=>{
  const {broker,store,c,x}=fixture(t),health=broker.deliveryHealth,pair=store.pair(c.id,x.id);
  const enqueue=(id:string)=>health.enqueue(pair.id,c.id,{id,message:id,kind:id,tier:3,state:'pending',retainUntilReconciled:true});
  enqueue('仍有效');enqueue('待结清');
  const batch=health.prepare(pair.id,c.id,'仍有效')!;
  assert.deepEqual(batch.componentIds,['仍有效','待结清']);
  health.acknowledge(pair.id,c.id,batch.id,'submitted',undefined,batch.attemptId);
  const current=(phase:'replay'|'continue')=>health.submissionCurrent(pair.id,c.id,batch.id,batch.attemptId,phase);
  assert.equal(current('replay'),true);
  health.reconcileNotice(pair.id,c.id,'待结清');
  enqueue('新事实');
  assert.equal(health.noticeState(pair.id,c.id,'待结清'),undefined);
  assert.equal(current('replay'),false);
  assert.equal(current('continue'),true);
});

test('领取后仅锚点的条件消失，明确未发只退回其余分量，旧回执不能影响新批次',t=>{
  const {broker,store,c,x}=fixture(t),health=broker.deliveryHealth,pair=store.pair(c.id,x.id);
  for(const id of ['已撤销','仍有效'])health.enqueue(pair.id,c.id,{id,message:id,kind:id,tier:3,state:'pending',retainUntilReconciled:true});
  const claim=health.prepare(pair.id,c.id,'已撤销')!;
  health.resolveRetainedWhere(pair.id,c.id,n=>n.id===claim.id);
  assert.equal(health.noticeState(pair.id,c.id,claim.id),'unknown');
  assert.equal(health.submissionCurrent(pair.id,c.id,claim.id,claim.attemptId),false);
  const returned=health.acknowledge(pair.id,c.id,claim.id,'pending',undefined,claim.attemptId);
  assert.deepEqual(returned.map(n=>n.id),['仍有效']);
  assert.equal(health.noticeState(pair.id,c.id,claim.id),'denied');
  const next=health.prepare(pair.id,c.id,'仍有效')!;
  assert.equal(next.message,'仍有效');
  assert.deepEqual(health.acknowledge(pair.id,c.id,claim.id,'submitted',undefined,claim.attemptId),[]);
  assert.ok(health.submissionCurrent(pair.id,c.id,next.id,next.attemptId));
});

test('一批中一位主体重入，写前必须撤下旧正文，另一位主体仍可重新准入',t=>{
  const {broker,store,c,x}=fixture(t),health=broker.deliveryHealth,other=store.register(registration('codex','other'));
  const room=store.rooms.create([c.id,x.id,other.id]);
  for(const peer of [c,other])health.enqueue(room.id,x.id,{subjectId:peer.id,id:peer.id,kind:'room:member_facts',tier:4,wake:true,
    message:peer.name,state:'pending',consumesNoticeCredit:false});
  const first=health.prepare(room.id,x.id,c.id)!;
  assert.deepEqual(first.componentIds,[c.id,other.id]);
  assert.equal(health.submissionCurrent(room.id,x.id,c.id,first.attemptId),true);
  store.rooms.leave(room.id,c.id);store.rooms.join(room.id,c.id);
  assert.equal(health.submissionCurrent(room.id,x.id,c.id,first.attemptId),false);
  assert.equal(health.recordedCanWake(room.id,x.id,c.id,undefined,first.attemptId),true,'仍有已准入且有效的另一分量');
  const current=health.acknowledge(room.id,x.id,c.id,'pending',undefined,first.attemptId);
  assert.deepEqual(current.map(n=>n.id),[other.id]);
  assert.equal(health.noticeState(room.id,x.id,c.id),'denied');
  const retry=health.prepare(room.id,x.id,other.id)!;
  assert.equal(retry.message,other.name);
  assert.notEqual(retry.attemptId,first.attemptId);
  assert.deepEqual(health.acknowledge(room.id,x.id,c.id,'submitted',undefined,first.attemptId),[]);
  assert.equal(health.noticeState(room.id,x.id,other.id),'unknown');
  assert.equal(health.acknowledge(room.id,x.id,other.id,'submitted',undefined,retry.attemptId).length,1);
});

test('同一配对的权限结果只跟随原收件人资格，升房或目标换会话后失效',t=>{
  const {broker,store,c,x}=fixture(t),health=broker.deliveryHealth,pair=store.pair(c.id,x.id);
  const enqueue=(id:string)=>health.enqueue(pair.id,c.id,{id,subjectId:x.id,source:'takeover_permission_result',
    message:id,tier:3,state:'pending'});
  const pending=()=>health.peek(pair.id,c.id).map(n=>n.id);
  enqueue('原结果');
  store.updatePeer(c.id,{sessionId:'new-recipient'});
  assert.deepEqual(pending(),['原结果']);
  store.updatePeer(x.id,{sessionId:'new-target'});
  assert.deepEqual(pending(),[]);
  enqueue('配对结果');
  assert.deepEqual(pending(),['配对结果']);
  store.rooms.adoptPair(pair.id,store.rooms.room(pair.id)!.revision);
  assert.deepEqual(pending(),[]);
  enqueue('房间结果');
  assert.deepEqual(pending(),['房间结果']);
  store.updatePeer(c.id,{sessionId:'room-recipient'});
  assert.deepEqual(pending(),[]);
});

test('配对原位升级后，旧提醒失效，旧成功只结算原批次',t=>{
  const {broker,store,c,x}=fixture(t),health=broker.deliveryHealth,pair=store.pair(c.id,x.id);
  const third=store.register(registration('codex','新成员'));
  const enqueue=(id:string)=>health.enqueue(pair.id,c.id,{id,kind:'explicit_recovery',tier:4,message:id,state:'pending'});
  enqueue('受理');const sent=health.prepare(pair.id,c.id,'受理')!;
  enqueue('未发送');store.rooms.join(pair.id,third.id);
  assert.equal(health.hasPending(pair.id,c.id),false);
  assert.equal(health.pendingNoticeReceipts(pair.id,c.id).size,0);
  assert.equal(health.recordedCanWake(pair.id,c.id,sent.id),false);
  assert.deepEqual(health.acknowledge(pair.id,c.id,sent.id,'submitted',undefined,sent.attemptId),[]);
  assert.equal(health.noticeState(pair.id,c.id,sent.id),'submitted');
  assert.equal(health.noticeState(pair.id,c.id,'未发送'),'denied');
});

test('同一会话重入后，纯通知批次的旧原生历史只确认一次，不唤醒新资格',t=>{
  const {broker,store,c,x}=fixture(t),health=broker.deliveryHealth,room=store.rooms.create([c.id,x.id]);
  const id='通知',endpoint=store.endpoint(x.id)!,token={id:'原批次',anchor:id};
  health.enqueue(room.id,x.id,{id,subjectId:c.id,message:'旧资格提醒',kind:'room:delivery_terminal',tier:4,state:'pending'});
  const prepared=health.prepare(room.id,x.id,id)!;
  assert.ok(prepared.attemptId);
  claimRoomBatch(store,{membershipId:store.cooperationFor(x.id)!.membershipId!,transport:'codex',
    sessionId:x.sessionId!,epoch:endpoint.epoch,noticeAttempts:{[id]:prepared.attemptId}},[],token,[id]);
  store.rooms.leave(room.id,x.id);store.rooms.join(room.id,x.id);
  health.acknowledge(room.id,x.id,id,'unknown',undefined,prepared.attemptId);
  store.maintain({historyMaxAgeMs:10000});
  assert.ok(store.setting('roomBatch:'+id));
  let acknowledgments=0;
  const receipt=(key:string)=>observeDetachedReceipt(store,x,{messageId:id,turnId:'原轮次',itemId:id,roomReceipt:{...token,id:key}},
    {sessionId:x.sessionId!,durable:true},'旧记录',undefined,(group,notice,attempt)=>{
      acknowledgments++;
      assert.deepEqual(health.acknowledge(group,x.id,notice,'submitted',undefined,attempt),[]);
    });
  receipt('错误令牌');
  assert.equal(health.noticeState(room.id,x.id,id),'unknown');
  assert.equal(health.currentNoticeState(room.id,x.id,id),undefined);
  receipt(token.id);receipt(token.id);
  assert.equal(acknowledgments,1);
  assert.equal(health.noticeState(room.id,x.id,id),'submitted');
  assert.equal(health.recordedCanWake(room.id,x.id,id),false);
});

test('升级重开旧通知账本，仅重领未准入的正文，旧批次只能由原回执结清',async t=>{
  const temp=temporaryDirectory(),file=path.join(temp.directory,'nxbridge.db');
  let store=new Store(file);
  t.after(async()=>{store.close();await temp.cleanup();});
  const c=store.register(registration('claude','c')),x=store.register(registration('codex','x'));
  const room=store.rooms.create([c.id,x.id]),key=deliveryHealthKey(room.id,x.id);

  const scope=JSON.stringify([room.id,store.cooperationFor(x.id)!.membershipId,x.id,x.sessionId,store.endpoint(x.id)?.epoch,store.bindings.current(x.id)?.epoch]);
  const now=Date.now(),base={tier:3,wake:false,scope,consumesNoticeCredit:false};
  const answer={...base,id:'question-result:q',factKey:'question-result:q',kind:'room:question_result',state:'pending',message:'原问题答复'};
  const joinedId='member-joined:'+store.cooperationFor(c.id)!.membershipId;
  const joined={...base,id:joinedId,factKey:joinedId,kind:'room:member_joined',state:'sending',claimedAt:now,message:'原成员加入'};
  const admitted={...answer,id:'question-result:old',factKey:'question-result:old',state:'unknown',admitted:true,batchId:'question-result:old',
    message:'已经准入',claimedAt:now,completionRetry:{edge:'[null,"initial"]',offers:1,at:now}};
  store.setSetting(key,{id:'原事件',checkedAt:now,reasons:[],active:false,notices:[answer,joined,admitted]});
  store.close();store=Store.openBroker(file);
  const health=new DeliveryHealth(store),before=store.rawSetting(key);
  assert.deepEqual(health.peek(room.id,x.id)[0]?.componentIds,[answer.id]);
  assert.equal(store.rawSetting(key),before);
  await health.reconcileAtStartup(store,store.interruptedDeliverySnapshot());
  const prepared=health.prepare(room.id,x.id,answer.id,scope)!;
  assert.equal(prepared.message,'原问题答复\n原成员加入');
  assert.equal(health.submissionCurrent(room.id,x.id,answer.id,prepared.attemptId),true);
  assert.deepEqual(health.acknowledge(room.id,x.id,answer.id,'submitted',undefined,prepared.attemptId).map(n=>n.id),[answer.id,joined.id]);
  assert.deepEqual(health.acknowledge(room.id,x.id,admitted.id,'pending'),[]);
  assert.equal(health.noticeState(room.id,x.id,admitted.id),'unknown');
  assert.deepEqual(health.acknowledge(room.id,x.id,admitted.id,'submitted'),[]);
  assert.equal(health.noticeState(room.id,x.id,admitted.id),'submitted');
  assert.equal(health.hasPending(room.id,x.id),false);
});

test('房间旧配对契约提醒不占待发队列，已领取的草稿也不能夹带进同一主体的新通知',t=>{
  const {store,broker,c,x}=fixture(t),health=new DeliveryHealth(store),room=store.rooms.create([c.id,x.id]);
  const scope=broker['roomNoticeScope'](store.updatePeer(c.id,{owner:'nxbridge'})),key=deliveryHealthKey(room.id,c.id);
  const prefix='room:health:'+x.id+':',effect=effectReader(store,room.id,c.id).capture(x.id);
  const old:RuntimeNotice={id:'group-health:old',source:'pair_anomaly',subjectId:x.id,scope,state:'pending',
    kind:prefix+'contract_inactive',tier:3,message:'旧配对契约建议'};
  const leased:RuntimeNotice={...old,id:'group-health:leased',effect,state:'sending',claimedAt:Date.now()-61000,tier:4,wake:true};

  store.setSetting(key,{notices:[old,leased]});
  const before=store.rawSetting(key);
  assert.equal(health.hasPending(room.id,c.id),false);
  assert.deepEqual(health.peek(room.id,c.id),[]);
  assert.equal(health.get(room.id,c.id,old.id),undefined);
  assert.equal(health.recordedCanWake(room.id,c.id,leased.id),false);
  assert.equal(store.rawSetting(key),before);
  const valid={...old,id:'group-health:valid',effect,kind:prefix+'delivery_unknown',message:'投递待确认'};
  store.setSetting(key,{notices:[old,leased,valid]});
  const claim=health.prepare(room.id,c.id,valid.id,scope);
  assert.deepEqual(claim?.componentIds,[valid.id]);
  assert.equal(claim?.message,valid.message);
  assert.equal(claim?.wake,false);
});

for(const mixed of [false,true])test('房间缓存的旧配对契约建议不能提交或重放，原回执和额度仍保留：'+(mixed?'混批':'单条'),t=>{
  const {store,broker,c,x}=fixture(t),health=new DeliveryHealth(store),room=store.rooms.create([c.id,x.id]);
  const scope=broker['roomNoticeScope'](store.updatePeer(c.id,{owner:'nxbridge'})),key=deliveryHealthKey(room.id,c.id);
  const prefix='room:health:'+x.id+':',effect=effectReader(store,room.id,c.id).capture(x.id);
  const batchId=mixed?'group-health:valid':'group-health:old',attemptId='原尝试',claimedAt=Date.now(),creditKey='healthNoticeAdmission:'+c.id;
  const old:RuntimeNotice={id:'group-health:old',source:'pair_anomaly',subjectId:x.id,scope,effect,state:'unknown',admitted:true,
    batchId,attemptId,claimedAt,submissionOpen:true,kind:prefix+'contract_inactive',tier:4,wake:true,message:'旧配对契约建议'};
  const notices:RuntimeNotice[]=mixed?[{...old,id:batchId,batchSize:2,kind:prefix+'delivery_unknown',tier:3,wake:false,message:'投递待确认'},old]:[old];
  new HealthNoticePolicy(store).claim(c.id,attemptId,notices,claimedAt);
  store.setSetting(key,{notices});
  const before=store.rawSetting(key),credit=store.rawSetting(creditKey);
  const current=(phase:'submit'|'replay'|'continue')=>health.submissionCurrent(room.id,c.id,batchId,attemptId,phase);
  assert.equal(current('submit'),false);
  assert.equal(current('replay'),false);
  assert.equal(current('continue'),mixed,'只能为仍有效的其他分量续跑');
  assert.equal(health.recordedCanWake(room.id,c.id,batchId,undefined,attemptId),false);
  assert.equal(health.pendingNoticeReceipts(room.id,c.id).get(batchId),claimedAt);
  assert.equal(store.rawSetting(key),before);
  assert.equal(store.rawSetting(creditKey),credit);

  store.setSetting(key,{notices:notices.map(notice=>({...notice,submissionOpen:false}))});
  assert.deepEqual(health.noticeProof(room.id,c.id,batchId,attemptId)?.components,notices.map(notice=>notice.id));
  assert.equal(current('replay'),false);
  health.acknowledge(room.id,c.id,batchId,'submitted',undefined,attemptId);
  assert.equal(health.noticeState(room.id,c.id,old.id),'submitted');
  assert.equal(current('replay'),false);
});

test('旧版房间通知按原主体恢复，换资格不能把旧故障、恢复或权限结果挂到收件人名下',t=>{
  const store=new Store(':memory:'),health=new DeliveryHealth(store);
  t.after(()=>store.close());
  const c=store.register(registration('claude','c')),x=store.register(registration('codex','x')),room=store.rooms.create([c.id,x.id]);
  const key=deliveryHealthKey(room.id,c.id),seat=store.cooperationFor(x.id)!.membershipId!;
  const scope=roomNoticeScope(room.id,store.cooperationFor(c.id)!.membershipId,c,store.endpoint(c.id)?.epoch,store.bindings.current(c.id)?.epoch);
  const subjectSession={id:x.id,sessionId:x.sessionId},base={scope,tier:3,state:'pending',message:'原主体提醒'};
  const notices=[
    {...base,id:'recovery',kind:'room:managed_recovery:'+x.id,source:'managed_recovery',incidentId:'incident'},
    {...base,id:'recycle',kind:'room:codex_recycle_held:'+x.id,source:'managed_recovery',incidentId:'incident'},
    {...base,id:'legacy-takeover:'+x.id,kind:'room:legacy_takeover:'+x.id,source:'pair_anomaly',factKey:JSON.stringify([x.id,x.sessionId])},
    {...base,id:'group-health:failed',kind:'room:health:'+x.id+':turn_failed',source:'pair_anomaly',subjectSession},
    {...base,id:'takeover-permission:change:restored:1:'+store.cooperationFor(c.id)!.membershipId,
      kind:'room:takeover_permission_result',source:'takeover_permission_result',subjectSession},
  ];
  const late={...base,id:'question-late:q',kind:'room:question_result',message:'用户迟答'};
  store.setSetting(key,{notices:[...notices,late]});
  const first=store.rawSetting(key);
  for(const notice of notices)assert.equal(health.get(room.id,c.id,notice.id)?.effect?.subjectId,x.id,'首次资格无需补充记录');
  assert.equal(store.rawSetting(key),first);
  const evidence=(membershipId:string)=>{
    store.setSetting('managedRecovery:'+x.id,{id:'incident',peerId:x.id,pairId:room.id,sessionId:x.sessionId,membershipId});
    store.setSetting('groupHealthFacts:'+x.id,{groupId:room.id,scope:JSON.stringify([room.id,membershipId,x.sessionId,store.bindings.current(x.id)?.epoch]),
      notices:[{id:'group-health:failed',target:c.id,scope}]});
    store.setSetting('takeoverPermission:'+x.id,{sessionId:x.sessionId,choice:{id:'change',state:'restored',requestMembership:membershipId}});
  };
  store.rooms.leave(room.id,x.id);const next=store.rooms.join(room.id,x.id);
  evidence(seat);
  assert.deepEqual(health.peek(room.id,c.id)[0]?.componentIds,[late.id]);
  health.restartNotices(room.id,c.id);
  for(const notice of notices)assert.equal(health.noticeState(room.id,c.id,notice.id),'denied');
  const prepared=health.prepare(room.id,c.id,late.id,scope)!;
  assert.equal(prepared.message,late.message);
  assert.equal(health.acknowledge(room.id,c.id,late.id,'submitted',undefined,prepared.attemptId).length,1);

  evidence(next.id);
  store.setSetting(key,{notices});
  health.restartNotices(room.id,c.id);
  assert.deepEqual(notices.filter(n=>health.get(room.id,c.id,n.id)).map(n=>n.id),['recovery','recycle','group-health:failed',notices.at(-1)!.id]);
});

test('启动时先结算问题，旧房间草稿按原资格保留，读取和入队都不抢占旧预留',t=>{
  const {broker,store,c,x}=fixture(t),health=broker.deliveryHealth;
  broker.adapters.agy=new AgyAdapter(broker.home,{},async()=>assert.fail('测试不启动原生模型'));
  broker.installRoomSupport();
  t.mock.method(broker,'pump',async()=>{});
  const room=store.rooms.create([c.id,x.id]),key=deliveryHealthKey(room.id,x.id);
  const scope=roomNoticeScope(room.id,store.cooperationFor(x.id)!.membershipId,x,store.endpoint(x.id)?.epoch);
  const old={id:'旧答复',scope,kind:'room:question_result',message:'原答复',state:'pending'};
  const joined={...old,id:'member-joined:'+store.cooperationFor(c.id)!.membershipId,kind:'room:member_joined',
    message:'原加入事实',state:'sending',claimedAt:Date.now()};
  store.setSetting(key,{notices:[old,joined,{...old,id:'过期',scope:'旧资格'}]});
  const before=store.rawSetting(key);
  assert.deepEqual(health.peek(room.id,x.id).map(n=>n.id),[old.id]);
  assert.equal(health.get(room.id,x.id,joined.id)?.effect?.subjectId,c.id);
  assert.equal(store.rawSetting(key),before);
  store.saveQuestion({id:'到期',pairId:room.id,from:x.id,to:x.id,userOnly:true,format:'codex',actorKey:'提问',
    status:'pending',createdAt:Date.now()-2000,expiresAt:Date.now()-1,messageId:'',items:[],original:[]});
  broker.questions.sweep();
  const saved=store.setting<{notices:RuntimeNotice[]}>(key)!.notices;
  assert.deepEqual(saved.map(n=>n.id),[old.id,joined.id,'question-result:到期']);
  assert.ok(saved.every(n=>n.effect));
  assert.equal(saved[1]!.state,'sending');
  store.rooms.setPaused(room.id,true);
  health.restartNotices(room.id,x.id);
  assert.deepEqual(health.peek(room.id,x.id),[]);
  store.updatePeer(x.id,{enabled:false});store.rooms.setPaused(room.id,false);
  assert.deepEqual(health.peek(room.id,x.id),[]);
  store.updatePeer(x.id,{enabled:true});
  assert.deepEqual(health.peek(room.id,x.id)[0]?.componentIds,saved.map(n=>n.id));
});

test('旧版房间答复和加入事实按资格恢复，原主体重连后仍有效，重入后撤销',t=>{
  const {broker,store,c,x}=fixture(t),health=broker.deliveryHealth,room=store.rooms.create([c.id,x.id]);
  const seat=store.cooperationFor(c.id)!.membershipId!,key=deliveryHealthKey(room.id,x.id);
  const scope=roomNoticeScope(room.id,store.cooperationFor(x.id)!.membershipId,x,store.endpoint(x.id)?.epoch,store.bindings.current(x.id)?.epoch);
  const notice={id:'answer',state:'pending',message:'旧版回答',kind:'room:question_result',scope,consumesNoticeCredit:false};
  const joined={...notice,id:'member-joined:'+seat,message:'成员加入',kind:'room:member_joined',state:'sending'};
  store.setSetting(key,{notices:[notice,joined,{...notice,id:'stale',scope:'旧代'}]});
  health.restartNotices(room.id,x.id);health.restartNotices(room.id,x.id);
  assert.equal(health.noticeState(room.id,x.id,'stale'),'denied');
  assert.equal(health.get(room.id,x.id,'answer')?.message,notice.message);
  assert.equal(health.get(room.id,x.id,joined.id)?.state,'pending');
  store.saveEndpoint({...store.endpoint(c.id)!,runtimeId:'new-host'});
  assert.equal(health.get(room.id,x.id,joined.id)?.message,joined.message);
  store.rooms.leave(room.id,c.id);store.rooms.join(room.id,c.id);
  assert.equal(health.noticeState(room.id,x.id,joined.id),'denied');
  assert.equal(health.noticeState(room.id,x.id,notice.id),'pending');
});

test('房间主体退出窗口后暂留事实，连续会话可接续，进程故障和旧收件窗口仍失效',t=>{
  const {broker,store,c,x}=fixture(t),health=broker.deliveryHealth,room=store.rooms.create([c.id,x.id]);
  const original=store.bindings.current(c.id)!,seat=store.cooperationFor(c.id)!.membershipId;
  const scope=roomNoticeScope(room.id,store.cooperationFor(x.id)!.membershipId,x,store.endpoint(x.id)?.epoch);
  const joined:RuntimeNotice={id:'member-joined:'+seat,subjectId:c.id,scope,state:'pending',kind:'room:member_joined',message:'加入事实'};
  health.enqueue(room.id,x.id,joined);
  health.enqueue(room.id,x.id,{...joined,id:'故障',kind:'room:health:runtime'});
  health.enqueue(room.id,c.id,{id:'答复',kind:'room:question_result',state:'pending',message:'只交给原窗口'});
  store.deactivate(c.id);store.bindings.save({...original,active:false});
  health.restartNotices(room.id,x.id);
  assert.equal(health.noticeState(room.id,x.id,joined.id),'pending');
  assert.equal(health.prepare(room.id,x.id,joined.id,scope),undefined);
  assert.equal(health.noticeState(room.id,x.id,'故障'),'denied');
  store.adopt(c.id,claudeWindow(broker.home,c.sessionId!,'重启'));
  assert.notEqual(store.bindings.current(c.id)?.epoch,original.epoch);
  assert.equal(health.noticeState(room.id,c.id,'答复'),'denied');
  health.enqueue(room.id,x.id,{...joined,message:'重复事实'});
  store.updatePeer(c.id,{enabled:false});
  assert.deepEqual(health.peek(room.id,x.id),[]);
  store.updatePeer(c.id,{enabled:true});
  const prepared=health.prepare(room.id,x.id,joined.id,scope)!;
  assert.equal(prepared.message,joined.message);
  store.rooms.leave(room.id,c.id);store.rooms.join(room.id,c.id);
  assert.equal(health.submissionCurrent(room.id,x.id,joined.id,prepared.attemptId),false);
});

test('配对主体换窗沿用连续会话和准入记录，切走再切回或缺少历史时拒绝',async t=>{
  const temp=temporaryDirectory(),home=temp.directory,store=new Store(path.join(home,'nxbridge.db'));
  t.after(async()=>{store.close();await temp.cleanup();});
  const c=store.register(claudeWindow(home,'甲','原窗口')),x=store.register(registration('codex','x'));
  const pair=store.pair(c.id,x.id),health=new DeliveryHealth(store);
  const result:RuntimeNotice={id:'原结果',source:'takeover_permission_result',factKey:'执行结果',
    subjectSession:{id:c.id,sessionId:c.sessionId!},message:'结果',state:'pending'};
  health.enqueue(pair.id,x.id,result);
  const first=health.prepare(pair.id,x.id,result.id)!;
  health.acknowledge(pair.id,x.id,first.id,'submitted',undefined,first.attemptId);
  const choice:RuntimeNotice={id:'选择',source:'takeover_permission_change',recipientSessionId:x.sessionId!,
    subjectSession:result.subjectSession,message:'选择',state:'pending'};
  health.enqueue(pair.id,x.id,choice);
  store.adopt(c.id,claudeWindow(home,'甲','新窗口'));
  health.enqueue(pair.id,x.id,{...result,id:'重复结果'});
  assert.equal(health.noticeState(pair.id,x.id,'重复结果'),undefined);
  const pending=()=>updateHealthSnapshot(home,'codex','x',undefined,view=>view.peek(pair.id,x.id).map(n=>n.id));
  assert.deepEqual(pending(),[choice.id]);
  store.register(claudeWindow(home,'乙','新窗口'));store.register(claudeWindow(home,'甲','新窗口'));
  assert.equal(health.noticeState(pair.id,x.id,choice.id),'denied');
  const current=store.bindings.current(c.id)!;
  store.bindings.save({...current,epoch:'无沿袭记录'});
  health.enqueue(pair.id,x.id,{...choice,id:'缺证'});
  store.adopt(c.id,claudeWindow(home,'甲','再次重启'));
  assert.equal(health.noticeState(pair.id,x.id,'缺证'),'denied');
  assert.deepEqual(pending(),[]);
});

test('旧配对未记录作用域的权限选择必须同时匹配原双方会话',t=>{
  const {broker,store,c,x}=fixture(t),health=broker.deliveryHealth,pair=store.pair(c.id,x.id);
  const notice={id:'old',state:'pending',message:'保留选择',source:'takeover_permission_change',
    recipientSessionId:c.sessionId,subjectSession:{id:x.id,sessionId:x.sessionId}};
  store.setSetting(deliveryHealthKey(pair.id,c.id),{notices:[notice,{...notice,id:'stale',recipientSessionId:'前一会话'}]});
  health.restartNotices(pair.id,c.id);
  assert.equal(health.get(pair.id,c.id,notice.id)?.message,notice.message);
  assert.equal(health.noticeState(pair.id,c.id,'stale'),'denied');
});

test('跨过历史期只清理已关闭提交的未知回执，不让后来的提醒延长原批次寿命',t=>{
  const {broker,store,c,x}=fixture(t),health=broker.deliveryHealth,room=store.rooms.create([c.id,x.id]);
  const id='old',token={id:'original',anchor:id},seat=store.cooperationFor(x.id)!.membershipId!;
  health.enqueue(room.id,x.id,{id,message:id,kind:'room:delivery_terminal',tier:4,state:'pending',consumesNoticeCredit:false});
  const attempt=health.prepare(room.id,x.id,id)!.attemptId!;
  claimRoomBatch(store,{membershipId:seat,transport:'claude',sessionId:x.sessionId!,epoch:'e',noticeAttempts:{[id]:attempt}},[],token,[id]);
  health.acknowledge(room.id,x.id,id,'unknown',undefined,attempt);
  health.enqueue(room.id,x.id,{id:'new',message:'新提醒',kind:'room:member_joined',state:'pending'});
  store.maintain({historyMaxAgeMs:1000},Date.now()+2000);
  assert.equal(health.noticeState(room.id,x.id,id),undefined);
  assert.equal(store.setting('roomBatch:'+id),undefined);
  assert.equal(store.setting('roomReceipt:'+token.id),undefined);
  assert.equal(health.get(room.id,x.id,'new')?.message,'新提醒');
});

test('新配对结束时不会被上一次配对的解除提醒遮住',t=>{
  const {store,c,x}=fixture(t),pair=store.pair(c.id,x.id);
  store.unpair(pair.id);settleChangedPair(store,pair);
  const next=store.pair(c.id,store.register(registration('codex','new')).id);
  store.unpair(next.id,{reason:'window_exit'});
  assert.deepEqual(changeNotices(store,c,{admit:false}),[]);
  assert.equal(pairLoss(store,c)?.pair_id,next.id);
});

test('配对解除和丢失提醒不进入新房间，也不在离房后复活',t=>{
  const {store,c,x}=fixture(t),pair=store.pair(c.id,x.id);
  settleChangedPair(store,pair);store.unpair(pair.id,{reason:'window_exit'});
  assert.equal(changeNotices(store,c,{admit:false}).length,1);
  assert.ok(pairLoss(store,c));
  const room=store.rooms.create([c.id,x.id]);
  assert.deepEqual(changeNotices(store,c,{admit:false}),[]);
  assert.equal(pairLoss(store,c),undefined);
  store.rooms.leave(room.id,c.id);
  assert.deepEqual(changeNotices(store,c,{admit:false}),[]);
  assert.equal(pairLoss(store,c),undefined);
});

test('端点冲突不阻断解除和另一端的通知，冲突消失也不补授原窗口资格',async t=>{
  const temp=temporaryDirectory(),home=temp.directory,store=new Store(path.join(home,'nxbridge.db'));
  t.after(async()=>{store.close();await temp.cleanup();});
  const c=store.register(registration('claude','c')),x=store.register(registration('codex','x')),pair=store.pair(c.id,x.id);
  const first=store.endpoint(x.id)!,second={...first,epoch:'另一端点',seenAt:first.seenAt+1};
  store.saveEndpoint(second);
  assert.throws(()=>store.endpoint(x.id),{code:'ambiguous_endpoint'});
  store.transaction(()=>{settleChangedPair(store,pair);store.unpair(pair.id,{reason:'window_exit'});});
  assert.equal(store.pairById(pair.id)?.archived,true);
  assert.equal(changeNotices(store,c,{admit:false}).length,1);
  assert.equal(lossNotices(store,c,pairLoss(store,c)!,{admit:false}).length,1);
  const check=()=>{
    const loss=pairLoss(store,x)!;
    assert.equal(loss.pair_id,pair.id);
    assert.deepEqual(changeNotices(store,x),[]);
    assert.deepEqual(lossNotices(store,x,loss),[]);
    assert.equal(readHealthSnapshot(home,'codex',x.sessionId!),undefined);
  };
  check();
  store.deactivate(x.id,second.epoch);check();
  store.deactivate(x.id,first.epoch);check();
  store.saveEndpoint(second);check();
  store.restorePair(pair.id);
  assert.equal(store.pairFor(x.id)?.id,pair.id);
});

test('独立钩子与协调器都不能将有冲突的端点当作离线主体',async t=>{
  const temp=temporaryDirectory(),home=temp.directory,store=new Store(path.join(home,'nxbridge.db'));
  t.after(async()=>{store.close();await temp.cleanup();});
  const c=store.register(registration('claude','c')),x=store.register(registration('codex','x')),pair=store.pair(c.id,x.id);
  const endpoint=store.endpoint(c.id)!,health=new DeliveryHealth(store),id='离线提示';
  store.deactivate(c.id);
  health.enqueue(pair.id,x.id,{id,kind:'explicit_recovery',message:'仅供原资格',state:'pending'});
  const pending=()=>updateHealthSnapshot(home,'codex',x.sessionId!,undefined,view=>view.peek(pair.id,x.id).map(n=>n.id));
  assert.deepEqual(pending(),[id]);
  store.saveEndpoint(endpoint);store.saveEndpoint({...endpoint,epoch:'另一端点'});
  assert.deepEqual(pending(),[]);
  assert.deepEqual(health.peek(pair.id,x.id),[]);
});

test('事后出现端点冲突时暂缓旧通知和替换失败提醒，只允许原窗口继续领取',async t=>{
  const {store,broker,c,x}=fixture(t),pair=store.pair(c.id,x.id),endpoint=store.endpoint(x.id)!;
  store.unpair(pair.id,{reason:'session_deleted'});
  const loss=pairLoss(store,x)!;
  store.saveEndpoint({...endpoint,epoch:'另一端点'});
  assert.deepEqual(lossNotices(store,x,loss),[]);
  const runtime=(broker as unknown as {runtimeHealth:BrokerHealthCoordinator}).runtimeHealth;
  await runtime.notifyDeletedReplacementFailure(x,loss);
  store.deactivate(x.id,'另一端点');
  assert.equal(lossNotices(store,x,loss).length,1);
});

test('独立 SQLite 钩子先于启动迁移观察或准入旧配对，只为有效草稿补证',async t=>{
  const temp=temporaryDirectory(),home=temp.directory,store=new Store(path.join(home,'nxbridge.db'));
  t.after(async()=>{store.close();await temp.cleanup();});
  const c=store.register(registration('claude','c')),x=store.register(registration('codex','x')),pair=store.pair(c.id,x.id);
  const key=deliveryHealthKey(pair.id,x.id),scope=noticeScope(pair,x,c);
  const old={id:'未领取',message:'原答复',kind:'room:question_result',state:'pending',scope,consumesNoticeCredit:false};
  for(const observe of [false,true]){
    store.setSetting(key,{active:true,id:'旧故障',checkedAt:0,notices:[old,{...old,id:'失效',scope:'旧窗口'},
      {...old,id:'未知',state:'unknown',admitted:true,batchId:'未知'},{...old,id:'拒绝',state:'denied'},
      {...old,id:'已提交',state:'submitted',admitted:true}]});
    const prepared=updateHealthSnapshot(home,'codex','x',undefined,(view,current)=>{
      if(observe)view.observe(pair,x,c,current.counts,{state:'reachable',checked_at:Date.now(),reasons:[]},true,current.scope);
      return view.prepare(pair.id,x.id,old.id,current.scope);
    });
    assert.deepEqual(prepared?.componentIds,[old.id]);
    const saved=store.setting<{notices:RuntimeNotice[]}>(key)!.notices;
    assert.deepEqual(saved.map(n=>n.state),['unknown','denied','unknown','denied','submitted']);
    assert.deepEqual(saved.filter(n=>n.effect).map(n=>n.id),[old.id]);
  }
});

test('独立 SQLite 钩子只能结算自己的领取，换原生代次后不能再次准入',async t=>{
  const temp=temporaryDirectory(),home=temp.directory,store=new Store(path.join(home,'nxbridge.db'));
  t.after(async()=>{store.close();await temp.cleanup();});
  const c=store.register(registration('claude','c')),x=store.register(registration('codex','x')),pair=store.pair(c.id,x.id);
  const id='消息',health=new DeliveryHealth(store);
  const read=<T>(fn:(snapshot:DeliveryHealth)=>T)=>updateHealthSnapshot(home,'codex','x',undefined,fn);
  health.enqueue(pair.id,x.id,{id,kind:'explicit_recovery',message:'准备重试',state:'pending'});
  assert.deepEqual(read(view=>view.acknowledge(pair.id,x.id,id,'submitted')),[]);
  const first=read(view=>view.prepare(pair.id,x.id,id))!;
  assert.ok(first.attemptId);
  health.acknowledge(pair.id,x.id,id,'pending',undefined,first.attemptId);
  const next=health.prepare(pair.id,x.id,id)!;
  for(const attempt of [first.attemptId,undefined])
    assert.deepEqual(read(view=>view.acknowledge(pair.id,x.id,id,'pending',undefined,attempt)),[]);
  assert.equal(health.submissionCurrent(pair.id,x.id,id,next.attemptId),true);
  const endpoint=store.endpoint(c.id)!;
  store.deactivate(c.id);store.saveEndpoint({...endpoint,epoch:'新端点'});
  assert.deepEqual(read(view=>view.acknowledge(pair.id,x.id,id,'pending',undefined,next.attemptId)),[]);
  assert.equal(health.noticeState(pair.id,x.id,id),'denied');
  assert.equal(read(view=>view.prepare(pair.id,x.id,id)),undefined);
});
