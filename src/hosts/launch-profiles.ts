import { existsSync, statSync, type BigIntStats } from 'node:fs';
import { claudeNpmEntry } from '../process/claude-entry.js';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { isDeepStrictEqual, promisify } from 'node:util';
import {directoryAvailable,directoryKey,readJson,sameDirectory} from '../shared/files.js';
import {atomicWriteText} from '../storage/atomic-file.js';
import { processAncestors, processArguments, processIdentity, codexIsManagedDaemon, type ProcessIdentity } from '../process/process.js';
import { cleanInstanceEnvironment, neutralEnvironment, configHomeFor, defaultConfigHomeFor, environmentValue } from '../process/environment.js';
import {BridgeError} from '../shared/errors.js';
import type {Host,Peer,Endpoint,LaunchProfileSource,LaunchProfileAffinity} from '../types.js';
export type {LaunchProfileSource,LaunchProfileAffinity} from '../types.js';
import { acquireHostControl, hostControlFailure } from './host-control.js';
import { managedLaunchRuntime, type ManagedRuntime } from './managed-runtimes.js';
import { classifyHostChannel, isClaudeNpmEntry, isStandaloneClaudeImage, relaunchHostImage } from './host-image.js';
import {profileVersionSupported} from './host-version.js';
import { commandDiagnostics } from '../shared/diagnostic-redaction.js';
import {HOST_METADATA} from '../shared/host-metadata.js';

const execute=promisify(execFile);
export interface LaunchProfile {id:string;host:Host;exe:string;version:string;configHome:string;configHomeExplicit?:boolean;cwd:string;env:Record<string,string>;sourceSession:string;sourcePid:number;sourceGeneration:string;capturedAt:number;dropped:string[];kind?:'daemon'|'managed';owned?:boolean}
export type LaunchProfileDecision='fallback'|'legacy_ambiguous';
export interface ProfileState {version:1;profiles:LaunchProfile[];observations?:LaunchProfile[];sourceObservations?:LaunchProfile[];preferred:Partial<Record<Host,string>>}
export interface LaunchCapture {host:Host;sessionId:string;nativePid:number;nativeGeneration:string;sourcePid:number;sourceGeneration:string;env:Record<string,string>;force?:boolean}

export const sameLiteralPath=(a:string,b:string)=>a===b;
export function profileHomeExplicit(profile:LaunchProfile):boolean{
  if(profile.configHomeExplicit!==undefined)return profile.configHomeExplicit;
  if(profile.kind==='managed')return true;
  const key=HOST_METADATA[profile.host].homeVariable;

  return !!key&&(!!environmentValue(profile.env,key)||!sameLiteralPath(profile.configHome,defaultConfigHomeFor(profile.host,profile.env)));
}
export const profileMatchesLogin=(record:LaunchProfile,home?:string,explicit?:boolean)=>
  (!home||sameLiteralPath(record.configHome,home))&&(explicit===undefined||profileHomeExplicit(record)===explicit);
export const sameProfileLogin=(a:LaunchProfile,b:LaunchProfile)=>a.host===b.host&&profileMatchesLogin(a,b.configHome,profileHomeExplicit(b));
const channel=(profile:LaunchProfile)=>classifyHostChannel(profile.exe,profile.host,profile.kind);
export const sameProfileChannel=(a:LaunchProfile,b:LaunchProfile)=>a.host===b.host&&channel(a)===channel(b);

