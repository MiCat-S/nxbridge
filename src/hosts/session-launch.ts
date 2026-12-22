import path from 'node:path';
import { globSync, openSync, readSync, closeSync, statSync, realpathSync } from 'node:fs';
import { selectHostLaunch, matchesLaunchExecutable, launchSource, launchStatus, launchMetadata, launchDiagnostics, launchEnvironmentProfile, type HostLaunch, type HostLaunchOptions } from './host-launch.js';
import { restoreLogin, latestLaunchObservations, launchProfileSource, launchSourceObservations, profileHomeExplicit, profileState, sameLaunchProfileSource, sameProfileLogin, sameProfileChannel, type LaunchProfile } from './launch-profiles.js';
import { profileVersionSupported } from './host-version.js';
import { readSessionProfile, sessionFile } from './codex/codex-session-profile.js';
import {bridgeHome} from '../shared/local-paths.js';
import {runCli} from '../process/host-command.js';
import {sameDirectory} from '../shared/files.js';
import {BridgeError} from '../shared/errors.js';
import {type BridgeConfig,type Host} from '../types.js';
import { deterministicEntryFailure } from './launch-failure.js';
import { timeCodexRestart } from './codex/codex-restart-timing.js';
import { checkConfiguredHome,launchSelectionFailure } from './launch-entry-error.js';
import { LaunchEntryError } from '../shared/launch-entry.js';
import {HOST_METADATA} from '../shared/host-metadata.js';

export interface LaunchCandidate {executable:string;version?:string;source:string;reason?:string;code?:string}
const failureText:Record<string,string>={launch_version_unreadable:'启动程序没有输出可比较的原生版本',launch_image_ambiguous:'同一版本有多份程序，报出的版本或架构不一致',launch_profile_missing:'程序或配置目录已不存在',launch_command_missing:'找不到配置的启动命令',launch_command_invalid:'启动命令格式无效',session_not_found:'找不到原会话历史',rollout_not_found:'找不到原会话历史',invalid_config:'原生配置无法解析',timeout:'版本核验超时',host_control_timeout:'入口正在执行其他控制命令',ENOENT:'找不到程序或原会话文件',EACCES:'当前账户无权读取或运行入口',EPERM:'当前账户无权读取或运行入口'};
const versions=new Map<string,Promise<string>>();
export function executableStamp(file:string):unknown[]{
  try{const stat=statSync(file);return[file,realpathSync(file),stat.size,stat.mtimeMs];}catch{return[file,'missing'];}
}

export function launchPrefixFiles(prefix:readonly string[],cwd:string):string[]{
  return prefix.filter(value=>!value.startsWith('-')&&(path.isAbsolute(value)||/^(?:\.\.?[\\/])|\.[cm]?js$/i.test(value)))
    .map(value=>path.isAbsolute(value)?value:path.resolve(cwd,value));
}
export function sessionEvidenceFile(host:Host,home:string,id:string):string|undefined{
  if(host==='codex')return sessionFile(home,id);
  if(!/^[\w-]+$/.test(id))return;
  try{const file=globSync('projects/**/'+id+'.jsonl',{cwd:home})[0];return file?path.join(home,file):undefined;}catch{return;}
}

export async function sessionWriterVersion(host:Host,home:string,id:string):Promise<string|undefined>{
  if(host==='codex')return(await readSessionProfile(sessionFile(home,id),id)).meta.cli_version;
  if(!/^[\w-]+$/.test(id))return;
  const file=sessionEvidenceFile(host,home,id);if(!file)return;
  let fd:number|undefined;
  try{fd=openSync(file,'r');const bytes=Buffer.alloc(65536),size=readSync(fd,bytes,0,bytes.length,0);for(const line of bytes.toString('utf8',0,size).split('\n').slice(0,-1))try{const row=JSON.parse(line);if(row.sessionId===id&&typeof row.version==='string'&&/^\d+\.\d+\.\d+/.test(row.version))return row.version;}catch{                  }}
  finally{if(fd!==undefined)closeSync(fd);}
}
async function versionOf(launch:HostLaunch):Promise<string>{
  const key=JSON.stringify([launch.host,launch.executable,launch.configHome,launch.configHomeExplicit,launch.envKeys?.map(name=>[name,launch.env[name]]),
    executableStamp(launch.executable.command),...launchPrefixFiles(launch.executable.prefix,launch.cwd).map(executableStamp)]);
  let work=versions.get(key);if(!work){work=runCli(launch.host,['--version'],{launch,timeout:8000}).then(value=>value.trim());versions.set(key,work);void work.catch(()=>versions.delete(key));if(versions.size>128)versions.delete(versions.keys().next().value!);}return work;
}

