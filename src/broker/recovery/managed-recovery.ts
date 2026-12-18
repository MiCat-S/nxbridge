import {launchEntryFacts,launchEntryText,type LaunchEntryIssue} from '../../shared/launch-entry.js';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import type {HealthStorage} from '../health/contracts.js';
import type { Endpoint, Host, Pair, Peer } from '../../types.js';
import {BridgeError,DeliveryError,describeError,sessionObservationPending} from '../../shared/errors.js';
import { normalizedHome } from '../../integration/hooks/session-bindings.js';
import { deterministicLaunchFailure, type LaunchPark } from '../../hosts/launch-park.js';
import { isHistoryUnavailable,retryableRestartConfigFailure,LAUNCH_VERSION_PROBE_TEXT } from '../../hosts/launch-failure.js';
import {CLAUDE_RESUME_FLAG_HOLD,claudeResumeFlagStep} from '../../hosts/claude/claude-resume.js';
import {claudeModeStep,claudeLaunchGuidance,claudeNativeWaitStep,claudeReplacementStep,claudeRootDiagnostic,claudeWorkerStep} from '../../shared/claude-launch-text.js';
import {QUIET_MS} from '../../shared/status-visibility.js';
import { codexRecycleCompleted, codexRecycleFenced, partnerRecycleRevision, recycleWaitPhase, type CodexRecycleOperation, type CodexRecycleDecision } from './codex-recycle.js';
import { memberEnabled } from '../member-control.js';
import { codexResumeCommand } from '../../hosts/codex/codex-hook-text.js';
import { RECOVER_PARTNER_DESCRIPTION, recycleCleanupUserStep, recycleAmbiguousUserStep, recycleOldUnknownUserStep, recycleWaitingText } from '../stuck-session-text.js';
import { exitWaitingStep, recoveryExit, type RecoveryExit } from '../../shared/recovery-exit.js';
import type { LaunchProfileAffinity } from '../../hosts/launch-profiles.js';
import {recoveryAttemptUnsettled,recoveryCustody,clearClaudeStop,retireClaudeStop} from '../../shared/recovery-scope.js';
import {effectEndpoint,memberStamp,runtimeStamp} from '../../storage/effect-scope.js';
import {assertNativeSnapshot,priorBootIntent,type NativeOwnership} from '../../process/owned-native.js';
import type {WindowScope} from '../../process/window-scope.js';
import type {CooperationMembership} from '../../shared/room-model.js';
import type { Store } from '../../storage/store.js';
import type {UserWindowOrigin} from '../../shared/native-user.js';


export interface RecoveryNotice {
  incident_id:string;partner:string;happened:string;nxbridge_did:string;
  ai_action?:string;user_step?:string;msgs:{held:number;uncertain:number};wake:boolean;
  interrupted?:{turn_id?:string;tools:string[];children:string[];effects:string};
}
export interface RecoveryProof extends LaunchProfileAffinity {
  endpoint?:string;runtimeId?:string;nativeLaunchId?:string;pid?:number|null;procStart?:string|null;configHome?:string;
  version?:string;
}
interface Attempt {id:string;at:number;state:'claimed'|'ready'|'failed'|'unknown';extra:boolean;reason?:string;error?:string;user?:boolean;workerLaunchId?:string;workerStartedAt?:number}
export interface RecoveryAuthorization {peerId:string;sessionId:string;configHome:string;incidentId?:string;requestId:string}
export interface ManagedIncident {
  version:1;id:string;peerId:string;pairId:string;host:Host;sessionId:string;configHome:string;
  membershipId?:string|null;groupKind?:CooperationMembership['kind'];detached?:true;
  openedAt:number;updatedAt:number;state:'pending'|'recovering'|'ready'|'blocked'|'exhausted'|'unknown'|'closed';preconditionCode?:string;
  proof:RecoveryProof;attempts:Attempt[];nextAt:number;precondition?:string;error?:string;
  launchPark?:LaunchPark;changedFields?:string[];entry?:LaunchEntryIssue;
  modeWaitSince?:number;
  claudeWaitSince?:number;
  nativeIntentId?:string;
  noticeId:string;wakeAdmitted?:boolean;noticeAdmitted?:boolean;notice?:RecoveryNotice;

  ownedModRefreshProjection?:true;
  userAuthorization?:{id:string;unused:boolean};
  claudeStop?:'asked'|'declined'|'expired'|'changed'|'submitted';
  claudeStopExpiresAt?:number;

  claudeStopUsed?:true;

  claudeStopRetryUntil?:number;

  claudeStopRequest?:{requestId:string;callerId:string;origin:UserWindowOrigin;scope:string;revision:string;boot?:WindowScope;repeated?:true};
  recycle?:CodexRecycleOperation;

  recyclePublication?:CodexRecycleDecision;
}
export const managedRecoveryKey=(peerId:string)=>'managedRecovery:'+peerId;
export {recoveryAttemptUnsettled,clearClaudeStop};
export function currentRecoveryScope(value:Pick<ManagedIncident,'pairId'|'membershipId'|'groupKind'|'detached'>,room:CooperationMembership|undefined):boolean{
  return !value.detached&&!!room&&room.id===value.pairId&&(!value.groupKind||value.groupKind===room.kind)&&
    (value.membershipId===undefined||value.membershipId===room.membershipId);
}
const blocksOrdinary=(value:ManagedIncident|undefined)=>!!value?.recycle&&value.recycle.phase!=='handback'&&!codexRecycleCompleted(value);

const tracksStability=(value:ManagedIncident)=>value.state!=='closed'&&!recoveryCustody(value)&&
  (!value.recycle||value.recycle.phase==='ready')&&value.launchPark?.code!==CLAUDE_RESUME_FLAG_HOLD;
const delays=[0,30000,120000];
const SLOW_RECOVERY_MS=10*60000;
const waitingForHistory=(value:ManagedIncident)=>value.state==='blocked'&&!value.launchPark&&isHistoryUnavailable(value.preconditionCode);
type ClaudeWaitEvidence={code?:string;claudeWaitSince?:number};
function workerWaitSince(value:ManagedIncident){
  const attempt=value.attempts.at(-1);

  if(attempt?.workerLaunchId&&(attempt.state==='claimed'||attempt.state==='unknown'))
    return Math.max(value.openedAt,attempt.workerStartedAt??attempt.at);
}

