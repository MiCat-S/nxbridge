import type {Peer} from '../types.js';
import type {RecoveryExit} from './recovery-exit.js';


export const CLAUDE_LAUNCH_DIAGNOSTICS={
  rootEnvironment:{zh:'后台 Claude 没能启动。以 root 运行时，Claude 只在 IS_SANDBOX=1 时允许无人审批模式，而当前环境把 IS_SANDBOX 设成了其他值。要让 Claude 加入，可以去掉这个设置，或者打开一个启用 nxbridge 的 Claude 窗口，在组队或加成员时选它。',
    en:'Background Claude could not start. As root, Claude allows unattended mode only with IS_SANDBOX=1, and the current environment sets IS_SANDBOX to another value. To add Claude, remove that setting, or open a Claude window with nxbridge enabled and select it when forming or growing the room.'},
  rootUnsupported:{zh:'后台 Claude 没能启动。Claude 不允许以 root 身份在无人审批模式下运行。要让 Claude 加入，请打开一个启用 nxbridge 的 Claude 窗口，在组队或加成员时选它。也可以改用普通 Linux 用户运行 nxbridge。',
    en:'Background Claude could not start. Claude refused to run as root without approval prompts. To add Claude, open an interactive Claude window with nxbridge enabled and select it when forming or growing the room, or run nxbridge as a regular Linux user.'},
  missingHandle:{zh:'Claude 启动后台时没返回能对上的会话编号；启动记录先留着，nxbridge 会继续核对，不会重复启动。',
    en:'Claude did not return a matching background session ID. nxbridge kept the launch record and will keep checking without starting another session.'},
  manualOutcomeUnknown:{zh:'上次需要你确认权限的那次后台启动结果不明，nxbridge 没有重复启动。',
    en:'The outcome of the last background launch that needed your permission is unknown. nxbridge did not start another session.'},
  manualReplacementUnverified:{zh:'还没确认原来的后台已经退出、新的后台已经启动，所以先没恢复原会话。',
    en:'The original background exit and replacement start remain unverified. The original session was not resumed.'},
  manualCopyPending:{zh:'新开的后台还没确认身份，所以先没恢复原会话。',
    en:'The new background session identity remains unverified. The original session was not resumed.'},
  identityUnverified:{zh:'还没确认后台 Claude 的会话身份。',
    en:'The background Claude session identity is still unverified.'},
  pending:{zh:'上次启动后台 Claude 的结果还在核对，核对完之前不会重复启动。',
    en:'Previous background Claude launch is still being verified; no duplicate start until then.'},
  unresolved:{zh:'上次启动后台 Claude 的结果一直没能确认。为免同一会话同时跑两份，nxbridge 不再自动重试，原来的记录保留。',
    en:'The previous background Claude launch is still unconfirmed. nxbridge kept the record and stopped automatic retries to avoid running the same session twice.'},
};
export function claudeRootDiagnostic(code?:string){
  if(code==='claude_bypass_root_env')return CLAUDE_LAUNCH_DIAGNOSTICS.rootEnvironment;
  if(code==='claude_bypass_root_unsupported')return CLAUDE_LAUNCH_DIAGNOSTICS.rootUnsupported;
}
export function claudeModeStep(name:string,exit?:RecoveryExit){
  const room=exit?.kind==='room';
  const zh='还没确认「'+name+'」原来的后台 Claude 是否已经退出。为免两个进程同时续写同一段对话，先不另开，消息都留着。等原会话重新连上，或 nxbridge 确认旧进程已经退出且能安全恢复时，会自动继续。';
  const en='nxbridge is checking whether the original background Claude for '+name+' has exited. Messages are saved. To avoid two writers on the same history, nxbridge waits for the original session to reconnect or for a confirmed exit and safe resumption.';
  if(!exit)return{zh,en};
  return{zh:zh+'不想等的话，可以运行 '+exit.command+(room?' 让这个成员退出房间':' 解除配对')+'（未送达的消息会作废，聊天记录保留）。',
    en:en+' To stop waiting, the user can run '+exit.command+(room?' to remove this member':' to unpair')+' (unsent messages cancelled, history kept).'};
}

