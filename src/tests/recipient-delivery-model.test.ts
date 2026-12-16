import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import test,{type TestContext} from 'node:test';
import {claimRoomBatch,observeRoomBatch,withdrawRoomBatch,type RoomBatchTarget} from '../broker/rooms/batch-receipt.js';
import {recordClosedAgyGeneration} from '../broker/rooms/agy-closure.js';
import {RoomRuntime} from '../broker/rooms/runtime.js';
import {emptyDeliveryCounts} from '../broker/health/contracts.js';
import type {RoomReceiptToken} from '../hosts/host-contract.js';
import type {RoomDelivery} from '../shared/room-model.js';
import {Store} from '../storage/store.js';
import {modelTraces} from './support/model-traces.js';
import {registration} from './support/registration.js';

interface Frame {phase:string;attempt:number;member:string;past:boolean}

function setup(t:TestContext,host:'agy'|'codex'|'claude'='agy'){
  t.mock.timers.enable({apis:['Date'],now:1_000_000});
  const store=new Store(':memory:'),ledger=store.rooms;
  t.after(()=>store.close());

  const sender=store.register(registration(host==='claude'?'codex':'claude','发件人')),generation=randomUUID();
  const input=registration(host,'收件人');
  if(host==='claude')input.endpoint.configHome=process.cwd();
  if(host==='agy')input.endpoint={mode:'agy-acp',epoch:generation,runtimeId:generation,address:'agy:'+generation,pid:process.pid,procStart:'original'};
  const peer=store.register(input),endpoint=store.endpoint(peer.id)!;
  const room=ledger.create([sender.id,peer.id]),author=ledger.membership(room.id,sender.id)!;
  const {message}=ledger.accept({roomId:room.id,expectedRevision:room.revision,senderId:sender.id,callId:'send',
    body:'原文',addressees:[{peerId:peer.id,replyRequired:false}]});
  const key={messageId:message.id,membershipId:ledger.membership(room.id,peer.id)!.id};
  const copy=()=>ledger.delivery(key)!;
  const target:RoomBatchTarget={membershipId:key.membershipId,epoch:endpoint.epoch,bindingEpoch:endpoint.bindingEpoch,sessionId:peer.sessionId!,
    transport:host,agyKind:host==='agy'?'midturn':undefined};
  const close=()=>recordClosedAgyGeneration(store,{memberId:peer.id,membershipId:key.membershipId,generation,
    sessionId:target.sessionId,process:{pid:process.pid,startedAt:'original'}});
  return{store,ledger,room,author,peer,sender,key,copy,target,close};
}

function nativeReplay({store,room,peer,key,target}:ReturnType<typeof setup>){
  const turnId='原轮次',itemId='工具输出';
  let begin!:()=>void,release!:()=>void,reading:Promise<boolean>|undefined;
  const entered=new Promise<void>(resolve=>{begin=resolve;}),gate=new Promise<void>(resolve=>{release=resolve;});
  const receipt=(roomReceipt:RoomReceiptToken)=>({messageId:key.messageId,roomReceipt,turnId,itemId});
  const invalid=()=>assert.fail('离房补证不得触发投递、续跑或当前任务');
  let original:RoomReceiptToken;
  const runtime=new RoomRuntime(store,{deliver:invalid},{
    allowed:()=>true,recover:invalid,wake:invalid,wakeCodex:invalid,body:message=>message.body,
    codexDirectCapable:()=>false,noticeOutcome:invalid,contextObserved:invalid,
    codexTransport:()=>({inject:invalid,continueInjected:invalid,injectionState:invalid,
      reconcile:async()=>{begin();await gate;return[receipt(original)];}}),
  });
  return{
    async pin(token:RoomReceiptToken){
      original=token;
      reading=runtime.reconcileCodex(peer);
      await entered;
    },
    async finish(){
      release();
      assert.equal(await reading,false,'离房后不向当前轮次报告成功');
    },
    history:(token:RoomReceiptToken)=>runtime.observed(peer,receipt(token),{durable:true,sessionId:target.sessionId}),
    append:(token:RoomReceiptToken,messageIds=[key.messageId])=>runtime.observed(peer,receipt(token),{
      sessionId:target.sessionId,epoch:target.epoch,nativeAppend:true,wholeBatch:true,messageIds}),
    hook:(token:RoomReceiptToken)=>runtime.observedCurrentCodexHooks(peer,store.endpoint(peer.id)!,turnId,[{
      token,roomId:room.id,turnId,itemId,carrier:'mcp',messageIds:[key.messageId],fingerprint:'原帧',historySequence:1,sampledThroughSequence:2,
    }]),
  };
}

