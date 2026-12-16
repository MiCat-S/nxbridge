import path from 'node:path';
import { existsSync, readFileSync } from 'node:fs';
import { parse as parseToml } from 'smol-toml';
import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import {atomicJson,sameDirectory} from '../shared/files.js';
import {bridgeHome} from '../shared/local-paths.js';
import {HOST_METADATA} from '../shared/host-metadata.js';
import {resolveCli,runCli,type Executable} from '../process/host-command.js';
import {checkConfiguredHome,configuredEntry,launchSelectionFailure} from './launch-entry-error.js';
import { restoreLogin, latestLaunchObservations, launchProfiles, profileAvailability, profileHomeExplicit, profileMetadata, profileState, sameLiteralPath, sameProfileLogin, type LaunchProfile, type LaunchProfileAffinity, type LaunchProfileDecision, type ProfileState, type UserProfileChoice } from './launch-profiles.js';
import { cleanInstanceEnvironment, foregroundEnvironment, environmentValue, configHomeFor, defaultConfigHomeFor, neutralEnvironment, referencedAuthEnvironment, type EnvironmentReport } from '../process/environment.js';
import {BridgeError} from '../shared/errors.js';
import {type BridgeConfig,type Host} from '../types.js';
import { commandDiagnostics } from '../shared/diagnostic-redaction.js';
import {claudeBackground} from './claude/claude-capability.js';
import { claudeLaunchPrerequisite, claudeProjectTrust } from './claude/claude-autonomy.js';
import { processOwnershipEnvironment } from '../process/owned-processes.js';
import { classifyHostChannel, desktopHostImages, isClaudeNpmEntry, relaunchHostImage, verifyHostImage } from './host-image.js';
import { launchEnvironment } from './launch-env.js';
import { codexPackageEnvironment } from './codex/codex-package.js';
import { profileVersionSupported } from './host-version.js';
import { claudeLaunchArgs } from '../broker/profiles/profile-arguments.js';

export interface HostLaunch {
  host:Host;executable:Executable;configHome:string;configHomeExplicit?:boolean;cwd:string;env:NodeJS.ProcessEnv;envKeys?:string[];

  sessionArgs?:string[];
  method:'command'|'pin'|'paired-profile'|'profile'|'daemon'|'fallback';notes:string[];profile?:LaunchProfile;environmentProfile?:LaunchProfile;
  environment:EnvironmentReport;updatedFrom?:string;version?:string;selectionReason?:string;explicitExecutable?:boolean;profileSourceDecision?:LaunchProfileDecision;
}
export interface HostLaunchOptions extends LaunchProfileAffinity {cwd?:string;home?:string;baseline?:NodeJS.ProcessEnv;current?:NodeJS.ProcessEnv;sessionId?:string;configHome?:string;requesterSession?:string;foreground?:boolean;record?:LaunchProfile;unobserved?:boolean}
export const launchEnvironmentProfile=(launch:HostLaunch)=>launch.environmentProfile??launch.profile;
const pluginMetadata=(host:Host)=>{
  if(host==='agy')throw new BridgeError('room_host_required','AGY 使用房间 ACP 连接，不采用双人配对的启动入口。');
  return HOST_METADATA[host];
};
export const homeKey=(host:Host)=>pluginMetadata(host).homeKey;
export const commandKey=(host:Host)=>pluginMetadata(host).commandKey;
export const sameHostImage=(first:string,second:string,host:Host)=>sameDirectory(first,second)||sameDirectory(relaunchHostImage(first,host),relaunchHostImage(second,host));

const recordedInterpreter=(profile:LaunchProfile,executable:string,profileId?:string)=>profile.host==='claude'&&!profile.owned&&!profile.kind&&
  !!profileId&&profile.id===profileId&&isClaudeNpmEntry(profile.exe)&&sameLiteralPath(executable,process.execPath);
export const matchesLaunchExecutable=(profile:LaunchProfile,executable:string,profileId?:string)=>
  recordedInterpreter(profile,executable,profileId)||sameHostImage(profile.exe,executable,profile.host);
