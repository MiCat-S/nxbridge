import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import test,{type TestContext} from 'node:test';
import {promisify} from 'node:util';
import {Client} from '@modelcontextprotocol/sdk/client/index.js';
import {InMemoryTransport} from '@modelcontextprotocol/sdk/inMemory.js';
import {ElicitRequestSchema,type ElicitRequest,type ElicitResult} from '@modelcontextprotocol/sdk/types.js';
import {serveMcp} from '../integration/mcp/server.js';
import {elicitRoomFormation} from '../integration/mcp/room-formation.js';
import {sendOutcome} from '../integration/mcp/send-outcome.js';
import {ClaudeMcpAuthority} from '../hosts/claude/mcp-authority.js';
import {roomAdminArgs,roomCommandArgs,runRoomAdmin,runRoomCommand} from '../app/commands/room-command.js';
import {ensureHome} from '../ipc/home.js';
import {BrokerSession,listenBroker,type brokerCall} from '../ipc/ipc.js';
import {RpcClient} from '../ipc/rpc.js';
import {BridgeError} from '../shared/errors.js';
import {AI_GUIDANCE_TEXT_TABLE} from '../integration/ai-guidance-text.js';
import {CLI_PATH} from '../shared/package-location.js';
import type {RoomFormationPlan,RoomFormationReceipt} from '../shared/room-formation.js';
import {temporary} from './support/temporary.js';
import {formationReceiptModel,formationReceiptText} from '../integration/room-formation-view.js';
import {confirmFormation,type FormationRpc} from '../integration/room-formation-confirm.js';

const actor={host:'codex',sessionId:'root',memberId:'member',callId:'tool-call',binding:{key:'window',epoch:'current'}} as const;
const plan:RoomFormationPlan={plan_id:'plan',version:1,expires_at:Date.now()+600000,status:'pending',slots:[
  {slot_id:'codex',host:'codex',mode:'self',candidates:[]},
  {slot_id:'claude',host:'claude',mode:'choose',candidates:[
    {key:'attach-a',kind:'attach',facts:{name:'窗口甲',owner:'user',cwd:'C:\\工作\\项目'}},
    {key:'new-a',kind:'new',facts:{name:'Claude',owner:'nxbridge',model:'claude-sonnet-4-6'}},
  ]},
  {slot_id:'agy',host:'agy',mode:'choose',candidates:[
    {key:'restore-g',kind:'restore',facts:{name:'模型乙',owner:'nxbridge'}},
    {key:'new-g',kind:'new',facts:{name:'Gemini',owner:'nxbridge'}},
  ]},
]};
const receipt:RoomFormationReceipt={plan_id:plan.plan_id,version:plan.version,status:'committed',room_id:'room',
  members:[{slot_id:'codex',name:'Codex',host:'codex',kind:'self',activation:'live'},
    {slot_id:'claude',name:'窗口甲',host:'claude',kind:'attach',activation:'live'},
    {slot_id:'agy',name:'Gemini',host:'agy',kind:'new',activation:'starting'}],
  draft_sent:false,draft_message_id:'saved-original'};
const meta={threadId:'root',sessionId:'root',callId:actor.callId};
const claudeOrigin={sessionId:actor.sessionId,pid:process.pid,procStart:'claude-test'};
const claudePlan:RoomFormationPlan={...plan,slots:[
  {slot_id:'claude',host:'claude',mode:'self',candidates:[]},plan.slots[2]!,
]};
const claudeReceipt:RoomFormationReceipt={...receipt,draft_sent:true,members:[
  {slot_id:'claude',name:'Claude',host:'claude',kind:'self',activation:'live'},receipt.members[2]!,
]};

type Call={method:string;params:Record<string,any>};
function brokerFixture(options:{initial?:RoomFormationPlan;legacy?:boolean;unsupported?:boolean;changed?:boolean;
  claude?:boolean;unbound?:boolean;pingError?:boolean;
  pendingDraft?:boolean;pendingPlan?:boolean;superseded?:boolean;notReady?:number;deferred?:boolean;failedDraft?:boolean}={}){
  const calls:Call[]=[];
  const claude=options.claude?new ClaudeMcpAuthority():undefined;
  let current=options.initial??(claude?claudePlan:plan),commits=0,notReady=options.notReady??0;
  const call=(async(method:string,params:Record<string,any>={},_options?:unknown)=>{
    if(method==='mcp.register')return{id:actor.memberId,kind:'root',binding:actor.binding};
    if(method==='launch.capture'||method==='messages.pending-hint')return{};
    calls.push({method,params});
    switch(method){
      case'ping':
        if(options.pingError)throw new BridgeError('timeout','未确认组队能力');

        return{capabilities:{room:true,...(options.legacy&&!claude?{}:{formation:1}),...(claude&&!options.legacy?{claude_mcp_formation:1}:{}),
          ...(options.deferred?{formation_queue:true}:{})}};
      case'register':return{id:actor.memberId,kind:'root',sessionId:actor.sessionId,binding:options.unbound?undefined:actor.binding};
      case'claude.mcp.consume':
        claude!.consume(params.origin,params.tool_use_id,params.tool,params.input);
        return{authorized:true};
      case'send':return{status:'formation_required',plan:current,...(options.pendingDraft||options.pendingPlan?
        {reason_code:'formation_pending',pending_plan:true,...(options.pendingDraft?{pending_draft:true}:{})}:{})};
      case'pair.code':return{status:'legacy'};
      case'room.formation.origin':return actor;
      case'room.formation.prepare':
        if(options.unsupported)throw new BridgeError('unknown_method','旧协调器');
        return current;
      case'room.formation.get':return current;
      case'room.formation.refresh':
        return current={...current,version:current.version+1,slots:current.slots.map(slot=>({...slot,
          candidates:slot.candidates.map(candidate=>({...candidate,key:candidate.key+'-fresh'}))}))};
      case'room.formation.form':return{plan_id:current.plan_id,version:current.version,plan:current,
        lease_id:'private-lease-'+current.version,expires_at:current.expires_at};
      case'room.formation.release':return current;
      case'room.formation.cancel':return current={...current,status:'cancelled'};
      case'room.formation.commit':
        if(options.failedDraft)throw Object.assign(new BridgeError('formation_draft_rejected','草稿失效。'),
          {model_message:'The draft original in room plan plan was rejected (ref_missing).',uncertain:false});
        if(notReady>0){
          notReady--;
          throw Object.assign(new BridgeError('formation_candidate_not_ready','所选窗口不可用'),{user_text:'窗口甲还没换上新规则。'});
        }
        if(options.changed&&++commits===1)throw new BridgeError('formation_changed','候选已经变化');
        if(options.superseded){
          current={...current,status:'committed',receipt};
          throw new BridgeError('formation_lease_changed','另一原生表单已提交');
        }
        return{...(claude?claudeReceipt:receipt),version:current.version,...(options.pendingPlan&&!options.pendingDraft?{draft_message_id:undefined}:{})};
      default:throw new BridgeError('unknown_method','未知夹具方法');
    }
  }) as typeof brokerCall;
  return{call,calls,claude,methods:()=>calls.filter(call=>call.method.startsWith('room.formation.')).map(call=>call.method.split('.').at(-1))};
}

