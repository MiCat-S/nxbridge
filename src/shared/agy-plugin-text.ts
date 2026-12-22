import {applyStatusVisibility,QUIET_MS,statusAge} from './status-visibility.js';

export type AgyPluginIssue='removed'|'disabled'|'missing'|'checkPlugin'|'incomplete'|'unlisted';
export type AgyInstallFailure='timeout'|'cli'|'probe'|'incomplete';

export interface AgySyncStatus {
  since?:number;userStep?:'checkPlugin';plugin?:Exclude<AgyPluginIssue,'checkPlugin'>;repair?:string;
  failures?:number;failure?:AgyInstallFailure;exhausted?:boolean;denied?:string;
}


export function agySyncProblem(sync:AgySyncStatus|undefined,now=Date.now()){
  if(!sync)return;
  const {since,userStep,plugin,repair}=sync;
  const owner='user' as const;
  if(userStep==='checkPlugin')return {owner,code:'agy_plugin_sync_check',...agyPluginText(userStep,repair)};
  if(sync.denied)return {owner,code:'agy_plugin_sync_denied',...agyPluginAccessText(sync.denied)};
  if(sync.exhausted)return {owner,code:'agy_plugin_sync_manual',...agyPluginText('missing',repair,sync.failures,sync.failure)};
  if(plugin==='removed'||plugin==='disabled')return {owner:'auto' as const,code:'agy_plugin_sync_'+plugin,...agyPluginText(plugin,repair)};
  if(since===undefined||!Number.isFinite(since))return;
  const age=statusAge(now-since);
  const copy=sync.failures?{
    zh:`Gemini 的 nxbridge 插件这次没装上，稍后会自动再试（已试 ${sync.failures} 次），不用你操作。`,
    en:`The Gemini plugin installation will retry automatically after ${sync.failures} failed attempt(s). No action needed.`}
  :plugin==='incomplete'?{
    zh:`Gemini 的 nxbridge 插件还没装完整，正在自动补装（已等 ${age.zh}），不用你操作。`,
    en:`The Gemini plugin is incomplete. Repair is automatic (waiting ${age.en}). No action needed.`}

  :now-since<QUIET_MS?{
    zh:'Gemini 的 nxbridge 插件新版已准备好，会自动装上。消息照常送达，不用操作。',
    en:'The new Gemini plugin is ready and will install automatically. Message delivery continues.'}
  :{zh:`Gemini 的 nxbridge 插件新版还没装上（已等 ${age.zh}），可能是插件文件夹正被使用，或暂时用不了 Antigravity CLI。nxbridge 会自动重试，消息照常送达。如果你开着 Antigravity CLI 窗口，方便时关掉可能有帮助。`,
    en:`The new Gemini plugin is not installed yet (waited ${age.en}). Its folder may be in use, or Antigravity CLI may be unavailable for now. nxbridge will retry automatically; message delivery continues. If you have Antigravity CLI windows open, closing them when convenient may help.`};
  return applyStatusVisibility({owner:'auto' as const,code:'agy_plugin_sync_pending',...copy,since},{since,hasTimeText:true},now);
}

export function agyPluginAccessText(directory:string){
  const target=directory.replace(/[\x00-\x1f\x7f]/g,' ');
  const fence='`'.repeat(1+Math.max(0,...(target.match(/`+/g)??[]).map(s=>s.length)));
  const quoted=fence+target+fence;
  return {
    zh:'没有权限改动 '+quoted+'，Gemini 的 nxbridge 插件没法更新。去掉这个文件夹的只读或权限限制后会自动重试。',
    en:'Access to '+quoted+' was denied. The Gemini plugin update will retry automatically after the folder permissions allow changes.',
  };
}


export function agyPluginText(kind:AgyPluginIssue,command?:string,attempts?:number,failure?:AgyInstallFailure){
  const ps=process.platform==='win32'&&command?.startsWith("agy plugin install '");
  const fence='`'.repeat(1+Math.max(0,...(command?.match(/`+/g)??[]).map(s=>s.length)));
  const quoted=fence+command+fence;
  const run=(ps?'在 PowerShell 中':'')+'运行 '+quoted+'。';
  const prepare='需要安装时，先运行 `nxbridge setup` 准备插件，再按安装结果里的提示操作。';
  const install=command?'需要的话'+run:prepare;
  const runEn='run '+quoted+(ps?' in PowerShell':'')+'.';
  const reinstall=command?' To install it, '+runEn:
    ' Run `nxbridge setup` to prepare the plugin, then follow the installation instructions.';
  if(attempts){
    const reason=failure==='timeout'?['安装超时','The installation timed out.']
      :failure==='cli'?['Antigravity CLI 返回错误','Antigravity CLI returned an error.']
      :failure==='probe'?['无法核实能否移动插件目录','Could not check whether the plugin directory can be moved.']
      :failure==='incomplete'?['未能写入完整插件','Some plugin files are missing or out of date.']:undefined;
    return {
      zh:'Gemini 的 nxbridge 插件自动安装试了 '+attempts+' 次都没成功'+(reason?'（'+reason[0]+'）':'')+'。'+install,
      en:'Automatic installation of the Gemini plugin failed '+attempts+' times.'+(reason?' '+reason[1]:'')+reinstall,
    };
  }
  switch(kind){
    case 'removed':return{
      zh:'Gemini 的 nxbridge 插件之前被你卸载了，这次没有重装。后台 Gemini 照常能用，但你自己打开的 Gemini 窗口用不了 nxbridge，后台 Gemini 也转不到前台窗口。'+install,
      en:'The Gemini plugin was previously uninstalled and was left uninstalled. Background Gemini still works, but user-opened Gemini windows and foreground handoff are unavailable.'+reinstall,
    };
    case 'disabled':return{
      zh:'Gemini 的 nxbridge 插件被你停用了：nxbridge 不会在后台启动 Gemini，你自己打开的 Gemini 窗口也用不了 nxbridge。需要的话运行 `agy plugin enable nxbridge`。',
      en:'The Gemini plugin is disabled. nxbridge will not launch background Gemini or connect to user-opened Gemini windows. To enable it, run `agy plugin enable nxbridge`.',
    };
    case 'missing':return{
      zh:'缺少 Gemini 的 nxbridge 插件，前台窗口和后台转前台暂时用不了。'+install,
      en:'The nxbridge plugin is missing in Gemini. Foreground windows and handoff from background to foreground are unavailable.'+reinstall,
    };
    case 'incomplete':case 'unlisted':{
      return{
        zh:'Gemini 的 nxbridge 插件没装好：后台 Gemini 照常能用，但你自己打开的 Gemini 窗口收不到消息，后台 Gemini 也转不到前台窗口。'+
          install,
        en:'The nxbridge plugin in Gemini is incomplete. Background Gemini still works, but windows you open cannot receive messages and background sessions cannot move to a foreground window.'+
          reinstall,
      };
    }
    case 'checkPlugin':return{
      zh:'上次安装 Gemini 的 nxbridge 插件没能确认装上；为免覆盖你可能做过的卸载，这次没有自动重装。'+install,
      en:'The last Gemini plugin installation could not be confirmed. nxbridge did not reinstall it automatically because you may have uninstalled it.'+reinstall,
    };
  }
}
