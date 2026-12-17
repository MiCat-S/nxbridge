import { randomUUID } from 'node:crypto';
import {effectReader,functionalDeliveryAt} from '../../storage/effect-scope.js';

import {displayTimestamp} from '../../shared/time.js';
import {BridgeError} from '../../shared/errors.js';
import type { Store, MessageFacts } from '../../storage/store.js';
import {noticeScope} from '../health/contracts.js';
import {type DeliveryHealth} from '../health/delivery.js';
import {refreshHealth} from '../health/refresh.js';
import type { TurnHealth } from '../health/turn-health.js';
import { SILENCE_MS } from '../health/turn-health.js';
import { codexImageNotice,failureStatus,providerBlocked } from '../../hosts/codex/codex-model-request.js';
import {providerCause} from '../../shared/provider-cause.js';
import type { SyncReminder } from '../delivery/communication-tips.js';
import {codexNamespace,pairMemberIds,partnerOf,type Endpoint,type Pair,type Peer} from '../../types.js';
import { MOD_REVISION } from '../../mod-revision.js';
import { resourceEvidence, type ResourceHealth } from '../health/resource-health.js';
import { HEALTH_UNVERIFIED_MS } from '../health/notice-policy.js';
import { inboundAdmission, inboundWarning } from '../../hosts/claude/claude-inbound.js';
import { hookTrustMessage, hookTimedOut, type HookTrustIssue, type NativeHookCause } from '../../hosts/codex/codex-hook-trust.js';
import { mcpCleanupMessage,wakeRefreshMessage } from '../../hosts/codex/codex-hook-text.js';
import { readMcpCleanup } from '../health/mcp-cleanup.js';
import { partnerRestartAdvice } from '../../app/commands/agent-command.js';
import { daemonDelivery } from '../delivery/delivery-guidance.js';
import { integrationScope, MOD_HEARTBEAT_MS, modEvidenceScope, observeMod, reconcileModTarget, supportsReplyContract, type ModObservation } from '../../storage/mod-observation.js';
import { RELOAD_COMMAND_PENDING, reloadCommandPending, type ModReloadEvidence } from '../../integration/mod/mod-reload.js';
import {missingModStatus,modIntegrationIssue,staleModStatus} from '../health/mod-status.js';
import {QUIET_MS as MOD_QUIET_MS} from '../../shared/status-visibility.js';
import {memberEnabled} from '../member-control.js';
import {currentMemberEndpoint} from '../rooms/member-facts.js';
import type {CodexDeliveryHold} from '../delivery/codex-delivery-gate.js';
import {codexRuntimeEndpoint,codexRuntimeRoute,type CodexRuntimeRoute} from '../../hosts/codex/codex-lineage.js';
import type {ProviderPauseRuntime} from '../health/provider-pause-runtime.js';
import {terminalIssue} from '../health/notice-policy.js';

type IntegrationInput={nativeCause?:NativeHookCause;nativeHook?:{event:string;durationMs:number};turn?:true;turnFailed?:true;turnId?:string;hook?:true;hookSeen?:true;sessionStart?:true;nativeInput?:true;hookError?:string;hookRuntime?:CodexRuntimeRoute|null;hookTrustIssue?:HookTrustIssue|null;modVersion?:string;modRevision?:string;mod?:true;mcp?:true;wakeQueueError?:string|null;pickup?:IntegrationEvidence['pickup']|null;subagentHold?:IntegrationEvidence['subagentHold']|null};

export interface IntegrationEvidence extends ModObservation {
  nativeHookRuntime?:CodexRuntimeRoute;
  nativeHookFailure?:{cause:NativeHookCause;count:number;firstAt:number;lastAt:number};
  nativeHookDurations?:{event:string;durationMs:number}[];
  lastTurnAt?:number;lastHookAt?:number;lastTurnId?:string;lastHookTurnId?:string;hookError?:string;
  nativeSessionAt?:number;firstNativeInteractionAt?:number;mcpInteractionAt?:number;
  hookTimeouts?:{count:number;firstAt:number;lastAt:number;limitSeconds?:number};hookTrustIssue?:HookTrustIssue;hookRuntime?:CodexRuntimeRoute;
  wakeQueueError?:string;pickup?:{exhausted?:boolean;attempts:number;error?:string;anchor?:string;scope?:string};
  subagentHold?:{batchId:string;reason:string;at?:number;

    observing?:true};

  failedTurnId?:string;
}
function clearHookFailure(value:IntegrationEvidence):void{
  delete value.hookError;delete value.hookTimeouts;delete value.hookTrustIssue;delete value.hookRuntime;
  delete value.nativeHookFailure;delete value.nativeHookRuntime;
}


export interface PairIssue {kind:string;message:string;factKey?:string;terminal?:boolean;firstSeenAt?:number;asOf?:number;tier?:1|2|3|4;settleMs?:number;codexImage?:'native'|'paused'}

const FACT_KINDS=new Set(['turn_failed','provider_retry','continuation_failed','pickup_exhausted','subagent_completion_held','hooks_refresh_pending','hooks_idle_hint']);
export function idleHintText(issue:PairIssue):string{
  return `Updated hooks load only after a restart (pending since ${displayTimestamp(issue.firstSeenAt)}). At a safe point, end your turn briefly; nxbridge then restarts this same session (context kept, ~1 min). Otherwise keep working.`;
}


const HOOK_BLOCKED_SETTLE_MS=3*60_000;
export function hookPairIssues(issues:readonly {code:string;message:string;state?:string;since?:number;request_id?:string;quarantined?:boolean;tier?:PairIssue['tier'];scope?:string;owner?:string;error_code?:string;refresh_wait?:string}[],deferOutdatedServiceNotice?:()=>boolean,idleGeneration?:()=>string|undefined,wake?:()=>{turnId?:string;at:number}|undefined):PairIssue[]{
  return issues.flatMap<PairIssue>(issue=>{

    if(issue.scope==='config'&&issue.owner==='user')return[];
    if(issue.code!=='hooks_refresh_pending')return{kind:issue.code,message:issue.message,...(issue.tier!==undefined?{tier:issue.tier}:{})};
    const state=issue.state??'waiting_idle';
    if(state==='blocked'&&issue.error_code==='wake_turn_unverified'){
      const pending=wake?.();
      if(pending?.turnId)return{kind:issue.code,factKey:'wake:'+pending.turnId,tier:3,settleMs:300000,
        firstSeenAt:Math.max(pending.at,issue.since??0),
        message:wakeRefreshMessage(false)};
      return[];
    }

    if(issue.refresh_wait==='history_scan')return{kind:issue.code,message:issue.message,factKey:'history_scan',tier:1};
    const generation=state==='waiting_idle'&&idleGeneration?.();
    if(generation)return [{kind:issue.code,message:issue.message,factKey:state,tier:1},
      {kind:'hooks_idle_hint',message:'Waiting for a safe point to refresh hooks.',tier:3,settleMs:300000,firstSeenAt:issue.since,factKey:generation}];

    if(state==='held'&&issue.quarantined)return{kind:issue.code,message:issue.message,factKey:'quarantine:'+(issue.request_id??''),tier:3};
    if(state==='held')return{kind:issue.code,message:issue.message,factKey:'held:'+(issue.request_id??''),terminal:true,tier:4};

    if(state==='blocked')return{kind:issue.code,message:issue.message,factKey:state,tier:3,settleMs:HOOK_BLOCKED_SETTLE_MS};
    return{kind:issue.code,message:issue.message,factKey:state,tier:state==='bootstrap_required'||state==='service_outdated'&&!deferOutdatedServiceNotice?.()?3:1};
  });
}
export interface PairObservation {
  deliveryHold?:CodexDeliveryHold;
  queuedBehindTurn?:()=>boolean;
  nativeHistory?:{status:string;reason?:string};

