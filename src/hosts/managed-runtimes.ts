import {fileWork} from '../shared/workload.js';
import path from 'node:path';
import { existsSync, readdirSync, unlinkSync,readFileSync,statSync,type BigIntStats } from 'node:fs';
import {randomBytes} from 'node:crypto';
import {atomicJson,readJson} from '../shared/files.js';
import { managedMarker } from '../install/installation.js';
import {BridgeError} from '../shared/errors.js';
import {atomicWriteText} from '../storage/atomic-file.js';
import {stateDirectory} from '../storage/state-directory.js';
import { ownedContainerComplete, ownedProcesses, ownedRecordState, ownedRecordPredatesBoot, currentLinuxBootId, type OwnedProcessRecord } from '../process/owned-processes.js';
import { probeProcesses } from '../process/process.js';
import { ownedProcessState, type OwnedIdentity, type ProcessState } from '../process/process-stop.js';
import type { SessionProfile } from './codex/codex-session-profile.js';
import type { LaunchProfileAffinity, LaunchProfileDecision } from './launch-profiles.js';

export interface ManagedRuntime extends LaunchProfileAffinity {
  id:string;peerId?:string;owner:string;kind:'owned'|'legacy';state:'starting'|'ready'|'failed';
  endpoint:string;pid?:number;procStart?:string;wrapperPid?:number;wrapperProcStart?:string;
  generationFormat?:OwnedIdentity['generationFormat'];wrapperGenerationFormat?:OwnedIdentity['generationFormat'];
  configHome?:string;launchMethod?:string;createdAt:number;error?:string;failureCode?:string;launchSettled?:boolean;bootstrapRevision?:string;

  launchReady?:true;

  nativeExited?:true;

  posixLaunchOwner?:OwnedIdentity;
  dedicated?:boolean;launchCommandKey?:string;version?:string;sessionId?:string;authenticatedLoopback?:boolean;

  unregisteredCreation?:{attempt:string;cwd:string};
  profileSourceDecision?:LaunchProfileDecision;

  launchEnvironment?:{path?:string;pathExt?:string};
  sessionVerification?:{sessionId:string;profile:SessionProfile;restartSourceId?:string};
  coldResumeUnconfirmed?:{sessionId:string;pid:number;procStart:string;attempts?:1|2;transportClosed?:boolean;broker?:OwnedIdentity;connectionId?:string};

  subscriptionRepair?:{sessionId:string;pid:number;procStart:string;turnId:string;attempts:number;submittedAt:number;
    requestId:string;broker:OwnedIdentity;outcome:'pending'|'rejected'|'closed'|'superseded'|'uncertain'};
  childControlChecks?:{pid:number;procStart:string;pending:Record<string,string>};
  threadUnloadDelaySecs?:number;bootId?:string;
}
export interface RuntimeRecord {file:string;value:ManagedRuntime}


export function sameCreationRuntime(saved:ManagedRuntime,current?:ManagedRuntime):boolean{
  return !!current&&current.id===saved.id&&current.kind===saved.kind&&current.peerId===saved.peerId&&
    current.endpoint===saved.endpoint&&current.dedicated===saved.dedicated&&current.bootId===saved.bootId&&
    current.pid===saved.pid&&current.procStart===saved.procStart&&current.generationFormat===saved.generationFormat&&
    current.wrapperPid===saved.wrapperPid&&current.wrapperProcStart===saved.wrapperProcStart&&current.wrapperGenerationFormat===saved.wrapperGenerationFormat&&
    current.posixLaunchOwner?.pid===saved.posixLaunchOwner?.pid&&current.posixLaunchOwner?.startedAt===saved.posixLaunchOwner?.startedAt&&
    current.posixLaunchOwner?.generationFormat===saved.posixLaunchOwner?.generationFormat&&current.sessionId===saved.sessionId&&
    current.unregisteredCreation?.attempt===saved.unregisteredCreation?.attempt&&current.unregisteredCreation?.cwd===saved.unregisteredCreation?.cwd;
}
type RuntimeSelector={peerId?:string;endpoint?:string;id?:string};


