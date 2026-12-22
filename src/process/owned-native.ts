import path from 'node:path';
import {compareWindowScope,currentWindowScope,prepareWindowScope,type WindowScope} from './window-scope.js';
import { randomUUID } from 'node:crypto';
import { readdirSync, unlinkSync } from 'node:fs';
import {atomicJson,readJson} from '../shared/files.js';
import {readJsonAfterWrite} from '../shared/file-observation.js';
import { generationFormat, claudeBackgroundHost, matchesProcess, processAncestors, processArguments, processIdentity, type ProcessIdentity } from './process.js';
import {claudeBinaryImage,claudeNodeImage,claudeProcessEntry} from './claude-entry.js';
import {isClaudeNpmEntry} from './host-entry.js';
import { ownedProcessState } from './process-stop.js';
import { currentLinuxBootId, isCurrentLinuxBoot, ownedProcesses, ownedRecordMatchesGeneration, predatesLinuxBoot, prepareProcessRegistry, processRegistryDirectory, recordOwnedProcess } from './owned-processes.js';
import {BridgeError,describeError,RuntimeRecoveryHold} from '../shared/errors.js';
import type {LaunchProfileAffinity,Peer} from '../types.js';
import type {SessionRecord} from '../hosts/claude/claude-inbox.js';
import {CLAUDE_CREATION_DIAGNOSTICS,CLAUDE_LAUNCH_DIAGNOSTICS} from '../shared/claude-launch-text.js';
import {stateDirectory} from '../storage/state-directory.js';
import { sameHostImage } from '../hosts/host-launch.js';
import { hostControlResult } from '../shared/host-control-error.js';
import {remainingTime} from '../shared/time-budget.js';

interface NativeStopReceipt {
  launchId:string;handle:string;sessionId:string;configHome:string;bootId?:string;
  native:{pid:number;startedAt:string};supervisor:{pid:number;startedAt:string};
}
export interface NativeSubmission {
  stage:'prepared'|'submitted'|'absent';
  attempt:1|2;
  cwd:string;

  reservation?:string;
  submittedAt?:number;
  inbox?:{address:string;boot:string};
}
export interface NativeOwnership extends LaunchProfileAffinity {
  version:1;id:string;home:string;peerId:string;configHome:string;phase:'intent'|'bound'|'failed'|'unproven';createdAt:number;failure?:string;
  sessionId?:string;handle?:string;scope?:string;native?:Pick<ProcessIdentity,'pid'|'startedAt'|'generationFormat'>;nativeImage?:string;supervisor?:{pid:number;startedAt:string};releasedToUser?:boolean;

  nativeScript?:string;hostVersion?:string;bootId?:string;stopReceipt?:NativeStopReceipt;
  submission?:NativeSubmission;
  launchScope?:WindowScope;

  recoveryStop?:{incidentId:string;target?:NativeStopReceipt};
}
export const NATIVE_RESUME_HANDBACK='resume-handback:';
export const isNativeResumeObservation=(value:NativeOwnership|undefined):boolean=>
  value?.phase==='unproven'||value?.phase==='failed'&&value.failure?.startsWith(NATIVE_RESUME_HANDBACK)===true;
export async function nativeSupervisorAvailable(configHome:string):Promise<boolean>{
  return !!await nativeSupervisorIdentity(configHome);
}
export function nativeSupervisorIdentity(configHome:string,deadline=performance.now()+250):Promise<ProcessIdentity|undefined>{
  return readNativeSupervisorIdentity(configHome,deadline,false);
}

export function verifyNativeSupervisorIdentity(configHome:string,deadline=performance.now()+250,processDeadline?:number,readProcess=processIdentity):Promise<ProcessIdentity|undefined>{
  return readNativeSupervisorIdentity(configHome,deadline,true,processDeadline,readProcess);
}
type SupervisorRegistration={supervisorPid?:number;supervisorProcStart?:string;pid?:number;procStart?:string};
const supervisorFile=(configHome:string)=>path.join(configHome,'daemon.status.json');