for(const [name,frames] of modelTraces<Frame>('recipientDelivery'))test('原文收件资格轨迹 '+name,async t=>{
  const fixture=setup(t,name.startsWith('codex')?'codex':name==='claudeAppend'?'claude':'agy');
  const {store,ledger,room,author,peer,sender,key,copy,target,close}=fixture;
  const native=peer.host==='agy'?undefined:nativeReplay(fixture);
  let claimed:RoomDelivery,previous:RoomDelivery,token={id:randomUUID(),anchor:key.messageId};
  const question={id:randomUUID(),pairId:room.id,from:sender.id,to:peer.id,format:'codex' as const,actorKey:'question',
    original:[],items:[],createdAt:Date.now(),expiresAt:Date.now()+100,status:'pending' as const,messageId:key.messageId};
  const referenced=frames.some(f=>f.event==='referenced');
  const maintain=()=>store.maintain({historyMaxAgeMs:1000,maxMessages:0,maxQuestions:0});
  const finish=(cancel:boolean)=>store.transaction(()=>{
    if(!withdrawRoomBatch(store,key.membershipId,token))return;
    if(cancel)ledger.cancelClaim(key,claimed,previous);
    else ledger.transition(key,'accepted',{expected:claimed});
  });
  const proof=(route=target,receipt=token,ids=[key.messageId])=>observeRoomBatch(store,route,receipt,ids,'已核验原生回执');
  for(const {event,state} of frames){
    switch(event){
      case'init':break;
      case'claim':{
        const before=copy();
        if(ledger.pendingGroup(peer.id).some(d=>d.messageId===key.messageId)){
          previous=before;
          token={id:randomUUID(),anchor:key.messageId};
          claimRoomBatch(store,target,[before],token);
          claimed=copy();
          if(name.startsWith('codexPinned'))await native!.pin(token);
        }else assert.equal(ledger.claim(key,target.epoch,before.attempts),false);
        break;
      }
      case'closed':close();break;
      case'unsent':case'cancelClosed':finish(event==='cancelClosed');break;
      case'lateCancel':case'lateUnsent':t.mock.timers.tick(30_000);finish(event==='lateCancel');break;
      case'deadline':t.mock.timers.tick(30_000);ledger.expireClosedClaims();break;
      case'ambiguous':ledger.transition(key,'unknown',{expected:claimed!,error:'未确认'});break;
      case'held':case'refused':case'queued':ledger.transition(key,event==='queued'?'runtimeQueued':event,{expected:claimed!});break;
      case'read':if(ledger.deliveryFor(key.messageId,peer.id))ledger.transition(key,'contextObserved');break;
      case'detachedHistory':assert.equal(native!.history(token),false);break;
      case'detachedHook':native!.hook(token);break;
      case'pinnedCodex':await native!.finish();break;
      case'orderedClaude':assert.equal(native!.append(token),false);break;
      case'proof':{
        const reported=proof();
        if(state.member==='left'||state.member==='archived')assert.equal(reported,false,'离房证明不得用于当前轮次');
        break;
      }
      case'wrongOrder':{
        const ids=[randomUUID(),key.messageId];
        assert.equal(native?native.append(token,ids):proof(target,token,ids),false);break;
      }
      case'wrongSession':assert.equal(proof({...target,sessionId:'其他会话'}),false);break;
      case'wrongToken':{
        const wrong={...token,id:randomUUID()};
        assert.equal(native?(peer.host==='claude'?native.append(wrong):native.history(wrong)):proof(target,wrong),false);break;
      }
      case'wrongAttempt':assert.equal(ledger.transition(key,'contextObserved',{expected:previous!}),undefined);break;
      case'wrongMember':{
        const next=ledger.join(room.id,peer.id);
        assert.notEqual(next.id,key.membershipId);
        assert.equal(proof({...target,membershipId:next.id}),false);
        assert.equal(ledger.deliveryFor(key.messageId,peer.id),undefined);
        break;
      }
      case'parallel':store.saveEndpoint({...store.endpoints(peer.id)[0]!,epoch:'并存路由',runtimeId:'并存路由',active:true});break;
      case'other':{
        const other=store.register(registration('codex','另一收件人'));
        const member=ledger.join(room.id,other.id);
        assert.equal(ledger.claim({...key,membershipId:member.id},target.epoch),false);
        break;
      }
      case'pause':case'resume':ledger.setPaused(room.id,event==='pause');break;
      case'leave':
        if(referenced)store.saveQuestion(question);
        ledger.leave(room.id,peer.id);break;
      case'archive':ledger.archive(room.id);break;
      case'restart':store.recover();break;
      case'expire':ledger.transition(key,'expired',{expected:copy()});break;
      case'trim':maintain();break;
      case'referenced':
        t.mock.timers.tick(1001);maintain();
        store.saveQuestion({...question,status:'expired'});break;
      case'collect':t.mock.timers.tick(1001);maintain();break;
      default:assert.fail(event);
    }
    const actual=copy(),current=ledger.room(room.id),live=ledger.membership(room.id,peer.id)?.id===key.membershipId;
    const facts=ledger.outboundFacts(room.id,author.id),counts=store.incomingDeliveryCounts(peer.id);
    const pending=['accepted','sending','unknown','runtimeQueued','held'].includes(state.phase);
    const visible=pending&&!state.past&&['active','paused'].includes(state.member);
    assert.deepEqual(facts.totals,visible?[{peerId:peer.id,bucket:state.phase,count:1}]:[],event);
    assert.deepEqual(facts.recent.map(c=>c.messageId),visible?[key.messageId]:[],event);
    assert.deepEqual(counts,{...emptyDeliveryCounts(),...(visible?{[state.phase]:1}:{})},event);
    assert.equal(ledger.oldestOutgoing(room.id,author.id,Date.now(),{[peer.id]:true})?.id,
      visible&&['accepted','unknown'].includes(state.phase)?key.messageId:undefined,event);
    assert.equal(ledger.unsettledDeliveries(key.membershipId).length,Number(pending&&state.phase!=='accepted'),event);
    assert.equal(ledger.pendingGroup(peer.id).length,Number(state.member==='active'&&state.phase==='accepted'),event);
    if(state.phase==='removed'){
      assert.equal(actual,undefined,event);
      assert.equal(store.setting('roomPastDelivery:'+key.messageId),undefined,event);
      continue;
    }
    assert.equal(actual.eligibility==='cancelled'?'cancelled':actual.state,state.phase,event);
    if(state.phase==='cancelled')assert.equal(actual.state,'accepted',event);
    assert.equal(actual.attempts,state.attempt,event);
    assert.equal(current?.archived?'archived':!live?'left':current?.paused?'paused':'active',state.member,event);
    assert.equal(ledger.hasReplacementWork(key.membershipId),pending,event);
  }
});