export function provedManagedSessionLaunch(peerId:string|undefined,sessionId:string|undefined,prior:ManagedRuntime|undefined):boolean{
  return !!(peerId&&sessionId&&prior?.peerId===peerId&&prior.sessionId===sessionId&&prior.kind==='owned'
    &&(prior.state==='ready'||prior.launchReady===true)&&prior.dedicated&&prior.pid&&prior.procStart&&prior.executable&&prior.configHome);
}

export function managedSessionLaunchAffinity(peerId:string|undefined,sessionId:string|undefined,prior:ManagedRuntime|undefined,affinity?:LaunchProfileAffinity):LaunchProfileAffinity{

  const confirmed=prior&&provedManagedSessionLaunch(peerId,sessionId,prior)?prior:affinity;
  const legacy=!confirmed&&prior&&prior.peerId===peerId&&prior.sessionId===sessionId&&(prior.state==='ready'||prior.launchReady)?prior:undefined;
  const source=confirmed??legacy;
  return {executable:source?.executable,profileId:source?.profileId,profileSource:confirmed?.profileSource,
    ...(source?.configHomeExplicit===undefined?{}:{configHomeExplicit:source.configHomeExplicit}),
    ...(source?.configHomeKey?{configHomeKey:source.configHomeKey}:{})};
}

function preserveRuntimeReadiness(runtime:ManagedRuntime):ManagedRuntime{
  if(runtime.kind==='owned'&&runtime.state==='ready')runtime.launchReady=true;
  if(runtime.state!=='failed')delete runtime.nativeExited;
  return runtime;
}


export function preparedLaunchEnvironment(env:NodeJS.ProcessEnv):NonNullable<ManagedRuntime['launchEnvironment']>{
  const value=(name:string)=>Object.entries(env).find(([key])=>process.platform==='win32'?key.toUpperCase()===name:key===name)?.[1];
  const path=value('PATH'),pathExt=value('PATHEXT');
  return{...(path!==undefined?{path}:{}),...(pathExt!==undefined?{pathExt}:{})};
}

export function writeExistingRuntime({file,value}:RuntimeRecord):void{
  invalidateRuntime(file);
  if(value.kind==='owned'){atomicJson(file,preserveRuntimeReadiness(value));return;}
  const {id,owner,kind,state,...legacy}=value;
  atomicJson(file,legacy);
}
export const runtimeDirectory=(home:string)=>path.join(home,'run','runtimes');
const tokenFile=(home:string,id:string)=>runtimeFile(home,id).replace(/\.json$/,'.token');
export function createRuntimeToken(home:string,value:ManagedRuntime):string{
  if(!value.authenticatedLoopback||!/^ws:\/\/127\.0\.0\.1:\d+$/.test(value.endpoint))throw new BridgeError('runtime_record_invalid','认证后台必须绑定本地回环地址。');
  const file=tokenFile(home,value.id);atomicWriteText(file,randomBytes(32).toString('hex'),{exclusive:true});return file;
}

