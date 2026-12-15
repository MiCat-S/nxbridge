import { existsSync, statSync, type BigIntStats } from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { isDeepStrictEqual, promisify } from 'node:util';
import {directoryKey,readJson,sameDirectory} from '../shared/files.js';
import {atomicWriteText} from '../storage/atomic-file.js';
import { processAncestors, processIdentity, codexIsManagedDaemon } from '../process/process.js';
import { cleanInstanceEnvironment, neutralEnvironment, configHomeFor } from '../process/environment.js';
import {BridgeError} from '../shared/errors.js';
import {type Host,type Peer,type Endpoint} from '../types.js';
import { acquireHostControl, hostControlFailure } from './host-control.js';
import { managedLaunchRuntime, type ManagedRuntime } from './managed-runtimes.js';
import { relaunchHostImage } from './host-image.js';
import {profileVersionSupported} from './host-version.js';
import { commandDiagnostics } from '../shared/diagnostic-redaction.js';
import {HOST_METADATA} from '../shared/host-metadata.js';

const execute=promisify(execFile);
export interface LaunchProfile {id:string;host:Host;exe:string;version:string;configHome:string;cwd:string;env:Record<string,string>;sourceSession:string;sourcePid:number;sourceGeneration:string;capturedAt:number;dropped:string[];kind?:'daemon'|'managed';owned?:boolean}
export interface LaunchProfileSource {sessionId:string;kind:'captured'|'daemon'|'managed'|'owned'}
export interface LaunchProfileAffinity {executable?:string;profileId?:string;profileSource?:LaunchProfileSource}
export type LaunchProfileDecision='fallback'|'legacy_ambiguous';
export interface ProfileState {version:1;profiles:LaunchProfile[];observations?:LaunchProfile[];sourceObservations?:LaunchProfile[];preferred:Partial<Record<Host,string>>}
export interface LaunchCapture {host:Host;sessionId:string;nativePid:number;nativeGeneration:string;sourcePid:number;sourceGeneration:string;env:Record<string,string>;force?:boolean}
export const launchProfilesFile=(home:string)=>path.join(home,'launch-profiles.json');
let snapshot:{file:string;stat:BigIntStats;state:ProfileState}|undefined;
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
    queueMicrotask(()=>{snapshot=undefined;});
    return state;
  }
  throw new BridgeError('launch_profile_changed','读取期间启动记录持续变化，请重试。');
}
export function profileState(home:string):ProfileState{
  return{...readProfiles(home,false)};
}
export function profileMetadata(profile:LaunchProfile){
  const {env,version,...metadata}=profile;

  return{...metadata,version:commandDiagnostics([],env).text(version),variableCount:Object.keys(env).length};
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

export function currentLaunchProfileSource(state:ProfileState,host:Host,source:LaunchProfileSource|undefined,configHome?:string):LaunchProfile|undefined{
  if(!source)return;
  let latest:LaunchProfile|undefined;
  for(const record of [...launchSourceObservations(state),...state.profiles])if(record.host===host&&record.sourceSession===source.sessionId&&sourceKind(record)===source.kind
    &&(!latest||record.capturedAt>latest.capturedAt)&&(!configHome||sameDirectory(record.configHome,configHome)))latest=record;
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
  const old=state.profiles.find(value=>value.host===profile.host&&sameDirectory(value.exe,profile.exe)&&sameDirectory(value.configHome,profile.configHome)&&sameDirectory(value.cwd,profile.cwd));
  if(old)profile.id=old.id;state.profiles=state.profiles.filter(value=>value.id!==profile.id);state.profiles.push(profile);
}
export function profileAvailability(profile:LaunchProfile){
  return checkAvailability(profile,relaunchHostImage(profile.exe,profile.host),existsSync);
}
function checkAvailability(profile:LaunchProfile,executable:string,exists:(file:string)=>boolean){
  const reason=!exists(executable)?'exe_missing':!exists(profile.configHome)?'home_missing':!exists(profile.cwd)?'cwd_missing':undefined;
  const labels={exe_missing:'程序已不存在',home_missing:'配置目录已不存在',cwd_missing:'项目目录已不存在'};
  return{available:!reason,executable,...(executable!==profile.exe?{updatedFrom:profile.exe}:{}),...(reason?{reason,label:labels[reason]}:{})};
}
function byPath<T extends string|boolean>(read:(file:string)=>T){
  const entries=new Map<string,T>();
  return (file:string)=>{
    const prior=entries.get(file);if(prior!==undefined)return prior;
    const value=read(file);entries.set(file,value);return value;
  };
}


export function launchProfiles(home:string,host:Host,state=profileState(home)){
  const observations=latestLaunchObservations(state);
  let choose:ReturnType<typeof userProfileSelector>|undefined;
  return{home,host,state,observations,choose:(cwd:string)=>(choose??=userProfileSelector(host,state,observations))(cwd)};
}

export function chooseUserProfile(home:string,host:Host,cwd:string,state=profileState(home)){
  return launchProfiles(home,host,state).choose(cwd);
}

function userProfileSelector(host:Host,state:ProfileState,observations:LaunchProfile[]){
  const profiles=state.profiles.filter(value=>value.host===host).sort((a,b)=>b.capturedAt-a.capturedAt),session=state.preferred[host];
  const paired=session?profiles.find(value=>value.sourceSession===session):undefined;
  const candidates=[...profiles,...observations.filter(value=>value.host===host&&!!value.kind)];
  const key=byPath(directoryKey),exists=byPath(existsSync),image=byPath(file=>relaunchHostImage(file,host));
  const same=(a:string,b:string)=>a===b||key(a)===key(b);
  const availabilityOf=(value:LaunchProfile)=>checkAvailability(value,image(value.exe),exists);
  return (cwd:string):{profile?:LaunchProfile;configHome?:string;notes:string[]}=>{
    if(paired)return{profile:paired,notes:same(paired.cwd,cwd)?[]:[`沿用当前配对窗口的启动环境（记录自 ${paired.cwd}）；新会话在 ${cwd} 中启动。`]};


    let profile=profiles.find(value=>same(value.cwd,cwd))??profiles.find(value=>exists(value.cwd));
    if(!profile)return{configHome:profiles[0]?.configHome,notes:profiles.length?[`之前记录的 ${host} 启动方式都来自已不存在的项目目录，这次改用${process.platform==='win32'?'系统保存的环境变量和 PATH':'当前进程继承并过滤会话变量后的环境和 PATH'}启动。以后你在常用项目里正常打开 ${host} 时，会自动重新记录。`]:[]};
    const original=profile,availability=availabilityOf(profile);

    if(availability.available&&availability.updatedFrom)return{profile,notes:same(profile.cwd,cwd)?[]:[`这个目录没有启动记录，沿用 ${profile.cwd} 的记录；新会话在 ${cwd} 中启动。`]};
    const usable=(value:LaunchProfile)=>same(value.configHome,original.configHome)&&availabilityOf(value).available;
    if(!availability.available){
      profile=candidates.find(value=>same(value.cwd,cwd)&&usable(value))??candidates.find(usable);
      if(!profile)return{configHome:original.configHome,notes:[`之前记录的 ${host} 程序都已不存在，这次改用${process.platform==='win32'?'系统保存的环境变量和 PATH':'当前进程继承并过滤会话变量后的环境和 PATH'}中的 ${host}，配置目录仍是 ${original.configHome}。以后你正常打开 ${host} 时，会自动记下新的程序位置。`]};
    }

    for(const candidate of candidates)if(profileVersionSupported(candidate.version,profile.version)&&!profileVersionSupported(profile.version,candidate.version)&&usable(candidate))profile=candidate;
    return{profile,notes:[...(!availability.available?[`之前选用的 ${host} 记录已不可用（${availability.label}），改用同一配置目录下的另一份记录：${image(profile.exe)}（记录自 ${profile.cwd}）。`]:[]),...(same(profile.cwd,cwd)?[]:[`这个目录没有启动记录，沿用 ${profile.cwd} 的记录；新会话在 ${cwd} 中启动。`])]};
  };
}

export async function captureUserLaunch(home:string,capture:LaunchCapture,peer:Peer,expectedPid?:number|null,dependencies:{ancestors?:typeof processAncestors;version?:(exe:string,env:NodeJS.ProcessEnv)=>Promise<string>;owned?:boolean;guard?:()=>void}={}):Promise<{configHome:string;profile?:LaunchProfile;owned:boolean;cached?:boolean}>{
  const initial=profileState(home);
  const readRuntime=()=>capture.host==='codex'?managedLaunchRuntime(home,capture.nativePid,capture.nativeGeneration):undefined;
  const initialRuntime=readRuntime();
  const captured={host:capture.host,sourceSession:capture.sessionId,sourcePid:capture.nativePid,sourceGeneration:capture.nativeGeneration};
  const sources=launchSourceObservations(initial);
  const session=(value:LaunchProfile)=>sameObservationSession(value,captured);
  const generation=(value:LaunchProfile)=>value.host===capture.host&&sameObservationGeneration(value,captured);
  const previous=sources.findLast(value=>session(value)&&generation(value));
  const initiallyOwned=!!previous?.owned||!!dependencies.owned||peer.owner==='nxbridge'||!!capture.env.NXBRIDGE_OWNED_LAUNCH||!!initialRuntime;
  const cached=(state:ProfileState,record:LaunchProfile)=>({configHome:record.configHome,owned:!!record.owned,cached:true,profile:record.owned?undefined:state.profiles.find(value=>session(value)&&generation(value))});

  if(previous&&!capture.force&&(!expectedPid||expectedPid===capture.nativePid)&&!!previous.owned===initiallyOwned)return cached(initial,previous);
  const chain=await(dependencies.ancestors??processAncestors)(capture.sourcePid,16),nativeIndex=chain.findIndex(value=>value.pid===capture.nativePid&&value.startedAt===capture.nativeGeneration),source=chain[0],native=chain[nativeIndex];
  if(!source||source.startedAt!==capture.sourceGeneration||!native||!new RegExp('^'+capture.host+'(?:\\.exe)?$','i').test(native.name)||expectedPid&&expectedPid!==native.pid||chain.slice(0,nativeIndex).some(value=>/^(?:cmd|powershell|pwsh|bash|zsh|sh)(?:\.exe)?$/i.test(value.name)))throw new BridgeError('launch_capture_unverified','无法确认这份启动环境来自该窗口自身，未记录。');
  const homeVariable=HOST_METADATA[capture.host].homeVariable;
  const scopedHome=homeVariable?capture.env[homeVariable]:undefined;
  const configHome=scopedHome?path.resolve(peer.cwd,scopedHome):configHomeFor(capture.host,capture.env);
  const exe=native.launchImage??native.image;
  if(!exe||!path.isAbsolute(exe)||!existsSync(exe))throw new BridgeError('launch_image_missing','无法确认该窗口实际运行的程序路径，未记录启动环境。');
  const clean=cleanInstanceEnvironment(capture.env),existing=[...initial.profiles,...sources].find(generation);
  const probeVersion=async()=>{const release=await acquireHostControl(exe!);try{return(await execute(exe!,['--version'],{env:clean.env,encoding:'utf8',windowsHide:true,timeout:10000})).stdout.trim();}catch(error){throw hostControlFailure(capture.host,['--version'],error,clean.env);}finally{release();}};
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
  const observed=kind&&known.findLast(value=>sameObservationSession(value,captured)&&value.kind===kind&&value.exe===stable&&sameDirectory(value.configHome,configHome));
  const priorId=owned?latest?.owned&&latest.kind===kind?latest.id:undefined:current?.id;
  const value:LaunchProfile={id:observed?.id??priorId??randomUUID(),host:capture.host,exe:stable,version:current?.version??version,configHome,cwd:peer.cwd,env:kind?{}:clean.env as Record<string,string>,sourceSession:peer.sessionId!,sourcePid:native.pid,sourceGeneration:native.startedAt,capturedAt:Date.now(),dropped:clean.report.dropped,...(kind?{kind}:{})};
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
  const state=readProfiles(home,true),previous=launchSourceObservations(state).findLast(value=>value.host==='codex'&&value.sourceSession===sessionId&&value.kind==='managed');
  const stable=previous&&previous.exe===runtime.executable&&sameDirectory(previous.configHome,runtime.configHome)?previous:undefined;
  if(stable?.sourcePid===runtime.pid&&stable.sourceGeneration===runtime.procStart)return;
  const value:LaunchProfile={id:stable?.id??randomUUID(),host:'codex',kind:'managed',exe:runtime.executable,version:runtime.version??'版本未知',configHome:runtime.configHome,cwd,env:{},sourceSession:sessionId,sourcePid:runtime.pid,sourceGeneration:runtime.procStart,capturedAt:Date.now(),dropped:[]};
  observeLaunch(state,{...value,owned:true});saveProfiles(home,state);
}


export async function captureDaemonLaunch(home:string,peer:Pick<Peer,'sessionId'|'cwd'>,endpoint:Pick<Endpoint,'daemon'|'pid'|'procStart'|'configHome'>,dependencies:{identity?:typeof processIdentity;daemon?:typeof codexIsManagedDaemon;version?:(exe:string)=>Promise<string>;guard?:()=>void}={}):Promise<LaunchProfile|undefined>{
  if(!peer.sessionId||!endpoint.daemon||!endpoint.pid||!endpoint.procStart||!endpoint.configHome)return;
  const session=(value:LaunchProfile)=>value.host==='codex'&&value.sourceSession===peer.sessionId;
  const matches=(value:LaunchProfile)=>session(value)&&value.kind==='daemon'&&value.sourcePid===endpoint.pid&&value.sourceGeneration===endpoint.procStart&&sameDirectory(value.configHome,endpoint.configHome!);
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
  const value:LaunchProfile={id:randomUUID(),host:'codex',kind:'daemon',exe,version:latest?.version??version,configHome:endpoint.configHome,cwd:peer.cwd,env:{},sourceSession:peer.sessionId,sourcePid:native.pid,sourceGeneration:native.startedAt,capturedAt:Date.now(),dropped:[]};
  observeLaunch(current,{...value,owned:true});saveProfiles(home,current);return value;
}
