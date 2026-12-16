import type {Endpoint,Peer} from '../../types.js';
import {BridgeError} from '../../shared/errors.js';
import {CLAUDE_POLICY_WAIT} from '../../shared/claude-launch-text.js';


export interface OwnedClaudePolicy {
  reservation?:string;
  creationRuntimeId?:string;
  sessionId:string|null;
  inboundAccept:boolean;
  verified?:boolean;
  context?:string;
  endpointEpoch?:string;
  generation?:string;
  failure?:Peer['launchFailure'];
  rearmed?:string;
  idleRestart?:{attemptId:string;incidentId:string;evidenceRevision:string};
}

export const CLAUDE_POLICY_OFFER_MS=30*60_000;
export const claudePolicyFailure=(code:string|undefined)=>code==='claude_policy_unverified'||code==='claude_bypass_disabled'||code==='claude_inbound_restricted';
export const claudePolicyGeneration=(policy:OwnedClaudePolicy,ep:Endpoint)=>
  JSON.stringify([policy.reservation,policy.sessionId,ep.pid,ep.procStart]);


export function claudeLaunchProof(expected:OwnedClaudePolicy,endpoint:Endpoint|undefined){
  if(!endpoint)return 'mod';
  if(!endpoint.active||endpoint.pendingContext||!endpoint.pid||!endpoint.procStart)return 'identity';
  return claudeLaunchSettings(expected,endpoint);
}


export function claudeLaunchSettings(expected:OwnedClaudePolicy,endpoint:Endpoint){
  const mode=endpoint.nativePermission?.mode,decision=endpoint.nativeDecision,inbound=endpoint.nativeInbound;
  if(mode&&mode!=='unknown'&&mode!=='bypassPermissions'||decision&&decision.bash!=='allow')return 'denied';
  if(expected.inboundAccept&&inbound&&inbound.policy!=='unknown'&&inbound.policy!=='accept')return 'restricted';
  if(mode!=='bypassPermissions'&&!(decision?.bash==='allow'&&decision.rule===undefined))
    return endpoint.modRevision||endpoint.modVersion||decision||inbound?'permission':'mod';
  if(expected.inboundAccept&&(!inbound||inbound.policy==='unknown'))return 'inbound';
  return 'grant';
}

export function claudePolicyError(proof:Exclude<ReturnType<typeof claudeLaunchProof>,'grant'>,endpoint?:Endpoint){
  if(proof==='denied')return Object.assign(new BridgeError('claude_bypass_disabled',
    '后台 Claude 未取得免确认权限，未提交任务。请核对 Claude 的权限设置，组织策略请联系管理员。'),
    {claudeDenial:endpoint?.nativeDecision?.bash});
  if(proof==='restricted')return Object.assign(new BridgeError('claude_inbound_restricted',
    '后台 Claude 未允许直接接收跨会话消息。请核对 crossSessionInbound 设置，组织策略请联系管理员。'),
    {claudeInbound:endpoint?.nativeInbound});
  return Object.assign(new BridgeError('claude_policy_unverified',CLAUDE_POLICY_WAIT),
    {claudeMissing:proof});
}