export const launchProfilesFile=(home:string)=>path.join(home,'launch-profiles.json');
let snapshot:{file:string;stat:BigIntStats;state:ProfileState}|undefined;
let expiry:NodeJS.Timeout|undefined;
const sameFile=(a:BigIntStats,b:BigIntStats)=>a.dev===b.dev&&a.ino===b.ino&&a.size===b.size&&a.mtimeNs===b.mtimeNs&&a.ctimeNs===b.ctimeNs;
function readProfiles(home:string,writing:boolean):ProfileState{
  const file=launchProfilesFile(home);
  let before=statSync(file,{bigint:true,throwIfNoEntry:false});
  if(!before){snapshot=undefined;return{version:1,profiles:[],preferred:{}};}
  if(!writing&&snapshot?.file===file&&sameFile(snapshot.stat,before))return snapshot.state;
  snapshot=undefined;
  for(let attempt=0;attempt<2;attempt++){
    const state=readJson<ProfileState>(file),stat=statSync(file,{bigint:true});
    if(!sameFile(before,stat)){before=stat;continue;}
    if(writing||!stat.ino)return state;

    for(const rows of [state.profiles,state.observations,state.sourceObservations])if(rows){
      for(const row of rows){Object.freeze(row.env);Object.freeze(row.dropped);Object.freeze(row);}
      Object.freeze(rows);
    }
    Object.freeze(state.preferred);
    snapshot={file,stat,state};
    clearTimeout(expiry);
    expiry=setTimeout(()=>{snapshot=undefined;},15000).unref();
    return state;
  }
  throw new BridgeError('launch_profile_changed','读取期间启动记录持续变化，请重试。');
}
export function profileState(home:string):ProfileState{
  return{...readProfiles(home,false)};
}
export function profileMetadata(profile:LaunchProfile,privateKeys?:readonly string[]){
  const {env,version,...metadata}=profile;

  return{...metadata,channel:channel(profile),configHomeExplicit:profileHomeExplicit(profile),version:commandDiagnostics([],env,privateKeys).text(version),variableCount:Object.keys(env).length};
}
const sourceKind=(profile:LaunchProfile):LaunchProfileSource['kind']=>profile.kind??(profile.owned?'owned':'captured');
const sourceKey=(record:LaunchProfile)=>JSON.stringify([record.host,record.sourceSession,sourceKind(record)]);
function saveProfiles(home:string,state:ProfileState):void{


  if(state.sourceObservations?.length&&state.observations?.length){
    const current=new Map(state.observations.map(record=>[sourceKey(record),record]));
    state.sourceObservations=state.sourceObservations.filter(record=>!isDeepStrictEqual(record,current.get(sourceKey(record))));
  }
  snapshot=undefined;
  atomicWriteText(launchProfilesFile(home),JSON.stringify(state)+'\n');
}
export function launchProfileSource(profile:LaunchProfile|undefined):LaunchProfileSource|undefined{
  return profile&&{sessionId:profile.sourceSession,kind:sourceKind(profile)};
}
export function sameLaunchProfileSource(first:LaunchProfileSource|undefined,second:LaunchProfileSource|undefined):boolean{
  return !!first&&!!second&&first.sessionId===second.sessionId&&first.kind===second.kind;
}

export function restoreLogin(state:ProfileState,host:Host,proof:LaunchProfileAffinity&{sessionId?:string;configHome?:string;foreground?:boolean}){
  const {configHome,profileId,profileSource}=proof;
  const managed=!!(proof.sessionId&&proof.executable&&configHome&&!proof.foreground);
  const explicit=proof.configHomeExplicit??(managed?true:undefined);
  const template=(record:LaunchProfile)=>record.host===host&&record.id===profileId&&!record.kind&&!record.owned&&
    record.configHome===configHome&&(!profileSource||sameLaunchProfileSource(launchProfileSource(record),profileSource));
  const original=managed&&explicit&&profileId?[...launchSourceObservations(state),...state.profiles].find(template):undefined;
  const implicitTemplate=original&&!profileHomeExplicit(original);
  const source=currentLaunchProfileSource(state,host,profileSource,configHome,profileId,implicitTemplate?false:explicit);
  const matches=(record:LaunchProfile)=>record.host===host&&
    (implicitTemplate?record===source||template(record)&&!profileHomeExplicit(record):profileMatchesLogin(record,configHome,explicit));
  return{source,matches,explicit};
}