  continuation?:{anchor:string;attempts:number;uncertain?:boolean;error?:string;scope?:string};
  pair:Pick<Pair,'id'|'paused'|'archived'>;peer:Peer;endpoint?:Endpoint;now:number;messages:MessageFacts[];transitioning:boolean;
  questionPending:boolean;health?:TurnHealth;integration:IntegrationEvidence;version:string;
  syncReminder?:SyncReminder;unanswered?:MessageFacts[];lastMessage?:MessageFacts;
  replyContractActive?:boolean;modRevision?:string;
  partnerPermission?:Peer['permission'];home?:string;
  pickup?:{exhausted?:boolean;attempts:number;error?:string;anchor?:string;scope?:string};
}
export const DELIVERY_GRACE_MS=120000;
const grace=DELIVERY_GRACE_MS;
export const deliveryOverdue=(message:MessageFacts,now:number)=>now-message.updatedAt>=grace&&
  ['accepted','sending','runtimeQueued','held','unknown','refused','expired'].includes(message.state);
const modMissing='no recent verified Mod registration/heartbeat; pure MCP may require extra native approval';
const modIsStale=(value:IntegrationEvidence,version:string,revision?:string)=>
  (value.modVersion!==undefined?value.modVersion!==version:revision===undefined)||(revision!==undefined&&value.modRevision!==revision);