export function nativeReservationWaiting(error:unknown):boolean{
  const detail=error as ClaudeWaitEvidence|undefined;
  return detail?.code==='claude_native_recovery_waiting'||detail?.code==='claude_start_pending'&&Number.isFinite(detail.claudeWaitSince);
}

export function claudeLaunchWaiting(error:unknown):boolean{
  return nativeReservationWaiting(error)||(error as ClaudeWaitEvidence|undefined)?.code==='claude_child_pending';
}

export function claudeRecoveryWait(value:ManagedIncident,now=Date.now()){
  if(value.host!=='claude'||value.state!=='blocked'&&value.state!=='unknown'&&value.state!=='recovering')return;
  const worker=workerWaitSince(value);
  const code=value.preconditionCode??(worker!==undefined?'claude_child_pending':undefined);
  if(code!=='claude_native_recovery_waiting'&&code!=='claude_child_pending')return;
  const since=value.claudeWaitSince??(code==='claude_child_pending'?worker:undefined);
  return{code,since,quiet:since===undefined||!Number.isFinite(since)||since<0||now-since<QUIET_MS};
}

export function preconditionRecheckAt(code:string,previousCode:string|undefined,nextAt:number,now:number):number{
  if(code!==previousCode||!isHistoryUnavailable(code))return now+30000;
  return nextAt>now?nextAt:now+SLOW_RECOVERY_MS;
}
const automatic=(attempt:Attempt)=>!attempt.extra&&!attempt.user;
type LaunchScope=Pick<ManagedIncident,'host'|'configHome'|'sessionId'>;
const capKey=(value:LaunchScope)=>'recoveryLaunches:'+JSON.stringify([process.platform,value.host,value.configHome,value.sessionId]);
const recentLaunches=(store:Pick<Store,'setting'>,value:LaunchScope,now:number)=>
  (store.setting<number[]>(capKey(value))??[]).filter(at=>at>now-3600000);
type RecoveryStepStore=RecoveryExitStore&Pick<Store,'setting'|'getPeer'|'endpoint'|'cooperationMembers'>;
export function recoveryMemberReachable(store:Pick<Store,'getPeer'|'endpoint'>,member:Peer):boolean{
  return memberEnabled(store,member)&&!['offline','unknown','paused'].includes(member.state)&&!!store.endpoint(member.id);
}
function hasRecoveryMember(store:RecoveryStepStore,value:ManagedIncident):boolean{
  const scope=store.cooperationFor(value.peerId);
  if(!scope||scope.paused||!currentRecoveryScope(value,scope))return false;
  return store.cooperationMembers(scope.id).some(id=>{
    const member=id!==value.peerId&&store.getPeer(id);
    return !!member&&recoveryMemberReachable(store,member);
  });
}
export function memberRetryAvailable(store:RecoveryStepStore,value:ManagedIncident):boolean{
  return value.state==='exhausted'&&!blocksOrdinary(value)&&!recoveryAttemptUnsettled(value)&&
    value.attempts.filter(automatic).length>=3&&!value.attempts.some(row=>row.extra)&&
    recentLaunches(store,value,Date.now()).length<6&&hasRecoveryMember(store,value);
}

function slowLaunchAt(value:ManagedIncident):number{
  const ordinary=value.attempts.filter(automatic);
  return ordinary.length>=3?ordinary.at(-1)!.at+SLOW_RECOVERY_MS:0;
}
const preconditions=new Set(['launch_proxy_unavailable','launch_probe_unavailable','bootstrap_required','claude_background_unavailable','claude_bypass_consent_required','claude_bypass_disabled','claude_inbound_restricted','claude_policy_unverified','claude_native_recovery_waiting','claude_native_retirement_waiting','foreground_active','session_changed']);
export function recoveryPrecondition(error:unknown):boolean{
  if(deterministicLaunchFailure(error))return true;
  const code=(error as {code?:string})?.code;
  if(retryableRestartConfigFailure(code)||preconditions.has(code??''))return true;

  return /(?:workspace|directory|project).{0,60}(?:not trusted|untrusted)|no rollout found|session.{0,30}not found|failed to (?:load|parse).{0,30}config/i.test(describeError(error));
}
export function recoveryResultUncertain(error:unknown):boolean{
  const code=(error as {code?:string}|null)?.code;
  return sessionObservationPending(code)||['runtime_launch_unconfirmed','claude_start_pending','claude_child_pending','claude_release_pending','claude_native_retirement_waiting','recovery_uncertain','process_identity_unknown','timeout'].includes(code??'');
}
type RecoveryExitStore=Pick<Store,'cooperationFor'|'pairFor'>;

export function recoveryExitFor(store:RecoveryExitStore,peerId:string,expected?:Pick<ManagedIncident,'pairId'|'membershipId'>):RecoveryExit|undefined{
  const scope=store.cooperationFor(peerId);
  if(!scope||expected&&(scope.id!==expected.pairId||expected.membershipId!==undefined&&scope.membershipId!==expected.membershipId))return;
  if(scope.kind==='pair'&&store.pairFor(peerId)?.id!==scope.id)return;
  return recoveryExit(scope,peerId);
}

export function recycleWaitingStatus(store:RecoveryExitStore,incident:ManagedIncident,name:string,pending:number,now=Date.now()){
  if(incident.state==='closed'||!recycleWaitPhase(incident.recycle)||!currentRecoveryScope(incident,store.cooperationFor(incident.peerId)))return;
  const since=Math.min(now,incident.recycle!.waitSince??incident.updatedAt),quiet=now-since<QUIET_MS;
  const exit=!quiet&&pending?recoveryExitFor(store,incident.peerId,incident):undefined;
  const status_text=recycleWaitingText(name,now-since,pending,exit);
  return {since,quiet,status_text,user_step:exit?status_text.zh:undefined};
}

export function unknownRecoveryUserStep(sessionId:string,exit?:RecoveryExit,human=true):string{

  return human?
    `nxbridge 正在核对上次启动结果，确认之前不要再次启动或恢复会话 ${sessionId}。`+(exit?'不想等的话，'+exitWaitingStep(exit):''):
    `Launch outcome unverified for session ${sessionId}. Wait for native evidence. Do not start or resume another copy.`+(exit?' To stop waiting, '+exitWaitingStep(exit,false)+'.':'');
}


