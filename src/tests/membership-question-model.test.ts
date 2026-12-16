import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import test,{type TestContext} from 'node:test';
import {setImmediate} from 'node:timers/promises';
import {observedUserOrigin} from '../broker/rooms/native-user.js';
import type {RoomServices} from '../broker/rooms/services.js';
import {AgyAdapter} from '../hosts/agy/adapter.js';
import type {Actor,Peer} from '../types.js';
import {fixture} from './support/broker-fixture.js';
import {registration} from './support/registration.js';
import {modelTraces} from './support/model-traces.js';

interface QuestionState {
  origin:boolean;target:boolean;paused:boolean;off:boolean;windowOff:boolean;past:boolean;
  status:string;result:string;opinion:string;toast:boolean;
}

function setup(t:TestContext){
  const {store,broker,c,x}=fixture(t,{agyRooms:true});
  const target=store.register(registration('codex','respondent'));
  const room=store.rooms.create([c.id,x.id,target.id]),engine=broker.questions;
  store.updatePeer(x.id,{owner:'nxbridge'});
  store.saveEndpoint({...store.endpoint(c.id)!,nativeSession:{interactive:true},questionSupport:true});
  broker.adapters.agy=new AgyAdapter(broker.home,{},async()=>assert.fail('测试不启动原生模型'));
  broker.installRoomSupport();

  t.mock.method(broker,'pump',async()=>{});
  let available=true;
  t.mock.method((broker as unknown as {modReads:{composer():boolean}}).modReads,'composer',()=>available);
  t.mock.method(broker as unknown as {composerVerified(actor:Actor):boolean},'composerVerified',
    (caller:Actor)=>caller.memberId===c.id&&caller.sessionId===c.sessionId);
  const actor=(peer:Peer):Actor=>{
    const binding=store.bindings.current(peer.id);
    return{host:peer.host,sessionId:peer.sessionId!,memberId:peer.id,callId:randomUUID(),
      ...(binding?{binding:{key:binding.key,epoch:binding.epoch}}:{})};
  };
  const user=()=>observedUserOrigin(store,c.id,room.id)!;
  const created=engine.create({room,respondentId:target.id},x,actor(x),{task_user:{kind:'unique',origin:user()},
    questions:[{id:'choice',header:'选项',question:'选哪一项？',isOther:true,options:[{label:'甲'},{label:'乙'}]}]});
  const id=String(created.request_id),read=()=>store.question(id);
  const original=store.questionMemberships(id)!;
  const present=async(show:boolean)=>{
    available=show;
    const question=read();
    if(question.status==='pending')engine.answer(target,actor(target),{request_id:id,action:'needs_user'});
    else if(question.userRouting?.resumeOnHuman)engine.freshUserBoundary(user(),Date.now()+1);
    else engine.sweep();
    await setImmediate();
  };
  const claim=async()=>{
    assert.equal(read().status,'awaiting_user',read().userRouting?.reason);
    const request_id=read().userRouting!.lease,caller=actor(c);
    const {lease}=await broker.dispatch('native-user.claim',{actor:caller,request_id}) as {lease:string};
    return{actor:caller,request_id,lease};
  };
  const result='question-result:'+id,late='question-late:'+id;
  const results=()=>store.rooms.history(room.id).filter(row=>row.callId===result);
  const health=broker.deliveryHealth;
  function dispatch(){
    for(const {message,delivery} of store.rooms.pendingGroupActivity(x.id)){
      if(message.id!==results()[0]?.id)continue;
      assert.ok(store.rooms.claim(delivery,'native',delivery.attempts));
      assert.ok(store.rooms.transition(delivery,'contextObserved'));
    }
    for(const key of [result,late]){
      const notice=health.get(room.id,x.id,key);
      if(!notice)continue;
      const prepared=health.prepare(room.id,x.id,key,notice.scope);
      if(prepared)health.acknowledge(room.id,x.id,key,'submitted',undefined,prepared.attemptId);
    }
  }
  function delivery(key:string){
    const rows=key===result?results():[];
    assert.ok(rows.length<=1);
    const copy=rows[0]&&store.rooms.delivery({messageId:rows[0].id,membershipId:original.from!});
    const notice=health.noticeState(room.id,x.id,key);
    assert.ok(!copy||!notice,'原结果不能同时走消息与提醒两种途径');
    if(!copy&&!notice)return'none';
    if(copy?.state==='contextObserved'||notice==='submitted')return'sent';
    if(copy?.eligibility==='cancelled'||notice==='denied')return'withdrawn';
    assert.equal(copy?.state??notice,copy?'accepted':'pending');
    return'queued';
  }
  function actual():QuestionState{
    const q=read(),origin=store.cooperationFor(x.id)?.membershipId===original.from;
    const status=q.status==='timed_out'?'expired':q.status==='awaiting_user'?q.claimedForm?'form':'needsUser':
      q.status==='needs_user'?q.claimedForm?'interrupted':'needsUser':q.status;
    const resultState=delivery(result);
    return{origin,target:store.cooperationFor(target.id)?.membershipId===original.to,paused:store.rooms.room(room.id)!.paused,
      off:!store.peer(x.id).enabled,windowOff:!store.peer(c.id).enabled,past:q.expiresAt<=Date.now(),status,
      result:!origin&&status==='cancelled'&&resultState==='none'?'withdrawn':resultState,opinion:delivery(late),
      toast:!!q.claimedForm&&(status==='cancelled'||status==='expired')};
  }
  const native=(broker as unknown as {roomServices:RoomServices}).roomServices.nativeUser;
  return{store,broker,room,c,x,target,id,actor,read,present,claim,dispatch,actual,native,results};
}