function modStaleIssue(integration:IntegrationEvidence,version:string,revision?:string):PairIssue{
  const loaded=integration.modVersion||integration.modRevision;
  const message=loaded?`loaded Claude Mod ${integration.modVersion??'unknown'}/${integration.modRevision??'unknown'}, runtime ${version}/${revision??'unknown'}`:'loaded Claude Mod version unverified; possible old Mod';
  return{kind:'mod_stale',message,firstSeenAt:integration.modStale?.since,
    factKey:JSON.stringify([integration.modRevision??integration.modVersion??null,revision??version,
      integration.modRevision===revision?integration.modVersion:null,version])};
}
function modIssue(endpoint:Endpoint|undefined,value:IntegrationEvidence,now:number,version:string,revision?:string):PairIssue|undefined{
  const missingAt=value.modSeenAt===undefined||!endpoint?.questionSupport
    ?Math.min(value.since+MOD_HEARTBEAT_MS,value.mcpInteractionAt??Infinity):value.modSeenAt+MOD_HEARTBEAT_MS;
  if(now>=missingAt)return{kind:'mod_missing',firstSeenAt:missingAt,message:modMissing+'; recovery: native /reload-plugins in the affected Claude window'};
  if(endpoint?.questionSupport&&value.modSeenAt!==undefined&&now>=(value.modStale?.since??value.since+grace)&&modIsStale(value,version,revision))
    return modStaleIssue(value,version,revision);
}
export function pairIssues(value:PairObservation):PairIssue[]{
  const {peer,endpoint,now,health,integration}=value,issues:PairIssue[]=[],add=(kind:string,message:string,factKey?:string,terminal?:boolean)=>issues.push({kind,message,...(factKey!==undefined?{factKey}:{}),...(terminal?{terminal}:{})});
  if(!value.pair.archived&&peer.launchFailure){add('launch_failed',`后台 ${peer.host} 启动失败：${peer.launchFailure.message}；消息已保留且未投递。修复原因后运行 nxbridge open ${peer.host} --member ${peer.id} 重试`);return issues;}

  const failedTurn=()=>{
    if(health?.state!=='failed'||value.questionPending)return;
    const codexImage=peer.host==='codex'&&health.imageRejection?(health.bridgeImagesPaused?'paused':'native'):undefined;
    const reason=codexImage?'model service rejected image input':failureCause(health);
    issues.push({kind:'turn_failed',message:`${peer.host} turn ${health.turnId} failed${reason?': '+reason:''}`,
      factKey:JSON.stringify([peer.id,health.turnId]),terminal:true,...(codexImage?{codexImage}:{})});
  };
  if(value.pair.archived||endpoint?.pendingContext)return issues;


  if(peer.host==='codex'&&integration.subagentHold&&!integration.subagentHold.observing)add('subagent_completion_held',`Codex child tasks finished; main thread not confirmed to continue (${integration.subagentHold.reason}). Do not rerun the children. A pause, approval or reconnect clears via its own row; if waking stopped or its result is unknown and the work matters, ${peer.owner==='nxbridge'&&!endpoint?.daemon?'send Codex a short continue msg (it reads the results from its own history); no user action needed for this.':`tell the user to check Codex window ${peer.name} and say continue there if idle.`}`,integration.subagentHold.batchId);


  if(peer.state==='offline'){if(endpoint)failedTurn();return issues;}
  if(providerBlocked(health)){
    const request=health!.modelRequest!;
    add('provider_retry',`${providerCause(request).en} at ${displayTimestamp(request.at)}. The host is retrying. Continue independent work without resending.`,health!.turnId);
    return issues;
  }
  if(peer.host==='claude'){
    const admission=inboundAdmission(value.partnerPermission??'unknown',endpoint),warning=inboundWarning(admission);
    if(warning)add(admission==='refused'?'inbound_refuse':'inbound_hold',warning);
  }
  const contractSince=Math.max(integration.since,integration.nativeSessionAt??0,endpoint?.daemon?integration.firstNativeInteractionAt??now:0);
  if(value.replyContractActive===false&&now-contractSince>=grace)add('contract_inactive',`reply-link contract not verified by a current nxbridge interaction; seen-without-reply detection inactive; delivery and native-progress monitors remain active; ${peer.host==='codex'?(endpoint?.daemon?'shared-daemon Codex: tell user to continue in the existing Codex window '+peer.name+' (session '+peer.sessionId+'); current nxbridge MCP interaction verifies the contract; discovery/resume alone does not; do not ask to reopen/resume again or restart the shared daemon':peer.owner==='nxbridge'?partnerRestartAdvice(value.home):'user-owned Codex: tell user to reopen/resume original session id; AI must not restart it'):'native /reload-plugins in the original Claude window; other windows cannot reload it'}`);

  if(peer.host==='claude'&&!value.transitioning){
    const issue=modIssue(endpoint,integration,now,value.version,value.modRevision);
    if(issue)issues.push(issue);
  }
  if(peer.host==='codex'){
    if(value.nativeHistory?.status==='unsupported')add('history_receipt_unverified','原生持久历史格式无法核验，消息只在完整调用与结果匹配后确认进入上下文；勿重发正文');

    const continuation=value.continuation;
    if(continuation&&(continuation.error||continuation.attempts>=3)){
      const exhausted=continuation.attempts>=3&&!continuation.uncertain;
      add('continuation_failed','正文已进入原生持久历史，但模型续跑失败：'+(continuation.error??'续跑已达到三次尝试上限')+(exhausted?'；自动续跑已停止':continuation.uncertain?'；最近一次续跑结果未知':'；仍会自动重试')+'；请在原窗口继续，勿重发正文',JSON.stringify([continuation.scope??null,continuation.anchor]),exhausted&&!value.questionPending);
    }
    if(integration.pickup?.exhausted)add('pickup_exhausted',`已尝试 ${integration.pickup.attempts} 次唤醒，但 Codex 尚未取件；消息正文仍在持久收件箱，自动唤醒已停止。${peer.owner==='nxbridge'&&!endpoint?.daemon?'这条提醒会转给搭档，由它决定要不要发一条简短的继续消息再试':`请在原 Codex 窗口继续并调用 ${codexNamespace(endpoint)}.receive_messages，或查看 nxbridge status/doctor`}；不要重发正文${integration.pickup.error?'；最近唤醒错误：'+integration.pickup.error:''}`,JSON.stringify([integration.pickup.scope??null,integration.pickup.anchor??null]),!value.questionPending);
    if(integration.wakeQueueError)add('wake_queue_unverified','Codex wake queue unverified. Messages kept for hook pickup. Compatibility wake limited to once per ten minutes.');
    if(integration.hookError&&!hookTimedOut(integration.hookError)){
      if(integration.hookTrustIssue)add(integration.hookTrustIssue,hookTrustMessage(peer,integration.hookTrustIssue));
      else{
        const cause=integration.nativeHookFailure;
        add('hooks_blocked','Codex hook failed'+(cause?' ('+cause.cause+', '+cause.count+' times since '+displayTimestamp(cause.firstAt)+')':'')+'. Pickup may be delayed. Continue independent work.');
      }
    }
    else if((integration.hookTimeouts?.count??0)>=3&&now-integration.hookTimeouts!.firstAt>=HEALTH_UNVERIFIED_MS)add('hooks_timeout',`hook timeout after ${integration.hookTimeouts?.limitSeconds??10}s; info only, machine load may delay delivery; not a reason to restart`);


    else if(!integration.hookTimeouts&&!integration.hookError&&!(integration.lastTurnId&&integration.lastHookTurnId===integration.lastTurnId)&&!(integration.lastTurnId&&(integration.failedTurnId===integration.lastTurnId||health?.state==='failed'&&health.turnId===integration.lastTurnId))&&(integration.turnsWithoutHook>=2||peer.state!=='busy'&&integration.lastTurnAt!==undefined&&now-integration.lastTurnAt>=grace&&(!integration.lastHookAt||integration.lastHookAt<integration.lastTurnAt)))add('hooks_missing',`no verified nxbridge hook event since ${displayTimestamp(integration.lastHookAt??integration.since)}; session ${peer.sessionId}. Cause unverified. Messages kept for pickup at the next tool call. Do not resend.`);
  }
  failedTurn();
  if(health?.state==='ready'&&health.nativeIssue&&health.nativeIssue.kind!=='tool_failed')add('native_denied',`${peer.host} turn ${health.turnId}: observed ${health.nativeIssue.kind} for ${health.nativeIssue.tool??'native tool'}${health.nativeIssue.item_id?' ('+health.nativeIssue.item_id+')':''}; tool fact only, task outcome remains unverified; inspect the original turn and partner reply, do not auto-replay or change permissions`);
  if(value.pair.paused||['paused','needsHuman','offline','starting'].includes(peer.state))return issues;
  const overdue=value.messages.filter(m=>m.to===peer.id&&deliveryOverdue(m,now));

  const progressing=overdue.length&&(value.queuedBehindTurn?.()??(peer.state==='busy'&&health&&health.progressEvidence!==false&&
    ['running','waitingTool'].includes(health.state)&&now>=health.lastProgressAt&&now-health.lastProgressAt<SILENCE_MS));
  const pending=progressing?overdue.filter(m=>['unknown','expired','refused'].includes(m.state)):overdue;
  const stalled=peer.state==='busy'&&health&&!['needsHuman','ready','failed'].includes(health.state)&&now-health.lastProgressAt>=SILENCE_MS;
  for(const state of [...new Set(pending.map(m=>m.state))]){
    if(['accepted','sending','runtimeQueued'].includes(state)&&peer.state!=='ready'&&!stalled)continue;
    const rows=pending.filter(m=>m.state===state);
    const daemonWait=state==='accepted'?daemonDelivery(peer,endpoint,rows.length,value.transitioning).delivery_wait:undefined;
    add('delivery_'+state,`${rows.length} msg(s) remain ${state} for 2+ min: ${rows.slice(-5).map(m=>m.id).join(', ')}; ${daemonWait?daemonWait.message:state==='runtimeQueued'?'native queued != observed in context; an interrupted turn may discard its pending output; inspect original history/replies before any manual resend':state==='unknown'?'submission outcome unknown; never auto-replay':state==='held'?'native admission held; inspect original window':'inspect delivery/status before any resend'}`+(state==='accepted'&&value.deliveryHold?'; '+value.deliveryHold.model+' ['+value.deliveryHold.code+']':''),state==='unknown'?JSON.stringify([value.pair.id,...rows.map(m=>m.id).sort()]):undefined);
  }
  if(value.transitioning&&pending.length)add('context_stuck','window context transition still holds pending msgs after 2+ min; next verified native context required');
  if(peer.state==='busy'&&!value.questionPending){
    if(!value.transitioning&&value.syncReminder&&now>=value.syncReminder.dueAt&&value.unanswered?.length){
      const last=value.lastMessage;
      add('busy_unanswered',`busy since ${displayTimestamp(peer.stateSince??peer.activityAt??now)}; sync tip fired ${displayTimestamp(value.syncReminder.firedAt)}, another sync period passed without a msg to you; last msg to you: ${last?last.id+' at '+displayTimestamp(last.createdAt):'none'}; your msgs seen since its last send (<=3, newest first): ${value.unanswered.slice(0,3).map(m=>m.id).join(', ')}; native progress does not establish work on the current task`);
    }
    else if(health?.state==='networkRetrying'&&peer.host==='claude')add('turn_retrying',`${peer.host} native retry: ${health.retry?.message??'retry in progress'}; last progress ${displayTimestamp(health.lastProgressAt)}`);

    else if(health?.progressEvidence===false&&!['needsHuman','ready'].includes(health.state)&&now-health.lastProgressAt>=SILENCE_MS)add('progress_unverified',`${peer.host} turn ${health.turnId}: native progress observation unavailable for 10+ min (no event stream or latest-item read); not evidence of a stall; inspect original window/status`);
    else if(health&&now-health.lastProgressAt>=SILENCE_MS&&!['needsHuman','ready'].includes(health.state)&&(peer.host==='claude'||endpoint?.mode==='embedded'||health.tools.length))add(health.tools.length?'tool_wait':'turn_silent',`${peer.host} turn ${health.turnId}: ${health.tools.length?'waiting for native tool(s) '+health.tools.join(', '):'no observed progress'} for 10+ min; cause unknown, not proof of deadlock`);
    else if(!health&&now-Math.max(peer.stateSince??peer.activityAt??now,peer.activityAt??0)>=SILENCE_MS)add('progress_unverified',`${peer.host} reported busy for 10+ min; native progress observation unavailable; inspect original window/status, do not assume a hang`);
  }
  return issues;
}

