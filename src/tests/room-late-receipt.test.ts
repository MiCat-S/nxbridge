import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import test,{type TestContext} from 'node:test';
import {RoomRuntime,type RoomRuntimePorts} from '../broker/rooms/runtime.js';
import {batchKey,claimRoomBatch,observeRoomBatch,resolveRoomReceiptByToken,withdrawRoomBatch,
  type BatchReceipt,type RoomBatchTarget} from '../broker/rooms/batch-receipt.js';
import {AgyAdapter} from '../hosts/agy/adapter.js';
import {openModReadReceipt} from '../integration/mod/mod-read-receipt.js';
import {MOD_REVISION} from '../mod-revision.js';
import {Store} from '../storage/store.js';
import {fixture} from './support/broker-fixture.js';
import {registration} from './support/registration.js';

function setup(t:TestContext,host:'codex'|'claude'|'agy'='codex'){
  const store=new Store(':memory:');
  t.after(()=>store.close());
  const peer=store.register(registration(host,'收件人')),sender=store.register(registration('codex','发件人'));
  const room=store.rooms.create([sender.id,peer.id]),endpoint=store.endpoint(peer.id)!;
  const membershipId=store.rooms.membership(room.id,peer.id)!.id;
  const send=()=>store.rooms.accept({roomId:room.id,senderId:sender.id,expectedRevision:store.rooms.room(room.id)!.revision,
    callId:randomUUID(),body:'原文',addressees:[{peerId:peer.id,replyRequired:true}]}).message.id;
  const ids=[send(),send()],token={id:randomUUID(),anchor:ids[0]!};
  const target:RoomBatchTarget={membershipId,transport:host,sessionId:peer.sessionId!,epoch:endpoint.epoch,
    bindingEpoch:endpoint.bindingEpoch,agyKind:host==='agy'?'midturn':undefined};
  const copy=(id:string)=>store.rooms.delivery({messageId:id,membershipId})!;
  const before=ids.map(copy);
  const attempts=claimRoomBatch(store,target,before,token,['通知']);
  const batch=()=>store.setting<Record<string,BatchReceipt>>(batchKey(token.anchor))?.[membershipId];
  const detach=(again=true)=>{
    store.rooms.leave(room.id,peer.id);
    if(again)store.rooms.join(room.id,peer.id);
  };
  const close=()=>{
    store.deactivate(peer.id,endpoint.epoch);
    store.rooms.recordClosedGeneration(membershipId,peer.id,endpoint.epoch);
    return store.rooms.closedDeadline(token.anchor,membershipId)!;
  };
  const transport:ReturnType<RoomRuntimePorts['codexTransport']>={
    inject:async()=>assert.fail('不投递'),injectionState:async()=>assert.fail('不查询投递'),continueInjected:async()=>assert.fail('不续跑'),
  };
  const effects:string[]=[];
  const runtime=new RoomRuntime(store,{deliver:async()=>assert.fail('补证不得投递')},{
    wake:()=>assert.fail('不唤醒'),wakeCodex:async()=>false,recover:async()=>assert.fail('不恢复'),
    allowed:()=>false,body:()=>assert.fail('不读取原文'),codexDirectCapable:()=>false,codexTransport:()=>transport,
    noticeOutcome:(_peer,id,state)=>effects.push(id+':'+state),contextObserved:()=>effects.push('登记轮次'),
  });
  return{store,peer,room,ids,target,token,copy,send,batch,before,attempts,detach,close,runtime,effects,transport};
}