for(const restart of [false,true])test('停用原窗口时隐藏已领表单，状态轮询不撤销租约，恢复后仍可提交'+(restart?'（含重启）':''),async t=>{
  const f=setup(t),{broker,store,c,native,read}=f;
  await f.present(true);
  const form=await f.claim(),saved=read().claimedForm;
  store.updatePeer(c.id,{enabled:false});
  const submit=()=>broker.dispatch('native-user.answer',{...form,action:'accept',content:{choice:'乙'}});
  await broker.dispatch('status',{actor:form.actor});
  assert.deepEqual(native.snapshot(c.id),[]);assert.deepEqual(native.status(c.id),[]);
  assert.throws(()=>native.claim(form.actor,form.request_id),{code:'native_request_expired'});
  assert.equal((await submit() as {code:string}).code,'member_disabled');
  await setImmediate();assert.equal(native.hasRequest(form.request_id),true);
  if(restart){broker.questions.stopWaiters();broker.questions.recoverAfterStart();}
  store.updatePeer(c.id,{enabled:true});broker.questions.sweep();await setImmediate();
  assert.deepEqual(read().claimedForm,saved);
  if(restart)assert.equal(f.actual().status,'interrupted');
  else{
    assert.equal(read().userRouting!.lease,form.request_id);
    assert.equal(native.status(c.id)[0]!.claimed,true);
  }
  assert.deepEqual(await submit(),{applied:true});
  assert.equal(read().status,'answered');assert.deepEqual(read().answers?.choice?.answers,['乙']);
  assert.equal(f.results().length,1);
});

