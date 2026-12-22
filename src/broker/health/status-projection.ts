import {claudeCreationWaitStep,claudeModeStep,claudeLaunchGuidance,claudeNativeWaitStep,claudeRootDiagnostic,claudeWorkerStep,isClaudeCreationDiagnostic} from '../../shared/claude-launch-text.js';
import {displayTimestamp} from '../../shared/time.js';
import {agySyncProblem,type AgySyncStatus} from '../../shared/agy-plugin-text.js';
import type {Peer} from '../../types.js';
import {standingProfileIssue,tierIssueText,unknownProfileText,type ProfileStatus} from '../../integration/profile-status.js';
import {pairLaunchRetryable} from '../../hosts/launch-failure.js';
import {HOST_METADATA,memberDisplayName} from '../../shared/host-metadata.js';
import type {TakeoverPermissionHold,TakeoverPermissionView} from '../../hosts/takeover-permission.js';
import {permissionVisibility} from '../recovery/takeover-permission-state.js';
import {takeoverPermissionHoldModel,takeoverPermissionHoldStatus,takeoverPermissionStatus,takeoverPermissionStatusModel} from '../recovery/takeover-permission-copy.js';
import {orderedProblems,statusBar,type StatusSource} from './status-order.js';
import type {CarrierStatus} from './status-carrier.js';
import type {PairLoss} from '../pairing/pair-loss.js';
import type {PermissionGuidance} from '../../integration/mcp/permission-guidance.js';
import {codexImageFailure,providerStatusCause} from '../../hosts/codex/codex-model-request.js';
import {hookTrustMessage} from '../../hosts/codex/codex-hook-trust.js';
import {configHookTrustMessage,hookRefreshIssueMessage,isStaleUserWindows,restartPauseStatus,staleUserWindowsMessage} from '../../hosts/codex/codex-hook-text.js';
import type {StaleUserWindow} from '../../hosts/codex/codex-hook-text.js';
import {formationStateText} from '../../integration/room-formation-view.js';
import {agyLoginNeeded,agyRefusalVisible,claudeRecoveryPending,pairLaunchFailureText,recycleWaitStatus} from '../../integration/room-copy.js';
import {launchFailureText,memberIsForeground,memberOpenCommand,memberRecoveryHostingLines,recoveryAutoWait,recoveryOwnsLaunchStep,recoveryRecheckScheduled,roomMemberWindow,roomPauseStatusText,
  STATUS_EN,providerPauseStatusText,stripStatusSelfPointer,type AgyEnrollmentView,type OpenCandidateMember,type StatusBarLines,type StatusProblem} from '../../integration/room-copy.js';
import type {AgyRoomStatus} from '../rooms/agy-runtime.js';
import {agyReconfigurationPending} from '../rooms/agy-provider-state.js';
import type {DeliveryWait} from '../delivery/delivery-guidance.js';
import type {CodexTurnStatus} from '../recovery/codex-turn-status.js';
import {relativeWait} from '../../integration/room-copy.js';
import {automaticWait} from '../delivery/delivery-onset.js';
import {missingClaudeInboxModelText,missingCodexSocketModelText,missingPath,missingSocketUserStep,type IncidentStatus} from './runtime-incidents.js';
import {SILENCE_MS,type TurnHealth} from './turn-health.js';
import type {ConditionSince} from './member-conditions.js';
import {loginProblem,loginRejection,type LoginAttempt} from './login-rejection.js';
import {immediateTakeoverStep,takeoverWaitProblem,type TakeoverWait} from './takeover-wait.js';
import {modProblem,type ModStatus} from './mod-status.js';
import {applyStatusVisibility,isPassiveLaunchWait,launchIdentityWait,launchWaitVisibility,QUIET_MS,statusAge,statusProblemModelText,visibleStatusProblems,type AutomaticStatusTiming} from '../../shared/status-visibility.js';
export {detachedTakeoverProblem,type TakeoverWait} from './takeover-wait.js';

