import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import test,{type TestContext} from 'node:test';
import {deliveryHealthKey,noticeScope} from '../broker/health/contracts.js';
import {claimRoomBatch,observeDetachedReceipt,resolveRoomReceiptByToken} from '../broker/rooms/batch-receipt.js';
import {Store} from '../storage/store.js';
import {registration} from './support/registration.js';

const policy={maxMessages:0,historyMaxAgeMs:1000,maxReferences:0,maxReferenceBytes:0,peerMaxIdleMs:1000};
function fixture(t:TestContext,legacy=false){
  t.mock.timers.enable({apis:['Date'],now:10000});
  const store=legacy?Store.openLegacyFixture(':memory:'):new Store(':memory:');t.after(()=>store.close());
  const sender=store.register(registration('codex','sender')),recipient=store.register(registration('claude','recipient'));
  return{store,sender,recipient};
}

for(const detach of ['leave','archive'] as const)test('离房前已老化的普通未决副本从原资格结束起保留一个历史期：'+detach,t=>{
  const {store,sender,recipient}=fixture(t),ledger=store.rooms,room=ledger.create([sender.id,recipient.id]);
  const copies=['unknown','accepted','sending','cancelled'].map(state=>{
    const copy=ledger.accept({roomId:room.id,senderId:sender.id,expectedRevision:room.revision,addressees:[],
      callId:state,body:state}).deliveries[0]!;
    if(state!=='cancelled')assert.ok(ledger.claim(copy,'original'));
    if(state==='unknown'||state==='accepted')assert.ok(ledger.transition(copy,state));
    store.setSetting('ref:message:'+copy.messageId,state);
    return copy;
  });
  t.mock.timers.tick(60000);
  if(detach==='leave'){
    ledger.leave(room.id,recipient.id);
    const joined=ledger.join(room.id,recipient.id);
    assert.notEqual(joined.id,copies[0]!.membershipId);
    assert.deepEqual(ledger.pending(recipient.id),[]);
  }else ledger.archive(room.id);
  store.updatePeer(recipient.id,{enabled:false});
  const left=Date.now();
  store.maintain(policy,left+policy.historyMaxAgeMs);
  assert.deepEqual(copies.map(copy=>ledger.delivery(copy)?.state),['unknown','accepted','unknown','accepted']);
  assert.equal(ledger.delivery(copies[3]!)?.eligibility,'cancelled');
  for(const copy of copies)assert.ok(store.setting('ref:message:'+copy.messageId));
  store.maintain(policy,left+policy.historyMaxAgeMs+1);
  for(const copy of copies){
    assert.equal(ledger.message(copy.messageId),undefined);
    assert.equal(store.setting('ref:message:'+copy.messageId),undefined);
  }
});

for(const state of ['held','runtimeQueued'] as const)test('迟到的原生'+state+'保护旧资格的完整批次和令牌，结算后可回收',t=>{
  const {store,sender,recipient}=fixture(t),ledger=store.rooms,room=ledger.create([sender.id,recipient.id]);
  const send=(callId:string)=>ledger.accept({roomId:room.id,senderId:sender.id,
    expectedRevision:room.revision,addressees:[],callId,body:callId}).deliveries[0]!;
  const anchor=send('anchor'),tail=send('tail'),copies=[anchor,tail],token={id:randomUUID(),anchor:anchor.messageId};
  const endpoint=store.endpoint(recipient.id)!;
  const target={membershipId:tail.membershipId,transport:'claude' as const,epoch:endpoint.epoch,
    sessionId:recipient.sessionId!,bindingEpoch:endpoint.bindingEpoch};
  claimRoomBatch(store,target,copies,token);
  assert.ok(ledger.transition(anchor,'contextObserved'));
  ledger.leave(room.id,recipient.id);
  store.maintain(policy,Date.now()+500);
  assert.deepEqual(resolveRoomReceiptByToken(store,token.id,target.membershipId),token);
  const expected=ledger.delivery(tail)!;
  assert.equal(expected.state,'unknown');
  assert.ok(ledger.transition(tail,state,{expected}));
  ledger.archive(room.id);
  const now=Date.now()+60000;
  store.maintain(policy,now);
  assert.ok(ledger.message(token.anchor));
  assert.equal(ledger.delivery(tail)?.state,state);
  assert.deepEqual(resolveRoomReceiptByToken(store,token.id,target.membershipId),token);
  const confirm=(messageIds:string[])=>observeDetachedReceipt(store,recipient,
    {messageId:anchor.messageId,itemId:token.id,roomReceipt:token},
    {epoch:endpoint.epoch,sessionId:target.sessionId,nativeAppend:true,wholeBatch:true,strictBatch:true,messageIds},
    '整批迟到的原生证明');
  confirm([anchor.messageId]);
  assert.equal(ledger.delivery(tail)?.state,state);
  confirm(copies.map(copy=>copy.messageId));
  assert.equal(ledger.delivery(tail)?.state,'contextObserved');
  store.maintain(policy,now);
  assert.equal(ledger.room(room.id),undefined);
  assert.equal(store.setting('roomBatch:'+token.anchor),undefined);
  assert.equal(resolveRoomReceiptByToken(store,token.id,target.membershipId),undefined);
});