export function claudeWorkerStep(name:string,exit?:RecoveryExit){
  const zh='还没确认后台 Claude「'+name+'」是否已经启动。为免同一段对话被写两次，先不重开，消息都留着。等它连上，或电脑重启后，会自动继续。';
  const en='Background Claude '+name+' launch unverified; no relaunch (avoids writing one history twice); msgs kept. Auto-continues when it connects or after a reboot.';
  if(!exit)return{zh,en};
  const room=exit.kind==='room';
  return{zh:zh+'不想等的话，可以运行 '+exit.command+(room?' 让它退出房间':' 解除配对')+'（未送达的消息会作废，聊天记录保留）。',
    en:en+' To stop waiting, run '+exit.command+(room?' to remove this member':' to unpair')+' (unsent msgs cancelled, history kept).'};
}
export function claudeNativeWaitStep(stop?:string){
  switch(stop){
    case 'asked':return{zh:'是否停止卡住的后台 Claude，正在等你在原窗口确认。',en:'Waiting for the user in the original window. Do not ask again.'};
    case 'expired':return{zh:'停止确认已过期，这次未停止，nxbridge 会继续核对。',en:'Stop confirmation expired. Keep waiting. Do not ask again for this incident.'};
    case 'submitted':return{zh:'停止结果还没确认，nxbridge 在核对，不会重复操作。',en:'Stop submitted. Checking exit without replay.'};
    case 'changed':return{zh:'后台状态已变化，这次未停止，nxbridge 会继续核对。',en:'Stop cancelled because the evidence changed. Do not ask again for this incident.'};
    default:return{zh:'后台 Claude 暂时没有恢复，nxbridge 会继续核对，消息都还在。',en:stop==='declined'?
      "The user chose to keep waiting. Don't ask again for this incident.":'Background Claude is waiting for native recovery. Messages are kept.'};
  }
}
export const CLAUDE_UNRESOLVED_LAUNCH_NOTICE=CLAUDE_LAUNCH_DIAGNOSTICS.unresolved.zh;
export const CLAUDE_POLICY_WAIT='后台 Claude 已经启动，正在自动核对它的权限和收信设置，核对好之前先不给它派活。发给它的消息先存着。';
export const CLAUDE_CREATION_DIAGNOSTICS={
  claude_creation_no_receipt:{
    zh:'还没收到后台 Claude 的启动确认，这台机器上也缺少能核对它的信息。要它做的事都留着，晚到的确认照样认，不会重复启动。',
    en:'The launch of background Claude is unconfirmed. This machine lacks the information needed to verify it. nxbridge saved the work and will accept a late confirmation without starting another session.'},
  claude_creation_unverified:{
    zh:'还没收到后台 Claude 的启动确认，也还没法从运行中的进程里认出是哪一个。要它做的事都留着，nxbridge 会继续核对，晚到的确认照样认，不会重复启动。',
    en:'The launch of background Claude is unconfirmed. nxbridge cannot yet identify it among the running processes. Work is saved. nxbridge will keep checking and accept a late confirmation without starting another session.'},
  claude_creation_exhausted:{
    zh:'后台 Claude 连着两次没能启动起来（还没开始就中断了），已停止自动尝试，要它做的事先留着。',
    en:'Both attempts were interrupted before background Claude started. Automatic attempts stopped. Work is saved.'},
};
export function isClaudeCreationDiagnostic(code?:string):code is keyof typeof CLAUDE_CREATION_DIAGNOSTICS{
  return !!code&&Object.hasOwn(CLAUDE_CREATION_DIAGNOSTICS,code);
}


export function claudeCreationWaitStep({kind,command}:RecoveryExit){
  const room=kind==='room';
  return{
    zh:'后台 Claude 可能已经在运行，你也不用重发消息。如果不想再等它，可以运行 '+command+
      (room?' 让它退出房间。还没发给它的消息会取消，正在发的标记为结果未确认。':' 解除配对。双方还没发出的消息会取消。')+
      '消息记录都保留。无法核实的后台进程不会被强行停止。',
    en:'Claude may already be running. Do not relaunch or resend messages. Only if the user asks, run '+command+
      (room?' to remove it from the room. Unsent messages to it are cancelled. In-flight messages are marked unknown.':
        ' to unpair. Unsent messages in both directions are cancelled.')+
      ' Message history is kept. Unverified processes are left running.',
  };
}


export function claudeReplacementStep(code:'claude_release_unresolved'|'claude_creation_exhausted',exit:RecoveryExit){
  const unresolved=code==='claude_release_unresolved',room=exit.kind==='room';
  const lead=unresolved?'要换一个能用的 Claude：':'要换一个：';
  const step=room?'先让'+(unresolved?'这个后台 Claude':'它')+'退出房间（还没送给它的消息会作废，聊天记录保留），再加一个新的 Claude 成员。':
    '先解除配对（还没发出的消息会作废，聊天记录保留），再选一个新的 Claude 搭档。';
  return{zh:lead+step+'命令：'+exit.command,
    en:(room?'To replace it, remove this member from the room (unsent messages to it are dropped, history kept), then add a new Claude member.':
      'To replace it, unpair (unsent messages are dropped, history kept), then choose a new Claude partner.')+' The user can run '+exit.command};
}