async function mcpFixture(t:TestContext,handler?:(request:ElicitRequest)=>ElicitResult|Promise<ElicitResult>,fixture=brokerFixture()){
  const home=temporary(t),connection=new BrokerSession(home),rpc=new RpcClient(()=>{},()=>{});
  if(fixture.claude){
    const before={NXBRIDGE_HOME:process.env.NXBRIDGE_HOME,CLAUDE_CONFIG_DIR:process.env.CLAUDE_CONFIG_DIR,
      CLAUDE_CODE_MESSAGING_SOCKET:process.env.CLAUDE_CODE_MESSAGING_SOCKET};
    Object.assign(process.env,{NXBRIDGE_HOME:home,CLAUDE_CONFIG_DIR:home,CLAUDE_CODE_MESSAGING_SOCKET:home+'/inbox'});
    t.after(()=>{for(const [key,value] of Object.entries(before))if(value===undefined)delete process.env[key];else process.env[key]=value;});
  }
  t.mock.method(connection,'connect',async()=>rpc);
  t.mock.method(connection,'request',async(method:string,params:unknown,options?:{beforeSend?:()=>void})=>{
    options?.beforeSend?.();
    return fixture.call(method,params);
  });
  const [local,remote]=InMemoryTransport.createLinkedPair();
  const server=await serveMcp(fixture.claude?'claude':'codex',{connection,transport:remote,
    claudeRuntime:async()=>({pid:claudeOrigin.pid,record:{...claudeOrigin,cwd:home},
      native:{pid:claudeOrigin.pid,parentPid:process.ppid,name:'claude',startedAt:claudeOrigin.procStart}}),
    codexRuntime:Promise.resolve({pid:process.pid,procStart:'fixture',appServer:true,managedDaemon:false})});
  const client=new Client({name:'formation-test',version:'1'},{capabilities:handler?{elicitation:{form:{}}}:{}});
  if(handler)client.setRequestHandler(ElicitRequestSchema,handler);
  t.after(async()=>{await client.close();await server.close();rpc.close();});
  await client.connect(local);
  let issued=0;
  return{...fixture,client,connection,invoke:async(name='send_message',args:Record<string,unknown>={message:'第一条消息'},child=false)=>{
    const tool_use_id='native-call-'+ ++issued;
    fixture.claude?.issue(claudeOrigin,{tool_use_id,tool_name:'mcp__plugin_nxbridge_bridge__'+name,tool_input:args,
      ...(child?{agent_id:'child'}:{})});
    const result=await client.callTool({name,arguments:args,_meta:fixture.claude?{...meta,'claudecode/toolUseId':tool_use_id}:meta}) as {isError?:boolean;content:{text:string}[]};
    return{isError:result.isError,value:JSON.parse(result.content[0]!.text),text:result.content[0]!.text};
  }};
}

const gemini={getClientCapabilities:()=>({elicitation:{form:{}}}),elicitInput:async()=>assert.fail('Gemini 不调用 MCP 表单')};

test('Claude MCP 只有经原生主会话授权的发信和选择可打开组队表单，提交时沿用同一进程和绑定',async t=>{
  const requests:ElicitRequest[]=[];
  const f=await mcpFixture(t,request=>{requests.push(request);return{action:'accept',content:{agy:'new-g'}};},
    brokerFixture({claude:true,deferred:true}));
  const choose=(await f.client.listTools()).tools.find(tool=>tool.name==='choose_partner')!;
  assert.deepEqual(Object.keys(choose.inputSchema.properties??{}),['mode','plan_id','profiles']);
  assert.equal(choose.description,AI_GUIDANCE_TEXT_TABLE.mcpChoosePartnerRoom);
  for(const [tool,args] of [['send_message',{message:'来自子代理'}],['choose_partner',{mode:'form'}]] as const){
    const denied=await f.invoke(tool,args,true);
    assert.equal(denied.isError,true);assert.equal(denied.value.code,'root_tool_unverified');
  }
  const forged=await f.invoke('choose_partner',{plan_id:'plan',selections:{agy:'new-g'},lease_id:'forged'});
  assert.equal(forged.isError,true);assert.equal(f.calls.some(call=>call.method==='send'),false);
  assert.deepEqual(f.methods(),[]);
  const sent=await f.invoke();
  assert.equal(sent.value.send_outcome,'accepted');assert.equal(sent.value.message_id,'saved-original');
  assert.doesNotMatch(sent.text,/private-lease|credential|bridge|native-call/);
  assert.equal(requests.length,1);assert.equal(requests[0]!.params.mode,'form');
  const registrations=f.calls.filter(call=>call.method==='register');
  assert.equal(registrations[0]!.params.endpoint.mcpForm,undefined);
  const endpoint=registrations.at(-1)!.params.endpoint;
  assert.equal(endpoint.roomCapability,1);assert.equal(endpoint.mcpForm,true);
  assert.equal(endpoint.bridge.pid,process.pid);
  const sender={...actor,host:'claude',formationCapability:2};
  assert.deepEqual(f.calls.find(call=>call.method==='send')!.params.actor,sender);
  assert.deepEqual(f.methods(),['form','commit']);
  for(const call of f.calls.filter(call=>call.method.startsWith('room.formation.'))){
    assert.deepEqual(call.params.actor,sender);
    assert.equal(call.params.source,'mcp');assert.deepEqual(call.params.credential,{bridge:endpoint.bridge});
  }
  assert.deepEqual(f.calls.find(call=>call.method==='room.formation.commit')!.params.selections,{agy:'new-g'});
});