export function currentLaunchProfileSource(state:ProfileState,host:Host,source:LaunchProfileSource|undefined,configHome?:string,profileId?:string,configHomeExplicit?:boolean):LaunchProfile|undefined{
  if(!source)return;
  const records=[...launchSourceObservations(state),...state.profiles];

  const candidates=profileId?records.filter(record=>record.host===host&&record.id===profileId&&profileMatchesLogin(record,configHome,configHomeExplicit)):[];
  const original=candidates.find(record=>record.sourceSession===source.sessionId&&sourceKind(record)===source.kind)??candidates[0];
  const home=configHome??original?.configHome,explicit=configHomeExplicit??(original?profileHomeExplicit(original):undefined);
  let latest:LaunchProfile|undefined;
  for(const record of records)if(record.host===host&&record.sourceSession===source.sessionId&&sourceKind(record)===source.kind
    &&(!latest||record.capturedAt>latest.capturedAt)&&profileMatchesLogin(record,home,explicit))latest=record;
  return latest;
}
const sameObservationSession=(first:LaunchProfile,second:Pick<LaunchProfile,'host'|'sourceSession'>)=>first.host===second.host&&first.sourceSession===second.sourceSession;
const sameObservationGeneration=(first:LaunchProfile,second:Pick<LaunchProfile,'sourcePid'|'sourceGeneration'>)=>first.sourcePid===second.sourcePid&&first.sourceGeneration===second.sourceGeneration;


export function launchSourceObservations(state:ProfileState):LaunchProfile[]{
  const slots=new Map<string,LaunchProfile>();
  const generation=(record:LaunchProfile)=>JSON.stringify([record.host,record.sourceSession,record.sourcePid,record.sourceGeneration]);
  const owned=new Set<string>();
  for(const record of [...(state.sourceObservations??[]),...(state.observations??[])]){
    const key=sourceKey(record),previous=slots.get(key);
    if(!previous||record.capturedAt>=previous.capturedAt)slots.set(key,record);
    if(record.owned)owned.add(generation(record));
  }
  return [...slots.values()].filter(record=>sourceKind(record)!=='captured'||!owned.has(generation(record)));
}


export function latestLaunchObservations(state:ProfileState):LaunchProfile[]{
  const sessions=new Map<string,LaunchProfile>();
  for(const record of state.observations??[]){
    const key=JSON.stringify([record.host,record.sourceSession]);
    sessions.delete(key);sessions.set(key,record);
  }
  return [...sessions.values()];
}

function observeLaunch(state:ProfileState,record:LaunchProfile):void{
  const kind=sourceKind(record);
  state.sourceObservations=[...launchSourceObservations(state).filter(value=>{
    if(!sameObservationSession(value,record))return true;
    if(sourceKind(value)===kind)return false;

    return !(record.owned&&sourceKind(value)==='captured'&&sameObservationGeneration(value,record));
  }),record];
  state.observations=[...latestLaunchObservations(state).filter(value=>!sameObservationSession(value,record)),record];
  if(record.owned)state.profiles=state.profiles.filter(value=>!sameObservationSession(value,record)||!sameObservationGeneration(value,record));
}
export function setPreferredProfiles(home:string,preferred:ProfileState['preferred']):void{
  const state=readProfiles(home,true);if(JSON.stringify(state.preferred)===JSON.stringify(preferred))return;state.preferred=preferred;saveProfiles(home,state);
}
export function updateUserProfile(state:ProfileState,profile:LaunchProfile):void{
  const old=state.profiles.find(value=>sameProfileLogin(value,profile)&&sameProfileChannel(value,profile)&&sameDirectory(value.exe,profile.exe)&&sameDirectory(value.cwd,profile.cwd));
  if(old)profile.id=old.id;
  else if(state.profiles.some(value=>value.id===profile.id))profile.id=randomUUID();
  state.profiles=state.profiles.filter(value=>value.id!==profile.id);state.profiles.push(profile);
}
export function profileAvailability(profile:LaunchProfile){
  return checkAvailability(profile,relaunchHostImage(profile.exe,profile.host),existsSync,directoryAvailable);
}
function checkAvailability(profile:LaunchProfile,executable:string,exists:(file:string)=>boolean,directory:(file:string)=>boolean){
  const reason=!exists(executable)?'exe_missing':!directory(profile.configHome)?'home_missing':!exists(profile.cwd)?'cwd_missing':undefined;
  const labels={exe_missing:'程序已不存在',home_missing:'配置目录不可用',cwd_missing:'项目目录已不存在'};
  return{available:!reason,executable,...(executable!==profile.exe?{updatedFrom:profile.exe}:{}),...(reason?{reason,label:labels[reason]}:{})};
}
function byPath<T extends string|boolean>(read:(file:string)=>T){
  const entries=new Map<string,T>();
  return (file:string)=>{
    const prior=entries.get(file);if(prior!==undefined)return prior;
    const value=read(file);entries.set(file,value);return value;
  };
}

