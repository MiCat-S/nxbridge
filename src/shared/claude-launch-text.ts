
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