test('已有表单在提问人停用期间禁止新领取，已领表单过期后超时结果与补充意见各排一次',async t=>{
  const f=setup(t),{broker,store,room,x,c,read,native}=f;
  const notices=()=> (broker as unknown as {roomNotices(peer:Peer):{id:string}[]}).roomNotices(c).map(row=>row.id);
  await f.present(true);
  const request_id=read().userRouting!.lease;
  store.updatePeer(x.id,{enabled:false});
  assert.deepEqual(native.status(c.id),[]);assert.deepEqual(native.snapshot(c.id),[]);
  assert.ok(!notices().includes(request_id));assert.equal(broker.deliveryHealth.noticeState(room.id,c.id,request_id),'pending');
  await assert.rejects(broker.dispatch('native-user.claim',{actor:f.actor(c),request_id}),{code:'native_request_expired'});
  assert.equal(read().claimedForm,undefined);
  store.updatePeer(x.id,{enabled:true});await f.present(false);
  assert.ok(notices().includes(request_id));
  const form=await f.claim(),deadline=read().expiresAt;
  store.updatePeer(x.id,{enabled:false});store.updatePeer(c.id,{enabled:false});
  t.mock.method(Date,'now',()=>deadline);
  await broker.dispatch('status',{actor:form.actor});await setImmediate();
  assert.equal(read().status,'awaiting_user');assert.equal(read().claimedForm?.id,form.lease);
  broker.questions.stopWaiters();broker.questions.recoverAfterStart();
  store.updatePeer(c.id,{enabled:true});
  const late=()=>broker.dispatch('native-user.answer',{...form,action:'accept',content:{choice:'乙'},source:'mod'});
  assert.deepEqual(await late(),{applied:false,recorded:true,user_text:'这个问题已过期，你的回答会作为补充意见转给提问的成员。'});
  assert.equal(read().status,'timed_out');assert.equal(read().answers,undefined);
  assert.equal(f.actual().result,'queued');assert.equal(f.actual().opinion,'queued');
  const result=JSON.parse(f.results()[0]!.body);
  assert.equal(result.status,'timed_out');assert.equal(result.late_user_answer,undefined);
  store.updatePeer(x.id,{enabled:true});broker.questions.sweep();
  assert.deepEqual(await late(),{applied:false,recorded:true});assert.equal(f.results().length,1);
  f.dispatch();
  assert.equal(f.actual().result,'sent');assert.equal(f.actual().opinion,'sent');
});

test('迟到意见排队后原提问人离房，重入不接收超时结果或意见',async t=>{
  const f=setup(t),{broker,store,x,room,read}=f;
  await f.present(true);
  const form=await f.claim(),deadline=read().expiresAt;
  store.updatePeer(x.id,{enabled:false});t.mock.method(Date,'now',()=>deadline);
  const submit=()=>broker.dispatch('native-user.answer',{...form,action:'accept',content:{choice:'甲'}});
  assert.deepEqual(await submit(),{applied:false,recorded:true});
  assert.equal(f.actual().opinion,'queued');
  store.rooms.leave(room.id,x.id);store.rooms.join(room.id,x.id);store.updatePeer(x.id,{enabled:true});
  broker.questions.sweep();
  assert.equal(f.actual().result,'withdrawn');assert.equal(f.actual().opinion,'withdrawn');
  await assert.rejects(submit(),{code:'native_request_expired'});
  assert.equal(f.results().length,1);
});

test('重启后关窗只释放匹配的原租约，再次展示前后均不接受旧答案',async t=>{
  const f=setup(t),{broker,read}=f;
  await f.present(true);
  const form=await f.claim();
  broker.questions.stopWaiters();broker.questions.recoverAfterStart();
  await assert.rejects(broker.dispatch('native-user.release',{...form,lease:randomUUID()}),{code:'native_request_expired'});
  assert.equal(read().claimedForm?.id,form.lease);
  assert.deepEqual(await broker.dispatch('native-user.release',form),{pending:true});
  assert.equal(read().claimedForm,undefined);
  const submit=(lease:typeof form)=>broker.dispatch('native-user.answer',{...lease,action:'accept',content:{choice:'甲'}});
  await assert.rejects(submit(form),{code:'native_request_expired'});
  await f.present(true);
  const next=await f.claim();
  await assert.rejects(submit(form),{code:'native_request_expired'});
  assert.deepEqual(await submit(next),{applied:true});
});