interface IssueNotice {id:string;recipient:string;kind:string;factKey?:string}
interface Incidents {scope:string;issues:PairIssue[];notices:IssueNotice[];gone?:{kind:string;message:string;factKey?:string;firstSeenAt:number;goneAt:number}[]}

export const TURN_FAILED_SETTLE_MS=30_000;

const refusedRequest=(failure:{status?:number;kind?:string})=>failure.kind==='http'&&failure.status!==undefined&&failure.status>=400&&failure.status<500&&![401,403,408,429].includes(failure.status);

function describeFailure(failure:ReturnType<typeof failureStatus>,room=false):string{
  const {status:code,kind,type,detail,error}=failure;

  const localized=room&&/\p{Script=Han}/u.test(detail??error??'');
  if(kind==='timeout')return'model request timeout';
  if(kind==='network')return'provider unreachable';
  if(kind==='quota')return`provider rate limit/quota (${code??429})`;
  if(kind==='auth')return`provider rejected credentials (${code??'auth'})`;
  if(code){
    const cause=code>=500?`model service returned ${code}`:`provider refused the request (${code}${type?' '+type:''})`;
    return detail&&!localized?cause+': '+detail:cause;
  }
  return kind?'model request failed':localized?'':error?'native error: '+error:'cause not reported';
}
export function failureCause(health:TurnHealth|undefined,room=false):string{
  return describeFailure(failureStatus(health),room);
}






function automationStoppedText(peer:Peer,endpoint:Endpoint|undefined,kind:string,pickup:IntegrationEvidence['pickup'],continuation:{attempts:number;error?:string}|undefined):string{
  const facts=kind==='pickup_exhausted'
    ? `your partner ${peer.name} (${peer.host}) has not picked up your msg(s) after ${pickup?.attempts??'several'} wake attempts; automatic waking stopped; msgs stay in its durable inbox (nothing lost or replayed)${pickup?.error?'; last wake error: '+pickup.error.replace(/\s+/g,' ').slice(0,300):''}`
    : `your msg is in partner ${peer.name}'s (${peer.host}) durable history, but starting its model failed ${continuation?.attempts??3} times${continuation?.error?' ('+continuation.error.replace(/\s+/g,' ').slice(0,300)+')':''}; it will not process it by itself; do not resend the body`;
  const action=peer.owner==='nxbridge'&&!endpoint?.daemon
    ? 'It is an nxbridge-owned background partner: decide whether one short resume msg is worth a fresh attempt, else tell the user.'
    : `It is a user-owned window: AI cannot restart it; tell the user the exact step: continue in the original ${peer.host} window "${peer.name}" (session ${peer.sessionId??'unknown'})${kind==='pickup_exhausted'?' and call '+codexNamespace(endpoint)+'.receive_messages there':''}; no restart, no resend.`;
  return `nxbridge runtime monitor (not partner reply or user msg): ${facts}. ${action} Meanwhile continue work that does not depend on it.`;
}

export function turnFailedText(peer:Peer,health:TurnHealth|undefined,issue:PairIssue):string{
  if(peer.host==='codex'&&issue.codexImage)
    return `nxbridge runtime monitor. Your Codex partner's turn ${health?.turnId??'unknown'} failed. `+codexImageNotice(issue.codexImage==='paused');
  const failure=failureStatus(health),persistent=failure.kind==='quota'||failure.kind==='auth';
  const decide=refusedRequest(failure)
    ? 'The provider refused the request itself (4xx, e.g. "model requires a newer Codex"); this usually repeats. Tell the user the exact error (user-owned fix, e.g. upgrade Codex or switch model; do not upgrade it yourself). If the work is still needed, at most one short resume msg (such refusals are sometimes intermittent), never loop resends; or take the work over.'
    : `Decide: if you still need that work, send it one short resume msg (it continues from its own session history; do not resend the full task); or take the work over; or tell the user.${persistent?' Quota/auth errors usually persist. Wait for access to return before retrying. Do not loop resends.':''}`;
  return `nxbridge runtime monitor (not partner reply or user msg): your partner ${peer.name} (${peer.host}) turn ${health?.turnId??'unknown'} failed (observed ${displayTimestamp(issue.firstSeenAt??Date.now())}): ${describeFailure(failure)}. Native retries are exhausted; it will not resume this work by itself; nothing was replayed. ${decide} Repeat failures are rate-limited.`;
}

export const FLAP_MS=120_000;

const DEPENDENCY_MS=5*60_000,QUIET_MS=15*60_000,DELIVERY_STUCK_MS=3*60_000;
export const dependencyTimed=(issue:PairIssue)=>!issue.tier&&['provider_retry','turn_retrying','turn_silent','tool_wait','progress_unverified'].includes(issue.kind);