test('纯通知在原批次确认后释放令牌，即使健康记录尚未更新',t=>{
  const {store,sender,recipient}=fixture(t),ledger=store.rooms,room=ledger.create([sender.id,recipient.id]);
  const membershipId=ledger.membership(room.id,recipient.id)!.id,token={id:randomUUID(),anchor:'notice'};
  const target={membershipId,transport:'claude' as const,epoch:'source',sessionId:recipient.sessionId!};
  store.setSetting(deliveryHealthKey(room.id,recipient.id),{notices:[{id:token.anchor,admitted:true,state:'unknown'}]});
  claimRoomBatch(store,target,[],token,[token.anchor]);
  const now=Date.now()+60000;
  store.maintain(policy,now);
  assert.deepEqual(resolveRoomReceiptByToken(store,token.id,membershipId),token);
  const key='roomBatch:'+token.anchor,batch=store.setting<Record<string,object>>(key)![membershipId];
  store.setSetting(key,{[membershipId]:{...batch,observedNotices:[token.anchor]}});
  store.maintain(policy,now);
  assert.equal(store.setting(key),undefined);
  assert.equal(resolveRoomReceiptByToken(store,token.id,membershipId),undefined);
});

test('保留其他资格仍待投递的原文和待处理回复的祖先，结算后释放旧副本',t=>{
  const {store,sender,recipient}=fixture(t),ledger=store.rooms,other=store.register(registration('codex','other'));
  const room=ledger.create([sender.id,recipient.id,other.id]);
  const base={roomId:room.id,expectedRevision:room.revision,addressees:[]};
  const root=ledger.accept({...base,senderId:sender.id,body:'原始问题',callId:'root'});
  const child=ledger.accept({...base,senderId:other.id,body:'回复',callId:'reply',inReplyTo:root.message.id});
  for(const copy of [...root.deliveries,...child.deliveries])if(copy.peerId===recipient.id){
    assert.ok(ledger.claim(copy,'old'));assert.ok(ledger.transition(copy,'unknown'));
  }
  ledger.leave(room.id,recipient.id);
  const now=Date.now()+60000;
  store.maintain(policy,now);
  assert.ok(ledger.deliveryFor(root.message.id,other.id));
  ledger.transition(ledger.deliveryFor(root.message.id,other.id)!,'contextObserved');
  store.maintain(policy,now);
  assert.ok(ledger.message(root.message.id));
  ledger.transition(ledger.deliveryFor(child.message.id,sender.id)!,'contextObserved');
  store.maintain(policy,now);
  assert.equal(ledger.message(root.message.id),undefined);
  assert.equal(ledger.message(child.message.id),undefined);
});

for(const legacy of [false,true])test(`第 ${legacy?5:6} 版归档配对保护旧尝试、队列及祖先，引用缓存沿用独立配额`,t=>{
  const {store,sender,recipient}=fixture(t,legacy),pair=store.pair(recipient.id,sender.id);
  const root=store.accept(pair,recipient,'祖先','ancestor');
  store.transition(root.id,'contextObserved');
  const queued=store.accept(pair,sender,'已入队','queued',root.id);
  store.claim(queued.id);store.transition(queued.id,'runtimeQueued');
  const pending=store.accept(pair,sender,'未确认','unknown');
  store.claim(pending.id);store.transition(pending.id,'unknown');
  store.setSetting('ref:message:'+queued.id,'入队快照');
  store.unpair(pair.id);
  const now=Date.now()+60000;
  store.maintain(policy,now);
  assert.equal(store.rawSetting('ref:message:'+queued.id),undefined);
  assert.equal(store.restorePair(pair.id).id,pair.id);
  assert.equal(store.message(queued.id).state,'runtimeQueued');
  assert.equal(store.message(pending.id).state,'unknown');
  assert.equal(store.message(root.id).body,'祖先');
  assert.deepEqual(store.pending(recipient.id),[]);
});