const noForm=(current:RoomFormationPlan,mode:'form'|'grow'):RoomFormationPlan=>({
  ...current,reason_code:'formation_form_unavailable',terminal_command:'nxbridge room '+mode+' --member member --plan plan',
  status_text:{zh:'当前窗口无法展示选择，请到终端接续。',en:'Review the saved plan in a terminal.'},
});

test('Claude MCP 缺少表单仍可发起组队，原稿待确认时接续同一计划',async t=>{
  const initial={...noForm(claudePlan,'form'),draft_pending:true as const};
  const f=await mcpFixture(t,undefined,brokerFixture({claude:true,initial}));
  const sent=await f.invoke();
  assert.equal(sent.value.send_outcome,'held');assert.equal(sent.value.persisted,false);
  assert.equal(sent.value.plan.draft_pending,true);assert.equal(sent.value.plan.terminal_command,initial.terminal_command);
  assert.match(sent.value.message,/Review the saved plan/);assert.doesNotMatch(sent.text,/restore-g|new-g|lease_id/);
  const endpoint=f.calls.filter(call=>call.method==='register').at(-1)!.params.endpoint;
  assert.equal(endpoint.roomCapability,1);assert.equal(endpoint.mcpForm,false);
  assert.equal(f.calls.find(call=>call.method==='send')!.params.actor.formationCapability,1);
  assert.equal(f.calls.find(call=>call.method==='send')!.params.actor.formationForm,false);
  const continued=await f.invoke('choose_partner',{plan_id:initial.plan_id});
  assert.equal(continued.value.plan.terminal_command,initial.terminal_command);
  assert.deepEqual(f.methods(),['get']);assert.equal(f.calls.some(call=>call.method==='pair.code'),false);
});

test('Claude MCP 无表单时查看排队、受阻和已结束的计划都不返回候选',async t=>{
  const current={...claudePlan};
  const f=await mcpFixture(t,undefined,brokerFixture({claude:true,deferred:true,initial:current}));
  for(const status of ['queued','blocked','cancelled','expired'] as const){
    current.status=status;
    const {value,text}=await f.invoke('choose_partner',{plan_id:current.plan_id});
    assert.equal(value.plan.plan_id,current.plan_id);
    assert.equal(value.plan.status,status);
    assert.doesNotMatch(text,/"slots"|restore-g|new-g|lease_id/);
  }
});

test('仅无表单显式管理排队或受阻计划时保留可选终端入口，别处已有表单则不领取',async t=>{
  const command=noForm(claudePlan,'grow').terminal_command!;
  const current:RoomFormationPlan={...claudePlan,status:'queued',form_unavailable:true,terminal_command:command,
    reason_code:'waiting_rules',draft_pending:true};
  const f=await mcpFixture(t,undefined,brokerFixture({claude:true,initial:current,deferred:true,pendingDraft:true}));
  const first=await f.invoke('choose_partner',{mode:'grow'});
  assert.match(first.value.message,/automatically.*no action is needed/);
  assert.doesNotMatch(first.text,/terminal_command|form_unavailable|room grow|restore-g/);
  for(const status of ['queued','blocked'] as const){
    current.status=status;
    const {value,text}=await f.invoke('choose_partner',{plan_id:current.plan_id});
    assert.equal(value.plan.terminal_command,command);
    assert.equal(value.plan.reason_code,'waiting_rules');
    assert.match(value.message,/optionally keep, cancel or re-check.*room grow --member member --plan plan/);
    assert.doesNotMatch(text,/form_unavailable|"slots"|restore-g|lease_id/);
    const later=await f.invoke();
    assert.equal(later.value.new_message_queued,false);
    assert.doesNotMatch(later.text,/terminal_command|form_unavailable|room grow|optionally|restore-g/);
  }
  delete current.terminal_command;
  const opened=await mcpFixture(t,()=>assert.fail('不能抢已有管理表单'),brokerFixture({initial:current,deferred:true}));
  const result=await opened.invoke('choose_partner',{plan_id:current.plan_id});
  assert.equal(result.value.status,'blocked');
  assert.doesNotMatch(result.text,/terminal_command|form_unavailable|room form|optionally|restore-g/);
  assert.deepEqual(opened.methods(),['get']);
  assert.deepEqual(f.methods(),['prepare','get','get']);
});

test('Claude MCP 扩员使用协调器指定的 grow 命令，新发信不能覆盖旧消息',async t=>{
  const initial={...noForm(claudePlan,'grow'),draft_pending:true as const};
  const f=await mcpFixture(t,undefined,brokerFixture({claude:true,initial,pendingDraft:true}));
  const result=await f.invoke('choose_partner',{mode:'grow',profiles:{agy:{model:'user-requested'}}});
  assert.equal(result.value.reason,'unavailable');assert.match(result.value.message,/room grow --member member --plan plan/);
  assert.doesNotMatch(result.text,/room form --member/);
  assert.deepEqual(f.calls.find(call=>call.method==='room.formation.prepare')!.params,
    {actor:{...actor,host:'claude',formationCapability:1,formationForm:false},mode:'grow',requested_profiles:{agy:{model:'user-requested'}}});
  const later=await f.invoke();
  assert.equal(later.value.send_outcome,'rejected');assert.equal(later.value.pending_draft,true);
  assert.equal(later.value.new_message_sent,false);assert.equal(later.value.new_message_queued,false);
  assert.deepEqual(f.methods(),['prepare']);
});