for(const rejoin of [false,true])test('原生排队与审批的迟到记录仅补原资格，重入='+rejoin,t=>{
  const {store,peer,ids,token,copy,send,batch,detach,runtime,effects}=setup(t);
  for(const [index,id] of ids.entries())store.rooms.transition(copy(id),index?'held':'runtimeQueued');
  detach(rejoin);
  const newer=rejoin?send():undefined;
  let notifications=0;
  store.onRoomDelivery=()=>{notifications++;};
  const confirm=(messageId:string,id:string=token.id)=>runtime.observed(peer,
    {messageId,turnId:'原轮次',itemId:'原输出',roomReceipt:{...token,id}},
    {sessionId:peer.sessionId!,durable:true});
  assert.equal(confirm(ids[0]!,randomUUID()),false);
  store.updatePeer(peer.id,{enabled:false});assert.equal(confirm(ids[0]!),false);
  store.updatePeer(peer.id,{enabled:true,sessionId:'另一会话'});assert.equal(confirm(ids[1]!),false);
  assert.deepEqual(ids.map(id=>copy(id).state),['runtimeQueued','held']);
  store.updatePeer(peer.id,{sessionId:peer.sessionId});
  assert.equal(confirm(ids[1]!),false);
  assert.deepEqual(ids.map(id=>copy(id).state),['runtimeQueued','contextObserved']);
  assert.equal(confirm(ids[0]!),false);assert.equal(confirm(ids[0]!),false);
  assert.deepEqual(ids.map(id=>copy(id).state),['contextObserved','contextObserved']);
  assert.equal(notifications,0,'旧副本不通知新资格');
  assert.deepEqual(effects,[]);
  assert.equal(batch()?.observedNotices,undefined);
  if(newer)assert.equal(store.rooms.deliveryFor(newer,peer.id)?.state,'accepted');
});

for(const change of ['仅重入','同时换持有者','同时换端点','换原生进程','切换中','换会话','停用'])test('Codex 读取期间重入只核对原窗口、原资格的未决副本：'+change,async t=>{
  const {store,peer,ids,target,token,copy,detach,send,batch,runtime,transport,effects}=setup(t);
  store.rooms.transition(copy(token.anchor),'runtimeQueued');
  let next:string|undefined;
  transport.reconcile=async()=>{
    detach();
    next=send();
    const newer=store.rooms.deliveryFor(next,peer.id)!,fresh={id:randomUUID(),anchor:next};
    claimRoomBatch(store,{...target,membershipId:newer.membershipId},[newer],fresh);
    store.rooms.transition(newer,'held');
    if(change==='同时换持有者')store.updatePeer(peer.id,{owner:'nxbridge'});
    if(change==='同时换端点'){
      const previous=store.endpoint(peer.id)!;
      store.deactivate(peer.id);
      store.saveEndpoint({...previous,epoch:'新代次'});
    }
    if(change==='换原生进程')store.saveEndpoint({...store.endpoint(peer.id)!,procStart:'新进程'});
    if(change==='切换中')store.saveEndpoint({...store.endpoint(peer.id)!,pendingContext:true});
    if(change==='换会话')store.updatePeer(peer.id,{sessionId:'其他会话'});
    if(change==='停用')store.updatePeer(peer.id,{enabled:false});
    return [...ids,next,'通知'].map(messageId=>({messageId,turnId:'轮次',itemId:'工具输出',roomReceipt:messageId===next?fresh:token}));
  };
  assert.equal(await runtime.reconcileCodex(peer),false);
  assert.ok(next);
  assert.deepEqual(ids.map(id=>copy(id).state),change==='仅重入'?['contextObserved','contextObserved']:['runtimeQueued','unknown']);
  assert.equal(store.rooms.deliveryFor(next,peer.id)?.state,'held');
  assert.equal(batch()?.observedNotices,undefined);
  assert.deepEqual(effects,[]);
});

test('Codex 读取期间归档，只确认原批次已读锚点之后有精确证明的尾项',async t=>{
  const {store,peer,room,ids,token,copy,runtime,transport,effects}=setup(t);
  store.rooms.transition(copy(token.anchor),'contextObserved');
  const tail=ids[1]!,before=copy(tail);
  let deliveries=0;
  store.onRoomDelivery=()=>{deliveries++;};
  transport.reconcile=async()=>{
    store.rooms.archive(room.id);
    const receipt={messageId:tail,roomReceipt:token,turnId:'原轮次',itemId:'工具输出'};
    return[{...receipt,roomReceipt:{...token,id:randomUUID()}},receipt,receipt];
  };
  assert.equal(await runtime.reconcileCodex(peer),false);
  assert.equal(copy(tail).state,'contextObserved');
  assert.equal(copy(tail).attempts,before.attempts);
  assert.equal(deliveries,0);
  assert.deepEqual(effects,[]);
});