export function issueTier(issue:PairIssue,peer:Peer,now:number,health:TurnHealth|undefined,
  {dependencySince,contact=0,expected,daemon}:{dependencySince?:number;contact?:number;expected?:boolean;daemon?:boolean}):1|2|3|4{
  const age=now-(issue.firstSeenAt??now);
  if(issue.tier)return age>=(issue.settleMs??0)?issue.tier:1;
  const waited=(since:number)=>now-Math.max(dependencySince??now,contact,since);
  switch(issue.kind){
    case'mod_missing':return age>=MOD_QUIET_MS?3:1;
    case'contract_inactive':return peer.host==='codex'&&peer.owner==='nxbridge'&&!daemon?3:1;
    case'hooks_timeout':case'hooks_missing':case'native_denied':return 1;
    case'provider_retry':case'turn_retrying':return waited(issue.firstSeenAt??now)>=DEPENDENCY_MS?3:1;
    case'turn_silent':case'tool_wait':case'progress_unverified':return waited(health?.lastProgressAt??issue.firstSeenAt??now)>=QUIET_MS?3:1;
    case'busy_unanswered':return expected?3:1;

    case'turn_failed':return issue.terminal&&['ready','unknown','offline'].includes(peer.state)&&age>=TURN_FAILED_SETTLE_MS?4:1;
    case'continuation_failed':case'pickup_exhausted':return issue.terminal&&peer.state==='ready'?4:1;
    case'delivery_accepted':case'delivery_sending':case'delivery_runtimeQueued':case'delivery_held':return age>=DELIVERY_STUCK_MS?3:2;
    default:return 3;
  }
}
export class PairAnomalies {
  private readonly startedAt=Date.now();
  constructor(private store:Store,private notices:DeliveryHealth,private version:string,private resources?:ResourceHealth,private home?:string,private deliveryHold?:(peer:Peer)=>CodexDeliveryHold|undefined,private hookIssues?:(peer:Peer)=>PairIssue[],private providerPauses?:ProviderPauseRuntime,private refreshing?:(peer:Peer)=>boolean){}
  private providerFacts(peer:Peer,health?:TurnHealth){
    const pause=this.providerPauses?.effective(peer),covered=health?.state==='failed'&&
      (this.providerPauses?.verifying(peer)||this.providerPauses?.failureCovered(peer,health.turnId));
    return {pause,health:covered?undefined:health};
  }
  roomIssues(room:PairObservation['pair'],peer:Peer,observed?:TurnHealth,pickup?:IntegrationEvidence['pickup'],
    messages=this.store.deliveryIssueFacts(room.id,peer.id),queuedBehindTurn?:()=>boolean):PairIssue[]{
    const {pause,health}=this.providerFacts(peer,observed);
    const endpoint=this.storedEndpoint(peer),integration=this.currentEvidence(peer,this.scope(peer,endpoint));
    const direct=this.store.setting<{scope?:string;continuation?:PairObservation['continuation']}>('codexDirect:'+peer.id);
    const binding=this.store.bindings.current(peer.id);
    const issues=pairIssues({pair:room,peer,endpoint,now:Date.now(),queuedBehindTurn,messages:pause?messages.filter(message=>message.state!=='accepted'):messages,
      transitioning:binding?.transitioning??false,health,integration:{...integration,pickup},
      version:this.version,modRevision:MOD_REVISION,home:this.home,
      replyContractActive:!!this.store.setting('replyContract:'+peer.id),deliveryHold:this.deliveryHold?.(peer),
      nativeHistory:this.store.setting('codexHistoryCompatibility:'+peer.id),
      continuation:direct?.continuation?{...direct.continuation,scope:direct.scope}:undefined,
      questionPending:this.store.questions(true).some(q=>q.from===peer.id||q.to===peer.id)});
    this.modNotice(peer,issues,Date.now());
    const hooks=this.hookIssues?.(peer)??[];
    const cleanup=peer.host==='codex'?readMcpCleanup(this.store,peer):undefined;
    if(peer.host==='agy'&&health?.state==='failed'&&!issues.some(issue=>issue.kind==='turn_failed'))
      issues.push({kind:'turn_failed',factKey:health.turnId,message:peer.name+' (agy) turn failed: '+(health.error??'unknown'),terminal:true});
    return [...issues.filter(issue=>!hooks.some(extra=>extra.kind===issue.kind||extra.kind==='hooks_refresh_pending'&&issue.kind==='hooks_restart_required')),
      ...hooks,...(cleanup?.survivors.length?[{kind:'mcp_cleanup_incomplete',message:mcpCleanupMessage(cleanup.survivors),tier:1 as const}]:[])];
  }
  async reconcileAtStartup():Promise<void>{
    const ids=new Set(this.store.pairs().flatMap(pairMemberIds));
    for(const group of this.store.activeGroupIds())for(const id of this.store.cooperationMembers(group))ids.add(id);
    for(const id of ids)await this.store.faults.run('startup_integration:'+id,()=>{
      const peer=this.store.getPeer(id);
      if(peer&&memberEnabled(this.store,peer))this.evidence(peer);
    });
  }

  private storedEndpoint(peer:Peer):Endpoint|undefined{
    try{return this.store.endpoint(peer.id);}
    catch(error){if(error instanceof BridgeError&&error.code==='ambiguous_endpoint')return;throw error;}
  }
  private scope(peer:Peer,endpoint=peer.host==='claude'?this.storedEndpoint(peer):undefined):string{
    const binding=this.store.bindings.current(peer.id);
    if(peer.host==='claude'&&!endpoint&&binding&&binding.sessionId===peer.sessionId){

      const prior=this.store.endpoints(peer.id).filter(ep=>ep.mode==='claude-inbox'&&ep.bindingEpoch===binding.epoch&&
        ep.pid===binding.pid&&ep.procStart===binding.procStart);
      if(prior.length===1)endpoint=prior[0];
    }
    return integrationScope(peer,binding?.epoch,endpoint);
  }
  private normalizeEvidence(peer:Peer,value:IntegrationEvidence|undefined,scope:string):IntegrationEvidence{
    if(value?.scope!==scope)return{scope,since:Date.now(),turnsWithoutHook:0};
    if(peer.host==='claude'){
      this.store.modPulses.overlay(peer.id,value);
      if(reconcileModTarget(value,this.version,Math.max(this.startedAt,value.modSeenAt??0)))return{...value};
    }
    const runtime=value.hookRuntime??value.nativeHookRuntime;
    if(!runtime||this.store.activeEndpoints(peer.id).some(endpoint=>codexRuntimeEndpoint(endpoint,runtime,'route')))return value;

    const current={...value};clearHookFailure(current);return current;
  }
  private currentEvidence(peer:Peer,scope=this.scope(peer)):IntegrationEvidence{
    return this.normalizeEvidence(peer,this.store.setting<IntegrationEvidence>('integration:'+peer.id),scope);
  }
  evidence(peer:Peer,record=true):IntegrationEvidence{
    const key='integration:'+peer.id,previous=this.store.setting<IntegrationEvidence>(key),scope=this.scope(peer);
    const value=this.normalizeEvidence(peer,previous,scope);if(record&&value!==previous)this.store.setSetting(key,value);return value;
  }
  restarted(peer:Peer):void{this.store.setSetting('integration:'+peer.id,{scope:this.scope(peer),since:Date.now(),turnsWithoutHook:0});}
  requiresComposer(peer:Peer){
    const value=this.currentEvidence(peer);
    return value.modConfirmed||value.currentModAt!==undefined;
  }

