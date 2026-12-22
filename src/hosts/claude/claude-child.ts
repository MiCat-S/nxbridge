import {fileWork} from '../../shared/workload.js';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { closeSync, existsSync, openSync, readFileSync, readdirSync, unlinkSync } from 'node:fs';
import {atomicJson,readJson,sameDirectory} from '../../shared/files.js';
import {readJsonAfterWrite,settleFileRead} from '../../shared/file-observation.js';
import {bridgeHome} from '../../shared/local-paths.js';
import {delay} from '../../shared/time.js';
import {remainingTime} from '../../shared/time-budget.js';
import {lineSplitter} from '../../shared/line-splitter.js';
import {ensureHome} from '../../ipc/home.js';
import {loadConfig} from '../../config/load.js';
import { connectBroker, listenWorkerSocket } from '../../ipc/ipc.js';
import { registerRuntimeProcess } from '../../install/runtime-install.js';
import {CLI_PATH} from '../../shared/package-location.js';
import { configHomeFor, neutralEnvironment } from '../../process/environment.js';
import {launchDiagnostics,prepareOwnedLaunch,recordHostLaunch,selectHostLaunch,spawnSelectedHost,type HostLaunch} from '../host-launch.js';
import {launchOptionsKey} from '../launch-env.js';
import {sameLaunchProfileSource,sameLiteralPath} from '../launch-profiles.js';
import {claudeLaunchAffinity,claudeRestoreAffinity,requireClaudeLogin,type ClaudeLaunchAffinity,type ClaudeWorkerSelection} from './launch-affinity.js';
import {claudeConfigDiagnostics} from './claude-capability.js';
import { selectSessionLaunch } from '../session-launch.js';
import { generationFormat, matchesProcess, nativeDescendant, processIdentity, type ProcessIdentity } from '../../process/process.js';
import {BridgeError,describeError} from '../../shared/errors.js';
import {redactDiagnosticText} from '../../shared/diagnostic-redaction.js';
import {type BridgeConfig,type Peer,type RegisterInput} from '../../types.js';
import { ClaudeStreamHealth } from './claude-stream.js';
import type { TurnHealth } from '../../broker/health/turn-health.js';
import {currentLinuxBootId,isCurrentLinuxBoot,ownedProcesses,ownedRecordMatchesGeneration,predatesLinuxBoot,recordOwnedProcess,releaseOwnedProcess,rememberOwnedChild,type OwnedProcessRecord} from '../../process/owned-processes.js';
import {assertNativeSnapshot,forgetNativeOwnership,type NativeOwnership} from '../../process/owned-native.js';
import {assertWorkerMode,claudeModePending,workerExited} from './claude-mode.js';
import { ownedProcessState, stopOwnedProcess, waitForOwnedProcessExit, type OwnedIdentity } from '../../process/process-stop.js';
import { disabledMember } from '../../broker/member-control.js';
import { markOwnedCreationAbsent, ownedClaudeArgs, claudeInboxLaunchArgs } from '../owned-launch-policy.js';
import { persistentSocketDirectory } from '../../process/posix/persistent-socket-directory.js';
import { claudeAutonomousEnvironment, requireClaudeBypassConsent } from './claude-autonomy.js';
import type { PermissionClass } from '../../types.js';
import { restoreState } from '../../broker/pairing/pair-restore.js';
import { claudeLaunchArgs, claudeProfileArgs, claudeProfileSettings } from '../../broker/profiles/profile-arguments.js';
import type { ModelProfile } from '../../types.js';
import { modelProfileSchema, profileChangeFailure } from '../../broker/profiles/partner-profile.js';
import { supervisePosixGroup } from '../../process/posix/posix-supervisor.js';
import {inspectWorkerStart,pendingWorker,workerStartProof,WorkerRetirementWait,type WorkerAuthority,type WorkerStart} from './worker-start.js';
import {acceptClaudeHandoff,armClaudeHandoff,childGeneration,claudeHandoffTarget,finishClaudeHandoff,handoffChanged,legacyClaudeRejection,
  matchesClaudeHandoff,reconcileClaudeStop,withClaudeChildWrite,type ClaudeHandoffProbe,type ClaudeHandoffTarget} from './claude-handoff.js';
export {claudeHandoffTarget,matchesClaudeHandoff,type ClaudeHandoffTarget,type ClaudeHandoffResult} from './claude-handoff.js';

export interface ClaudeChildRecord extends ClaudeLaunchAffinity {
  version:1;peerId:string;sessionId:string;cwd:string;address:string;
  phase:'starting'|'active'|'handoff'|'user'|'stopped'|'failed'|'released';hasSession:boolean;
  worker?:ProcessIdentity;wrapper?:ProcessIdentity;native?:ProcessIdentity;
  foreground?:Pick<ProcessIdentity,'pid'|'startedAt'|'generationFormat'>;
  registration?:RegisterInput;health?:TurnHealth;human?:{kind:'approval'|'question';tool:string};
  handoffId?:string;error?:string;errorCode?:'original_home_changed';updatedAt:number;

  outputDropped?:{count:number;at:number};
  launchSourcePermission?:PermissionClass;
  modelProfile?:ModelProfile;
  idleStop?:true;

  handoffProtocol?:1;
  launchId?:string;bootId?:string;launchStartedAt?:number;

  creatingSession?:true;
  workerStart?:WorkerStart;

  hostUnsubmitted?:true;
}
export function claudeChildRestoreAffinity(child:ClaudeChildRecord|undefined,...sources:(ClaudeLaunchAffinity|undefined)[]):ClaudeLaunchAffinity{
  if(child?.phase!=='failed'||child.hostUnsubmitted!==true||child.workerStart||child.native||child.wrapper)
    return claudeRestoreAffinity(child,...sources);

  const {configHome,configHomeExplicit}=child;
  return claudeRestoreAffinity({configHome,configHomeExplicit},...sources,child);
}
type ChildProcessGeneration=Pick<ProcessIdentity,'pid'|'startedAt'>;
export interface ClaudeChildStopGeneration {
  readonly peerId:string;readonly sessionId:string;readonly configHome:string;readonly address:string;
  readonly configHomeExplicit?:boolean;
  readonly launchId:string;readonly bootId?:string;
  readonly worker:Readonly<ChildProcessGeneration>;readonly native:Readonly<ChildProcessGeneration>;
  readonly wrapper?:Readonly<ChildProcessGeneration>;
}
export function assertClaudeChildStopGeneration(record:ClaudeChildRecord|undefined,expected:ClaudeChildStopGeneration):void{
  const same=(a?:ChildProcessGeneration,b?:ChildProcessGeneration)=>a?.pid===b?.pid&&a?.startedAt===b?.startedAt;
  if(!record||record.peerId!==expected.peerId||record.sessionId!==expected.sessionId||record.address!==expected.address||
    record.launchId!==expected.launchId||record.bootId!==expected.bootId||!record.configHome||
    (expected.configHomeExplicit===undefined?!sameDirectory(record.configHome,expected.configHome):
      record.configHomeExplicit!==expected.configHomeExplicit||!sameLiteralPath(record.configHome,expected.configHome))||
    !same(record.worker,expected.worker)||!same(record.native,expected.native)||!same(record.wrapper,expected.wrapper)||
    record.foreground||record.phase==='handoff'||record.phase==='user')
    throw new BridgeError('process_record_changed','托管 Claude 的停止归属已经变化，已保留当前进程。');
}
export function claudeChildGeneration(record:ClaudeChildRecord|ClaudeHandoffTarget):string{
  return JSON.stringify([record.peerId,record.sessionId,record.configHome,record.address,
    record.launchId,record.bootId,...[record.native,record.worker,record.wrapper].map(identity=>identity&&[identity.pid,identity.startedAt]),
    ...(record.configHomeExplicit===undefined?[]:[record.configHomeExplicit]),
    ...('workerStart' in record&&record.workerStart?[record.workerStart]:[])]);
}
export function assertClaudeChildRelease(home:string,expected:ClaudeChildRecord):void{
  const current=claudeChild(home,expected.peerId);
  if(!current||current.foreground||['handoff','user'].includes(current.phase)||current.handoffId!==expected.handoffId||
    claudeChildGeneration(current)!==claudeChildGeneration(expected))
    throw new BridgeError('process_record_changed','托管 Claude 的停止归属已经变化，已保留当前进程。');
}
export type ClaudeChildLaunchCause='foreground-handback';
export type BeforeClaudeLaunch=(cause?:ClaudeChildLaunchCause,workerLaunchId?:string,begin?:()=>void,selection?:ClaudeWorkerSelection)=>void|Promise<void>;