for(const detachAtEnd of [false,true])test('Codex 撤销后重用相同原文、次数和端点，旧读取不能确认新令牌，离房='+detachAtEnd,async t=>{
  const {store,peer,ids,target,token,copy,before,attempts,detach,runtime,transport,effects}=setup(t);
  const replacement={...token,id:randomUUID()};
  transport.reconcile=async()=>{
    store.transaction(()=>{
      assert.ok(withdrawRoomBatch(store,target.membershipId,token));
      for(const [i,attempt] of attempts.entries())assert.ok(store.rooms.cancelClaim(before[i]!,attempt.claim,before[i]!));
    });
    assert.deepEqual(claimRoomBatch(store,target,ids.map(copy),replacement),attempts);
    store.rooms.transition(copy(ids[1]!),'held');
    if(detachAtEnd)detach(false);
    return [token,replacement].flatMap(roomReceipt=>ids.map(messageId=>({messageId,roomReceipt,turnId:'原轮次',itemId:'工具输出'})));
  };
  assert.equal(await runtime.reconcileCodex(peer),!detachAtEnd);
  assert.deepEqual(ids.map(id=>copy(id).state),[detachAtEnd?'unknown':'sending','held']);
  assert.deepEqual(effects,[]);
});

test('Codex 补证期间新领取的原文、缺少轮次或工具编号的回执不得确认离房副本',async t=>{
  const {store,peer,ids,target,token,copy,send,detach,runtime,transport,effects}=setup(t);
  const extra=send();
  transport.reconcile=async()=>{
    const added={id:randomUUID(),anchor:extra};
    claimRoomBatch(store,target,[copy(extra)],added);
    detach(false);
    return [
      {messageId:ids[0]!,roomReceipt:token,turnId:'',itemId:'工具输出'},
      {messageId:ids[1]!,roomReceipt:token,turnId:'轮次',itemId:''},
      {messageId:extra,roomReceipt:added,turnId:'新轮次',itemId:'新工具输出'},
    ];
  };
  assert.equal(await runtime.reconcileCodex(peer),false);
  assert.deepEqual([...ids,extra].map(id=>copy(id).state),['unknown','unknown','unknown']);
  assert.deepEqual(effects,[]);
});

test('AGY 原轮次回调携带原资格、会话、代次和完整名单，离房后不向当前轮次返回凭据',t=>{
  const {store,peer,ids,target,token,copy,detach}=setup(t,'agy');
  detach();
  const observed:string[]=[];
  const settle=(scope=target,ordered=ids)=>observeRoomBatch(store,scope,token,ordered,'原生轮次追加回执',observed);
  assert.equal(settle({...target,epoch:'其他代次'}),false);
  assert.equal(settle({...target,membershipId:store.cooperationFor(peer.id)!.membershipId!}),false);
  assert.equal(settle(target,ids.toReversed()),false);
  store.updatePeer(peer.id,{enabled:false});assert.equal(settle(),false);
  store.updatePeer(peer.id,{enabled:true,sessionId:'另一会话'});assert.equal(settle(),false);
  assert.deepEqual(ids.map(id=>copy(id).state),['unknown','unknown']);
  store.updatePeer(peer.id,{sessionId:peer.sessionId});
  assert.equal(settle(),false);assert.deepEqual(observed,[]);
  assert.deepEqual(ids.map(id=>copy(id).state),['contextObserved','contextObserved']);
});