export function recoveryUserStep(store:RecoveryStepStore,peer:Pick<Peer,'host'|'cwd'|'launchFailure'>&{name?:string},incident:ManagedIncident,human=true,memberRetry=memberRetryAvailable(store,incident)):string|undefined{
  if(incident.state==='exhausted')return memberRetry?undefined:`稍后会自动重试；想马上看它在做什么，可以在你能看到并输入的终端窗口里运行 nxbridge open ${peer.host} --member ${incident.peerId}（切到前台）。`;
  if(incident.state!=='blocked'&&incident.state!=='unknown')return;
  const sid=incident.sessionId,home=incident.configHome?'配置目录 '+incident.configHome:'原来的配置目录',
    entry=incident.proof.executable?`原来的 ${peer.host} 入口（${incident.proof.executable}）`:`原来的 ${peer.host} 启动方式`;
  if(incident.preconditionCode==='claude_mode_pending')
    return claudeModeStep(peer.name??incident.peerId,recoveryExitFor(store,incident.peerId,incident))[human?'zh':'en'];
  const wait=claudeRecoveryWait(incident);
  if(wait?.code==='claude_child_pending')
    return claudeWorkerStep(peer.name??incident.peerId,recoveryExitFor(store,incident.peerId,incident))[human?'zh':'en'];
  if(wait?.code==='claude_native_recovery_waiting'){
    const stop=incident.claudeStop==='asked'&&(incident.claudeStopExpiresAt??0)<=Date.now()?'expired':incident.claudeStop;
    return claudeNativeWaitStep(stop)[human?'zh':'en'];
  }

  if(incident.state==='unknown'&&incident.preconditionCode!=='claude_release_unresolved'){
    return unknownRecoveryUserStep(sid,recoveryExitFor(store,incident.peerId,incident),human);
  }
  if(sessionObservationPending(incident.preconditionCode))return;
  if(incident.entry&&incident.state==='blocked'&&incident.launchPark?.code===incident.preconditionCode)return launchEntryText(incident.entry,'room')[human?'zh':'en'];
  const facts=peer.launchFailure?.code===incident.preconditionCode?peer.launchFailure?.claude:undefined;
  const guidance=claudeRootDiagnostic(incident.preconditionCode)??claudeLaunchGuidance(incident.preconditionCode,facts??{configHome:incident.configHome},peer.cwd);
  if(guidance)return human?guidance.zh:guidance.en;
  switch(incident.preconditionCode){
    case CLAUDE_RESUME_FLAG_HOLD:{
      const raw=store.setting<ManagedIncident>(managedRecoveryKey(incident.peerId));
      return claudeResumeFlagStep(raw?.id===incident.id?raw.precondition??'':incident.precondition??'',human);
    }
    case 'codex_recycle_old_holder':
      return recycleCleanupUserStep(incident.recycle?.phase==='held'?incident.recycle.cleanupProcesses:undefined);
    case 'codex_recycle_old_unknown':{
      const stage=incident.recycle;
      const old=stage?.phase==='held'&&stage.paused?.phase==='stop_requested'?stage.paused.attempt.old:incident.proof;
      return recycleOldUnknownUserStep(old.pid,old.procStart);
    }
    case 'codex_recycle_stop_cancelled':
      return `如需继续，在你能看到并输入的终端窗口里运行 nxbridge open codex --member ${incident.peerId} 打开原会话`;
    case 'codex_recycle_stop_deadline':{
      const stage=incident.recycle,revision=partnerRecycleRevision(stage);
      if(!revision||stage?.phase!=='held'||stage.basis?.acceptance||hasRecoveryMember(store,incident))return;
      return `nxbridge recover codex --member ${incident.peerId} --recycle --incident ${incident.id} --revision ${revision} --reason "填写原因"`;
    }
    case 'codex_recycle_launch_unknown':case 'codex_recycle_verify_unknown':case 'codex_recycle_ack_missing':
      return recycleAmbiguousUserStep(!codexRecycleFenced(incident)&&sid?codexResumeCommand(sid,incident.configHome,undefined,peer.cwd):undefined);
    case 'codex_recycle_partner_unreachable':{
      const stage=incident.recycle,revision=stage?.phase==='held'&&!stage.retryPending&&!stage.observationGap?.exhausted?stage.basis?.decision.revision:undefined;
      return revision?`运行 nxbridge recover codex --member ${incident.peerId} --recycle --incident ${incident.id} --revision ${revision} --reason "填写原因"`:undefined;
    }
    case 'owned_profile_unverified':case 'restart_profile_unverified':case 'restart_profile_changed':{
      const exit=recoveryExitFor(store,incident.peerId,incident);
      return human?'原来的设置核对不了，nxbridge 不会换别的设置硬接。消息已保留。'+(exit?'确定恢复不了的话，'+exitWaitingStep(exit):''):
        'Original settings cannot be verified. Preserve them and inspect the cause.'+(exit?' To stop waiting, '+exitWaitingStep(exit,false)+'.':'');
    }

    case 'restart_provider_unavailable':case 'restart_provider_conflict':case 'restart_config_unavailable':case 'restart_config_probe_unavailable':case 'restart_config_probe_unsupported':{
      const exit=recoveryExitFor(store,incident.peerId,incident);
      return human?'按上面的原因改好配置或 Codex 入口后，nxbridge 会自动按原会话恢复，不用再运行命令。'+(exit?'不打算改的话，'+exitWaitingStep(exit):''):
        'Same session auto-resumes once the original config or Codex entry is fixed.'+(exit?' To stop waiting, '+exitWaitingStep(exit,false)+'.':'');
    }

    case 'bootstrap_required':
      return(peer.host==='codex'?'Claude 会先试着运行一次；不行的话，':'')+'在普通 PowerShell 里运行 nxbridge bootstrap';
    case 'bootstrap_policy_unsupported':
      return `更新${entry}，或用 nxbridge setup --codex-command 指定支持严格启动的 Codex`;
    case 'workspace_untrusted':
      return `用${entry}在 ${peer.cwd} 打开一次 ${peer.host}（${home}），接受目录信任提示`;
    case 'trust_required':

      return `在使用${home}的 Codex 窗口里运行 /hooks，信任 nxbridge 的 hooks`;
    case 'launch_proxy_unavailable':
      return '恢复原会话启动时用的本机代理';
    case 'launch_profile_missing':
      return `重新安装或更新${entry}后会自动重试；要换用别的程序，运行 nxbridge config set hosts.${peer.host}.binary <程序完整路径>`;
    case 'launch_command_missing':case 'launch_command_invalid':
      return `改正你设置的 hosts.${peer.host}.command（运行 nxbridge config get hosts.${peer.host}.command 查看）`;
    case 'launch_probe_unavailable':
      return (!incident.launchPark&&!blocksOrdinary(incident)&&Number.isFinite(incident.nextAt)&&incident.nextAt>0&&incident.nextAt<Number.MAX_SAFE_INTEGER?
        LAUNCH_VERSION_PROBE_TEXT.retrying:LAUNCH_VERSION_PROBE_TEXT.unavailable)[human?'zh':'en'];
    case 'launch_provenance_missing':
      return `运行 nxbridge config set hosts.${peer.host}.binary <程序完整路径>，指定原安装渠道的程序；或在 ${peer.cwd} 里按会话 ID ${sid} 打开一次，让 nxbridge 记下程序`;
    case 'launch_image_ambiguous':
      return `等 Claude 桌面端更新完成（必要时完全退出再打开一次），会自动重试；或运行 nxbridge config set hosts.${peer.host}.binary <程序完整路径>，指定要用的那一份`;
    case 'profile_version_unsupported':case 'dedicated_mode_unsupported':
      return `把${entry}更新到支持这个会话的版本，再重新打开会话 ${sid}`;
    case 'original_home_changed':case 'cwd_mismatch':
      if(peer.host==='claude'&&incident.preconditionCode==='original_home_changed')return human?`检查 Claude 的配置目录和启动命令，确保恢复会话 ${sid} 时沿用${home}。如果是有意迁移，在原生窗口重新打开该会话`:
        `Tell the user to check Claude's configuration directory and launch command so session ${sid} resumes in its original configuration directory${incident.configHome?' '+incident.configHome:''}. For an intentional move, reopen the session in a native window.`;
      return `把${home}和工程目录 ${peer.cwd} 改回原来的；如果是有意迁移，在原生窗口重新打开会话 ${sid}`;
    case 'session_not_found':case 'session_ambiguous':case 'session_invalid':case 'resume_not_found':case 'rollout_not_found':
      return `找回会话 ${sid} 的历史记录（${home}）。确实找不回的话，可以让它退出，换一个新成员`;
    case 'invalid_config':
      return `修复${home}里的 ${peer.host} 配置文件`;
    case 'foreground_active':case 'claude_foreground_active':
      return '回到正在接手这个会话的窗口继续；那个窗口结束接手后，后台会自动恢复';
    case 'claude_release_unresolved':{
      const exit=recoveryExitFor(store,incident.peerId,incident);
      if(!exit)return human?'要继续协作，加一个新的 Claude 成员。':'To continue collaboration, add a new Claude member.';
      const step=claudeReplacementStep(incident.preconditionCode,exit);
      return human?step.zh:step.en;
    }
    case 'process_identity_unknown':case 'claude_start_pending':case 'claude_launch_unverified':
      return unknownRecoveryUserStep(sid,recoveryExitFor(store,incident.peerId,incident),human);
    case 'claude_inbox_idle_unverified':
      return human?'无法证明当前后台可以安全重启，已保留原会话；下一次正常恢复会改用持久目录中的消息连接。':
        'Safe restart could not be verified. Session kept. The next normal recovery will use a persistent inbox path.';
    case 'claude_inbox_scheduled_work':
      return '等原会话的后台任务和定时任务结束；核验空闲后会自动接着同一会话，消息已保留';
    case 'claude_inbox_delivery_unsettled':case 'delivery_unsettled':
    case 'session_busy':case 'runtime_workload_active':
    case 'owned_subscription_waiting':case 'owned_subscription_waiting_idle':case 'takeover_unverified':
      return;
    case 'owned_cold_resume_unconfirmed':
      return incident.precondition;
    case 'codex_socket_idle_unverified':case 'runtime_workload_unverified':{
      const exit=recoveryExitFor(store,incident.peerId,incident);
      const checking=!incident.launchPark&&!blocksOrdinary(incident)&&Number.isFinite(incident.nextAt)&&incident.nextAt>0&&incident.nextAt<Number.MAX_SAFE_INTEGER,
        host=peer.host==='claude'?'Claude':'Codex';
      return human
        ?`还没能确认原来的后台 ${host} 已经空闲、而且是 nxbridge 启动的那一个；`+
          (checking?'nxbridge 会继续核对，确认后自动接着原会话，消息都在。确认之前先不要另开这个会话。':
            'nxbridge 暂时不会自动接着恢复，原会话和消息都保留着，先不要另开这个会话。'+(exit?'要结束等待，'+exitWaitingStep(exit):''))
        :`The original background ${host} session’s idle state and process ownership remain unverified. `+
          (checking?'nxbridge keeps checking and resumes the same session once verified. Messages are kept. Wait for verification before opening the original session.':
            'nxbridge is not automatically resuming it for now. Session and messages are kept. Do not open another copy of this session.'+(exit?' To end the wait, '+exitWaitingStep(exit,false)+'.':''));
    }
    case 'owner_unverified':
      return incident.proof.pid

        ?`nxbridge 无法确认后台 Codex（PID ${incident.proof.pid}）是它单独启动的（可能是共用的后台或你自己的窗口），所以不会结束它；消息都还在。确定这个进程不再需要的话，等它空闲后自己关掉或结束它`
        :'nxbridge 无法确认这个后台 Codex 是它单独启动的（可能是共用的后台或你自己的窗口），所以不会结束它；消息都还在';

    default:
      return;
  }
}
export const recoverPartnerSchema=z.object({target_member_id:z.string().min(1).optional(),action:z.enum(['preview','retry','result','recycle','confirm_stop','recover_turn']).default('preview'),incident_id:z.string().min(1).max(128).optional(),evidence_revision:z.string().min(1).max(128).optional(),thread_id:z.string().min(1).max(128).optional(),turn_id:z.string().min(1).max(128).optional(),reason:z.string().trim().min(1).max(800).optional()});
export const RECOVER_PARTNER_TOOL={name:'recover_partner',description:RECOVER_PARTNER_DESCRIPTION,inputSchema:{type:'object' as const,properties:{target_member_id:{type:'string'},action:{type:'string',enum:['preview','retry','result','recycle','confirm_stop','recover_turn']},incident_id:{type:'string'},evidence_revision:{type:'string'},thread_id:{type:'string'},turn_id:{type:'string'},reason:{type:'string'}},additionalProperties:false},annotations:{readOnlyHint:false,destructiveHint:true,openWorldHint:false}};


