import test,{type TestContext} from 'node:test';
import assert from 'node:assert/strict';
import {AgyAdapter} from '../hosts/agy/adapter.js';
import {observedMemberFacts} from '../broker/rooms/member-facts.js';
import {mod,type ModExecution} from '../integration/mod/mod-control.js';
import {MOD_REVISION} from '../mod-revision.js';
import {fixture} from './support/broker-fixture.js';

const questions=[{header:'范围',question:'选择范围？',options:[{label:'甲',description:'本次'},{label:'乙',description:'全部'}],multiSelect:false}];

async function setup(t:TestContext,enabled=true){
  const f=fixture(t,{claudeSdkUserPrompt:enabled}),{broker,store,c,x}=f,home=broker.home;
  store.updatePeer(x.id,{owner:'nxbridge'});store.pair(c.id,x.id);
  broker.adapters.agy=new AgyAdapter(home,{},async()=>assert.fail('不启动原生模型'));broker.installRoomSupport();
  const record={sessionId:c.sessionId!,cwd:c.cwd,procStart:'test'},submissions:any[]=[];
  const execution:ModExecution={home,configHome:home,identity:{record,pid:process.pid,
    native:{pid:process.pid,parentPid:process.ppid,name:'claude',startedAt:'test'}},
    request:async<T>(method:string,params:unknown)=>{
      if(method==='peer.prompt')submissions.push(params);
      return broker.dispatch(method,params) as Promise<T>;
    }};
  const wire={sessionId:c.sessionId,inbox:'test-inbox',contextStart:false,latchProtocol:1,
    mod_revision:MOD_REVISION,nativeSession:{interactive:false}};
  const start=await mod({...wire,operation:'context-start',contextStart:true,boundary_started_at:Date.now()},execution) as any;
  const binding=start.context.binding,turnScope=start.turnScope,turnFloor=start.turnFloor??0;
  assert.ok(binding&&turnScope);
  const at=Date.now(),turnId='sdk-turn',turnSeq=turnFloor+1;
  const nativeHealth={turnId,turnSeq,turnFloor,state:'running',tools:[],lastProgressAt:at,lastEventAt:at};
  const turn={...wire,binding,turnId,turnSeq,turnScope};
  const report=(state:string,health:object)=>mod({...turn,operation:'state',state,nativeHealth:health},execution);
  const prompt={...turn,operation:'prompt',nativeHealth,
    sdk_user_prompt:true,human_turn_id:turnId,human_input_at:at};
  const submit=(extra:object={})=>mod({...prompt,...extra},execution) as Promise<any>;
  const actor={host:'claude' as const,sessionId:c.sessionId!,binding,turnId,callId:'sdk'};
  const ask=(callId:string,form_supported=true)=>broker.dispatch('question.user',{
    actor:{...actor,callId},version:1,form_supported,questions}) as Promise<any>;
  const checkOrdinary=(value:unknown)=>{
    assert.deepEqual(value,{resumed:true});
    const peer=store.peer(c.id);
    assert.ok((peer.activityAt??0)>0);assert.equal(peer.state,'busy');
    assert.equal(store.setting('questionHumanTurn:'+c.id),undefined);
    assert.equal(broker.turnEnds.budget.humanInputAt(c.id),undefined);
  };
  return{...f,actor,ask,submit,submissions,nativeHealth,report,checkOrdinary};
}

