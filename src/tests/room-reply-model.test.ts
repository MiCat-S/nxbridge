import assert from 'node:assert/strict';
import test from 'node:test';
import type {Actor,Peer} from '../types.js';
import {TopicRelease} from '../broker/rooms/topic-release.js';
import {fixture} from './support/broker-fixture.js';
import {registration} from './support/registration.js';
import {modelTraces} from './support/model-traces.js';

interface RequestState {policy:string;topic:string;a:string;b:string;held:boolean;aLeft:boolean}
for(const [scenario,steps] of modelTraces<RequestState>('replyLifecycle'))
test('房间回复与历史保留对照 Quint 轨迹 '+scenario,t=>{
  const {broker,store,c:author,x:a}=fixture(t),rooms=broker.enableRooms(),ledger=store.rooms;
  const b=store.register(registration('agy','b')),watcher=store.register(registration('codex','watcher'));
  const actor=(peer:Peer,callId:string):Actor=>({host:peer.host,memberId:peer.id,sessionId:peer.sessionId!,callId,
    binding:store.bindings.current(peer.id)});
  const policy=steps[1]!.event,legacy=policy.startsWith('legacy'),pair=legacy?store.pair(author.id,a.id):undefined;
  const roomId=pair?.id??ledger.create([author.id,a.id,b.id,watcher.id]).id;
  const request={actor:actor(author,'start'),message:'请核验',reply_expected:true};

  const original=pair?ledger.message(store.accept(pair,author,request.message,author.sessionId+':start',undefined,undefined,'explicit',true).id)!:
    rooms.send({...request,to:[a.id,b.id],...(policy==='named'?{required_responders:[a.id,b.id]}:
      policy==='namedA'?{required_responders:[a.id]}:{})}).message;
  if(pair){
    ledger.adoptPair(pair.id,ledger.room(pair.id)!.revision);
    ledger.join(pair.id,watcher.id);
  }
  const id=original.id,answer={actor:actor(b,'batch'),to:author.id,message:'检查完成',resolves:[id]};
  if(policy==='legacyTopic')rooms.send({actor:actor(author,'continue'),in_reply_to:id,to:a.id,message:'继续旧件'});
  const originalCopy=(peer:Peer)=>ledger.deliveries(id).find(copy=>copy.peerId===peer.id);
  const observed=()=>{
    new TopicRelease(store,()=>{}).tick(Date.now()+301000);
    for(const message of ledger.history(roomId))for(const copy of ledger.deliveries(message.id))
      if(copy.eligibility==='ready'&&['accepted','unknown'].includes(copy.state))ledger.transition(copy,'contextObserved');
  };
  const status=(peer:Peer)=>{
    const copy=originalCopy(peer);
    if(!copy?.replyRequired)return'none';
    const result=ledger.replyResolution(copy);
    if(result)return result==='satisfied_by_peer'?'peer':result==='resolved_without_message'?'booked':result;
    return ledger.membership(roomId,peer.id)?.id===copy.membershipId?'open':'left';
  };
  let links=0;
  for(const {event,state} of steps.slice(1)){
    switch(event){
      case'any':case'named':case'legacy':case'legacyTopic':case'namedA':{
        const copy=ledger.deliveryFor(id,a.id)!;
        assert.ok(ledger.claim(copy,'original'));
        ledger.transition(copy,'unknown',{evidence:'等待原生结果'});break;
      }
      case'wrongTarget':assert.throws(()=>rooms.send({...answer,actor:actor(a,event),to:b.id}),
        {code:'reply_recipient_required'});break;
      case'misdirect':{
        const send=()=>rooms.send({actor:actor(a,event),to:b.id,in_reply_to:id,message:event});
        if(state.aLeft)assert.throws(send,{code:'unknown_reply'});
        else assert.equal(send().resolutions?.[0]?.status,'requester_not_addressed');break;
      }
      case'watch':assert.throws(()=>rooms.send({...answer,actor:actor(watcher,event)}),{code:'unknown_reply'});break;
      case'invalidBatch':assert.throws(()=>rooms.send({...answer,resolves:[id,'deadbeef']}),{code:'unknown_reply'});break;
      case'resolveB':
        if(policy==='namedA')assert.throws(()=>rooms.send(answer),{code:'unknown_reply'});
        else rooms.send(answer);break;
      case'retry':assert.ok(rooms.send(answer).reused);break;
      case'linkA':{
        const send=()=>rooms.send({actor:actor(a,event+(++links)),in_reply_to:id,message:event});
        if(state.aLeft)assert.throws(send,{code:'unknown_reply'});else send();break;
      }
      case'bookA':{
        const book=()=>rooms.resolveOnly({actor:actor(a,event),message:'',resolves:[id]});
        if(legacy)book();else assert.throws(book,{code:'reply_body_required'});break;
      }
      case'automatic':{
        const topic=ledger.topic(original.topicId!)!;
        ledger.accept({roomId,expectedRevision:ledger.room(roomId)!.revision,senderId:a.id,callId:event,body:event,
          inReplyTo:id,replySource:'auto',topic:{id:topic.id,expectedRevision:topic.revision},
          addressees:[{peerId:author.id,replyRequired:false}]});break;
      }
      case'withdraw':rooms.resolveOnly({actor:actor(author,event),message:'',resolves:[id]});break;
      case'close':case'reopen':rooms.send({actor:actor(author,event),in_reply_to:id,message:event,
        to:'all',close_topic:event==='close'});break;
      case'leaveA':ledger.leave(roomId,a.id);ledger.join(roomId,a.id);break;
      case'stale':assert.throws(()=>rooms.send({...answer,actor:actor(a,event)}),{code:'unknown_reply'});break;
      case'authorLeft':ledger.leave(roomId,author.id);break;
      case'archive':ledger.archive(roomId);break;
      case'transportDone':observed();break;
      case'trim':
        rooms.send({actor:actor(author,event),to:a.id,message:'另一个话题'});
        observed();store.maintain({maxMessages:1});break;
      case'age':

        if(!state.held)observed();
        store.maintain({historyMaxAgeMs:1000},Date.now()+2000);break;
      default:assert.fail('未知事件 '+event);
    }
    if(state.policy==='gc'){
      assert.equal(ledger.message(id),undefined);
      assert.equal(store.setting('roomReply:'+id),undefined);continue;
    }
    assert.ok(ledger.message(id),event);
    assert.equal(originalCopy(a)?.state==='unknown',state.held,event);
    if(state.topic!=='gone')assert.equal(ledger.membership(roomId,a.id)?.id!==originalCopy(a)!.membershipId,state.aLeft);
    assert.equal(ledger.membership(roomId,author.id)===undefined,state.topic==='gone',event);
    if(!legacy)assert.equal(ledger.topic(original.topicId!)!.closedAt!==null,state.topic==='closed');
    else assert.equal(ledger.deliveryFor(id,watcher.id),undefined);
    if(state.topic!=='gone')assert.deepEqual([status(a),status(b)],[state.a,state.b],event);
    assert.equal(ledger.owedReplies(roomId,a.id,[author.id]).includes(id),state.a==='open'&&state.topic==='active',event);
    assert.equal(ledger.owedReplies(roomId,b.id,[author.id]).includes(id),state.b==='open'&&state.topic==='active',event);
  }
});