for(const options of [{pingError:true},{unsupported:true},{unbound:true}])test('Claude MCP '+
  (options.pingError?'能力查询失败':options.unsupported?'协调器缺少组队入口':'缺少窗口绑定')+'时不退回配对',async t=>{
  const f=await mcpFixture(t,undefined,brokerFixture({claude:true,...options}));
  assert.equal((await f.invoke('choose_partner',{})).isError,true);
  assert.deepEqual(f.methods(),options.unsupported?['prepare']:[]);
  assert.equal(f.calls.some(call=>call.method==='pair.code'),false);
});

test('旧协调器没有声明 Claude MCP 组队时仍只调用原有配对入口',async t=>{
  const f=await mcpFixture(t,undefined,brokerFixture({claude:true,legacy:true}));
  const legacyChoose=(await f.client.listTools()).tools.find(tool=>tool.name==='choose_partner')!;
  assert.deepEqual(legacyChoose.inputSchema.properties,{});assert.equal(legacyChoose.description,AI_GUIDANCE_TEXT_TABLE.mcpChoosePartnerFallback);
  assert.equal((await f.invoke('choose_partner',{})).value.status,'legacy');
  assert.equal(f.calls.some(call=>call.method==='claude.mcp.consume'||call.params.endpoint?.roomCapability),false);
  assert.deepEqual(f.methods(),[]);
});

test('Claude MCP 在消费主会话凭证后断连，旧调用不能跨连接发起组队',async t=>{
  const f=await mcpFixture(t,undefined,brokerFixture({claude:true}));
  const authority=f.claude!,consume=authority.consume.bind(authority);
  t.mock.method(authority,'consume',(...args:Parameters<typeof consume>)=>{
    consume(...args);f.connection.emit('disconnected');
  });
  const result=await f.invoke();
  assert.equal(result.value.code,'disconnected');assert.equal(result.value.send_outcome,'rejected');
  assert.equal(f.calls.some(call=>call.method==='send'||call.method==='pair.code'),false);
  assert.deepEqual(f.methods(),[]);
});

test('Claude MCP 不支持表单也能接收自动组队和发信回执，不引导用户另开终端',async t=>{
  const initial:RoomFormationPlan={...claudePlan,status:'committed',receipt:claudeReceipt};
  const f=await mcpFixture(t,undefined,brokerFixture({claude:true,initial}));
  const result=await f.invoke();
  assert.equal(result.value.send_outcome,'accepted');assert.equal(result.value.message_id,claudeReceipt.draft_message_id);
  assert.doesNotMatch(result.text,/room form --member|terminal_command/);assert.deepEqual(f.methods(),[]);
});

test('协调器已判定窗口需要终端时，Codex 和 Gemini 都保留计划及扩员命令',async()=>{
  const current=noForm(plan,'grow');
  for(const agy of [false,true]){
    const result=await elicitRoomFormation(gemini,current,async()=>assert.fail('不能再领取表单或排队编号选择'),{},'member',false,agy);
    assert.equal(result.status,'formation_required');
    assert.ok('message' in result);assert.match(result.message,/room grow --member member --plan plan/);
    assert.doesNotMatch(JSON.stringify(result),/room form --member|new-g|attach-a/);
  }
});

test('Gemini 即使声明表单能力也只排队计划编号和版本，旧草稿期间的新消息不会排队',async()=>{
  const calls:Call[]=[];
  const rpc:FormationRpc=async<T>(method:string,params:Record<string,unknown>)=>{
    calls.push({method,params});return{status:'typed_pending'} as T;
  };
  const send=async(earlier:boolean)=>elicitRoomFormation(gemini,
    {status:'formation_required',plan,pending_plan:earlier,pending_draft:earlier},rpc,{},'member',true,true);
  const initial=await send(false);
  assert.deepEqual(calls,[{method:'agy.foreground.formation',params:{plan_id:plan.plan_id,version:plan.version}}]);
  assert.equal(initial.status,'formation_required');
  assert.ok('reason' in initial&&initial.reason==='typed_pending');
  assert.equal(sendOutcome(initial).send_outcome,'held');
  assert.doesNotMatch(JSON.stringify(initial),/room form --member|attach-a|new-g|lease_id/);
  const later=await send(true);
  assert.equal(sendOutcome(later).send_outcome,'rejected');
  assert.ok('message' in later);assert.match(later.message,/earlier draft stays pending.*neither sent nor queued/);
  const queued={...plan,status:'queued' as const,pending_plan:true,reason_code:'waiting_rules'};
  assert.equal((await elicitRoomFormation(gemini,queued,rpc,{},'member',true,true)).status,'queued');
  assert.equal(calls.length,2);
  const management=await elicitRoomFormation(gemini,queued,rpc,{},'member',false,true);
  assert.equal(management.status,'queued');assert.ok('reason' in management&&management.reason==='typed_pending');
  assert.equal(calls.length,3);
});

test('Gemini 窗口无法显示才建议使用原计划的终端入口，已取消时不建议重开',async()=>{
  const request=async(latest:RoomFormationPlan)=>{
    const rpc:FormationRpc=async<T>(method:string)=>{
      if(method==='agy.foreground.formation')throw new BridgeError('unknown_method','旧协调器');
      assert.equal(method,'room.formation.get');return latest as T;
    };
    return elicitRoomFormation(gemini,plan,rpc,{},'member',false,true);
  };
  assert.match(JSON.stringify(await request(plan)),/nxbridge room form --member member --plan plan/);
  const cancelled=await request({...plan,status:'cancelled'});
  assert.equal(cancelled.status,'formation_cancelled');assert.doesNotMatch(JSON.stringify(cancelled),/room form --member/);
});