test('同代次第三次领取不会继承旧截止时间，旧回调也不能撤回或确认它',t=>{
  const {ledger,copy,target,key,close}=setup(t);
  assert.ok(ledger.claim(key,target.epoch));
  ledger.transition(key,'accepted',{expected:copy()});
  const before=copy();
  assert.ok(ledger.claim(key,target.epoch));
  const old=copy();close();
  t.mock.timers.tick(29_999);
  assert.ok(ledger.cancelClaim(key,old,before));
  assert.equal(ledger.transition(key,'contextObserved',{expected:old}),undefined);
  assert.ok(ledger.claim(key,target.epoch));
  const latest=copy();
  assert.equal(latest.attempts,3);
  t.mock.timers.tick(1);
  ledger.expireClosedClaims();
  assert.equal(ledger.cancelClaim(key,old,before),false);
  for(const state of ['accepted','contextObserved','runtimeQueued','held','refused','unknown'] as const)
    assert.equal(ledger.transition(key,state,{expected:old}),undefined);
  assert.deepEqual(copy(),latest);
  assert.ok(ledger.transition(key,'contextObserved',{expected:latest}));
});

for(const cancel of [false,true])test('撤回在到期时先结算未知，即使没有巡检，取消='+cancel,t=>{
  const {ledger,copy,target,key,close}=setup(t),before=copy();
  assert.ok(ledger.claim(key,target.epoch));
  const claim=copy();close();
  t.mock.timers.tick(30_000);
  if(cancel)assert.equal(ledger.cancelClaim(key,claim,before),false);
  else assert.equal(ledger.transition(key,'accepted',{expected:claim}),undefined);
  assert.equal(copy().state,'unknown');
  assert.equal(ledger.claim(key,'替代端点'),false);
  assert.ok(ledger.transition(key,'contextObserved',{expected:claim}));
});