async function claudeFixture(t:TestContext,revision:string=MOD_REVISION){
  const {store,broker,c,x}=fixture(t);
  Object.assign(broker.adapters,{agy:new AgyAdapter(broker.home,{},async()=>assert.fail('不启动后台'))});
  for(const peer of [c,x])store.saveEndpoint({...store.endpoint(peer.id)!,roomCapability:1,modRevision:revision});
  broker.installRoomSupport();
  const ep=store.endpoint(c.id)!,binding=store.bindings.current(c.id)!;
  const credential=await openModReadReceipt(broker.home,broker.home,{pid:ep.pid!,
    record:{sessionId:c.sessionId!,cwd:c.cwd,procStart:ep.procStart!},
    native:{pid:ep.pid!,parentPid:1,name:'claude',startedAt:ep.procStart!}},revision);
  const actor=()=>({host:c.host,sessionId:c.sessionId,memberId:c.id,binding:{key:binding.key,epoch:binding.epoch},callId:randomUUID()});
  const append=(ordered:string[],fields:Record<string,unknown>)=>broker.dispatch('observe',{
    actor:actor(),credential,message_id:ordered.at(-1),...(ordered.length>1?{message_ids:ordered}:{}),
    state:'contextObserved',item_id:randomUUID(),turn_id:'原生追加',...fields});
  return{store,broker,c,x,ep,actor,append};
}

for(const route of ['离房','重入','归档','另结配对'])test('Claude 原生追加只补同一窗口原资格的完整有序批次：'+route,async t=>{
  const {store,c,x,ep,append}=await claudeFixture(t);
  const room=store.rooms.create([c.id,x.id]),member=store.rooms.membership(room.id,c.id)!;
  const ids=['首封','次封'].map(body=>store.rooms.accept({roomId:room.id,expectedRevision:room.revision,senderId:x.id,callId:body,
    body,addressees:[{peerId:c.id,replyRequired:false}]}).message.id);
  const token={id:randomUUID(),anchor:ids[0]!};
  const copy=(messageId:string)=>store.rooms.delivery({messageId,membershipId:member.id})!;
  claimRoomBatch(store,{membershipId:member.id,sessionId:c.sessionId!,epoch:ep.epoch,bindingEpoch:ep.bindingEpoch,
    transport:'claude'},ids.map(copy),token,['原通知']);
  store.rooms.transition(copy(ids[1]!),'refused');
  if(route==='归档')store.rooms.archive(room.id);
  else store.rooms.leave(room.id,c.id);
  const next=route==='重入'?store.rooms.join(room.id,c.id):undefined;
  const partner=route==='另结配对'?store.register(registration('codex','新搭档')):undefined;
  const later=partner?store.accept(store.pair(c.id,partner.id),partner,'新配对原文','新来信'):undefined;
  const resolve=()=>resolveRoomReceiptByToken(store,token.id,next?.id,{peer:c,endpoint:ep});
  assert.equal(resolveRoomReceiptByToken(store,token.id,next?.id),undefined);
  const fields=route==='归档'?{room_receipt:token}:route==='离房'?{item_id:token.id}:{receipt_token:token.id};
  let effects=0;
  store.onRoomDelivery=store.onDeliveryObserved=()=>{effects++;};
  store.saveEndpoint({...ep,pendingContext:true});
  assert.equal(resolve(),undefined);
  assert.deepEqual(await append(ids,fields),{recorded:false});
  store.saveEndpoint(ep);
  assert.deepEqual(resolve(),token);
  store.updatePeer(c.id,{enabled:false});
  assert.equal(resolve(),undefined);
  assert.equal((await append(ids,fields) as {disabled?:boolean}).disabled,true);
  store.updatePeer(c.id,{enabled:true});
  await assert.rejects(append(ids,{...fields,credential:undefined}),{code:'mod_read_unavailable'});
  for(const wrong of [ids.toReversed(),ids.slice(0,1),[ids[0]!,ids[0]!],[...ids,randomUUID()]])
    assert.deepEqual(await append(wrong,fields),{recorded:false});
  assert.deepEqual(await append(ids,{receipt_token:randomUUID()}),{recorded:false});
  assert.deepEqual(await append(ids,{room_receipt:{...token,id:randomUUID()}}),{recorded:false});
  assert.deepEqual(await append(ids,{...fields,state:'runtimeQueued'}),{recorded:false});
  if(route==='归档'){
    const key='roomReceipt:'+token.id,index=store.setting(key);
    store.deleteSetting(key);
    assert.deepEqual(await append(ids,fields),{recorded:false});
    store.setSetting(key,index);
  }
  assert.deepEqual(ids.map(id=>copy(id).state),['unknown','refused']);
  assert.deepEqual(await append(ids,fields),{recorded:false});
  assert.deepEqual(ids.map(id=>copy(id).state),['contextObserved','contextObserved']);
  assert.equal(effects,0);
  if(later)assert.deepEqual(store.message(later.id),later);
  assert.equal(store.setting<Record<string,BatchReceipt>>(batchKey(token.anchor))![member.id]!.observedNotices,undefined);
});