test('SDK 普通输入只给当前根轮次提供问题来源，表单能力、授权和唤醒额度各自独立',async t=>{
  const {submit,submissions,ask,actor,broker,store,c}=await setup(t);
  assert.deepEqual((await submit()).value,{resumed:true});
  const [input]=submissions;
  assert.equal(input.sdk_user_prompt,true);
  for(const field of ['human_origin','composer_credential'])assert.equal(Object.hasOwn(input,field),false);
  assert.equal(broker.turnEnds.budget.humanInputAt(c.id),undefined);
  assert.equal(observedMemberFacts(store,store.peer(c.id)).user_window,'unknown');
  for(const [method,payload] of [['config.human',{args:['list']}],['pair.code.commit',{code:'1234'}],
    ['native-user.status',{source:'mod'}]] as const)
    await assert.rejects(broker.dispatch(method,{actor,origin:'composer',...payload}),{code:'composer_unverified'});
  const text=await ask('no-form',false);
  assert.equal(text.status,'cancelled');assert.equal(text.reason,'window_form_unavailable');
  assert.match(text.model_text,/ask the user in plain text in your reply/);
  assert.equal(text.inline_form,undefined);assert.equal(text.forwarding_member_id,undefined);
  assert.deepEqual(store.waitingQuestions(),[]);
  assert.deepEqual(await ask('no-form'),text,'同一次调用重试不能再开表单');
  const issued=await ask('show');
  assert.ok(issued.inline_form.lease);
  const endpoint=store.endpoint(c.id)!;
  store.saveEndpoint({...endpoint,nativeHealth:{...endpoint.nativeHealth!,turnSeq:input.turnSeq+1,turnId:'next'}});
  assert.equal((await ask('stale')).reason,'user_turn_unverified');
  const unverified=await ask('stale-no-form',false);
  assert.equal(unverified.reason,'user_turn_unverified');
  assert.match(unverified.model_text,/Keep working/);
  assert.doesNotMatch(unverified.model_text,/ask the user in plain text/);

  const result=await broker.dispatch('question.user.submit',{actor:{...actor,callId:'answer'},request_id:issued.request_id,
    lease:issued.inline_form.lease,action:'accept',content:{q1:'乙'}}) as any;
  assert.equal(result.status,'answered');
});

for(const [completion,state] of [['completed','ready'],['interrupted','paused']] as const)
test('SDK 同轮提示迟到仍记录活动，保留终态且不给提问授权：'+completion,async t=>{
  const {submit,nativeHealth,report,ask,broker,store,c}=await setup(t);
  const terminal={...nativeHealth,terminal:true,state:'ready',completion};

  if(state==='paused'){
    await report(state,terminal);
    assert.equal(store.endpoint(c.id)?.claudeTurnSettled,nativeHealth.turnSeq);
  }
  assert.equal(store.peer(c.id).activityAt,undefined);
  assert.deepEqual((await submit({nativeHealth:state==='paused'?nativeHealth:terminal})).value,{resumed:true});
  const peer=store.peer(c.id);
  assert.ok((peer.activityAt??0)>0);
  assert.equal(peer.state,state);
  if(state==='paused')assert.equal(peer.pauseReason,'interrupted');
  assert.equal(store.setting('questionHumanTurn:'+c.id),undefined);
  assert.equal(broker.turnEnds.budget.humanInputAt(c.id),undefined);
  assert.equal((await ask('late')).reason,'user_turn_unverified');
});

test('SDK 输入不恢复等候本人返回的问题，也不触发过期提醒',async t=>{
  const {submit,actor,broker,store,c,x}=await setup(t);
  const origin={peerId:c.id,sessionId:c.sessionId!,endpointEpoch:store.endpoint(c.id)!.epoch,bindingEpoch:actor.binding.epoch};
  const waiting=(callId:string)=>{
    const receipt=broker.questions.requestUser(store.pairFor(x.id)!,x,{host:'codex',sessionId:x.sessionId!,callId},
      {questions:[{id:'choice',header:'范围',question:'选择范围？',isOther:true}]},{mode:'forward',origin,waitForHuman:true});
    return store.question(String(receipt.request_id));
  };
  const expired=waiting('expired'),pending=waiting('pending'),at=Date.now()+1;
  store.saveQuestion({...expired,expiresAt:at-1,status:'timed_out',returnEligible:true});
  assert.deepEqual((await submit({human_input_at:at})).value,{resumed:true});
  assert.equal(store.question(pending.id).status,'needs_user');
  assert.equal(store.question(expired.id).returnedAt,undefined);
  broker.questions.freshUserBoundary(origin,at);
  assert.equal(store.question(pending.id).status,'pending');
  assert.equal(store.question(expired.id).returnedAt,at);
});