export function assertNativeSupervisorRegistration(configHome:string,expected:ProcessIdentity):void{
  const changed=()=>new BridgeError('claude_native_retirement_waiting','Claude 原生管理器的登记已变化，已保留启动归属。');
  let value:SupervisorRegistration;
  try{value=readJson<SupervisorRegistration>(supervisorFile(configHome));}catch{throw changed();}
  if(!value||typeof value!=='object')throw changed();
  const dedicated='supervisorPid' in value||'supervisorProcStart' in value;
  const pid=dedicated?value.supervisorPid:value.pid,procStart=dedicated?value.supervisorProcStart:value.procStart;
  if(pid!==expected.pid||!procStart||!matchesProcess({procStart},expected))throw changed();
}
async function readNativeSupervisorIdentity(configHome:string,deadline:number,requireAbsenceProof:boolean,processDeadline?:number,readProcess=processIdentity):Promise<ProcessIdentity|undefined>{
  const filename=supervisorFile(configHome);
  const unverified=()=>new BridgeError('claude_session_unverified','Claude 原生管理器登记暂时无法核验，保留当前后台。');
  const checkBudget=()=>{if(processDeadline!==undefined&&performance.now()>=processDeadline)throw unverified();};
  let value:SupervisorRegistration;
  checkBudget();
  try{value=await readJsonAfterWrite(filename,deadline);}catch(error){checkBudget();if((error as NodeJS.ErrnoException).code==='ENOENT')return;throw unverified();}
  checkBudget();
  if(!value||typeof value!=='object')throw unverified();
  const supervisorFields='supervisorPid' in value||'supervisorProcStart' in value;
  const pid=requireAbsenceProof&&supervisorFields?value.supervisorPid:value.supervisorPid??value.pid;
  const generation=requireAbsenceProof&&supervisorFields?value.supervisorProcStart:value.supervisorProcStart??value.procStart;

  if(requireAbsenceProof){
    const validGeneration=typeof generation==='string'&&(process.platform==='darwin'?
      /^[A-Z][a-z]{2} [A-Z][a-z]{2} {1,2}\d{1,2} \d{2}:\d{2}:\d{2} \d{4}$/.test(generation)&&Number.isFinite(Date.parse(generation+' UTC')):
      /^\d+$/.test(generation));
    if(typeof pid!=='number'||!Number.isSafeInteger(pid)||pid<=0||!validGeneration)throw unverified();
  }
  if(!pid||!generation)return;
  try{
    const identity=await readProcess(pid,{deadline:processDeadline});
    checkBudget();
    if(requireAbsenceProof){
      if(['Z','X'].includes(identity.state??''))return;
      if(!identity.procStart&&!identity.procStartFt)throw unverified();
    }
    return matchesProcess({procStart:generation},identity)?identity:undefined;
  }catch(error){checkBudget();if((error as BridgeError).code==='process_missing')return;throw requireAbsenceProof?unverified():error;}
}
const file=(home:string,peerId:string)=>path.join(processRegistryDirectory(home),'native-'+peerId+'.json');
export function nativeOwnership(home:string,peerId:string,options:{includePreviousBoot?:boolean}={}):NativeOwnership|undefined{
  let value:NativeOwnership;
  try{value=readJson<NativeOwnership>(file(home,peerId));}catch(error){if((error as NodeJS.ErrnoException).code==='ENOENT')return;throw error;}

  if(value.version!==1)throw new BridgeError('process_record_invalid','原生后台归属记录来自其他版本，未停止。');
  return options.includePreviousBoot||!predatesLinuxBoot(value.bootId)?value:undefined;
}
export function saveNativeOwnership(value:NativeOwnership):void{

  const filename=file(value.home,value.peerId);stateDirectory(path.dirname(filename),0o700);atomicJson(filename,value);
}
export function nativeOwnershipForSession(home:string,sessionId:string):NativeOwnership|undefined{
  const matches=nativeOwnershipRecords(home).filter(value=>value.sessionId===sessionId);
  if(matches.length>1)throw new BridgeError('ambiguous_background','同一原生会话存在多份启动归属，未停止。');return matches[0];
}
const readFailures=new Map<string,string>();
export function nativeOwnershipRecords(home:string,onInvalid?:(peerId:string,note:string)=>void,options:{includePreviousBoot?:boolean}={}):NativeOwnership[]{
  const directory=processRegistryDirectory(home);let names:string[];
  try{names=readdirSync(directory);}catch(error){if((error as NodeJS.ErrnoException).code==='ENOENT')return[];throw error;}
  return names.filter(name=>/^native-[a-f0-9-]{36}\.json$/.test(name)).flatMap(name=>{
    const peerId=name.slice(7,-5),filename=path.join(directory,name);
    try{const value=nativeOwnership(home,peerId,options);readFailures.delete(filename);return value?[value]:[];}
    catch(error){
      const note='原生后台归属无法读取，保留原文件，未授权停止 '+filename+'：'+describeError(error);
      if(onInvalid)onInvalid(peerId,note);
      else if(readFailures.get(filename)!==note){readFailures.set(filename,note);try{process.stderr.write(note+'\n');}catch{                    }}
      return[];
    }
  });
}
function changedLaunch():BridgeError{return new BridgeError('process_record_changed','后台启动记录或归属已改变，未覆盖当前记录。');}