export async function selectNewSessionLaunch(host:Host,config:BridgeConfig,options:HostLaunchOptions={},probe=versionOf):Promise<HostLaunch>{
  const state=profileState(options.home??bridgeHome()),initial=selectHostLaunch(host,config,options,state);
  const login=initial.profile;
  if(host!=='codex'||!login||options.sessionId||options.executable||options.profileId||options.profileSource||initial.method==='paired-profile')return initial;

  const records=[login,...state.profiles.filter(record=>record!==login&&!record.kind&&!record.owned&&sameProfileLogin(record,login)&&sameProfileChannel(record,login))];
  const candidates:HostLaunch[]=[],seen=new Set<string>();
  for(const record of records)try{const launch=selectHostLaunch(host,config,{...options,record,configHome:initial.configHome},state),key=JSON.stringify(launch.executable);if(!seen.has(key)){seen.add(key);candidates.push(launch);}}catch{                                }
  if(!candidates.length)return initial;
  const verified=await Promise.allSettled(candidates.map(async launch=>{const version=await probe(launch);if(!profileVersionSupported(version,version))throw new BridgeError('launch_probe_unavailable','入口没有返回可比较的原生版本。');return{...launch,version};}));
  let chosen:HostLaunch|undefined;
  for(const value of verified)if(value.status==='fulfilled'&&(!chosen||profileVersionSupported(value.value.version,chosen.version??'')&&!profileVersionSupported(chosen.version??'',value.value.version)))chosen=value.value;
  if(!chosen){
    initial.notes.push('同一配置目录内的入口没有返回可比较的版本，沿用已选定的 Codex 程序和环境。');
    return initial;
  }
  chosen.notes.unshift(...initial.notes);
  chosen.selectionReason='同一登录和安装渠道中按启动前重新核验的版本选择较新入口：'+launchSource(chosen.executable.command,chosen.profile?.kind)+'（'+launchDiagnostics(chosen).text(chosen.version!)+'）；配置目录 '+chosen.configHome+'。';
  return chosen;
}
export async function verifiedLaunchStatus(home:string,config:BridgeConfig,cwd=process.cwd()){
  const status=launchStatus(home,config,cwd);
  try{status.selections.codex=launchMetadata(await selectNewSessionLaunch('codex',config,{home,cwd}));}catch(error){status.selections.codex=launchSelectionFailure(error);}
  return status;
}

