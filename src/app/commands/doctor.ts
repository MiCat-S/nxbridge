import { closeSync, existsSync, fstatSync, lstatSync, openSync, readSync, statSync } from 'node:fs';
import path from 'node:path';
import {bridgeHome} from '../../shared/local-paths.js';
import {isElevated} from '../../process/permissions.js';
import {loadConfig} from '../../config/load.js';
import {DEFAULT_CONFIG} from '../../config/defaults.js';
import {hostEnabled} from '../../config/host-enabled.js';
import {runCli} from '../../process/host-command.js';
import {launchEnvironment} from '../../hosts/launch-env.js';
import { brokerCall } from '../../ipc/ipc.js';
import { configClient } from '../../hosts/codex/stdio-codex.js';
import {BridgeError,describeError} from '../../shared/errors.js';
import {degradedStages} from '../../shared/stage-diagnosis.js';
import {retryClock} from '../../integration/mcp/model-output.js';
import { inspectInstallation } from '../../install/installation.js';
import { providerRetryInfo } from '../../broker/health/turn-health.js';
import { activeRuntime, inspectRuntime } from '../../install/runtime-install.js';
import { launchDiagnostics, launchStatus, selectHostLaunch } from '../../hosts/host-launch.js';
import { loopbackProxyNames, persistentEnvironment } from '../../process/environment.js';
import { latestLaunchObservations, profileState } from '../../hosts/launch-profiles.js';
import {readJson} from '../../shared/files.js';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { resolveNodeRuntime, supportedNode } from '../../install/node-runtime.js';
import { configurationStatus } from '../../config/configuration.js';
import { probeClaudeBackground } from '../../hosts/claude/claude-capability.js';
import { platformCompatibility, versionCompatibility, TESTED_VERSIONS } from '../../install/compatibility.js';
import { installedCacheStatus } from '../../install/installation.js';
import { auditOwnedProcesses } from '../../process/process-audit.js';
import { ownedProcesses } from '../../process/owned-processes.js';
import { managedRuntimes, managedRuntimeState } from '../../hosts/managed-runtimes.js';
import { backgroundState } from '../../hosts/background-state.js';
import { inspectCodexRegistration,installedCodexNamespace } from '../../hosts/codex/codex-registration.js';
import { hookTrustMessage } from '../../hosts/codex/codex-hook-trust.js';
import { codexRestartProfilePath } from '../../hosts/codex/codex-restart-profile.js';
import { configHomeKey, configHookTrustMessage, hookRefreshIssueMessage, hookRefreshUnavailableMessage, hookRefreshUnavailableReason, isStaleUserWindows, mcpCleanupMessage, staleUserWindowsMessage, userWindowReloadText } from '../../hosts/codex/codex-hook-text.js';
import type { TargetSelector } from '../../broker/pairing/admin-target.js';
import { inspectBrokerOutageLedger,outageLedgerDiagnosticText } from '../../broker/broker-outage.js';
import {inspectAgyHost,type AgyHostDiagnostic} from '../../hosts/agy/launch.js';
import {agyPluginDirectory,agyPluginDirectoryAbsent,inspectAgyPlugin,type AgyPluginState} from '../../hosts/agy/plugin.js';
import {agyPluginInstallCommand} from '../../install/agy-plugin-files.js';
import {agyPluginIssue,type AgySyncState} from '../../install/agy-plugin-ticket.js';
import {diagnosedAgySync} from '../../install/agy-plugin-sync.js';
import type {AgySyncStatus} from '../../shared/agy-plugin-text.js';
import {prependWindowsSystem32} from '../../hosts/agy/hook-bundle.js';
import { windowsHelperStatus } from '../../process/windows/windows-hook-identity.js';
import { containedCommandStatus, executeContainedCommand } from '../../process/contained-command.js';
import { redactDiagnosticView } from '../../shared/diagnostic-redaction.js';
import { hostLabel, type PluginHost } from '../../types.js';
import type {Room,RoomMemberView} from '../../shared/room-model.js';
import { inspectLegacyBrokers, legacyBrokerView } from '../../broker/broker-legacy.js';
import { observe, previewBrokerOwner } from './broker-command.js';
import { buildDoctorVerdict } from './doctor-verdict.js';

type DoctorRoomRoster=Pick<Room,'id'|'kind'|'paused'>&{members:Pick<RoomMemberView,'member_id'|'host'|'enabled'>[]};