function workerCommandKey(launch:HostLaunch,config:BridgeConfig):string{
  const {command,prefix}=launch.executable;
  return createHash('sha256').update(JSON.stringify([!!launch.explicitExecutable,command,prefix,launchOptionsKey('claude',config)])).digest('hex');
}
export function claudeChildLaunchCause(record?:ClaudeChildRecord):ClaudeChildLaunchCause|undefined{

  if(record?.phase==='stopped'&&record.handoffId)return'foreground-handback';
}
const key=(id:string)=>createHash('sha256').update(id).digest('hex').slice(0,16);
const workerSocketName=(peerId:string,launchId:string)=>'cc-'+key(peerId+':'+launchId)+'.sock';
const OUTPUT_LINE_LIMIT=2*1024*1024;
export const claudeChildFile=(home:string,id:string)=>path.join(home,'run','claude-child-'+key(id)+'.json');
function currentChildState(record:ClaudeChildRecord):ClaudeChildRecord{
  if(!predatesLinuxBoot(record.bootId))return record;

  const gate=record.workerStart?.stage;
  const beforeHost=record.phase==='starting'&&!record.native&&!record.wrapper&&
    (gate==='reserved'||gate==='released'||gate==='bound'||gate==='revoking');
  const creating=record.creatingSession||!record.hasSession;
  const held=creating&&!record.hostUnsubmitted&&!beforeHost&&
    (record.phase==='starting'||record.phase==='failed'&&!!gate);
  const stopped=record.phase==='starting'||record.phase==='active'||record.phase==='failed'&&gate==='hostPossible';
  return {...record,phase:held?'starting':creating&&beforeHost?'failed':stopped?'stopped':record.phase,
    ...(beforeHost?{hostUnsubmitted:true as const}:{}),workerStart:held?{stage:'newHold'}:undefined,
    worker:undefined,wrapper:undefined,native:undefined,foreground:undefined,registration:undefined,health:undefined,human:undefined};
}
export function claudeChild(home:string,id:string):ClaudeChildRecord|undefined{
  return readChildRecord(home,claudeChildFile(home,id),id);
}
export function reconcileClaudeHandoff(home:string,target:ClaudeHandoffTarget,probe?:ClaudeHandoffProbe){
  return reconcileClaudeStop(home,target,()=>claudeChild(home,target.peerId),probe);
}
const unverifiedChildRecord=()=>new BridgeError('claude_child_unverified','托管 Claude 的运行记录无法核验，原有进程和记录已保留，未另起后台。');
const childLaunchFailure=(record:ClaudeChildRecord)=>new BridgeError(record.errorCode??'claude_child_failed',record.error??'托管 Claude 启动失败。');
function readChildRecord(home:string,file:string,peerId?:string):ClaudeChildRecord|undefined{
  const value=persistedChild(home,file,peerId);
  return value&&currentChildState(value);
}
function persistedChild(home:string,file:string,peerId?:string):ClaudeChildRecord|undefined{
  fileWork.claudeChildReads++;
  let value:ClaudeChildRecord;
  try{value=readJson<ClaudeChildRecord>(file);}
  catch(error){if((error as NodeJS.ErrnoException).code==='ENOENT')return;throw unverifiedChildRecord();}

  if(value?.version!==1||typeof value.peerId!=='string'||peerId!==undefined&&value.peerId!==peerId||file!==claudeChildFile(home,value.peerId))throw unverifiedChildRecord();
  const gate=value.workerStart;
  if(gate!==undefined&&(!value.launchId||!gate||typeof gate!=='object'||(gate.stage==='reserved'?!!(value.worker||value.wrapper||value.native):
    !('recordId' in gate)||!['released','bound','revoking','hostPossible'].includes(gate.stage)||!value.worker||!gate.recordId)))throw unverifiedChildRecord();
  return value;
}

export function claudeForegroundHistory(home:string,id:string,sessionId:string,handoffId:string,generation:string){
  const record=persistedChild(home,claudeChildFile(home,id),id),p=record?.foreground;
  if(!record||!p||record.sessionId!==sessionId||record.handoffId!==handoffId||!['user','stopped'].includes(record.phase)||
    claudeChildGeneration(record)!==generation||record.native?.pid===p.pid&&record.native.startedAt===p.startedAt)return;
  return{native:{pid:p.pid,procStart:p.startedAt,generationFormat:p.generationFormat},bootId:record.bootId,configHome:record.configHome};
}
export function findClaudeChild(home:string,sessionId:string,peerIds:readonly string[]=[]):ClaudeChildRecord|undefined{
  const known=new Map(peerIds.map(id=>[claudeChildFile(home,id),id])),records:ClaudeChildRecord[]=[];
  const directory=path.join(home,'run');let names:string[];
  try{names=readdirSync(directory);}catch(error){if((error as NodeJS.ErrnoException).code==='ENOENT')names=[];else throw unverifiedChildRecord();}

  for(const [file,id] of known){const record=readChildRecord(home,file,id);if(record?.sessionId===sessionId)records.push(record);}
  for(const name of names){
    if(!/^claude-child-[a-f0-9]+\.json$/.test(name))continue;
    const file=path.join(directory,name);if(known.has(file))continue;

    try{const record=readChildRecord(home,file);if(record?.sessionId===sessionId)records.push(record);}catch{}
  }
  if(records.length>1)throw new BridgeError('ambiguous_endpoint','同一 Claude 会话有多个托管记录，未启动新进程。');return records[0];
}

export function launchChild(home:string,peer:Pick<Peer,'id'|'sessionId'>,sessionId=peer.sessionId):ClaudeChildRecord|undefined{
  const own=claudeChild(home,peer.id);
  if(own&&sessionId&&own.sessionId!==sessionId)throw new BridgeError('session_changed','托管 Claude 记录与当前配对会话不符。');
  const target=sessionId??own?.sessionId;
  if(target){
    const match=findClaudeChild(home,target,[peer.id]);
    if(match&&match.peerId!==peer.id)throw claudeModePending();
    return match;
  }
  return own;
}


export function retireClaudeChild(home:string,peer:Peer,expected:ClaudeChildRecord,intent:NativeOwnership):void{
  withClaudeChildWrite(home,()=>{
    assertNativeSnapshot(home,peer.id,intent);
    if(JSON.stringify(launchChild(home,peer))!==JSON.stringify(expected))throw claudeModePending();
    unlinkSync(claudeChildFile(home,peer.id));
  });
}