export interface UserProfileChoice {profile?:LaunchProfile;configHome?:string;configHomeExplicit?:boolean;notes:string[]}


export function launchProfiles(home:string,host:Host,state=profileState(home)){
  const observations=latestLaunchObservations(state);
  const exists=byPath(existsSync),directory=byPath(directoryAvailable),image=byPath(file=>relaunchHostImage(file,host));
  let choose:ReturnType<typeof userProfileSelector>|undefined;
  return{home,host,state,observations,exists,directory,image,choose:(cwd:string,configHome?:string,explicit?:boolean,pinned=false)=>
    (choose??=userProfileSelector(host,state,exists,directory,image))(cwd,configHome,explicit,pinned)};
}

export function chooseUserProfile(home:string,host:Host,cwd:string,state=profileState(home)){
  return launchProfiles(home,host,state).choose(cwd);
}

const recentWindow=7*24*60*60*1000;
function userProfileSelector(host:Host,state:ProfileState,exists:(file:string)=>boolean,directory:(file:string)=>boolean,image:(file:string)=>string){

  const users=state.profiles.filter(value=>value.host===host&&!value.kind&&!value.owned).sort((a,b)=>b.capturedAt-a.capturedAt);
  const key=byPath(directoryKey);
  const same=(a:string,b:string)=>a===b||key(a)===key(b);
  const availabilityOf=(value:LaunchProfile)=>checkAvailability(value,image(value.exe),exists,directory);
  const terminal=(value:LaunchProfile)=>channel(value)==='cli';
  const fallback=process.platform==='win32'?'系统保存的环境变量和 PATH':'当前进程继承并过滤会话变量后的环境和 PATH';
  return (cwd:string,configHome?:string,explicit?:boolean,pinned=false):UserProfileChoice=>{

    const windowsPin=pinned&&process.platform==='win32'&&configHome?configHome.replaceAll('/','\\'):undefined;
    const matches=(value:LaunchProfile)=>{
      if(!windowsPin)return profileMatchesLogin(value,configHome,explicit);
      if(!profileHomeExplicit(value))return false;
      const source=value.configHome.replaceAll('/','\\');
      if(source===windowsPin)return true;
      if(source.toLowerCase()!==windowsPin.toLowerCase())return false;
      try{
        const a=statSync(source,{bigint:true}),b=statSync(windowsPin,{bigint:true});
        return a.ino!==0n&&a.ino===b.ino&&a.dev===b.dev;
      }catch{return false;}
    };
    const profiles=configHome||explicit!==undefined?users.filter(matches):users;
    const paired=profiles.find(value=>value.sourceSession===state.preferred[host]);
    const original=paired??profiles.find(value=>same(value.cwd,cwd))??profiles.find(value=>exists(value.cwd));
    const keepHome=(value:LaunchProfile,note:string)=>({configHome:value.configHome,configHomeExplicit:profileHomeExplicit(value),notes:[note]});
    if(!original)return profiles[0]?keepHome(profiles[0],`之前记录的 ${host} 启动方式都来自已不存在的项目目录，这次改用${fallback}启动。以后你在常用项目里正常打开 ${host} 时，会自动重新记录。`):{notes:[]};



    const usable=(value:LaunchProfile)=>same(value.configHome,original.configHome)&&availabilityOf(value).available;
    const wasTerminal=terminal(original),newerThan=original.capturedAt+(wasTerminal?recentWindow:0);
    const newerBundle=profiles.find(value=>value.capturedAt>newerThan&&!terminal(value)&&usable(value));
    const notes:string[]=[];
    let profile=original;
    if(!wasTerminal||newerBundle){
      const recent=(newerBundle??original).capturedAt-recentWindow;
      const cli=profiles.find(value=>value.capturedAt>=recent&&terminal(value)&&usable(value));
      profile=cli??(wasTerminal&&newerBundle?newerBundle:original);
      if(profile!==original)notes.push(cli?`同一配置目录也有近期终端记录，采用该终端的程序、环境和目录写法 ${profile.configHome}。`:`终端记录比最近的应用记录早一周以上，沿用最近使用的程序和配置目录 ${profile.configHome}。`);
    }
    if(profile===paired)return{profile,notes:same(profile.cwd,cwd)?[]:[`沿用当前配对窗口的启动环境（记录自 ${profile.cwd}）；新会话在 ${cwd} 中启动。`]};


    const selected=profile,availability=availabilityOf(selected);
    const compatible=(value:LaunchProfile)=>sameProfileLogin(value,selected)&&sameProfileChannel(value,selected)&&availabilityOf(value).available;
    if(!availability.available){
      const alternate=profiles.find(value=>same(value.cwd,cwd)&&compatible(value))??profiles.find(compatible);
      if(!alternate)return keepHome(selected,`之前记录的 ${host} 启动方式已不可用，这次改用${fallback}中的 ${host}，配置目录仍是 ${selected.configHome}。以后你正常打开 ${host} 时，会自动记下新的程序位置。`);
      profile=alternate;
      notes.push(`之前选用的 ${host} 记录已不可用（${availability.label}），改用同一安装渠道的另一份记录：${image(profile.exe)}。`);
    }
    if(!availability.updatedFrom)for(const candidate of profiles)if(profileVersionSupported(candidate.version,profile.version)&&!profileVersionSupported(profile.version,candidate.version)&&compatible(candidate))profile=candidate;
    if(!same(profile.cwd,cwd))notes.push(`沿用 ${profile.cwd} 的启动记录，新会话在 ${cwd} 中启动。`);
    return{profile,notes};
  };
}


