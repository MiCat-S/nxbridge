import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { VERSION } from '../../version.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { CallToolRequestSchema, ListToolsRequestSchema, type CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';
import { z } from 'zod';
import { randomUUID } from 'node:crypto';
import { BrokerSession } from '../../ipc/ipc.js';
import {claudeIdentity,claudeRegistration} from '../../hosts/claude/identity.js';
import {codexProcessIdentity} from '../../process/process.js';
import {BridgeError} from '../../shared/errors.js';
import {AGY_MCP_INSTRUCTIONS,CLAUDE_PARTNER_INSTRUCTIONS,CODEX_MCP_INSTRUCTIONS} from '../instructions.js';
import {type Actor,type Host,type Peer,type RegisterInput} from '../../types.js';
import {bridgeHome,codexHome} from '../../shared/local-paths.js';
import { currentLaunchCapture } from '../../hosts/launch-profiles.js';
import { ASK_TOOL, ANSWER_TOOL, codexAskSchema } from './questions.js';
import { AI_GUIDANCE_TEXT_TABLE, modelToolError } from './model-error.js';
import { modelToolResult } from './model-output.js';
import {committedSendId,sendOutcome} from './send-outcome.js';
import { CONFIGURATION_TOOL } from '../../config/config-in-host.js';
import { processIdentity } from '../../process/process.js';
import { elicitPartner } from '../../broker/pairing/pair-elicitation.js';
import { CHECKPOINT_TOOL } from '../../broker/recovery/recovery.js';
import { READ_MESSAGES_TOOL, readMessagesSchema } from '../../broker/delivery/message-history.js';
import { disabledMember, memberOffResultFor, MEMBER_CONTROL_TOOL, type MemberContext } from '../../broker/member-control.js';
import { memberControlFields } from '../../broker/member-control-target.js';
import { classifyCodexPermission, codexMetadataEvidence } from '../../hosts/codex/codex-permission.js';
import { RECOVER_PARTNER_TOOL, recoverPartnerSchema } from '../../broker/recovery/managed-recovery.js';
import { PARTNER_PROFILE_TOOL, modelProfileEffortJson, modelProfileSchema, partnerProfileAction } from '../../broker/profiles/partner-profile.js';
import { CODEX_HOOK_TOOL, McpHook } from '../hooks/mcp-hook.js';
import { nativeT3ThreadId } from '../../shared/t3-thread.js';
import {claudeRootTool} from '../../hosts/claude/mcp-authority.js';
import {agyMcpLaunch, requireAgyForegroundIdentity, requireAgyMcpIdentity} from './agy-session.js';
import {agyPluginActive,type AgyProcessReader} from '../../hosts/agy/foreground-process.js';
import {IMAGE_LIMITS,IMAGE_MCP_HINT_BYTES} from '../../media/contracts.js';
import {supportsMcpForm,NATIVE_REQUEST_TOOL, nativeRequestInput, resolveInlineQuestion, resolveNativeRequest} from './native-request.js';
import {elicitRoomFormation,formationChooseInput,formationChooseProperties,formationNeeded,prepareMcpFormation} from './room-formation.js';
import {AGY_TOOL_DESCRIPTIONS,AGY_FIELD_DESCRIPTIONS,READ_FIELD_DESCRIPTIONS,ROOM_FIELD_DESCRIPTIONS,AGY_UNKNOWN_TOOL_MESSAGE} from '../room-copy.js';
import {PendingProjectionGate} from '../../broker/rooms/pending-projection.js';

const imageRefsSchema=z.array(z.string().min(1).max(128)).max(IMAGE_LIMITS.count).optional();
const imageRefsJson=(description:string)=>({type:'array',description,maxItems:IMAGE_LIMITS.count,items:{type:'string',minLength:1,maxLength:128}});
const roomToArray={type:'array',minItems:1,items:{type:'string'}};
const roomToField={...roomToArray,type:['string','array'],description:ROOM_FIELD_DESCRIPTIONS.to};
const sendAlternatives=[{required:['message']},{required:['resolves']}];
const sendSchema=z.object({message:z.string().default(''),in_reply_to:z.string().optional(),reply_expected:z.boolean().optional(),
  to:z.union([z.string().min(1),z.array(z.string().min(1)).min(1)]).optional(),close_topic:z.boolean().optional(),image_refs:imageRefsSchema,
  resolves:z.array(z.string().trim().min(1).max(512)).min(1).max(32).optional(),
  required_responders:z.array(z.string().trim().min(1).max(512)).min(1).optional()})
  .refine(input=>input.message.length||input.resolves,'需要消息正文或要处理的请求编号。');
const replyRequestFields={
  resolves:{type:'array',minItems:1,maxItems:32,items:{type:'string'},description:'exact request IDs to resolve; omit message for bookkeeping only'},
  required_responders:{type:'array',minItems:1,items:{type:'string'},description:'each listed addressee must reply; otherwise one addressed member is enough'},
};
const readSchema=readMessagesSchema.extend({image_refs:imageRefsSchema});
const askSchema=codexAskSchema.partial().extend({audience:z.enum(['peer','user']).default('peer'),to:z.string().min(1).optional(),
  task_message_id:z.string().min(1).optional(),replaces_request_id:z.string().min(1).optional(),withdraw:z.boolean().optional()})
  .refine(p=>(p.withdraw?!p.questions&&!!p.replaces_request_id:!!p.questions)&&
    (!p.replaces_request_id||p.audience==='user'&&!p.to&&!p.task_message_id));