function missingLaunch(host:Host,kind:'exe'|'home'|'cwd',value:string):BridgeError{
  const pin=`在独立终端运行 nxbridge config set hosts.${host}.binary <程序完整路径>`;
  return new BridgeError('launch_profile_missing',kind==='exe'?`记录的 ${HOST_METADATA[host].label} 程序已不存在：${value}，同一安装渠道里也没找到可用的新版本。重新安装或更新这个 ${HOST_METADATA[host].label} 后会自动重试；要改用别的程序，${pin}。`:kind==='home'?`记录的 ${HOST_METADATA[host].label} 配置目录已不存在：${value}。原会话的历史和设置都在这个目录里，不能换到别的目录接着跑；把它恢复到原位置后会自动重试。`:`原会话的项目目录已不存在：${value}。把目录恢复到原位置后会自动重试；不再需要这个会话的话，可以让它退出，换一个新成员。`);
}

function missingRecordedHome(host:Host,recordedHome:string,records:LaunchProfile[]):BridgeError{
  const homes=[...new Set(records.filter(value=>value.host===host).map(value=>value.configHome))];
  const otherHomes=homes.some(value=>!sameDirectory(value,recordedHome)&&existsSync(value));
  const remedy=`把目录恢复到原位置，或者正常打开一次 ${HOST_METADATA[host].label}，nxbridge 会记下新的配置目录。也可以在独立终端运行 nxbridge config set hosts.${host}.home <配置目录> 指定。`;
  const message=otherHomes?`之前用的 ${HOST_METADATA[host].label} 配置目录已不存在：${recordedHome}。其他配置目录里也有记录，但没有自动换过去，免得用错账号或设置。${remedy}`:`之前记录的 ${HOST_METADATA[host].label} 配置目录都已不存在（${homes.join('、')}），没有自动改用默认目录，免得用错账号或设置。${remedy}`;
  return Object.assign(new BridgeError('launch_profile_missing',message),{missingHome:recordedHome});
}


function fillAuthentication(host:Host,config:BridgeConfig,home:string,env:NodeJS.ProcessEnv,base:NodeJS.ProcessEnv,current:NodeJS.ProcessEnv):void{
  const available={...current,...base},auth=referencedAuthEnvironment(host,home,available);
  const token=host==='codex'?config.codexAuthTokenEnv:undefined;
  if(token)auth[token]=environmentValue(base,token)??environmentValue(current,token);
  for(const [key,value] of Object.entries(auth))if(value!==undefined&&environmentValue(env,key)===undefined)env[key]=value;
}


export const codexTerminalVariables=['TERM_PROGRAM','TERM_PROGRAM_VERSION','GHOSTTY_RESOURCES_DIR','WEZTERM_VERSION','ITERM_SESSION_ID','ITERM_PROFILE','ITERM_PROFILE_NAME','KITTY_WINDOW_ID','ALACRITTY_SOCKET','KONSOLE_VERSION','GNOME_TERMINAL_SCREEN','VTE_VERSION','WT_SESSION','TERM','TMUX','TMUX_PANE','ZELLIJ','ZELLIJ_SESSION_NAME'] as const;
const terminalNames=new Set<string>(codexTerminalVariables);
const environmentKey=(key:string)=>process.platform==='win32'?key.toUpperCase():key;

export function selectHostLaunch(host:Host,config:BridgeConfig,options:HostLaunchOptions={},state?:ProfileState):HostLaunch{
  return selectFromProfiles(launchProfiles(options.home??bridgeHome(),host,state),config,options);
}

