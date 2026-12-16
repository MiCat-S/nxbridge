import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import test,{type TestContext} from 'node:test';
import {agyClosurePatrol,recordClosedAgyGeneration} from '../broker/rooms/agy-closure.js';
import {AgyRuntimeRecords,closedAgyRoute,type AgyRuntimeRecord} from '../hosts/agy/runtime-record.js';
import {Store} from '../storage/store.js';
import type {Endpoint} from '../types.js';
import {modelTraces} from './support/model-traces.js';
import {registration} from './support/registration.js';
import {temporary} from './support/temporary.js';

interface Frame {active:boolean;file:string;successor:string;marked:boolean;sending:boolean;age:number}

function setup(t:TestContext){
  t.mock.timers.enable({apis:['Date'],now:1_000_000});
  const home=temporary(t),store=new Store(':memory:'),ledger=store.rooms;
  t.after(()=>store.close());
  const sender=store.register(registration('codex','sender')),generation=randomUUID();
  const peer=store.register(registration('agy','session',{endpoint:{mode:'agy-acp',epoch:generation,runtimeId:generation,
    address:'agy:'+generation,pid:process.pid,procStart:'original'}}));
  const old=store.endpoint(peer.id)!,room=ledger.create([sender.id,peer.id]);
  const scope={roomId:room.id,memberId:peer.id,membershipId:ledger.membership(room.id,peer.id)!.id};
  const records=new AgyRuntimeRecords(home);
  const record:AgyRuntimeRecord={version:1,scope,cwd:home,executable:process.execPath,sessionId:peer.sessionId!,
    process:{pid:old.pid!,startedAt:old.procStart!},generation,phase:'ready'};
  records.set(record);
  const route=closedAgyRoute({...record,phase:'closed'})!;
  const send=()=>ledger.accept({roomId:room.id,senderId:sender.id,expectedRevision:ledger.room(room.id)!.revision,
    body:'原文',callId:randomUUID(),addressees:[{peerId:peer.id,replyRequired:false}]}).message;
  const earlier=send(),message=send(),key={membershipId:scope.membershipId,messageId:message.id};
  assert.ok(ledger.claim(key,generation));
  const claim=ledger.delivery(key)!;
  const author=ledger.membership(room.id,sender.id)!;
  const observe=(id:string,epoch:string)=>{
    const copy=ledger.deliveryFor(id,peer.id)!;
    assert.ok(ledger.claim(copy,epoch));
    assert.ok(ledger.transition(copy,'contextObserved',{expected:ledger.delivery(copy)}));
  };
  const replay=agyClosurePatrol(store,home);
  const patrol=()=>store.patrolClosedDeliveries(replay);
  const visible=()=>ledger.outboundFacts(room.id,author.id).recent.some(copy=>copy.messageId===message.id);
  const open=()=>{
    const epoch=randomUUID(),next={...old,epoch,runtimeId:epoch,address:'agy:'+epoch,procStart:'next'};
    store.saveEndpoint(next);return next;
  };
  return{store,ledger,peer,room,records,record,old,scope,route,send,observe,earlier,claim,open,replay,patrol,visible};
}

for(const [name,frames] of modelTraces<Frame>('deliveryClosure'))test('端点关闭与后继回执轨迹 '+name,t=>{
  const {store,ledger,peer,records,record,old,scope,route,send,observe,earlier,claim,open,replay,patrol,visible}=setup(t);
  let next:Endpoint|undefined,proofId:string|undefined;
  const close=()=>recordClosedAgyGeneration(store,route);
  const recover=()=>{replay();store.transaction(()=>ledger.reconcilePastDeliveries());};
  for(const {event,state} of frames){
    switch(event){
      case'init':case'status':break;
      case'close':close();break;
      case'inactive':store.deactivate(peer.id,old.epoch);break;
      case'wrongProcess':assert.throws(()=>recordClosedAgyGeneration(store,{...route,
        process:{pid:old.pid!,startedAt:'another'}}),{code:'session_changed'});break;
      case'wrongLease':assert.throws(()=>recordClosedAgyGeneration(store,{...route,bindingEpoch:'other'}),{code:'session_changed'});break;
      case'rollback':assert.throws(()=>store.transaction(()=>{close();throw Error('模拟提交失败');}),/模拟提交失败/);break;
      case'fileClosed':records.set({...record,phase:'closed'});break;
      case'restart':replay();store.recover();break;
      case'recover':recover();break;
      case'replace':
        replay();next=open();
        records.set({...record,generation:next.epoch,process:{pid:next.pid!,startedAt:next.procStart!}});break;
      case'newRoute':next=open();proofId=undefined;break;
      case'invalidate':store.deactivate(peer.id,next!.epoch);break;
      case'pendingContext':store.saveEndpoint({...next!,pendingContext:true});break;
      case'earlierProof':observe(earlier.id,next!.epoch);break;
      case'wrongMembership':{
        const other=store.register(registration('codex','other'));
        const recipient=ledger.join(scope.roomId,other.id),copy={messageId:send().id,membershipId:recipient.id};
        assert.ok(ledger.claim(copy,next!.epoch));
        ledger.transition(copy,'contextObserved',{expected:ledger.delivery(copy)});
        break;
      }
      case'laterProof':proofId=send().id;observe(proofId,next!.epoch);break;
      case'unknown':ledger.transition(claim,'unknown',{expected:claim,error:'传输结果不明'});break;
      case'tick':t.mock.timers.tick(15_000);break;
      case'patrol':patrol();break;
      default:assert.fail(event);
    }
    const endpoints=store.endpoints(peer.id),current=next&&endpoints.find(ep=>ep.epoch===next!.epoch);
    const recordNow=records.get(scope)!,copy=ledger.delivery(claim)!;
    const proved=proofId&&ledger.deliveryFor(proofId,peer.id)?.state==='contextObserved';
    assert.equal(endpoints.find(ep=>ep.epoch===old.epoch)?.active,state.active,event);
    assert.equal(recordNow.generation!==old.epoch?'replaced':recordNow.phase==='closed'?'closed':'open',state.file,event);
    assert.equal(!current?'none':!current.active?'invalid':current.pendingContext?'changing':proved?'proved':'open',state.successor,event);
    assert.equal(copy.state,state.sending?'sending':'unknown',event);
    assert.equal(visible(),!state.marked,event);
    assert.equal(store.incomingDeliveryCounts(peer.id)[state.sending?'sending':'unknown'],Number(!state.marked),event);
    assert.equal(ledger.unsettledDeliveries(scope.membershipId).some(item=>item.messageId===claim.messageId),true,event);
    assert.equal(ledger.claim(claim,'替代端点'),false,event);
    assert.deepEqual(store.faults.status(),[],event);
    if(state.sending){
      const due=ledger.closedDeadline(claim.messageId,claim.membershipId);
      assert.equal(due,state.marked?Date.now()+(2-state.age)*15_000:undefined,event);
    }
  }
});