const agyAnswerSchema=z.object({request_id:z.string().min(1),action:z.enum(['answer','needs_user']).default('answer'),
  answers:z.record(z.string(),z.object({answers:z.array(z.string()).min(1)})).optional(),rationale:z.string().optional(),source:z.never().optional()});
const readTool={...READ_MESSAGES_TOOL,inputSchema:{...READ_MESSAGES_TOOL.inputSchema,
  properties:{...READ_MESSAGES_TOOL.inputSchema.properties,image_refs:imageRefsJson(READ_FIELD_DESCRIPTIONS.image_refs)}}};
const askTool={...ASK_TOOL,inputSchema:{...ASK_TOOL.inputSchema,required:[],properties:{...ASK_TOOL.inputSchema.properties,
  replaces_request_id:{type:'string',description:'User only. After a return notice, replace your expired question once with updated questions.'},
  withdraw:{type:'boolean',description:'With replaces_request_id, withdraw the expired request. Omit questions only for withdrawal.'},
  audience:{type:'string',enum:['peer','user'],default:'peer',description:'peer (default): engineering question to a member. user: decision only the user can make'},
  to:{type:'string',description:"Member to ask (audience=peer). Omit to ask your verified task giver, or the only other member if the giver is unknown. Otherwise required."},
  task_message_id:{type:'string',description:'ID of the observed member message that assigned this task, if several messages arrived in this turn'}}}};
const agyAnswerTool={...ANSWER_TOOL,description:AGY_TOOL_DESCRIPTIONS.answer_question};
const agyAskTool={...askTool,description:AGY_TOOL_DESCRIPTIONS.ask};

export const MESSAGE_TOOLS=[
  PARTNER_PROFILE_TOOL,
  RECOVER_PARTNER_TOOL,
  MEMBER_CONTROL_TOOL,
  readTool,
  NATIVE_REQUEST_TOOL,

  {name:'send_message',description:'msg member(s); returns once saved, doesnt wait read/reply; saved msgs need no resend/polling, replies/alerts come via nxbridge delivery',inputSchema:{type:'object' as const,properties:{message:{type:'string'},reply_expected:{type:'boolean',description:'true when one addressee must reply; omitted/false for reports or FYI'},in_reply_to:{type:'string',description:ROOM_FIELD_DESCRIPTIONS.in_reply_to},to:roomToField,close_topic:{type:'boolean',description:ROOM_FIELD_DESCRIPTIONS.close_topic},image_refs:imageRefsJson(ROOM_FIELD_DESCRIPTIONS.image_refs),...replyRequestFields},anyOf:sendAlternatives.map(alternative=>({type:'object',...alternative})),additionalProperties:false},annotations:{readOnlyHint:false,destructiveHint:false,openWorldHint:false}},

  {name:'status',description:'members + link state + needs-human flags; doesnt wake anyone',inputSchema:{type:'object' as const,properties:{},additionalProperties:false},annotations:{readOnlyHint:true,openWorldHint:false}},

  {name:'receive_messages',description:'fetch pending member msgs; call when an nxbridge notice says msgs await pickup; otherwise msgs arrive on their own, no polling',inputSchema:{type:'object' as const,properties:{},additionalProperties:false},annotations:{readOnlyHint:false,destructiveHint:false,openWorldHint:false}},
  {name:'choose_partner',description:AI_GUIDANCE_TEXT_TABLE.mcpChoosePartnerFallback,inputSchema:{type:'object' as const,properties:{},additionalProperties:false},annotations:{readOnlyHint:false,destructiveHint:false,openWorldHint:false}},
  {name:'select_partner',description:AI_GUIDANCE_TEXT_TABLE.mcpSelectPartnerFallback,inputSchema:{type:'object' as const,properties:{selection_id:{type:'string'},key:{type:'string'},action:{type:'string',enum:['choose','create','adopt','wait','unpair','cancel']},model:{type:'string'},effort:modelProfileEffortJson},required:['selection_id'],additionalProperties:false},annotations:{readOnlyHint:false,destructiveHint:false,openWorldHint:false}},
];
const agyEffort={anyOf:[{type:'string'},{type:'number',minimum:modelProfileEffortJson.minimum}]};
const agyTools=[...MESSAGE_TOOLS.filter(tool=>['send_message','status','receive_messages','read_messages'].includes(tool.name)).map(tool=>({
  ...tool,description:AGY_TOOL_DESCRIPTIONS[tool.name as keyof typeof AGY_TOOL_DESCRIPTIONS]??tool.description,
  ...(tool.name==='receive_messages'?{annotations:{...tool.annotations,readOnlyHint:true}}:{}),
  ...(tool.name==='send_message'?{inputSchema:{...tool.inputSchema,anyOf:sendAlternatives,properties:{...tool.inputSchema.properties,to:{anyOf:[{type:'string'},roomToArray],description:AGY_FIELD_DESCRIPTIONS.to},image_refs:imageRefsJson(AGY_FIELD_DESCRIPTIONS.image_refs)}}}:{}),
})),{...PARTNER_PROFILE_TOOL,description:AI_GUIDANCE_TEXT_TABLE.agyPartnerProfile,
  inputSchema:{...PARTNER_PROFILE_TOOL.inputSchema,properties:{...PARTNER_PROFILE_TOOL.inputSchema.properties,
    effort:agyEffort,service_tier:{type:'string'}}}},
  RECOVER_PARTNER_TOOL,MEMBER_CONTROL_TOOL,agyAskTool,agyAnswerTool,CHECKPOINT_TOOL];