export function doctorRoomRoster(rooms:unknown):DoctorRoomRoster[]|undefined{
  if(!Array.isArray(rooms))return;
  return rooms.map(({id,kind,paused,members}:DoctorRoomRoster)=>({
    id,kind,paused,
    members:(members??[]).map(({member_id,host,enabled})=>({member_id,host,enabled})),
  }));
}


export function doctorGeminiInUse(config:ReturnType<typeof loadConfig>,rooms:DoctorRoomRoster[]|undefined):boolean|undefined{
  if(!hostEnabled(config,'agy'))return false;
  const source=config.partnerProfiles?.agy?.source;
  if(config.enabledHosts?.agy===true||config.agyBinary||config.agyCommand?.length||config.agyArgs?.length||Object.keys(config.agyEnv??{}).length||source&&source!=='recommended')return true;
  return rooms?.some(room=>room.members.some(member=>member.host==='agy'&&member.enabled!==false));
}
type GeminiDiagnostic=AgyHostDiagnostic&{enabled:boolean;installed?:false;plugin?:AgyPluginState|'unverified';pluginDirectoryAbsent?:true;
  pluginIssue?:ReturnType<typeof agyPluginIssue>;pluginInstall?:string;pluginVerified?:boolean;pluginSync?:AgySyncStatus;
  login?:'signed_in'|'signed_out'|'unverified';cmdPathUnsafe?:boolean};
export async function diagnoseGeminiHost(config:ReturnType<typeof loadConfig>,home:string,cwd:string,rooms:DoctorRoomRoster[]|undefined,
  inspect:typeof inspectAgyHost=inspectAgyHost,execute=executeContainedCommand):Promise<GeminiDiagnostic>{
  const enabled=hostEnabled(config,'agy');
  if(!enabled&&!rooms)return{state:'unverified',reason:'roster_unavailable',enabled};
  const member=rooms?.some(room=>room.members.some(value=>value.host==='agy'))===true;
  const host=enabled||member?await inspect(config,home,cwd,execute):{state:'disabled' as const};

  if(host.state==='not_installed'&&host.source==='path'){
    try{
      const setup=readJson<AgySyncState&{version:number;hostHomes?:Partial<Record<PluginHost,string>>;
        claudeInstalled?:boolean;codexInstalled?:boolean}>(path.join(home,'setup-state.json'));
      if(setup.version===1&&!setup.disabled&&!setup.pendingSetup&&setup.claudeInstalled===true&&setup.codexInstalled===true&&
        setup.hostHomes?.claude&&setup.hostHomes.codex&&!setup.agyInstalled&&!setup.agyDirectory&&!setup.agySync&&
        !setup.agyPluginVerified&&!setup.agyPluginStatus)return {...host,enabled,installed:false};
    }catch{                          }
  }
  if(host.state!=='available')return {...host,enabled};
  const base=launchEnvironment('agy',config,process.env),env=prependWindowsSystem32(base);

  const [{plugin,listing},login]=await Promise.all([
    inspectAgyPlugin(host.executable,home,cwd,env,execute).catch(()=>({plugin:'unverified' as const,listing:undefined})),
    execute(host.executable,['login','--status'],{role:'agy-login',home,cwd,env,timeout:5000,maxBuffer:16*1024})
      .then(()=>'signed_in' as const,error=>error?.code===1&&!/unknown (?:flag|option)|not (?:defined|supported)/i.test(error.stderr??'')
        ?'signed_out' as const:'unverified' as const),
  ]);
  const result:GeminiDiagnostic={...host,enabled,plugin,login,...(process.platform==='win32'?{cmdPathUnsafe:env!==base}:{})};
  const directory=agyPluginDirectory(env);

  if(plugin==='unverified'&&agyPluginDirectoryAbsent(directory))result.pluginDirectoryAbsent=true;
  if(enabled&&listing&&listing!=='foreign'){
    try{
      const file=path.join(home,'setup-state.json'),setup=existsSync(file)?readJson<AgySyncState>(file):{};
      if(!setup.disabled&&!setup.pendingSetup&&(!setup.agyDirectory||path.relative(setup.agyDirectory,directory)==='')){
        result.pluginVerified=true;
        result.pluginIssue=agyPluginIssue(setup,listing);
        if((result.pluginIssue||setup.agySync)&&result.pluginIssue!=='disabled')result.pluginInstall=agyPluginInstallCommand(home);
        if(setup.agySync)result.pluginSync=diagnosedAgySync(home,setup,listing,result.pluginInstall);
      }
    }catch{                           }
  }
  return result;
}
const outageLedgerReport=(home:string)=>{
  const outageLedgerIssue=inspectBrokerOutageLedger(home);
  return outageLedgerIssue?{outageLedger:outageLedgerDiagnosticText(outageLedgerIssue),outageLedgerIssue}:{outageLedger:null};
};