test('Mod 缺少 SDK 本轮提问证据只转交普通输入，不能借登记补齐原绑定或范围',async t=>{
  const {submit,submissions,nativeHealth,store,c,ask,checkOrdinary}=await setup(t);
  for(const extra of [{binding:undefined},{turnScope:'old'}])
    assert.equal((await submit(extra)).value.stale,true);
  assert.equal(submissions.length,0);
  assert.equal(store.peer(c.id).activityAt,undefined);
  for(const extra of [{binding:undefined,turnScope:undefined},{turnScope:undefined},
    {nativeHealth:{...nativeHealth,turnFloor:undefined}},{human_turn_id:'other'}]){
    store.updatePeer(c.id,{state:'ready',activityAt:undefined});
    checkOrdinary((await submit(extra)).value);
    const input=submissions.at(-1);
    for(const field of ['sdk_user_prompt','human_turn_id','human_input_at','human_origin','composer_credential'])
      assert.equal(input[field],undefined,field);
  }
  assert.equal((await ask('ordinary')).reason,'user_turn_unverified');
});

test('在途 SDK 输入因关闭或缺少专有证据只记普通活动，仍须通过根窗口与轮次核验',async t=>{
  const {submit,submissions,ask,actor,broker,store,c,x,checkOrdinary}=await setup(t,false);
  checkOrdinary((await submit()).value);
  assert.equal((await ask('disabled')).reason,'user_turn_unverified');
  broker.config.claudeSdkUserPrompt=true;
  const [input]=submissions;
  assert.equal(input.turnFloor,0);
  for(const extra of [{turnFloor:undefined},{human_turn_id:'other'}]){
    store.updatePeer(c.id,{state:'ready',activityAt:undefined});
    checkOrdinary(await broker.dispatch('peer.prompt',{...input,...extra}));
  }
  store.updatePeer(c.id,{state:'ready',activityAt:undefined});
  for(const extra of [{human_origin:'composer'},{composer_credential:{}},{human_input_at:undefined},{human_turn_id:undefined}]){
    await assert.rejects(submit(extra));
    await assert.rejects(broker.dispatch('peer.prompt',{...input,...extra}));
  }
  await assert.rejects(submit({agentId:'child'}),{code:'subagent_denied'});
  for(const extra of [{sessionId:'other'},{memberId:x.id}])
    await assert.rejects(broker.dispatch('peer.prompt',{...input,actor:{...actor,...extra}}),{code:'stale_context'});
  for(const extra of [{actor:{...actor,binding:undefined}},{turnScope:'old'},{turnSeq:input.turnSeq+1},
    {turnFloor:input.turnFloor+1},{actor:{...actor,turnId:'old'},human_turn_id:'old'}])
    assert.deepEqual(await broker.dispatch('peer.prompt',{...input,...extra}),{resumed:false,stale:true});
  assert.equal(store.peer(c.id).activityAt,undefined);
  assert.equal(store.setting('questionHumanTurn:'+c.id),undefined);
  assert.deepEqual(await broker.dispatch('peer.prompt',input),{resumed:true});
  broker.config.claudeSdkUserPrompt=false;
  assert.equal((await ask('revoked')).reason,'user_turn_unverified');
});

test('SDK 同号轮次的终态和窗口换代都使旧来源失效',async t=>{
  const {submit,ask,actor,broker,store,c}=await setup(t);
  await submit();
  const endpoint=store.endpoint(c.id)!;
  store.saveEndpoint({...endpoint,nativeHealth:{...endpoint.nativeHealth!,terminal:true,state:'ready',completion:'completed'}});
  assert.equal((await ask('terminal')).reason,'user_turn_unverified');
  const binding=store.bindings.activate(store.bindings.current(c.id)!,c.id,c.sessionId!,'switch');
  store.saveEndpoint({...endpoint,bindingEpoch:binding.epoch});
  await assert.rejects(ask('old'),{code:'stale_context'});
  const next=await broker.dispatch('question.user',{actor:{...actor,binding,callId:'rebound'},version:1,form_supported:true,questions}) as any;
  assert.equal(next.reason,'user_turn_unverified');
});