export function managedRuntimeToken(home:string,endpoint:string):string|undefined{
  if(!/^ws:\/\/127\.0\.0\.1:\d+$/.test(endpoint))return;
  const runtime=runtimeFor(home,{endpoint},runtimeSnapshot(home))?.value;if(!runtime?.authenticatedLoopback)return;
  if(runtime.state==='failed'||!runtime.pid||!runtime.procStart||runtimePredatesBoot(runtime))throw new BridgeError('runtime_endpoint_unverified','后台原生代次尚未核验，未使用认证凭证。');
  const token=readFileSync(tokenFile(home,runtime.id),'utf8').trim();
  if(!/^[a-f0-9]{64}$/i.test(token))throw new BridgeError('runtime_token_invalid','托管后台的认证凭证损坏，已保留该后台；请等它正常退出后重新创建。');
  return token;
}
export async function assertManagedRuntimeEndpoint(home:string,endpoint:string,verified?:{pid:number;procStart:string},validate?:()=>void):Promise<void>{
  if(!/^ws:\/\/127\.0\.0\.1:\d+$/.test(endpoint))return;
  const records=await reconcileManagedRuntimeConflicts(home,{endpoint},{validate});
  const runtime=runtimeFor(home,{endpoint},records.records)?.value;if(!runtime?.authenticatedLoopback)return;
  const known=records.states.get(runtime.id)??(verified&&verified.pid===runtime.pid&&verified.procStart===runtime.procStart?'alive':undefined);
  if(runtime.state==='failed'||!runtime.pid||!runtime.procStart||await managedRuntimeNativeState(home,runtime,known)!=='alive')throw new BridgeError('runtime_endpoint_unverified','认证后台的原生进程代次未确认存活，未连接或发送凭证。');
}
export async function managedRemoteAuthentication(home:string,args:string[]):Promise<{args:string[];env:Record<string,string>} >{
  let endpoint:string|undefined;for(let index=0;index<args.length;index++){if(args[index]==='--')break;if(args[index]==='--remote')endpoint=args[index+1];else if(args[index]!.startsWith('--remote='))endpoint=args[index]!.slice(9);}
  if(!endpoint||args.some(arg=>arg==='--remote-auth-token-env'||arg.startsWith('--remote-auth-token-env=')))return{args,env:{}};
  await assertManagedRuntimeEndpoint(home,endpoint);
  const token=managedRuntimeToken(home,endpoint);return token?{args:['--remote-auth-token-env','NXBRIDGE_CODEX_REMOTE_TOKEN',...args],env:{NXBRIDGE_CODEX_REMOTE_TOKEN:token}}:{args,env:{}};
}
export function runtimeFile(home:string,id:string):string{
  if(!/^[a-f0-9-]{36}$/i.test(id))throw new BridgeError('runtime_identity_invalid','运行时标识无效。');
  return path.join(runtimeDirectory(home),id+'.json');
}
export function saveManagedRuntime(home:string,value:ManagedRuntime):void{
  const file=runtimeFile(home,value.id);
  if(!existsSync(file)&&value.bootId===undefined){const bootId=currentLinuxBootId();if(bootId)value.bootId=bootId;}
  invalidateRuntime(file);
  stateDirectory(runtimeDirectory(home),0o700);atomicJson(file,preserveRuntimeReadiness(value));
}

interface CachedRuntime {stat:BigIntStats;value:ManagedRuntime}

let runtimeFiles=new Map<string,CachedRuntime>();
const observations=new Map<string,{records?:RuntimeRecord[]}>();


export function withRuntimeObservation<T>(home:string,work:()=>T):T{
  if(observations.has(home))return work();
  observations.set(home,{});
  try{return work();}finally{observations.delete(home);}
}
function invalidateRuntime(file:string):void{
  runtimeFiles.delete(path.resolve(file));

  for(const observation of observations.values())observation.records=undefined;
}
function observedRuntimes(home:string):RuntimeRecord[]{
  const observation=observations.get(home);
  if(!observation)return runtimeSnapshot(home);
  return observation.records??=runtimeSnapshot(home);
}
const sameRuntimeFile=(a:BigIntStats,b:BigIntStats)=>a.dev===b.dev&&a.ino===b.ino&&a.size===b.size&&a.mtimeNs===b.mtimeNs&&a.ctimeNs===b.ctimeNs;
function readRuntime(file:string,owner:string,name?:string):ManagedRuntime{
  if(name===undefined){
    const value=readJson<Omit<ManagedRuntime,'id'|'owner'|'kind'|'state'>>(file);
    return {...value,id:'legacy',owner,kind:'legacy',state:value.nativeExited?'failed':'ready'};
  }
  const value=readJson<ManagedRuntime>(file);
  if(value.id+'.json'!==name||value.owner!==owner)throw new BridgeError('runtime_record_invalid','运行时记录身份不符，请保留后检查：'+file);
  return preserveRuntimeReadiness(value);
}