export class ManagedRecovery {
  private stable=new Map<string,{at:number;wall:number;last:number;id:string;route?:string}>();
  private reconciled=new Map<string,string>();
  private clocks=new Map<string,{incidentId:string;wall:number;mono:number}>();
  constructor(private storage:HealthStorage,private now=Date.now,private monotonic=()=>performance.now()){}
  get(peerId:string):ManagedIncident|undefined{return this.storage.setting(managedRecoveryKey(peerId));}
  prune(peers:ReadonlyMap<string,unknown>):void{
    for(const records of [this.stable,this.reconciled,this.clocks])for(const id of records.keys())if(!peers.has(id))records.delete(id);
  }

  authorize(peerId:string,requestId:string):RecoveryAuthorization|undefined{
    const value=this.get(peerId);
    if(!value||blocksOrdinary(value)||value.userAuthorization?.id===requestId&&!value.userAuthorization.unused)return;

    return {peerId,sessionId:value.sessionId,configHome:value.configHome,...(value.state==='closed'?{}:{incidentId:value.id}),requestId};
  }
  private save(value:ManagedIncident,snapshot=value):void{
    if(value.detached&&!recoveryCustody(value))value.state='closed';
    if(value.claudeWaitSince!==undefined&&!claudeRecoveryWait(value))delete value.claudeWaitSince;
    value.updatedAt=this.now();this.storage.setSetting(managedRecoveryKey(value.peerId),value);
    if(value.state==='closed'){this.stable.delete(value.peerId);this.clocks.delete(value.peerId);this.reconciled.delete(value.peerId);}
    if(snapshot!==value){
      for(const key of Object.keys(snapshot))if(!Object.hasOwn(value,key))Reflect.deleteProperty(snapshot,key);
      Object.assign(snapshot,value);
    }
  }
  private current(value:ManagedIncident):ManagedIncident|undefined{
    const current=this.get(value.peerId);
    return current&&current.state!=='closed'&&current.id===value.id&&current.pairId===value.pairId&&current.sessionId===value.sessionId&&current.configHome===value.configHome?current:undefined;
  }
  private currentAttempt(value:ManagedIncident):ManagedIncident|undefined{
    const current=this.current(value),expected=value.attempts.at(-1),actual=current?.attempts.at(-1);
    if(current&&!blocksOrdinary(current)&&current.state===value.state&&actual?.id===expected?.id&&actual?.state===expected?.state)return current;
  }
  publishNotice(value:ManagedIncident,build:(current:ManagedIncident)=>RecoveryNotice|undefined){
    const current=this.currentAttempt(value);if(!current||current.detached)return;
    const notice=build(current);if(!notice)return;

    const published={...current,notice};
    this.storage.setSetting(managedRecoveryKey(current.peerId),published);
    value.notice=notice;
    return published;
  }