export async function waitForClaudeNative(home:string,starting:ClaudeChildRecord):Promise<void>{
  const {peerId,launchId,worker}=starting;
  if(!launchId||!worker)return;
  const sameLaunch=(p:ClaudeChildRecord|undefined)=>p?.launchId===launchId&&p.sessionId===starting.sessionId&&
    p.address===starting.address&&p.bootId===starting.bootId&&p.worker?.pid===worker.pid&&p.worker.startedAt===worker.startedAt;
  const latest=await settleFileRead(()=>claudeChild(home,peerId),p=>p?.phase==='starting'&&!p.native&&sameLaunch(p),
    performance.now()+1000,{readOnLateWake:true});
  if(!sameLaunch(latest))throw new BridgeError('stale_context','登记期间托管 Claude 的启动代次已经改变。');
}
export function claudeHistoryExists(configHome:string,sessionId:string):boolean{
  const projects=path.join(configHome,'projects');if(!/^[a-f0-9-]{36}$/i.test(sessionId)||!existsSync(projects))return false;
  return readdirSync(projects,{withFileTypes:true}).some(item=>item.isDirectory()&&existsSync(path.join(projects,item.name,sessionId+'.jsonl')));
}
async function alive(identity?:Pick<ProcessIdentity,'pid'|'startedAt'|'generationFormat'>):Promise<boolean>{
  if(!identity)return false;
  const state=await ownedProcessState(identity);
  if(state==='unknown')throw new BridgeError('process_identity_unknown','无法核验 Claude 子进程代次。');
  return state==='alive';
}
type ChildProcessOwnership={state:'current';proof:OwnedProcessRecord}|{state:'previous_boot'|'missing'|'unknown'};
function childProcessOwnership(home:string,record:ClaudeChildRecord,identity:Pick<ProcessIdentity,'pid'|'startedAt'>):ChildProcessOwnership{
  const records=ownedProcesses(home).records.filter(value=>value.peerId===record.peerId&&value.identity.pid===identity.pid&&value.identity.startedAt===identity.startedAt);
  const current=records.filter(value=>ownedRecordMatchesGeneration(value,identity)&&(process.platform!=='linux'||isCurrentLinuxBoot(value.bootId)));
  const proof=current.find(value=>value.windowsJob||value.posixGroup)??current[0];
  if(proof)return{state:'current',proof};
  return{state:records.length?records.every(value=>predatesLinuxBoot(value.bootId))?'previous_boot':'unknown':'missing'};
}
const unconfirmedChildOwnership=()=>new BridgeError('claude_child_orphan','托管父进程已退出，子进程缺少可核验的启动归属；保留进程和记录，请运行 doctor。');
async function stopProcess(home:string,record:ClaudeChildRecord,identity?:Pick<ProcessIdentity,'pid'|'startedAt'>,guard?:()=>void):Promise<void>{
  if(!identity||predatesLinuxBoot(record.bootId))return;
  const ownership=childProcessOwnership(home,record,identity);
  if(ownership.state==='current'){await releaseOwnedProcess(ownership.proof,guard);return;}
  if(ownership.state==='previous_boot'||await ownedProcessState(identity)==='dead')return;
  if(ownership.state==='missing'&&(process.platform!=='linux'||isCurrentLinuxBoot(record.bootId))){await stopOwnedProcess(identity,{beforeSignal:guard});return;}
  throw unconfirmedChildOwnership();
}

async function waitDead(identities:(OwnedIdentity|undefined)[],timeout=4000):Promise<boolean>{
  const end=Date.now()+timeout;
  const exited=await Promise.all(identities.map(async identity=>{
    if(!identity)return true;
    try{await waitForOwnedProcessExit(identity,end);return true;}
    catch(error){
      if(error instanceof BridgeError&&error.code==='process_stop_pending')return false;
      throw error;
    }
  }));
  return exited.every(Boolean);
}
type ChildMethod='status'|'interrupt'|'stop'|'profile'|'profile.get';
export async function childCall<T=ClaudeChildRecord>(home:string,record:ClaudeChildRecord,method:ChildMethod,params:unknown={},timeout=method==='profile'?10000:7000,beforeSend?:()=>void,writeAhead?:()=>void):Promise<T>{
  if(predatesLinuxBoot(record.bootId))throw new BridgeError('claude_child_offline','上次系统启动的托管 Claude 已离线。');
  const deadline=performance.now()+1000+timeout;
  const rpc=await connectBroker(home,remainingTime(deadline,1000),record.address).catch(error=>{throw method==='profile'?profileChangeFailure(error,false):error;});
  try{return await rpc.request<T>(method,params,{timeout:remainingTime(deadline,timeout),mutation:!['status','profile.get'].includes(method),beforeSend,writeAhead});}finally{rpc.close();}
}
export function childHandoff(home:string,id:string,phase:'user'|'stopped',handoffId:string,
  profile?:ModelProfile|((record:ClaudeChildRecord)=>ModelProfile|undefined),target?:ClaudeHandoffTarget,declared=false):void{
  withClaudeChildWrite(home,()=>{
    const record=claudeChild(home,id);

    const replay=phase==='stopped'&&record?.phase==='stopped'&&target&&typeof profile==='function';
    if(!record||record.handoffId!==handoffId||!replay&&!['handoff','user'].includes(record.phase)||target&&!matchesClaudeHandoff(record,target))throw handoffChanged();
    const selected=typeof profile==='function'?profile(record):profile;

    const clear=declared&&phase==='stopped'&&!!record.foreground;
    if(replay&&!clear)return;
    atomicJson(claudeChildFile(home,id),{...record,phase,...(clear?{foreground:undefined}:{}),
      ...(selected?{modelProfile:{...record.modelProfile,...selected}}:{}),updatedAt:Date.now()});
  });
}



const detachedProof=(record:ClaudeChildRecord)=>createHash('sha256').update(childGeneration(record)!).digest('hex');
export function detachedClaudeChild(home:string,id:string){
  const record=persistedChild(home,claudeChildFile(home,id),id);
  if(!record)throw handoffChanged();
  return{record:currentChildState(record),proof:detachedProof(record)};
}


export function clearDetachedClaudeChild(home:string,id:string,proof:string):void{
  withClaudeChildWrite(home,()=>{
    const file=claudeChildFile(home,id),record=persistedChild(home,file,id);
    if(!record||detachedProof(record)!==proof)return;
    atomicJson(file,{...currentChildState(record),phase:'stopped',handoffId:undefined,foreground:undefined,updatedAt:Date.now()});
  });
}


export function claudeWorkerPublication(home:string,state:ClaudeChildRecord){
  let published=childGeneration(state);
  const current=()=>childGeneration(claudeChild(home,state.peerId))===published;
  return{
    current,
    guard(){if(!current())throw handoffChanged();},
    save(observed?:ModelProfile){
      return withClaudeChildWrite(home,()=>{
        const current=claudeChild(home,state.peerId),actual=childGeneration(current),next=childGeneration(state);
        if(current?.workerStart?.stage==='revoking')return false;

        if(actual!==published&&!(state.phase==='starting'&&actual===next))return false;
        const stage=state.workerStart?.stage;
        if(state.phase==='starting'&&(stage==='bound'||stage==='hostPossible')&&current?.workerStart?.stage!==stage&&
          (!workerStartProof(home,state)||disabledMember(home,{host:'claude',memberId:state.peerId})))return false;
        if(observed)state.modelProfile={...state.modelProfile,...observed};
        atomicJson(claudeChildFile(home,state.peerId),state);published=next;return true;
      });
    }
  };
}

const issuingWorkers=new Set<string>();
export function inspectClaudeChildStart(home:string,record:ClaudeChildRecord,current:WorkerAuthority,authorizeStop?:WorkerAuthority){
  return inspectWorkerStart(home,record,{
    read:()=>claudeChild(home,record.peerId),
    write:next=>atomicJson(claudeChildFile(home,record.peerId),next),
    current:expected=>!issuingWorkers.has(expected.launchId!)&&current(expected),
    authorizeStop:authorizeStop&&(expected=>!disabledMember(home,{host:'claude',memberId:expected.peerId})&&
      (current===authorizeStop||authorizeStop(expected))),
  });
}