function runtimeSnapshot(home:string):RuntimeRecord[]{
  fileWork.runtimeDirScans++;
  const observation=observations.get(home);
  if(observation)observation.records=undefined;
  const directory=runtimeDirectory(home),owner=managedMarker(home),result:RuntimeRecord[]=[],next=new Map<string,CachedRuntime>();
  function current(file:string,name?:string):ManagedRuntime|undefined{
    const key=path.resolve(file),cached=runtimeFiles.get(key);
    let before=statSync(file,{bigint:true,throwIfNoEntry:false});
    if(!before)return;
    if(cached&&cached.value.owner===owner&&sameRuntimeFile(before,cached.stat)){next.set(key,cached);return cached.value;}

    for(let attempt=0;attempt<2;attempt++){
      const value=readRuntime(file,owner,name),stat=statSync(file,{bigint:true});
      if(sameRuntimeFile(before,stat)){
        if(stat.ino)next.set(key,{stat,value});
        return value;
      }
      before=stat;
    }
    throw new BridgeError('runtime_changed','读取期间运行时记录持续变化，请重试：'+file);
  }
  let names:string[];
  try{names=readdirSync(directory);}catch(error){
    if((error as NodeJS.ErrnoException).code!=='ENOENT')throw error;
    names=[];
  }
  for(const name of names){
    if(!/^[a-f0-9-]{36}\.json$/i.test(name))continue;
    const file=path.join(directory,name);
    try{
      const value=current(file,name);
      if(value)result.push({file,value});
    }catch(error){
      if((error as NodeJS.ErrnoException).code==='ENOENT')continue;
      if(error instanceof BridgeError)throw error;
      throw new BridgeError('runtime_record_invalid','运行时记录无法读取，请保留后检查：'+file);
    }
  }
  const legacy=path.join(home,'run','codex-runtime.json'),value=current(legacy);
  if(value&&!result.some(r=>r.value.endpoint===value.endpoint&&r.value.pid&&r.value.pid===value.pid&&r.value.procStart&&r.value.procStart===value.procStart))
    result.push({file:legacy,value});
  runtimeFiles=next;
  return result;
}
export function managedRuntimes(home:string):RuntimeRecord[]{
  const records=runtimeSnapshot(home),observation=observations.get(home);

  if(observation)observation.records=records;
  return structuredClone(records);
}

export function observedRuntimeDuplicates(home:string,ids:readonly string[]){
  const records=observedRuntimes(home);
  if(records.length<2)return;
  const byPeer=new Map<string,ManagedRuntime[]>();
  for(const {value} of records){
    if(!value.peerId||value.nativeExited)continue;
    const pending=byPeer.get(value.peerId);
    if(pending)pending.push(value);else byPeer.set(value.peerId,[value]);
  }
  const duplicates=ids.flatMap(id=>{
    const pending=byPeer.get(id);
    return pending&&pending.length>=2?[{id,pending}]:[];
  });
  if(duplicates.length)return structuredClone({records,duplicates});
}

export function managedLaunchRuntime(home:string,pid:number,procStart:string):Pick<ManagedRuntime,'id'|'executable'|'configHome'|'configHomeExplicit'>|undefined{
  let match:ManagedRuntime|undefined;
  for(const {value} of runtimeSnapshot(home))if(value.pid===pid&&value.procStart===procStart){
    if(match)throw new BridgeError('runtime_ambiguous','该原生进程有多个托管记录，未记录启动环境。');
    match=value;
  }
  return match&&{id:match.id,executable:match.executable,configHome:match.configHome,configHomeExplicit:match.configHomeExplicit};
}
function matchesSelector(value:ManagedRuntime,selector:RuntimeSelector):boolean{
  return (selector.peerId===undefined||value.peerId===selector.peerId)&&(selector.endpoint===undefined||value.endpoint===selector.endpoint)&&(selector.id===undefined||value.id===selector.id);
}
export function runtimeFor(home:string,selector:RuntimeSelector,records?:readonly RuntimeRecord[]):RuntimeRecord|undefined{
  let active:RuntimeRecord|undefined,latest:RuntimeRecord|undefined;
  for(const record of records??observedRuntimes(home)){
    if(!matchesSelector(record.value,selector))continue;
    if(record.value.nativeExited){
      if(!latest||record.value.createdAt>latest.value.createdAt)latest=record;
    }else{
      if(active)throw new BridgeError('runtime_ambiguous','该成员有多个尚未核验结束的运行时，未启动第二个。');
      active=record;
    }
  }
  const selected=active??latest;
  return selected&&!records?structuredClone(selected):selected;
}