test('表单领取、释放和提交随问答事务回滚，同一事务不重复授权',async t=>{
  const f=setup(t),{store,c,native,read}=f;
  await f.present(true);
  const request_id=read().userRouting!.lease,actor=f.actor(c);
  const claim=()=>native.claim(actor,request_id);
  const rollback=(operation:()=>void)=>assert.throws(()=>store.transaction(()=>{
    operation();throw Error('回滚表单');
  }),/回滚表单/);
  rollback(()=>{claim();assert.throws(claim,{code:'native_request_claimed'});});
  assert.equal(read().claimedForm,undefined);assert.equal(native.status(c.id)[0]!.claimed,false);
  const {lease}=claim(),submit=()=>native.answer(actor,{request_id,lease,action:'accept',content:{choice:'乙'}});
  rollback(()=>{native.release(actor,request_id,lease);assert.throws(submit,{code:'native_request_expired'});});
  rollback(submit);
  await setImmediate();
  assert.equal(native.status(c.id)[0]!.claimed,true);assert.equal(read().claimedForm?.id,lease);
  assert.equal(f.results().length,0);assert.deepEqual(submit(),{applied:true});assert.equal(f.results().length,1);
});

test('窗口停用时离房重入不能继承旧表单的提交权和迟到意见',async t=>{
  const f=setup(t),{store,broker,c,room,read}=f;
  await f.present(true);
  const form=await f.claim(),deadline=read().expiresAt;
  store.updatePeer(c.id,{enabled:false});
  store.rooms.leave(room.id,c.id);store.rooms.join(room.id,c.id);
  await broker.dispatch('status',{actor:form.actor});
  store.updatePeer(c.id,{enabled:true});
  const submit=()=>broker.dispatch('native-user.answer',{...form,action:'accept',content:{choice:'甲'}});
  await assert.rejects(submit(),{code:'native_request_expired'});
  assert.equal(read().status,'cancelled');assert.equal(read().terminalReason,'window_left');
  t.mock.method(Date,'now',()=>deadline);
  await assert.rejects(submit(),{code:'native_request_expired'});
  assert.equal(read().lateUserAnswer,undefined);
});

test('离房超过保留期后才结清问题，只有原收发资格从结清起再保留一期',t=>{
  t.mock.timers.enable({apis:['Date'],now:1000000});
  const f=setup(t),{store,broker,room,x,target,id,read}=f;
  const membership=store.questionMemberships(id)!,old=[membership.from!,membership.to!];
  const policy={historyMaxAgeMs:1000,maxMessages:0,maxQuestions:0};
  const clock=(member:string)=>store.setting<number>('membershipSettled:'+member);
  const retained=()=>store.rooms.members(room.id,true).filter(member=>old.includes(member.id)).length;
  for(const peer of [x,target]){store.rooms.leave(room.id,peer.id);store.rooms.join(room.id,peer.id);}
  t.mock.timers.tick(read().expiresAt-Date.now()+policy.historyMaxAgeMs+1);
  store.maintain(policy);
  assert.equal(read().status,'pending');assert.equal(retained(),2);
  assert.throws(()=>store.transaction(()=>{broker.questions.sweep();throw Error('回滚结清');}),/回滚结清/);
  assert.deepEqual(old.map(clock),[undefined,undefined]);
  broker.questions.sweep();
  const settled=Date.now();
  assert.equal(read().status,'cancelled');assert.deepEqual(old.map(clock),[settled,settled]);
  for(const peer of [x,target])assert.equal(clock(store.cooperationFor(peer.id)!.membershipId!),undefined);
  t.mock.timers.tick(1);store.saveQuestion(read());store.maintain(policy);
  assert.throws(read,{code:'question_missing'});assert.equal(retained(),2);
  t.mock.timers.tick(policy.historyMaxAgeMs-1);store.maintain(policy);assert.equal(retained(),2);
  t.mock.timers.tick(1);store.maintain(policy);assert.equal(retained(),0);
});