async function capturedImage(host:Host,native:ProcessIdentity,argsFor:typeof processArguments):Promise<string|undefined>{
  const image=native.launchImage??native.image;
  const direct=new RegExp('^'+host+'(?:\\.exe)?$','i').test(native.name);
  if(host!=='claude'||!image||process.platform==='win32')return direct?image:undefined;
  if(!/^node(?:js)?$/.test(path.basename(image))){
    if(direct||isStandaloneClaudeImage(image)||path.basename(image)==='claude')return image;
    return;
  }
  return claudeNpmEntry(await argsFor(native));
}

const activityInterval=24*60*60*1000;
function refreshActivity(home:string,previous:LaunchProfile,guard?:()=>void){
  const now=Date.now();
  if(now-previous.capturedAt<activityInterval||previous.owned||previous.kind)return;

  guard?.();
  const state=readProfiles(home,true);
  const same=(value:LaunchProfile)=>value.id===previous.id&&!value.owned&&!value.kind&&
    sameObservationSession(value,previous)&&sameObservationGeneration(value,previous);
  const latest=launchSourceObservations(state).findLast(same);
  if(!latest||!state.profiles.some(same)||now-latest.capturedAt<activityInterval)return;
  for(const rows of [state.profiles,state.observations,state.sourceObservations])
    for(const value of rows??[])if(same(value))value.capturedAt=now;
  saveProfiles(home,state);
  return {state,latest};
}