  updateRecycle(value:ManagedIncident,expected:CodexRecycleOperation|undefined,next:CodexRecycleOperation|undefined,commit?:(incident:ManagedIncident)=>void):ManagedIncident{
    return this.storage.transaction(()=>{
      const current=this.get(value.peerId);
      if(!current||current.detached||current.state==='closed'||current.id!==value.id||current.pairId!==value.pairId||current.sessionId!==value.sessionId||current.configHome!==value.configHome||current.recycle?.step!==expected?.step)
        throw new BridgeError('incident_changed','回收核验期间，当前会话或恢复阶段已经改变。');
      const waiting=recycleWaitPhase(next);
      if(next&&waiting){
        const now=this.now(),prior=expected?.waitSince??current.updatedAt;
        next.waitSince=waiting===recycleWaitPhase(expected)&&prior<=now?prior:now;
      }else if(next)delete next.waitSince;
      current.recycle=next;
      if(next?.phase==='awaiting_partner'&&next.basis.decision.noticePosted)current.recyclePublication=next.basis.decision;

      else if(expected?.phase==='awaiting_partner'&&expected.basis.decision.noticePosted)current.recyclePublication=expected.basis.decision;

      if(next?.observationGap?.lapsedRevision||expected&&next?.phase==='observing'&&!next.basis||
        !next&&expected?.trigger==='native_thread_wedged')
        delete current.recyclePublication;
      if(next?.phase==='held'||next?.phase==='awaiting_partner'){
        current.state='blocked';current.preconditionCode=next.phase==='held'?next.code:'codex_recycle_confirmation';current.precondition=next.phase==='held'?next.reason:undefined;
      }else if(next?.phase==='ready'){
        current.state='ready';delete current.preconditionCode;delete current.precondition;delete current.error;delete current.launchPark;
      }else if(next?.phase==='handback'){
        current.state='pending';current.nextAt=0;delete current.preconditionCode;delete current.precondition;
      }else if(next){
        current.state='recovering';delete current.preconditionCode;delete current.precondition;
      }else{
        current.state=current.attempts.filter(row=>!row.extra&&!row.user).length>=3?'exhausted':'pending';current.nextAt=0;
        delete current.preconditionCode;delete current.precondition;delete current.error;
      }
      this.save(current);commit?.(current);return current;
    });
  }
  recycleTransaction<T>(work:()=>T):T{return this.storage.transaction(work);}
  revokeRecycle(value:ManagedIncident,notify?:()=>void):void{
    this.storage.transaction(()=>{
      const current=this.current(value);
      if(!current||current.detached||current.recycle?.step!==value.recycle?.step)return;
      notify?.();current.detached=true;this.save(current);
    });
  }
  closeRecycle(value:ManagedIncident):void{
    this.storage.transaction(()=>{
      const current=this.current(value);
      if(!current||current.recycle?.step!==value.recycle?.step)return;

      if(recoveryCustody({...current,recycle:undefined})){
        delete current.recycle;
        if(recoveryAttemptUnsettled(current))current.state='unknown';
      }else current.state='closed';
      this.save(current);
    });
  }
  lastRecycle(peerId:string):number|undefined{return this.storage.setting('codexRecycleAt:'+peerId);}
  recordRecycle(peerId:string,at:number):void{this.storage.setSetting('codexRecycleAt:'+peerId,at);this.stable.delete(peerId);}
  observe(peer:Peer,pair:Pick<Pair,'id'>&{membershipId?:string|null},endpoint?:Endpoint,proof:RecoveryProof={}):ManagedIncident{
    if(!peer.sessionId)throw new BridgeError('session_missing','恢复需要原会话 ID。');
    return this.storage.transaction(()=>{
      const previous=this.get(peer.id),sourceHome=proof.configHome||endpoint?.configHome||(previous?.sessionId===peer.sessionId?previous.configHome:undefined);
      const home=sourceHome?normalizedHome(sourceHome):'';
      const scope=this.storage.cooperationFor?.(peer.id);
      const membershipId=pair.membershipId!==undefined?pair.membershipId:scope?.id===pair.id?scope.membershipId:undefined;
      const groupKind=scope?.id===pair.id?scope.kind:undefined;
      const same=previous&&previous.host===peer.host&&previous.sessionId===peer.sessionId&&previous.configHome===home;
      if(previous&&!same&&recoveryCustody(previous))throw new BridgeError('recovery_uncertain','原会话仍有未结算的操作，不能覆盖恢复记录。');

      if(previous&&(codexRecycleFenced(previous)||previous.claudeStop==='submitted'))return previous;
      const continuing=same&&(previous!.detached||previous!.state!=='closed'&&!codexRecycleCompleted(previous));
      if(previous&&continuing&&!previous.detached&&previous.pairId===pair.id&&previous.membershipId===membershipId&&
        (!previous.groupKind||previous.groupKind===groupKind)){
        this.reconcile(previous);return previous;
      }
      const value:ManagedIncident={version:1,id:randomUUID(),peerId:peer.id,pairId:pair.id,membershipId,groupKind,host:peer.host,sessionId:peer.sessionId!,configHome:home,openedAt:this.now(),updatedAt:this.now(),state:'pending',proof:{endpoint:endpoint?.address,runtimeId:endpoint?.runtimeId,pid:endpoint?.pid,procStart:endpoint?.procStart,...proof,configHome:proof.configHome||endpoint?.configHome},attempts:[],nextAt:0,noticeId:randomUUID()};
      if(previous&&continuing){

        value.proof=previous.proof;value.attempts=previous.attempts;
        value.nextAt=previous.launchPark?0:previous.nextAt;
        const last=value.attempts.at(-1);
        if(last?.state==='claimed')last.state='unknown';
        if(previous.state==='unknown'||recoveryAttemptUnsettled(value))value.state='unknown';
        else if(value.attempts.filter(automatic).length>=3)value.state='exhausted';
        if(previous.preconditionCode==='claude_release_unresolved'){
          if(value.state!=='unknown')value.state='blocked';
          value.preconditionCode=previous.preconditionCode;
          value.nativeIntentId=previous.nativeIntentId;
        }
      }
      this.reconciled.set(peer.id,value.id);this.stable.delete(peer.id);this.clocks.delete(peer.id);this.save(value);this.storage.event('recovery.opened',{incidentId:value.id,peerId:peer.id,sessionId:peer.sessionId});return value;
    });
  }
  private reconcile(value:ManagedIncident):boolean{
    if(this.reconciled.get(value.peerId)===value.id)return false;
    this.reconciled.set(value.peerId,value.id);
    if(blocksOrdinary(value))return false;
    const last=value.attempts.at(-1);
    if(last?.state==='claimed'){last.state='unknown';value.state='unknown';value.error='协调器在启动结果确认前退出，先核对原生进程。';}
    else if(value.state==='exhausted')value.nextAt=Math.max(value.nextAt,slowLaunchAt(value));
    else if(waitingForHistory(value)){

      const interval=Math.min(SLOW_RECOVERY_MS,Math.max(0,value.nextAt-value.updatedAt));
      value.nextAt=Math.min(value.nextAt,this.now()+interval);
    }
    else if(!value.launchPark&&(value.nextAt>this.now()||value.updatedAt>this.now()))value.nextAt=this.now()+Math.min(120000,Math.max(0,value.nextAt-value.updatedAt));
    this.save(value);return true;
  }
  blocked(value:ManagedIncident,error:unknown,park?:LaunchPark,nativeIntentId?:string):void{
    const current=this.currentAttempt(value);if(!current)return;
    const detail=error as {code?:string;recycleEvidence?:string}|null,code=String(detail?.code??'precondition_failed');
    if(current.preconditionCode==='claude_release_unresolved'&&code!=='claude_release_unresolved')return;
    if(nativeIntentId)current.nativeIntentId??=nativeIntentId;
    const last=current.attempts.at(-1);
    if(last?.state==='claimed')last.state=code==='claude_child_pending'||error instanceof DeliveryError&&error.uncertain?'unknown':'failed';
    const modeWait=code==='claude_mode_pending';
    if(modeWait&&current.preconditionCode!=='claude_mode_pending')current.modeWaitSince=this.now();
    if(current.state==='unknown'||last?.state==='unknown'){

      this.failAttempt(current,error,true);
      if(code==='claude_release_unresolved')current.preconditionCode=code;
      else if(modeWait)current.preconditionCode='claude_mode_pending';
      this.save(current,value);return;
    }
    const waiting=this.observeClaudeWait(current,error)??code;

    const preconditionCode=waiting==='owned_subscription_waiting'?(detail?.recycleEvidence==='loaded_unleased'?'owned_subscription_waiting_idle':
      detail?.recycleEvidence==='cold_exhausted'?'owned_cold_resume_unconfirmed':waiting):waiting;
    const previous=current.state==='blocked'&&!current.launchPark?current.preconditionCode:undefined;
    current.nextAt=park?Number.MAX_SAFE_INTEGER:preconditionRecheckAt(preconditionCode,previous,current.nextAt,this.now());
    current.state='blocked';current.precondition=describeError(error).slice(0,1200);current.preconditionCode=preconditionCode;
    current.changedFields=preconditionCode==='restart_profile_changed'?(error as {changedFields?:string[]}).changedFields:undefined;
    current.error=current.precondition;current.launchPark=park;current.entry=launchEntryFacts(error).entry;
    this.stable.delete(value.peerId);this.save(current,value);
  }
  rearm(value:ManagedIncident):void{
    const current=this.currentAttempt(value),previous=value.launchPark,park=current?.launchPark;
    if(!current||!previous||!park||previous.code!==park.code||previous.fingerprint!==park.fingerprint)return;
    delete current.launchPark;delete current.precondition;delete current.preconditionCode;delete current.error;current.nextAt=0;
    if(current.state==='blocked')current.state='pending';
    this.save(current,value);
  }
  due(value:ManagedIncident,recheck?:(at:number)=>void):boolean{
    const current=this.current(value);
    if(!current||current.detached&&current.claudeStop!=='submitted'||blocksOrdinary(current)||current.launchPark||current.preconditionCode==='claude_release_unresolved'||current.state==='recovering')return false;
    if(current.state==='exhausted'){
      const at=Math.max(current.nextAt,slowLaunchAt(current));
      recheck?.(at);
      return at<=this.now();
    }

    const history=waitingForHistory(current);
    if(history)this.reconcile(current);
    const wall=this.now(),mono=this.monotonic(),prior=this.clocks.get(value.peerId);
    this.clocks.set(value.peerId,{incidentId:current.id,wall,mono});
    const limit=history?SLOW_RECOVERY_MS:120000;
    if(prior?.incidentId===current.id&&Math.abs((wall-prior.wall)-(mono-prior.mono))>10000&&current.nextAt>wall+limit){current.nextAt=wall+limit;this.save(current,value);}
    recheck?.(current.nextAt);
    return current.nextAt<=wall;
  }