export async function diagnoseCodexCapabilities(config:ReturnType<typeof loadConfig>,home:string,cwd:string):Promise<Record<string,unknown>>{


  const inventory=await runCli('codex',['plugin','list','--json','--marketplace','nxbridge-local'],{config,home}).then(raw=>{
      const value=JSON.parse(raw),plugins=Array.isArray(value)?value:value.plugins??value.installed??value.data;
      if(!Array.isArray(plugins))throw Error('Codex 插件清单不是数组');
      return plugins;
  }).catch(error=>({error:describeError(error)}));
  const client=await configClient(config,home);
  try{
    const methods:[string,unknown][]=[['config/read',{includeLayers:false,cwd}],['configRequirements/read',{}],['hooks/list',{cwds:[cwd]}],['mcpServerStatus/list',{}]];
    const reads=await Promise.allSettled(methods.map(([method,params])=>client.request(method,params,{timeout:12000})));
    const values=Object.fromEntries(reads.map((result,index)=>[methods[index]![0],result.status==='fulfilled'?result.value:{error:describeError(result.reason)}]));
    values['plugin list']=inventory;
    const features=values['config/read'].config?.features??{};
    const hooks=(values['hooks/list'].data??[]).flatMap((row:any)=>row.hooks??[]).filter((hook:any)=>hook.pluginId?.includes('nxbridge')||hook.sourcePath?.includes('nxbridge'));
    const plugins=(Array.isArray(values['plugin list'])?values['plugin list']:[]).filter((plugin:any)=>plugin.name==='nxbridge'||[plugin.id,plugin.pluginId,plugin.name].includes('nxbridge@nxbridge-local'));
    const inventoryMcp=values['mcpServerStatus/list'].data??[],mcpServer=installedCodexNamespace(home);

    const servers=inventoryMcp.filter((server:any)=>server.name===mcpServer);
    if(!servers.length&&mcpServer==='nxbridge'&&!values['config/read'].config?.mcp_servers?.claude)
      servers.push(...inventoryMcp.filter((server:any)=>server.name==='claude'&&server.tools?.nxbridge_hook));
    return{
      namespaces:{mcpServer,nonPrefixed:features.non_prefixed_mcp_tool_names??null,codeMode:features.code_mode??null,strictThirdParty:features.code_mode_only_strict_3p_tools??false},
      managedFeatures:values['configRequirements/read'].requirements?.featureRequirements??null,
      providerRetries:providerRetryInfo(values['config/read'].config),
      hooks:hooks.map((hook:any)=>({event:hook.eventName,enabled:hook.enabled,trust:hook.trustStatus,currentHash:hook.currentHash})),
      plugin:plugins.map((plugin:any)=>({name:plugin.name??'nxbridge',version:plugin.version,installPath:plugin.installPath,installed:plugin.installed,enabled:plugin.enabled,disabledReason:plugin.disabledReason})),
      mcp:servers.map((server:any)=>({name:server.name,tools:Object.keys(server.tools??{}),authStatus:server.authStatus})),
      errors:Object.fromEntries(Object.entries(values).filter(([,value])=>value.error).map(([key,value])=>[key,value.error])),
      reception:hooks.some((hook:any)=>hook.enabled&&['trusted','managed'].includes(hook.trustStatus))?'已信任的 hooks 可参与兼容取件':'主路径用 App Server；embedded hooks 需在 /hooks 完成信任',
    };
  }finally{await client.close();}
}