type Copy=Pick<StatusSource,'zh'|'en'|'code'|'handoff'>;
export const STATUS_PROJECTION_TEXT={
  paused:(id:string):Copy=>({zh:roomPauseStatusText(id),en:`room paused; on user request, run nxbridge room resume --room ${id}`}),
  disabled:(host:Peer['host'],id:string,inRoom:boolean):Copy=>({
    zh:`nxbridge 已关闭：不唤醒${inRoom?'，发给它的消息先保留，重新开启后继续送达':'、不收新消息，关闭前收到的消息保留'}（重新开启：运行 nxbridge on ${host} --member ${id}）。`,
    en:`nxbridge off for this member: no wake, ${inRoom?'messages held until re-enabled':'new messages refused, existing queue kept'}; re-enable on user request: run nxbridge on ${host} --member ${id}`,
  }),
  delivery:(wait:DeliveryWait):Copy=>({zh:wait.message,en:(wait.state==='needs_human'?'Codex awaits approval or an answer.':
    wait.reason==='native_context_changed'?'Conversation changed. Check the original session.':
    wait.reason==='awaiting_first_prompt'?'Send a first message in the selected window.':
    wait.state==='waiting_native_input'?'Check the original window for messages.':
    wait.state==='context_changing'?'Checking the changed session.':'Waiting for pickup.')+
    (wait.open_command?' User runs '+wait.open_command:wait.resume_command?' Resume with '+wait.resume_command:'')}),
  claudeHuman:(open?:string):Copy=>open?
    {zh:`后台 Claude 在等你批准操作或回答问题：在你能看到并输入的终端窗口里运行 ${open}，转到前台处理。`,en:`background Claude awaits the user's approval/answer; user runs ${open}`}:
    {zh:'Claude 在等你批准操作或回答问题，请到它的窗口处理。',en:'Handle the pending approval or question in the native Claude window.'},
  codexCause:(cause:Copy&{failed?:boolean}):Copy=>cause.failed?
    {zh:`这一轮失败：${cause.zh}`,en:STATUS_EN.failed(cause.en)}:
    {zh:`在等模型服务：${cause.zh}，正在自动重试。`,en:`Codex retrying: ${cause.en}`},
  failed:{zh:'这一轮失败了，原因不明。',en:STATUS_EN.failed('cause unknown')},
  reconnecting:{zh:'连接断了，正在自动重连。',en:'Network reconnecting.'},
  progressUnobserved:{zh:'暂时看不到最新进度（读不到最新一步，不代表卡住）。',en:'Latest progress could not be observed.'},
  silent:(elapsed:number):Copy=>({zh:`已经 ${statusAge(elapsed).zh}没有新进展，原因不明。`,en:'No recent progress observed; cause unknown.'}),
  completion:(zh:string,state:string|undefined,reason:string|undefined):Copy=>({zh,en:`completion guard: ${state??'unknown'}${reason?' ('+reason+')':''}`}),
  childCompletion:(zh:string):Copy=>({zh,en:'subagent completion unconfirmed'}),
  hosting:{zh:'原会话正在窗口和后台之间转交，消息先保留。',en:'The original session is being handed over between a window and the background. Messages are kept.'},
};
type Member=OpenCandidateMember&Parameters<typeof memberRecoveryHostingLines>[0]&{
  member_id:string;name:string;address:string;host:Peer['host'];owner?:Peer['owner'];state:Peer['state'];enabled:boolean;
  recovery?:{incident_id?:string};
  model?:string|null;effort?:string|number;
  carrier_exit?:CarrierStatus;wake_pending?:boolean;launch_work?:boolean;daemon?:boolean;
  history?:{state:'missing'|'unknown'|'checking';since:number;active:boolean};
  health?:Pick<TurnHealth,'state'|'modelRequest'|'loginRejection'|'error'|'progressEvidence'|'retry'|'lastProgressAt'|'toolWait'|'imageRejection'|'bridgeImagesPaused'>&{turnId?:string};
  provider_pause?:Parameters<typeof providerPauseStatusText>[0];
  codex_turn_recovery?:readonly CodexTurnStatus[];

  codex_resume_mismatch?:{kind:'pair'|'room'|'past';at:number};
  delivery_wait?:DeliveryWait;
  launchFailure?:Partial<NonNullable<Peer['launchFailure']>>;
  claude_context_hold?:Copy;
  codex_input_wait?:import('./codex-input.js').CodexInputWait;
  agy_foreground_wait?:{since:number;elapsed:number};
  mod_reload_restart?:ModStatus&{hold_code?:string};
  partner_profile?:ProfileStatus;
  retryBudget?:Record<string,unknown>;
  conditionSince?:ConditionSince;
  completion_guard?:{state?:string;reason?:string;user_text?:string;hold?:string;completed_at?:number;since?:number;background_id?:string};
  childCompletions?:{hold?:{reason?:string;observing?:boolean;at?:number}|null};
  pause_reason?:string;
  pauseReason?:string;
  stateSince?:number;
  permission_change?:TakeoverPermissionView&{status_text?:string};
  permission_hold?:TakeoverPermissionHold;
  takeover_wait?:TakeoverWait;
  claude_auto_mode?:{phase:string;at:number;status_text?:Copy};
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
  startupRoutes?:readonly {memberId:string;phase:string;since:number;quiet?:boolean;status_text:Copy}[];
  expired?:readonly {member_id:string;since:number;zh:string;en:string}[];
  permissions?:readonly PermissionGuidance[];
  systemProblems?:readonly StatusProblem[];
  loginAttempts?:ReadonlyMap<string,LoginAttempt>;
  blockedWakes?:readonly {subjectId:string;recipientId:string;failed:boolean;reason:'mod'|'identity'|'policy'|'connection'|'agy_foreground'}[];
  room?:{id:string;paused:boolean;kind?:'room'|'pair'}|null;
  loss?:PairLoss&{restore_state:string;member_id?:string};
  waitingContext?:string;
  permission?:PermissionGuidance;
  inboundHeld?:ReadonlyMap<string,number>;
  selfId?:string;
  members:readonly Member[];
  continuation?:StatusProblem;
  recycleChecks?:readonly {recipientId:string;subjectId:string;messageIds:string[]}[];
  replacements?:readonly (Copy&{member_id:string;user?:boolean;quiet?:boolean;since?:number})[];
  incidents?:readonly IncidentStatus[];
  integrationIssues?:readonly IntegrationIssue[];
  formation?:Parameters<typeof formationStateText>[0]&{since?:number;plan_id?:string};
  formations?:readonly NonNullable<Projection['formation']>[];
  agy?:AgyRoomStatus;
  agySync?:AgySyncStatus;
  upgrade?:{since:number;notice?:import('../../ipc/broker-upgrade-retry.js').UpgradeNotice;waiting_for?:string;operation?:import('../../hosts/native-controls.js').NativeOperation};
  agy_enrollments?:readonly AgyEnrollmentView[];
}
const transitionalLaunch=new Set(['formation_origin_disabled','formation_activation_held','formation_permission_changed','claude_policy_unverified']);
const userAgy=new Set(['agy_unavailable','agy_plugin_disabled','agy_protocol_version','agy_resume_unsupported','agy_previous_unresolved','agy_recovery_close_unverified']);
const automaticAgy=new Set(['agy_recovery_resetting','agy_recovery_active_tools','agy_idle_unverified']);
const retryingRecovery=new Set(['claude_start_pending','process_identity_unknown','launch_probe_unavailable','codex_socket_idle_unverified','runtime_workload_unverified']);
const takeoverConditions=new Set(['takeover_unverified','legacy_takeover_unverified','foreground_active','claude_foreground_active',
  'claude_child_stopping','claude_interrupt_timeout','owned_subscription_waiting','owned_subscription_waiting_idle']);
const agyProblem=(agy:AgyRoomStatus,now:number)=>Boolean(agy.status_text)&&
  !(agy.state==='offline'&&!agy.code&&!agy.rearmPending)&&
  !((agy.code??agy.turnFailure?.code)==='agy_refusal'&&!agyRefusalVisible(agy.turnFailure?.at,now))&&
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
  const problem:StatusProblem={member_id,owner,zh,en,quiet,...(since?{since}:{}),code:leftRoom?'detached_permission_hold':'permission_change'};

  return{priority,problem:owner==='auto'&&since&&!quiet?applyStatusVisibility(problem,{since},now):problem};
}

export function detachedPermissionProblem(member:Pick<Peer,'id'|'name'|'host'>,hold:TakeoverPermissionHold,now=Date.now()):StatusProblem|undefined{
  return permissionProjection({member_id:member.id,name:member.name,host:member.host,permission_hold:hold},now,true)?.problem;
}

export function historyUnavailableText(member:Pick<Member,'host'|'name'|'owner'>,room:Pick<NonNullable<Projection['room']>,'id'|'kind'>,id:string){
  const host=HOST_METADATA[member.host].label,name=memberDisplayName(member);
  const exit=room.kind==='pair'?'nxbridge unpair --member '+id:'nxbridge room leave --room '+room.id+' --member '+id;
  return {
    zh:host+'「'+name+'」原来的会话在这台机器上已经找不到记录，nxbridge 没法接着用它，也不会自动换一个新的。交给它的事都还留着。把会话记录恢复到 '+host+' 原来的位置，nxbridge 会自动接回。不再需要它的话，运行 '+exit+'（也可以让 AI 替你运行）把它移出，之后需要时再加一个新的 '+host+'。',
    en:host+' "'+name+'" has no original session history on this machine. Work is kept. nxbridge will reconnect if the record returns to its original location. It will not replace the session automatically. If no longer needed, run '+exit+' (or ask the AI to) to remove it. Add a new '+host+' later if needed.',
  };
}


export function agySyncView({agySync,members}:Pick<Projection,'agySync'|'members'>,now:number){
  if(!agySync||!members.some(member=>member.host==='agy'&&member.enabled))return;
  return {...agySync,visible:agySync.since!==undefined&&now-agySync.since>=QUIET_MS};
}