test('Codex 首次发信由一份原生表单收齐各宿主的选择，模型看不到租约',async t=>{
  const requests:ElicitRequest[]=[];
  const f=await mcpFixture(t,request=>{requests.push(request);return{action:'accept',content:{claude:'attach-a',agy:'new-g',metadata:'扩展'}};});
  const tools=(await f.client.listTools()).tools;
  const choice=tools.find(tool=>tool.name==='choose_partner')!;
  assert.deepEqual(Object.keys(choice.inputSchema.properties??{}),['mode','plan_id','profiles']);
  const forged=await f.invoke('choose_partner',{plan_id:'plan',lease_id:'private-lease-1',selections:{claude:'attach-a'}});
  assert.equal(forged.isError,true);assert.equal(requests.length,0);assert.deepEqual(f.methods(),[]);
  const sent=await f.invoke();
  assert.equal(sent.isError,undefined);
  assert.equal(sent.value.status,'committed');assert.equal(sent.value.draft_message_id,'saved-original');assert.equal(sent.value.draft_sent,false);
  assert.equal(sent.value.send_outcome,'accepted');assert.equal(sent.value.message_id,'saved-original');assert.equal(sent.value.persisted,true);
  assert.doesNotMatch(sent.text,/private-lease/);
  assert.equal(requests.length,1);
  const form=requests[0]!.params;
  assert.equal(form.mode,'form');
  if(form.mode!=='form')return assert.fail('应使用原生表单');
  assert.deepEqual(form.requestedSchema.required,['claude','agy']);
  assert.ok(Object.values(form.requestedSchema.properties).every(field=>!('default' in field)));
  assert.deepEqual(f.methods(),['form','commit']);
  assert.deepEqual(f.calls.find(call=>call.method==='room.formation.commit')?.params,{actor,source:'mcp',
    plan_id:'plan',version:1,lease_id:'private-lease-1',selections:{claude:'attach-a',agy:'new-g'}});
  assert.equal(f.calls.filter(call=>call.method==='send').length,1);
});

for(const action of ['cancel','decline'] as const)test(`Codex 用户表单返回 ${action} 时保留原稿并询问是否重新打开`,async t=>{
  const f=await mcpFixture(t,()=>({action}));
  const result=await f.invoke();
  assert.equal(result.value.status,'formation_required');
  assert.deepEqual(f.methods(),['form','release']);
  assert.equal(f.calls.find(c=>c.method==='room.formation.release')!.params.unanswered,true);
  assert.match(result.value.message,/Ask in chat/);
  assert.doesNotMatch(result.text,/private-lease/);
});

test('用户在任一宿主明确选择跳过才取消整份组队计划',async t=>{
  const f=await mcpFixture(t,request=>{
    const {requestedSchema}=request.params as any;
    for(const id of ['claude','agy'])
      assert.deepEqual(requestedSchema.properties[id].oneOf.at(-1),{const:'skip_formation',title:'这次先不组房间'});
    return{action:'accept',content:{claude:'attach-a',agy:'skip_formation'}};
  });
  assert.equal((await f.invoke()).value.status,'formation_cancelled');
  assert.deepEqual(f.methods(),['form','cancel']);
});

test('候选变化后只刷新一次，并要求用户再次确认新的候选键',async t=>{
  let shown=0;
  const f=await mcpFixture(t,()=>{
    const tail=++shown===1?'':'-fresh';
    return{action:'accept',content:{claude:'attach-a'+tail,agy:'new-g'+tail}};
  },brokerFixture({changed:true}));
  const result=await f.invoke();
  assert.equal(result.value.status,'committed');
  assert.equal(shown,2);
  assert.deepEqual(f.methods(),['form','commit','release','get','refresh','form','commit']);
  const commits=f.calls.filter(call=>call.method==='room.formation.commit');
  assert.equal(commits[1]?.params.lease_id,'private-lease-2');
  assert.deepEqual(commits[1]?.params.selections,{claude:'attach-a-fresh',agy:'new-g-fresh'});
});

test('另一份原生表单已经提交时只读取原回执，旧表单不会抢回租约',async t=>{
  const f=await mcpFixture(t,()=>({action:'accept',content:{claude:'attach-a',agy:'new-g'}}),brokerFixture({superseded:true}));
  assert.equal((await f.invoke()).value.draft_message_id,'saved-original');
  assert.deepEqual(f.methods(),['form','commit','release','get']);
});

for(const repeats of [false,true])test(`等待新规则的候选仍可选，拒绝后只重新确认一次（再次拒绝：${repeats}）`,async t=>{
  const unready={...plan,slots:plan.slots.map(slot=>({...slot,candidates:slot.candidates.map(candidate=>candidate.key==='attach-a'?
    {...candidate,facts:{...candidate.facts,rules_ready:false}}:candidate)}))};
  let shown=0;
  const f=await mcpFixture(t,request=>{
    shown++;
    assert.equal(request.params.mode,'form');
    assert.match(JSON.stringify(request.params.requestedSchema),/尚未确认收到协作规则/);
    if(shown===2)assert.match(request.params.message,/窗口甲还没换上新规则/);
    return{action:'accept',content:shown===1?{claude:'attach-a',agy:'new-g'}:
      {claude:repeats?'attach-a-fresh':'new-a-fresh',agy:'new-g-fresh'}};
  },brokerFixture({initial:unready,notReady:repeats?2:1}));
  const result=await f.invoke();
  assert.equal(shown,2);
  assert.deepEqual(f.methods(),['form','commit','release','get','refresh','form','commit',...(repeats?['release']:[])]);
  assert.equal(result.value.status,repeats?'formation_required':'committed');
  if(repeats){
    assert.equal(result.value.reason,'candidate_not_ready');
    assert.match(result.value.message,/room not formed: a chosen session lacks current rules; plan kept; user may pick another option/);
  }
  assert.doesNotMatch(result.text,/private-lease|userText|user_text/);
});