export async function reconcileClaudeChildStart(home:string,record:ClaudeChildRecord,current:WorkerAuthority,authorizeStop?:WorkerAuthority,retiring=false):Promise<ClaudeChildRecord|undefined>{
  let step=await inspectClaudeChildStart(home,record,current,authorizeStop);
  if(step?.kind==='revoke'){
    const revoked=step.commit();
    if(!revoked)return;
    step=await inspectClaudeChildStart(home,revoked,current,authorizeStop);
  }
  if(!step||step.kind==='revoke')return;
  if(step.kind==='wait'){
    if(retiring)throw new WorkerRetirementWait(step.retryInMs);
    return;
  }
  if(step.kind==='failed')return step.commit();
  const signal=step.commit();
  if(!signal)return;
  const pending=await signal.send();
  const latest=pending?.()??signal.intent;
  const exit=await inspectClaudeChildStart(home,latest,current,retiring?authorizeStop:undefined);
  if(exit?.kind==='failed')return exit.commit();
  if(exit?.kind==='wait')throw new WorkerRetirementWait(exit.retryInMs);
}
async function reconcileStartingChild(home:string,record:ClaudeChildRecord,guard?:()=>void):Promise<ClaudeChildRecord>{
  const pending=()=>pendingWorker(record);
  let current:ClaudeChildRecord;
  try{current=await childCall(home,record,'status');}catch{throw pending();}
  const latest=claudeChild(home,record.peerId);
  if(!latest)throw pending();
  if(childGeneration(latest)!==childGeneration(record))return latest;
  const worker=current.worker;
  if(current.peerId!==record.peerId||current.sessionId!==record.sessionId||current.address!==record.address||current.launchId!==record.launchId||
    predatesLinuxBoot(current.bootId)||!worker||!await alive(worker)||!ownedProcesses(home).records.some(proof=>proof.role==='claude-worker'&&!proof.releasedToUser&&proof.peerId===record.peerId&&proof.sessionId===record.sessionId&&ownedRecordMatchesGeneration(proof,worker)))throw pending();

  guard?.();
  return withClaudeChildWrite(home,()=>{
    if(childGeneration(claudeChild(home,record.peerId))!==childGeneration(record))throw pending();
    const adopted={...current,bootId:currentLinuxBootId()};atomicJson(claudeChildFile(home,record.peerId),adopted);return adopted;
  });
}
export function failedChildSpawn(home:string,record:ClaudeChildRecord,error:unknown):boolean{
  return withClaudeChildWrite(home,()=>{
    const current=claudeChild(home,record.peerId);
    if(!current||childGeneration(current)!==childGeneration(record)||current.workerStart?.stage!=='reserved')return false;
    atomicJson(claudeChildFile(home,record.peerId),{...current,phase:'failed',workerStart:undefined,hostUnsubmitted:true,error:describeError(error),updatedAt:Date.now()});
    return true;
  });
}
export function recordClaudeForeground(home:string,id:string,pid:number,startedAt:string,target?:ClaudeHandoffTarget):void{
  const previous=target?undefined:claudeChild(home,id);
  if(!target&&previous?.phase!=='user')return;
  withClaudeChildWrite(home,()=>{
    const record=claudeChild(home,id);
    if(!record||record.foreground?.pid===pid&&record.foreground.startedAt===startedAt)return;
    if(target){
      if(predatesLinuxBoot(record.bootId)||!['user','handoff'].includes(record.phase)||!matchesClaudeHandoff(record,target))return;
    }else if(childGeneration(record)!==childGeneration(previous))return;
    const bootId=predatesLinuxBoot(record.bootId)?currentLinuxBootId():record.bootId;
    atomicJson(claudeChildFile(home,id),{...record,bootId,foreground:{pid,startedAt,generationFormat},updatedAt:Date.now()});
  });
}