function sessionLaunchCandidates(host:'codex'|'claude',config:BridgeConfig,options:HostLaunchOptions,reserved?:HostLaunch){
  const home=options.home??bridgeHome(),state=profileState(home);
  const restored=restoreLogin(state,host,options),{source}=restored;
  const records=[...latestLaunchObservations(state),...state.profiles].filter(restored.matches);
  const bound=options.profileId?records.find(value=>value.id===options.profileId):undefined;
  const login=source??bound??records.find(value=>value.sourceSession===options.sessionId);
  const originalHome=options.configHome??login?.configHome,configHomeExplicit=restored.explicit??(login?profileHomeExplicit(login):undefined);
  const all=login?records.filter(value=>sameProfileLogin(value,login)):records;
  const {binaryKey,commandKey,homeKey}=HOST_METADATA[host];
  const pinned=!!(config[commandKey]||config[binaryKey]),exact=all.filter(value=>value.sourceSession===options.sessionId);
  const matches=(record:LaunchProfile)=>!options.executable||matchesLaunchExecutable(record,options.executable,options.profileId);
  const preferred=source&&matches(source)?{record:source,executable:options.executable,source:'原启动证明'}:undefined;
  const boundEntry=bound&&matches(bound)&&all.includes(bound)?bound:undefined;

  const candidates:{record?:LaunchProfile;executable?:string;source:string}[]=reserved?[{source:'已预约的启动入口'}]:pinned?[{source:'显式配置'}]:[
    ...(preferred?[preferred]:[]),
    ...(options.executable?[{record:boundEntry??exact.find(matches),executable:options.executable,source:'原启动证明'}]:[]),
    ...exact.filter(matches).sort((a,b)=>b.capturedAt-a.capturedAt).map(record=>({record,source:record.kind==='daemon'?'本会话 daemon':record.kind==='managed'?'本会话托管后台':'本会话窗口'})),
    ...(!options.executable&&!exact.length?(boundEntry?[boundEntry]:all.filter(value=>!value.kind&&!value.owned)).sort((a,b)=>Number(sameDirectory(b.cwd,options.cwd??process.cwd()))-Number(sameDirectory(a.cwd,options.cwd??process.cwd()))||b.capturedAt-a.capturedAt).map(record=>({record,source:'同配置目录的兼容记录'})):[])
  ];

  if(!candidates.length&&!originalHome)candidates.push({source:'默认启动入口'});
  if(!candidates.length&&config[homeKey])checkConfiguredHome(host,home,config,config[homeKey]);
  const seen=new Set<string>();
  type Candidate=typeof candidates[number];
  function resolve({record,executable}:Candidate){
    const launch=reserved??selectHostLaunch(host,config,{...options,configHome:originalHome,configHomeExplicit:configHomeExplicit??(record&&profileHomeExplicit(record)),
      record,profileId:record?.id??options.profileId,unobserved:!record,executable:executable??record?.exe},state);
    const key=JSON.stringify([launch.executable,source?launchEnvironmentProfile(launch)?.id:record?.id]);
    if(seen.has(key))return;
    seen.add(key);
    return launch;
  }
  function failure(error:unknown,candidate:Candidate,launch?:HostLaunch){
    const code=(error as {code?:string})?.code;
    if(code==='original_home_changed'||code==='launch_provenance_missing'||code&&/^(?:session_|rollout_|resume_)/.test(code))throw error;
    if(error instanceof LaunchEntryError)throw error;

    const stop=source&&(candidate===preferred||launch&&launchEnvironmentProfile(launch)===source)&&!deterministicEntryFailure(code);
    return{code,stop};
  }
  return{candidates,resolve,failure,state,source,originalHome,pinned};
}


export function sessionLaunchEntry(host:'codex'|'claude',config:BridgeConfig,options:HostLaunchOptions & {sessionId:string},check:(launch:HostLaunch)=>void):HostLaunch|undefined{
  if(!options.sessionId)return;
  const {candidates,resolve,failure}=sessionLaunchCandidates(host,config,options);
  for(const candidate of candidates){
    let launch:HostLaunch|undefined;
    try{
      launch=resolve(candidate);
      if(!launch)continue;
      check(launch);
      return launch;
    }catch(error){
      if(failure(error,candidate,launch).stop)break;
    }
  }
}

