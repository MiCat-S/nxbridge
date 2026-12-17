import {claudeModeStep,claudeLaunchGuidance,claudeRootDiagnostic} from '../../shared/claude-launch-text.js';
import {displayTimestamp} from '../../shared/time.js';
import type {Peer} from '../../types.js';
import type {TakeoverPermissionHold,TakeoverPermissionView} from '../../hosts/takeover-permission.js';
import {permissionVisibility} from '../recovery/takeover-permission-state.js';
import {takeoverPermissionHoldModel,takeoverPermissionHoldStatus,takeoverPermissionStatus,takeoverPermissionStatusModel} from '../recovery/takeover-permission-copy.js';
import {redactDiagnosticText} from '../../shared/diagnostic-redaction.js';
import type {PairLoss} from '../pairing/pair-loss.js';
import type {PermissionGuidance} from '../../integration/mcp/permission-guidance.js';
import {codexImageFailure,providerStatusCause} from '../../hosts/codex/codex-model-request.js';
import {hookTrustMessage} from '../../hosts/codex/codex-hook-trust.js';
import {configHookTrustMessage,hookRefreshIssueMessage,isStaleUserWindows,restartPauseStatus,staleUserWindowsMessage} from '../../hosts/codex/codex-hook-text.js';
import type {StaleUserWindow} from '../../hosts/codex/codex-hook-text.js';
import {formationStateText} from '../../integration/room-formation-view.js';
import {agyLoginNeeded,pairLaunchFailureText,statusNamesMember} from '../../integration/room-copy.js';
import {launchFailureText,memberIsForeground,memberOpenCommand,memberRecoveryHostingLines,recoveryAutoWait,recoveryOwnsLaunchStep,recoveryRecheckScheduled,roomMemberWindow,roomPauseStatusText,
  AGY_PROFILE_UNKNOWN,STATUS_EN,providerPauseStatusText,statusBarMore,stripStatusSelfPointer,type AgyEnrollmentView,type OpenCandidateMember,type StatusBarLines,type StatusProblem} from '../../integration/room-copy.js';
import type {AgyRoomStatus} from '../rooms/agy-runtime.js';
import type {DeliveryWait} from '../delivery/delivery-guidance.js';
import {automaticWait} from '../delivery/delivery-onset.js';
import type {IncidentStatus} from './runtime-incidents.js';
import type {TurnHealth} from './turn-health.js';
import {loginProblem,loginRejection,type LoginAttempt} from './login-rejection.js';
import {immediateTakeoverStep,takeoverWaitProblem,type TakeoverWait} from './takeover-wait.js';
import {modProblem,type ModStatus} from './mod-status.js';
import {applyStatusVisibility,QUIET_MS,statusProblemModelText,StatusQuietClock,visibleStatusProblems,type AutomaticStatusTiming} from '../../shared/status-visibility.js';
export {detachedTakeoverProblem,type TakeoverWait} from './takeover-wait.js';