export function claimClaudeWorker(home:string,peer:Peer,record:ClaudeChildRecord,expected:string|undefined,
  guard:()=>NativeOwnership|undefined):NativeOwnership|undefined{
  return withClaudeChildWrite(home,()=>{
    const observation=guard();
    const current=launchChild(home,peer,record.sessionId);
    if(childGeneration(current)!==expected||current?.workerStart)throw pendingWorker(current);
    atomicJson(claudeChildFile(home,peer.id),record);
    return observation;
  });
}
export function grantClaudeWorker(home:string,record:ClaudeChildRecord,proof:OwnedProcessRecord,guard:()=>void):ClaudeChildRecord{
  const allowed:ClaudeChildRecord={...record,worker:proof.identity,workerStart:{stage:'released',recordId:proof.id}};
  return withClaudeChildWrite(home,()=>{
    guard();
    assertNativeSnapshot(home,record.peerId,undefined);
    assertWorkerMode(home,record.peerId,record.sessionId,undefined,record);
    if(record.workerStart?.stage!=='reserved'||childGeneration(claudeChild(home,record.peerId))!==childGeneration(record)||
      !workerStartProof(home,allowed))throw pendingWorker(record);
    atomicJson(claudeChildFile(home,record.peerId),allowed);
    return allowed;
  });
}
export interface ClaudeChildLaunchAffinity extends ClaudeLaunchAffinity {modelProfile?:ModelProfile;authorizeWorkerStop?:WorkerAuthority}
export async function ensureClaudeChild(home:string,config:BridgeConfig,peer:Peer,beforeLaunch?:BeforeClaudeLaunch,sourcePermission?:PermissionClass,beforeCreate?:(scope?:{runtimeId:string})=>void|Promise<void>,affinity?:ClaudeChildLaunchAffinity&{expectedNative?:NativeOwnership;guard?:()=>void;beginControl?:()=>()=>void;checkMode?:()=>void;releaseGuard?:(id:string)=>void;onGranted?:()=>void}):Promise<ClaudeChildRecord>{
  const requireEnabled=()=>{affinity?.guard?.();if(disabledMember(home,{host:'claude',memberId:peer.id}))throw new BridgeError('member_disabled','此成员的 nxbridge 已关闭，未启动或恢复后台。');};requireEnabled();
  if(process.platform!=='linux')throw new BridgeError('claude_child_unsupported','此平台尚不支持托管 Claude 子进程。');
  await ensureHome(home);let previous=launchChild(home,peer);
  const checkOwner=(record?:ClaudeChildRecord)=>{
    const sessionId=peer.sessionId??record?.sessionId;
    assertNativeSnapshot(home,peer.id,affinity?.expectedNative);
    if(sessionId)assertWorkerMode(home,peer.id,sessionId,affinity?.expectedNative,record);
    else if(affinity?.expectedNative)throw claudeModePending();
  };
  checkOwner(previous);
  if(previous?.phase==='starting'&&(previous.workerStart||!previous.worker)){
    previous=await reconcileClaudeChildStart(home,previous,expected=>{requireEnabled();checkOwner(expected);return true;},affinity?.authorizeWorkerStop)??previous;
    if(previous.phase==='starting'&&!previous.workerStart){
      try{previous=await reconcileStartingChild(home,previous,affinity?.guard);}
      catch(error){if(affinity?.checkMode&&(error as BridgeError).code==='claude_child_pending')throw claudeModePending();throw error;}
    }
  }
  if(previous?.workerStart)throw pendingWorker(previous);
  const previousGeneration=childGeneration(previous);
  if(previous&&peer.sessionId&&peer.sessionId!==previous.sessionId)throw claudeModePending();
  const original=claudeChildRestoreAffinity(previous,affinity?.expectedNative,affinity);
  if(previous&&['handoff','user'].includes(previous.phase))throw new BridgeError('claude_handoff','Claude 正在等待前台接管；运行 nxbridge open claude 完成接管。');
  if(previous?.foreground&&!await waitDead([previous.foreground]))throw new BridgeError('claude_foreground_active','原生前台窗口尚未退出，未恢复第二个 Claude 实例。');
  let workerAlive=!!previous&&await alive(previous.worker);
  if(previous&&workerAlive){
    const status=await childCall(home,previous,'status');

    const current=status.bootId===undefined&&isCurrentLinuxBoot(previous.bootId)?{...status,bootId:previous.bootId}:status;
    if(current.phase==='active'&&current.registration){
      checkOwner(current);
      if(childGeneration(current)!==childGeneration(launchChild(home,peer)))throw claudeModePending();
      return current;
    }
    if(current.phase==='failed')throw childLaunchFailure(current);

    workerAlive=await alive(previous.worker);
  }
  if(previous&&!workerAlive){

    if(previous.wrapper&&!previous.native){
      const wrapper=previous.wrapper,ownership=childProcessOwnership(home,previous,wrapper),proof=ownership.state==='current'?ownership.proof:undefined;
      if((ownership.state==='current'||ownership.state==='missing')&&(process.platform!=='linux'||isCurrentLinuxBoot(previous.bootId))&&!proof?.posixGroup&&!proof?.windowsJob&&await alive(wrapper))previous.native=await nativeDescendant(wrapper.pid,'claude',0);
    }
    let finish:(()=>void)|undefined;
    const submit=()=>{requireEnabled();checkOwner(previous);finish??=affinity?.beginControl?.();};
    try{
      requireEnabled();await stopProcess(home,previous,previous.native,submit);
      requireEnabled();await stopProcess(home,previous,previous.wrapper,submit);
      if(previous.worker&&!await workerExited(previous))throw claudeModePending();
    }finally{finish?.();}
  }
  let spawned:ReturnType<typeof spawn>|undefined;
  if(!previous||!workerAlive){
    const launch=await prepareOwnedLaunch(await selectSessionLaunch('claude',config,{home,cwd:peer.cwd,sessionId:peer.sessionId??undefined,...original}));
    requireClaudeLogin(original,launch);
    if(peer.sessionId&&await restoreState(peer,launch.configHome)==='gone')throw new BridgeError('session_not_found','原配置目录中没有该 Claude 会话，请先恢复原会话文件。');
    affinity?.guard?.();
    const launchId=randomUUID(),controlName=workerSocketName(peer.id,launchId),directory=persistentSocketDirectory(home,controlName);
    const hasSession=previous?.hasSession||!!(previous?.configHome&&claudeHistoryExists(previous.configHome,previous.sessionId))||!previous&&!!peer.sessionId;
    const launchStartedAt=Date.now(),selected=claudeLaunchAffinity(launch);
    const record:ClaudeChildRecord={version:1,bootId:currentLinuxBootId(),launchId,peerId:peer.id,sessionId:peer.sessionId??previous?.sessionId??randomUUID(),
      cwd:peer.cwd,address:path.join(directory,controlName),phase:'starting',workerStart:{stage:'reserved'},hasSession,...selected,launchStartedAt,updatedAt:launchStartedAt};
    if(original.configHomeKey)record.configHomeKey=original.configHomeKey;

    if(!hasSession)record.creatingSession=true;
    record.launchSourcePermission=previous?.launchSourcePermission??(!hasSession?sourcePermission:undefined);
    record.modelProfile=previous?.modelProfile||affinity?.modelProfile?{...previous?.modelProfile,...affinity?.modelProfile}:undefined;
    if(record.launchSourcePermission!==undefined)requireClaudeBypassConsent(launch.configHome,peer.cwd,launch);
    const env=neutralEnvironment({NXBRIDGE_HOME:home,NXBRIDGE_CLAUDE_WORKER_LAUNCH:launchId,
      NXBRIDGE_CLAUDE_WORKER_COMMAND:workerCommandKey(launch,config)}).env,log=path.join(home,'run','claude-child.log');
    const fd=openSync(log,'a',0o600);
    const resumeObservation=()=>{
      checkOwner(record);
      affinity?.checkMode?.();
      return affinity?.expectedNative;
    };

    let child:ReturnType<typeof spawn>,marked=false,claimed=false,spawnError:Error|undefined;

    let finish:(()=>void)|undefined;
    issuingWorkers.add(launchId);
    try{
      try{
        const begin=()=>{finish??=affinity?.beginControl?.();};
        requireEnabled();checkOwner(previous);affinity?.checkMode?.();
        if(childGeneration(launchChild(home,peer,record.sessionId))!==previousGeneration)throw pendingWorker(previous);
        await beforeLaunch?.(claudeChildLaunchCause(previous),launchId,begin,{workerExecutable:selected.executable,
          workerProfile:selected.profileId?{id:selected.profileId,source:selected.profileSource}:null});
        claimed=!!beforeLaunch;requireEnabled();
        let observation:NativeOwnership|undefined;
        begin();
        observation=claimClaudeWorker(home,peer,record,previousGeneration,resumeObservation);
        if(beforeCreate){
          await beforeCreate({runtimeId:launchId});marked=true;requireEnabled();
          observation=resumeObservation();
          if(childGeneration(launchChild(home,peer,record.sessionId))!==childGeneration(record))throw claudeModePending();
        }

        if(observation)forgetNativeOwnership(observation);

        child=spawn(process.execPath,['--no-warnings',CLI_PATH,'claude-worker',peer.id+':'+launchId],{cwd:home,env,detached:true,windowsHide:true,stdio:['ignore',fd,fd]});
      }catch(error){
        failedChildSpawn(home,record,launchDiagnostics(launch).text(describeError(error)));
        throw marked||claimed?markOwnedCreationAbsent(error):error;
      }
      finally{closeSync(fd);}
      child.on('error',error=>{spawnError=error;});child.unref();
      try{
        const proof=await rememberOwnedChild(home,child,'claude-worker',{peerId:peer.id,sessionId:record.sessionId,configHome:record.configHome,posixGroup:true},launchId);
        if(!proof)throw spawnError??new BridgeError('claude_child_failed','后台 Claude 的 worker 在登记前退出。');
        const allowed=grantClaudeWorker(home,record,proof,()=>{
          requireEnabled();affinity?.releaseGuard?.(launchId);
          affinity?.checkMode?.();
        });
        previous=allowed;spawned=child;
      }catch(error){

        const revoked=failedChildSpawn(home,record,launchDiagnostics(launch).text(describeError(error)));
        throw revoked&&(marked||claimed)?markOwnedCreationAbsent(error):error;
      }

      affinity?.onGranted?.();
    }finally{issuingWorkers.delete(launchId);finish?.();}
  }
  const end=performance.now()+25000;
  while(performance.now()<end){
    requireEnabled();
    const current=claudeChild(home,peer.id);
    if(!current||current.launchId!==previous.launchId)throw pendingWorker(current);
    if(current.phase==='active'&&current.registration&&await alive(current.worker))return current;
    if(current.phase==='failed')throw current.workerStart?.stage==='hostPossible'?pendingWorker(current):childLaunchFailure(current);
    if(spawned&&(spawned.exitCode!==null||spawned.signalCode!==null)){
      const failed=await reconcileClaudeChildStart(home,current,()=>{requireEnabled();return true;});
      if(failed)throw childLaunchFailure(failed);
      throw pendingWorker(current);
    }
    await delay(100);
  }
  throw pendingWorker(previous);
}
interface IdleStop {native:Pick<ProcessIdentity,'pid'|'startedAt'>;lastEventAt:number}
export async function stopClaudeChild(home:string,record:ClaudeChildRecord,handoffId?:string,idle?:IdleStop,guard?:()=>void,commit?:()=>void,expected?:ClaudeChildStopGeneration):Promise<ClaudeChildRecord>{
  record=currentChildState(record);
  if(record.workerStart||record.phase==='starting'&&!record.worker)throw pendingWorker(record);
  if(idle&&!record.idleStop)throw new BridgeError('claude_idle_stop_unsupported','当前 Claude worker 不支持核验空闲边界后停止，已保留原会话。');
  const target=handoffId?claudeHandoffTarget(record,handoffId):undefined;
  const original=childGeneration(record);
  const check=()=>{
    if(childGeneration(claudeChild(home,record.peerId))!==original)
      throw target?handoffChanged():new BridgeError('process_record_changed','托管 Claude 的启动记录已改变，保留后继记录。');
  };
  let armed=false;
  if(await alive(record.worker)){
    let replied=false;
    try{
      const result=await childCall<ClaudeChildRecord>(home,record,'stop',{
        ...(target?{handoffId,handoffProtocol:target.handoffProtocol}:{}),...(idle?{idle}:{}),...(expected?{expected}:{})
      },12000,commit??guard,target?()=>{armClaudeHandoff(home,target,check);armed=true;}:undefined)
        .catch(error=>{if(target&&armed)legacyClaudeRejection(home,target,error);throw error;});
      replied=true;
      if(target&&(result.phase!=='handoff'||!matchesClaudeHandoff(result,target)))throw handoffChanged();
      if(expected)assertClaudeChildStopGeneration(result,expected);
      if(!await waitDead([result.worker,result.wrapper,result.native]))throw new BridgeError('claude_child_stopping','Claude 托管进程尚未完全退出，未启动前台副本。');await stopProcess(home,result,result.worker,guard);return result;
    }catch(error){

      if(replied||record.phase!=='failed'||!await waitDead([record.worker,record.wrapper,record.native]))throw error;
    }
  }
  if(idle)throw new BridgeError('claude_idle_stop_unverified','Claude worker 已离开核验过的空闲边界，未提交停止。');
  if(record.foreground&&await alive(record.foreground))throw new BridgeError('process_owned_by_user','原生前台窗口仍在运行，未停止用户窗口。');
  const beforeSignal=()=>{
    guard?.();
    if(target&&!armed){armClaudeHandoff(home,target,check,true);armed=true;}
    else check();
  };
  for(const identity of [record.native,record.wrapper,record.worker])if(identity){
    const ownership=childProcessOwnership(home,record,identity);
    if(ownership.state!=='current'){if(ownership.state==='previous_boot'||await ownedProcessState(identity)==='dead')continue;throw unconfirmedChildOwnership();}
    await releaseOwnedProcess(ownership.proof,beforeSignal);
  }
  guard?.();
  return withClaudeChildWrite(home,()=>{
    check();
    const result={...record,phase:handoffId?'handoff' as const:'released' as const,...(handoffId?{handoffId}:{}),updatedAt:Date.now()};
    atomicJson(claudeChildFile(home,record.peerId),result);return result;
  });
}