type ProbeIdentity=Pick<ManagedRuntime,'pid'|'procStart'|'generationFormat'>;
interface ProbeRequest {endpoint:string;resolve:(identity:ProbeIdentity|undefined)=>void;reject:(error:unknown)=>void}
const probeBatches=new Map<string,ProbeRequest[]>();

export function probeRuntimeIdentity(home:string,endpoint:string):Promise<ProbeIdentity|undefined>{
  return new Promise((resolve,reject)=>{
    const pending=probeBatches.get(home);
    if(pending){pending.push({endpoint,resolve,reject});return;}
    const batch:ProbeRequest[]=[{endpoint,resolve,reject}];probeBatches.set(home,batch);
    queueMicrotask(()=>{
      probeBatches.delete(home);
      let records:RuntimeRecord[];
      try{records=runtimeSnapshot(home);}catch(error){for(const request of batch)request.reject(error);return;}
      for(const request of batch)try{
        const value=runtimeFor(home,{endpoint:request.endpoint},records)?.value;
        request.resolve(value&&{pid:value.pid,procStart:value.procStart,generationFormat:value.generationFormat});
      }catch(error){request.reject(error);}
    });
  });
}

const loopbackEndpoint=/^ws:\/\/127\.0\.0\.1:\d+$/;
const authenticatedRuntime=(runtime?:ManagedRuntime)=>runtime?.kind==='owned'&&runtime.state!=='failed'&&runtime.authenticatedLoopback===true&&!runtimePredatesBoot(runtime);

export function endpointRuntime(home:string,endpoint:string){
  const runtime=runtimeFor(home,{endpoint})?.value;
  const local=endpoint.startsWith('unix://')||loopbackEndpoint.test(endpoint)&&authenticatedRuntime(runtime);
  return{runtime,local};
}

export function localCodexEndpoint(home:string|undefined,endpoint:string):boolean{
  if(endpoint.startsWith('unix://'))return true;
  if(!home||!loopbackEndpoint.test(endpoint))return false;
  try{return authenticatedRuntime(runtimeFor(home,{endpoint},observedRuntimes(home))?.value);}catch{return false;}
}
export function removeManagedRuntime(record:RuntimeRecord):void{
  invalidateRuntime(record.file);
  if(!existsSync(record.file))return;
  const current=readJson<Partial<ManagedRuntime>>(record.file);
  if(current.endpoint!==record.value.endpoint||current.pid!==record.value.pid||current.procStart!==record.value.procStart||current.wrapperPid!==record.value.wrapperPid||current.wrapperProcStart!==record.value.wrapperProcStart||record.value.kind==='owned'&&(current.id!==record.value.id||current.owner!==record.value.owner||current.state!==record.value.state))throw new BridgeError('runtime_changed','运行时记录已改变，保留证据。');
  unlinkSync(record.file);
  if(record.value.authenticatedLoopback){const file=tokenFile(path.dirname(path.dirname(path.dirname(record.file))),record.value.id);if(existsSync(file))unlinkSync(file);}
}


function matchesRuntime(record:OwnedProcessRecord,runtime:ManagedRuntime):boolean{return record.proof.launchId===runtime.id||runtime.kind==='legacy'&&record.proof.launchId===runtime.endpoint;}
function runtimePredatesBoot(runtime:ManagedRuntime,records:OwnedProcessRecord[]=[]):boolean{
  if(process.platform!=='linux')return false;
  const current=currentLinuxBootId();
  if(runtime.bootId&&current)return runtime.bootId!==current;
  const matching=records.filter(record=>matchesRuntime(record,runtime));
  return matching.length>0&&matching.every(ownedRecordPredatesBoot);
}