test('旧草稿所选窗口被拒后只读回计划供用户改选，不触发候选清空时的自动提交',async t=>{
  let shown=0;
  const f=await mcpFixture(t,request=>{
    assert.match(request.params.message,/这条新消息没有发出，也没有排队/);
    if(++shown===2)assert.match(request.params.message,/窗口甲还没换上新规则/);
    return{action:'accept',content:{claude:shown===1?'attach-a':'new-a',agy:'new-g'}};
  },brokerFixture({pendingDraft:true,notReady:1}));
  const {value}=await f.invoke();
  assert.deepEqual(f.methods(),['form','commit','release','get','form','commit']);
  assert.equal(value.status,'formation_previous_draft');
  assert.equal(value.new_message_queued,false);
  assert.equal(f.calls.filter(call=>call.method==='room.formation.commit').at(-1)?.params.selections.claude,'new-a');
});

test('确认旧待发消息的房间时明确说明新消息从未入队',async t=>{
  const f=await mcpFixture(t,request=>{
    assert.match(request.params.message,/这条新消息没有发出，也没有排队/);
    return{action:'accept',content:{claude:'attach-a',agy:'new-g'}};
  },brokerFixture({pendingDraft:true}));
  const {value}=await f.invoke();
  assert.equal(value.status,'formation_previous_draft');
  assert.equal(value.new_message_sent,false);assert.equal(value.new_message_queued,false);
  assert.equal(value.receipt.draft_message_id,'saved-original');
  assert.equal(value.send_outcome,'rejected');assert.equal(value.message_id,undefined);assert.equal(value.persisted,false);
  assert.match(value.message,/Earlier message saved-original/);
  assert.equal(f.calls.filter(call=>call.method==='send').length,1);
});

test('明确选人后旧草稿失效，MCP 只把引用失败归于原稿',async t=>{
  const f=await mcpFixture(t,()=>({action:'accept',content:{claude:'attach-a',agy:'new-g'}}),brokerFixture({pendingDraft:true,failedDraft:true}));
  const {value}=await f.invoke();
  assert.equal(value.code,'formation_draft_rejected');assert.equal(value.send_outcome,'rejected');
  assert.equal(value.persisted,false);assert.equal(value.uncertain,false);
  assert.match(value.message,/draft original.*ref_missing.*earlier draft.*latest message was neither sent nor queued/);
  assert.deepEqual(f.methods(),['form','commit','release']);
});

test('先有手动组房间计划时，完成该计划不会把本次发信当成草稿保存',async t=>{
  const f=await mcpFixture(t,request=>{
    assert.match(request.params.message,/有一个组房间计划还在等确认.*这条消息没有发出，也没有排队/);
    return{action:'accept',content:{claude:'attach-a',agy:'new-g'}};
  },brokerFixture({pendingPlan:true}));
  const {value}=await f.invoke();
  assert.equal(value.status,'formation_previous_plan');
  assert.equal(value.new_message_sent,false);assert.equal(value.new_message_queued,false);
  assert.equal(value.receipt.draft_message_id,undefined);
  assert.match(value.message,/Your latest message was neither sent nor queued. Send it again if still needed./);
  assert.doesNotMatch(value.message,/Earlier message/);
});

test('关闭此前手动计划的表单仍说明本次发信没有排队',async t=>{
  const f=await mcpFixture(t,()=>({action:'cancel'}),brokerFixture({pendingPlan:true}));
  const {value}=await f.invoke();
  assert.equal(value.pending_plan,true);assert.equal(value.pending_draft,undefined);
  assert.match(value.message,/latest message was neither sent nor queued/);
  assert.doesNotMatch(value.message,/earlier draft/);
  assert.deepEqual(f.methods(),['form','release']);
});

test('现代选择入口只传宿主设置，Codex 档位在 RPC 中映射为内部字段',async t=>{
  const f=await mcpFixture(t,undefined);
  const result=await f.invoke('choose_partner',{mode:'grow',profiles:{codex:{model:'gpt-6.2-sol',service_tier:'flex'},agy:{effort:0}}});
  assert.equal(result.value.reason,'unavailable');
  assert.deepEqual(f.calls.find(call=>call.method==='room.formation.prepare')?.params,
    {actor,mode:'grow',requested_profiles:{codex:{model:'gpt-6.2-sol',serviceTier:'flex'},agy:{effort:0}}});
});

test('无法渲染表单时提供原计划的终端入口，有任一不可用成员时不领取表单',async t=>{
  const missing=await mcpFixture(t);
  const result=await missing.invoke();
  assert.match(result.value.message,/nxbridge room form --member member --plan plan/);
  assert.doesNotMatch(result.text,/"slots"|attach-a|restore-g|lease_id/);
  assert.deepEqual(missing.methods(),[]);
  const unavailable={...plan,slots:plan.slots.map(slot=>slot.host==='agy'?{...slot,mode:'unavailable' as const,candidates:[]}:slot)};
  const blocked=await mcpFixture(t,()=>assert.fail('无法组成完整房间时不打开表单'),brokerFixture({initial:unavailable}));
  assert.equal((await blocked.invoke()).value.reason,'blocked');
  assert.deepEqual(blocked.methods(),[]);
});