const agyValue={anyOf:[{type:'string'},{type:'number'},{type:'boolean'},
  {type:'array',items:{anyOf:[{type:'string'},{type:'number'}]}},{type:'object',additionalProperties:{type:'string'}}]};
const configFields=CONFIGURATION_TOOL.inputSchema.properties;
const agyConfig={...CONFIGURATION_TOOL,inputSchema:{...CONFIGURATION_TOOL.inputSchema,properties:{...configFields,
  value:agyValue,edits:{...configFields.edits,items:{...configFields.edits.items,properties:{...configFields.edits.items.properties,value:agyValue}}}}}};
const formationProfiles=formationChooseProperties.profiles;
const agyFormation={...formationChooseProperties,profiles:{...formationProfiles,properties:Object.fromEntries(
  Object.entries(formationProfiles.properties).map(([host,profile])=>[host,{...profile,properties:{...profile.properties,effort:agyEffort}}]))}};
const agyForegroundTools=[...agyTools.map(tool=>tool.name==='ask'?askTool:tool.name==='send_message'?{...tool,
  inputSchema:{...tool.inputSchema,properties:{...tool.inputSchema.properties,to:{anyOf:[{type:'string'},roomToArray],description:ROOM_FIELD_DESCRIPTIONS.to}}}}:tool),
  NATIVE_REQUEST_TOOL,agyConfig,...MESSAGE_TOOLS.filter(tool=>tool.name==='choose_partner').map(tool=>({...tool,
    description:AI_GUIDANCE_TEXT_TABLE.mcpChoosePartnerCodex,inputSchema:{...tool.inputSchema,properties:agyFormation}}))];

export function codexIdentity(meta:Record<string,unknown>,cwd=process.cwd(),runtime:{pid:number;procStart:string;appServer?:boolean;managedDaemon?:boolean}={pid:process.ppid,procStart:''}):{actor:Actor;registration:RegisterInput}{
  if(typeof meta.threadId!=='string'||!meta.threadId)throw new BridgeError('unverified_identity','宿主未提供有效的 Codex threadId。');
  const threadId=meta.threadId,sessionId=typeof meta.sessionId==='string'&&meta.sessionId?meta.sessionId:undefined;
  const details=(meta['x-codex-turn-metadata']??{}) as Record<string,unknown>;
  const evidence=codexMetadataEvidence(details),permission=classifyCodexPermission(evidence);
  const turnId=typeof meta.turnId==='string'?meta.turnId:typeof details.turn_id==='string'?details.turn_id:undefined;
  const roomSupport={roomCapability:1 as const};
  return{actor:{host:'codex',sessionId:threadId,callId:typeof meta.callId==='string'?meta.callId:randomUUID(),...(sessionId&&threadId!==sessionId?{via:threadId}:{}),...(turnId?{turnId}:{})},registration:{host:'codex',sessionId:threadId,cwd,name:'Codex',kind:threadId===sessionId?'root':'unknown',permission,replyContract:1,endpoint:{mode:'embedded',address:'',epoch:`embedded:${runtime.pid}:${runtime.procStart}:${threadId}`,pid:runtime.pid,procStart:runtime.procStart,configHome:codexHome(),configHomeExplicit:!!process.env.CODEX_HOME,processKind:runtime.appServer?'app-server':'foreground',codexPermission:evidence,...roomSupport,...(runtime.managedDaemon?{daemon:{address:'',...evidence}}:{})}}};
}


export function registerMcpIdentity<T=any>(connection:Pick<BrokerSession,'request'>,method:'register'|'mcp.register',input:unknown):Promise<T>{return connection.request<T>(method,input,{timeout:45000});}


export function codexPartnerActor(actor:Actor,registered:{id:string;kind?:Peer['kind'];binding?:Actor['binding']}):Actor{
  if(registered.kind==='subagent'||registered.kind==='unknown'&&actor.via)throw new BridgeError('subagent_denied','Codex 子代理只能向父代理汇报，由独立主会话调用成员工具。');
  if(!registered.kind||!['root','fork'].includes(registered.kind))throw new BridgeError('unverified_identity','尚未核验独立 Codex 主会话身份，不能调用成员工具。');
  const {via,...independent}=actor;
  return{...independent,memberId:registered.id,...(registered.binding?{binding:registered.binding}:{})};
}