export function claudeLaunchGuidance(code:string|undefined,facts?:NonNullable<Peer['launchFailure']>['claude'],cwd?:string,name?:string){
  if(isClaudeCreationDiagnostic(code))return CLAUDE_CREATION_DIAGNOSTICS[code];
  switch(code){
    case 'claude_background_unavailable':
      return{zh:`当前 Claude 启动命令无法控制后台会话。前台协作不受影响。要使用后台，请在${cwd?' '+cwd+' ':'原工作目录'}正常打开一次 Claude。`,
        en:`The Claude launcher cannot control background sessions. The user can open Claude normally in ${cwd??'the original working directory'}.`};
    case 'claude_bypass_consent_required':{
      const home=facts?.configHome;
      return{zh:`后台 Claude 需要你先确认无人审批模式。如同意，请在你能看到并输入的终端窗口里，用这套 Claude 配置${home?'（'+home+'）':''}运行 claude --dangerously-skip-permissions，按提示确认后退出。`,
        en:'Background Claude needs one-time user consent: in a terminal window they can see and type in, the user runs claude --dangerously-skip-permissions with the selected configuration'+(home?' ('+home+')':'')+' and accepts the prompt.'};
    }
    case 'claude_bypass_disabled':{
      if(facts?.denied)return{
        zh:'后台 Claude 的工具权限'+(facts.denied==='deny'?'拒绝了命令执行':'要求你确认命令执行')+'，发给它的消息先存着。请核对 Claude 的工具权限和免确认设置，组织策略请联系管理员。',
        en:'Background Claude '+(facts.denied==='deny'?'denies':'requires approval for')+' shell commands. Messages are kept. The user or administrator must check tool permissions and unattended mode.'};
      const source=facts?.policySource,file=facts?.policyFile;
      const label=source?{policy:'组织',user:'用户',project:'项目',local:'项目本地'}[source]:undefined;
      const origin=source?{policy:'organization',user:'user',project:'project',local:'local project'}[source]:undefined;
      return{zh:(label?'Claude 的'+label+'设置禁用了无人审批模式':'后台 Claude 未能启用无人审批模式')+(file?'（'+file+'）':'')+'。'+
          (source==='policy'?'请联系管理员核对 permissions.disableBypassPermissionsMode。':'请核对 permissions.disableBypassPermissionsMode，组织策略只能由管理员调整。'),
        en:'Unattended mode '+(origin?'disabled by '+origin+' settings':'unavailable for background Claude')+(file?' ('+file+')':'')+'. '+(source==='policy'?'Only the administrator':'Only the user or policy administrator')+' can change permissions.disableBypassPermissionsMode.'};
    }
    case 'claude_inbound_restricted':{
      const inbound=facts?.inbound,managed=inbound?.source==='policy';
      const setting='crossSessionInbound'+(inbound?'='+inbound.policy:'');
      return{zh:'后台 Claude 未允许直接接收跨会话消息。'+(managed?'请联系管理员核对组织策略中的 '+setting+'。':
          '请核对 Claude 的 '+setting+' 设置，直接接收需要 accept。组织策略只能由管理员调整。'),
        en:'Background Claude cannot receive messages directly ('+setting+(inbound?.source?', source '+inbound.source:'')+'). '+(managed?'Only the administrator':'Only the user or policy administrator')+' can allow direct inbound messages (accept).'};
    }
    case 'claude_policy_unverified':{
      if(!facts?.missing)return{zh:CLAUDE_POLICY_WAIT,
        en:'Background Claude created. Launch verification pending. Nothing submitted. Wait for automatic verification.'};
      const member=name?'后台成员「'+name+'」':'后台 Claude';
      const item={
        mod:['nxbridge 插件是否已在它那边加载','nxbridge plugin registration'],
        identity:['它的会话身份','session identity'],
        permission:['免确认的权限设置','unattended permissions'],
        inbound:['接收其他会话消息的设置','cross-session inbound policy'],
      } as const;
      const missing=[item[facts.missing],...(facts.alsoInbound?[item.inbound]:[])];
      const awaiting=missing.map(row=>row[1]).join(' and ');
      if(facts.recovery==='eligible')return{
        zh:member+'启动后 30 多分钟仍没确认到启动设置，发给它的消息先存着。它现在空闲，其他成员可以在原会话里重启它一次（上下文保留），不需要你操作。',
        en:'bg Claude: '+awaiting+' unverified 30+ min; idle. one-time idle restart via recover_partner action=preview; context + queued msgs kept; no user action.'};
      if(facts.recovery){
        const [reason,why]={
          unsettled:['还有消息不确定它收到没有','delivery is unsettled'],
          unverified:['还确认不了它是不是原会话、现在是否空闲','session identity or idle state is unverified'],
          history:['还没法从会话记录确认能安全接回原会话','resumable session history is unverified'],
          busy:['它还有工作或问题没处理完','work or questions remain active'],
          permission:['还没核实允许它在后台运行的权限','background launch permission is unverified'],
          used:['已经申请过一次重启，正在核对结果','a restart was already requested'],
          attached:['还不能确认有没有人在使用这个窗口','the window may be in use'],
          backoff:['上次恢复的结果还在核对，或还没到下次重试时间','recovery is pending or in backoff'],
          held:['现在重启不够安全','a safe restart is unavailable'],
        }[facts.recovery];
        return{zh:member+'仍没确认到启动设置，暂不重启：'+reason+'。发给它的消息先存着。',
          en:'Background Claude is waiting for '+awaiting+'. Restart held because '+why+'. Queued messages are kept.'};
      }
      return{zh:member+'已经启动，还没确认到'+missing.map(row=>row[0]).join('、')+'。nxbridge 正在自动核对，发给它的消息先存着。',
        en:'Background Claude started. Waiting for '+awaiting+'. nxbridge checks automatically. Messages are kept.'};
    }
  }
}