export function assertNativeSnapshot(home:string,peerId:string,expected:NativeOwnership|undefined):void{
  const current=nativeOwnership(home,peerId,{includePreviousBoot:true});
  if(JSON.stringify(current)!==JSON.stringify(expected)||current?.releasedToUser)throw changedLaunch();
}
function neverSubmitted(value:NativeOwnership):boolean{

  const mark=value.submission;
  return !!mark&&!value.handle&&!value.native&&!value.releasedToUser&&
    mark.submittedAt===undefined&&!mark.inbox&&
    (value.phase==='intent'&&mark.stage==='prepared'||value.phase==='failed'&&mark.stage==='absent');
}
export function nativeLaunchUnsubmitted(value:NativeOwnership):boolean{
  return !value.sessionId&&neverSubmitted(value);
}

export function nativeResumeUnsubmitted(value:NativeOwnership):boolean{
  return !!value.sessionId&&!value.submission?.reservation&&neverSubmitted(value);
}
export function nativeCreationAbsent(value:NativeOwnership):boolean{

  return !!value.submission?.reservation&&nativeLaunchUnsubmitted(value);
}
export function nativeCreationHold(value:NativeOwnership,now=Date.now()):'unknown'|'exhausted'|undefined{
  if(nativeCreationAbsent(value))return value.submission?.attempt===1?undefined:'exhausted';
  if(!value.handle&&!value.sessionId&&now-(value.submission?.submittedAt??value.createdAt)>=300_000)return'unknown';
}
export function creationEvidenceMissing(value:NativeOwnership):RuntimeRecoveryHold{
  const hold=nativeCreationHold(value);
  if(hold){
    const code=hold==='exhausted'?'claude_creation_exhausted':value.submission?.inbox?'claude_creation_unverified':'claude_creation_no_receipt';
    return new RuntimeRecoveryHold(code,CLAUDE_CREATION_DIAGNOSTICS[code].zh);
  }
  const diagnosticAt=(value.submission?.submittedAt??value.createdAt)+300_000;
  return Object.assign(new RuntimeRecoveryHold('creation_evidence_missing','还未核实 Claude 的启动回执或后台归属，原任务和预约已保留，暂不重复启动。'),{diagnosticAt});
}

