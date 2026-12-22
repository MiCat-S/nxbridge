import test from 'node:test';
import assert from 'node:assert/strict';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { ElicitRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { fixture } from './support/broker-fixture.js';
import { registration } from './support/registration.js';
import {BridgeError,DeliveryError} from '../shared/errors.js';
import { runtimeProfile } from '../broker/profiles/runtime-profile.js';
import { deliveryClockView, healthClockView, incidentClockView, integrationIssueClockView, modelCheckpointResult, modelConfigResult, modelError, modelPeerName, modelRecoveryResult, modelSelectionResult, modelStatus, modelToolResult, nativeIssueClockView, pairCandidateClockView, pairLossClockView, profileClockView, recoveryClockView, retryClock } from '../integration/mcp/model-output.js';
import { errorLine } from '../integration/mcp/model-error.js';
import { threadRegistration } from '../hosts/codex/adapter.js';
import { formatStatus, formatQuestion } from '../integration/mcp/presentation.js';
import { serveMcp } from '../integration/mcp/server.js';
import { mod, type ModExecution } from '../integration/mod/mod-control.js';
import { BrokerSession } from '../ipc/ipc.js';
import { RpcClient } from '../ipc/rpc.js';
import { temporary } from './support/temporary.js';

const exact='2026-12-07T04:05:06.999Z',second='2026-12-07T04:05:06Z',at=Date.parse(exact);

test('有空投影时不从原始诊断重建静默文案，保留命令、时钟和操作所需的标识',()=>{
  const stale='不应转述的旧说明',copy={zh:stale,en:stale},diagnostic={message:stale,status_text:copy};
  const member={member_id:'x',id:'x',name:'成员',host:'codex',partner_profile:{at,unknown_at:at,tier_notice:{message:stale},tier_diagnostic:{message:stale},warnings:[stale],failure_text:copy},
    recovery:{state:'recovering',user_step:stale},hosting:{delivery_hold:{code:'held',status:stale}},delivery_wait:{message:stale,since:at,open_command:'nxbridge open codex'},
    mod_reload_restart:diagnostic,claude_context_hold:copy,claude_auto_mode:diagnostic,completion_guard:{user_text:stale,state:'pending'}};
  const common={problems:[],self:member,formation_plan:{...diagnostic,plan_id:'plan'},agy_enrollment:diagnostic,agy:diagnostic,
    permission_guidance:diagnostic,permission_edges:[diagnostic],integrationIssues:[{...diagnostic,code:'mod_stale',human_message:stale,model_message:stale}],
    incidents:[{message:stale,userText:stale,action:{owner:'auto',text:stale},since:at,lastFailureAt:at}]};
  for(const raw of [{...common,paired:true,partner:member},{...common,room:{kind:'room'},members:[member]}]){
    const before=structuredClone(raw),model=modelStatus(raw) as any,shown=model.members?.[0]??model.partner;
    assert.deepEqual(raw,before);assert.deepEqual(model.problems,[]);assert.ok(!JSON.stringify(model).includes(stale));
    assert.equal(shown.delivery_wait.open_command,'nxbridge open codex');assert.equal(shown.delivery_wait.since,second);
    assert.equal(model.formation_plan.plan_id,'plan');assert.equal(model.incidents[0].since,second);
    assert.equal(model.integrationIssues[0].code,'mod_stale');assert.equal(shown.partner_profile.at,second);assert.equal(shown.partner_profile.unknown_at,second);
  }
});

test('Gemini 恢复事件仅有编号时仍能交给模型，不伪造托管重试记录',()=>{
  const value={member_id:'g',incident:{incident_id:'当前事件'},recovery:{retryIncidentId:'当前事件'}};
  assert.deepEqual(modelToolResult('recover_partner',value),value);
});

test('模型观测缺省保留、显式清空、换模型清除旧 effort，数字零不丢',async t=>{
  const {store,broker,x}=fixture(t),actor={host:'codex',sessionId:'x',callId:'profile'};
  assert.deepEqual(runtimeProfile({model:'a',effort:0},{}),{model:'a',effort:0});
  assert.deepEqual(runtimeProfile({model:'a',effort:'high'},{model:'b'}),{model:'b'});
  assert.deepEqual(runtimeProfile({model:'a',effort:'high'},{model:null}),{});
  store.register(registration('codex','x',{model:'a',effort:0}));store.register(registration('codex','x'));assert.equal(store.peer(x.id).effort,0);
  await broker.dispatch('peer.state',{actor,state:'busy',model:'b'});assert.equal(store.peer(x.id).model,'b');assert.equal(store.peer(x.id).effort,undefined);
  await broker.dispatch('peer.state',{actor,state:'busy',effort:0});assert.equal(store.peer(x.id).effort,0);
  await broker.dispatch('peer.state',{actor,state:'ready',model:null,effort:null});assert.equal(store.peer(x.id).model,undefined);
  const child=store.register(registration('codex','child',{kind:'subagent',parentId:'x'}));
  await assert.rejects(broker.dispatch('peer.state',{actor:{...actor,sessionId:child.sessionId},state:'busy',model:'child-model'}),/子代理/);
  const r=threadRegistration({id:'profile',cwd:x.cwd,model:'observed',reasoningEffort:'high'},'unix://fixture');assert.equal(r?.model,'observed');assert.equal(r?.effort,'high');
  const resumed=threadRegistration({id:'profile',cwd:x.cwd,model:'old',reasoningEffort:'high'},'unix://fixture',{model:'current',reasoningEffort:null});assert.equal(resumed?.model,'current');assert.equal(resumed?.effort,null);
});

test('人类状态精简为中文并转义控制字符，不展开题目或内部结构',async t=>{
  const {store,broker,c,x}=fixture(t);store.pair(c.id,x.id);store.updatePeer(c.id,{name:'搭档\u001b[31m'});
  const created:any=await broker.dispatch('question.create',{actor:{host:'codex',sessionId:'x',callId:'q'},questions:[{id:'q',header:'题',question:'不应在状态里展开的正文'}]});
  const status:any=broker.status({host:'codex',sessionId:'x',callId:'status'}),text=formatStatus(status);
  assert.equal(text.split('\n').length,4);assert.match(text,/待处理问题：1/);assert.match(text,/搭档\\u001b/);assert.doesNotMatch(text,/不应在状态里展开|pair_id|questions|\u001b/);
  assert.match(formatQuestion(store.question(created.request_id)),/等待搭档/);assert.doesNotMatch(formatQuestion(store.question(created.request_id)),/waitingPartner/);
});

test('模型状态只保留活跃问题，题目仅给回答方并采用宿主视图',async t=>{
  const {store,broker,c,x}=fixture(t),actor={host:'codex',sessionId:'x',callId:'question'};store.pair(c.id,x.id);
  store.updatePeer(c.id,{model:'opus',effort:0});
  const q:any=await broker.dispatch('question.create',{actor,questions:[{id:'q',header:'决定',question:'用户原文？',isOther:false,options:[{label:'甲',description:'一'},{label:'乙',description:'二'}]}]});
  const full:any=await broker.dispatch('status',{actor}),small:any=await broker.dispatch('status',{actor,model_view:true});
  assert.ok(full.self.sessionId&&full.self.cwd&&full.pair_id);assert.equal(small.self.sessionId,undefined);assert.equal(small.partner.model,'opus');assert.equal(small.partner.effort,0);
  assert.equal(small.questions[0].questions,undefined);assert.equal(small.questions[0].role,'asker');
  assert.match(small.questions[0].expires_at,/T\d{2}:\d{2}:\d{2}Z$/);
  assert.equal(full.questions[0].expires_at,q.expires_at);assert.match(q.expires_at,/\.\d{3}Z$/);
  for(const key of ['state','sessionId','host','cwd'])assert.equal(small.self[key],undefined);
  for(const key of ['host','name'])assert.equal(small.partner[key],undefined);
  for(const key of ['paused','pending','receive_mode'])assert.equal(small[key],undefined);
  assert.equal(small.pickup,true);
  const respondent:any=await broker.dispatch('status',{actor:{host:'claude',sessionId:'c',callId:'status'},model_view:true});
  assert.equal(respondent.questions[0].role,'respondent');assert.equal(respondent.questions[0].questions[0].question,'用户原文？');assert.equal(respondent.questions[0].questions[0].multiSelect,false);assert.equal(respondent.questions[0].questions[0].id,undefined);
  await broker.dispatch('question.answer',{actor:{host:'claude',sessionId:'c',callId:'answer'},input:{request_id:q.request_id,answers:{'用户原文？':'甲'},rationale:'原始理由'}});
  const done:any=await broker.dispatch('status',{actor,model_view:true});assert.equal(done.questions,undefined);
  const history:any=await broker.dispatch('status',{});assert.equal(history.questions[0].source.kind,'partner');assert.equal(history.questions[0].rationale,'原始理由');assert.equal(history.questions[0].answers.q.answers[0],'甲');
  store.saveEndpoint({...store.endpoint(x.id)!,mode:'embedded'});store.setPaused(true);
  const paused:any=await broker.dispatch('status',{actor,model_view:true});assert.equal(paused.pickup,true);assert.equal(paused.paused,true);
});

test('模型状态截断运行时钟，同时保留原始记录及不透明标识',()=>{
  const nativeIssue={kind:'approval_denied',at,turn_id:exact};
  const health={lastProgressAt:at,lastEventAt:at,observedProgressAt:at,retry:{since:at,message:exact},modelRequest:{at},nativeIssue};
  const recovery={next_at:at,recycle:{since:at,work:{lastProgressAt:at},old_generation:{procStart:exact},revision:exact}};
  const self={id:'self',state:'busy',sessionId:'x',permission_facts:{observed_at:at},native_issue:nativeIssue,health,recovery,partner_profile:{at},delivery_wait:{since:at,turn_id:exact}};
  const incident={code:'runtime',since:at,lastFailureAt:at,retryAt:at},degraded={retryAt:at};
  const issue={code:'hooks_refresh_pending',work_blocker:{first_observed_at:at,process_id:exact}};
  const raw={paired:true,self,partner:{id:'partner'},incidents:[incident],degraded:[degraded],integrationIssues:[issue],notes:[{text:exact}]};
  const before=structuredClone(raw),shown=modelStatus(raw) as any;
  assert.deepEqual(shown.self.health,{
    lastProgressAt:second,lastEventAt:second,observedProgressAt:second,retry:{since:second,message:exact},
    modelRequest:{at:second},nativeIssue:{...nativeIssue,at:second},
  });
  assert.equal(shown.self.permission_facts.observed_at,second);
  assert.equal(shown.self.native_issue.at,second);assert.equal(shown.self.partner_profile.at,second);
  assert.deepEqual(shown.self.delivery_wait,{since:second,turn_id:exact});
  assert.deepEqual(shown.self.recovery,{next_at:second,recycle:{...recovery.recycle,since:second,work:{lastProgressAt:second}}});
  assert.deepEqual(shown.incidents,[{...incident,since:second,lastFailureAt:second,retryAt:second}]);
  assert.deepEqual(shown.degraded,[{retryAt:second}]);
  assert.deepEqual(shown.integrationIssues,[{...issue,work_blocker:{...issue.work_blocker,first_observed_at:second}}]);
  assert.deepEqual(shown.notes,raw.notes);assert.deepEqual(raw,before);
  const unpaired={paired:false,self,pair_lost:{reason:'session_deleted',at,replacement:{state:'failed',next_at:at}},window_recovery:{state:'verifying',proofDeadline:at}};
  const lost=modelStatus(unpaired) as any;
  assert.equal(lost.pair_lost.at,second);assert.equal(lost.pair_lost.replacement.next_at,second);
  assert.equal(lost.window_recovery.proofDeadline,second);assert.match(lost.notice,/retry at 2026-12-07T04:05:06Z$/);
  const terminal={...unpaired,pair_lost:{...unpaired.pair_lost,replacement:{state:'failed',terminal:true,next_at:Number.MAX_SAFE_INTEGER}}};
  assert.equal((modelStatus(terminal) as any).pair_lost.replacement.next_at,Number.MAX_SAFE_INTEGER);
});

test('各模型展示入口保留旧记录的缺失、空值和无效时钟，不影响操作回执',()=>{
  for(const value of [undefined,null,'旧记录未提供日期',Number.MAX_SAFE_INTEGER]){
    const stamped={at:value},health={lastProgressAt:value,lastEventAt:value,observedProgressAt:value,retry:{since:value},modelRequest:stamped,nativeIssue:stamped};
    const incident={since:value,lastFailureAt:value,retryAt:value},loss={at:value,replacement:{next_at:value}};
    const recovery={next_at:value,recycle:{since:value,work:{lastProgressAt:value}}};
    const candidate={observed_at:value,activity_at:value,opened_at:value};
    const delivery={partner_runtime:{checked_at:value,functionalSuccessAt:value,incident},native_issue:stamped,
      delivery_wait:{since:value},launchFailure:stamped,launch_precondition:stamped,claude_auto_mode:{at:value,denied_at:value,phase_at:value,idle_at:value}};
    const cases:[(raw:any)=>unknown,any][]=[
      [profileClockView,stamped],[nativeIssueClockView,stamped],[healthClockView,health],[incidentClockView,incident],
      [pairLossClockView,loss],[recoveryClockView,recovery],
      [modelRecoveryResult,{incident:{openedAt:value,updatedAt:value,nextAt:value,attempts:[stamped]},recovery}],
      [integrationIssueClockView,{code:'hooks_refresh_pending',work_blocker:{first_observed_at:value}}],
      [pairCandidateClockView,candidate],[deliveryClockView,delivery],
      [modelSelectionResult,{...delivery,expires_at:value,proof_deadline:value,candidates:[candidate],pair_lost:loss}],
      [modelCheckpointResult,{registeredAt:value}],[modelConfigResult,{expiresAt:value}],
    ];
    for(const [render,raw]of cases){
      const original=structuredClone(raw);assert.deepEqual(render(raw),original,render.name);assert.deepEqual(raw,original);
    }
    assert.equal(retryClock(value as any),value);
    assert.deepEqual((modelStatus({self:{id:'self',health}}) as any).self.health,health);
    assert.equal((modelToolResult('answer_question',{expires_at:value}) as any).expires_at,value);
  }
});

test('模型工具只转换各自的时钟，保留配置值、问答原文和回收证据',()=>{
  const payload={at,expires_at:exact,question:exact};
  const question={expires_at:exact,answers:payload,annotations:payload,source:payload,rationale:exact};
  const config={expiresAt:at,diff:[{before:payload,after:payload}],questionTimeoutMs:4321};
  const recycle={decision:{facts:exact,revision:exact,since:at}},proof={procStart:exact};
  const incident={openedAt:at,updatedAt:at,nextAt:0,attempts:[{at,reason:exact}],recycle,proof};
  const recovery={next_at:Number.MAX_SAFE_INTEGER,recycle:{since:at,work:{lastProgressAt:at},revision:exact}};
  const autoMode={at,denied_at:at,phase_at:at,idle_at:at,source_epoch:exact};
  const send={partner_runtime:{checked_at:at,functionalSuccessAt:at,incident:{since:at,lastFailureAt:at,retryAt:at}},
    native_issue:{at},launchFailure:{at,message:exact},launch_precondition:{at,message:exact},claude_auto_mode:autoMode,message:exact};
  const cases=[
    ['answer_question',question,{...question,expires_at:second}],
    ['config',config,{...config,expiresAt:second}],
    ['checkpoint',{registeredAt:exact,path:exact},{registeredAt:second,path:exact}],
    ['receive_messages',{partner_profile:{at},messages:[payload]},{partner_profile:{at:second},messages:[payload]}],
    ['choose_partner',{expires_at:at},{expires_at:second}],
    ['partner_profile',{at},{at:second}],
    ['recover_partner',{incident,recovery},{
      incident:{...incident,openedAt:second,updatedAt:second,attempts:[{at:second,reason:exact}]},
      recovery:{...recovery,recycle:{...recovery.recycle,since:second,work:{lastProgressAt:second}}},
    }],
    ['send_message',send,{...send,partner_runtime:{checked_at:second,functionalSuccessAt:second,incident:{since:second,lastFailureAt:second,retryAt:second}},
      native_issue:{at:second},launchFailure:{at:second,message:exact},launch_precondition:{at:second,message:exact},
      claude_auto_mode:{...autoMode,at:second,denied_at:second,phase_at:second,idle_at:second}}],
  ] as const;
  for(const [name,raw,expected] of cases){
    const prior=structuredClone(raw);assert.deepEqual(modelToolResult(name,raw),expected,name);assert.deepEqual(raw,prior,name);
  }
});

test('MCP 首信不弹框，恢复配对时表单读取毫秒截止时间，模型显示秒，隐藏 hook 保留原输出',async t=>{
  const candidate={key:'candidate',name:'窗口',generation:exact,observed_at:at,activity_at:at,opened_at:null};
  const selection={status:'selection_required',selection_id:'selection',host:'claude',candidates:[candidate],allowed_actions:['choose','cancel'],pairing_code:'1234',expires_at:Date.now()+110_999};
  let recovering=false;
  const hookOutput={expires_at:exact,hookSpecificOutput:{hookEventName:'PostToolUse',additionalContext:exact}};
  const connection=new BrokerSession(temporary(t)),rpc=new RpcClient(()=>{},()=>{});
  t.mock.method(connection,'connect',async()=>rpc);
  t.mock.method(connection,'request',async(method:string)=>{
    if(method==='mcp.register')return{id:'member',kind:'root'};
    if(['send','pair.selection.resolve','pair.selection.get'].includes(method))return recovering?{...selection,reason:'pair_lost'}:selection;
    if(method==='hook.client.mcp')return{output:hookOutput};
    return{};
  });
  const [clientTransport,serverTransport]=InMemoryTransport.createLinkedPair();
  const server=await serveMcp('codex',{connection,transport:serverTransport,codexRuntime:Promise.resolve({pid:process.pid,procStart:'clock-test',appServer:true,managedDaemon:false})});
  const client=new Client({name:'clock-test',version:'1'},{capabilities:{elicitation:{form:{}}}});
  t.after(async()=>{await client.close();await server.close();rpc.close();});
  let prompt:string|undefined;
  client.setRequestHandler(ElicitRequestSchema,request=>{prompt=request.params.message;return{action:'decline'};});
  await client.connect(clientTransport);
  const meta={threadId:'clock-test',sessionId:'clock-test'};
  const first=await client.callTool({name:'send_message',arguments:{message:'首次发信'},_meta:meta}) as {content:{text:string}[]};
  assert.equal(JSON.parse(first.content[0]!.text).status,'selection_required');
  assert.equal(prompt,undefined);
  recovering=true;
  const result=await client.callTool({name:'send_message',arguments:{message:exact},_meta:meta}) as {isError?:boolean;content:{text:string}[]};
  assert.notEqual(result.isError,true,result.content[0]?.text);
  assert.match(prompt??'',/1 分钟内有效/);
  const reply=JSON.parse(result.content[0]!.text);
  assert.equal(reply.status,'pick_in_chat');
  assert.match(reply.expires_at,/T\d{2}:\d{2}:\d{2}Z$/);
  assert.deepEqual(reply.candidates,[{...candidate,observed_at:second,activity_at:second}]);
  assert.equal(typeof selection.expires_at,'number');assert.equal(candidate.observed_at,at);
  const hook=await client.callTool({name:'nxbridge_hook',arguments:{session_id:'clock-test',hook_event_name:'PostToolUse'},_meta:meta}) as {content:{text:string}[]};
  assert.deepEqual(JSON.parse(hook.content[0]!.text),hookOutput);
});

test('Mod 保留配对中间结果与问答回执精度，直接交付模型时才转换',async t=>{
  const home=temporary(t),record={sessionId:'clock-test',cwd:home,procStart:exact},native={pid:process.pid,parentPid:process.ppid,name:'claude',startedAt:exact};
  const selection={expires_at:at,proof_deadline:at,candidates:[{observed_at:at,activity_at:null,opened_at:at,generation:exact}]};
  const question={expires_at:exact},checkpoint={registeredAt:exact,path:exact};
  const replies:Record<string,unknown>={send:selection,'pair.selection.resolve':selection,'pair.selection.get':selection,'pair.selection.refresh':selection,
    'question.answer':question,'pair.selection.commit':selection,checkpoint,'config.model':{expiresAt:at},'partner.profile':{at}};
  const execution:ModExecution={home,configHome:home,identity:{pid:native.pid,record,native},request:async<T>(method:string)=>(replies[method]??{}) as T};
  const call=async(operation:string)=>{
    const reply=await mod({operation,sessionId:record.sessionId,inbox:'test-inbox',contextStart:false},execution) as {value:unknown};
    return reply.value;
  };
  for(const operation of ['send','selection-resolve','selection-get','selection-refresh','selection-commit'])assert.deepEqual(await call(operation),selection);
  assert.deepEqual(await call('question-answer'),question);
  assert.deepEqual(await call('checkpoint'),{...checkpoint,registeredAt:second});
  assert.deepEqual(await call('config-model'),{expiresAt:second});assert.deepEqual(await call('partner-profile'),{at:second});
  assert.equal(selection.candidates[0]!.observed_at,at);assert.equal(checkpoint.registeredAt,exact);

  const delivery={status:'queued',message_id:'saved',message:exact,partner_runtime:{state:'reachable',checked_at:at,functionalSuccessAt:at,
    incident:{since:at,lastFailureAt:at,retryAt:at}},native_issue:{kind:'approval_denied',at,turn_id:exact},delivery_wait:{since:at}};
  const expected={...delivery,partner_runtime:{...delivery.partner_runtime,checked_at:second,functionalSuccessAt:second,
    incident:{since:second,lastFailureAt:second,retryAt:second}},native_issue:{...delivery.native_issue,at:second},delivery_wait:{since:second}};
  const before=structuredClone(delivery);
  replies.send=delivery;replies['pair.selection.resolve']=delivery;replies['pair.selection.commit']=delivery;
  for(const operation of ['send','selection-resolve','selection-commit'])assert.deepEqual(await call(operation),expected);
  assert.deepEqual(delivery,before);
});

test('模型错误只翻译内部文案，保留 uncertain 和自定义名称',t=>{
  const {c}=fixture(t);
  assert.deepEqual(modelError(new BridgeError('ref_missing','中文错误')),{code:'ref_missing',message:'nxref not found: msg must be in current pair; agent must be own finished subagent (id, not name)'});
  assert.equal(modelError(new DeliveryError('timeout','超时',true)).uncertain,true);
  assert.equal(modelPeerName(c),c.name);assert.equal(modelPeerName({...c,name:'nxbridge · claude 搭档'}),'nxbridge:claude');
  assert.equal(modelPeerName({...c,name:'nxbridge-01234567-89ab-cdef-0123-456789abcdef'}),'nxbridge:claude');
  assert.equal(modelPeerName({...c,name:'用户定制名称'}),'用户定制名称');
});
test('各入口共用的错误行保留重试与开关字段，人类原文和模型提示分开',()=>{
  const busy=JSON.parse(errorLine(Object.assign(new BridgeError('storage_busy','存储正忙'),{uncertain:false,phase:'prepare',operation:'send',sqliteCode:5})));
  assert.deepEqual(busy,{code:'storage_busy',message:'存储正忙',model_message:busy.model_message,uncertain:false,phase:'prepare',operation:'send',sqliteCode:5});
  assert.doesNotMatch(busy.model_message,/\p{Script=Han}/u);
  const off=JSON.parse(errorLine(Object.assign(new BridgeError('member_disabled','已关闭'),{enable_command:'nxbridge on codex --member m'}),false));
  assert.equal(off.enable_command,'nxbridge on codex --member m');assert.equal(off.message,'已关闭');assert.equal('model_message' in off,false);
});

test('read_messages 兼容旧协调器的房间历史，保留回复归属和暂缓原因，不改原账本或旧配对',()=>{
  const message={id:'m',senderId:'s',order:4,intent:'message',body:'完整正文\n第二行',contentType:'text',createdAt:123,
    topicId:'t',inReplyTo:'p',replySource:'explicit'};
  const answered={peerId:'a',state:'responded',addressed:true,replyRequired:true,repliedAt:125,
    replyMessageId:'r',replyResolution:'answered'};
  const held={peerId:'b',state:'held',addressed:false,replyRequired:false,eligibility:'deferred',error:'等待恢复'};
  const raw={room_id:'room',unread_pending:{total:1},messages:[{...message,roomId:'room',senderMembershipId:'sm',
    attachments:[],via:null,callId:'call',deliveries:[
      {...answered,eligibility:'ready',evidence:'原生已确认',epoch:'地址',messageId:'m',attempts:1},
      {...held,replyMessageId:null,repliedAt:null,membershipId:'bm',updatedAt:124}]}]};
  const saved=structuredClone(raw),output=modelToolResult('read_messages',raw);
  assert.deepEqual(output,{...raw,messages:[{...message,deliveries:[answered,held]}]});
  assert.deepEqual(raw,saved);
  assert.equal(modelToolResult('read_messages',output),output);
  const pair={messages:[{message_id:'旧配对',message:'原文'}]};
  assert.equal(modelToolResult('read_messages',pair),pair);
});

test('房间 send_message 精简输出剥离冗余账本并保留 persisted/message_id/tip/unread_pending 及扩展字段，不影响选择和配对形状',()=>{
  const rawRoomSend={
    persisted:true,
    message_id:'11111111-1111-4111-8111-111111111111',
    room_id:'room-1',
    topic_id:'topic-1',
    new_topic:true,
    intent:'message',
    status:'sent',
    model_text:'sent; topic new; to Codex; message_id=11111111',
    resolved_addressees:['Codex'],
    deliveries:[{messageId:'11111111-1111-4111-8111-111111111111',peerId:'p1',state:'accepted',attempts:0}],
    tip:'line1\nline2',
    unread_pending:{total:1,addressed:1,items:[{id:'22222222',from:'Claude',addressed:true,age_s:3}],hint:'unread room msgs waiting; call receive_messages'},
    selection_error:'form_timeout',
    reused:false,
  };
  const compact=modelToolResult('send_message',rawRoomSend) as Record<string,unknown>;
  assert.deepEqual(compact,{
    persisted:true,
    message_id:'11111111-1111-4111-8111-111111111111',
    status:'sent',
    model_text:'sent; topic new; to Codex; message_id=11111111',
    tip:'line1\nline2',
    unread_pending:rawRoomSend.unread_pending,
    selection_error:'form_timeout',
  });
  assert.equal('deliveries' in compact,false);
  assert.equal('reused' in compact,false);
  const reused=modelToolResult('send_message',{...rawRoomSend,reused:true}) as Record<string,unknown>;
  assert.equal(reused.reused,true);
  const selection={status:'selection_required',selection_id:'sel-1',expires_at:at,candidates:[{key:'k',observed_at:at,activity_at:at,opened_at:at}]};
  assert.equal((modelToolResult('send_message',selection) as any).selection_id,'sel-1');
  const claudeFallback=modelToolResult('send_message',{
    ...rawRoomSend,
    tip:'nxbridge tip: cites room msg 22222222 without a reply link\nnxbridge tip: unread (1 addressed/1 total): 22222222 from Claude (3s) (unread room msgs waiting)',
  }) as Record<string,unknown>;
  assert.equal(claudeFallback.tip,'nxbridge tip: cites room msg 22222222 without a reply link','MCP 已有 unread_pending 时剥离 Claude 降级路径的重复未读行');
  const claudeUnreadOnly=modelToolResult('send_message',{
    ...rawRoomSend,
    tip:'nxbridge tip: unread (1 addressed/1 total): 22222222 from Claude (3s) (unread room msgs waiting)',
  }) as Record<string,unknown>;
  assert.equal('tip' in claudeUnreadOnly,false,'仅剩重复未读行时省略空 tip 字段');
  const pairSend={status:'queued',persisted:true,message_id:'pair-msg',tip:'pair tip'};
  assert.deepEqual(modelToolResult('send_message',pairSend),pairSend);
});