  modEvidence(peer:Peer):ModReloadEvidence|undefined{
    if(peer.host!=='claude')return;
    return this.reloadEvidence(this.currentEvidence(peer));
  }
  private reloadEvidence(value:IntegrationEvidence):ModReloadEvidence|undefined{
    const stale=value.modStale;
    if(stale)return{scope:modEvidenceScope(value,stale),since:stale.since,continuousSince:value.modContinuousSince??value.modSeenAt};
  }
  modStale(peer:Peer,now=Date.now()):{issue:PairIssue;evidence:ModReloadEvidence}|undefined{
    if(peer.host!=='claude')return;
    const endpoint=currentMemberEndpoint(this.store,peer);
    if(endpoint?.mode!=='claude-inbox'||!endpoint.bindingEpoch||!endpoint.questionSupport)return;
    const value=this.currentEvidence(peer,this.scope(peer,endpoint)),evidence=this.reloadEvidence(value);
    if(!evidence||now<evidence.since||value.modSeenAt===undefined||now-value.modSeenAt>=MOD_HEARTBEAT_MS)return;
    return{issue:modStaleIssue(value,this.version,MOD_REVISION),evidence};
  }
  modStatus(peer:Peer,includeMessage:boolean,now=Date.now()){
    if(peer.host!=='claude')return;
    const pending=reloadCommandPending(this.store,peer.id,now);
    if(pending)return modIntegrationIssue(peer,'claude_mod_reload_pending',
      {state:'waiting',since:pending.at,status_text:RELOAD_COMMAND_PENDING(peer.name)},includeMessage,now);
    const endpoint=currentMemberEndpoint(this.store,peer);
    if(!endpoint)return;
    const value=this.currentEvidence(peer,this.scope(peer,endpoint));
    const issue=modIssue(endpoint,value,now,this.version,MOD_REVISION);
    if(!issue||issue.firstSeenAt===undefined)return;
    if(issue.kind==='mod_missing')return modIntegrationIssue(peer,issue.kind,missingModStatus(issue.firstSeenAt),includeMessage,now);
    const evidence=this.reloadEvidence(value);
    if(endpoint.mode==='claude-inbox'&&endpoint.bindingEpoch&&evidence)
      return modIntegrationIssue(peer,issue.kind,staleModStatus(this.store,this.notices,peer,evidence,now).row,includeMessage,now);
  }
  private modNotice(peer:Peer,issues:PairIssue[],now:number){
    const issue=issues.find(issue=>issue.kind==='mod_stale'||issue.kind==='mod_missing');
    if(!issue)return;
    if(this.refreshing?.(peer)||reloadCommandPending(this.store,peer.id,now)){issue.tier=1;return;}
    if(issue.kind==='mod_missing'){
      if(peer.owner==='nxbridge')issue.message=modMissing;
      return;
    }
    const stale=this.modStale(peer,now);
    const status=stale&&staleModStatus(this.store,this.notices,peer,stale.evidence,now);
    issue.tier=status?.tier??1;
    if(status?.tier===3)issue.message=status.row.status_text.en;
    return status?.tier;
  }
  hookTimings(peer:Peer){
    const evidence=this.currentEvidence(peer),{nativeHookDurations:samples=[],nativeHookFailure:failure,nativeHookRuntime:runtime}=evidence;
    if(!samples.length&&!failure)return;
    const events=[...new Set(samples.map(row=>row.event))].map(event=>{
      const values=samples.filter(row=>row.event===event).map(row=>row.durationMs),sorted=[...values].sort((a,b)=>a-b),at=(q:number)=>sorted[Math.min(sorted.length-1,Math.ceil(q*sorted.length)-1)]!;
      return{event,count:values.length,lastMs:values.at(-1)!,p50Ms:at(.5),p95Ms:at(.95),maxMs:at(1),samplesMs:values};
    });
    return{peerId:peer.id,source:'codex hook/completed',events,...(failure?{failure:{...failure,
      cause:failure.cause==='approval_required'?(evidence.hookTrustIssue??failure.cause):failure.cause,
      runtimeId:runtime?.runtimeId,epoch:runtime?.epoch}}:{})};
  }

