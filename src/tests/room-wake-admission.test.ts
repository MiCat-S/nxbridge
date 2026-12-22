import assert from 'node:assert/strict';
import test,{type TestContext} from 'node:test';
import {RoomCompletionBudget} from '../broker/rooms/completion-budget.js';
import {replyNoticeId,RoomReplyDuties} from '../broker/rooms/reply-duties.js';
import {RoomWakeAdmission,type RoomWakeGrant} from '../broker/rooms/wake-admission.js';
import {roomNoticeScope,type RuntimeNotice} from '../broker/health/contracts.js';
import {fixture} from './support/broker-fixture.js';
import {modelTraces} from './support/model-traces.js';

function setup(t:TestContext,waitingHost:'claude'|'codex'='claude'){
  t.mock.timers.enable({apis:['Date'],now:1000000});
  const {store,broker,c,x}=fixture(t),room=store.rooms.create([c.id,x.id]).id;
  const waiting=waitingHost==='codex'?x:c,owing=waitingHost==='codex'?c:x;
  const endpoint=store.endpoint(waiting.id)!;
  store.saveEndpoint({...endpoint,nativeSession:{interactive:true}});
  const scope=roomNoticeScope(room,store.cooperationFor(waiting.id)!.membershipId,waiting,endpoint.epoch,endpoint.bindingEpoch);
  const health=broker.deliveryHealth;
  let limit=4;
  const open=()=>{
    const budget=new RoomCompletionBudget(store,()=>limit),admission=new RoomWakeAdmission(store,budget);
    const duties=new RoomReplyDuties(store,(peerId,id,message,roomCompletionTurn)=>{
      health.enqueue(room,peerId,{id,kind:'room:reply_owed',tier:3,wake:false,state:'pending',message,scope,
        consumesNoticeCredit:false,retainUntilReconciled:true,roomCompletionTurn});
    });
    store.onPeerReady=peer=>duties.ready(peer);
    return{budget,admission,duties};
  };
  const send=(callId:string,late=false)=>{
    const row=store.rooms.accept({roomId:room,expectedRevision:store.rooms.room(room)!.revision,
      senderId:waiting.id,body:'请答复',callId,addressees:[{peerId:owing.id,replyRequired:true}]}).deliveries[0]!;
    store.rooms.claim(row,store.endpoint(owing.id)!.epoch);
    store.rooms.transition(row,late?'unknown':'contextObserved');
    return row;
  };
  const request=send('first',true);
  const observed=()=>store.rooms.transition(request,'contextObserved');
  const offer=()=>health.peek(room,waiting.id)[0];
  return{store,c,x,room,scope,open,send,request,observed,offer,health,limit:(n:number)=>{limit=n;}};
}