function recordedNativeState(runtime:ManagedRuntime,owned:OwnedProcessRecord[],probe:(identity:OwnedIdentity)=>Promise<ProcessState>,known?:ProcessState):Promise<ProcessState>|undefined{
  if(runtime.nativeExited||runtimePredatesBoot(runtime,owned))return Promise.resolve('dead');
  const direct=runtime.pid&&runtime.procStart?{pid:runtime.pid,startedAt:runtime.procStart,generationFormat:runtime.generationFormat}:undefined;
  const identities=new Map([...(direct?[direct]:[]),...owned.flatMap(record=>record.native?[record.native]:[])].map(identity=>[identity.pid+':'+identity.startedAt,identity]));
  if(identities.size>1)return Promise.resolve('unknown');
  const identity=direct??identities.values().next().value;
  if(identity)return known&&direct?Promise.resolve(known):probe(identity);
}


export function pendingManagedRuntimeEvidence(runtime:ManagedRuntime):boolean{
  return !!(runtime.unregisteredCreation||runtime.sessionVerification||runtime.coldResumeUnconfirmed);
}


export async function reconcileManagedRuntimeConflicts(home:string,scope?:RuntimeSelector|((value:ManagedRuntime)=>boolean),options:{probeAll?:boolean;dryRun?:boolean;validate?:()=>void}={}):Promise<{records:RuntimeRecord[];states:Map<string,ProcessState>;exits:string[]}>{
  const select=typeof scope==='function'?scope:scope?(value:ManagedRuntime)=>matchesSelector(value,scope):()=>true;

  const read=()=>typeof scope==='function'?managedRuntimes(home).filter(({value})=>select(value))
    :structuredClone(runtimeSnapshot(home).filter(({value})=>select(value)));
  const records=read();
  const pending=records.filter(({value})=>!value.nativeExited);
  const counts=new Map<string,number>();
  const keys=({value}:RuntimeRecord)=>['endpoint:'+value.endpoint,...(value.peerId?['peer:'+value.peerId]:[])];
  if(!scope&&!options.probeAll)for(const record of pending)for(const key of keys(record))counts.set(key,(counts.get(key)??0)+1);
  const candidates=options.probeAll?pending:scope?pending.length>1?pending:[]:pending.filter(record=>keys(record).some(key=>counts.get(key)!>1));
  const states=new Map<string,ProcessState>(records.filter(({value})=>value.nativeExited).map(({value})=>[value.id,'dead']));
  const exits:string[]=[];
  if(!candidates.length)return{records,states,exits};
  const proofs=ownedProcesses(home).records;
  const nativeIdentities=new Map<string,Promise<ProcessState>>();
  const probe=(identity:OwnedIdentity)=>{
    const key=identity.pid+':'+identity.startedAt+':'+identity.generationFormat,prior=nativeIdentities.get(key);
    if(prior)return prior;
    const checked=probeProcesses([{pid:identity.pid,procStart:identity.startedAt,generationFormat:identity.generationFormat}]).then(([state])=>state!);
    nativeIdentities.set(key,checked);return checked;
  };
  const associated=(runtime:ManagedRuntime,proofs:OwnedProcessRecord[])=>proofs.filter(record=>matchesRuntime(record,runtime));
  await Promise.all(candidates.map(async({value:runtime})=>{
    const owned=associated(runtime,proofs);
    const native=recordedNativeState(runtime,owned,probe);
    let state:ProcessState='unknown';
    if(native)state=await native;
    else{

      const containers=owned.filter(record=>record.windowsJob||record.posixGroup);
      if(containers.length&&containers.every(ownedContainerComplete))state='dead';
      else if(runtime.posixLaunchOwner&&!runtime.pid&&!runtime.wrapperPid&&!owned.length&&await probe(runtime.posixLaunchOwner)==='dead')state='dead';
      else if(runtime.launchSettled&&!runtime.pid&&!owned.length){
        const wrapper=runtime.wrapperPid&&runtime.wrapperProcStart?{pid:runtime.wrapperPid,startedAt:runtime.wrapperProcStart,generationFormat:runtime.wrapperGenerationFormat}:undefined;
        if(!runtime.wrapperPid||wrapper&&await probe(wrapper)==='dead')state='dead';
      }
    }
    states.set(runtime.id,state);
  }));
  const current=read();
  if(scope&&JSON.stringify(current)!==JSON.stringify(records))throw new BridgeError('runtime_changed','核验期间托管运行时记录已改变，请重试。');
  const checked=new Map(candidates.map(record=>[record.file,record]));
  const latestProofs=ownedProcesses(home).records;
  options.validate?.();
  for(const record of current){
    const {value:runtime}=record,snapshot=checked.get(record.file);
    if(!snapshot||states.get(runtime.id)==='unknown')continue;
    if(JSON.stringify(snapshot)!==JSON.stringify(record)||JSON.stringify(associated(runtime,proofs))!==JSON.stringify(associated(runtime,latestProofs))){
      if(scope)throw new BridgeError('runtime_changed','核验期间托管运行时归属已改变，请重试。');
      states.delete(runtime.id);continue;
    }
    if(states.get(runtime.id)!=='dead')continue;
    if(!['starting','ready','failed'].includes(runtime.state)){states.set(runtime.id,'unknown');continue;}
    exits.push(runtime.id);
    if(options.dryRun)continue;
    runtime.launchReady=snapshot.value.launchReady;
    runtime.state='failed';runtime.nativeExited=true;
    writeExistingRuntime(record);
  }
  return{records:current,states,exits};
}
async function abandonedPosixLaunch(home:string,runtime:ManagedRuntime,deadline?:number):Promise<boolean>{
  const owner=runtime.posixLaunchOwner;
  if(!owner||await ownedProcessState(owner,{deadline})!=='dead')return false;

  const current=runtimeFor(home,{id:runtime.id})?.value;
  return current?.posixLaunchOwner?.pid===owner.pid&&current.posixLaunchOwner.startedAt===owner.startedAt;
}
export async function managedRuntimeState(home:string,runtime:ManagedRuntime,records?:OwnedProcessRecord[],deadline?:number):Promise<ProcessState>{
  const proof=records??ownedProcesses(home).records,identities=new Map<string,{identity:OwnedIdentity;record?:OwnedProcessRecord}>();
  if(runtimePredatesBoot(runtime,proof))return'dead';
  let containerProof=false;
  for(const [pid,startedAt,generationFormat] of [[runtime.pid,runtime.procStart,runtime.generationFormat],[runtime.wrapperPid,runtime.wrapperProcStart,runtime.wrapperGenerationFormat]] as const)if(pid&&startedAt)identities.set(pid+':'+startedAt,{identity:{pid,startedAt,generationFormat}});
  for(const record of proof)if(matchesRuntime(record,runtime)){
    if(record.windowsJob||record.posixGroup)containerProof=true;
    const key=record.identity.pid+':'+record.identity.startedAt,previous=identities.get(key)?.record;
    if(!previous?.windowsJob&&!previous?.posixGroup)identities.set(key,{identity:record.identity,record});
  }
  const states=await Promise.all([...identities.values()].map(value=>value.record?ownedRecordState(value.record,{deadline}):ownedProcessState(value.identity,{deadline})));
  if(states.includes('alive'))return'alive';
  if(states.includes('unknown'))return'unknown';
  if(await abandonedPosixLaunch(home,runtime,deadline))return'dead';
  if(!runtime.pid&&!runtime.launchSettled&&!containerProof)return'unknown';
  return identities.size||runtime.launchSettled?'dead':'unknown';
}


export async function managedRuntimeNativeState(home:string,runtime:ManagedRuntime,knownNativeState?:ProcessState):Promise<ProcessState>{
  if(runtime.nativeExited||runtimePredatesBoot(runtime))return'dead';
  if(runtime.pid&&runtime.procStart&&(process.platform!=='linux'||runtime.bootId))return recordedNativeState(runtime,[],ownedProcessState,knownNativeState)!;
  const records=ownedProcesses(home).records.filter(record=>matchesRuntime(record,runtime));

  return recordedNativeState(runtime,records,ownedProcessState,knownNativeState)??managedRuntimeState(home,runtime,records);
}