export async function selectSessionLaunch(host:Host,config:BridgeConfig,options:HostLaunchOptions={},dependencies:{version?:(launch:HostLaunch)=>Promise<string>;writer?:string;reserved?:HostLaunch}={}):Promise<HostLaunch>{
  if(host==='agy')throw new BridgeError('room_host_required','AGY 使用房间 ACP 连接，不采用双人配对的恢复入口。');
  if(!options.sessionId)return dependencies.reserved??selectNewSessionLaunch(host,config,options,dependencies.version??versionOf);
  const {candidates,resolve,failure,state,source,originalHome,pinned}=sessionLaunchCandidates(host,config,options,dependencies.reserved);
  const {binaryKey,commandKey,homeKey}=HOST_METADATA[host];
  const checked:LaunchCandidate[]=[];
  let writer=dependencies.writer;
  for(const candidate of candidates){
    let launch:HostLaunch|undefined;
    try{
      launch=resolve(candidate);
      if(!launch)continue;
      const environmentProfile=launchEnvironmentProfile(launch);
      writer??=await timeCodexRestart('launch_writer_version',()=>sessionWriterVersion(host,originalHome??config[homeKey]??launch!.configHome,options.sessionId!));
      const version=await timeCodexRestart('launch_binary_version',()=>(dependencies.version??versionOf)(launch!));
      if(source&&launch.method!=='pin'&&launch.method!=='command'&&!profileVersionSupported(version,version))
        throw new BridgeError('launch_version_unreadable','已知启动来源的程序未提供可比较的原生版本。');
      const displayVersion=launchDiagnostics(launch).text(version),entry:LaunchCandidate={executable:launch.executable.command,version:displayVersion,source:candidate.source};checked.push(entry);
      if(writer&&!profileVersionSupported(version,writer)){
        if(host==='claude'&&pinned)launch.notes.push('用户显式指定的 Claude '+displayVersion+' 早于会话写入版本 '+writer+'；继续使用指定入口，由原生恢复检查兼容性。');
        else{
          entry.reason='早于会话写入版本 '+writer;entry.code='profile_version_unsupported';
          continue;
        }
      }
      launch.version=version;
      if(launch.method!=='pin'&&launch.method!=='command'){
        const chosen=launchProfileSource(environmentProfile);
        if(options.profileSource&&!sameLaunchProfileSource(options.profileSource,chosen))launch.profileSourceDecision='fallback';
        else if(!options.profileSource&&options.profileId&&launch.profile?.id===options.profileId&&[...launchSourceObservations(state),...state.profiles].some(record=>
          record.id===options.profileId&&environmentProfile&&sameProfileLogin(record,environmentProfile)
          &&!sameLaunchProfileSource(launchProfileSource(record),chosen)&&matchesLaunchExecutable(record,launch!.executable.command,options.profileId)))
          launch.profileSourceDecision='legacy_ambiguous';
      }
      if(candidate.source==='同配置目录的兼容记录')launch.notes.push('原会话没有独立启动记录，使用同配置目录中已核验兼容的 '+entry.executable+'（'+displayVersion+'）。');
      return launch;
    }catch(error){
      const {code,stop}=failure(error,candidate,launch);
      checked.push({executable:launch?.executable.command??candidate.executable??candidate.record?.exe??'显式配置',source:candidate.source,reason:code&&failureText[code]||'版本或入口无法核验',...(code?{code}:{})});
      if(stop)break;
    }
  }

  const code=!checked.length?'launch_provenance_missing':checked.some(value=>!deterministicEntryFailure(value.code))?'launch_probe_unavailable':checked.some(value=>value.code==='launch_image_ambiguous')?'launch_image_ambiguous':checked.some(value=>value.version)?'profile_version_unsupported':checked.some(value=>value.code==='launch_version_unreadable')?'launch_version_unreadable':'launch_profile_missing';
  const detail=checked.length?checked.map(value=>value.executable+'（'+(value.version??'版本未知')+'）：'+value.reason).join('；'):'此会话尚未留下可核验的程序来源';
  const pins=[...(config[commandKey]?['command']:[]),...(config[binaryKey]?['binary']:[])];
  const configHome=originalHome??config[homeKey]??'<原配置目录>';
  const repair=pins.length?`先取消固定入口：${pins.map(key=>'nxbridge config unset hosts.'+host+'.'+key).join('；')}；或者把它改成支持原会话版本的程序完整路径。`:`运行 nxbridge config set hosts.${host}.binary <程序完整路径>，指定原安装渠道里能用的 ${HOST_METADATA[host].label}（配置目录仍用 ${configHome}）；也可以在 ${options.cwd??process.cwd()} 里用平时的方式按会话 ID ${options.sessionId} 打开它，nxbridge 会记下新的程序。`;
  throw Object.assign(new BridgeError(code,`无法恢复原 ${HOST_METADATA[host].label} 会话${writer?'（写入版本 '+writer+'）':''}。检查过：${detail}。${repair}原消息已保留；${code==='launch_probe_unavailable'?'临时的核验失败会按退避自动重试。':'入口或配置一变就会重新核验。'}`),{launchCandidates:checked});
}