export function refreshRegisteredLaunch(home:string,peer:Peer,endpoint:Pick<Endpoint,'pid'|'procStart'|'daemon'>):void{
  if(peer.owner!=='user'||!peer.sessionId||!['root','fork'].includes(peer.kind)||endpoint.daemon||!endpoint.pid||!endpoint.procStart)return;
  const record=profileState(home).profiles.find(value=>value.host===peer.host&&value.sourceSession===peer.sessionId&&
    value.sourcePid===endpoint.pid&&value.sourceGeneration===endpoint.procStart);
  if(record)refreshActivity(home,record);
}

export async function captureUserLaunch(home:string,capture:LaunchCapture,peer:Peer,expectedPid?:number|null,dependencies:{ancestors?:typeof processAncestors;argsFor?:typeof processArguments;version?:(exe:string,env:NodeJS.ProcessEnv)=>Promise<string>;owned?:boolean;guard?:()=>void}={}):Promise<{configHome:string;profile?:LaunchProfile;owned:boolean;cached?:boolean}>{
  const initial=profileState(home);
  const readRuntime=()=>capture.host==='codex'?managedLaunchRuntime(home,capture.nativePid,capture.nativeGeneration):undefined;
  const initialRuntime=readRuntime();
  const captured={host:capture.host,sourceSession:capture.sessionId,sourcePid:capture.nativePid,sourceGeneration:capture.nativeGeneration};
  const sources=launchSourceObservations(initial);
  const session=(value:LaunchProfile)=>sameObservationSession(value,captured);
  const generation=(value:LaunchProfile)=>value.host===capture.host&&sameObservationGeneration(value,captured);
  const previous=sources.findLast(value=>session(value)&&generation(value));
  const initiallyOwned=!!previous?.owned||!!dependencies.owned||peer.owner==='nxbridge'||!!capture.env.NXBRIDGE_OWNED_LAUNCH||!!initialRuntime;
  const cached=(state:ProfileState,record:LaunchProfile)=>({configHome:record.configHome,owned:!!record.owned,cached:true,profile:record.owned?undefined:state.profiles.find(value=>value.id===record.id&&session(value)&&generation(value))});

  if(previous&&!capture.force&&(!expectedPid||expectedPid===capture.nativePid)&&!!previous.owned===initiallyOwned&&
    profileMatchesLogin(previous,initialRuntime?.configHome,initialRuntime?.configHomeExplicit)){
    const refreshed=refreshActivity(home,previous,dependencies.guard);
    return refreshed?cached(refreshed.state,refreshed.latest):cached(initial,previous);
  }
  const chain=await(dependencies.ancestors??processAncestors)(capture.sourcePid,16),nativeIndex=chain.findIndex(value=>value.pid===capture.nativePid&&value.startedAt===capture.nativeGeneration),source=chain[0],native=chain[nativeIndex];
  const unverified=()=>new BridgeError('launch_capture_unverified','无法确认这份启动环境来自该窗口自身，未记录。');
  if(!source||source.startedAt!==capture.sourceGeneration||!native||expectedPid&&expectedPid!==native.pid||chain.slice(0,nativeIndex).some(value=>/^(?:cmd|powershell|pwsh|bash|zsh|sh)(?:\.exe)?$/i.test(value.name)))throw unverified();
  const homeVariable=HOST_METADATA[capture.host].homeVariable;
  const capturedExplicit=!!homeVariable&&!!environmentValue(capture.env,homeVariable);
  const capturedHome=configHomeFor(capture.host,capture.env,peer.cwd);
  const exe=await capturedImage(capture.host,native,dependencies.argsFor??processArguments);
  if(!exe&&native.image)throw unverified();
  if(!exe||!path.isAbsolute(exe)||!existsSync(exe))throw new BridgeError('launch_image_missing','无法确认该窗口实际运行的程序路径，未记录启动环境。');
  const clean=cleanInstanceEnvironment(capture.env),existing=[...initial.profiles,...sources].find(generation);
  const probeVersion=async()=>{
    const script=isClaudeNpmEntry(exe),command=script?process.execPath:exe,args=script?[exe,'--version']:['--version'];
    const release=await acquireHostControl(command);
    try{return(await execute(command,args,{env:clean.env,encoding:'utf8',windowsHide:true,timeout:10000})).stdout.trim();}
    catch(error){throw hostControlFailure(capture.host,args,error,clean.env);}finally{release();}
  };
  const version=existing?.version??(dependencies.version?await dependencies.version(exe,clean.env):await probeVersion());
  dependencies.guard?.();

  const state=readProfiles(home,true),runtime=readRuntime(),owned=initiallyOwned||!!runtime;
  const known=launchSourceObservations(state),latest=known.findLast(value=>session(value)&&generation(value));
  const current=[...state.profiles,...known].find(generation);
  if(!isDeepStrictEqual(sources.filter(session),known.filter(session))){
    if(latest&&!isDeepStrictEqual(previous,latest)&&(latest.owned||!owned))return cached(state,latest);
    throw new BridgeError('launch_capture_unverified','核验期间窗口启动来源已改变，未覆盖新记录。');
  }
  if(initialRuntime&&initialRuntime.id!==runtime?.id||existing&&!current)
    throw new BridgeError('launch_capture_unverified','核验期间原生代次的启动证明已改变，未记录旧环境。');
  const stable=runtime?.executable||exe,kind=owned?(latest?.kind??(runtime?'managed':undefined)):undefined;

  const proof=runtime?.configHome?runtime:latest?.kind?latest:undefined;
  const managed=proof?.configHome&&sameDirectory(proof.configHome,capturedHome)?proof:undefined;
  const configHome=managed?.configHome??capturedHome,configHomeExplicit=managed?.configHomeExplicit??capturedExplicit;
  const observed=kind&&known.findLast(value=>sameObservationSession(value,captured)&&value.kind===kind&&value.exe===stable&&profileMatchesLogin(value,configHome,configHomeExplicit));
  const priorId=owned?latest?.owned&&latest.kind===kind&&profileMatchesLogin(latest,configHome,configHomeExplicit)?latest.id:undefined:current?.id;
  const value:LaunchProfile={id:observed?.id??priorId??randomUUID(),host:capture.host,exe:stable,version:current?.version??version,configHome,configHomeExplicit,cwd:peer.cwd,env:kind?{}:clean.env as Record<string,string>,sourceSession:peer.sessionId!,sourcePid:native.pid,sourceGeneration:native.startedAt,capturedAt:Date.now(),dropped:clean.report.dropped,...(kind?{kind}:{})};
  if(owned)state.profiles=state.profiles.filter(item=>item.host!==capture.host||item.sourceSession!==capture.sessionId);
  else updateUserProfile(state,value);
  observeLaunch(state,{...value,owned});
  saveProfiles(home,state);
  if(owned)return{configHome,owned:true};
  return{configHome,profile:value,owned:false};
}