export async function serveMcp(host:Host,options:{connection?:BrokerSession;transport?:Transport;codexRuntime?:ReturnType<typeof codexProcessIdentity>;claudeRuntime?:typeof claudeIdentity;agyLaunch?:ReturnType<typeof agyMcpLaunch>;agyPlugin?:{env:NodeJS.ProcessEnv;reader:AgyProcessReader}}={}):Promise<Server>{
  const agyLaunch=host==='agy'?(options.agyLaunch??agyMcpLaunch(options.agyPlugin?.env)):undefined;
  const agyForeground=host==='agy'&&!agyLaunch;
  if(agyForeground&&!await agyPluginActive('mcp',options.agyPlugin?.env,undefined,options.agyPlugin?.reader)){

    const empty=new Server({name:'nxbridge_window',version:VERSION},{capabilities:{tools:{}}});
    empty.setRequestHandler(ListToolsRequestSchema,async()=>({tools:[]}));
    await empty.connect(options.transport??new StdioServerTransport());
    return empty;
  }
  const instructions=host==='agy'?AGY_MCP_INSTRUCTIONS:host==='codex'?CODEX_MCP_INSTRUCTIONS:CLAUDE_PARTNER_INSTRUCTIONS;

  const namespace=process.env.NXBRIDGE_MCP_NAMESPACE;
  const codexNamespace=namespace==='nxbridge'?'nxbridge':'claude';
  const name=host==='codex'?codexNamespace:agyForeground?'nxbridge_window':host==='agy'?'nxbridge':namespace==='bridge'?'bridge':'codex';
  const server=new Server({name,version:VERSION},{capabilities:{tools:{}},instructions});
  let closing=false;
  const connection=options.connection??new BrokerSession();
  const hooks=new McpHook(connection,undefined,codexNamespace),hookReceipts=new Map<string|number,string>();
  const pendingGate=new PendingProjectionGate();
  const brokerCall=<T=any>(method:string,params:unknown={},options:{timeout?:number;mutation?:boolean}={})=>connection.request<T>(method,params,options);
  type RoomCapabilities={room?:boolean;images?:boolean;formation?:1;formation_queue?:true};
  let capabilities:Promise<RoomCapabilities>|undefined;
  const pingCapabilities=(timeout:number)=>brokerCall<{capabilities?:RoomCapabilities}>('ping',{}, {timeout}).then(value=>value?.capabilities??{});

  const roomCapabilities=():Promise<RoomCapabilities>=>capabilities??=pingCapabilities(1500)
    .catch(()=>pingCapabilities(5000)).catch(error=>{capabilities=undefined;throw error;});
  const optionalCapabilities=()=>roomCapabilities().catch(():RoomCapabilities=>({}));
  let codexRuntime=options.codexRuntime;
  let bridgeRuntime:Promise<{pid:number;procStart:string}>|undefined;
  const bridgeIdentity=()=>{const work=bridgeRuntime??=processIdentity(process.pid).then(native=>({pid:native.pid,procStart:native.startedAt}));return work.catch(error=>{if(bridgeRuntime===work)bridgeRuntime=undefined;throw error;});};
  const nativeIdentity=()=>{const work=codexRuntime??=codexProcessIdentity();return work.catch(error=>{if(codexRuntime===work)codexRuntime=undefined;throw error;});};
  let startupRegistered=host!=='codex',starting:Promise<void>|undefined,locallyDisabled=false;
  let initialized=false;
  let localContext:MemberContext|undefined;
  const registerStartup=()=>starting??=(async()=>{
    try{
      const native=await nativeIdentity();
      localContext={host,...native,sessionId:native.resumeSessionId,configHome:codexHome()};
      if(disabledMember(bridgeHome(),localContext)){locallyDisabled=true;startupRegistered=true;return;}
      if(!native.appServer)await brokerCall('window.pending',{mcpNamespace:codexNamespace,window:{host:'codex',configHome:codexHome(),configHomeExplicit:!!process.env.CODEX_HOME,pid:native.pid,procStart:native.procStart},cwd:process.cwd(),...(native.resumeSessionId?{sessionId:native.resumeSessionId}:{}),bridge:await bridgeIdentity(),...(initialized?{roomCapability:1,mcpForm:supportsMcpForm(server)}:{})},{mutation:true});
      startupRegistered=true;
    }catch(error){process.stderr.write('nxbridge 启动窗口登记：'+(error instanceof Error?error.message:String(error))+'\n');}
  })().finally(()=>{starting=undefined;});
  if(!startupRegistered)await registerStartup();
  const captured=new Set<string>();
  const capture=async(sessionId:string,native:{pid:number;procStart:string})=>{
    if(captured.has(sessionId))return;captured.add(sessionId);
    try{await brokerCall('launch.capture',await currentLaunchCapture(host,sessionId,native));}
    catch(error){process.stderr.write('nxbridge 启动环境登记：'+(error instanceof Error?error.message:String(error))+'\n');}
  };

  const resolveClaude=options.claudeRuntime??claudeIdentity;
  const claudeMcpRegistration=async(identity:Awaited<ReturnType<typeof resolveClaude>>,address:string)=>{
    const registration=claudeRegistration(identity,address,false);
    registration.replyContract=1;
    registration.t3ThreadId=nativeT3ThreadId();
    registration.endpoint.roomCapability=1;
    registration.endpoint.bridge=await bridgeIdentity();
    if(initialized)registration.endpoint.mcpForm=supportsMcpForm(server);
    return registration;
  };
  const registerClaudeStartup=async()=>{
    try{
      const identity=await resolveClaude(),address=process.env.CLAUDE_CODE_MESSAGING_SOCKET;
      localContext={host,sessionId:identity.record.sessionId,pid:identity.pid,procStart:identity.native.startedAt};
      locallyDisabled=!!disabledMember(bridgeHome(),localContext);
      if(address&&!locallyDisabled)await brokerCall('register',await claudeMcpRegistration(identity,address),{timeout:15000});
    }catch(error){process.stderr.write('nxbridge 启动窗口登记：'+(error instanceof Error?error.message:String(error))+'\n');}
  };
  if(host==='claude')await registerClaudeStartup();
  server.oninitialized=()=>{initialized=true;if(closing)return;if(host==='codex')void registerStartup();else if(host==='claude')void registerClaudeStartup();};
  let reconnect:NodeJS.Timeout|undefined,maintenance:Promise<void>|undefined,retries=0;
  const schedule=()=>{if(closing||reconnect||maintenance)return;reconnect=setTimeout(()=>{reconnect=undefined;void maintain();},Math.min(30000,1000*2**Math.min(retries++,5)));reconnect.unref();};
  const maintain=()=>maintenance??=(async()=>{if(localContext)locallyDisabled=!!disabledMember(bridgeHome(),localContext);if(locallyDisabled)return;try{await connection.connect();if(!startupRegistered)await registerStartup();if(startupRegistered)retries=0;}catch{}})().finally(()=>{maintenance=undefined;if(!closing&&!locallyDisabled&&(!connection.connected||!startupRegistered))schedule();});
  connection.on('disconnected',()=>{capabilities=undefined;startupRegistered=host!=='codex';pendingGate.reset();schedule();});void maintain();
  const tools=host==='agy'?(agyForeground?agyForegroundTools:agyTools):host==='codex'?[...MESSAGE_TOOLS,askTool,ANSWER_TOOL,CONFIGURATION_TOOL,CHECKPOINT_TOOL]:
    [...MESSAGE_TOOLS,CONFIGURATION_TOOL,CHECKPOINT_TOOL].map(tool=>['select_partner','partner_profile'].includes(tool.name)?{
      ...tool,description:tool.name==='partner_profile'?AI_GUIDANCE_TEXT_TABLE.modPartnerProfile:tool.description,
      inputSchema:{...tool.inputSchema,properties:{...tool.inputSchema.properties,service_tier:{type:'string'}}},
    }:tool);
  const profileFields={...modelProfileSchema.shape,service_tier:host==='codex'?z.never().optional():z.string().min(1).optional()};
  server.setRequestHandler(ListToolsRequestSchema,async()=>{

    if(agyLaunch?.reportDiscovery)void brokerCall('agy.mcp.listed',{token:agyLaunch.token},{timeout:1500}).catch(()=>{});
    return{tools:host==='codex'?
    tools.map(tool=>tool.name==='choose_partner'?{...tool,description:AI_GUIDANCE_TEXT_TABLE.mcpChoosePartnerCodex,
      inputSchema:{...tool.inputSchema,properties:formationChooseProperties}}:tool.name==='select_partner'?{...tool,
      description:AI_GUIDANCE_TEXT_TABLE.mcpSelectPartnerCodex}:tool):tools};
  });
  server.setRequestHandler(CallToolRequestSchema,async(request,extra)=>{
    const toolName=request.params.name;
    const sending=toolName==='send_message';
    let sendRequestId:string|undefined;
    let resolutionOnly=false;
    const result=(value:unknown,isError=false)=>({...(isError?{isError:true}:{}),content:[{type:'text' as const,text:JSON.stringify(value)}]});
    const off=(peer:Pick<Peer,'host'|'id'>)=>{
      const value=memberOffResultFor(peer);
      return sending?result(sendOutcome(value),true):result(value);
    };
    try{
      if(host==='agy'&&!tools.some(tool=>tool.name===toolName))throw Object.assign(new BridgeError('unknown_tool','当前 Gemini 会话只使用房间工具。'),{model_message:AGY_UNKNOWN_TOOL_MESSAGE});
      if(toolName===CODEX_HOOK_TOOL){
        if(host!=='codex')throw new BridgeError('unknown_tool','此隐藏入口仅供 Codex hook 使用。');
        const output=await hooks.run(request.params.arguments,(request.params._meta??{}) as Record<string,unknown>,extra.requestId,hookReceipts,extra.signal,supportsMcpForm(server));
        return{content:[{type:'text' as const,text:JSON.stringify(output)}]};
      }
      if(toolName==='set_enabled'&&(request.params.arguments as {enabled?:boolean}|undefined)?.enabled===true)throw new BridgeError('member_enable_human_required','开启必须由用户亲自输入 nxbridge on（Claude 使用 /nxbridge on），或在独立终端运行 nxbridge on <宿主> --member <成员 ID>。');
      let actor:Actor;
      let agyMembershipId:string|undefined;
      let formWindow=host==='codex';
      if(host==='codex'){
        const boundaryStartedAt=Date.now(),identity=codexIdentity((request.params._meta??{}) as Record<string,unknown>,process.cwd(),await nativeIdentity());
        const disabled=disabledMember(bridgeHome(),{host,sessionId:identity.actor.sessionId,...await codexRuntime!,configHome:codexHome()});
        localContext={host,sessionId:identity.actor.sessionId,...await codexRuntime!,configHome:codexHome()};
        if(disabled){

          codexPartnerActor(identity.actor,{id:disabled.peerId,kind:identity.registration.kind});
          locallyDisabled=true;if(toolName!=='status')return off({host,id:disabled.peerId});
          actor={...identity.actor,memberId:disabled.peerId,sessionId:disabled.sessionId!};
        }else{
        locallyDisabled=false;
        identity.registration.boundaryStartedAt=boundaryStartedAt;
        if(identity.registration.kind==='root'&&identity.registration.endpoint.processKind==='foreground')identity.registration.t3ThreadId=nativeT3ThreadId();
        identity.registration.endpoint.bridge=await bridgeIdentity();
        identity.registration.endpoint.mcpNamespace=codexNamespace;
        identity.registration.endpoint.mcpForm=supportsMcpForm(server);

        const registered=await registerMcpIdentity<{id:string;enabled?:boolean;kind?:Peer['kind'];binding?:Actor['binding']}>(connection,'mcp.register',identity.registration);actor=codexPartnerActor(identity.actor,registered);if(registered.enabled===false)return off({host,id:registered.id});await capture(actor.sessionId,await codexRuntime!);
        }
      }else if(agyForeground){
        const identity=await requireAgyForegroundIdentity(request.params._meta??{},request.params.name,await bridgeIdentity(),
          supportsMcpForm(server),params=>brokerCall('agy.foreground.mcp',params,{mutation:true}));
        actor=identity.actor;
        if(identity.peer.enabled===false&&toolName!=='status')return off(identity.peer);
        formWindow=identity.interactive;
        if(!formWindow&&(toolName==='choose_partner'||toolName==='resolve_native_request'))
          throw new BridgeError('formation_user_window_required','当前 Gemini 进程不是交互窗口。');
      }else if(host==='agy'){
        const identity=await requireAgyMcpIdentity(agyLaunch,await bridgeIdentity(),params=>brokerCall('agy.mcp.identity',params),request.params._meta);
        actor=identity.actor;
        agyMembershipId=identity.route.membershipId;
      }else{
        const identity=await resolveClaude(),address=process.env.CLAUDE_CODE_MESSAGING_SOCKET;
        localContext={host,sessionId:identity.record.sessionId,pid:identity.pid,procStart:identity.native.startedAt};
        const disabled=disabledMember(bridgeHome(),localContext);
        if(disabled){locallyDisabled=true;if(toolName!=='status')return off({host,id:disabled.peerId});actor={host,sessionId:disabled.sessionId!,memberId:disabled.peerId,callId:randomUUID()};}
        else{
        locallyDisabled=false;
        if(claudeRootTool(toolName))await brokerCall('claude.mcp.consume',{
          origin:{sessionId:identity.record.sessionId,pid:identity.pid,procStart:identity.native.startedAt},
          tool_use_id:typeof request.params._meta?.['claudecode/toolUseId']==='string'?request.params._meta['claudecode/toolUseId']:undefined,
          tool:request.params.name,input:request.params.arguments??{},
        },{mutation:true});
        if(!address)throw new BridgeError('inbox_unavailable','当前 Claude 会话未暴露 peer inbox。');
        const registration=await claudeMcpRegistration(identity,address);
        const registered=await registerMcpIdentity<{id:string;binding?:Actor['binding']}>(connection,'register',{...registration,mcpInteraction:true});
        await capture(identity.record.sessionId,{pid:identity.pid,procStart:identity.native.startedAt});
        actor={host:'claude',memberId:registered.id,sessionId:identity.record.sessionId,callId:typeof request.params._meta?.callId==='string'?request.params._meta.callId:randomUUID(),...(registered.binding?{binding:registered.binding}:{})};
        }
      }
      let value:unknown;
      const legacyPicker=(initial:unknown,fromSend=false)=>elicitPartner(server,initial,
        (method,params)=>brokerCall(method,{actor,...params},{mutation:['pair.selection.commit','pair.selection.resolve'].includes(method)}),
        {signal:extra.signal,relatedRequestId:extra.requestId,timeout:600000},fromSend);
      const formationRpc=async<T>(method:string,params:Record<string,unknown>)=>brokerCall<T>(method,
        {actor:(await roomCapabilities()).formation_queue?{...actor,formationCapability:2}:actor,...params},
        {mutation:method!=='room.formation.get',timeout:45000});
      const formationForm=(initial:Parameters<typeof elicitRoomFormation>[1],fromSend=false)=>elicitRoomFormation(server,initial,formationRpc,
        {signal:extra.signal,relatedRequestId:extra.requestId},actor.memberId,fromSend,agyForeground);
      switch(toolName){
        case'set_enabled':{const args=z.object({...memberControlFields,enabled:z.boolean(),user_requested:z.literal(true)}).parse(request.params.arguments);value=await brokerCall('member.switch',{actor,...args},{mutation:true});break;}
        case'read_messages':{
          const args=readSchema.parse(request.params.arguments),native=(await (args.image_refs?.length?roomCapabilities():optionalCapabilities())).images===true;
          if(args.image_refs?.length&&!native)throw new BridgeError('room_images_unavailable','当前协调器未启用图片读取。');
          value=await brokerCall('messages.read',{actor,message_ids:args.message_ids,...(native?{result_format:'mcp',image_refs:args.image_refs}:{})});break;
        }
        case'checkpoint':value=await brokerCall('checkpoint',{actor,input:request.params.arguments},{mutation:true});break;
        case'resolve_native_request':{
          const {request_id}=nativeRequestInput.parse(request.params.arguments);
          value=await resolveNativeRequest(server,request_id,(method,params,beforeSend)=>connection.request(method,{actor,...params},{mutation:true,beforeSend}),
            {signal:extra.signal,relatedRequestId:extra.requestId});break;
        }
        case'recover_partner':{const input=recoverPartnerSchema.parse(request.params.arguments??{});value=await brokerCall('partner.recover',{actor,...input},{mutation:input.action==='confirm_stop'||input.action==='retry'||input.action==='recycle',timeout:input.action==='recycle'?75000:45000});break;}
        case'config':value=await brokerCall('config.model',{actor,input:request.params.arguments},{mutation:true});break;
        case'ask':{
          if(host==='claude')throw new BridgeError('unknown_tool','Claude 通过 Mod 路由原生提问。');
          const {audience,to,...args}=askSchema.parse(request.params.arguments);
          const questionCall=<T>(method:string,params:Record<string,unknown>)=>brokerCall<T>(method,params,{mutation:true}).catch(error=>{
            if(args.replaces_request_id&&error instanceof BridgeError&&['unknown_method','invalid_arguments'].includes(error.code))
              throw new BridgeError('question_replacement_unsupported','协调器不支持这次重新提交。仍需用户决定时可以重新提问。');
            if(error instanceof BridgeError&&error.code==='unknown_method')
              throw new BridgeError('question_routing_unavailable','当前协调器不支持按受众提问。请重新加载更新后的集成。');
            throw error;
          });
          if(audience==='user'){

            const receipt=await questionCall<Parameters<typeof resolveInlineQuestion>[1]>('question.user',{actor,...args,version:args.replaces_request_id?2:1,
              form_supported:formWindow&&supportsMcpForm(server)});
            value=await resolveInlineQuestion(server,receipt,(method,params,beforeSend)=>connection.request(method,{actor:{...actor,callId:actor.callId+':inline'},...params},{mutation:true,beforeSend}),
              {signal:extra.signal,relatedRequestId:extra.requestId});
          }else{
            value=await questionCall('question.peer',{actor,...args,to});
          }
          break;
        }
        case'answer_question':{
          if(host==='claude')throw new BridgeError('unknown_tool','Claude 使用 Mod 注册的答题工具。');
          const input=host==='agy'?agyAnswerSchema.parse(request.params.arguments):request.params.arguments;
          value=await brokerCall('question.answer',{actor,input},{mutation:true});break;
        }
        case'send_message':{
          const args=sendSchema.parse(request.params.arguments);
          if(args.to!==undefined||args.close_topic||args.image_refs?.length||args.resolves||args.required_responders){
            const supported=await roomCapabilities();
            if(!supported.room)throw new BridgeError('room_unavailable','当前协调器未启用房间发信。');
            if(args.image_refs?.length&&!supported.images)throw new BridgeError('room_images_unavailable','当前协调器未启用图片发信。');
          }
          const canStartRoom=formWindow||host==='claude';
          const sender:Actor=canStartRoom?{...actor,formationCapability:(await optionalCapabilities()).formation_queue?2:1}:actor;
          sendRequestId=sender.callId;
          resolutionOnly=!!args.resolves&&!args.message.trim();
          const original=await brokerCall('send',{actor:sender,...args},{mutation:true});
          value=original;
          if(canStartRoom&&!resolutionOnly){
            const messageId=committedSendId(original);
            try{
              const selected=formationNeeded(original)?await formationForm(original,true):host==='codex'?await legacyPicker(original,true):original;
              value=messageId&&committedSendId(selected)!==messageId?original:selected;
            }catch(error){
              if(!messageId)throw error;
              value={...original,selection_error:modelToolError(error).code};
            }
          }
          break;
        }
        case'choose_partner':{
          const input=request.params.arguments??{};
          if(formWindow&&(await roomCapabilities()).formation===1){
            const prepared=await prepareMcpFormation(formationChooseInput.parse(input),formationRpc);
            if(prepared){value=await formationForm(prepared);break;}
          }
          if(agyForeground||Object.keys(formationChooseInput.parse(input)).length)throw new BridgeError('room_unavailable','当前协调器不支持房间选择参数。');
          value=await brokerCall('pair.code',{actor},{mutation:true});
          if(host==='codex')value=await legacyPicker(value);
          break;
        }
        case'select_partner':{const {service_tier,...args}=z.object({selection_id:z.string(),key:z.string().optional(),action:z.enum(['choose','create','adopt','wait','unpair','cancel']).optional(),...profileFields}).parse(request.params.arguments);value=await brokerCall('pair.selection.commit',{actor,...args,...(service_tier!==undefined?{serviceTier:service_tier}:{})},{mutation:true});break;}
        case'partner_profile':{const {service_tier,...args}=z.object({...profileFields,target_member_id:memberControlFields.target_member_id,action:partnerProfileAction,change_id:z.string().uuid().optional()}).parse(request.params.arguments??{});value=await brokerCall('partner.profile',{actor,...args,...(service_tier!==undefined?{serviceTier:service_tier}:{})},{mutation:args.action!=='get'});break;}
        case'status':z.object({}).parse(request.params.arguments??{});value=await brokerCall('status',{actor,model_view:true});break;
        case'receive_messages':z.object({}).parse(request.params.arguments??{});
          value=await brokerCall('receive',(await optionalCapabilities()).images?{...actor,result_format:'mcp'}:actor,{mutation:true});break;
        default:throw new BridgeError('unknown_tool','未知的成员工具。');
      }
      const pendingScope=[actor.memberId??'',actor.sessionId??'',actor.binding?.epoch??'',agyMembershipId??''].join('\0');
      const hasUnread=!!(value&&typeof value==='object'&&('unread_pending' in value||'pending_inbound' in value));
      let hint:Record<string,unknown>={};
      if(hasUnread){
        const record=value as Record<string,unknown>;
        if(record.unread_pending){
          value={...record,unread_pending:pendingGate.apply(pendingScope,record.unread_pending)};
        }
      }else{
        const metadata=request.params._meta?.['x-codex-turn-metadata'] as {turn_id?:unknown}|undefined;
        let hintSucceeded=true;

        const included=host==='codex'&&value&&typeof value==='object'&&'mcp_content'in value&&'mcp_hint'in value?value.mcp_hint:undefined;
        const raw=included??await brokerCall<Record<string,unknown>>('messages.pending-hint',{...actor,hint_deadline:Date.now()+450,...(typeof metadata?.turn_id==='string'?{turnId:metadata.turn_id}:{})},{timeout:500}).catch(error=>{hintSucceeded=false;process.stderr.write('nxbridge pending hint: '+String(error)+'\n');return{};});
        if(raw&&typeof raw==='object'){
          if('unread_pending' in raw&&raw.unread_pending)hint.unread_pending=pendingGate.apply(pendingScope,raw.unread_pending);
          else if(hintSucceeded&&!('pending_inbound' in raw&&raw.pending_inbound))pendingGate.reset();
          if('pending_inbound' in raw&&raw.pending_inbound)hint.pending_inbound=raw.pending_inbound;
        }else if(hintSucceeded){
          pendingGate.reset();
        }
      }
      if(['read_messages','receive_messages'].includes(toolName)&&value&&typeof value==='object'&&'mcp_content' in value){
        const content=[...(value.mcp_content as CallToolResult['content'])];
        if(Object.keys(hint).length){
          const block={type:'text' as const,text:JSON.stringify(hint)};

          if(Buffer.byteLength(JSON.stringify(block))+1<=IMAGE_MCP_HINT_BYTES)content.push(block);
        }
        return{content};
      }
      if(Object.keys(hint).length&&value&&typeof value==='object')value={...value,...hint};
      const output=modelToolResult(toolName,value);
      if(sending){
        const outcome=sendOutcome(output,sendRequestId,resolutionOnly);
        const correction='resolutions' in outcome&&Array.isArray(outcome.resolutions)&&
          outcome.resolutions.some(item=>item?.status==='requester_not_addressed');
        return result(correction?{...outcome,reply_hint:'Reply duty remains open. Address the requester when sending the answer.'}:outcome,
          outcome.send_outcome==='rejected'||outcome.send_outcome==='unknown');
      }
      return result(output);
    }catch(error){
      if(!(error instanceof BridgeError)&&!(error instanceof z.ZodError))process.stderr.write(JSON.stringify({type:'mcp.error',tool:request.params.name,error:error instanceof Error?error.stack:String(error)})+'\n');
      const {user_text:_userText,...detail}=modelToolError(error,sending?{requestId:sendRequestId}:undefined);
      if(sending){
        const uncertain=sendRequestId!==undefined&&detail.uncertain===true;
        return result({...detail,uncertain,...(sendRequestId!==undefined?{request_id:sendRequestId}:{}),
          ...(uncertain?{send_outcome:'unknown'}:{send_outcome:'rejected',persisted:false})},true);
      }
      return result(detail,true);
    }
  });
  const transport=options.transport??new StdioServerTransport(),onEnd=()=>{void server.close();};
  const send=transport.send.bind(transport);
  transport.send=async(message,sendOptions)=>{
    try{
      await send(message,sendOptions);
      if('id'in message&&message.id!==undefined){const receipt=hookReceipts.get(message.id);hookReceipts.delete(message.id);if(receipt&&'result'in message)hooks.acknowledge(receipt);}
    }catch(error){if('id'in message&&message.id!==undefined)hookReceipts.delete(message.id);throw error;}
  };
  if(!options.transport)process.stdin.once('end',onEnd);
  server.onclose=()=>{closing=true;clearTimeout(reconnect);hooks.close();hookReceipts.clear();connection.close();process.stdin.off('end',onEnd);};
  await server.connect(transport);
  return server;
}