type Copy=Pick<StatusProblem,'zh'|'en'|'code'>;
export const STATUS_PROJECTION_TEXT={
  paused:(id:string):Copy=>({zh:roomPauseStatusText(id),en:`room paused; user runs nxbridge room resume --room ${id}`}),
  disabled:(host:Peer['host'],id:string,inRoom:boolean):Copy=>({
    zh:`nxbridge 已关闭：不唤醒${inRoom?'，发给它的消息先保留，重新开启后继续送达':'、不收新消息，关闭前收到的消息保留'}（重新开启：在独立终端运行 nxbridge on ${host} --member ${id}）。`,
    en:`nxbridge off for this member: no wake, ${inRoom?'messages held until re-enabled':'new messages refused, existing queue kept'}; only the user can re-enable (AI can't)`,
  }),
  delivery:(wait:DeliveryWait):Copy=>({zh:wait.message,en:`Codex delivery ${wait.state}${wait.reason?' ('+wait.reason+')':''}${wait.open_command?'; user can run '+wait.open_command:''}`}),
  claudeHuman:(open?:string):Copy=>open?
    {zh:`后台 Claude 在等你批准操作或回答问题：在独立终端运行 ${open} 转到前台处理。`,en:`background Claude awaits the user's approval/answer; user runs ${open}`}:
    {zh:'Claude 在等你批准操作或回答问题，请到它的窗口处理。',en:'Handle the pending approval or question in the native Claude window.'},
  codexCause:(cause:Copy&{failed?:boolean}):Copy=>cause.failed?
    {zh:`这一轮失败：${cause.zh}`,en:STATUS_EN.failed(cause.en)}:
    {zh:`在等模型服务：${cause.zh}，正在自动重试。`,en:`Codex retrying: ${cause.en}`},
  failed:{zh:'这一轮失败了，原因不明。',en:STATUS_EN.failed('cause unknown')},
  reconnecting:{zh:'连接断了，正在自动重连。',en:'Network reconnecting.'},
  progressUnobserved:{zh:'暂时看不到最新进度（读不到最新一步，不代表卡住）。',en:'Latest progress could not be observed.'},
  silent:(minutes:number):Copy=>({zh:`已经 ${minutes} 分钟没有新进展，原因不明。`,en:'No recent progress observed; cause unknown.'}),
  completion:(zh:string,state:string|undefined,reason:string|undefined):Copy=>({zh,en:`completion guard: ${state??'unknown'}${reason?' ('+reason+')':''}`}),
  childCompletion:(zh:string):Copy=>({zh,en:'subagent completion unconfirmed'}),
  hosting:{zh:'原会话正在窗口和后台之间转交，消息先保留。',en:'The original session is being handed over between a window and the background. Messages are kept.'},
};
type Member=OpenCandidateMember&Parameters<typeof memberRecoveryHostingLines>[0]&{
  member_id:string;name:string;address:string;host:Peer['host'];owner?:Peer['owner'];state:Peer['state'];enabled:boolean;
  model?:string|null;effort?:string|number;
  health?:Pick<TurnHealth,'state'|'modelRequest'|'loginRejection'|'error'|'progressEvidence'|'retry'|'lastProgressAt'|'toolWait'|'imageRejection'|'bridgeImagesPaused'>&{turnId?:string};
  provider_pause?:Parameters<typeof providerPauseStatusText>[0];
  delivery_wait?:DeliveryWait;
  launchFailure?:Partial<NonNullable<Peer['launchFailure']>>;
  claude_context_hold?:Copy;
  mod_reload_restart?:ModStatus&{hold_code?:string};
  partner_profile?:{status?:string;delivery_held?:boolean;error?:{message?:string};at?:number;failed_at?:number;failure_text?:Copy;warnings?:readonly string[];tier_notice?:{message:string};requested?:object};
  retryBudget?:Record<string,unknown>;
  completion_guard?:{state?:string;reason?:string;user_text?:string;hold?:string;completed_at?:number};
  childCompletions?:{hold?:{reason?:string;observing?:boolean;at?:number}|null};
  pause_reason?:string;
  pauseReason?:string;
  stateSince?:number;
  permission_change?:TakeoverPermissionView&{status_text?:string};
  permission_hold?:TakeoverPermissionHold;
  takeover_wait?:TakeoverWait;
  claude_auto_mode?:{phase:string;at:number};
  pause_detail?:Parameters<typeof restartPauseStatus>[0];
};
interface IntegrationIssue extends ModStatus {
  peerId?:string;code:string;scope?:string;owner?:string;message?:string;human_message?:string;model_message?:string;
  config_home?:string;trust?:'required'|'trusted'|'unknown';user_windows?:readonly {name:string;peer_id?:string}[];
  state?:string;error_code?:string;waiting_for?:string;refresh_wait?:string;exit_scope?:'pair'|'room';
  retry_command?:string;exit_command?:string;since?:number;unconfirmed?:unknown;
}
interface Projection {
  configuration?:Copy;
  loginAttempts?:ReadonlyMap<string,LoginAttempt>;
  blockedWakes?:readonly {subjectId:string;recipientId:string;failed:boolean;reason:'mod'|'identity'|'policy'|'connection'|'agy_foreground'}[];
  quietClock?:StatusQuietClock;
  room?:{id:string;paused:boolean;kind?:'room'|'pair'}|null;
  loss?:PairLoss&{restore_state:string};
  waitingContext?:string;
  permission?:PermissionGuidance;
  selfId?:string;
  members:readonly Member[];
  continuation?:StatusProblem;
  replacements?:readonly (Copy&{member_id:string;user?:boolean})[];
  incidents?:readonly IncidentStatus[];
  integrationIssues?:readonly IntegrationIssue[];
  formation?:Parameters<typeof formationStateText>[0]&{since?:number;plan_id?:string};
  agy?:AgyRoomStatus;
  agySyncSince?:number;
  upgrade?:{since:number;notice?:import('../../ipc/broker-upgrade-retry.js').UpgradeNotice;waiting_for?:string;operation?:import('../../hosts/native-controls.js').NativeOperation};
  agy_enrollments?:readonly AgyEnrollmentView[];
}
const transitionalLaunch=new Set(['formation_origin_disabled','formation_activation_held','formation_permission_changed','claude_policy_unverified','session_unverified']);
const userAgy=new Set(['agy_unavailable','agy_plugin_disabled','agy_protocol_version','agy_resume_unsupported']);
const automaticAgy=new Set(['agy_recovery_resetting','agy_recovery_active_tools','agy_idle_unverified']);
const retryingRecovery=new Set(['claude_start_pending','process_identity_unknown','launch_probe_unavailable','codex_socket_idle_unverified','runtime_workload_unverified']);
const automaticCompletion=new Set(['foreground_busy','notice_cooldown','notice_retry_held','foreground_tip_pending']);
const takeoverConditions=new Set(['takeover_unverified','legacy_takeover_unverified','foreground_active','claude_foreground_active',
  'claude_child_stopping','claude_interrupt_timeout','owned_subscription_waiting','owned_subscription_waiting_idle']);
const agyProblem=(agy:AgyRoomStatus,now:number)=>Boolean(agy.status_text)&&
  !(agy.state==='offline'&&!agy.code&&!agy.turnFailure&&!agy.providerPause&&!agy.rearmPending)&&
  (agy.state!=='busy'||Boolean(agy.progress&&now-agy.progress.at>=600_000));