export async function diagnoseCurrent(selector:TargetSelector,home=bridgeHome()):Promise<Record<string,unknown>>{
  const [context,ping]=await Promise.all([
    brokerCall<{status:unknown;problems?:unknown;codex?:{configHome?:string;cwd:string};codexTargets?:{configHome?:string;cwd:string}[]}>('doctor.current',selector,{home,start:false}),
    brokerCall('ping',{}, {home,start:false}),
  ]);
  const runtime=inspectRuntime(home),current=activeRuntime(home),result:Record<string,unknown>={status:context.status,
    ...(Array.isArray(context.problems)?{problems:context.problems}:{}),
    runtime:{buildId:current?.buildId,brokerBuildId:ping.runtime?.buildId,matchesDisk:!!current?.buildId&&current.buildId===ping.runtime?.buildId,
      drift:runtime.drift,activeDirectoryDrift:runtime.activeDirectoryDrift,missingCacheFiles:runtime.missingCacheFiles},
    notice:'只读事实；只处理已核验的 nxbridge 自有原因，不改信任、用户配置或其他会话，不自动重发消息。'};
  const codexTargets=(context.codexTargets?.length?context.codexTargets:context.codex?[context.codex]:[]).filter(target=>Boolean(target.configHome));
  const readCodexHooks=async(target:{configHome?:string;cwd:string})=>{
    let client;
    try{
      const config={...loadConfig(home),codexHome:target.configHome};
      client=await configClient(config,home,selectHostLaunch('codex',config,{home,cwd:target.cwd,configHome:target.configHome}));
      const hooks=await client.request('hooks/list',{cwds:[target.cwd]},{timeout:5000});
      return (hooks.data??[]).flatMap((row:any)=>row.hooks??[]).filter((hook:any)=>hook.pluginId==='nxbridge@nxbridge-local').map((hook:any)=>({event:hook.eventName,enabled:hook.enabled,trust:hook.trustStatus}));
    }catch(error){return{error:describeError(error)};}finally{await client?.close();}
  };
  if(codexTargets.length===1){
    result.hooks=await readCodexHooks(codexTargets[0]!);
  }else if(codexTargets.length>1){
    const checked=await Promise.all(codexTargets.map(async target=>({cwd:target.cwd,configHome:target.configHome,hooks:await readCodexHooks(target)})));
    result.hooks=checked[0]!.hooks;
    result.codexHooks=checked;
  }
  result.degraded=degradedStages(ping.degraded).map((value:{stage:string;count:number;retryAt:number})=>({stage:value.stage.split(':')[0],count:value.count,retryAt:retryClock(value.retryAt)}));
  Object.assign(result,outageLedgerReport(home));
  const redacted=redactDiagnosticView(result) as Record<string,unknown>;
  redacted.verdict=buildDoctorVerdict(redacted,{current:true});
  return redacted;
}


const section=async(run:()=>unknown):Promise<unknown>=>{try{return await run();}catch(error){return{error:describeError(error)};}};

export async function probeDoctorBroker(
  home:string,
  deps:{observe?:typeof observe;inspectLegacy?:typeof inspectLegacyBrokers}={},
):Promise<unknown>{
  const observed=await (deps.observe??observe)(home);
  if(observed.state==='serving'||observed.state==='offline')return observed;
  const deadline=performance.now()+5000;
  const [legacy,ownerRecovery]=await Promise.all([
    (deps.inspectLegacy??inspectLegacyBrokers)(home,{exclude:observed.serving,deadline,resources:false}),
    observed.state==='starting'?undefined:previewBrokerOwner(home,observed,deadline),
  ]);
  return{...observed,ownerRecovery,legacy:{verified:legacy.verified.map(legacyBrokerView),unverified:legacy.unverified}};
}


export function doctorLaunchFailure(home:string,host:PluginHost,error:unknown){
  const unavailable={status:'unavailable' as const};
  if(!(error instanceof BridgeError&&error.code==='cli_missing'))return unavailable;
  try{
    const setup=readJson<{version:number;disabled?:boolean;pendingSetup?:unknown;hostHomes?:Partial<Record<PluginHost,string>>;
      claudeInstalled?:boolean;codexInstalled?:boolean;claudeMarketplace?:boolean;codexMarketplace?:boolean}>(path.join(home,'setup-state.json'));
    if(setup.version!==1||setup.disabled||setup.pendingSetup||!setup.hostHomes||host in setup.hostHomes
      ||setup[`${host}Installed`]||setup[`${host}Marketplace`])return unavailable;
    const otherHome=setup.hostHomes[host==='claude'?'codex':'claude'];
    if(typeof otherHome==='string'&&otherHome)return{...unavailable,reason:'cli_missing',installed:false};
  }catch{                         }
  return unavailable;
}