export function priorBootIntent(binding:NativeOwnership|undefined):boolean{
  if(!binding?.sessionId||binding.phase!=='intent'||binding.handle||binding.native||binding.releasedToUser||
    binding.recoveryStop||binding.stopReceipt||binding.submission?.reservation)return false;
  if(!binding.launchScope)return predatesLinuxBoot(binding.bootId);
  const current=currentWindowScope();

  if(!current)void prepareWindowScope();
  return compareWindowScope(binding.launchScope,current)==='reboot';
}
export async function beginNativeLaunch(home:string,peer:Peer,configHome:string,options?:LaunchProfileAffinity&{
  expected?:NativeOwnership;guard:()=>void;reservation?:string;executable:string;hostVersion?:string;
}):Promise<NativeOwnership>{

  await Promise.all([prepareProcessRegistry(home),prepareWindowScope()]);
  const value:NativeOwnership={version:1,id:randomUUID(),home:path.resolve(home),peerId:peer.id,configHome,phase:'intent',createdAt:Date.now(),bootId:currentLinuxBootId(),launchScope:currentWindowScope(),...(peer.sessionId?{sessionId:peer.sessionId}:{}),...(process.env.NXBRIDGE_TEST_SCOPE?{scope:process.env.NXBRIDGE_TEST_SCOPE}:{})};
  if(options){
    const {expected,guard,reservation,executable,profileId,profileSource,configHomeExplicit,hostVersion}=options;
    guard();assertNativeSnapshot(home,peer.id,expected);
    if(reservation&&expected&&(!nativeCreationAbsent(expected)||expected.submission?.attempt!==1||
      expected.submission.reservation!==reservation||expected.submission.cwd!==peer.cwd||expected.configHome!==configHome||
      expected.configHomeExplicit!==undefined&&expected.configHomeExplicit!==configHomeExplicit))throw changedLaunch();
    Object.assign(value,{executable,profileId,profileSource,configHomeExplicit,hostVersion});
    value.submission={stage:'prepared',attempt:reservation&&expected?2:1,reservation,cwd:peer.cwd};
  }
  saveNativeOwnership(value);return value;
}
export function submitNativeLaunch(intent:NativeOwnership,executable:string,inbox?:NativeSubmission['inbox']):NativeOwnership{
  assertNativeSnapshot(intent.home,intent.peerId,intent);
  if(intent.phase!=='intent'||intent.handle||intent.native||intent.submission?.stage!=='prepared'||predatesLinuxBoot(intent.bootId))throw changedLaunch();
  const value:NativeOwnership={...intent,executable,submission:{...intent.submission,stage:'submitted',submittedAt:Date.now(),inbox}};
  saveNativeOwnership(value);return value;
}
const nativeHandlePattern=/^\s*backgrounded\s*·\s*([a-f0-9-]{8,36})(?=\s*(?:·|\(|$))/i;
export const validNativeHandle=(value:string)=>/^(?:[a-f0-9]{8,32}|[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})$/i.test(value);
function nativeLaunchHandles(output:string):string[]{

  return [...new Set(output.split(/\r?\n/).flatMap(line=>{
    const match=nativeHandlePattern.exec(line);return match?[match[1]!]:[];
  }))];
}
export function nativeLaunchHandle(output:string):string{
  const handles=nativeLaunchHandles(output);
  if(handles.length!==1||!validNativeHandle(handles[0]!)){
    const {zh,en}=CLAUDE_LAUNCH_DIAGNOSTICS.missingHandle;
    throw Object.assign(new BridgeError('claude_launch_unverified',zh),{model_message:en,user_text:zh});
  }
  return handles[0]!;
}

export function saveNativeReceipt(intent:NativeOwnership,handle:string):NativeOwnership{
  assertNativeSnapshot(intent.home,intent.peerId,intent);
  if(intent.phase!=='intent'||intent.handle||intent.native||predatesLinuxBoot(intent.bootId)||!validNativeHandle(handle)||
    intent.submission&&intent.submission.stage!=='submitted')throw changedLaunch();
  const value={...intent,handle};saveNativeOwnership(value);return value;
}

export function failNativeLaunch(intent:NativeOwnership,error:unknown,neverSpawned=false):boolean{
  if(intent.phase!=='intent'||intent.handle||intent.native||intent.releasedToUser||predatesLinuxBoot(intent.bootId)||
    JSON.stringify(nativeOwnership(intent.home,intent.peerId))!==JSON.stringify(intent))return false;

  if(!neverSpawned){
    const handles=nativeLaunchHandles(hostControlResult(error)?.stdout??'');
    if(handles.length===1&&validNativeHandle(handles[0]!))saveNativeReceipt(intent,handles[0]!);
    return false;
  }
  saveNativeOwnership({...intent,phase:'failed',failure:String(error).slice(0,1200),
    submission:intent.submission&&{...intent.submission,stage:'absent',submittedAt:undefined,inbox:undefined}});return true;
}
type NativeSessionObserver=(record:SessionRecord,identity:ProcessIdentity)=>void;

export async function rememberNativeProcesses(binding:NativeOwnership,native:ProcessIdentity,pty:ProcessIdentity|undefined,guard?:()=>void,record=recordOwnedProcess):Promise<void>{
  const {home,peerId,sessionId,configHome,handle}=binding;
  const beforeRecord=()=>{guard?.();assertNativeSnapshot(home,peerId,binding);};
  for(const identity of [native,pty]){
    if(!identity||ownedProcesses(home).records.some(value=>value.peerId===peerId&&ownedRecordMatchesGeneration(value,identity)))continue;
    await record(home,{role:'claude-native',identity,peerId,sessionId,configHome,handle,proof:{kind:'native-session',launchId:binding.id}},beforeRecord);
  }
}
export async function bindNativeLaunch(intent:NativeOwnership,agent:{id?:string;sessionId?:string;pid?:number;kind?:string},observe?:NativeSessionObserver,deadline=performance.now()+250,guard?:()=>void):Promise<NativeOwnership>{
  if(agent.kind!=='background'||!intent.handle||!agent.id||!agent.sessionId||intent.handle!==agent.id||intent.sessionId&&intent.sessionId!==agent.sessionId)throw new BridgeError('claude_launch_unverified','Claude 后台会话列表与本次启动结果不符，未认领其他会话。');
  guard?.();assertNativeSnapshot(intent.home,intent.peerId,intent);
  if(intent.phase!=='intent'||predatesLinuxBoot(intent.bootId)||intent.submission&&intent.submission.stage!=='submitted')throw changedLaunch();
  const bound={...intent,phase:'bound' as const,handle:agent.id,sessionId:agent.sessionId};saveNativeOwnership(bound);
  return captureNativeProcess(bound,agent,observe,deadline,guard);
}
export async function captureNativeProcess(binding:NativeOwnership,agent:{id?:string;sessionId?:string;pid?:number;kind?:string},observe?:NativeSessionObserver,deadline=performance.now()+250,guard?:()=>void,processDeadline?:number):Promise<NativeOwnership>{
  const initial=nativeOwnership(binding.home,binding.peerId);

  if(initial?.recoveryStop)throw new BridgeError('claude_native_recovery_waiting','原预约已提交停止，等待核实退出，未更改启动归属。');

  const enriched=binding.bootId===undefined&&isCurrentLinuxBoot(initial?.bootId)&&!binding.submission&&!initial?.submission&&
    !!binding.native?.startedAt&&binding.native.pid===agent.pid;
  if(agent.kind!=='background'||binding.phase!=='bound'||binding.handle!==agent.id||binding.sessionId!==agent.sessionId||
    predatesLinuxBoot(binding.bootId)||binding.releasedToUser||initial?.id!==binding.id||initial.releasedToUser||
    initial.phase!=='bound'||initial.handle!==binding.handle||initial.sessionId!==binding.sessionId||
    initial.bootId!==binding.bootId&&!enriched||initial.configHome!==binding.configHome||initial.configHomeExplicit!==binding.configHomeExplicit||
    initial.executable!==binding.executable||initial.native?.pid!==binding.native?.pid||
    initial.native?.startedAt!==binding.native?.startedAt)throw new BridgeError('claude_launch_unverified','当前后台进程不是本次启动的，或已交给用户窗口；未认领或停止。');
  if(!agent.pid)return initial;
  const identity=await processIdentity(agent.pid,{deadline:processDeadline}),sessionFile=path.join(binding.configHome,'sessions',agent.pid+'.json');
  const readOfficial=async()=>{
    try{
      remainingTime(processDeadline,Infinity);
      const record=await readJsonAfterWrite<SessionRecord>(sessionFile,deadline,{missing:true});
      remainingTime(processDeadline,Infinity);return record;
    }
    catch{throw new BridgeError('claude_session_unverified','Claude 原生会话登记暂时无法核验，原启动记录和进程已保留。');}
  };
  const official=await readOfficial();
  if(!official||typeof official.sessionId!=='string')throw new BridgeError('claude_session_unverified','Claude 原生会话登记暂时无法核验，原启动记录和进程已保留。');
  const argsFor=(value:ProcessIdentity)=>processArguments(value,remainingTime(processDeadline,10000));
  const node=claudeNodeImage(identity.image),script=node?await claudeProcessEntry(identity,argsFor):undefined;
  const expectedScript=initial.nativeScript??(initial.executable&&isClaudeNpmEntry(initial.executable)?initial.executable:undefined);
  const verified=node?!!script&&(!expectedScript||sameHostImage(expectedScript,script,'claude')):
    !initial.nativeScript&&(/^claude(?:\.exe)?$/i.test(identity.name)||!!identity.image&&claudeBinaryImage(identity.image));
  if(!verified||official.sessionId!==binding.sessionId||!matchesProcess(official,identity))throw new BridgeError('claude_launch_unverified','Claude 会话登记与启动结果或进程代次不符。');
  const host=await claudeBackgroundHost(identity,undefined,processDeadline,script);
  const replaced=!!initial.native&&(initial.native.pid!==identity.pid||initial.native.startedAt!==identity.startedAt);
  if(enriched&&replaced)throw changedLaunch();
  const supervisor=!initial.supervisor||replaced?await readNativeSupervisorIdentity(initial.configHome,deadline,false,processDeadline):undefined;

  const ancestry=host&&supervisor?await processAncestors(host.pid,2,remainingTime(processDeadline,10000)):[];
  const linked=!!host&&!!supervisor&&ancestry[0]?.startedAt===host.startedAt&&ancestry[1]?.pid===supervisor.pid&&ancestry[1].startedAt===supervisor.startedAt;
  if(replaced){

    const ownedHost=host&&ownedProcesses(binding.home).records.some(value=>!value.releasedToUser&&value.proof.launchId===binding.id&&ownedRecordMatchesGeneration(value,host));
    const supervisorEntry=linked&&await claudeProcessEntry(supervisor!,argsFor);
    const ownedSupervisor=supervisorEntry&&(!script||supervisorEntry===script)&&supervisor!.image&&identity.image&&sameHostImage(supervisor!.image,identity.image,'claude')&&(!initial.nativeImage||sameHostImage(initial.nativeImage,identity.image,'claude'));
    if(await ownedProcessState(initial.native!,{deadline:processDeadline})!=='dead'||!ownedHost&&!ownedSupervisor)throw new BridgeError('process_record_changed','同一 Claude 会话已换成未登记的新进程，未认领用户窗口。');
  }
  await rememberNativeProcesses(initial,identity,host,()=>{remainingTime(processDeadline,Infinity);guard?.();});

  const current=await readOfficial();
  if(!current||typeof current.sessionId!=='string')throw new BridgeError('claude_session_unverified','Claude 原生会话登记暂时无法核验，原启动记录和进程已保留。');
  if(current.sessionId!==binding.sessionId||!matchesProcess(current,identity))throw new BridgeError('claude_launch_unverified','Claude 会话在归属核验期间已切换或换代。');
  assertNativeSnapshot(binding.home,binding.peerId,initial);
  remainingTime(processDeadline,Infinity);guard?.();
  const result={...initial,bootId:currentLinuxBootId(),...(linked?{supervisor:{pid:supervisor!.pid,startedAt:supervisor!.startedAt}}:{}),native:{pid:identity.pid,startedAt:identity.startedAt,generationFormat},nativeImage:identity.image,...(script?{nativeScript:script}:{})};saveNativeOwnership(result);observe?.(current,identity);return result;
}
export function forgetNativeOwnership(value:NativeOwnership):void{

  if(nativeLaunchUnsubmitted(value)||nativeResumeUnsubmitted(value))assertNativeSnapshot(value.home,value.peerId,value);
  else if(nativeOwnership(value.home,value.peerId,{includePreviousBoot:true})?.id!==value.id)throw new BridgeError('process_record_changed','后台归属记录已经变化，保留新记录。');
  try{unlinkSync(file(value.home,value.peerId));}catch(error){if((error as NodeJS.ErrnoException).code!=='ENOENT')throw error;}
}