export function selectFromProfiles(profiles:ReturnType<typeof launchProfiles>,config:BridgeConfig,options:Omit<HostLaunchOptions,'home'>):HostLaunch{
  const {home,host,state,observations,choose}=profiles;
  if(host==='agy')throw new BridgeError('room_host_required','AGY 使用房间 ACP 连接，不采用双人配对的启动入口。');
  const cwd=path.resolve(options.cwd??process.cwd()),current=options.current??process.env,live=options.foreground?foregroundEnvironment(current):undefined;
  const metadata=HOST_METADATA[host],command=config[metadata.commandKey],binary=config[metadata.binaryKey],pinHome=config[metadata.homeKey];
  const explicitExecutable=!!(command||binary);
  const restoring=!!(options.sessionId||options.executable||options.profileId||options.profileSource||options.record);
  const originalHome=restoring?options.configHome??options.record?.configHome:undefined;
  if(pinHome)checkConfiguredHome(host,home,config,pinHome);
  if(originalHome&&pinHome&&!sameDirectory(pinHome,originalHome))throw new BridgeError('original_home_changed','固定配置目录与原会话不同，请恢复原目录配置，或在原生窗口手动恢复并重新选择搭档。');
  const scope=originalHome??pinHome??options.configHome;
  const restored=restoreLogin(state,host,{...options,configHome:scope}),{source}=restored;
  const matches=(value:LaunchProfile)=>restored.matches(value)&&(!options.executable||matchesLaunchExecutable(value,options.executable,options.profileId));
  const sourceEntry=source&&matches(source)?source:undefined;
  const bound=options.record??sourceEntry??(options.profileId
    ?[...observations,...state.profiles].find(value=>value.id===options.profileId&&matches(value))
    :options.sessionId?[...observations,...state.profiles].find(value=>value.sourceSession===options.sessionId&&matches(value)):undefined);
  const mismatch=options.record&&(!matches(options.record)||source&&!sameProfileLogin(source,options.record));
  if(!explicitExecutable&&(mismatch||options.profileId&&!bound&&!options.executable))throw new BridgeError('launch_profile_missing',`原来选定的 ${HOST_METADATA[host].label} 启动记录和现在的配置目录或程序对不上，没有改用别的记录。在独立终端运行 nxbridge config set hosts.${host}.binary <程序完整路径> 指定程序，或者让它退出，换一个新成员。`);


  const automatic=!live&&!restoring&&!options.unobserved;
  const picked:UserProfileChoice=automatic?choose(cwd,scope,pinHome?true:options.configHomeExplicit,!!pinHome):{notes:[]};
  const script=bound&&options.executable&&recordedInterpreter(bound,options.executable,options.profileId)?bound:undefined;
  const profile=explicitExecutable?undefined:options.unobserved?script:bound??picked.profile;
  const fromSource=source&&!explicitExecutable&&!live&&(profile?sameProfileLogin(profile,source):options.executable&&originalHome)?source:undefined;
  const environmentProfile=fromSource??profile,login=environmentProfile??bound??picked.profile;
  const notes=explicitExecutable?[]:[...picked.notes];
  const base=live??(options.baseline?{env:options.baseline,report:{source:'injected-test-baseline',dropped:[],replaced:[],inheritedLoopbackProxy:[]}}:neutralEnvironment());
  const clean=live??(environmentProfile&&!environmentProfile.kind?cleanInstanceEnvironment(environmentProfile.env):base);
  const environment=clean.report,envKeys=Object.keys(config[`${host}Env`]??{}),sessionArgs=config[`${host}Args`];
  let env={...clean.env};

  const selectedHome=automatic&&pinHome&&profile?profile.configHome:scope??login?.configHome??picked.configHome??configHomeFor(host,env,cwd);
  const configHome=path.isAbsolute(selectedHome)?selectedHome:path.resolve(cwd,selectedHome);
  if(picked.configHome&&!profiles.exists(picked.configHome))throw missingRecordedHome(host,picked.configHome,[...state.profiles,...observations]);
  if((originalHome||environmentProfile)&&pinHome!==configHome&&!profiles.exists(configHome))throw missingLaunch(host,'home',configHome);
  const homeKey=metadata.homeVariable;
  const recordedExplicit=restored.explicit??(login?profileHomeExplicit(login):picked.configHomeExplicit);

  if(recordedExplicit===false&&(!pinHome||restoring)&&path.basename(configHome)===metadata.homeDirectory&&!sameLiteralPath(configHome,defaultConfigHomeFor(host,env))){
    if(process.platform==='win32')for(const key of Object.keys(env))if(key.toUpperCase()==='USERPROFILE')delete env[key];
    env[process.platform==='win32'?'USERPROFILE':'HOME']=path.dirname(configHome);
  }
  const configured=!!environmentValue(env,homeKey)&&sameLiteralPath(configHome,configHomeFor(host,env,cwd));
  const configHomeExplicit=(!restoring&&!!pinHome)||(recordedExplicit??(configured||!!pinHome))||!sameLiteralPath(configHome,defaultConfigHomeFor(host,env));

  if(!live&&(host==='codex'||!environmentProfile))fillAuthentication(host,config,configHome,env,base.env,current);
  if(host==='codex'&&!live){
    const requester=options.requesterSession?[...observations,...state.profiles].filter(value=>value.host==='claude'&&value.sourceSession===options.requesterSession).sort((a,b)=>b.capturedAt-a.capturedAt)[0]:undefined;
    const terminal=requester??login;
    for(const key of Object.keys(env))if(terminalNames.has(environmentKey(key)))delete env[key];
    if(terminal)for(const [name,value] of Object.entries(terminal.env)){
      const key=environmentKey(name);
      if(terminalNames.has(key))env[key]=value;
    }
  }
  env=launchEnvironment(host,config,env,options.foreground);
  const original=script?.exe??options.executable??profile?.exe;
  const image=!explicitExecutable&&original?profiles.image(original):undefined;


  if(image&&(!profile||profile.kind||profile.owned)&&/^node(?:js)?(?:\.exe)?$/i.test(path.basename(image)))
    throw new BridgeError('launch_provenance_missing',`之前记录的 ${HOST_METADATA[host].label} 启动方式里只有 Node，没有 ${HOST_METADATA[host].label} 程序本身，后台没法照着启动。请在独立终端运行 nxbridge config set hosts.${host}.binary <程序完整路径>。`);
  if(image&&environmentProfile&&!profiles.exists(image))throw missingLaunch(host,'exe',image);
  const executable=explicitExecutable?configuredEntry(host,config,home,env,command?'command':'binary'):
    resolveCli(host,image,env);
  if(host==='codex')env=codexPackageEnvironment(executable,env);
  if(process.platform==='win32')for(const key of Object.keys(env))if([homeKey,'NXBRIDGE_HOME','PWD'].includes(key.toUpperCase()))delete env[key];
  if(configHomeExplicit)env[homeKey]=configHome;else delete env[homeKey];
  env={...env,...processOwnershipEnvironment(),NXBRIDGE_HOME:home,PWD:cwd};

  const method:HostLaunch['method']=command?'command':binary?'pin':environmentProfile
    ?environmentProfile.kind==='daemon'?'daemon':state.preferred[host]===environmentProfile.sourceSession?'paired-profile':'profile'
    :pinHome?'pin':'fallback';
  if(method==='fallback'&&!notes.length&&!live&&!original)notes.push(`还没有记录到你平时启动 ${HOST_METADATA[host].label} 的方式，这次按 PATH 和常用安装目录查找。想固定启动方式，可以在 setup 中指定启动命令，或指定程序和配置目录。`);
  const updatedFrom=image&&original!==image?original:undefined;
  const desktop=!command&&!binary&&(profile||updatedFrom)?desktopHostImages(original??executable.command,host):undefined;
  if(updatedFrom){
    const oldVersion=profile?profileMetadata(profile,envKeys).version:original;
    notes.push(desktop&&!existsSync(updatedFrom)?`记录的 Claude 桌面端自带程序（${oldVersion}）已被桌面端更新删除，改用同一目录里的新版本 ${desktop.version}：${executable.command}；启动时会再核验版本。`:`记录的 ${HOST_METADATA[host].label} 程序已被同一安装渠道的更新替换，改用 ${executable.command}；启动时会再核验版本。`);
  }
  if(desktop&&desktop.images.length>1&&!desktop.original)notes.push(`Claude 桌面端 ${desktop.version} 目录下有 ${desktop.images.length} 份程序，启动时会先核验它们的版本和架构一致，再固定选用其中一份。`);
  const selectionReason=explicitExecutable?'沿用用户显式固定的启动入口':method==='paired-profile'?'沿用用户明确选择的配对窗口入口'
    :profile?'沿用同一登录和安装渠道的记录：'+launchSource(profile.exe,profile.kind)+'（'+profileMetadata(profile,envKeys).version+'）'
    :original?'沿用原会话的启动入口。':pinHome?'沿用用户固定的配置目录，按 PATH 和常用安装目录查找程序。':'按 PATH 和常用安装目录查找程序。';
  return{host,executable,configHome,configHomeExplicit,cwd,env,envKeys,method,notes,profile,environment,selectionReason,explicitExecutable,
    ...(sessionArgs?{sessionArgs:[...sessionArgs]}:{}),
    ...(environmentProfile!==profile?{environmentProfile}:{}),...(updatedFrom?{updatedFrom}:{})};
}

