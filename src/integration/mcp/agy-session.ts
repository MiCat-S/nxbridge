import {z} from 'zod';
import {agyPickupStep} from '../../hosts/agy/pickup-receipt.js';
import type {AgyMemberScope, AgyRoute, AgyStdioMcpServer} from '../../hosts/agy/contracts.js';
import type {Actor, Peer} from '../../types.js';
import {BridgeError} from '../../shared/errors.js';

const tokenKey='NXBRIDGE_AGY_MCP_TOKEN',scopeKey='NXBRIDGE_AGY_MCP_SCOPE';
const scopeSchema=z.object({roomId:z.string().min(1),memberId:z.string().min(1),membershipId:z.string().min(1)});
const unverified=()=>new BridgeError('agy_mcp_unverified','当前 Gemini 工具不属于已核验的房间会话。');

export function agyMcpServer(entry:string,home:string,scope:AgyMemberScope,token:string,command=process.execPath,reportDiscovery=false):AgyStdioMcpServer{
  return{name:'nxbridge',command,args:[entry,'mcp','--host','agy'],env:[
    {name:'NXBRIDGE_HOME',value:home},{name:tokenKey,value:token},{name:scopeKey,value:JSON.stringify(scope)},
    ...(reportDiscovery?[{name:'NXBRIDGE_AGY_REPORT_DISCOVERY',value:'1'}]:[]),
  ]};
}

export function agyMcpLaunch(env:NodeJS.ProcessEnv=process.env):{token:string;scope:AgyMemberScope;reportDiscovery?:boolean}|undefined{
  const token=env[tokenKey],scope=env[scopeKey];
  if(!token||!scope)return;
  try{return{token,scope:scopeSchema.parse(JSON.parse(scope)),reportDiscovery:env.NXBRIDGE_AGY_REPORT_DISCOVERY==='1'};}catch{return;}
}

export interface AgyMcpIdentity {actor:Actor;peer:Peer;route:AgyRoute}
type Metadata=Record<string,unknown>;
interface AgyForegroundIdentity {actor:Actor;peer:Peer;interactive:boolean}

function toolStep(meta:Metadata){
  const conversation=meta['antigravity.google/conversation_id'],root=meta['antigravity.google/root_conversation_id'];
  if(typeof conversation!=='string'||!conversation||typeof root!=='string'||!root)throw unverified();
  if(conversation!==root)throw new BridgeError('subagent_denied','Gemini 子代理不能调用主会话工具。');
  const token=meta.progressToken;
  if(typeof token!=='string'||agyPickupStep(token)===undefined)throw unverified();
  return{conversation_id:conversation,root_conversation_id:root,progress_token:token};
}


export async function requireAgyForegroundIdentity(meta:Metadata,tool:string,bridge:{pid:number;procStart:string},
  form:boolean,request:(params:Record<string,unknown>)=>Promise<AgyForegroundIdentity>):Promise<AgyForegroundIdentity>{
  const step=toolStep(meta),artifacts=meta['antigravity.google/artifacts_dir'];
  if(typeof artifacts!=='string'||!artifacts)throw unverified();
  const identity=await request({...step,artifacts_dir:artifacts,tool_name:tool,form_supported:form,
    bridge_pid:bridge.pid,bridge_proc_start:bridge.procStart});
  const {actor,peer}=identity;
  if(peer.host!=='agy'||peer.kind!=='root'||actor.host!=='agy'||actor.memberId!==peer.id||actor.via||!actor.binding||
    peer.sessionId!==step.conversation_id||actor.sessionId!==peer.sessionId||actor.callId!==step.progress_token)throw unverified();
  return identity;
}


export async function requireAgyMcpIdentity(launch:ReturnType<typeof agyMcpLaunch>,bridge:{pid:number;procStart:string},
  request:(params:{token:string;bridge_pid:number;bridge_proc_start:string})=>Promise<AgyMcpIdentity>,meta?:Metadata):Promise<AgyMcpIdentity>{
  if(!launch)throw unverified();
  const identity=await request({token:launch.token,bridge_pid:bridge.pid,bridge_proc_start:bridge.procStart});
  const {actor,peer,route}=identity,scope=launch.scope;
  if(route.roomId!==scope.roomId||route.membershipId!==scope.membershipId||route.memberId!==scope.memberId
    ||peer.id!==route.memberId||peer.host!=='agy'||actor.host!=='agy'||actor.memberId!==peer.id||actor.sessionId!==route.sessionId
    ||peer.sessionId!==route.sessionId||actor.via)throw unverified();
  if(meta&&('antigravity.google/conversation_id'in meta||'antigravity.google/root_conversation_id'in meta)){
    const step=toolStep(meta);
    if(step.conversation_id!==route.sessionId)throw unverified();
    return{...identity,actor:{...actor,callId:step.progress_token}};
  }
  return identity;
}