export async function runClaudeWorker(target:string):Promise<void>{
  const home=bridgeHome(),launchId=process.env.NXBRIDGE_CLAUDE_WORKER_LAUNCH;
  const commandKey=process.env.NXBRIDGE_CLAUDE_WORKER_COMMAND;
  delete process.env.NXBRIDGE_CLAUDE_WORKER_COMMAND;
  const invalid=()=>new BridgeError('claude_worker_record','缺少有效的托管 Claude 启动记录。');
  if(!launchId||!target.endsWith(':'+launchId))throw invalid();
  const peerId=target.slice(0,-launchId.length-1);
  const record=await settleFileRead(()=>claudeChild(home,peerId),candidate=>candidate?.launchId===launchId&&
    candidate.phase==='starting'&&candidate.workerStart?.stage==='reserved',performance.now()+10000,{readOnLateWake:true});
  if(!record||record.phase!=='starting'||record.launchId!==launchId||record.workerStart?.stage!=='released'||
    !record.worker||record.worker.pid!==process.pid||record.worker.startedAt!==(await processIdentity(process.pid)).startedAt)throw invalid();
  const ownership=workerStartProof(home,record);
  if(!ownership?.completionFile)throw invalid();
  const state:ClaudeChildRecord={...record},publication=claudeWorkerPublication(home,state),health=new ClaudeStreamHealth(),pending=new Map<string,{resolve:(value?:unknown)=>void;reject:(e:Error)=>void;timer:NodeJS.Timeout}>();
  let redact:(value:string)=>string=redactDiagnosticText;
  const describe=(error:unknown)=>redact(describeError(error));
  let stopping=false,closed=false,inputBroken=false,checking=false,dirty=false,finished=false,child:ReturnType<typeof spawnSelectedHost>|undefined,timer:NodeJS.Timeout|undefined,server:Awaited<ReturnType<typeof listenWorkerSocket>>|undefined,runtime:Awaited<ReturnType<typeof registerRuntimeProcess>>|undefined,stoppingWork:Promise<ClaudeChildRecord>|undefined;
  const snapshot=()=>{if(!state.hasSession&&state.configHome&&claudeHistoryExists(state.configHome,state.sessionId)){state.hasSession=true;dirty=true;}state.health=health.get();state.human=health.human;state.updatedAt=Date.now();};

  const save=(requireCurrent=false,observed?:ModelProfile)=>{snapshot();if(!publication.save(observed)&&requireCurrent)throw handoffChanged();dirty=false;};
  const fail=(message:string):boolean=>{
    if(stopping||state.phase!=='starting'&&state.phase!=='active')return false;
    stopping=true;state.phase='failed';state.error=message;save();return true;
  };
  const controlRequest=async(request:Record<string,unknown>):Promise<unknown>=>{
    if(!child?.stdin?.writable)throw profileChangeFailure(new BridgeError('claude_child_offline','托管 Claude 已离线。'),false);
    const requestId=randomUUID();return new Promise((resolve,reject)=>{const timeout=setTimeout(()=>{pending.delete(requestId);reject(new BridgeError(request.subtype==='interrupt'?'claude_interrupt_timeout':'claude_profile_timeout','Claude 尚未确认控制请求；未自动重试。'));},4000);pending.set(requestId,{resolve,reject,timer:timeout});child!.stdin!.write(JSON.stringify({type:'control_request',request_id:requestId,request})+'\n',error=>{if(error){clearTimeout(timeout);pending.delete(requestId);reject(error);}});});
  };
  const interrupt=()=>controlRequest({subtype:'interrupt'});
  const profileReady=()=>!stopping&&state.phase==='active'&&publication.current();
  const profileChanged=()=>new BridgeError('session_changed','托管 Claude 已交接，无法核实本次设置。');
  const readProfile=async()=>{
    const settings=await controlRequest({subtype:'get_settings'}) as {effective?:ModelProfile;sources?:{source:string;settings:ModelProfile}[];applied?:{model?:string;effort?:string|number}};
    const applied=settings?.applied??{},raw=settings?.effective?.model,echo=raw&&settings.sources?.find(source=>source.source==='flagSettings')?.settings.model===raw;

    const actual={...(applied.model?{model:applied.model}:{}),...(applied.effort!==undefined&&applied.effort!==null?{effort:applied.effort}:{})};

    if(stopping)throw profileChanged();
    save(true,actual);
    return{...actual,...(echo?{requestedModel:raw}:{})};
  };

  let checkingProfile=false;
  const profileControl=async(profile?:ModelProfile)=>{

    const current=health.get();
    const busy=current&&(!['ready','failed'].includes(current.state)||current.tools.length||current.humanRequests?.length)||health.human;
    if(checkingProfile||profile&&busy||!profileReady())
      throw profileChangeFailure(new BridgeError('session_busy','搭档仍在工作，设置将在安全空闲点应用。'),false);
    checkingProfile=true;
    let accepted=false;
    try{
      if(!profile)return await readProfile();
      await controlRequest({subtype:'apply_flag_settings',settings:{...(profile.model?{model:profile.model}:{}),...(profile.effort!==undefined?{effortLevel:profile.effort,ultracode:false}:{})}});
      accepted=true;
      if(!profileReady())throw profileChanged();
      return await readProfile();
    }catch(error){
      if(!profile)throw error;
      throw profileChangeFailure(error,true,accepted);
    }finally{checkingProfile=false;}
  };
  const stop=(handoffId?:string,idle?:IdleStop,armed=false):Promise<ClaudeChildRecord>=>{
    const target=handoffId?claudeHandoffTarget(state,handoffId):undefined;
    if(target)acceptClaudeHandoff(home,target,armed,()=>!!state.worker&&!!state.native&&
      ['starting','active'].includes(state.phase)&&publication.current(),stopping);
    if(stopping)return Promise.reject(new BridgeError('claude_child_stopping','托管 Claude 正在退出。'));stopping=true;
    const original=state.phase;
    let signalled=false;
    const beforeSignal=()=>{publication.guard();signalled=true;};
    const work=(async()=>{
    try{
      if(idle){
        const current=health.get();
        if(health.human||!current||!['ready','failed'].includes(current.state)||current.tools.length||current.humanRequests?.length||current.lastEventAt!==idle.lastEventAt||state.native?.pid!==idle.native.pid||state.native.startedAt!==idle.native.startedAt)throw new BridgeError('session_busy','托管 Claude 在停止前又开始工作，已保留原进程。');
      }else if(!closed&&!inputBroken)await interrupt();


      state.phase=handoffId?'handoff':'released';if(handoffId)state.handoffId=handoffId;save(true);
      await stopProcess(home,state,state.native,beforeSignal);await stopProcess(home,state,state.wrapper,beforeSignal);
      save();setTimeout(()=>void finish(),30);return state;
    }catch(error){
      state.error=describe(error);
      if(!target){stopping=false;save();throw error;}


      while(!finished){
        try{
          if(!signalled&&await alive(state.native)&&!closed){
            state.phase=original;delete state.handoffId;
            save();finishClaudeHandoff(home,target,'final');stopping=false;
          }else{

            save();finishClaudeHandoff(home,target,'partial');
            setTimeout(()=>void awaitPartialExit(),30);
          }
          break;
        }catch(receiptError){

          state.error=describe(error)+' '+describe(receiptError);await delay(500);
        }
      }
      throw error;
    }
    })();
    stoppingWork=work.finally(()=>{stoppingWork=undefined;});return stoppingWork;
  };
  const awaitPartialExit=async()=>{
    while(!finished){
      const running=await Promise.all([state.native,state.wrapper].map(v=>alive(v).catch(()=>true)));
      if(!running.some(Boolean)){await finish();return;}
      await delay(1000);
    }
  };
  const finish=async()=>{if(finished)return;finished=true;stopping=true;if(state.phase==='failed')process.exitCode=1;clearInterval(timer);for(const p of pending.values()){clearTimeout(p.timer);p.reject(new BridgeError('claude_child_offline','托管 Claude 已退出。'));}pending.clear();try{await server?.close();if(runtime)try{unlinkSync(runtime.file);}catch{}}finally{supervisor.stop();}};
  const supervisor=await supervisePosixGroup(async()=>{try{await stop();}catch(error){state.error=describe(error);save();}finally{await finish();}});
  supervisor.completion(ownership.completionFile);
  const armHost=()=>{
    if(stopping||state.phase!=='starting'||!workerStartProof(home,state)||disabledMember(home,{host:'claude',memberId:peerId}))throw invalid();

    state.workerStart={stage:'hostPossible',recordId:ownership.id};save(true);
  };
  try{
    publication.guard();
    server=await listenWorkerSocket(home,async(method,params:any)=>{
      if(method==='ping')return{pid:process.pid};
      if(method==='status'){snapshot();return state;}
      if(method==='profile.get')return profileControl();
      if(method==='profile')return profileControl(modelProfileSchema.parse(params));
      if(method==='interrupt'){await interrupt();save();return state;}
      if(method==='stop'){
        if(params?.expected!==undefined)assertClaudeChildStopGeneration(state,params.expected);
        return stop(typeof params?.handoffId==='string'?params.handoffId:undefined,params?.idle,params?.handoffProtocol===1);
      }
      throw new BridgeError('unknown_method','不支持的托管 Claude 控制命令。');
    },state.address);
    state.workerStart={stage:'bound',recordId:ownership.id};state.idleStop=true;state.handoffProtocol=1;
    runtime=await registerRuntimeProcess(home,{role:'claude-worker'});save(true);
    const resuming=state.hasSession;
    const config=loadConfig(home);
    redact=claudeConfigDiagnostics(config).text;
    const options={cwd:state.cwd,home,sessionId:resuming?state.sessionId:undefined,...claudeRestoreAffinity(state)};

    if(!state.executable)throw invalid();
    const reserved=selectHostLaunch('claude',config,{...options,unobserved:!state.profileId});
    const actual=claudeLaunchAffinity(reserved);
    if(commandKey!==workerCommandKey(reserved,config)||actual.executable!==state.executable||
      actual.configHome!==state.configHome||actual.configHomeExplicit!==state.configHomeExplicit||
      actual.profileId!==state.profileId||(state.profileSource||actual.profileSource)&&!sameLaunchProfileSource(state.profileSource,actual.profileSource))
      throw new BridgeError('claude_launch_unverified','托管 Claude 的入口或登录在预约后已改变，未启动宿主。');
    const launch=await prepareOwnedLaunch(await selectSessionLaunch('claude',config,options,{reserved}));
    redact=launchDiagnostics(launch).text;
    Object.assign(state,claudeLaunchAffinity(launch));
    if(disabledMember(home,{host:'claude',memberId:peerId}))throw new BridgeError('member_disabled','此成员的 nxbridge 已关闭，未启动原生后台。');
    const profile=state.modelProfile??{},settings=claudeProfileSettings(profile),permissionArgs=state.launchSourcePermission!==undefined?ownedClaudeArgs(state.launchSourcePermission,profile):Object.keys(settings).length?['--settings',JSON.stringify(settings)]:[];
    const inboxArgs=await claudeInboxLaunchArgs(home,launch);

    if(state.launchSourcePermission!==undefined){
      requireClaudeBypassConsent(launch.configHome,state.cwd,launch);
      launch.env=claudeAutonomousEnvironment(launch.env);
    }
    const args=claudeLaunchArgs(launch.sessionArgs??[],['-p',resuming?'--resume':'--session-id',state.sessionId,
      '--input-format','stream-json','--output-format','stream-json','--verbose','--include-partial-messages',
      '--permission-prompt-tool','stdio',...permissionArgs,...claudeProfileArgs(profile),...inboxArgs],launch.cwd);
    requireClaudeLogin(state,launch);
    armHost();
    try{child=spawnSelectedHost(launch,args,{stdio:['pipe','pipe','pipe']});}
    catch(error){delete state.workerStart;throw error;}

    child.stdin!.on('error',()=>{inputBroken=true;});

    child.stdout!.setEncoding('utf8');child.stdout!.on('data',lineSplitter(OUTPUT_LINE_LIMIT,{
      line:line=>{try{const message=JSON.parse(line);if(message.type==='control_response'){const p=pending.get(message.response?.request_id);if(p){clearTimeout(p.timer);pending.delete(message.response.request_id);message.response.subtype==='success'?p.resolve(message.response.response):p.reject(new BridgeError('claude_control_rejected','Claude 拒绝了控制请求。'));}}health.observe(message);dirty=true;}catch{}},
      overflow:()=>{state.outputDropped={count:(state.outputDropped?.count??0)+1,at:Date.now()};dirty=true;},
    }));

    child.stderr!.on('data',()=>{});child.on('error',error=>{
      if(!child?.pid){delete state.workerStart;state.hostUnsubmitted=true;}
      fail('Claude 启动失败：'+describe(error));
    });
    child.on('close',(code,signal)=>{closed=true;if(fail(`Claude 子进程已退出（${signal??code??'unknown'}）；只会恢复同一会话，不重放消息。`))void finish();});
    await new Promise<void>((resolve,reject)=>{child!.once('spawn',resolve);child!.once('error',reject);});state.wrapper={...await processIdentity(child.pid!),generationFormat};save(true);
    await rememberOwnedChild(home,child,'claude-child',{peerId,sessionId:state.sessionId,configHome:launch.configHome});
    const deadline=performance.now()+18000;let pendingIdentity:unknown;
    while(!closed&&performance.now()<deadline){
      if(stoppingWork)await stoppingWork.catch(()=>{});
      if(stopping||closed||performance.now()>=deadline)break;
      try{
        let native:ProcessIdentity;
        try{native=await nativeDescendant(ownership.identity.pid,'claude',0,undefined,ownership);}
        catch(error){if((error as BridgeError).code!=='launch_owner_unverified')throw error;throw new BridgeError('claude_identity_pending',describeError(error));}
        if(stopping||closed)continue;
        state.native={...native,generationFormat};delete state.workerStart;
        if(!ownedProcesses(home).records.some(value=>value.peerId===peerId&&!value.releasedToUser&&ownedRecordMatchesGeneration(value,native)))await recordOwnedProcess(home,{role:'claude-child',identity:native,parent:state.wrapper,peerId,sessionId:state.sessionId,configHome:launch.configHome,proof:{kind:'spawn'}});
        let env:string[];
        try{env=readFileSync('/proc/'+native.pid+'/environ','utf8').split('\0');}
        catch(error){if((error as NodeJS.ErrnoException).code!=='ENOENT')throw error;throw new BridgeError('claude_identity_pending',describeError(error));}
        const value=(key:string)=>env.find(entry=>entry.startsWith(key+'='))?.slice(key.length+1);
        const {configHome,configHomeExplicit}=claudeChildLogin(launch,resuming,value('CLAUDE_CONFIG_DIR'),value('HOME'));
        if(stopping||closed)continue;
        state.configHome=configHome;state.configHomeExplicit=configHomeExplicit;save(true);let official:{sessionId:string;cwd:string;pid?:number;procStart?:string;messagingSocketPath?:string};

        try{official=await readJsonAfterWrite(path.join(configHome,'sessions',native.pid+'.json'),Math.min(deadline,performance.now()+150),{missing:true});}
        catch(error){if(!(error instanceof SyntaxError)&&(error as NodeJS.ErrnoException).code!=='ENOENT')throw error;throw new BridgeError('claude_identity_pending','等待原生 Claude 发布完整的会话登记。');}

        if(stopping||closed)continue;
        if(!await alive(native))throw new BridgeError('claude_identity_pending','等待原生 Claude 身份。');
        if(stopping||closed)continue;
        if(performance.now()>=deadline)break;
        if(official.sessionId!==state.sessionId)throw new BridgeError('session_changed','原生 Claude 发布了不同的会话 ID，未认领后台。');
        if(!matchesProcess(official,native)||!official.messagingSocketPath)throw new BridgeError('claude_identity_pending','等待原生 Claude 身份。');
        state.phase='active';state.registration={host:'claude',sessionId:state.sessionId,cwd:official.cwd,name:'后台 Claude（托管子进程）',kind:'root',state:'ready',endpoint:{mode:'claude-inbox',address:official.messagingSocketPath,pid:native.pid,procStart:native.startedAt,generationFormat,configHome,configHomeExplicit,epoch:`${native.pid}:${native.startedAt}:${official.messagingSocketPath}`}};
        delete state.creatingSession;
        recordHostLaunch(home,'claude-child',{...launch,configHome,configHomeExplicit},native.pid);save(true);break;
      }catch(error){
        if(closed)break;

        if(!(error instanceof BridgeError)||error.code!=='claude_identity_pending')throw error;
        pendingIdentity=error;await delay(150);
      }
    }
    if(stoppingWork)await stoppingWork.catch(()=>{});
    if(stopping&&state.phase!=='failed')return;
    if(state.phase!=='active')throw new BridgeError('claude_child_failed',state.error??('启动命令没有发布可核验的同一 Claude 会话和 inbox；请核对信任与插件状态。'+(pendingIdentity?' 原因：'+describeError(pendingIdentity):'')));

    timer=setInterval(()=>{
      if(stopping||checking||state.phase!=='active')return;
      checking=true;
      void(async()=>{
        const nativeAlive=await alive(state.native);
        if(stopping||state.phase!=='active')return;
        if(!nativeAlive){
          if(!fail('Claude 原生进程已退出；保留同一会话 ID。'))return;
          try{await stopProcess(home,state,state.wrapper);}
          catch(error){state.error+=' '+describe(error);save();}
          finally{await finish();}
        }else if(dirty)save();
      })().catch(error=>{if(!stopping&&state.phase==='active'){state.error=describe(error);save();}}).finally(()=>{checking=false;});
    },500);
  }catch(error){

    if(server){state.phase='failed';state.error=describe(error);
      if(state.workerStart?.stage!=='hostPossible'){
        if(!child?.pid&&!state.native&&!state.wrapper)state.hostUnsubmitted=true;
        delete state.workerStart;
      }
      if(error instanceof BridgeError&&error.code==='original_home_changed')state.errorCode=error.code;
      save();for(const identity of [state.native,state.wrapper])try{await stopProcess(home,state,identity);}catch(cleanup){process.stderr.write('托管启动失败后的回收未完成：'+describe(cleanup)+'\n');}try{await finish();}catch(cleanup){process.stderr.write('托管 worker 关闭未完成：'+describe(cleanup)+'\n');}}else supervisor.stop();
    throw new BridgeError(error instanceof BridgeError?error.code:'claude_child_failed',describe(error));
  }
}


export function claudeChildLogin(launch:{configHome:string;configHomeExplicit?:boolean},resuming:boolean,configured?:string,userHome?:string){
  const configHomeExplicit=!!configured;
  const configHome=configured||(userHome&&path.isAbsolute(userHome)?configHomeFor('claude',{HOME:userHome}):undefined);
  if(!configHome||!path.isAbsolute(configHome))throw new BridgeError('claude_identity_pending','等待核验原生 Claude 的配置目录。');
  if(resuming&&(!sameLiteralPath(launch.configHome,configHome)||launch.configHomeExplicit!==undefined&&launch.configHomeExplicit!==configHomeExplicit))
    throw new BridgeError('original_home_changed','原生 Claude 启动后使用了不同的配置目录或登录方式，请让启动命令沿用原会话的目录写法。');
  return{configHome,configHomeExplicit};
}