type PermissionMember=Pick<Member,'member_id'|'host'|'name'|'permission_change'|'permission_hold'>;
function permissionProjection(member:PermissionMember,now:number,leftRoom=false){
  const {permission_change:view,permission_hold:hold,member_id}=member;
  if(!view&&!hold)return;
  const {owner,priority,since,quiet,hint}=permissionVisibility(view,hold,now);
  if(!owner)return;

  const waiting=hold&&(!view||hint==='order'||hint==='overlap');
  const zh=waiting?takeoverPermissionHoldStatus(hold,member,leftRoom):
    view?.status_text??(view&&takeoverPermissionStatus(view,member));
  const en=waiting?takeoverPermissionHoldModel(hold,member,leftRoom):view&&takeoverPermissionStatusModel(view,member);
  if(!zh||!en)return;
  const problem:StatusProblem={member_id,owner,zh,en,quiet,...(since?{since}:{}),...(leftRoom?{code:'detached_permission_hold'}:{})};

  return{priority,problem:owner==='auto'&&since&&!quiet?applyStatusVisibility(problem,{since},now):problem};
}

export function detachedPermissionProblem(member:Pick<Peer,'id'|'name'|'host'>,hold:TakeoverPermissionHold,now=Date.now()):StatusProblem|undefined{
  return permissionProjection({member_id:member.id,name:member.name,host:member.host,permission_hold:hold},now,true)?.problem;
}