for(const [name,frames] of modelTraces<QuestionState>('membershipQuestion'))test('成员问答和原生表单轨迹 '+name,async t=>{
  const f=setup(t),{store,broker,room,target,c,x,id,read}=f,engine=broker.questions;
  const deadline=read().expiresAt;
  let form:Awaited<ReturnType<typeof f.claim>>|undefined,previous:string|undefined;
  let departed:Peer|undefined,feedback=0;
  for(const [index,{event,state}] of frames.entries()){
    const why=name+' / '+index+' '+event;
    switch(event){
      case 'init':break;
      case 'fallback':await f.present(false);break;
      case 'freshUser':case 'present':
        await f.present(true);
        if(!store.rooms.room(room.id)!.paused){
          previous=form?.lease;form=await f.claim();
          assert.notEqual(previous,form.lease);
        }
        break;
      case 'pause':case 'resume':store.rooms.setPaused(room.id,event==='pause');break;
      case 'disable':case 'enable':store.updatePeer(x.id,{enabled:event==='enable'});break;
      case 'disableWindow':case 'enableWindow':store.updatePeer(c.id,{enabled:event==='enableWindow'});break;
      case 'loseTarget':case 'loseOrigin':
        departed=event==='loseTarget'?target:x;store.rooms.leave(room.id,departed.id);break;
      case 'archive':store.rooms.archive(room.id);break;
      case 'rejoin':
        if(store.rooms.room(room.id)!.archived)assert.throws(()=>store.rooms.join(room.id,departed!.id),{code:'room_membership_changed'});
        else store.rooms.join(room.id,departed!.id);
        break;
      case 'restart':engine.stopWaiters();engine.recoverAfterStart();break;
      case 'continue':{
        const old=store.bindings.current(c.id)!,epoch=randomUUID();
        store.transaction(()=>{
          store.bindings.save({...old,epoch});
          store.saveEndpoint({...store.endpoint(c.id)!,bindingEpoch:epoch});
          store.rotateContext(c.id,old,'fork',{continuation:true});
        });
        break;
      }
      case 'rollback':
        assert.throws(()=>store.transaction(()=>{store.rooms.leave(room.id,x.id);engine.sweep();throw Error('撤销离房');}),/撤销离房/);
        break;
      case 'release':await broker.dispatch('native-user.release',form);break;
      case 'deadline':t.mock.method(Date,'now',()=>deadline);break;
      case 'dispatch':f.dispatch();break;
      case 'memberAnswer':{
        const submit=()=>engine.answer(target,f.actor(target),{request_id:id,answers:{choice:{answers:['甲']}}});
        if(store.rooms.room(room.id)!.paused)assert.throws(submit,{code:'question_expired'});else submit();
        break;
      }
      case 'wrongLease':case 'userAnswer':{
        const before=read(),lease=event==='wrongLease'?previous??randomUUID():form!.lease;
        const submit=()=>broker.dispatch('native-user.answer',{...form,lease,action:'accept',content:{choice:'乙'},source:'mod'});
        const blocked=event==='wrongLease'||before.status==='cancelled'||before.status==='answered'||
          before.status==='needs_user'&&!before.claimedForm;
        if(!store.peer(c.id).enabled)assert.equal((await submit() as {code:string}).code,'member_disabled');
        else if(blocked)await assert.rejects(submit);
        else{
          const receipt=await submit() as {user_text?:string};
          if(receipt.user_text){assert.match(receipt.user_text,/已过期.*补充意见/);feedback++;}
          assert.equal(feedback,before.expiresAt<=Date.now()?1:0);
        }
        break;
      }
      default:assert.fail(why);
    }
    engine.sweep();
    assert.equal(read().expiresAt,deadline,why);
    assert.deepEqual(f.actual(),state,why);
  }
});