export async function currentLaunchCapture(host:Host,sessionId:string,native:{pid:number;procStart:string}):Promise<LaunchCapture>{
  const source=await processIdentity(process.pid);
  return{host,sessionId,nativePid:native.pid,nativeGeneration:native.procStart,sourcePid:process.pid,sourceGeneration:source.startedAt,env:Object.fromEntries(Object.entries(process.env).filter((value):value is [string,string]=>typeof value[1]==='string'))};
}


export function recordManagedSessionLaunch(home:string,sessionId:string,cwd:string,runtime:ManagedRuntime):void{
  if(runtime.kind!=='owned'||runtime.state!=='ready'||!runtime.dedicated||!runtime.executable||!runtime.configHome||!runtime.pid||!runtime.procStart)return;
  const previousLaunch=(state:ProfileState)=>{
    const previous=launchSourceObservations(state).findLast(value=>value.host==='codex'&&value.sourceSession===sessionId&&value.kind==='managed');
    return previous&&previous.exe===runtime.executable&&profileMatchesLogin(previous,runtime.configHome,runtime.configHomeExplicit)?previous:undefined;
  };
  const unchanged=(record:LaunchProfile|undefined)=>record&&record.sourcePid===runtime.pid&&record.sourceGeneration===runtime.procStart&&
    (runtime.configHomeExplicit===undefined||record.configHomeExplicit===runtime.configHomeExplicit);
  if(unchanged(previousLaunch(readProfiles(home,false))))return;
  const state=readProfiles(home,true),stable=previousLaunch(state);
  if(unchanged(stable))return;
  const configHomeExplicit=runtime.configHomeExplicit??stable?.configHomeExplicit;
  const value:LaunchProfile={id:stable?.id??randomUUID(),host:'codex',kind:'managed',exe:runtime.executable,version:runtime.version??'版本未知',configHome:runtime.configHome,configHomeExplicit,cwd,env:{},sourceSession:sessionId,sourcePid:runtime.pid,sourceGeneration:runtime.procStart,capturedAt:Date.now(),dropped:[]};
  observeLaunch(state,{...value,owned:true});saveProfiles(home,state);
}