test('无表单时只报告不可用宿主的阻塞原因，同时保留计划级提示',async t=>{
  const current:RoomFormationPlan={...plan,slots:[
    plan.slots[0]!,{...plan.slots[1]!,reason_code:'inventory_unverified'},
    {...plan.slots[2]!,mode:'unavailable',reason_code:'formation_launch_pending',candidates:[]},
  ]};
  const f=await mcpFixture(t,undefined,brokerFixture({initial:current}));
  const sent=await f.invoke();
  assert.equal(sent.value.reason,'blocked');
  assert.match(sent.value.message,/Gemini.*previous background launch/);
  assert.doesNotMatch(sent.text,/"slots"|attach-a|new-a|lease_id|inventory_unverified|Available sessions could not be verified/);

  current.reason_code='member_disabled';
  current.slots[1]={...plan.slots[1]!,mode:'unavailable',reason_code:'workspace_untrusted',candidates:[]};
  current.slots[2]={...plan.slots[2]!,mode:'unavailable',reason_code:'launch_command_missing',candidates:[],
    status_text:{zh:'请修复 Gemini 的启动路径。',en:'Restore the configured launch path.'}};
  const opened=await f.invoke('choose_partner',{});
  assert.match(opened.value.message,/a member is disabled/);
  assert.match(opened.value.message,/Claude.*workspace trust/);
  assert.match(opened.value.message,/Gemini.*Restore the configured launch path/);
  assert.deepEqual(f.methods(),['prepare']);
});

test('自动组房间回执不领取用户表单，旧协调器仅进入原配对入口',async t=>{
  const automatic=await mcpFixture(t,()=>assert.fail('自动组成的房间不需要表单'),brokerFixture({initial:{...plan,status:'committed',receipt}}));
  const result=await automatic.invoke('choose_partner',{});
  assert.equal(result.value.status,'committed');assert.deepEqual(automatic.methods(),['prepare']);
  for(const options of [{legacy:true},{unsupported:true}]){
    const old=await mcpFixture(t,undefined,brokerFixture(options));
    assert.equal((await old.invoke('choose_partner',{})).value.status,'legacy');
    assert.ok(old.calls.some(call=>call.method==='pair.code'));
  }
});

test('旧自动计划没有待选项时，新发信不提交，显式指定原计划才刷新',async t=>{
  const initial={...plan,slots:plan.slots.map(slot=>slot.mode==='self'?slot:{...slot,mode:'auto_create' as const})};
  const f=await mcpFixture(t,()=>assert.fail('自动槽不领取表单'),brokerFixture({initial,pendingDraft:true}));
  const result=await f.invoke();
  assert.equal(result.value.new_message_queued,false);assert.deepEqual(f.methods(),[]);
  await f.invoke('choose_partner',{plan_id:plan.plan_id});
  assert.deepEqual(f.methods(),['get','refresh']);
  const terminal=brokerFixture({initial});
  await runRoomCommand(roomCommandArgs(['form','--member','member','--plan','plan']),{
    call:terminal.call,
    terminal:{read:async()=>assert.fail('自动槽不用输入编号'),write:()=>{}},
  });
  assert.deepEqual(terminal.methods(),['origin','get','refresh']);
});

test('已授权的自动排队不会弹表单，后续请求可核对或取消原计划',async t=>{
  const queued={...plan,status:'queued' as const,reason_code:'waiting_rules',draft_pending:true as const};
  const automatic=await mcpFixture(t,()=>assert.fail('已排队的自动组房间无需表单'),brokerFixture({initial:queued,deferred:true}));
  const result=await automatic.invoke('choose_partner',{mode:'grow'});
  assert.equal(result.value.status,'queued');assert.deepEqual(automatic.methods(),['prepare']);
  assert.match(result.value.message,/automatically.*no action is needed/);
  assert.equal(automatic.calls.find(call=>call.method==='room.formation.prepare')?.params.actor.formationCapability,2);
  const after=await mcpFixture(t,()=>assert.fail('发信不得打开计划管理表单'),brokerFixture({initial:queued,deferred:true,pendingDraft:true}));
  const later=await after.invoke();
  assert.equal(later.value.status,'queued');assert.equal(later.value.new_message_queued,false);
  assert.deepEqual(after.methods(),[]);
  const manage=await mcpFixture(t,()=>({action:'accept',content:{action:'cancel'}}),brokerFixture({initial:queued,deferred:true}));
  assert.equal((await manage.invoke('choose_partner',{plan_id:'plan'})).value.status,'formation_cancelled');
  assert.deepEqual(manage.methods(),['get','form','cancel']);
});

for(const action of ['dismiss','decline','repick'] as const)test(`原生管理表单与后台提交同时发生时使用真实回执：${action}`,async()=>{
  const queued={...plan,status:'queued' as const,reason_code:'waiting_rules'},calls:string[]=[];
  const rpc:FormationRpc=async<T>(method:string):Promise<T>=>{
    calls.push(method);
    if(method==='room.formation.form')return{plan:queued,lease_id:'lease',expires_at:queued.expires_at} as T;
    return{...queued,status:'committed',receipt} as T;
  };
  const result=await confirmFormation(queued,rpc,'mcp',async()=>({action}));
  assert.equal(result.plan.status,'committed');assert.equal(result.receipt,receipt);
  assert.deepEqual(calls,['room.formation.form',action==='dismiss'?'room.formation.release':'room.formation.cancel']);
});

for(const [mode,input] of [['form','3,1\n1,2\n'],['grow','']] as const)test(`命令行 ${mode} 接受管道输入，读到结尾时不替用户选择`,async t=>{
  const f=brokerFixture(),home=temporary(t);
  await ensureHome(home);
  const server=await listenBroker(home,(method,params)=>f.call(method,params));
  t.after(()=>server.close());
  const work=promisify(execFile)(process.execPath,[CLI_PATH,'room',mode,'--member','member','--plan','plan'],{
    env:{...process.env,NXBRIDGE_HOME:home,CLAUDECODE:'1',CODEX_THREAD_ID:'root'},windowsHide:true,timeout:10000,
  });
  work.child.stdin!.end(input);
  const {stdout}=await work;
  assert.deepEqual(f.methods(),['origin','get','form',input?'commit':'release']);
  assert.equal(f.calls.at(-1)!.params.lease_id,'private-lease-1');
  if(input)assert.deepEqual(f.calls.at(-1)!.params.selections,{claude:'attach-a',agy:'new-g'});
  else assert.match(stdout,/计划保留/);
});