for(const legacy of [false,true])test(`第 ${legacy?5:6} 版归档配对只保留未结算尝试使用的旧窗口代次`,t=>{
  const {store,sender,recipient}=fixture(t,legacy),pair=store.pair(recipient.id,sender.id);
  const window={host:'claude' as const,pid:process.pid,procStart:'test',configHome:process.cwd()};
  const activate=()=>store.bindings.activate(window,recipient.id,recipient.sessionId!,'test');
  const unused=activate(),original=activate();
  const message=store.accept(pair,sender,'未结算','pending'),claim=store.claimPair(message.id);
  assert.ok(claim);
  store.transition(message.id,'runtimeQueued');
  const current=activate();
  store.unpair(pair.id);
  const now=Date.now()+60000;
  store.maintain(policy,now);
  assert.equal(store.bindings.context(recipient.id,unused.epoch),undefined);
  assert.equal(store.pairOrigin(message.id,recipient.id,claim)?.sessionId,recipient.sessionId);
  store.restorePair(pair.id);
  store.transition(message.id,'contextObserved');
  store.unpair(pair.id);
  store.maintain(policy,now);
  assert.equal(store.bindings.context(recipient.id,original.epoch),undefined);
  assert.ok(store.bindings.context(recipient.id,current.epoch));
});

test('只有未决原尝试的有效审批记录延长离房后的保留期',t=>{
  const {store,sender,recipient}=fixture(t),ledger=store.rooms,pair=store.pair(recipient.id,sender.id);
  const messages=['live','stale','invalid','wrongSender','wrongSession','retry','settled'].map(callId=>{
    const message=store.accept(pair,sender,callId,callId);
    const copy=ledger.deliveryFor(message.id,recipient.id)!;
    assert.ok(ledger.claim(copy,'lease'));
    assert.ok(ledger.transition(copy,'unknown'));
    const source=callId==='wrongSender'?recipient:sender;
    const target=callId==='wrongSession'?{...recipient,sessionId:'other'}:recipient;
    const scope=callId==='invalid'?'失效的范围':noticeScope(pair,source,target,undefined,callId==='stale'?'other':'lease');
    store.setSetting('claudeApproval:'+message.id,{receivedAt:Date.now(),durationVerified:true,scope,noticeIds:[]});
    if(callId==='retry'){
      t.mock.timers.tick(1);
      store.retryPair(message.id);
      assert.ok(ledger.claim(copy,'lease'));
      assert.ok(ledger.transition(copy,'unknown'));
    }
    if(callId==='settled')ledger.transition(copy,'contextObserved');
    return copy;
  });
  ledger.join(pair.id,store.register(registration('codex','third')).id);
  ledger.leave(pair.id,recipient.id);
  const now=Date.now()+60000;
  store.maintain(policy,now);
  const live=messages[0]!;
  assert.equal(ledger.delivery(live)?.state,'unknown');
  for(const copy of messages.slice(1))assert.equal(ledger.delivery(copy),undefined);
  ledger.transition(live,'contextObserved');
  store.maintain(policy,now);
  for(const copy of messages)assert.equal(store.setting('claudeApproval:'+copy.messageId),undefined);
});

for(const close of [true,false])test('只保护待核验的旧端点，'+(close?'精确关闭':'原生结算')+'后释放',t=>{
  const {store,sender,recipient}=fixture(t),ledger=store.rooms,room=ledger.create([sender.id,recipient.id]);
  const endpoint=store.endpoint(recipient.id)!;
  const epoch=close?endpoint.epoch:'old-binding';
  store.saveEndpoint({...endpoint,active:false,bindingEpoch:close?undefined:epoch});
  store.saveEndpoint({...endpoint,epoch:'unrelated',active:false});
  store.saveEndpoint({...endpoint,epoch:'replacement'});
  const copy=ledger.accept({roomId:room.id,expectedRevision:room.revision,senderId:sender.id,
    callId:'endpoint',body:'原尝试',addressees:[]}).deliveries[0]!;
  assert.ok(ledger.claim(copy,epoch));
  assert.ok(ledger.transition(copy,'unknown'));
  const now=Date.now()+60000,epochs=()=>store.endpoints(recipient.id).map(ep=>ep.epoch);
  store.maintain(policy,now);
  assert.ok(epochs().includes(endpoint.epoch));
  assert.ok(!epochs().includes('unrelated'));
  if(close)ledger.recordClosedGeneration(copy.membershipId,recipient.id,endpoint.epoch);
  else assert.ok(ledger.transition(copy,'contextObserved'));
  store.maintain(policy,now);
  assert.deepEqual(epochs(),['replacement']);
  assert.equal(ledger.delivery(copy)?.state,close?'unknown':undefined);
});