interface Phase {phase:string;b:{used:number;cap:number}}
for(const [scenario,steps] of modelTraces<Phase>('roomCompletion'))
test('等待者资格和共享预约联合回放 Quint '+scenario,t=>{
  if(scenario==='combined')return replayCombined(t,steps);
  const f=setup(t),{store,c,x,room,scope,request,health}=f;
  let runtime=f.open(),grant:RoomWakeGrant|undefined,prepared:RuntimeNotice|undefined;
  const before=Date.now();let other=0;
  const extra=scenario==='retry'?f.send('second'):undefined;
  const offer=()=>{const n=f.offer();return n&&runtime.admission.present(c,n);};
  const claim=()=>{
    const pending=offer();
    if(!pending?.wake)return;
    const admitted=health.prepare(room,c.id,pending.id,scope,false,false,true);
    return admitted&&runtime.admission.present(c,admitted);
  };
  const release=()=>{
    grant?.unsent?.();
    if(prepared)health.outcome(room,c.id,prepared.id,'pending');
    prepared=undefined;
  };
  for(const [index,{event,state}] of steps.entries()){
    t.mock.timers.tick(10);
    const {budget,duties,admission}=runtime;
    const label=scenario+' '+index+' '+event;
    switch(event){
      case'init':break;
      case'lateBusy':case'lateIdle':case'endIdle':case'replay':
        if(event==='lateBusy')store.updatePeer(c.id,{state:'busy'});
        if(event==='endIdle')f.observed();
        duties.ended(x,'end');break;
      case'observed':f.observed();duties.observed(x,'end',[request.messageId]);break;
      case'activeAgain':store.updatePeer(c.id,{state:'ready'});break;
      case'busy':store.updatePeer(c.id,{state:'busy'});assert.equal(grant?.valid?.(),false);release();break;
      case'append':{
        const pending=prepared??offer();assert.ok(pending,label);
        health.outcome(room,c.id,pending.id,'submitted');
        if(grant){assert.equal(grant.valid?.(),false);grant.unsent?.();}
        prepared=undefined;break;
      }
      case'noticeEnd':duties.ended(c,'only-notice');break;
      case'other':budget.admit(room,'other'+(++other),scope,c.id);break;
      case'zero':case'lower':case'raise':f.limit(event==='zero'?0:event==='lower'?2:4);budget.configure();break;
      case'oldHuman':case'lateHuman':case'human':
        budget.recordHuman(c,event,event==='human'?Date.now():event==='lateHuman'?before+1:before-1);break;
      case'knownUnsent':release();break;
      case'newAdmission':prepared=claim();assert.ok(prepared?.wake,label);break;
      case'oneOfManySettled':{
        store.rooms.accept({roomId:room,expectedRevision:store.rooms.room(room)!.revision,senderId:x.id,
          callId:'answer',body:'完成第二件',inReplyTo:extra!.messageId,addressees:[{peerId:c.id,replyRequired:false}]});break;
      }
      case'reserve':{

        if(!grant)prepared??=claim();
        const active=prepared&&admission.admit(c,[],[prepared]);
        if(active)grant=active;
        assert.equal(!!active,state.phase==='held',label);
        break;
      }
      case'submit':case'uncertain':{
        if(grant?.valid?.()){
          grant.sent?.(event==='submit'?'woken':undefined);
          health.outcome(room,c.id,prepared!.id,event==='submit'?'submitted':'unknown');
        }else release();
        break;
      }
      case'restart':runtime=f.open();break;
      case'inert':case'staleReceipt':budget.settle(c,event==='inert'?'woken':'stale',
        {startedAt:Date.now(),covered:true,actions:0,workTools:0});break;
      case'passiveWake':case'a12':break;
      default:assert.fail(label);
    }
    const current=runtime.budget.status(room);
    assert.deepEqual([current.used,current.limit],[state.b.used,state.b.cap],label);
    if(state.phase==='due'&&!prepared)assert.ok(offer()?.wake,label);
    if(state.phase==='appendOnly'||state.phase==='spent')assert.ok(!offer()?.wake,label);
    if(state.phase==='late'||state.phase==='waiting')assert.equal(f.offer(),undefined,label);
  }
});

test('一轮多项回复只能唤醒一次，迟到的另一项只能附带',t=>{
  const f=setup(t),{c,x,room}=f,{duties,admission,budget}=f.open();
  f.send('ready');duties.ended(x,'completed');
  const first=admission.present(c,f.offer()!);
  const grant=admission.admit(c,[],[first]);assert.ok(grant&&grant.valid?.());
  grant.sent?.('turn');f.health.outcome(room,c.id,first.id,'submitted');
  f.observed();duties.observed(x,'completed',[f.request.messageId]);
  assert.equal(admission.present(c,f.offer()!).wake,false);
  assert.equal(budget.status(room).used,1);
});