export async function captureDaemonLaunch(home:string,peer:Pick<Peer,'sessionId'|'cwd'>,endpoint:Pick<Endpoint,'daemon'|'pid'|'procStart'|'configHome'|'configHomeExplicit'>,dependencies:{identity?:typeof processIdentity;daemon?:typeof codexIsManagedDaemon;version?:(exe:string)=>Promise<string>;guard?:()=>void}={}):Promise<LaunchProfile|undefined>{
  if(!peer.sessionId||!endpoint.daemon||!endpoint.pid||!endpoint.procStart||!endpoint.configHome)return;
  const session=(value:LaunchProfile)=>value.host==='codex'&&value.sourceSession===peer.sessionId;
  const matches=(value:LaunchProfile)=>session(value)&&value.kind==='daemon'&&value.sourcePid===endpoint.pid&&value.sourceGeneration===endpoint.procStart&&sameLiteralPath(value.configHome,endpoint.configHome!)&&(endpoint.configHomeExplicit===undefined||value.configHomeExplicit===endpoint.configHomeExplicit);
  const sources=launchSourceObservations(profileState(home)),previous=sources.find(matches);
  if(previous)return previous;
  const identity=dependencies.identity??processIdentity,native=await identity(endpoint.pid);
  if(native.startedAt!==endpoint.procStart||!native.image||!await(dependencies.daemon??codexIsManagedDaemon)(native))throw new BridgeError('launch_capture_unverified','共享 daemon 的映像或进程代次无法核验，未记录。');
  const exe=relaunchHostImage(native.image,'codex');
  const generation=(value:LaunchProfile)=>value.kind==='daemon'&&value.sourcePid===native.pid&&value.sourceGeneration===native.startedAt&&value.exe===exe;
  const existing=sources.find(generation);
  const version=existing?.version??await(dependencies.version??(async file=>{const release=await acquireHostControl(file);try{return(await execute(file,['--version'],{env:neutralEnvironment().env,windowsHide:true,timeout:8000})).stdout.trim();}finally{release();}}))(exe);
  if((await identity(endpoint.pid)).startedAt!==endpoint.procStart)throw new BridgeError('launch_capture_unverified','共享 daemon 在记录期间改变，未记录旧入口。');
  dependencies.guard?.();
  const current=readProfiles(home,true),known=launchSourceObservations(current),registered=known.find(matches);
  if(registered)return registered;
  const latest=known.find(generation);
  if(existing&&!latest||!isDeepStrictEqual(sources.filter(session),known.filter(session)))
    throw new BridgeError('launch_capture_unverified','核验期间 daemon 启动来源已改变，未记录旧入口。');
  const value:LaunchProfile={id:randomUUID(),host:'codex',kind:'daemon',exe,version:latest?.version??version,configHome:endpoint.configHome,configHomeExplicit:endpoint.configHomeExplicit,cwd:peer.cwd,env:{},sourceSession:peer.sessionId,sourcePid:native.pid,sourceGeneration:native.startedAt,capturedAt:Date.now(),dropped:[]};
  observeLaunch(current,{...value,owned:true});saveProfiles(home,current);return value;
}