export function projectStatus(input:Projection,now=Date.now()):{problems:StatusProblem[];status_bar:StatusBarLines}{
  const ranked:{priority:number;problem:StatusSource;timing?:AutomaticStatusTiming}[]=[];
  const add=(owner:StatusProblem['owner'],priority:number,copy:Copy|undefined,member_id?:string,timing?:AutomaticStatusTiming)=>{
    const zh=stripStatusSelfPointer(copy?.zh),en=copy?.en?.trim();
    if(!zh||!en)return;
    ranked.push({priority,problem:{...(member_id?{member_id}:{}),...(copy?.code?{code:copy.code}:{}),...(copy?.handoff?{handoff:true}:{}),owner,zh,en},timing});
  };
  const named=(code:string,owner:StatusProblem['owner'],priority:number,copy:Copy|undefined,member_id?:string,timing?:AutomaticStatusTiming)=>
    add(owner,priority,copy&&{...copy,code:copy.code??code},member_id,timing);
  const {room,agy,members,loss}=input;
  for(const problem of input.systemProblems??[])ranked.push({priority:40,problem});
  for(const item of input.expired??[])if(item.since<=now&&now-item.since<2*QUIET_MS)named('expired','auto',120,item,item.member_id,{since:item.since,hasTimeText:true});
  if(input.configuration)named('config_error','user',40,input.configuration);
  if(input.upgrade){
    const {since,waiting_for,operation,notice}=input.upgrade;
    const fact={state:'service_upgrading' as const,waiting_for};
    const reason=operation&&{
      restart:['重启','restart'],launch:['启动','startup'],stop:['停止','shutdown'],
      resume:['恢复会话','session recovery'],settings:['确认设置','settings confirmation'],takeover:['接管会话','session takeover'],
    }[operation];
    const code=notice?.action?'upgrade_blocked':'broker_upgrade_pending';
    if(notice)add(notice.action?'user':'auto',notice.action?40:135,{...notice,code},undefined,notice.action?undefined:{since,quietWithoutSince:true});
    else add('auto',135,reason?{code,
      zh:`nxbridge 正在升级，等 ${waiting_for??'其他成员'} ${reason[0]}结束后自动完成，无需操作。`,
      en:`nxbridge is upgrading. It finishes automatically after ${waiting_for??'another member'}'s ${reason[1]}. No action needed.`,
    }:{code,zh:hookRefreshIssueMessage(fact,true),en:hookRefreshIssueMessage(fact)},undefined,{since,quietWithoutSince:true});
  }
  const sync=agySyncProblem(agySyncView(input,now),now);
  if(sync)ranked.push({priority:sync.owner==='user'?40:240,problem:sync});
  const history=new Set(members.filter(m=>m.history).map(m=>m.member_id));
  const idlePair=room?.kind==='pair'&&members.some(m=>m.history&&!m.history.active);
  for(const replacement of input.replacements??[])if(!replacement.quiet&&!(replacement.code==='room_session_deleted'&&history.has(replacement.member_id)))named(replacement.user?'replacement_blocked':'replacement',replacement.user?'user':'auto',85,replacement,replacement.member_id,
    replacement.since?{since:replacement.since}:undefined);
  const deletions=new Set(input.replacements?.filter(item=>item.code==='room_session_deleted').map(item=>item.member_id));
  for(const id of history)deletions.add(id);
  const feedback=new Map<string,{names:Set<string>;ids:Set<string>}>();
  for(const check of input.recycleChecks??[]){
    const subject=members.find(m=>m.member_id===check.subjectId);
    if(!subject)continue;
    let group=feedback.get(check.recipientId);
    if(!group)feedback.set(check.recipientId,group={names:new Set(),ids:new Set()});
    group.names.add(subject.name);
    for(const id of check.messageIds)group.ids.add(id);
  }
  for(const [recipientId,{names,ids}] of feedback){
    const messageIds=[...ids];
    ranked.push({priority:85,problem:{code:'codex_recycle_delivery',member_id:recipientId,owner:'user',message_ids:messageIds,
      zh:`发给 Codex「${[...names].join('」、「')}」的 ${ids.size} 条消息尚未确认送达。请先核对原会话，只补发缺少的内容。`,
      en:`Delivery to Codex ${[...names].join(', ')} is unconfirmed for ${messageIds.join(', ')}. Check the original session and resend only what is missing.`}});
  }
  const executionBlocked=new Set<string>();
  const blockedImages=new Map<string,Copy>();
  for(const {subjectId,recipientId,failed,reason} of input.blockedWakes??[]){
    const subject=members.find(member=>member.member_id===subjectId),target=members.find(member=>member.member_id===recipientId);
    if(!subject?.enabled||!target?.enabled||failed&&subject.host==='agy'&&subject.history)continue;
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
    named('blocked_terminal_wake','user',15,{zh:(failed?'这一轮失败后停下了':'自动续跑或唤醒次数已用完，已停下')+'。nxbridge 没能自动叫醒'+window+'（'+zh+'）。在'+window+'发一句话即可继续。',
      en:(failed?'Turn failed.':'Automatic continuation or wake attempts ran out.')+' nxbridge could not wake '+target.name+' ('+en+'). Send a message in that window to continue.'},subjectId);
  }
  if(input.continuation)ranked.push({priority:15,problem:input.continuation});
  if(room?.paused){
    if(room.kind==='pair'){
      const target=members.find(member=>member.host==='codex')?.member_id??input.selfId;
      const command='nxbridge resume'+(target?' --member '+target:'');
      named('pair_paused','user',20,{zh:'配对已暂停，消息已保留。要恢复请运行 '+command+'。',en:'Pair paused. Resume with '+command});
    }else named('room_paused','user',20,STATUS_PROJECTION_TEXT.paused(room.id));
  }
  if(loss&&!room){
    const next=loss.replacement?.state==='uncertain'?'自动新建结果还没确认，等待登记，不会重复创建':
      loss.replacement?.state==='failed'&&!loss.replacement.terminal?'自动新建暂时失败，稍后重试':
      loss.restore_state==='gone'?'原会话已不存在，下次发信时可以选择新搭档':'下次发信时可以选择恢复或新建搭档';
    const held=loss.held_message_ids?.length;
    const restore=loss.restore_state!=='gone'&&(loss.reason!=='session_deleted'||loss.restore_state==='resumable')?loss.restore_command:undefined;
    named('pair_lost','user',35,{zh:'原配对意外解除，'+next+(held?'，保留了 '+held+' 条未读消息':'')+'。'+
        (restore?'要恢复原配对，可运行 '+restore+'。':''),
      en:'Pair lost. Select a partner on next send. No replay.'+(restore?' Restore the original pair with '+restore+'.':'')},loss.member_id??input.selfId);
  }
  for(const receiver of members){
    const count=input.inboundHeld?.get(receiver.member_id);
    if(receiver.enabled&&count&&receiver.host==='claude')
      named('inbound_held','user',45,{zh:'Claude「'+receiver.name+'」有 '+count+' 条来信等你审核。请在原窗口处理。',
        en:'Review '+count+' held messages in the original Claude window.'},receiver.member_id);
  }
  for(const permission of input.permissions??(input.permission?[input.permission]:[])){
    const receiver=members.find(row=>row.member_id===permission.receiver_member_id),sender=members.find(row=>row.member_id===permission.sender_member_id);
    if(!receiver?.enabled||sender?.enabled===false)continue;
    const held=input.inboundHeld?.get(receiver.member_id)??0;
    if(held&&permission.state==='held')continue;
    const origin=sender?.name??'发送方';
    const [code,zh,en]={
      held:['inbound_held','Claude 会先拦下发给它的消息等你审核。请在原窗口处理审核请求。','Review held messages in Claude.'],
      class_mismatch:['class_mismatch',origin+' 和 '+receiver.name+' 的审批方式不同，来信可能需要审核。请在 Claude 原窗口处理。','Approval modes differ. Review incoming messages in Claude.'],
      sender_unknown:['sender_unknown','还没确认「'+origin+'」的权限模式。发给 Claude「'+receiver.name+'」的来信有 '+held+' 条待审核。发送方下次活动时会自动核对。',
        'Verifying permissions for '+origin+'. '+held+' messages awaiting review in Claude '+receiver.name+'.'],
      refused:['inbound_refused',permission.policy_source==='policy'?'Claude 的组织策略拒收跨会话消息，请联系管理员。':'Claude 拒收跨会话消息，请在原窗口核对跨会话消息设置。','Check the Claude inbound policy.'],
    }[permission.state] as [string,string,string];
    const auto=permission.state==='sender_unknown';
    const since=room?.kind==='room'?receiver.conditionSince?.[`sender:${permission.sender_member_id}`]:receiver.conditionSince?.sender;
    named(code,auto?'auto':'user',45,{zh,en},receiver.member_id,auto?{since,quietWithoutSince:true}:undefined);
  }
  for(const member of members){
    const id=member.member_id;
    const detached=(!member.enabled||room===null)&&member.permission_hold?.detached?permissionProjection(member,now,true):undefined;
    if(member.enabled&&member.codex_resume_mismatch)named('codex_resume_mismatch','user',60,codexResumeMismatchText(member.codex_resume_mismatch.kind),id);

    if(room===null||member.host_enabled===false){
      if(detached)ranked.push(detached);
      continue;
    }

    const permissionRow=member.enabled?permissionProjection(member,now):detached;
    const takeover=member.takeover_wait&&takeoverWaitProblem(member,member.takeover_wait,now);
    const takeoverPriority=immediateTakeoverStep(member.takeover_wait)?45:65;
    if(takeover&&(!permissionRow||!takeover.quiet&&(permissionRow.problem.quiet||takeoverPriority<permissionRow.priority)))
      ranked.push({priority:takeoverPriority,problem:takeover});
    else if(permissionRow)ranked.push(permissionRow);
    if(!member.enabled){
      named('disabled','user',170,STATUS_PROJECTION_TEXT.disabled(member.host,id,!!room&&room.kind!=='pair'),id);
      continue;
    }
    const routes=input.startupRoutes?.filter(route=>route.memberId===id)??[];
    for(const route of routes){
      if(!room||member.owner!=='nxbridge'||memberIsForeground(member)||member.daemon)continue;
      const completion=route.phase==='completion_pending';
      if(completion&&(member.host!=='codex'||room.kind!=='pair'||member.completion_guard?.state==='limited'||member.session_verified===false))continue;
      if(member.host!=='codex'&&!(member.host==='agy'&&room.kind==='room'&&!room.paused&&route.phase==='claiming'))continue;
      ranked.push({priority:170,problem:{...route.status_text,member_id:id,owner:'auto',code:completion?'completion_pending':'startup',
        phase:route.phase,quiet:route.quiet??now-route.since<QUIET_MS,since:route.since}});
    }

    if(member.history&&room){
      const {state,active,since}=member.history,name=memberDisplayName(member);
      if(state!=='checking'&&agy?.memberId===id&&agy.code===agy.turnFailure?.code&&agyReconfigurationPending(agy.turnFailure,agy.providerPause)){

        if(active)named('history_reconfigured','user',60,agy.status_text,id);
      }else if(state==='missing'&&active){
        named('history_unavailable','user',60,historyUnavailableText(member,room,id),id);
      }else if(state==='checking'||state==='unknown')named('history_check','auto',130,{
        zh:'还没确认「'+name+'」原会话的记录是否可用，消息先留着，nxbridge 会继续核对。',
        en:'Checking the original session history for '+name+'. Messages are kept.',
      },id,{since});
    }
    if(deletions.has(id))continue;
    const ownsAgy=agy?.memberId===id;
    const hasAgyRow=ownsAgy&&(agy.state!=='waiting_user'||agy.code)&&agyProblem(agy,now);
    if(hasAgyRow){
      const autoRetry=typeof agy.nextAt==='number'&&agy.nextAt>now;
      const managed=automaticAgy.has(agy.code??'')||agy.recoveryPossible||!!agy.retryIncidentId||
        !agy.providerPause?.released&&!!agy.providerPause?.resumeAt&&agy.providerPause.resumeAt>now;
      const auth=agy.code==='agy_login_required'||!agy.code&&agy.providerPause?.kind==='auth_required';
      const stale=agy.code==='agy_recovery_active_tools'&&agy.heldTools?.stale||
        agy.code==='agy_idle_unverified'&&agy.since!==undefined&&now-agy.since>=600000;
      const user=(agy.state==='disabled'||!agy.rearmPending&&
        (userAgy.has(agy.code??'')||stale||agy.state==='held'&&!autoRetry&&!managed));
      const handling=agy.state!=='disabled'&&!user&&(agy.rearmPending||
        agy.state==='starting'||autoRetry||managed||agy.preparation);
      if(auth){
        const login=agyLoginNeeded(agy.providerPause,agy.turnFailure,now);
        const copy=login&&(member.account_verified??member.session_verified)===false?{zh:'请核对 Gemini 原会话使用的账号。',en:'Check the account for the original Gemini session.'}:agy.status_text;
        named(login?'login':'agy_login_pending',login?'user':'auto',login?40:140,copy,id,login?undefined:
          {since:agy.providerPause?.authSince??agy.providerPause?.observedAt??agy.since});
      }else add(user?'user':'auto',user?40:140,agy.status_text,id,handling?{since:agy.since,until:autoRetry?agy.nextAt:undefined,hasTimeText:autoRetry}:undefined);
    }
    const pause=hasAgyRow?undefined:providerPauseStatusText(member.provider_pause,{now,member:{host:member.host,id}});
    const agyWait=member.agy_foreground_wait;
    if(room?.kind==='room'&&member.host==='agy'&&member.state==='busy'&&agyWait&&Math.max(now-agyWait.since,agyWait.elapsed)>=QUIET_MS)
      add('user',70,{code:'agy_foreground_unverified',
        zh:'还没确认 Gemini 这一轮是否结束。请查看原窗口，有审批或问题就在那里处理。确认本轮结束后，nxbridge 会自动更新状态。',
        en:'Gemini turn completion is unconfirmed. Check its window for a pending approval or question. Status updates automatically once the turn ends.'},id);
    add('auto',140,pause,id,{since:member.provider_pause?.observedAt,until:member.provider_pause?.resumeAt,hasTimeText:true});
    for(const turn of (member.codex_turn_recovery??[]).slice(0,3))
      named('codex_turn_recovery','auto',140,codexTurnRecoveryText(turn,now),id,{since:turn.since,until:turn.state==='backoff'?turn.resume_at:undefined,hasTimeText:turn.state==='backoff'});
    const wait=member.delivery_wait;
    if(wait?.reason==='native_context_changed'&&wait.verifying_context)
      named('context_changing','auto',160,{zh:'正在核对切换后的会话，消息已保留。',en:'Checking the changed session. Messages kept.'},
        id,{since:wait.since,quietWithoutSince:true});
    if(wait&&wait.state!=='paused'){
      const code=wait.reason==='awaiting_first_prompt'?'waiting_context':wait.reason==='native_context_changed'?'native_context_changed':
        wait.state==='offline'?'daemon_offline':wait.state;
      const user=!automaticWait(wait);
      named(code,user?'user':'auto',user?10:160,STATUS_PROJECTION_TEXT.delivery(wait),id,
        !user?{since:wait.since,quietWithoutSince:true}:undefined);
    }else if(input.waitingContext===id){
      named('waiting_context','user',35,{zh:'新对话还没开始，请在所选窗口发一条消息，之后会自动投递。',en:'Send a first message in the selected window.'},id);
    }else if(member.host==='claude'&&member.state==='needsHuman'){
      const open=memberOpenCommand(member,{paused:room?.paused});
      const copy=member.interactive===false&&!open?{zh:'Claude「'+member.name+'」 有审批或问题等你处理。请核对原会话。',
        en:'Check the original Claude conversation for a pending approval or question.'}:STATUS_PROJECTION_TEXT.claudeHuman(open);
      named('needs_human','user',10,copy,id);
    }
    const recovery=member.recovery,hosting=member.hosting,refresh=member.mod_reload_restart;
    const pair=room?.kind==='pair';
    const conflict=[hosting?.reason,hosting?.delivery_hold?.code,recovery?.precondition,member.launch_failure?.code,
      member.launchFailure?.code,...(input.incidents??[]).filter(item=>item.peerId===id).map(item=>item.code)];


    const detachedConflict=refresh?.state==='conflict'&&refresh.status_text;
    const separateHolder=hosting?.reason==='session_conflict'||hosting?.delivery_hold?.code==='session_conflict'||
      recovery?.incident_id==='conflict:'+id;
    const custody=conflict.includes('session_conflict')&&(!detachedConflict||separateHolder)?'session_conflict':
      conflict.includes('legacy_takeover_unverified')?'legacy_takeover_unverified':undefined;
    if(custody&&!takeover){
      const name=(member.host==='claude'?'Claude':member.host==='agy'?'Gemini':'Codex')+'「'+member.name+'」';
      const resume=recovery?.precondition==='legacy_takeover_unverified'?recovery.user_step:undefined;
      named(custody,'user',45,custody==='session_conflict'?{
        zh:name+' 的这段对话同时在另一个窗口里打开着。为免两边写乱，nxbridge 先停下自己这边，消息都留着。请关掉其中一个窗口。',
        en:'Multiple session holders. Close the extra window. Messages kept.'}:{
        zh:name+' 之前接管的窗口已关闭。这段对话已经交给你自己的窗口，nxbridge 不会自己在后台打开它，消息都留着。要接着用，在项目目录'+
          (resume?'运行 '+resume+' 重新打开原会话。':'用原来的客户端重新打开原会话。'),
        en:'The previous window closed. Reopen the original conversation in the project directory'+(resume?' with '+resume:'')+'. Messages kept.'},id);
    }
    const launchExit=()=>pair?{kind:'pair' as const,command:'nxbridge unpair --member '+id}:
      room?{kind:'room' as const,command:'nxbridge room leave --room '+room.id+' --member '+id}:undefined;
    const launchText=(code:string)=>launchFailureText(code,pair?undefined:room?.id,{
      ...member,launch_failure:member.launch_failure??member.launchFailure,
      exit:pair&&(code==='claude_release_unresolved'||code==='claude_creation_exhausted'||launchIdentityWait(code))?launchExit():undefined,
    });
    const fragments=hosting?.history_recovery?.fragments;
    if(fragments&&fragments>0)named('history_recovery','auto',180,{
      zh:'恢复时跳过了 '+fragments+' 段中断时没写完的记录。会话从最后一份完整记录接着运行，未保存的进度可能丢失。',
      en:'Skipped incomplete history fragments. Unsaved progress may be lost.'},id);

    const profile=member.partner_profile;
    if(room&&member.owner==='nxbridge'&&profile&&!memberIsForeground(member)){
      const issue=standingProfileIssue(member);
      if(issue)ranked.push({priority:180,problem:{...issue,owner:'auto',member_id:id}});
      if(member.host==='codex'&&profile.status==='applied'&&profile.tier_notice)
        named('tier_notice','auto',180,tierIssueText(profile.tier_notice),id);

      const sameFault=hasAgyRow&&profile.error?.code!==undefined&&profile.error.code===(agy.code??agy.turnFailure?.code);
      if(!sameFault&&!profile.delivery_held){
        if(profile.status==='pending'&&!(room.paused&&profile.paused_by_room))
          named('profile_pending','auto',180,{zh:'模型设置将在空闲时更新，消息照常收发。',en:'Profile update pending idle. Delivery continues.'},
            id,{since:profile.at,quietWithoutSince:true});
        if(profile.status==='unknown')
          named(member.host==='agy'?'AGY_PROFILE_UNKNOWN':'profile_unknown','auto',190,unknownProfileText(member),
            id,{since:profile.unknown_at??profile.at,quietWithoutSince:true});
      }
    }
    const mode=member.claude_auto_mode;

    if(mode?.status_text)named('mode_blocked','user',70,mode.status_text,id);
    else if(mode&&!['ready','resolved'].includes(mode.phase)){
      const waiting=!['unknown','blocked'].includes(mode.phase);
      named(waiting?'claude_auto_mode':'mode_blocked',waiting?'auto':'user',125,waiting?{zh:'Claude 自动模式不可用，空闲后会用手动模式接续原对话。',en:'Claude auto mode unavailable. Switching to a manual copy at idle.'}:
        {zh:'Claude 手动模式副本尚未确认，原消息已保留。',en:'Manual Claude copy unconfirmed. Do not repeat the launch.'},id,waiting?{since:mode.at}:undefined);
    }
    if(room&&member.codex_input_wait){
      const pending=member.codex_input_wait;
      if(now-pending.since>=QUIET_MS){
        const open=memberOpenCommand(member,{paused:room.paused});
        const step=open?'需要继续的话，在你能看到并输入的终端窗口里运行 '+open+'，在打开的窗口输入「继续」。':'需要继续的话，在它的窗口输入「继续」就行。';
        const en=open?'To resume, run '+open+' in a terminal window you can see and type in, then type “continue” in the window that opens.':'To resume, type “continue” in its window.';
        const work=pending.work==='reply'?'还有任务等它回复。':'发给它的消息先留着。';
        const workEn=pending.work==='reply'?'A task still needs a reply. ':'Messages are kept. ';
        add('user',95,pending.kind==='image'?
          {code:'codex_input_unverified',zh:'还没确认 Codex「'+member.name+'」是否已经开始处理你在它窗口里发的图片。请看一下那个窗口，已经在处理就不用管。如果显示已中断，在那里输入「继续」就行。',
            en:'Check whether Codex '+member.name+' has started processing your image. If its window shows an interruption, type “continue” there.'}:
          pending.kind==='observation'?
          {code:'codex_interrupt_checking',zh:'还没确认 Codex「'+member.name+'」上一轮有没有被中断，正在自动核对。'+work+step+'核对完或它开始新一轮后，这条提示会自动消失。',
            en:'Checking whether Codex '+member.name+'\'s last turn was interrupted. '+workEn+en+' The notice clears once checked or on its next turn.'}:
          {code:'codex_interrupt_unverified',zh:'Codex「'+member.name+'」这一轮被中断了，还没确认是 nxbridge 自动停的还是你主动停的。'+work+step+'它开始新一轮后，这条提示会自动消失。',
            en:'Codex '+member.name+' was interrupted by nxbridge or by you. '+workEn+en+' The notice clears on the next turn.'},id);
      }
    }else if(member.state==='paused'&&(member.pause_reason??member.pauseReason)==='interrupted'&&!room?.paused)
      add('auto',100,{zh:'会话已中断，发消息即可继续。',en:'Session interrupted. A new message resumes it.'},id);
    const lazy=room?.kind==='room'&&member.owner==='nxbridge'&&member.host==='claude';
    const workSince=member.carrier_exit?.work?member.conditionSince?.exit:lazy?member.conditionSince?.offline:member.stateSince;
    if(room&&member.state==='offline'&&!(lazy&&!member.wake_pending)&&member.host!=='agy'&&!takeover&&!hosting?.phase&&!recovery?.state&&!wait&&!refresh&&!member.launch_failure&&!member.launchFailure&&
      member.stateSince!==undefined&&!input.incidents?.some(item=>item.peerId===id))
      named('member_offline','auto',170,{zh:member.owner==='nxbridge'?'后台暂时离线，正在核对连接。':'原窗口离线，重新连接后继续投递。',en:'Offline. Messages held until reconnect.'},id,{since:workSince,quietWithoutSince:true});
    const rechecking=recovery?.state==='blocked'&&recoveryRecheckScheduled(recovery);
    const automaticRecovery=!recovery?.recycle&&(recovery?.state==='recovering'||Boolean(rechecking&&recoveryAutoWait(recovery?.precondition,recovery)));
    if(refresh?.status_text){
      const problem=modProblem(id,refresh.state==='conflict'?'takeover_wait':'claude_mod_restart',refresh,now);
      ranked.push({priority:problem.owner==='user'?70:130,problem});
    }else if(!recoveryOwnsLaunchStep(recovery)||recovery?.precondition!==undefined&&
      (takeoverConditions.has(recovery.precondition)||custody!==undefined||
        takeoverConditions.has(member.launch_failure?.code??member.launchFailure?.code??''))){
      const failure=member.launch_failure?.code??member.launchFailure?.code??(member.launchFailure?'launch_failed':undefined);
      if(failure&&failure!=='session_conflict'&&failure!=='legacy_takeover_unverified'&&!(takeover&&takeoverConditions.has(failure))){
        const next=member.launch_failure?.next_at,since=member.launch_failure?.at??member.launchFailure?.at;

        const creating=pair&&member.host==='claude'&&member.owner==='nxbridge'&&member.sessionId===null;
        const pending=isPassiveLaunchWait(failure,next,creating),auto=pending||transitionalLaunch.has(failure);

        const retry=pair&&!auto&&!takeover&&!custody&&!hosting?.user_step&&member.host!=='agy'&&member.launchFailure&&pairLaunchRetryable(failure);
        const command=retry&&memberOpenCommand(member,{paused:room?.paused,retryLaunch:true});
        const copy=command?pairLaunchFailureText(failure,command,member.launchFailure?.entry?launchText(failure)?.zh:undefined,member.launchFailure?.claude):launchText(failure);
        const timed=copy&&next&&next>now&&next<Number.MAX_SAFE_INTEGER&&!room?.paused&&member.state!=='paused'&&member.state!=='needsHuman'?
          {...copy,en:copy.en+' Next eligible check '+displayTimestamp(next)+'.'}:copy;
        const policy=failure==='claude_policy_unverified'?(member.launch_failure??member.launchFailure)?.claude:undefined;
        if(pending&&timed){
          const work=member.launch_work??!!(member.wake_pending||member.carrier_exit?.work||wait?.pending||hosting?.held_unsent||input.inboundHeld?.get(id));
          const row=launchWaitVisibility(timed,failure,since,work,now);

          const exit=work&&row.since!==undefined&&now-row.since>=QUIET_MS&&isClaudeCreationDiagnostic(failure)&&
            member.host==='claude'&&member.owner==='nxbridge'&&!memberIsForeground(member)&&room?.kind&&room.id&&id&&launchExit();
          if(exit){
            const step=claudeCreationWaitStep(exit);
            row.zh+=step.zh;row.en+=' '+step.en;
          }
          ranked.push({priority:130,problem:{member_id:id,code:'launch_pending',owner:'auto',...row}});
        }else named(policy?.recovery==='eligible'?'ai_recovery':auto?'launch_pending':'launch_failure',policy?.recovery==='eligible'?'ai':auto?'auto':'user',auto?130:60,timed&&{...timed,handoff:takeoverConditions.has(failure)},id,
          policy?.recovery!=='eligible'&&['formation_permission_changed','claude_policy_unverified'].includes(failure)?
            {since,quietWithoutSince:true}:undefined);
      }
    }
    named('claude_context_hold','user',70,member.claude_context_hold,id);
    if(recovery&&recycleWaitStatus(recovery)){
      const expired=recovery.precondition==='codex_recycle_census_expired';
      if(recovery.status_text)add(expired?'user':'auto',expired?80:110,{...recovery.status_text,code:recovery.precondition},id,
        expired?undefined:{since:recovery.since,hasTimeText:recovery.precondition==='codex_recycle_waiting'});
    }else if(recovery&&claudeRecoveryPending(recovery)){
      const live=recovery.confirmed_stop==='asked';

      const copy=recovery.status_text??(recovery.precondition==='claude_child_pending'?claudeWorkerStep(member.name??id):claudeNativeWaitStep());
      add(live?'user':'auto',live?10:110,copy,id,live?undefined:{since:recovery.since,quietWithoutSince:true});
    }else if(recovery?.precondition==='claude_mode_pending'&&!recovery.recycle&&['blocked','unknown'].includes(recovery.state??'')){
      add('auto',110,claudeModeStep(member.name??id,launchExit()),id,{since:recovery.since});
    }else if(recovery?.state&&!['session_conflict','legacy_takeover_unverified'].includes(recovery.precondition??'')&&!(takeover&&takeoverConditions.has(recovery.precondition??''))&&
        !(recovery.state==='blocked'&&['delivery_unsettled','claude_inbox_delivery_unsettled'].includes(recovery.precondition??''))){
      const zh=memberRecoveryHostingLines({...member,recovery:{...recovery,error:undefined},hosting:undefined}).join(' ');
      const auto=recovery.state==='recovering'||recovery.action==='retry'||recovery.recycle?.action==='recycle'||
        recovery.state==='blocked'&&recoveryAutoWait(recovery.precondition,recovery);
      const handling=automaticRecovery||rechecking&&retryingRecovery.has(recovery.precondition??'');
      const subscription=!recovery.recycle&&recovery.state==='blocked'&&['owned_subscription_waiting','owned_subscription_waiting_idle'].includes(recovery.precondition??'');
      const guidance=recovery.state==='blocked'&&claudeLaunchGuidance(recovery.precondition,member.launch_failure?.claude??member.launchFailure?.claude);
      const copy=recovery.precondition==='claude_release_unresolved'&&!recovery.recycle&&room?launchText(recovery.precondition):
        guidance?{zh,en:guidance.en}:recovery.state==='blocked'&&claudeRootDiagnostic(recovery.precondition)?launchFailureText(recovery.precondition):
        subscription?{zh:'Codex 暂时在调用工具时收消息，空闲时自动恢复。',en:'Codex temporarily receives messages at tool calls. Normal delivery resumes automatically when idle.'}:
        {zh,en:STATUS_EN.recovery(recovery.state,recovery.precondition,stripStatusSelfPointer(recovery.user_step))};
      named(auto||handling?'managed_recovery':'runtime_blocked',auto||handling?'auto':'user',auto?110:80,copy&&{...copy,handoff:takeoverConditions.has(recovery.precondition??'')},id,
        auto||handling||subscription?{since:recovery.since,quietWithoutSince:true}:undefined);
    }

    const profileHold=hosting?.delivery_hold?.code==='restart_profile_unverified'?hosting.delivery_hold:undefined;
    if(profileHold?.status&&profileHold.model)named('restart_profile_unverified','user',30,{zh:profileHold.status,en:profileHold.model},id);

    const hold=hosting?.delivery_hold;
    const takeoverDelivery=takeover&&(takeoverConditions.has(hold?.code??'')||hold?.code==='runtime_unavailable'||hold?.code==='hosting_transition');
    const permissionDelivery=(permissionRow||member.permission_hold)&&hold?.code==='permission_restore_unverified';
    const projectedHold=profileHold??(takeoverDelivery||permissionDelivery?hold:undefined);
    const takeoverHandoff=takeover&&hosting&&!hosting.user_step&&(takeoverConditions.has(hosting.reason??'')||
      !hosting.reason&&['verifying','window_closed','awaiting_window'].includes(hosting.phase??''));
    const dormant=idlePair&&hosting?.phase==='window_closed'&&!hosting.reason&&!hosting.user_step&&!hosting.held_unsent;
    if(hosting?.phase&&!dormant&&!takeoverHandoff&&!['session_conflict','legacy_takeover_unverified'].includes(hosting.reason??hosting.delivery_hold?.code??'')&&!(projectedHold&&hosting.reason===projectedHold.code)){
      const action=['blocked','window_closed','awaiting_window'].includes(hosting.phase);
      const handling=['adopting','releasing','verifying'].includes(hosting.phase);
      const zh=memberRecoveryHostingLines({...member,recovery:undefined,hosting:projectedHold?{...hosting,delivery_hold:undefined}:hosting}).join(' ');
      const copy=zh?{zh,en:STATUS_EN.hosting(hosting.phase,hosting.reason,stripStatusSelfPointer(hosting.user_step))}:handling?STATUS_PROJECTION_TEXT.hosting:undefined;
      named(handling?'hosting':hosting.phase==='blocked'?'runtime_blocked':'window_closed',action?'user':'auto',action?85:160,copy&&{...copy,handoff:takeoverConditions.has(hosting.reason??'')},id,
        handling?{since:hosting.since,quietWithoutSince:true}:undefined);
      if(!projectedHold&&!copy&&hosting.held_unsent&&hosting.delivery_hold?.status&&hosting.delivery_hold.code!=='identity_unverified'&&!wait&&!automaticRecovery&&!pause)
        named('held_unsent','auto',160,{zh:'消息暂缓：'+hosting.delivery_hold.status,en:'Delivery held: '+hosting.delivery_hold.code},id,
          {since:hosting.delivery_hold.since,quietWithoutSince:true});
    }
    if(!profileHold&&(member.pause_reason??member.pauseReason)==='restart_incomplete'&&member.state==='paused'&&
        !input.integrationIssues?.some(issue=>issue.peerId===id&&issue.code==='hooks_refresh_pending')){
      named('restart_incomplete','user',160,restartPauseStatus(member.pause_detail),id);
    }
    const health=member.state==='paused'||member.state==='offline'&&!member.carrier_exit?.work?undefined:member.health;
    const blocked=executionBlocked.has(id);
    const attempt=input.loginAttempts?.get(id);
    const login=health&&(input.loginAttempts?attempt?.rejection:loginRejection(member.host,health,now));
    const retryCopy=(copy:Copy):Copy=>typeof member.retryBudget?.warning==='string'?{...copy,
      zh:copy.zh+member.retryBudget.warning,en:copy.en+' High retry limits.'}:copy;
    const clock=member.conditionSince;

    const request=health?.modelRequest;
    const independent=request?.state==='retrying'&&request.blocking&&request.statusCode!==401&&request.statusCode!==403;
    const cause=(!login||independent)&&!blocked&&!pause&&member.host==='codex'&&providerStatusCause(health);
    if(login||pause||cause||health?.state==='networkRetrying'||health?.state==='silent'||health?.state==='failed')executionBlocked.add(id);
    if(login&&member.host!=='agy')add('user',12,loginProblem(member.host,login,health?.state==='failed',attempt,
      {name:member.name,managed:member.owner==='nxbridge'&&!memberIsForeground(member),interactive:member.interactive,
        verified:member.account_verified??member.session_verified??!!attempt}),id);
    if(!login&&member.host==='codex'&&health?.state==='failed'&&health.imageRejection){
      const paused=health.bridgeImagesPaused===true,missed=blockedImages.get(id);
      const why=codexImageFailure(paused,paused?memberOpenCommand(member,{paused:room?.paused}):undefined);
      add('user',15,{zh:why.zh+(paused?'':'请先检查原 Codex 窗口，勿反复重发。')+(missed?.zh??''),
        en:why.en+(paused?'':' Check the original Codex window before retrying. Do not resend.')+(missed?.en??'')},id);
    }else if(cause)named(cause.failed?'turn_failed':'provider_retry','auto',cause.failed?120:125,cause.failed?STATUS_PROJECTION_TEXT.codexCause(cause):retryCopy(STATUS_PROJECTION_TEXT.codexCause(cause)),id,!cause.failed?
      {since:clock?clock.retry:health?.modelRequest?.since,quietWithoutSince:true}:undefined);
    else if(!login&&!blocked&&!pause&&health?.state==='failed'&&member.host!=='agy')
      named('turn_failed','auto',120,STATUS_PROJECTION_TEXT.failed,id);
    else if(!login&&!pause&&health?.state==='networkRetrying')
      named('network_retrying','auto',125,retryCopy(STATUS_PROJECTION_TEXT.reconnecting),id,{since:clock?clock.network:health.retry?.since,quietWithoutSince:true});
    else if(!pause&&member.host==='codex'&&member.state==='busy'&&health?.state==='waitingTool'){
      const until=health.toolWait?.sleepUntil,since=clock?clock.tool:health.toolWait?.since;
      const timer=until!==undefined&&until>now;
      named('waiting_tool','auto',150,timer?
        {zh:`正在等待，预计 ${new Date(until).toLocaleString('zh-CN',{hour12:false})} 结束；期间新消息先存着，结束后送达。`,
          en:`Waiting until about ${displayTimestamp(until)}. New messages stay queued during the wait.`}:
        {zh:'正在等待工具完成，新消息可能延迟送达。',en:'Waiting for a tool. New messages may be delayed.'},id,{since,hasTimeText:timer,quietWithoutSince:true});
    }
    else if(!login&&!pause&&health?.state==='silent'){
      const since=clock?clock.silent:health.lastProgressAt;
      const verified=health.progressEvidence!==false&&since!==undefined;
      named(verified?'silent':'progress_unobserved','auto',125,verified?STATUS_PROJECTION_TEXT.silent(now-since):STATUS_PROJECTION_TEXT.progressUnobserved,id,
        {since,threshold:SILENCE_MS,hasTimeText:verified,quietWithoutSince:true});
    }
    const guard=member.completion_guard;
    if(guard&&(!guard.background_id||guard.background_id===id)&&member.session_verified!==false){
      if(guard.state==='limited'&&guard.hold==='wake_budget_exhausted')
        named('completion_limited','user',75,{zh:'自动互相唤醒已暂停，避免空转消耗额度。发一条消息即可恢复。',en:'Automatic wakes paused. A user message resets the budget.'},id);
      else if(guard.user_text&&(guard.state==='pending'||guard.state==='unavailable')&&!routes.some(route=>route.phase==='completion_pending'))
        named('completion_pending','auto',180,STATUS_PROJECTION_TEXT.completion(guard.user_text,guard.state,guard.reason),id,
          {since:guard.since,quietWithoutSince:true,hasTimeText:true});
    }
    const child=member.childCompletions?.hold;
    if(child?.reason)named('child_completion','auto',180,STATUS_PROJECTION_TEXT.childCompletion(child.reason),id,child.observing?{since:child.at}:undefined);
  }
  for(const issue of input.integrationIssues??[]){
    if(issue.peerId&&deletions.has(issue.peerId)&&issue.code==='launch_failed')continue;
    if(input.upgrade&&issue.code==='hooks_refresh_pending'&&issue.state==='service_upgrading')continue;
    if(issue.code==='claude_mod_restart'||issue.code==='takeover_wait'&&issue.state==='conflict'||
      issue.code==='launch_failed'&&members.some(member=>member.member_id===issue.peerId&&
        (member.launch_failure||member.launchFailure)))continue;
    const member=members.find(value=>value.member_id===issue.peerId);
    if(issue.peerId&&(!member||!member.enabled))continue;
    if(room===null&&!['codex_identity_conflict','native_thread_unconfirmed','hooks_trust_required','hooks_restart_required','hooks_refresh_pending',
      'mod_stale','mod_missing','mod_action','claude_mod_reload_pending'].includes(issue.code))continue;
    if(member&&['mod_stale','mod_missing','mod_action','claude_mod_reload_pending'].includes(issue.code)){
      if(issue.diagnostic_only||room?.paused&&issue.code==='mod_stale')continue;
      if(issue.code==='mod_stale'&&input.integrationIssues?.some(item=>item.peerId===issue.peerId&&item.code==='mod_action'&&!item.diagnostic_only))continue;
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
    }else if(issue.human_message){
      copy={zh:issue.human_message,en:issue.model_message??'Check the affected integration.'};
    }else if(issue.code==='mcp_cleanup_incomplete'){
      copy={zh:'正在核对上次连接的后台进程，不影响这次使用。',en:'Checking previous connection processes.'};
    }else if(issue.code==='codex_identity_conflict'){
      copy={zh:'还没确认 Codex 连接的是原会话，消息已保留。运行 nxbridge doctor，按提示恢复连接。',en:'Codex session unverified. Run nxbridge doctor and follow its instructions.'};
    }else if(issue.code==='hooks_refresh_unavailable'){
      copy={zh:'Codex 插件自动更新遇到问题。运行 nxbridge doctor，按提示处理。',en:'Codex plugin update failed. Run nxbridge doctor and follow its instructions.'};
    }
    const user=trusted||restart&&issue.owner==='user'||issue.code==='hooks_refresh_unavailable'||issue.error_code==='restart_incomplete'||
      issue.code==='codex_identity_conflict'&&!issue.retrying||
      issue.code==='hooks_refresh_pending'&&(issue.owner==='user'||!!issue.unconfirmed||['profile','disabled','cache_missing'].includes(issue.refresh_wait??'')||
        ['held','bootstrap_required','service_outdated'].includes(issue.state??''));

    if(!user&&issue.code==='hooks_refresh_pending'&&issue.peerId&&executionBlocked.has(issue.peerId))continue;

    named(issue.error_code==='restart_incomplete'?'restart_incomplete':issue.code,user?'user':'auto',user?30:135,copy,issue.peerId,!user?{since:issue.since,hasTimeText:issue.code==='hooks_refresh_pending',quietWithoutSince:true}:undefined);
  }
  for(const incident of input.incidents??[]){
    if(room===null||deletions.has(incident.peerId)||['session_conflict','legacy_takeover_unverified'].includes(incident.code))continue;
    if(incident.code==='reply_socket_conflict'||incident.code==='delivery_unsettled')continue;
    const member=members.find(value=>value.member_id===incident.peerId);
    if(!member?.enabled)continue;
    if(member.takeover_wait&&takeoverConditions.has(incident.code))continue;
    if(member.recovery?.precondition==='claude_mode_pending'&&incident.code==='claude_mode_pending')continue;
    if(claudeRecoveryPending(member.recovery)&&
      [member.recovery?.precondition,'claude_inbox_missing','claude_start_pending'].includes(incident.code))continue;
    if(incident.code==='owned_subscription_waiting'&&member.recovery?.precondition?.startsWith('owned_subscription_waiting'))continue;
    const user=incident.state!=='recovering'&&incident.action?.owner==='user';
    let {userText,action,message:en}=incident;
    if(incident.state!=='recovering'&&missingPath(incident.code)&&member.owner){

      const target={owner:member.owner,sessionId:member.sessionId,recoveryHeld:user||!!member.recovery||!!member.takeover_wait};
      const describe=incident.code==='claude_inbox_missing'?missingClaudeInboxModelText:missingCodexSocketModelText;
      en=describe(target,member.member_id===input.selfId);
      if(user&&member.owner==='user')({userText,action}=missingSocketUserStep(incident.code,member.sessionId));
    }
    const step=user?stripStatusSelfPointer(action?.text):undefined;
    named(user?'runtime_blocked':'runtime_incident',user?'user':'auto',user?100:165,{handoff:takeoverConditions.has(incident.code),zh:step&&step!==userText?userText+'。'+step:userText,en},incident.peerId,
      !user?{since:incident.since,quietWithoutSince:true}:undefined);
  }
  for(const plan of input.formations??(input.formation?[input.formation]:[])){
    const zh=formationStateText(plan,'zh'),en=formationStateText(plan,'en');
    const user=plan.status==='blocked'||plan.reason_code==='room_promotion_expired'||plan.reason_code==='rules_codex_session_start_required';
    if(zh&&en)named('formation',user?'user':'auto',user?90:170,{zh,en},undefined,!user&&plan.status==='queued'?{since:plan.since,quietWithoutSince:true}:undefined);
  }
  for(const {owner,status_text,since} of input.agy_enrollments??[])named('agy_enrollment',owner,owner==='user'?90:170,status_text,undefined,owner==='auto'?{since,quietWithoutSince:true}:undefined);
  const rows=ranked.sort((a,b)=>a.priority-b.priority).map(({problem,timing})=>timing?
    applyStatusVisibility(problem,timing,now):problem);
  const problems=orderedProblems(rows,members,room,now);
  return{problems,status_bar:statusBar(problems,members,input.selfId)};
}

