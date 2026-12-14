import type {Peer} from '../types.js';


export const CLAUDE_LAUNCH_DIAGNOSTICS={
  rootEnvironment:{zh:'后台 Claude 没能启动。以 root 运行时，Claude 只在 IS_SANDBOX=1 时允许无人审批模式，而当前环境把 IS_SANDBOX 设成了其他值。要让 Claude 加入，可以去掉这个设置，或者打开一个启用 nxbridge 的 Claude 窗口，在组队或加成员时选它。',
    en:'Background Claude could not start. As root, Claude allows unattended mode only with IS_SANDBOX=1, and the current environment sets IS_SANDBOX to another value. To add Claude, remove that setting, or open a Claude window with nxbridge enabled and select it when forming or growing the room.'},
  rootUnsupported:{zh:'后台 Claude 没能启动。Claude 不允许以 root 身份在无人审批模式下运行。要让 Claude 加入，请打开一个启用 nxbridge 的 Claude 窗口，在组队或加成员时选它。也可以改用普通 Linux 用户运行 nxbridge。',
    en:'Background Claude could not start. Claude refused to run as root without approval prompts. To add Claude, open an interactive Claude window with nxbridge enabled and select it when forming or growing the room, or run nxbridge as a regular Linux user.'},
  missingHandle:{zh:'Claude 启动后台时没有返回能对上的会话编号，启动记录先留着。',
    en:'Claude did not return a matching background session ID. The launch record was kept.'},
  manualOutcomeUnknown:{zh:'上次手动审批后台的启动结果不明，未重复启动。',
    en:'The previous manual-approval background launch outcome is unknown. No duplicate was started.'},
  manualReplacementUnverified:{zh:'还没确认原来的后台已经退出、新的后台已经启动，所以先没恢复原会话。',
    en:'The original background exit and replacement start remain unverified. The original session was not resumed.'},
  manualCopyPending:{zh:'新开的后台还没确认身份，所以先没恢复原会话。',
    en:'The new background session identity remains unverified. The original session was not resumed.'},
  identityUnverified:{zh:'还没确认后台 Claude 的会话身份。',
    en:'The background Claude session identity is still unverified.'},
  pending:{zh:'上次启动后台 Claude 的结果还在核对，核对完之前不会重复启动。',
    en:'Previous background Claude launch is still being verified; no duplicate start until then.'},
  unresolved:{zh:'上次启动后台 Claude 的结果一直没能确认。为免同一会话同时跑两份，nxbridge 不再自动重试，原来的记录保留。',
    en:'The previous background Claude launch outcome is still unverified. nxbridge kept the record and stopped automatic retries to avoid a second copy.'},
};
export function claudeRootDiagnostic(code?:string){
  if(code==='claude_bypass_root_env')return CLAUDE_LAUNCH_DIAGNOSTICS.rootEnvironment;
  if(code==='claude_bypass_root_unsupported')return CLAUDE_LAUNCH_DIAGNOSTICS.rootUnsupported;
}
export const CLAUDE_UNRESOLVED_LAUNCH_NOTICE=CLAUDE_LAUNCH_DIAGNOSTICS.unresolved.zh;


export function claudeLaunchGuidance(code:string|undefined,facts?:NonNullable<Peer['launchFailure']>['claude'],cwd?:string){
  switch(code){
    case 'claude_background_unavailable':
      return{zh:`当前 Claude 启动命令无法控制后台会话。前台协作不受影响。要使用后台，请在${cwd?' '+cwd+' ':'原工作目录'}正常打开一次 Claude。`,
        en:`The Claude launcher cannot control background sessions. The user can open Claude normally in ${cwd??'the original working directory'}.`};
    case 'claude_bypass_consent_required':{
      const home=facts?.configHome;
      return{zh:`后台 Claude 需要你先确认无人审批模式。如同意，请在独立终端使用这套 Claude 配置${home?'（'+home+'）':''}运行 claude --dangerously-skip-permissions，按提示确认后退出。`,
        en:'Background Claude needs one-time consent. Only the user may run claude --dangerously-skip-permissions with the selected configuration'+(home?' ('+home+')':'')+' and accept the prompt.'};
    }
    case 'claude_bypass_disabled':{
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
    case 'claude_policy_unverified':
      return{zh:'后台 Claude 已创建，权限和收信策略还没核实。任务未提交，等待自动核验。',
        en:'Background Claude created. Permission and inbound policy verification pending. Nothing submitted. Wait for automatic verification.'};
  }
}