export function launchSource(executable:string,kind?:LaunchProfile['kind']):string{
  const file=executable.replaceAll('\\','/');
  if(/\/ChatGPT\.app\//i.test(file))return'ChatGPT 应用自带';
  if(kind==='daemon'||/\/app-server-daemon\//i.test(file))return'daemon';
  if(/\/(?:Cellar|Caskroom|opt\/homebrew|opt\/(?:codex|claude-code))\//.test(file))return'Homebrew';
  return kind==='managed'?'已核验托管入口':executable;
}
export function launchDiagnostics(launch:HostLaunch){
  const command=[launch.executable.command,...launch.executable.prefix];
  const diagnostic=commandDiagnostics([...command,...(launch.sessionArgs??[])],{...launch.profile?.env,...launch.env},launch.envKeys);
  return{text:diagnostic.text,command:diagnostic.command.slice(0,command.length),
    ...(launch.sessionArgs?{sessionArgs:diagnostic.command.slice(command.length)}:{})};
}
export function launchMetadata(launch:HostLaunch){
  const diagnostic=launchDiagnostics(launch);
  const channel=launch.explicitExecutable?'pinned':classifyHostChannel(launch.profile?.exe??launch.executable.command,launch.host,launch.profile?.kind);
  const profile=launch.profile?profileMetadata(launch.profile,launch.envKeys):null;
  if(profile)profile.version=diagnostic.text(profile.version);
  return{host:launch.host,method:launch.method,channel,executable:diagnostic.command[0]!,command:diagnostic.command,
    ...(diagnostic.sessionArgs?{sessionArgs:diagnostic.sessionArgs}:{}),
    configHome:launch.configHome,configHomeExplicit:launch.configHomeExplicit,envKeys:launch.envKeys??[],cwd:launch.cwd,
    profile,notes:launch.notes.map(diagnostic.text),
    environment:launch.environment,selectionReason:launch.selectionReason===undefined?undefined:diagnostic.text(launch.selectionReason)};
}
export function launchStatus(home:string,config:BridgeConfig,cwd=process.cwd()){
  let claudeEnv:NodeJS.ProcessEnv|undefined;
  const state=profileState(home),selections=Object.fromEntries((['codex','claude'] as const).map(host=>{
    try{
      const launch=selectHostLaunch(host,config,{cwd,home},state);
      if(host==='claude')claudeEnv=launch.env;
      return[host,launchMetadata(launch)];
    }catch(error){return[host,launchSelectionFailure(error)];}
  }));
  const background=claudeBackground(home,config),claude=selections.claude;
  const metadata=(profile:LaunchProfile)=>{
    const configured=config[`${profile.host}Env`],privateKeys=Object.keys(configured??{});
    const view=profileMetadata(profile,privateKeys);
    if(configured)view.version=commandDiagnostics([],configured,privateKeys).text(view.version);
    return{...view,availability:profileAvailability(profile)};
  };
  const profiles=state.profiles.map(metadata),observations=latestLaunchObservations(state).map(metadata);
  const stale=[...profiles,...observations].some(value=>!value.availability.available);
  return{profiles,observations,selections,...(stale?{notice:'失效的旧记录会保留，只是不再选用，不用手动清理。'}:{}),claudeBackground:background??null,...('configHome' in claude?{claudeAutonomy:claudeLaunchPrerequisite(claude.configHome,cwd,claudeEnv)}:{})};
}

export async function prepareOwnedLaunch(launch:HostLaunch):Promise<HostLaunch>{
  assertLaunchPreconditions(launch);
  if(!launch.explicitExecutable&&(launch.updatedFrom||launch.version===undefined&&(desktopHostImages(launch.executable.command,launch.host)?.images.length??0)>1)){

    const stdout=launch.version??await runCli(launch.host,['--version'],{launch,home:launch.env.NXBRIDGE_HOME,timeout:8000});
    if(!profileVersionSupported(stdout,stdout))throw new BridgeError('launch_profile_missing',`${HOST_METADATA[launch.host].label} 安装渠道里的新版本 ${launch.executable.command} 没有报出可识别的版本号，所以没有用它启动。可能是更新还没完成，完成后会自动重试；也可以在独立终端运行 nxbridge config set hosts.${launch.host}.binary <程序完整路径>。`);
    launch.version=stdout.trim();
  }
  return{...launch,env:{...launch.env,NXBRIDGE_OWNED_LAUNCH:launch.host+':'+randomUUID()}};
}

function readLaunchConfiguration<T>(filename:string,parse:(text:string)=>T):T{
  const text=readFileSync(filename,'utf8');
  try{return parse(text);}catch{return parse(readFileSync(filename,'utf8'));}
}

export function assertLaunchPreconditions(launch:HostLaunch):void{
  if(!existsSync(launch.executable.command))throw missingLaunch(launch.host,'exe',launch.executable.command);
  if(!existsSync(launch.cwd))throw missingLaunch(launch.host,'cwd',launch.cwd);
  if(launch.host==='codex'){
    const file=path.join(launch.configHome,'config.toml');if(existsSync(file))try{readLaunchConfiguration(file,parseToml);}catch{throw new BridgeError('invalid_config','Codex 配置无法解析，请在原配置目录修复后重试。');}
  }else{
    const file=path.join(launch.configHome,'.claude.json');if(!existsSync(file))return;
    let config:any;try{config=readLaunchConfiguration(file,text=>JSON.parse(text.replace(/^\uFEFF/,'')));}catch{throw new BridgeError('invalid_config','Claude 配置无法解析，请在原配置目录修复后重试。');}
    if(!config.projects||typeof config.projects!=='object')return;
    const trust=claudeProjectTrust(config.projects,launch.cwd);
    if(trust===false||config.hasCompletedOnboarding===true&&trust!==true)throw new BridgeError('workspace_untrusted','Claude 尚未信任这个工程；请在此目录按平时的方式打开 Claude 并完成原生信任提示，原消息已保留。');
  }
}
const imageProofs=new Map<string,Promise<{image:string;output:string}>>();

export async function verifyLaunchImages(launch:HostLaunch,probe:(image:string)=>Promise<string>):Promise<string|undefined>{
  if(launch.explicitExecutable)return;
  const original=launch.updatedFrom??launch.profile?.exe??launch.executable.command,candidates=desktopHostImages(original,launch.host);
  if(!candidates||candidates.images.length<2)return;
  const key=JSON.stringify([launch.host,launch.cwd,launch.configHome,Object.entries(launch.env).sort(([a],[b])=>a.localeCompare(b)),candidates.version,candidates.original,candidates.revision]);
  let work=imageProofs.get(key);
  if(!work){
    work=(async()=>{const outputs=new Map<string,string>(),checked=await verifyHostImage(candidates,async image=>{const output=await probe(image);outputs.set(image,output);return output;});return{image:checked.image,output:outputs.get(checked.image)!};})();
    imageProofs.set(key,work);void work.catch(()=>{if(imageProofs.get(key)===work)imageProofs.delete(key);});
    if(imageProofs.size>64)imageProofs.delete(imageProofs.keys().next().value!);
  }
  const checked=await work;
  if(!sameDirectory(checked.image,launch.executable.command)){
    launch.updatedFrom??=launch.executable.command;
    launch.executable={command:checked.image,prefix:[]};
  }
  const note=candidates.original?`Claude 桌面端保留了原入口，已核验并继续使用 ${checked.image}。`:`Claude 桌面端 ${candidates.version} 目录下有 ${candidates.images.length} 份程序，核验后版本和架构一致，固定使用 ${checked.image}。`;
  if(!launch.notes.includes(note))launch.notes.push(note);
  return checked.output;
}
export function recordHostLaunch(home:string,role:string,launch:HostLaunch,pid?:number):void{
  const run=path.join(home,'run');if(existsSync(run))atomicJson(path.join(run,`launch-${role}.json`),{...launchMetadata(launch),pid:pid??null,spawnedAt:Date.now()},{durability:'buffered'});
}
export function spawnSelectedHost(launch:HostLaunch,args:string[],options:Parameters<typeof spawn>[2]={}){
  const argv=launch.host==='claude'?claudeLaunchArgs(launch.executable.prefix,args,typeof options?.cwd==='string'?options.cwd:launch.cwd):[...launch.executable.prefix,...args];
  return spawn(launch.executable.command,argv,{windowsHide:true,cwd:launch.cwd,...options,env:launch.env,shell:false});
}