interface TopicState {x:string;y:string;pending:boolean;quiet:number;age:number;closed:boolean;deadline:number}
for(const [scenario,steps] of modelTraces<TopicState>('topicRelease'))
test('话题暂存、释放及旁听者资格对照 Quint 轨迹 '+scenario,t=>{
  t.mock.timers.enable({apis:['Date'],now:1000000});
  const {broker,store,c:author,x:recipient}=fixture(t),rooms=broker.enableRooms(),ledger=store.rooms;
  const x=store.register(registration('codex','watcher-x')),y=store.register(registration('agy','watcher-y'));
  const room=ledger.create([author.id,recipient.id,x.id,y.id]),policy=new TopicRelease(store,()=>{});
  const actor=(callId:string):Actor=>({host:author.host,memberId:author.id,sessionId:author.sessionId!,callId,
    binding:store.bindings.current(author.id)});
  const task=rooms.send({actor:actor('task'),to:recipient.id,message:'待答',reply_expected:true}).message;
  const topicId=task.topicId!;
  const post=(id:string,all=false,close=false)=>rooms.send({actor:actor(id),to:all?'all':recipient.id,
    message:id,in_reply_to:task.id,close_topic:close}).message;
  assert.equal(ledger.deliveryFor(task.id,x.id)?.eligibility,'ready');
  const next=post('next'),revision=ledger.topic(topicId)!.revision,origin=Date.now();
  const delivery=(peer:Peer)=>ledger.deliveries(next.id).find(copy=>copy.peerId===peer.id)!;
  const status=(peer:Peer)=>{
    const copy=delivery(peer);
    if(copy.eligibility==='cancelled')return'gone';
    if(copy.eligibility==='deferred')return'held';
    return copy.attempts?'attempted':'ready';
  };
  for(const {event,state} of steps){
    t.mock.timers.tick(origin+state.age*1000-Date.now());
    switch(event){
      case'init':case'idle1':case'idle14':case'idle15':case'idle89':case'idle90':break;
      case'withdraw':rooms.resolveOnly({actor:actor(event),message:'',resolves:[task.id]});break;
      case'refuse':ledger.transition(ledger.deliveryFor(task.id,recipient.id)!,'refused');break;
      case'senderLeft':ledger.leave(room.id,author.id);break;
      case'followX':policy.follow({room,member:ledger.membership(room.id,x.id)!,topicId});break;
      case'leaveY':ledger.leave(room.id,y.id);break;
      case'claimX':assert.ok(ledger.claim(delivery(x),'attempt'));ledger.transition(delivery(x),'unknown');break;
      case'stale':assert.equal(ledger.releaseTopic({topicId,revision,throughOrder:next.order}),undefined);break;
      case'churn299':case'churn300':post(event);break;
      case'close':case'reopen':case'broadcast':post(event,true,event==='close');break;
      case'tick':policy.tick();break;
      default:assert.fail('未知话题事件 '+event);
    }
    assert.deepEqual([status(x),status(y)],[state.x,state.y],event);
    assert.equal(ledger.topic(topicId)!.closedAt!==null,state.closed,event);
    if(state.x==='held'||state.y==='held')
      assert.equal(ledger.topic(topicId)!.nextReleaseAt,origin+state.deadline*1000,event);
    else if(event==='tick')assert.equal(ledger.topic(topicId)!.nextReleaseAt,null);
    assert.equal(ledger.topics.hasOpenReplies(topicId),state.pending&&!state.closed,event);
  }
});
