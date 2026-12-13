import {readFileSync} from 'node:fs';
import {AGY_HOOK_TOKEN_ENV} from '../../hosts/agy/hook-bundle.js';
import {agyPluginActive,type AgyProcessReader} from '../../hosts/agy/foreground-process.js';
import {brokerCall} from '../../ipc/ipc.js';
import {bridgeHome} from '../../shared/local-paths.js';
import {hookBudget,hookDeadline,hookStartedAt} from '../../shared/time-budget.js';

interface AgyHookStdin {
  hookEventName?:unknown;
  conversationId?:unknown;
  invocationNum?:unknown;
  initialNumSteps?:unknown;
  transcriptPath?:unknown;
  cwd?:unknown;
  rootConversationId?:unknown;
  parentConversationId?:unknown;
  trajectorySource?:unknown;
  modelName?:unknown;
  stepIdx?:unknown;
  toolCall?:{name?:unknown;args?:{ServerName?:unknown;ToolName?:unknown}};
  terminationReason?:unknown;
  continuationActive?:unknown;
}

interface AgyHookResult {
  inject_text?:string;
  continue_reason?:string;
  typed?:{marker:string;markdown:string;terminate?:boolean};
}
type HookCall=(method:string,params:unknown,opts:{home:string;start:boolean;deadline:number})=>Promise<AgyHookResult|undefined>;
const events=new Set(['SessionStart','PreInvocation','PreToolUse','PostToolUse','PostInvocation','Stop']);


async function foregroundHook(payload:AgyHookStdin,call:HookCall,options:{home:string;deadline:number},hook_pid:number,started_at:number){
  const {hookEventName:event,conversationId:conversation_id,rootConversationId:root,toolCall}=payload;
  if(typeof event!=='string'||!events.has(event)||!conversation_id||payload.parentConversationId||
    (root&&root!==conversation_id)||String(payload.trajectorySource).endsWith('SUBAGENT'))return'{}';
  const tool=event==='PreToolUse'||event==='PostToolUse';
  const {ServerName:server_name,ToolName:tool_name}=toolCall?.args??{};
  if(tool&&(toolCall?.name!=='call_mcp_tool'||server_name!=='nxbridge'&&server_name!=='nxbridge_nxbridge'||!tool_name))return'{}';
  const response=await call('agy.foreground.hook',{
    event,conversation_id,hook_pid,started_at,cwd:payload.cwd,transcript_path:payload.transcriptPath,
    ...(root?{root_conversation_id:root}:{}),...(payload.modelName?{model_name:payload.modelName}:{}),
    ...(tool?{server_name,tool_name,step_idx:payload.stepIdx}:{}),
    ...(event==='PreInvocation'||event==='PostInvocation'?{invocation_num:payload.invocationNum??0,initial_num_steps:payload.initialNumSteps}:{}),
    ...(event==='Stop'||event==='PreInvocation'?{continuation_active:payload.continuationActive}:{}),
    ...(event==='Stop'?{stop_reason:payload.terminationReason}:{}),
  },{...options,start:true});
  if(event==='Stop'&&response?.continue_reason)return JSON.stringify({decision:'continue',reason:response.continue_reason});
  if(tool||event==='Stop')return'{}';
  const injectSteps=[];
  if(response?.inject_text)injectSteps.push({systemMessage:{systemMessage:response.inject_text}});
  const typed=event==='PreInvocation'?response?.typed:undefined;

  if(typed?.markdown&&typeof typed.marker==='string'){
    injectSteps.push({systemMessage:{systemMessage:typed.marker,metadata:{user_markdown:typed.markdown}}});
    if(typed.terminate)return JSON.stringify({injectSteps,terminationBehavior:'terminate'});
  }
  return injectSteps.length?JSON.stringify({injectSteps}):'{}';
}

async function readStdin(timeoutMs:number):Promise<string>{
  if(process.stdin.isTTY)return'';
  return new Promise<string>(resolve=>{
    const chunks:Buffer[]=[];
    let settled=false;
    const done=(text:string)=>{if(settled)return;settled=true;clearTimeout(timer);resolve(text);};
    const timer=setTimeout(()=>done(Buffer.concat(chunks).toString('utf8')),timeoutMs);
    timer.unref();
    process.stdin.on('data',(chunk:Buffer)=>chunks.push(Buffer.isBuffer(chunk)?chunk:Buffer.from(chunk)));
    process.stdin.on('end',()=>done(Buffer.concat(chunks).toString('utf8')));
    process.stdin.on('error',()=>done(''));
  });
}

export async function runAgyHook(
  rawStdin:string,
  options:{
    token?:string;
    home?:string;
    env?:NodeJS.ProcessEnv;
    startedAt?:number;
    pid?:number;
    call?:HookCall;
    reader?:AgyProcessReader;
  }={},
):Promise<string>{
  const env=options.env??process.env;
  const token=options.token??env[AGY_HOOK_TOKEN_ENV];
  let payload:AgyHookStdin;
  try{payload=JSON.parse(rawStdin) as AgyHookStdin;}catch{return'{}';}
  if(!payload||typeof payload!=='object')return'{}';
  const started_at=options.startedAt??hookStartedAt();
  const deadline=hookDeadline(started_at,hookBudget('agy','PreInvocation').request);
  const home=options.home||env.NXBRIDGE_HOME||bridgeHome();
  const call=options.call??brokerCall<AgyHookResult>;
  if(!token){
    try{
      if(await agyPluginActive('hook',env,deadline,options.reader))
        return await foregroundHook(payload,call,{home,deadline},options.pid??process.pid,started_at);
    }catch{                             }
    return'{}';
  }
  if(payload.hookEventName!=='PreInvocation')return'{}';
  const conversationId=typeof payload.conversationId==='string'&&payload.conversationId?payload.conversationId:undefined;
  const invocationNum=typeof payload.invocationNum==='number'&&Number.isInteger(payload.invocationNum)?payload.invocationNum:undefined;

  if(!conversationId||(invocationNum??0)<1)return'{}';
  const initialNumSteps=typeof payload.initialNumSteps==='number'&&Number.isInteger(payload.initialNumSteps)?payload.initialNumSteps:undefined;
  const transcriptPath=typeof payload.transcriptPath==='string'&&payload.transcriptPath?payload.transcriptPath:undefined;
  try{
    const response=await call('agy.hook.event',{
      token,
      event:'PreInvocation',
      conversation_id:conversationId,
      invocation_num:invocationNum,
      ...(initialNumSteps!==undefined?{initial_num_steps:initialNumSteps}:{}),
      ...(transcriptPath?{transcript_path:transcriptPath}:{}),
      hook_pid:options.pid??process.pid,
      started_at,
    },{home,start:false,deadline});
    if(typeof response?.inject_text==='string'&&response.inject_text){
      return JSON.stringify({injectSteps:[{systemMessage:{systemMessage:response.inject_text}}]});
    }
  }catch{

  }
  return'{}';
}

export async function agyHookCommand(tokenFile?:string):Promise<void>{
  let token:string|undefined,home:string|undefined;
  if(tokenFile){
    try{
      const cfg=JSON.parse(readFileSync(tokenFile,'utf8')) as {token?:unknown;home?:unknown};
      if(typeof cfg.token==='string'&&cfg.token)token=cfg.token;
      if(typeof cfg.home==='string'&&cfg.home)home=cfg.home;
    }catch{}
  }
  const raw=await readStdin(250);
  const output=await runAgyHook(raw,{...(token?{token}:{}),...(home?{home}:{})});
  process.stdout.write(output);
}