  retireNativeIntent(value:ManagedIncident,binding:NativeOwnership):boolean{
    const current=this.currentAttempt(value);
    if(!current||current.host!=='claude'||current.preconditionCode!=='claude_release_unresolved'||
      current.peerId!==binding.peerId||current.sessionId!==binding.sessionId||
      current.nativeIntentId!==undefined&&current.nativeIntentId!==binding.id||!priorBootIntent(binding))return false;
    assertNativeSnapshot(binding.home,current.peerId,binding);
    const last=current.attempts.at(-1);
    if(last?.state==='unknown'||last?.state==='claimed')last.state='failed';
    current.state='pending';current.nextAt=0;
    delete current.nativeIntentId;delete current.precondition;delete current.preconditionCode;delete current.error;
    this.save(current,value);return true;
  }

  retiredClaudeStop(peerId:string,incidentId:string):void{
    const current=this.get(peerId);
    if(current&&retireClaudeStop(current,incidentId))this.save(current);
  }

  absent(value:ManagedIncident):void{
    const current=this.currentAttempt(value);
    if(!current||current.claudeStop==='submitted'||current.preconditionCode==='claude_release_unresolved')return;
    const last=current.attempts.at(-1);
    if(current.state!=='unknown'&&last?.state!=='unknown')return;
    if(last?.state==='unknown')last.state='failed';
    if(current.preconditionCode==='claude_child_pending'){
      delete current.preconditionCode;delete current.precondition;delete current.error;
    }
    current.state='pending';this.save(current,value);
  }