for(const pickup of [false,true])test('旧版 Claude 离房后只认原资格的直接取件，不采信 inbox 排队附件，取件='+pickup,async t=>{
  const {store,broker,c,x,actor,ep,append}=await claudeFixture(t,'0'.repeat(16));
  const room=store.rooms.create([c.id,x.id]),copy=store.rooms.accept({roomId:room.id,expectedRevision:room.revision,senderId:x.id,
    callId:'旧版原文',body:'待追加',addressees:[{peerId:c.id,replyRequired:false}]}).deliveries[0]!;
  const token=pickup?(await broker.dispatch('receive',actor()) as {room_receipt:{id:string;anchor:string}}).room_receipt:
    {id:randomUUID(),anchor:copy.messageId};
  if(!pickup)claimRoomBatch(store,{membershipId:copy.membershipId,sessionId:c.sessionId!,epoch:ep.epoch,
    bindingEpoch:ep.bindingEpoch,transport:'claude'},[copy],token);
  store.rooms.leave(room.id,c.id);
  assert.equal(store.rooms.delivery(copy)?.state,'unknown');
  assert.deepEqual(await append([copy.messageId],{room_receipt:token}),{recorded:false});
  assert.equal(store.rooms.delivery(copy)?.state,pickup?'contextObserved':'unknown');
});

for(const route of ['升级','归档后进入其他房间'])test('Claude 原配对仅凭同一窗口当前尝试的单封原生追加补证：'+route,async t=>{
  const {store,c,x,ep,append}=await claudeFixture(t);
  const pair=store.pair(c.id,x.id),later=store.register(registration('codex','新成员'));
  const initial=store.accept(pair,x,'首次投递','首次'),retry=store.accept(pair,x,'重新投递','重试');
  for(const message of [initial,retry]){
    assert.ok(store.claimPair(message.id,0,ep));
    store.transition(message.id,'unknown');
  }
  store.retryPair(retry.id);
  const claim=store.claimPair(retry.id,1,ep);
  assert.ok(claim&&claim.nativeUuid);
  store.transition(retry.id,'unknown');
  const copies=[initial,retry].map(message=>store.rooms.deliveryFor(message.id,c.id)!);
  if(route==='升级')store.rooms.join(pair.id,later.id);
  else{store.unpair(pair.id);store.rooms.create([c.id,later.id]);}
  const current=store.rooms.roomFor(c.id)!,fresh=store.rooms.accept({roomId:current.id,expectedRevision:current.revision,
    senderId:later.id,callId:'当前房间',body:'新来信',addressees:[{peerId:c.id,replyRequired:true}]}).message;
  let effects=0;
  store.onRoomDelivery=store.onDeliveryObserved=()=>{effects++;};
  const exact={receipt_token:claim.nativeUuid};
  const contents=()=>copies.map(copy=>store.rooms.delivery(copy));
  await assert.rejects(append([retry.id],{...exact,credential:undefined}),{code:'mod_read_unavailable'});
  for(const invalid of [{receipt_token:retry.id},{item_id:retry.id},{...exact,state:'observed'},{}])
    assert.deepEqual(await append([retry.id],invalid),{recorded:false});
  assert.deepEqual(await append([initial.id,retry.id],exact),{recorded:false});
  store.updatePeer(x.id,{enabled:false});
  assert.deepEqual(await append([retry.id],exact),{recorded:false});
  store.updatePeer(x.id,{enabled:true});
  store.saveEndpoint({...ep,bindingEpoch:randomUUID()});
  assert.deepEqual(await append([retry.id],exact),{recorded:false});
  store.saveEndpoint(ep);
  if(route==='升级'){
    const key='roomLegacyDelivery:'+retry.id,original=store.setting(key);
    store.deleteSetting(key);
    assert.deepEqual(await append([retry.id],exact),{recorded:false});
    store.setSetting(key,original);
  }
  assert.deepEqual(contents(),copies);
  assert.deepEqual(await append([initial.id],{item_id:initial.id}),{recorded:false});
  assert.deepEqual(await append([retry.id],exact),{recorded:false});
  assert.deepEqual(contents().map(copy=>copy?.state),['contextObserved','contextObserved']);
  assert.equal(store.rooms.deliveryFor(fresh.id,c.id)?.state,'accepted');
  assert.equal(store.setting('functionalDelivery:'+c.id),undefined);
  assert.equal(effects,0);
});