function replayCombined(t:TestContext,steps:ReturnType<typeof modelTraces<Phase>>[number][1]){
  const f=setup(t,'codex'),{store,x,c,room,scope,health}=f;
  const inject=(count:number,label:string)=>{
    const pending=f.offer();assert.ok(pending,label);
    const batch=health.prepare(room,x.id,pending.id,scope,false,false,true);
    assert.ok(batch?.attemptId,label);

    const notices=health.acknowledge(room,x.id,batch.id,'submitted',undefined,batch.attemptId);
    assert.equal(notices.length,count,label);
    assert.ok(notices.every(n=>n.state==='submitted'&&n.batchId===batch.id&&n.roomCompletionTurn),label);
    assert.equal(new Set(notices.map(n=>n.roomCompletionTurn)).size,count,label);
    return{id:batch.id,attempt:batch.attemptId,ids:notices.map(n=>n.id)};
  };
  let runtime=f.open(),batch!:ReturnType<typeof inject>,grant:RoomWakeGrant|undefined;
  for(const [index,{event,state}] of steps.entries()){
    t.mock.timers.tick(10);
    const label='combined '+index+' '+event;
    const {admission,duties,budget}=runtime;
    switch(event){
      case'combined':
        f.observed();duties.ended(c,'first-end');
        f.send('second');duties.ended(c,'second-end');
        batch=inject(2,label);
        assert.deepEqual(new Set(batch.ids),duties.currentNoticeIds(x.id),label);
        break;
      case'reserve':case'trySibling':{
        if(event==='trySibling'){
          const active=duties.currentNoticeIds(x.id);
          assert.ok(health.submissionCurrent(room,x.id,batch.id,batch.attempt,'continue',n=>active.has(n.id)),label);
        }
        const next=admission.reserve(x,[batch.id],true);
        assert.equal(!!next,state.phase==='held',label);
        if(next)grant=next;
        break;
      }
      case'knownUnsent':assert.ok(grant?.unsent,label);grant.unsent();break;
      case'newAdmission':grant=undefined;break;
      case'uncertain':assert.ok(grant?.sent,label);grant.sent();break;
      case'settleFirst':{

        const charged=budget.acceptedId(room,batch.ids,scope);
        const duty=store.rooms.replyDuties({waitingMemberId:x.id}).find(d=>replyNoticeId(d)===charged);
        assert.ok(duty,label);
        const reply=store.rooms.accept({roomId:room,expectedRevision:store.rooms.room(room)!.revision,senderId:c.id,
          callId:'answer',body:'已完成',inReplyTo:duty.messageId,addressees:[{peerId:x.id,replyRequired:false}]});
        store.rooms.transition(reply.deliveries[0]!,'contextObserved');
        const active=duties.currentNoticeIds(x.id);
        assert.deepEqual(active,new Set(batch.ids.filter(id=>id!==charged)),label);
        health.resolveRetainedWhere(room,x.id,n=>!active.has(n.id));
        break;
      }
      case'restart':runtime=f.open();break;
      case'other':{
        f.send('independent');duties.ended(c,'independent-end');
        const other=inject(1,label);
        assert.notEqual(other.id,batch.id,label);
        assert.ok(admission.reserve(x,[other.id],true)?.valid?.(),label);
        break;
      }
      default:assert.fail(label);
    }
    const {used,limit}=runtime.budget.status(room);
    const held=!!grant?.valid?.(),available=runtime.admission.canContinue(x,batch.id);
    assert.ok(!held||!available,label);
    const phase=held?'held':!available?'spent':grant?'retry':'due';
    assert.deepEqual([phase,used,limit],[state.phase,state.b.used,state.b.cap],label);
  }
}

test('结束后先忙后闲、或期间已有真人输入，都不能沿用旧空闲资格',t=>{
  const f=setup(t),{store,c,x}=f,{duties,admission,budget}=f.open();
  f.observed();duties.ended(x,'original');
  assert.equal(admission.present(c,f.offer()!).wake,true);
  store.updatePeer(c.id,{state:'busy'});store.updatePeer(c.id,{state:'ready'});
  assert.equal(admission.present(c,f.offer()!).wake,false);
  f.send('next');duties.ended(x,'next');
  assert.equal(admission.present(c,f.offer()!).wake,true);
  t.mock.timers.tick(1);
  assert.ok(budget.recordHuman(c,'real',Date.now()));
  assert.equal(admission.present(c,f.offer()!).wake,false);
});