test('终端沿用原计划，拒绝空白和越界编号，只用有效输入提交',async()=>{
  const f=brokerFixture(),input=['','3,1','1,2'],output:string[]=[];
  await runRoomCommand(roomCommandArgs(['form','--member','member','--plan','plan']),{call:f.call,
    terminal:{read:async()=>input.shift()!,write:line=>output.push(line)}});
  assert.deepEqual(f.methods(),['origin','get','form','commit']);
  const commit=f.calls.at(-1)!.params;
  assert.equal(commit.source,'terminal');assert.ok(!('terminal_origin'in commit));
  assert.deepEqual(commit.selections,{claude:'attach-a',agy:'new-g'});
  assert.ok(output.some(value=>value.includes('你的消息已保存，等待成员接收。')));
  assert.ok(output.every(value=>!value.includes('private-lease')));
});

for(const dismiss of [true,false])test(`终端${dismiss?'关闭':'明确取消'}只结算当前租约`,async()=>{
  const f=brokerFixture();
  await runRoomCommand(roomCommandArgs(['grow','--member','member']),{call:f.call,
    terminal:{read:async()=>{if(dismiss)throw new DOMException('终端关闭','AbortError');return 'q';},write:()=>{}}});
  assert.deepEqual(f.methods(),['origin','prepare','form',dismiss?'release':'cancel']);
  const end=f.calls.at(-1)!.params;
  assert.equal(end.lease_id,'private-lease-1');assert.equal(end.version,undefined);
  assert.ok(!('terminal_origin'in end));
});

function roomAdminFixture(status:unknown,writeError?:BridgeError){
  const calls:{method:string;params:unknown;write:boolean}[]=[];
  const call=(async(method:string,params:unknown,options?:{mutation?:boolean})=>{
    calls.push({method,params,write:options?.mutation===true});
    if(method==='status')return status;
    if(writeError)throw writeError;
    return{id:'room-a',revision:4};
  }) as typeof brokerCall;
  return{calls,run:(...args:string[])=>runRoomAdmin(roomAdminArgs(args),call)};
}

test('房间管理命令提交明确成员和已读取版本，可直接从管道调用',async()=>{
  const f=roomAdminFixture({rooms:[{id:'room-a',revision:3}],pairs:[]});
  assert.match(await f.run('create','--member','a','--member','b','--member','c'),/房间已创建.*版本 4/);
  assert.deepEqual(f.calls[0],{method:'room.create',params:{peer_ids:['a','b','c']},write:true});
  for(const action of ['join','leave','pause','resume','archive']){
    const peerParams=action==='join'||action==='leave'?['--member','c']:[];
    await f.run(action,'--room','room-a',...peerParams);
    assert.deepEqual(f.calls.slice(-2),[{method:'status',params:undefined,write:false},
      {method:'room.'+action,params:{room_id:'room-a',revision:3,
        ...(peerParams.length?{peer_id:'c'}:{})},write:true}]);
  }
});

test('房间管理拒绝无效参数、过期版本与不存在的房间，CAS 冲突时不重试',async()=>{
  for(const args of [
    ['create','--member','a'],['create','--member','a','--member','a'],['join','--room','room-a'],
    ['leave','--room','room-a','--member','a','--member','b'],['pause','--room','room-a','--member','a'],
    ['archive','--room','room-a','--revision','9007199254740992'],['resume','--room','room-a','--revision','0'],
  ])assert.throws(()=>roomAdminArgs(args),{code:'invalid_arguments'});
  const f=roomAdminFixture({rooms:[{id:'room-a',revision:3}]},new BridgeError('room_membership_changed','名单刚改变'));
  await assert.rejects(f.run('pause','--room','missing'),{code:'room_missing'});
  await assert.rejects(f.run('leave','--room','room-a','--member','a','--revision','2'),{code:'room_membership_changed'});
  assert.ok(f.calls.every(call=>!call.write));
  await assert.rejects(f.run('leave','--room','room-a','--member','a','--revision','3'),{code:'room_membership_changed'});
  assert.equal(f.calls.filter(call=>call.write).length,1);
  assert.equal(f.calls.at(-1)?.method,'room.leave');
});

test('可按旧配对的已知版本加入成员，退出和归档沿用原解除入口',async()=>{
  const f=roomAdminFixture({pairs:[{id:'pair-a',revision:2},{id:'old-pair'}]});
  await f.run('join','--room','pair-a','--member','c');
  assert.equal((f.calls.at(-1)?.params as {revision:number}).revision,2);
  for(const action of ['leave','archive']){
    await assert.rejects(f.run(action,'--room','pair-a',...(action==='leave'?['--member','a']:[])),/nxbridge unpair --pair pair-a/);
  }
  await assert.rejects(f.run('join','--room','old-pair','--member','c'),{code:'room_revision_required'});
  await f.run('join','--room','old-pair','--member','c','--revision','2');
  assert.equal(f.calls.filter(call=>call.write).length,2);
});

test('扩员回执列出已在房间里的成员：同宿主多成员靠名字区分，离线的说明消息先排队',()=>{
  const receipt:RoomFormationReceipt={plan_id:'p',version:1,status:'committed',room_id:'r',draft_sent:false,members:[
    {slot_id:'codex',member_id:'me',name:'Codex',host:'codex',kind:'self',activation:'live'},
    {member_id:'a',name:'旧窗口',host:'claude',kind:'retained',activation:'live'},
    {member_id:'b',name:'Claude',host:'claude',kind:'retained',activation:'queued'},
    {slot_id:'agy',member_id:'g',name:'Gemini',host:'agy',kind:'new',activation:'starting'}]};
  assert.equal(formationReceiptText(receipt),'已组成房间：Codex（本窗口）、Claude「旧窗口」（已在房间里）、Claude（已在房间里，消息先排队）、Gemini（新建，启动中）。');
  assert.equal(formationReceiptModel(receipt),'Room formed: Codex (codex, you), 旧窗口 (claude, retained, live), Claude (claude, retained, queued), Gemini (agy, new, starting).');
});