  pendingModPulse(peer:Peer,modVersion:string|undefined,modRevision:string|undefined):(()=>void)|undefined{
    const {pulse,value,adopt}=this.integrationChange(peer,{mod:true,modVersion,modRevision});
    if(!pulse||value.modStale||adopt&&!this.store.setting('replyContract:'+peer.id))return;
    return pulse;
  }
  integration(peer:Peer,input:IntegrationInput):void{
    const {pulse,value,adopt}=this.integrationChange(peer,input);
    if(pulse)this.store.afterCommit('mod_heartbeat',pulse);
    else{
      this.store.setSetting('integration:'+peer.id,value);
      this.store.modPulses.clear(peer.id);
    }
    if(adopt)this.store.adoptReplyContract(peer.id,'mod');
  }
  private integrationChange(peer:Peer,input:IntegrationInput){
    const key='integration:'+peer.id,stored=this.store.setting<IntegrationEvidence>(key),base=stored?.modSeenAt;
    const value=this.normalizeEvidence(peer,stored,this.scope(peer));
    const heartbeat=input.mod&&stored===value&&base!==undefined&&value.modSeenAt!==undefined&&
      Object.keys(input).every(field=>field==='mod'||field==='modVersion'||field==='modRevision');
    const priorStale=value.modStale,priorSource=value.modObservation?.source;
    if(input.sessionStart){value.nativeSessionAt=Date.now();delete value.firstNativeInteractionAt;}
    if((input.nativeInput||input.turn)&&value.firstNativeInteractionAt===undefined)value.firstNativeInteractionAt=Date.now();
    if(input.pickup!==undefined){if(input.pickup)value.pickup=input.pickup;else delete value.pickup;}
    if(input.subagentHold!==undefined){if(input.subagentHold)value.subagentHold=input.subagentHold;else delete value.subagentHold;}
    if(input.wakeQueueError!==undefined){if(input.wakeQueueError)value.wakeQueueError=input.wakeQueueError;else delete value.wakeQueueError;}

    if(input.turn){value.lastTurnAt=Date.now();value.lastTurnId=input.turnId;value.turnsWithoutHook=input.turnId&&value.lastHookTurnId===input.turnId?0:value.turnsWithoutHook+1;}
    if(input.hook||input.hookSeen){value.lastHookAt=Date.now();value.turnsWithoutHook=0;}
    if(input.hook&&input.turnId)value.lastHookTurnId=input.turnId;

    if(input.turnFailed&&input.turnId&&value.lastTurnId===input.turnId&&value.lastHookTurnId!==input.turnId&&value.failedTurnId!==input.turnId){value.turnsWithoutHook=Math.max(0,value.turnsWithoutHook-1);value.failedTurnId=input.turnId;}

    if(input.hook)clearHookFailure(value);
    if(input.nativeHook)value.nativeHookDurations=[...(value.nativeHookDurations??[]),input.nativeHook].slice(-40);
    if(input.hookError){
      const active=this.store.activeEndpoints(peer.id),route=input.hookRuntime===undefined?(active.length===1?active[0]:undefined):input.hookRuntime&&active.find(endpoint=>codexRuntimeEndpoint(endpoint,input.hookRuntime!,'route'));
      const last=value.hookRuntime??value.nativeHookRuntime;
      if(route&&last&&!codexRuntimeEndpoint(route,last,'route'))clearHookFailure(value);
      if(route&&input.nativeCause){
        value.nativeHookRuntime=codexRuntimeRoute(route);
        const previous=value.nativeHookFailure?.cause===input.nativeCause?value.nativeHookFailure:undefined,now=Date.now();
        value.nativeHookFailure={cause:input.nativeCause,count:(previous?.count??0)+1,firstAt:previous?.firstAt??now,lastAt:now};
      }
      if(route&&hookTimedOut(input.hookError)){
        value.nativeHookRuntime=codexRuntimeRoute(route);
        void this.resources?.request('hook_timeout');
        const now=Date.now(),limit=/timed out after\s+(\d+(?:\.\d+)?)s\b/i.exec(input.hookError);value.hookTimeouts={count:(value.hookTimeouts?.count??0)+1,firstAt:value.hookTimeouts?.firstAt??now,lastAt:now,...(limit?{limitSeconds:Number(limit[1])}:{})};
        if(value.hookError&&hookTimedOut(value.hookError)){delete value.hookError;delete value.hookRuntime;}
      }else if(route){
        if(value.hookError!==input.hookError)delete value.hookTrustIssue;
        value.hookError=input.hookError.slice(0,1000);value.hookRuntime=codexRuntimeRoute(route);
      }
    }
    if(input.hookTrustIssue!==undefined){if(input.hookTrustIssue)value.hookTrustIssue=input.hookTrustIssue;else delete value.hookTrustIssue;}
    const now=Date.now(),priorRevision=value.modRevision,priorVersion=value.modVersion;
    if(input.mod)observeMod(value,{version:input.modVersion,revision:input.modRevision},this.version,now);
    if(input.mcp)value.mcpInteractionAt??=now;
    let pulse:(()=>void)|undefined;
    if(heartbeat&&base!==undefined&&now>=base&&now-base<30000&&priorStale===value.modStale&&
      priorSource===value.modObservation?.source&&value.modVersion===priorVersion&&value.modRevision===priorRevision)
      pulse=()=>this.store.modPulses.publish(peer.id,value,base);
    const adopt=peer.host==='claude'&&supportsReplyContract(input.modVersion);
    return{value,pulse,adopt};
  }
  observe(pair:Pair,peer:Peer,observed?:TurnHealth,syncReminder?:SyncReminder,site?:string,queuedBehindTurn?:()=>boolean):void{
    const {pause,health}=this.providerFacts(peer,observed);
    refreshHealth(this.store,apply=>{
      const eligible=!pair.paused&&!['paused','needsHuman','offline','starting'].includes(peer.state);
      const binding=this.store.bindings.current(peer.id),effect=effectReader(this.store,pair.id,peer.id).capture();
      if(!effect||this.store.pairFor(peer.id)?.id!==pair.id||this.store.getPeer(peer.id)?.sessionId!==peer.sessionId)return;
      const scope=JSON.stringify(effect);
      const key='pairIssues:'+peer.id,previous=this.store.setting<Incidents>(key),recipient=partnerOf(pair,peer.id),partner=this.store.peer(recipient),partnerBinding=this.store.bindings.current(recipient),endpoint=this.storedEndpoint(peer),now=Date.now();
      const integration=this.currentEvidence(peer,this.scope(peer,endpoint)),direct=this.store.setting<{scope?:string;continuation?:{anchor:string;attempts:number;uncertain?:boolean;error?:string}}>('codexDirect:'+peer.id),lastMessage=syncReminder?this.store.lastMessageFacts(pair.id,peer.id):undefined,messages=eligible?this.store.deliveryIssueFacts(pair.id,peer.id):[];
      const deliveryHold=this.deliveryHold?.(peer);
      const value:Incidents={scope,issues:pairIssues({queuedBehindTurn,deliveryHold,nativeHistory:this.store.setting('codexHistoryCompatibility:'+peer.id),continuation:direct?.continuation?{...direct.continuation,scope:direct.scope}:undefined,pair,peer,endpoint,partnerPermission:partner.permission,home:this.home,now,messages:pause||deliveryHold?.code==='provider_paused'?messages.filter(message=>message.state!=='accepted'):messages,transitioning:binding?.transitioning??false,questionPending:this.store.questions(true).some(q=>q.from===peer.id||q.to===peer.id),health,integration,version:this.version,modRevision:MOD_REVISION,replyContractActive:!!this.store.setting('replyContract:'+peer.id),syncReminder,unanswered:syncReminder?this.store.seenSinceLastSendFacts(pair.id,peer.id,binding?.activatedAt??pair.createdAt):undefined,lastMessage:syncReminder?lastMessage:undefined}),notices:[]};
      const receipt=this.store.setting<{sessionId?:string;reportedAt?:number;diagnostic:{consecutive:number;last_error:{at:number}}}>('modReceiptDiagnostic:'+peer.id);
      const hookIssues=this.hookIssues?.(peer)??[];
      if(hookIssues.length)value.issues=[...value.issues.filter(issue=>!hookIssues.some(extra=>extra.kind===issue.kind||extra.kind==='hooks_refresh_pending'&&issue.kind==='hooks_restart_required')),...hookIssues];

      const cleanup=peer.host==='codex'?readMcpCleanup(this.store,peer):undefined;
      if(cleanup?.survivors.length)value.issues.push({kind:'mcp_cleanup_incomplete',message:mcpCleanupMessage(cleanup.survivors),tier:1});

      const same=(row:{kind:string;message:string;factKey?:string},issue:PairIssue)=>row.kind===issue.kind&&(issue.kind==='mod_stale'?row.message===issue.message:FACT_KINDS.has(issue.kind)?row.factKey===issue.factKey:true);
      const recent=previous?.scope===scope?[...previous.issues,...(previous.gone??[]).filter(row=>now-row.goneAt<FLAP_MS)]:[];
      for(const issue of value.issues){
        const old=recent.find(row=>same(row,issue));issue.firstSeenAt=issue.firstSeenAt??old?.firstSeenAt??now;

        const unchanged=old&&'asOf'in old&&old.message===issue.message&&old.factKey===issue.factKey;
        issue.asOf=integration.modObservation?.observedAt??(unchanged?old.asOf:undefined)??now;
      }
      if(previous?.scope===scope){
        const gone=[...previous.issues.filter(row=>!value.issues.some(issue=>same(row,issue))).map(row=>({kind:row.kind,message:row.message,...(row.factKey!==undefined?{factKey:row.factKey}:{}),firstSeenAt:row.firstSeenAt??now,goneAt:now})),...(previous.gone??[]).filter(row=>now-row.goneAt<FLAP_MS&&!value.issues.some(issue=>same(row,issue)))];
        if(gone.length)value.gone=gone;
      }

      const expected=eligible&&value.issues.some(issue=>issue.kind==='busy_unanswered'&&!issue.tier)&&
        this.store.expectedReplyFacts(pair.id,peer.id,binding?.activatedAt??pair.createdAt).length>0;

      const needsDependency=eligible&&value.issues.some(issue=>dependencyTimed(issue)||issue.terminal&&terminalIssue(issue.kind));
      const dependencySince=needsDependency?this.store.deliveryDependencySince(pair.id,peer.id):undefined;
      const contact=dependencySince!==undefined?Math.max((syncReminder?lastMessage:this.store.lastMessageFacts(pair.id,peer.id))?.createdAt??0,functionalDeliveryAt(this.store,peer.id,recipient)??0):0;
      const tier=(issue:PairIssue)=>issueTier(issue,peer,now,health,{dependencySince,contact,expected,daemon:!!endpoint?.daemon});
      const receiptFailed=receipt?.sessionId===peer.sessionId&&receipt.diagnostic.consecutive>0&&(receipt.reportedAt??receipt.diagnostic.last_error.at)>=(integration.modSeenAt??0);
      const staleTier=this.modNotice(peer,value.issues,now);

      const targets=(issue:PairIssue):string[]=>tier(issue)<3?[]:issue.kind==='hooks_idle_hint'?[peer.id]:issue.kind==='mod_missing'?[peer.id,recipient]:issue.kind==='mod_stale'?[peer.id,...(receiptFailed?[recipient]:[])]:[recipient];

      const noticeTier=(issue:PairIssue,target:string):3|4=>issue.kind==='mod_stale'?(target===peer.id?staleTier??3:3):tier(issue)===4?4:3;


      for(const notice of previous?.notices??[])if(previous?.scope!==scope||!value.issues.some(issue=>issue.kind===notice.kind&&targets(issue).includes(notice.recipient)&&(!FACT_KINDS.has(issue.kind)||issue.factKey===notice.factKey))){
        apply(()=>{
          this.notices.cancel(pair.id,notice.recipient,notice.id);
          this.store.event('health.pair.cancel',{pairId:pair.id,peerId:peer.id,recipient:notice.recipient,noticeId:notice.id,kind:notice.kind,scopeChanged:previous?.scope!==scope,inIssues:value.issues.some(issue=>issue.kind===notice.kind),site:site??null});
        });
      }else value.notices.push(notice);
      const managed=this.store.setting<{pairId:string;state:string}>('managedRecovery:'+peer.id);

      if(!pair.paused)for(const issue of value.issues.filter(issue=>(issue.kind==='subagent_completion_held'||issue.kind==='hooks_refresh_pending'&&issue.terminal||peer.launchFailure||!['paused','needsHuman','offline'].includes(peer.state)||peer.state==='offline'&&issue.kind==='turn_failed')&&(issue.kind!=='launch_failed'||managed?.pairId!==pair.id||managed.state==='closed')))for(const target of targets(issue)){
        const existing=value.notices.find(n=>n.kind===issue.kind&&n.recipient===target),id=existing?.id??randomUUID(),recipientPeer=target===peer.id?peer:partner,other=target===peer.id?partner:peer;
        if(!existing)value.notices.push({id,recipient:target,kind:issue.kind,...(FACT_KINDS.has(issue.kind)&&issue.factKey!==undefined?{factKey:issue.factKey}:{})});
        const missingHere=issue.kind==='mod_missing'&&target===peer.id&&peer.owner==='user';

        const fallback=missingHere?' Tell the user: type /reload-plugins in this Claude window.':target!==peer.id&&['mod_missing','mod_stale'].includes(issue.kind)
          ?' The affected Claude window has its own reload status; do not relay this to Claude or repeat a reload already handled.':'';
        const scope=noticeScope(pair,recipientPeer,other,(target===peer.id?binding:partnerBinding)?.epoch,(target===peer.id?partnerBinding:binding)?.epoch),evidence=issue.kind==='hooks_timeout'?resourceEvidence(this.resources?.snapshot().sample):'';let message=`nxbridge runtime monitor (not partner reply or user msg): ${peer.host}: ${missingHere?modMissing:issue.message}.${fallback} Facts only; inspect and decide; no task replay; AI actions limited to the explicitly scoped steps above.${evidence?' '+evidence:''}`;
        const tierFor=noticeTier(issue,target);
        if(issue.kind==='launch_failed')message=`nxbridge: ${peer.host} background launch failed (${peer.launchFailure?.code??'unknown'}). Messages remain queued. Reassign urgent work without resending the originals.`;
        if(issue.kind==='history_receipt_unverified')message='nxbridge: Codex history format is unsupported. Wait for the matching tool result before relying on delivery. Do not resend.';
        if(issue.kind==='wake_queue_unverified')message='nxbridge: Codex wake queue could not be verified. Hook pickup remains available. Do not resend.';
        if(issue.kind==='hooks_blocked'||issue.kind==='hooks_missing')message='nxbridge: '+issue.message;


        if(issue.kind==='mod_stale'&&target===peer.id)message=tierFor===4?
          `nxbridge: this window's Claude Mod is outdated (loaded ${integration.modRevision??integration.modVersion??'unknown'}, current ${MOD_REVISION}; current stable since ${displayTimestamp(issue.firstSeenAt??now)}). Call reload_plugins once now: this schedules a reload attempt after a clean turn ends and the window is idle. Do not schedule it again. If the tool is unavailable, tell the user to run /reload-plugins in this window.`:
          `nxbridge runtime monitor: ${issue.message}`;
        if(issue.kind==='hooks_idle_hint')message='nxbridge runtime monitor: '+idleHintText(issue);
        else if(issue.kind==='turn_failed')message=turnFailedText(peer,health,issue);
        else if(tierFor===4&&(issue.kind==='continuation_failed'||issue.kind==='pickup_exhausted'))message=automationStoppedText(peer,endpoint,issue.kind,integration.pickup,direct?.continuation);
        const terminal=terminalIssue(issue.kind)?{waitingOnFailure:!!issue.terminal&&dependencySince!==undefined}:{};
        if(existing)this.notices.updatePending(pair.id,target,id,message,scope,issue.factKey,{tier:tierFor,...terminal},apply);
        else apply(()=>{
          const queued=this.notices.enqueue(pair.id,target,{id,source:'pair_anomaly',state:'pending',scope,message,tier:tierFor,...terminal,kind:'pair_anomaly:'+peer.id+':'+issue.kind,issueKey:peer.id+':'+issue.kind,factKey:issue.factKey,asOf:issue.asOf});
          if(queued)this.store.event('health.pair.alert',{pairId:pair.id,peerId:peer.id,recipient:target,noticeId:id,...issue});
        });
      }
      if(JSON.stringify(previous)!==JSON.stringify(value))apply(()=>this.store.setSetting(key,value));
    });
  }
  issues(peerId:string):PairIssue[]{
    const saved=this.store.setting<Incidents>('pairIssues:'+peerId),pair=saved&&this.store.pairFor(peerId);
    if(!saved||!pair)return[];
    if(!saved.scope||saved.scope!==JSON.stringify(effectReader(this.store,pair.id,peerId).capture()))return[];
    return saved.issues.filter(issue=>issue.kind!=='hooks_idle_hint');
  }
}