test('原端点活跃且文件未变只查指纹，原子换入的关闭记录须在提交失败后重放',t=>{
  const {store,peer,record,records,ledger,claim,visible,patrol}=setup(t);
  ledger.transition(claim,'unknown',{expected:claim});
  const read=t.mock.method(AgyRuntimeRecords.prototype,'get'),stamp=t.mock.method(AgyRuntimeRecords.prototype,'stamp');
  const reconcile=t.mock.method(ledger,'reconcilePastDeliveries');
  patrol();patrol();patrol();
  assert.equal(read.mock.callCount(),1);
  assert.equal(stamp.mock.callCount(),3);
  assert.equal(reconcile.mock.callCount(),0);
  assert.equal(visible(),true);
  records.set({...record,phase:'closed'});
  const rollback=t.mock.method(ledger,'recordClosedGeneration',()=>{throw Error('中断事务');});
  patrol();
  assert.ok(store.endpoint(peer.id)?.active);
  assert.equal(visible(),true);
  rollback.mock.restore();
  patrol();patrol();
  assert.equal(read.mock.callCount(),3);
  assert.equal(visible(),false);
  assert.equal(store.endpoint(peer.id),undefined);
  assert.deepEqual(store.faults.status(),[]);
});

test('先有后继回执再失去原端点，历史清理前保留证明，后续重启不用反查已删除的原文',t=>{
  const {store,peer,old,open,send,observe,visible,ledger,claim}=setup(t);
  const next=open(),later=send();
  observe(later.id,next.epoch);
  assert.ok(visible());
  store.deactivate(peer.id,old.epoch);
  store.maintain({maxMessages:0});
  assert.equal(ledger.message(later.id),undefined);
  assert.equal(visible(),false);
  store.recover();
  assert.equal(visible(),false);
  assert.equal(ledger.delivery(claim)?.state,'unknown');
});

test('过渡绑定不能证明后继，仍共用原绑定的过渡端点也不能提前退役',t=>{
  const {store,peer,old,open,send,observe,visible,patrol}=setup(t);
  const binding=store.bindings.activate({host:'agy',configHome:process.cwd(),pid:process.pid,procStart:'next'},
    peer.id,peer.sessionId!,'模拟窗口接续');
  const next={...open(),bindingEpoch:binding.epoch};
  store.saveEndpoint(next);
  store.saveEndpoint({...old,pendingContext:true});
  observe(send().id,next.epoch);
  patrol();assert.ok(visible());
  store.bindings.save({...binding,transitioning:true});
  store.deactivate(peer.id,old.epoch);
  patrol();assert.ok(visible());
  store.bindings.save({...binding,sessionId:'另一会话'});
  patrol();assert.ok(visible());
  store.bindings.save(binding);
  store.saveEndpoint({...next,bindingEpoch:'其他租约'});
  patrol();assert.ok(visible());
  store.saveEndpoint(next);
  patrol();assert.equal(visible(),false);
});

test('单次回放故障不会阻止已到期的领取结算，其他收件人的标记不刷新截止时间',t=>{
  const {store,peer,route,claim,room,ledger,send}=setup(t);
  const other=store.register(registration('codex','another'));
  ledger.join(room.id,other.id);
  const shared=send(),a=ledger.deliveryFor(shared.id,peer.id)!,b=ledger.deliveryFor(shared.id,other.id)!;
  assert.ok(ledger.claim(a,route.generation));
  assert.ok(ledger.claim(b,'other'));
  recordClosedAgyGeneration(store,route);
  t.mock.timers.tick(29_999);
  ledger.recordClosedGeneration(b.membershipId,other.id,'other');
  ledger.expireClosedClaims();
  assert.equal(ledger.delivery(a)?.state,'sending');
  const fresh=ledger.deliveryFor(send().id,peer.id)!;
  assert.ok(ledger.claim(fresh,'unconfirmed'));
  t.mock.timers.tick(1);
  store.patrolClosedDeliveries(()=>{throw Error('回放未完成');});
  assert.equal(store.faults.status()[0]?.stage,'delivery_closure');
  assert.equal(ledger.delivery(a)?.state,'unknown');
  assert.equal(ledger.delivery(claim)?.state,'unknown');
  assert.equal(ledger.delivery(b)?.state,'sending');
  assert.equal(ledger.delivery(fresh)?.state,'sending');
  assert.ok(ledger.transition(a,'contextObserved',{expected:ledger.delivery(a)}));
  assert.equal(ledger.delivery(b)?.state,'sending');
});