  exited(value:ManagedIncident):void{
    const current=this.currentAttempt(value);if(!current||current.state!=='ready')return;
    current.state='pending';current.nextAt=0;this.stable.delete(value.peerId);this.save(current,value);
  }

  bindWorker(value:ManagedIncident,launchId:string):void{
    const current=this.currentAttempt(value),attempt=current?.attempts.at(-1);
    if(!current||current.detached||attempt?.state!=='claimed'||attempt.workerLaunchId)
      throw new BridgeError('incident_changed','本次恢复已改变或已绑定其他启动，未放行新的 worker。');
    attempt.workerLaunchId=launchId;attempt.workerStartedAt=this.now();this.save(current,value);
  }
  claim(value:ManagedIncident,extraReason?:string,authorization?:RecoveryAuthorization):Attempt{
    return this.claimLaunch(value,extraReason===undefined?'ordinary':'extra',extraReason,authorization);
  }

  claimRetry(value:ManagedIncident,reason:string,incidentId?:string):Attempt{
    return this.claimLaunch(value,'retry',reason,undefined,incidentId);
  }

  canRetryIdle(peer:Peer,configHome:string):boolean{
    const scope={host:peer.host,sessionId:peer.sessionId!,configHome:normalizedHome(configHome)};
    if(recentLaunches(this.storage,scope,this.now()).length>=6)return false;
    const value=this.get(peer.id);
    if(!value||value.state==='closed')return true;
    if(value.sessionId!==scope.sessionId||value.configHome!==scope.configHome||value.launchPark||value.claudeStop||
      value.state==='unknown'||value.state==='recovering'||recoveryAttemptUnsettled(value))return false;
    return value.attempts.filter(automatic).length>=3?!value.attempts.some(row=>row.extra):value.nextAt<=this.now();
  }
  private claimLaunch(value:ManagedIncident,kind:'ordinary'|'extra'|'retry',reason?:string,authorization?:RecoveryAuthorization,incidentId?:string):Attempt{
    const result=this.storage.transaction(()=>{
      const current=this.current(value);if(!current)throw new BridgeError('incident_changed','恢复事件已经改变或结束。');
      if(current.detached||current.claudeStop==='submitted'||current.preconditionCode==='claude_release_unresolved')throw new BridgeError('recovery_uncertain','原生操作仍在核验或成员资格已失效，未提交新启动。');
      if(blocksOrdinary(current))throw new BridgeError('recovery_in_progress','当前事件已有专用 Codex 恢复记录，未另行启动。');
      const ordinary=current.attempts.filter(row=>!row.extra&&!row.user).length;
      const extra=kind==='extra'||kind==='retry'&&ordinary>=3,last=current.attempts.at(-1);
      const user=authorization?.peerId===current.peerId&&authorization.sessionId===current.sessionId&&authorization.configHome===current.configHome
        &&(!authorization.incidentId||authorization.incidentId===current.id)
        &&(current.userAuthorization?.id!==authorization.requestId||current.userAuthorization.unused);
      if(current.state==='unknown'||last?.state==='claimed'||last?.state==='unknown')throw new BridgeError('recovery_uncertain','上次启动结果尚未核验，未重复启动。');
      const expected=value.attempts.at(-1);
      if(current.state!==value.state||last?.id!==expected?.id||last?.state!==expected?.state)throw new BridgeError('incident_changed','启动前，恢复事件的处理阶段已经改变。');
      if(extra&&current.attempts.some(row=>row.extra))throw new BridgeError('recovery_exhausted','本次事件的额外恢复已使用，请查看已有结果。');
      if(kind==='retry'&&extra&&incidentId!==current.id)throw new BridgeError('invalid_arguments','额外恢复需要当前事件 ID 和记录原因。');
      if(extra&&ordinary<3)throw new BridgeError('recovery_not_exhausted','自动恢复额度尚未用完，请先核对当前前置条件。');
      const exhaust=(error:BridgeError,nextAt=current.nextAt)=>{current.state='exhausted';current.nextAt=nextAt;current.error=error.message;this.save(current,value);return error;};
      if(!extra&&!user&&ordinary>=3){
        const nextAt=Math.max(current.nextAt,slowLaunchAt(current));
        if(nextAt>this.now())return exhaust(new BridgeError('recovery_exhausted','自动恢复已尝试三次，正在等待下次重试。'),nextAt);
      }
      if(!extra&&!user&&current.nextAt>this.now())throw new BridgeError('recovery_backoff','恢复正在退避，未启动新进程。');
      const key=capKey(current),history=recentLaunches(this.storage,current,this.now());
      if(!user&&history.length>=6)return exhaust(new BridgeError('recovery_rate_limited','同一会话一小时内已启动六次，已暂停自动恢复。'),history[0]!+3600000);
      const attempt:Attempt={id:randomUUID(),at:this.now(),state:'claimed',extra,...(user?{user:true}:{}),...(reason?{reason}:{})};
      if(user){
        current.userAuthorization={id:authorization.requestId,unused:false};current.nextAt=0;
        this.storage.event('recovery.user_authorized',{incidentId:current.id,peerId:current.peerId,requestId:authorization.requestId});
      }

      if(!extra&&!user&&ordinary>=3)current.attempts.splice(current.attempts.findIndex(automatic),1);
      current.attempts.push(attempt);current.state='recovering';delete current.precondition;delete current.preconditionCode;delete current.error;
      this.stable.delete(current.peerId);
      this.storage.setSetting(key,[...history,this.now()]);this.save(current,value);return attempt;
    });

    if(result instanceof BridgeError)throw result;
    return result;
  }
  private observeClaudeWait(value:ManagedIncident,error:unknown){
    if(value.host!=='claude')return;
    const detail=error as ClaudeWaitEvidence|undefined,worker=workerWaitSince(value);
    const code=nativeReservationWaiting(error)?'claude_native_recovery_waiting':
      detail?.code==='claude_child_pending'||worker!==undefined?'claude_child_pending':undefined;
    if(!code)return;
    const since=detail?.claudeWaitSince??(code===value.preconditionCode?value.claudeWaitSince:undefined)??(code==='claude_child_pending'?worker:undefined);
    value.claudeWaitSince=since===undefined?this.now():Math.min(this.now(),since);
    return code;
  }
  private failAttempt(value:ManagedIncident,error:unknown,uncertain:boolean):void{
    const wait=uncertain&&this.observeClaudeWait(value,error);
    delete value.precondition;delete value.preconditionCode;delete value.launchPark;
    if(wait)value.preconditionCode=wait;
    value.state=uncertain?'unknown':value.attempts.filter(row=>!row.extra&&!row.user).length>=3?'exhausted':'pending';
    value.error=describeError(error).slice(0,1200);
    value.nextAt=this.now()+(value.state==='exhausted'?SLOW_RECOVERY_MS:(delays[Math.max(1,value.attempts.filter(automatic).length)]??120000));
    this.stable.delete(value.peerId);
  }
  settled(value:ManagedIncident,error?:unknown,uncertain=false):void{
    const current=this.currentAttempt(value);if(!current)return;

    if(current.preconditionCode==='claude_release_unresolved'||!error&&current.claudeStop==='submitted')return;
    const last=current.attempts.at(-1);
    if(error){
      uncertain||=current.state==='unknown'||last?.state==='unknown';
      if(last?.state==='claimed'){last.state=uncertain?'unknown':'failed';last.error=describeError(error).slice(0,1200);}
      this.failAttempt(current,error,uncertain);
    }else{if(last?.state==='claimed'||last?.state==='unknown')last.state='ready';current.state='ready';current.nextAt=0;clearClaudeStop(current);delete current.error;delete current.precondition;delete current.preconditionCode;delete current.launchPark;}
    this.save(current,value);
  }