export function roomStatusLines(room:NonNullable<Projection['room']>,selfId:string,members:readonly Member[],problems:readonly StatusProblem[]):string[]{
  const self=members.find(member=>member.member_id===selfId);
  const names=new Map(members.map(member=>[member.member_id,member.address]));
  return[
    STATUS_EN.room(room.id,room.paused,selfId,self?.host??'unknown'),
    ...members.filter(member=>member.member_id!==selfId&&!member.history_unavailable).map(member=>STATUS_EN.member(member.address,member.host,
      roomMemberWindow(member),member.state,member.enabled,member.member_id,
      memberOpenCommand(member,{paused:room.paused}),member.model,member.effort)),
    ...visibleStatusProblems(problems).map(problem=>problem.member_id?`nxbridge:${names.get(problem.member_id)??problem.member_id}: ${statusProblemModelText(problem)}`:statusProblemModelText(problem)),
  ];
}


export function codexResumeMismatchText(kind:'pair'|'room'|'past'):{zh:string;en:string}{
  const head='这个 Codex 窗口打开的会话和你选择的不同，nxbridge 将两者作为独立成员处理，原会话的记录不会带过来';
  const headEn='This Codex window opened a different session than the one picked. It is a separate member without the original session history';
  if(kind==='pair')return{zh:head+'。原会话的配对已归档，发给它的消息先保留着，以后打开原会话时可以接回。',
    en:headEn+'. Original pair archived, its incoming msgs held; restorable from the original session.'};
  if(kind==='room')return{zh:head+'。原会话已离开房间，还没发给原会话的消息已取消；房间里之前的记录还在，但这个窗口看不到。',
    en:headEn+'. Original session left the room; its unsent copies cancelled; room history kept, not visible to this one.'};
  return{zh:head+'。原会话以前的记录仍归原会话。',en:headEn+'. Earlier history stays with the original session.'};
}