export async function diagnose(
  home=bridgeHome(),
  deps:{observe?:typeof observe;inspectLegacy?:typeof inspectLegacyBrokers}={},
):Promise<Record<string,unknown>>{
  const cwd=process.cwd();
  const [elevated,installation,runtime]=await Promise.all([section(isElevated),section(()=>inspectInstallation(home)),section(()=>inspectRuntime(home))]);
  const result:Record<string,unknown>={node:process.version,platform:process.platform,elevated,home,cwd,installation,runtime};
  let config=DEFAULT_CONFIG;
  try{config=loadConfig(home);}catch(error){result.configError=describeError(error)+'（以下检查按默认配置进行）';}
  if(process.platform==='win32')result.windowsHelper=await section(()=>({...windowsHelperStatus(home),repairCommand:'nxbridge update'}));
  result.controlProcesses=await section(()=>containedCommandStatus(home));
  Object.assign(result,outageLedgerReport(home));
  const pinned=(await section(()=>activeRuntime(home)?.node)) as string|undefined,quote=(value:string)=>"'"+value.replaceAll("'",process.platform==='win32'?"''":"'\\''")+"'";
  const nodeCheck=async(pinned:string)=>{
    const exists=existsSync(pinned);let version:string|null=null,fallback:string|null=null,error:string|null=null;
    try{if(exists)version=(await promisify(execFile)(pinned,['--version'],{encoding:'utf8',windowsHide:true,timeout:3000})).stdout.trim();else fallback=resolveNodeRuntime(pinned);}catch(value){error=describeError(value);}
    result.nodeRuntime={pinned,exists,version,supported:version?supportedNode(version):null,current:process.execPath,pathChanged:path.resolve(pinned).toLowerCase()!==path.resolve(process.execPath).toLowerCase(),fallback,error,repairCommand:`${process.platform==='win32'?'& ':''}${quote(process.execPath)} ${quote(path.join(home,'bin','nxbridge.cjs'))} update`,notice:'Node 安装目录改变后，update 会修复运行入口、命令、未被用户改动的 shell 包装和插件注册。若全局命令或 MCP 的 Node 路径已失效，先用上面的完整命令修复，再重新加载插件。'};
  }

  const node=typeof pinned==='string'?nodeCheck(pinned):undefined;
  const ownership=Promise.resolve().then(()=>ownedProcesses(home));
  const processes=section(async()=>auditOwnedProcesses(home,await ownership));
  let native:ReturnType<typeof managedRuntimes>[number]['value'][]=[];
  const runtimes=section(async()=>{
    const records=(await ownership).records;
    native=managedRuntimes(home).map(record=>record.value);
    return Promise.all(native.map(async value=>{
    const {launchEnvironment,profileSource,profileSourceDecision,...summary}=value;
    return{...summary,ownership:'本安装的启动记录',dedicatedProof:value.dedicated===true?'启动时已核验，停止前仍需重新核验':'尚未核验独占性',processState:await managedRuntimeState(home,value,records)};
  }));});
  const registration=section(()=>inspectCodexRegistration(home));
  const broker=section(()=>probeDoctorBroker(home,deps));
  await node;
  result.launches=await section(()=>launchStatus(home,config,cwd));
  result.configuration=await section(()=>configurationStatus(home));
  result.codexRegistration=await registration;
  result.pluginCaches=await section(()=>installedCacheStatus(home));
  result.processes=await processes;
  result.holderScope='持有者核验只覆盖本安装已登记的窗口和后台；未加载 nxbridge 插件或使用其他配置目录的进程不在观察范围内。';
  result.managedRuntimes=await runtimes;
  result.background=await section(()=>backgroundState(home)??null);
  const receipts=['broker','codex-app-server','claude-background','claude-child'].flatMap(role=>{
    const file=path.join(home,'run','launch-'+role+'.json');
    try{return[{role,...readJson<Record<string,unknown>>(file)}];}
    catch(error){return (error as NodeJS.ErrnoException).code==='ENOENT'?[]:[{role,error:'启动诊断记录无法读取：'+describeError(error)}];}
  });
  result.ownedEnvironment=await section(()=>{const persistent=persistentEnvironment();return{receipts,warnings:latestLaunchObservations(profileState(home)).filter(value=>native.some(runtime=>runtime.pid===value.sourcePid&&runtime.procStart===value.sourceGeneration)).flatMap(value=>loopbackProxyNames(value.env).filter(key=>value.env[key]!==persistent[key]).map(key=>({host:value.host,pid:value.sourcePid,variable:key,message:'检测到窗口使用了一个系统环境里没有设置的本地代理（来自窗口登记时的记录，不是实时读取）。如果后台会话连不上模型服务，先检查这个代理。'})))};});
  const compatibility:Partial<Record<PluginHost,ReturnType<typeof versionCompatibility>|ReturnType<typeof doctorLaunchFailure>>>={};
  const probeVersion=async(host:PluginHost)=>{
    let launch;
    try{launch=selectHostLaunch(host,config,{home});}
    catch(error){
      compatibility[host]=doctorLaunchFailure(home,host,error);
      throw error;
    }
    const version=(await runCli(host,['--version'],{launch,home})).trim(),reported=launchDiagnostics(launch).text(version);
    compatibility[host]={...versionCompatibility(host,version),reported};
    return reported;
  };
  const probes:[string,()=>Promise<unknown>][]=[
    ['codexVersion',()=>probeVersion('codex')],
    ['claudeVersion',()=>probeVersion('claude')],
    ['claudePlugin',async()=>{
      const listed=JSON.parse(await runCli('claude',['plugin','list','--json'],{config,home}));
      const plugins=Array.isArray(listed)?listed:listed.plugins??listed.installed??[];
      return plugins.filter((p:any)=>JSON.stringify([p.id,p.name]).includes('nxbridge')).map((p:any)=>({id:p.id??p.name,enabled:p.enabled,scope:p.scope,version:p.version}));
    }],
    ['bridge',async()=>{
      const [s,identity]=await Promise.all([brokerCall('status',{}, {home,start:false}),brokerCall('ping',{}, {home,start:false})]),current=activeRuntime(home);
      const rooms=doctorRoomRoster(s.rooms);

      const runtimePreviews:unknown[]=[],deadline=performance.now()+5000;
      for(const {member_id} of s.capabilities?.runtime_duplicates??[]){
        const timeout=Math.floor(deadline-performance.now());
        if(timeout<=0)break;
        const preview=await brokerCall('runtime.repair',{peer_id:member_id,apply:false},{home,start:false,mutation:false,timeout}).catch(()=>undefined);
        if(preview)runtimePreviews.push(preview);
      }
      result.managedRecovery=s.capabilities?.managedRecovery??[];
      result.retirements=s.capabilities?.retirements??[];const rawIssues=s.capabilities?.integrationIssues??s.integrationIssues??[],integrationIssues=rawIssues.map((issue:any)=>{

        if(issue.scope==='config'&&issue.code==='hooks_trust_required'&&issue.config_home)
          return{...issue,message:[configHookTrustMessage(issue.config_home,true),rawIssues.some((other:any)=>isStaleUserWindows(other)&&configHomeKey(other.config_home)===configHomeKey(issue.config_home))?undefined:userWindowReloadText(issue.user_windows??[])].filter(Boolean).join('\n')};
        if(isStaleUserWindows(issue))return{...issue,message:staleUserWindowsMessage(issue.config_home,issue.trust??'unknown',issue.user_windows,true)};
        if(issue.code==='mcp_cleanup_incomplete'&&Array.isArray(issue.processes)&&issue.processes.length)return{...issue,message:mcpCleanupMessage(issue.processes,true)};
        if(issue.code==='hooks_refresh_unavailable'&&issue.file)return{...issue,message:hookRefreshUnavailableMessage(hookRefreshUnavailableReason(issue.reason),issue.file,true,issue.archive_key)};
        if(issue.code==='hooks_refresh_pending'){
          const file=issue.refresh_wait==='profile'&&issue.peerId?codexRestartProfilePath(home,issue.peerId):undefined;
          return{...issue,...(file?{file}:{}),message:hookRefreshIssueMessage(issue,true)+(file?'\n重启记录文件 '+file:'')};
        }
        const peer=s.peers.find((peer:any)=>peer.id===issue.peerId);
        return peer&&(issue.code==='hooks_trust_required'||issue.code==='hooks_restart_required')?{...issue,message:hookTrustMessage(peer,issue.code,true)}:issue;
      });
      return{runtime:identity.runtime??null,runtimeMatchesDisk:current?.buildId&&identity.runtime?.buildId?current.buildId===identity.runtime.buildId:null,pairs:s.pairs??(s.pair?[s.pair]:[]),
        ...(rooms?{rooms}:{}),...(Array.isArray(s.problems)?{problems:s.problems}:{}),...(runtimePreviews.length?{runtimePreviews}:{}),
        peers:s.peers,endpoints:s.endpoints,capabilities:s.capabilities,degraded:s.degraded??identity.degraded??[],integrationIssues,mod_read_diagnostics:s.mod_read_diagnostics??[],communicationTips:s.communicationTips,pending:s.messages.filter((m:any)=>['accepted','unknown','held'].includes(m.state)).map((m:any)=>({id:m.id,state:m.state,error:m.error}))};
    }],
    ['codexCapabilities',()=>diagnoseCodexCapabilities(config,home,cwd)],
  ];
  const pending=probes.map(([,run])=>run());
  const background=section(()=>probeClaudeBackground(args=>runCli('claude',args,{config,home}),config));
  const checks=await Promise.allSettled(pending);
  checks.forEach((r,i)=>{result[probes[i]![0]]=r.status==='fulfilled'?r.value:{error:describeError(r.reason)};});
  const bridge=result.bridge as {rooms?:DoctorRoomRoster[]}|undefined;
  const gemini=diagnoseGeminiHost(config,home,cwd,bridge?.rooms);
  const [claudeBackground,brokerStatus,geminiHost]=await Promise.all([background,broker,gemini]);
  result.claudeBackground=claudeBackground;
  result.broker=brokerStatus;
  const events=recentBrokerEvents(home);
  if(events.length)result.recentBrokerEvents=events;
  const geminiInUse=doctorGeminiInUse(config,bridge?.rooms);
  if(geminiInUse!==undefined)result.geminiInUse=geminiInUse;
  result.geminiHost=geminiHost;
  result.compatibility={platform:platformCompatibility(),hosts:Object.fromEntries((['codex','claude'] as const).map(host=>[host,compatibility[host]??{status:'unavailable'}]))};
  result.localIpc={tokenPresent:existsSync(path.join(home,'run','token')),directoryMode:existsSync(home)&&process.platform!=='win32'?(statSync(home).mode&0o777).toString(8):null};
  result.notes=[`已验证版本：${(['codex','claude'] as const).map(host=>`${hostLabel(host)} ${TESTED_VERSIONS[host].join('、')}`).join('；')}。其他版本以能力检查与实际测试为准。`,'控制面工具列表不等同于已有线程已加载新插件；首轮工具可用性由原生集成测试验证。','Claude 会话登记本身不证明 Mod 已加载；实际工具回执与上下文观察才能提供更强证据。组织限制、项目信任和原生入站审批均沿用宿主。','unknown 表示接受情况不确定，不表示发送失败；显式窗口存在性无法核实时保持未知。'];
  const redacted=redactDiagnosticView(result) as Record<string,unknown>;
  redacted.verdict=buildDoctorVerdict(redacted);
  return redacted;
}


export function recentBrokerEvents(home:string){
  const file=path.join(home,'run','broker.log');
  const events:{type:string;at?:string;count?:number;rolledBack?:boolean}[]=[];
  try{
    if(!lstatSync(file,{throwIfNoEntry:false})?.isFile())return events;
    const fd=openSync(file,'r');
    try{
      const {size}=fstatSync(fd),start=Math.max(0,size-16384),buffer=Buffer.alloc(size-start);
      const length=readSync(fd,buffer,0,buffer.length,start);
      const lines=buffer.toString('utf8',0,length).split('\n');
      for(const line of lines.slice(start?1:0)){
        if(!line.startsWith('{'))continue;
        try{
          const {type,at,count,rolledBack}=JSON.parse(line);
          if(!['broker.seal','pump.failed','rpc.error'].includes(type))continue;
          events.push({type,...(typeof at==='string'&&/^\d{4}-\d\d-\d\dT[\d:.]+Z$/.test(at)?{at}:{}),
            ...(Number.isSafeInteger(count)?{count}:{}),...(typeof rolledBack==='boolean'?{rolledBack}:{})});
        }catch{           }
      }
    }finally{closeSync(fd);}
  }catch{                  }
  return events.slice(-8);
}