test('拒收之后的未提交回调保留整批令牌，明确的追加证据仍可结清原尝试',t=>{
  const {store,peer,ids,token,copy,target,runtime,effects}=setup(t,'claude');
  store.rooms.transition(copy(token.anchor),'refused',{expected:copy(token.anchor)});
  assert.equal(store.transaction(()=>withdrawRoomBatch(store,target.membershipId,token)),false);
  assert.deepEqual(ids.map(id=>copy(id).state),['refused','unknown']);
  assert.deepEqual(resolveRoomReceiptByToken(store,token.id,target.membershipId),token);
  assert.equal(runtime.observed(peer,{messageId:token.anchor,itemId:'原生追加',roomReceipt:token},
    {sessionId:target.sessionId,epoch:target.epoch,nativeAppend:true,strictBatch:true,wholeBatch:true,messageIds:ids}),true);
  assert.deepEqual(ids.map(id=>copy(id).state),['contextObserved','contextObserved']);
  assert.deepEqual(effects,['通知:submitted','登记轮次']);
});

for(const skew of [-1,0,1])test('批次撤销和关闭截止共用一次时间判定，偏移毫秒 '+skew,t=>{
  const {store,ids,token,copy,batch,target,attempts,before,close}=setup(t,'claude');
  let now=Date.now();
  const rolling=t.mock.method(Date,'now',()=>++now);
  const deadline=close();
  rolling.mock.restore();
  for(const id of ids)assert.equal(store.rooms.closedDeadline(id,target.membershipId),deadline);
  assert.ok(deadline>Date.now());
  const release=()=>store.transaction(()=>{
    const clock=t.mock.method(Date,'now',()=>deadline+skew);

    const expire=store.rooms.expireClosedClaims.bind(store.rooms);
    t.mock.method(store.rooms,'expireClosedClaims',(id?:string,now?:number)=>{expire(id,now);clock.mock.mockImplementation(()=>deadline+5);});
    if(!withdrawRoomBatch(store,target.membershipId,token))return false;
    for(const [index,attempt] of attempts.entries())store.rooms.cancelClaim(before[index]!,attempt.claim,before[index]!);
    return true;
  });
  assert.equal(release(),skew<0);
  if(skew<0){
    assert.equal(batch(),undefined);
    assert.equal(resolveRoomReceiptByToken(store,token.id,target.membershipId),undefined);
    for(const id of ids)assert.deepEqual([copy(id).state,copy(id).attempts],['accepted',1]);
    const next={...token,id:randomUUID()};
    claimRoomBatch(store,target,ids.map(copy),next);
    assert.equal(store.transaction(()=>withdrawRoomBatch(store,target.membershipId,token)),false);
    assert.equal(batch()?.id,next.id);
    for(const id of ids)assert.deepEqual([copy(id).state,copy(id).attempts],['sending',2]);
  }else{
    assert.equal(batch()?.id,token.id);
    assert.deepEqual(resolveRoomReceiptByToken(store,token.id,target.membershipId),token);
    for(const id of ids){
      assert.equal(copy(id).state,'unknown');
      assert.equal(store.rooms.claim(copy(id),target.epoch),false);
    }
  }
});