  stabilityProbe(peer:Peer,room:CooperationMembership,endpoint:Endpoint,incident=this.get(peer.id)){
    if(!incident||!tracksStability(incident)||!currentRecoveryScope(incident,room)||incident.sessionId!==peer.sessionId||
      !endpoint.active||endpoint.pendingContext||endpoint.peerId!==peer.id||
      endpoint.managedSessionId&&endpoint.managedSessionId!==peer.sessionId)return;
    if(peer.host==='claude'&&(endpoint.mode!=='claude-inbox'||!endpoint.pid||!endpoint.procStart||
      endpoint.configHome&&incident.configHome&&endpoint.configHome!==incident.proof.configHome&&normalizedHome(endpoint.configHome)!==incident.configHome))return;
    const store=this.storage,stamp=runtimeStamp(memberStamp(peer,room,store.bindings?.current(peer.id),endpoint),endpoint.deliveryRevision);
    return(healthy:boolean)=>{
      const current=store.getPeer?.(peer.id),group=store.cooperationFor?.(peer.id);
      if(!current||current.owner!=='nxbridge'||current.enabled===false||!group||group.paused)return;
      const binding=store.bindings?.current(peer.id),active=effectEndpoint(store,current,binding);
      if(!active||active.pendingContext||binding?.transitioning||active.managedSessionId!==endpoint.managedSessionId||active.configHome!==endpoint.configHome||
        runtimeStamp(memberStamp(current,group,binding,active),active.deliveryRevision)!==stamp)return;
      const value=this.currentAttempt(incident);
      if(value&&value.preconditionCode===incident.preconditionCode)
        this.ready(peer.id,healthy&&(current.state==='ready'||current.state==='busy'),stamp,value);
    };
  }
  ready(peerId:string,healthy:boolean,route?:string,value=this.get(peerId)):void{
    if(!value||value.detached||!tracksStability(value))return;
    if(!healthy){this.stable.delete(peerId);return;}
    if(value.state!=='ready')this.settled(value);
    if(value.state!=='ready')return;
    const at=this.monotonic(),wall=this.now(),prior=this.stable.get(peerId);
    if(!prior||prior.id!==value.id||prior.route!==route||at-prior.last>10000||wall-prior.wall>at-prior.at+10000||wall<prior.wall){
      this.stable.set(peerId,{at,wall,last:at,id:value.id,route});return;
    }
    prior.last=at;
    if(at-prior.at>=60000){value.state='closed';this.save(value);this.storage.event('recovery.closed',{incidentId:value.id,peerId});}
  }
}