export function projectStatus(input:Projection,now=Date.now()):{problems:StatusProblem[];status_bar:StatusBarLines}{
  const ranked:{priority:number;problem:StatusProblem;timing?:AutomaticStatusTiming}[]=[],seen=new Set<string>();
  const retryClocks:string[]=[];
  const add=(owner:StatusProblem['owner'],priority:number,copy:Copy|undefined,member_id?:string,timing?:AutomaticStatusTiming)=>{
    const zh=stripStatusSelfPointer(copy?.zh),en=copy?.en?.trim();
    if(!zh||!en)return;
    const key=JSON.stringify([member_id,zh]);
    if(seen.has(key))return;
    seen.add(key);ranked.push({priority,problem:{...(member_id?{member_id}:{}),...(copy?.code?{code:copy.code}:{}),owner,zh,en},timing});
  };
  const {room,agy,members,loss,permission}=input;
  if(input.configuration)add('user',40,input.configuration);
  if(input.upgrade){
    const {since,waiting_for,operation,notice}=input.upgrade;
    const fact={state:'service_upgrading' as const,waiting_for};
    const reason=operation&&{
      restart:['重启','restart'],launch:['启动','startup'],stop:['停止','shutdown'],
      resume:['恢复会话','session recovery'],settings:['确认设置','settings confirmation'],takeover:['接管会话','session takeover'],
    }[operation];
    const code='broker_upgrade_pending';
    if(notice)add(notice.action?'user':'auto',notice.action?40:135,{...notice,code});
    else add('auto',135,reason?{code,
      zh:`nxbridge 正在升级，等 ${waiting_for??'其他成员'} ${reason[0]}结束后自动完成，无需操作。`,
      en:`nxbridge is upgrading. It finishes automatically after ${waiting_for??'another member'}'s ${reason[1]}. No action needed.`,
    }:{code,zh:hookRefreshIssueMessage(fact,true),en:hookRefreshIssueMessage(fact)},undefined,{since});
  }
  if(Number.isFinite(input.agySyncSince)&&(!room||members.some(member=>member.host==='agy'&&member.enabled)))
    add('auto',240,{zh:'正在使用 Gemini 插件的窗口关闭后，更新会自动完成，无需操作。',
      en:'The Gemini plugin will update automatically when the windows using it close. No action needed.'},undefined,{since:input.agySyncSince});
  for(const replacement of input.replacements??[])add(replacement.user?'user':'auto',85,replacement,replacement.member_id);
  const executionBlocked=new Set<string>();
  const blockedImages=new Map<string,Copy>();
  for(const {subjectId,recipientId,failed,reason} of input.blockedWakes??[]){
    const subject=members.find(member=>member.member_id===subjectId),target=members.find(member=>member.member_id===recipientId);
    if(!subject?.enabled||!target?.enabled)continue;
    if(failed)executionBlocked.add(subjectId);
    const [zh,en]={
      policy:['Claude 的跨会话消息设置不允许','Claude inbound policy'],
      mod:['插件还没重新加载','Mod not loaded'],
      identity:['窗口身份或权限暂时无法核实','window identity or permissions unverified'],
      connection:['窗口连接不可用','window connection unavailable'],
      agy_foreground:['Gemini 前台要等下一次输入才能接收提醒','Gemini foreground receives notices on the next input'],
    }[reason];
    const window=input.selfId===recipientId?'这个窗口':'「'+target.name+'」窗口';
    if(failed&&subject.host==='codex'&&subject.health?.state==='failed'&&subject.health.imageRejection){
      const prior=blockedImages.get(subjectId);
      blockedImages.set(subjectId,{zh:(prior?.zh??'')+'未能自动通知'+window+'（'+zh+'）。',
        en:(prior?.en??'')+' Could not wake '+target.name+' ('+en+').'});
      continue;
    }
    add('user',15,{zh:(failed?'这一轮失败后停下了':'自动续跑或唤醒次数已用完，已停下')+'。nxbridge 没能自动叫醒'+window+'（'+zh+'）。在'+window+'发一句话即可继续。',
      en:(failed?'Turn failed.':'Automatic continuation or wake attempts ran out.')+' nxbridge could not wake '+target.name+' ('+en+'). Send a message in that window to continue.'},subjectId);
  }
  if(input.continuation)ranked.push({priority:15,problem:input.continuation});
  if(room?.paused){
    if(room.kind==='pair'){
      const command='nxbridge resume'+(input.selfId?' --member '+input.selfId:'');
      add('auto',20,{zh:'配对已暂停：消息先保存，暂不投递。恢复请运行 '+command,en:'Pair paused. Messages kept. User can run '+command});
    }else add('user',20,STATUS_PROJECTION_TEXT.paused(room.id));
  }
  if(loss){
    const next=loss.replacement?.state==='uncertain'?'自动新建结果还没确认，等待登记，不会重复创建':
      loss.replacement?.state==='failed'&&!loss.replacement.terminal?'自动新建暂时失败，稍后重试':
      loss.restore_state==='gone'?'原会话已不存在，下次发信时可以选择新搭档':'下次发信时可以选择恢复或新建搭档';
    const held=loss.held_message_ids?.length;
    add('auto',35,{zh:'原配对意外解除，'+next+(held?'；保留了 '+held+' 条未读消息':'')+'。',
      en:'Pair lost ('+loss.reason+'). Restore state: '+loss.restore_state+'. No replay. Next send opens selection.'},input.selfId);
  }
  if(permission&&permission.state!=='class_mismatch'){
    const zh=permission.state==='held'?'Claude 会先拦下发给它的消息等你审核；有审核请求时请在那个窗口处理。':
      permission.state==='sender_unknown'?'还在核对发送方的权限模式，Claude 可能需要你审核来信。':
      permission.policy_source==='policy'?'Claude 的组织策略拒收跨会话消息，需要管理员调整。':'Claude 拒收跨会话消息，请在原窗口核对 crossSessionInbound 设置。';
    add(permission.state==='sender_unknown'?'auto':'user',45,{zh,en:permission.message},permission.receiver_member_id);
  }
  for(const member of members){
    const id=member.member_id;
    const permissionRow=permissionProjection(member,now);
    const takeover=member.takeover_wait&&takeoverWaitProblem(member,member.takeover_wait,now);

    const takeoverPriority=immediateTakeoverStep(member.takeover_wait)?45:65;
    if(takeover&&(!permissionRow||!takeover.quiet&&(permissionRow.problem.quiet||takeoverPriority<permissionRow.priority)))
      ranked.push({priority:takeoverPriority,problem:takeover});
    else if(permissionRow)ranked.push(permissionRow);
    const ownsAgy=agy?.memberId===id;
    const hasAgyRow=ownsAgy&&(agy.state!=='waiting_user'||agy.code)&&agyProblem(agy,now);
    if(hasAgyRow){
      const autoRetry=typeof agy.nextAt==='number'&&agy.nextAt>now;
      const managed=automaticAgy.has(agy.code??'')||agy.recoveryPossible||!!agy.retryIncidentId;
      const auth=agy.code==='agy_login_required'||!agy.code&&agy.providerPause?.kind==='auth_required';
      const user=member.enabled!==false&&(agy.state==='disabled'||userAgy.has(agy.code??'')||agy.state==='held'&&!autoRetry&&!agy.rearmPending&&!managed);
      const handling=member.enabled!==false&&agy.state!=='disabled'&&(agy.rearmPending||
        !user&&(agy.state==='starting'||autoRetry||managed));
      if(auth&&member.enabled!==false){
        const login=agyLoginNeeded(agy.providerPause,agy.turnFailure,now);
        add(login?'user':'auto',login?40:140,agy.status_text,id,login?undefined:
          {since:agy.providerPause?.authSince??agy.providerPause?.observedAt??agy.since});
      }else add(user?'user':'auto',user?40:140,agy.status_text,id,handling?{since:agy.since,until:autoRetry?agy.nextAt:undefined,hasTimeText:autoRetry}:undefined);
    }
    if(member.enabled===false){
      if(!ownsAgy||!agy.status_text)add('auto',170,STATUS_PROJECTION_TEXT.disabled(member.host,id,!!room&&room.kind!=='pair'),id);
      continue;
    }
    const pause=hasAgyRow?undefined:providerPauseStatusText(member.provider_pause,{now,member:{host:member.host,id}});
    if(member.host==='agy'&&member.partner_profile?.status==='unknown'&&!hasAgyRow&&!(ownsAgy&&agy.state==='offline'&&!agy.code))
      add('auto',190,AGY_PROFILE_UNKNOWN,id,{since:member.partner_profile.at});
    add('auto',140,pause,id,{since:member.provider_pause?.observedAt,until:member.provider_pause?.resumeAt,hasTimeText:true});
    const wait=member.delivery_wait;
    if(wait&&wait.state!=='paused'){
      const user=wait.state==='needs_human';
      add(user?'user':'auto',user?10:160,STATUS_PROJECTION_TEXT.delivery(wait),id,
        automaticWait(wait)?{since:wait.since,quietWithoutSince:true}:undefined);
    }else if(input.waitingContext===id){
      add('user',35,{zh:'新对话还没开始，请在所选窗口发一条消息，之后会自动投递。',en:'Waiting for the first user prompt in the selected window.'},id);
    }else if(member.host==='claude'&&member.state==='needsHuman'){
      const open=member.takeoverCommand&&memberOpenCommand(member,{paused:room?.paused});
      add('user',10,STATUS_PROJECTION_TEXT.claudeHuman(open||undefined),id);
    }
    const recovery=member.recovery,hosting=member.hosting,refresh=member.mod_reload_restart;
    const pair=room?.kind==='pair';
    const launchText=(code:string)=>launchFailureText(code,pair?undefined:room?.id,{
      ...member,launch_failure:member.launch_failure??member.launchFailure,
      exit:pair&&(code==='claude_release_unresolved'||code==='claude_creation_exhausted')?
        {kind:'pair',command:'nxbridge unpair --member '+id}:undefined,
    });
    const profile=member.partner_profile;
    for(const zh of profile?.warnings??[])add('auto',180,{zh,en:'The host reported a profile difference. Delivery continues.'},id);
    if(profile?.tier_notice)add('auto',180,{zh:profile.tier_notice.message,en:'The host reported a service tier change.'},id);
    if(profile?.requested&&!profile.delivery_held&&!profile.warnings?.length&&!profile.tier_notice){
      if(profile.status==='pending')add('auto',180,{zh:'模型设置将在空闲时更新，消息照常投递。',en:'Profile update pending idle. Delivery continues.'},id,{since:profile.at});

      if(profile.status==='failed'&&profile.failed_at!==undefined&&now-profile.failed_at<QUIET_MS)add('auto',180,profile.failure_text,id);
    }
    if(typeof member.retryBudget?.warning==='string')add('auto',180,{zh:member.retryBudget.warning,en:'Model retry budget warning.'},id);
    const mode=member.claude_auto_mode;
    if(mode&&!['ready','resolved'].includes(mode.phase)){
      const waiting=!['unknown','blocked'].includes(mode.phase);
      add('auto',125,waiting?{zh:'Claude 自动模式不可用，空闲后会用手动模式接续原对话。',en:'Claude auto mode unavailable. Switching to a manual copy at idle.'}:
        {zh:'Claude 手动模式副本尚未确认，原消息已保留。',en:'Manual Claude copy unconfirmed. Do not repeat the launch.'},id,waiting?{since:mode.at}:undefined);
    }
    if(member.state==='paused'&&(member.pause_reason??member.pauseReason)==='interrupted'&&!room?.paused)
      add('auto',100,{zh:'会话已中断，发消息即可继续。',en:'Session interrupted. A new message resumes it.'},id);
    if(member.state==='offline'&&member.host!=='agy'&&!takeover&&!hosting?.phase&&!recovery?.state&&!wait&&!refresh&&!member.launch_failure&&!member.launchFailure&&
      member.stateSince!==undefined&&!input.incidents?.some(item=>item.peerId===id))
      add('auto',170,{zh:member.owner==='nxbridge'?'后台暂时离线，正在核对连接。':'原窗口离线，重新连接后继续投递。',en:'Offline. Messages held until reconnect.'},id,{since:member.stateSince});
    const rechecking=recovery?.state==='blocked'&&recoveryRecheckScheduled(recovery);
    const automaticRecovery=!recovery?.recycle&&(recovery?.state==='recovering'||Boolean(rechecking&&recoveryAutoWait(recovery?.precondition,recovery)));
    if(refresh?.status_text){
      const problem=modProblem(id,'claude_mod_restart',refresh,now);
      ranked.push({priority:problem.owner==='user'?70:130,problem});
    }else if(!recoveryOwnsLaunchStep(recovery)){
      const failure=member.launch_failure?.code??member.launchFailure?.code??(member.launchFailure?'launch_failed':undefined);
      if(failure&&!(takeover&&takeoverConditions.has(failure))){
        const auto=transitionalLaunch.has(failure);

        const retry=pair&&!auto&&!takeover&&!hosting?.user_step&&member.host!=='agy'&&member.launchFailure&&
          !['claude_start_pending','claude_launch_unverified','claude_release_unresolved','claude_creation_exhausted','process_identity_unknown','launch_probe_unavailable'].includes(failure);
        const command='nxbridge open '+member.host+' --member '+id;
        const reason=retry&&member.launchFailure?.message?redactDiagnosticText(member.launchFailure.message):undefined;
        const copy=retry?pairLaunchFailureText(failure,command,member.launchFailure?.entry?launchText(failure)?.zh:reason,member.launchFailure?.claude):launchText(failure);
        const next=member.launch_failure?.next_at;
        const timed=copy&&next&&next>now&&next<Number.MAX_SAFE_INTEGER&&!room?.paused&&member.state!=='paused'&&member.state!=='needsHuman'?
          {...copy,en:copy.en+' Next eligible check '+displayTimestamp(next)+'.'}:copy;
        const policy=failure==='claude_policy_unverified'?(member.launch_failure??member.launchFailure)?.claude:undefined;
        add(policy?.recovery==='eligible'?'ai':auto?'auto':'user',auto?130:60,timed,id,
          ['formation_permission_changed','claude_policy_unverified','session_unverified'].includes(failure)?
            {since:member.launch_failure?.at??member.launchFailure?.at,hasTimeText:policy?.recovery==='eligible'}:undefined);
      }
    }
    add('user',70,member.claude_context_hold,id);
    if(recovery?.precondition==='claude_mode_pending'&&!recovery.recycle&&['blocked','unknown'].includes(recovery.state??'')){
      const exit=room&&(pair?{kind:'pair' as const,command:'nxbridge unpair --member '+id}:
        {kind:'room' as const,command:'nxbridge room leave --room '+room.id+' --member '+id});
      add('auto',110,claudeModeStep(member.name??id,exit??undefined),id,{since:recovery.since});
    }else if(recovery?.state&&!(takeover&&takeoverConditions.has(recovery.precondition??''))&&
        !(recovery.state==='blocked'&&['delivery_unsettled','claude_inbox_delivery_unsettled'].includes(recovery.precondition??''))){
      const zh=memberRecoveryHostingLines({...member,hosting:undefined}).join(' ');
      const auto=recovery.state==='recovering'||recovery.action==='retry'||recovery.recycle?.action==='recycle'||
        recovery.state==='blocked'&&recoveryAutoWait(recovery.precondition,recovery);
      const handling=automaticRecovery||rechecking&&retryingRecovery.has(recovery.precondition??'');
      const subscription=!recovery.recycle&&recovery.state==='blocked'&&['owned_subscription_waiting','owned_subscription_waiting_idle'].includes(recovery.precondition??'');
      const guidance=recovery.state==='blocked'&&claudeLaunchGuidance(recovery.precondition,member.launch_failure?.claude??member.launchFailure?.claude);
      const copy=recovery.precondition==='claude_release_unresolved'&&!recovery.recycle&&room?launchText(recovery.precondition):
        guidance?{zh,en:guidance.en}:recovery.state==='blocked'&&claudeRootDiagnostic(recovery.precondition)?launchFailureText(recovery.precondition):
        subscription?{zh:'Codex 暂时在调用工具时收消息，空闲时自动恢复。',en:'Codex temporarily receives messages at tool calls. Normal delivery resumes automatically when idle.'}:
        {zh,en:STATUS_EN.recovery(recovery.state,recovery.precondition,stripStatusSelfPointer(recovery.user_step))};
      add(auto||handling?'auto':'user',auto?110:80,copy,id,
        handling||subscription?{since:recovery.since}:undefined);
    }

    const profileHold=hosting?.delivery_hold?.code==='restart_profile_unverified'?hosting.delivery_hold:undefined;
    if(profileHold?.status&&profileHold.model)add('user',30,{zh:profileHold.status,en:profileHold.model},id);

    const hold=hosting?.delivery_hold;
    const takeoverDelivery=takeover&&(takeoverConditions.has(hold?.code??'')||hold?.code==='runtime_unavailable'||hold?.code==='hosting_transition');
    const permissionDelivery=(permissionRow||member.permission_hold)&&hold?.code==='permission_restore_unverified';
    const projectedHold=profileHold??(takeoverDelivery||permissionDelivery?hold:undefined);
    const takeoverHandoff=takeover&&hosting&&!hosting.user_step&&(takeoverConditions.has(hosting.reason??'')||
      !hosting.reason&&['verifying','window_closed','awaiting_window'].includes(hosting.phase??''));
    if(hosting?.phase&&!takeoverHandoff&&!(projectedHold&&hosting.reason===projectedHold.code)){
      const action=['blocked','window_closed','awaiting_window'].includes(hosting.phase);
      const handling=['adopting','releasing','verifying'].includes(hosting.phase);
      const zh=memberRecoveryHostingLines({...member,recovery:undefined,hosting:projectedHold?{...hosting,delivery_hold:undefined}:hosting}).join(' ');
      const copy=zh?{zh,en:STATUS_EN.hosting(hosting.phase,hosting.reason,stripStatusSelfPointer(hosting.user_step))}:handling?STATUS_PROJECTION_TEXT.hosting:undefined;
      add(action?'user':'auto',action?85:160,copy,id,
        handling?{since:hosting.since}:undefined);
      if(!projectedHold&&!copy&&hosting.held_unsent&&hosting.delivery_hold?.status&&hosting.delivery_hold.code!=='identity_unverified'&&!wait&&!automaticRecovery&&!pause)
        add('auto',160,{zh:'消息暂缓：'+hosting.delivery_hold.status,en:'Delivery held: '+hosting.delivery_hold.code},id,
          {since:hosting.delivery_hold.since,quietWithoutSince:true});
    }
    if(!profileHold&&(member.pause_reason??member.pauseReason)==='restart_incomplete'&&member.state==='paused'&&
        !input.integrationIssues?.some(issue=>issue.peerId===id&&issue.code==='hooks_refresh_pending')){
      add('auto',160,restartPauseStatus(member.pause_detail),id,automaticRecovery&&!member.pause_detail?{since:recovery?.since}:undefined);
    }
    const health=member.health;
    const blocked=executionBlocked.has(id);
    const attempt=input.loginAttempts?.get(id);
    const login=member.owner==='nxbridge'&&!memberIsForeground(member)&&(input.loginAttempts?attempt?.rejection:loginRejection(member.host,health));

    const retryKey=!blocked&&!pause&&member.host==='codex'&&health?.modelRequest?.state==='retrying'&&health.modelRequest.blocking?
      JSON.stringify([id,health.turnId]):undefined;
    if(retryKey)retryClocks.push(retryKey);
    const cause=!login&&!blocked&&!pause&&member.host==='codex'&&providerStatusCause(health);
    if(login||pause||cause||health?.state==='networkRetrying'||health?.state==='silent'||health?.state==='failed')executionBlocked.add(id);
    if(login&&member.host!=='agy')add('user',12,loginProblem(member.host,login,health?.state==='failed',attempt),id);
    else if(member.host==='codex'&&health?.state==='failed'&&health.imageRejection){
      const paused=health.bridgeImagesPaused===true,missed=blockedImages.get(id);
      const why=codexImageFailure(paused,paused?memberOpenCommand(member,{paused:room?.paused}):undefined);
      add('user',15,{zh:why.zh+(paused?'':'请先检查原 Codex 窗口，勿反复重发。')+(missed?.zh??''),
        en:why.en+(paused?'':' Check the original Codex window before retrying. Do not resend.')+(missed?.en??'')},id);
    }else if(cause)add('auto',cause.failed?120:125,STATUS_PROJECTION_TEXT.codexCause(cause),id,!cause.failed?
      {since:health?.retry?.since??health?.modelRequest?.since,clockKey:retryKey} :undefined);
    else if(!blocked&&!pause&&health?.state==='failed'&&member.host!=='agy')
      add('auto',120,STATUS_PROJECTION_TEXT.failed,id);
    else if(!pause&&health?.state==='networkRetrying')
      add('auto',125,STATUS_PROJECTION_TEXT.reconnecting,id,{since:health.retry?.since});
    else if(!pause&&member.host==='codex'&&member.state==='busy'&&health?.state==='waitingTool'){
      const until=health.toolWait?.sleepUntil,since=health.toolWait?.since??health.lastProgressAt;
      const timer=until!==undefined&&until>now;
      add('auto',150,timer?
        {zh:`正在等待，预计 ${new Date(until).toLocaleString('zh-CN',{hour12:false})} 结束；期间新消息先存着，结束后送达。`,
          en:`Waiting until about ${displayTimestamp(until)}. New messages stay queued during the wait.`}:
        {zh:'正在等待工具完成，新消息可能延迟送达。',en:'Waiting for a tool. New messages may be delayed.'},id,{since,hasTimeText:timer});
    }
    else if(!pause&&health?.state==='silent')
      add('auto',125,health.progressEvidence===false?STATUS_PROJECTION_TEXT.progressUnobserved:
        STATUS_PROJECTION_TEXT.silent(Math.max(0,Math.floor((now-health.lastProgressAt)/60_000))),id);
    const guard=member.completion_guard;
    if(guard?.state==='limited'&&guard.hold==='wake_budget_exhausted')
      add('user',75,{zh:'自动互相唤醒已暂停，避免空转消耗额度。发一条消息即可恢复。',en:'Automatic wakes paused to limit spend. A user message resets the budget.'},id);
    else if(guard?.user_text&&(guard.state!=='completed'||guard.reason!=='reported'))
      add('auto',180,STATUS_PROJECTION_TEXT.completion(guard.user_text,guard.state,guard.reason),id,
        guard.state==='pending'&&automaticCompletion.has(guard.hold??'')?{since:guard.completed_at,hasTimeText:true}:undefined);
    const child=member.childCompletions?.hold;
    if(child?.reason)add('auto',180,STATUS_PROJECTION_TEXT.childCompletion(child.reason),id,child.observing?{since:child.at}:undefined);
  }
  for(const issue of input.integrationIssues??[]){
    if(input.upgrade&&issue.code==='hooks_refresh_pending'&&issue.state==='service_upgrading')continue;
    if(issue.code==='claude_mod_restart'||issue.code==='launch_failed'&&members.some(member=>member.member_id===issue.peerId&&
        (member.launch_failure||member.launchFailure)))continue;
    const member=members.find(value=>value.member_id===issue.peerId);
    if(issue.peerId&&(!member||!member.enabled))continue;
    if(member&&['mod_stale','mod_missing','claude_mod_reload_pending'].includes(issue.code)){
      if(!member.mod_reload_restart?.status_text){
        const problem=modProblem(member.member_id,issue.code,issue,now);
        ranked.push({priority:problem.owner==='user'?30:135,problem});
      }
      continue;
    }
    if(issue.code==='hook_identity_delayed'&&(member?.launch_failure??member?.launchFailure)?.claude?.missing==='identity')continue;
    const trusted=issue.code==='hooks_trust_required',restart=issue.code==='hooks_restart_required';
    let copy:Copy|undefined;
    if(trusted&&issue.config_home)copy={zh:configHookTrustMessage(issue.config_home,true),en:configHookTrustMessage(issue.config_home)};
    else if(restart&&isStaleUserWindows(issue)&&issue.config_home&&issue.user_windows){
      const windows=issue.user_windows.filter((window):window is StaleUserWindow=>'certainty'in window&&'recovery'in window);
      const args=[issue.config_home,issue.trust??'unknown',windows] as const;
      copy={zh:staleUserWindowsMessage(...args,true),en:staleUserWindowsMessage(...args)};
    }else if((trusted||restart)&&member&&member.owner){
      const peer={id:member.member_id,owner:member.owner};
      copy={zh:hookTrustMessage(peer,issue.code as 'hooks_trust_required'|'hooks_restart_required',true),en:hookTrustMessage(peer,issue.code as 'hooks_trust_required'|'hooks_restart_required')};
    }else if(issue.code==='hooks_refresh_pending'&&issue.error_code==='restart_incomplete'&&issue.retry_command){
      copy=restartPauseStatus(member?.pause_detail,issue.retry_command);
    }else if(issue.code==='hooks_refresh_pending'){
      const fact=issue as Parameters<typeof hookRefreshIssueMessage>[0];
      copy={zh:issue.human_message??hookRefreshIssueMessage(fact,true),en:issue.model_message??hookRefreshIssueMessage(fact)};
    }else if(issue.human_message??issue.message){
      copy={zh:(issue.human_message??issue.message)!,en:issue.model_message??issue.code};
    }
    const user=trusted||restart&&issue.owner==='user'||issue.code==='hooks_refresh_unavailable'||issue.error_code==='restart_incomplete'||issue.code==='codex_identity_conflict'&&!!issue.unconfirmed||
      issue.code==='hooks_refresh_pending'&&(issue.owner==='user'||!!issue.unconfirmed||['profile','disabled','cache_missing'].includes(issue.refresh_wait??'')||
        ['held','bootstrap_required','service_outdated'].includes(issue.state??''));

    if(!user&&issue.code==='hooks_refresh_pending'&&issue.peerId&&executionBlocked.has(issue.peerId))continue;

    add(user?'user':'auto',user?30:135,copy,issue.peerId,!user?{since:issue.since,hasTimeText:issue.code==='hooks_refresh_pending',quietWithoutSince:issue.code==='hooks_refresh_pending'}:undefined);
  }
  for(const incident of input.incidents??[]){
    if(incident.code==='reply_socket_conflict'||incident.code==='delivery_unsettled')continue;
    const member=members.find(value=>value.member_id===incident.peerId);
    if(!member?.enabled)continue;
    if(member.takeover_wait&&takeoverConditions.has(incident.code))continue;
    if(member.recovery?.precondition==='claude_mode_pending'&&incident.code==='claude_mode_pending')continue;
    if(incident.code==='owned_subscription_waiting'&&member.recovery?.precondition?.startsWith('owned_subscription_waiting'))continue;
    const user=incident.state!=='recovering'&&incident.action?.owner==='user';
    const step=user?stripStatusSelfPointer(incident.action?.text):undefined;
    add(user?'user':'auto',user?100:165,{zh:step&&step!==incident.userText?incident.userText+'。'+step:incident.userText,en:incident.message},incident.peerId,
      !user&&['recovering','observing'].includes(incident.state)?{since:incident.since}:undefined);
  }
  const plan=input.formation;
  if(plan){
    const zh=formationStateText(plan,'zh'),en=formationStateText(plan,'en');
    const user=plan.status==='blocked'||plan.reason_code==='room_promotion_expired'||plan.reason_code==='rules_codex_session_start_required';
    if(zh&&en)add(user?'user':'auto',user?90:170,{zh,en},undefined,plan.status==='queued'?{since:plan.since}:undefined);
  }
  for(const {owner,status_text,since} of input.agy_enrollments??[])add(owner,owner==='user'?90:170,status_text,undefined,owner==='auto'?{since}:undefined);

  const clocks=input.quietClock?.observe(input.room?.id??'unpaired',retryClocks,now,(key,since,active)=>{
    const [id,turn]=JSON.parse(key),member=members.find(row=>row.member_id===id);
    if(!member)return !input.room;
    const health=member.health;
    if(health&&health.progressEvidence!==false&&health.lastProgressAt>since&&health.lastProgressAt<=now)return false;
    return active||member.enabled&&!health?.modelRequest&&(!health||health.turnId===turn&&['running','silent','networkRetrying'].includes(health.state));
  });
  const problems=ranked.sort((a,b)=>a.priority-b.priority).map(({problem,timing})=>timing?
    applyStatusVisibility(problem,{...timing,since:timing.since??(timing.clockKey?clocks?.get(timing.clockKey):undefined)},now):problem);
  const shown=visibleStatusProblems(problems);
  const status_bar:StatusBarLines={};
  for(const owner of ['user','auto'] as const){
    const group=shown.filter(problem=>problem.owner===owner||owner==='auto'&&problem.owner==='ai'),p=group[0];
    if(!p)continue;
    const member=p.member_id&&members.find(value=>value.member_id===p.member_id);
    const text=member&&member.member_id!==input.selfId&&!statusNamesMember(p.zh,member)?`${member.name}：${p.zh}`:p.zh;
    const more=owner==='user'?shown.length-1:group.length-1;
    status_bar[owner==='user'?'user':'info']=text+(more?statusBarMore(more):'');
  }
  return{problems,status_bar};
}

export function roomStatusLines(room:NonNullable<Projection['room']>,selfId:string,members:readonly Member[],problems:readonly StatusProblem[]):string[]{
  const self=members.find(member=>member.member_id===selfId);
  const names=new Map(members.map(member=>[member.member_id,member.address]));
  return[
    STATUS_EN.room(room.id,room.paused,selfId,self?.host??'unknown'),
    ...members.filter(member=>member.member_id!==selfId).map(member=>STATUS_EN.member(member.address,member.host,
      roomMemberWindow(member),member.state,member.enabled,member.member_id,
      memberOpenCommand(member,{paused:room.paused}),member.model,member.effort)),
    ...problems.map(problem=>problem.member_id?`nxbridge:${names.get(problem.member_id)??problem.member_id}: ${statusProblemModelText(problem)}`:statusProblemModelText(problem)),
  ];
}