test('同一原文的关闭尝试转入审批后，只清除当前收件资格的历史标记',t=>{
  const {store,ledger,room,peer,sender,target}=setup(t);
  const other=store.register(registration('codex','并行收件人'));
  ledger.join(room.id,other.id);
  const {deliveries}=ledger.accept({roomId:room.id,expectedRevision:ledger.room(room.id)!.revision,senderId:sender.id,
    callId:'shared',body:'同一原文',addressees:[]});
  const key='roomPastDelivery:'+deliveries[0]!.messageId;
  for(const copy of deliveries){
    assert.ok(ledger.claim(copy,'旧代次'));
    ledger.recordClosedGeneration(copy.membershipId,copy.peerId,'旧代次');
  }
  const first=deliveries.find(copy=>copy.peerId===peer.id)!,second=deliveries.find(copy=>copy.peerId===other.id)!;
  assert.equal(first.membershipId,target.membershipId);
  assert.ok(ledger.transition(first,'held'));
  assert.deepEqual(Object.keys(store.setting<object>(key)!),[second.membershipId]);
  assert.ok(ledger.transition(second,'unknown'));
  assert.ok(ledger.transition(second,'runtimeQueued'));
  assert.equal(store.setting(key),undefined);
});

for(const disabled of [false,true])test('配对跨截止时间保留独占，停用时冻结至重新启用，停用='+disabled,t=>{
  t.mock.timers.enable({apis:['Date'],now:1_000_000});
  const store=new Store(':memory:');t.after(()=>store.close());
  const c=store.register(registration('claude','c')),x=store.register(registration('codex','x'));
  const pair=store.pair(c.id,x.id),message=store.accept(pair,c,'原文','pair');
  const attempt=store.claimPair(message.id);
  assert.ok(attempt);
  const copy=store.rooms.deliveryFor(message.id,x.id)!;
  store.deactivate(x.id);
  store.rooms.recordClosedGeneration(copy.membershipId,x.id,attempt.epoch!);
  assert.equal(store.deliveryCounts(pair.id,c.id,'active').sending,0);
  assert.equal(store.deliveryCounts(pair.id,c.id).sending,1);
  assert.equal(store.claimPair(message.id),false);
  if(disabled)store.updatePeer(x.id,{enabled:false});
  t.mock.timers.tick(30_000);
  if(!disabled)assert.equal(store.settlePairAttempt(message.id,attempt,'accepted'),false);
  store.rooms.expireClosedClaims();
  if(disabled){
    assert.equal(store.message(message.id).state,'sending');
    store.updatePeer(x.id,{enabled:true});
  }
  assert.equal(store.message(message.id).state,'unknown');
  assert.equal(store.incomingDeliveryCounts(x.id).unknown,0);
  assert.ok(store.settlePairAttempt(message.id,attempt,'runtimeQueued'));
  assert.equal(store.incomingDeliveryCounts(x.id).runtimeQueued,1);
  const queued=store.pairAttempt(message.id)!;

  store.setSetting('roomPastDelivery:'+message.id,{[copy.membershipId]:{claim:[queued.attempts,queued.epoch],deadline:Date.now()}});
  for(const stale of [{...queued,epoch:'old'},{...queued,attempts:queued.attempts+1},{...queued,updatedAt:queued.updatedAt-1}])
    assert.equal(store.retireQueuedDelivery(stale,'此前核验'),undefined);
  assert.equal(store.message(message.id).state,'runtimeQueued');
  store.retireQueuedDelivery(queued,'已核验原生队列为空');
  assert.equal(store.incomingDeliveryCounts(x.id).unknown,1);
  assert.equal(store.claimPair(message.id),false);
  assert.ok(store.settlePairAttempt(message.id,attempt,'contextObserved'));
});