export function codexTurnRecoveryText(turn:CodexTurnStatus,now:number):{zh:string;en:string}{
  const zh=turn.kind==='subagent'?'子代理的这一轮':turn.kind==='fork'?'分支会话的这一轮':'这一轮';
  const en=turn.kind==='subagent'?'subagent turn':turn.kind==='fork'?'fork turn':'turn';
  switch(turn.state){
    case 'observing':return{zh:zh+'在反复重试模型请求，一直没有进展。nxbridge 在盯着，持续没进展会自动打断并在原处接着做。',
      en:en+' retrying model requests w/o progress; nxbridge watching; auto interrupt + continue in place if it persists'};
    case 'confirming':return{zh:zh+'重试太久没有进展，nxbridge 已经打断它，正在确认它停下，然后在原处接着做。',
      en:en+' stalled in retries; nxbridge interrupted it, confirming it stopped, then continues in place'};
    case 'resuming':return{zh:zh+'已经打断，nxbridge 正在原处提交接着做的请求。',en:en+' interrupted; nxbridge submitting continuation in place'};
    case 'native_retry':return{zh:zh+'已经自动接着做过一次，模型服务还在出错；先让 Codex 自己继续重试，服务恢复后会自动接上。',
      en:en+' already resumed once; provider still failing; Codex retries on its own; continues when the provider recovers'};
    case 'backoff':{const wait=relativeWait(turn.resume_at,now);
      return{zh:zh+'接着做时模型服务暂时出错，或接着做的请求确认没有送达，nxbridge '+wait.zh+'会在原处再试。',
        en:en+" continuation hit a temporary provider error or wasn't sent; nxbridge retries in place "+wait.en};}
    case 'uncertain':return{zh:'还没确认'+zh+'的打断或接着做是否生效，nxbridge 正在核对，不会重复操作。',
      en:en+' interrupt/continue outcome unconfirmed; nxbridge verifying; no repeat'};
    default:return{zh:'nxbridge 暂时没法核对或控制'+zh+'，会继续检查。',en:"nxbridge can't verify or control the "+en+(turn.reason?' ('+turn.reason+')':'')+'; rechecking'};
  }
}
