import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {unlinkSync} from 'node:fs';
import {atomicJson,readJson,sameDirectory} from '../../shared/files.js';
import {BridgeError} from '../../shared/errors.js';
import {nativeOwnership,type NativeOwnership} from '../../process/owned-native.js';
import {predatesLinuxBoot} from '../../process/owned-processes.js';
import {compareWindowScope,currentWindowScope,type WindowScope} from '../../process/window-scope.js';
import type {OwnedProcessRecord} from '../../process/owned-processes.js';
import type {ProcessIdentity} from '../../process/process.js';
import {sameLiteralPath} from '../launch-profiles.js';

export interface NativeAgent {id:string;sessionId:string;kind?:string;pid?:number;status?:string;waitingFor?:string;state?:string}
type Generation=Pick<ProcessIdentity,'pid'|'startedAt'>;
export const sameGeneration=(a?:Generation,b?:Generation)=>a?.pid===b?.pid&&a?.startedAt===b?.startedAt;
const valid=(value?:Generation)=>!!value&&Number.isSafeInteger(value.pid)&&value.pid>0&&typeof value.startedAt==='string'&&!!value.startedAt;
const identity=(value?:Generation)=>value&&[value.pid,value.startedAt];
const invalid=()=>new BridgeError('claude_native_retirement_waiting','后台预约的恢复凭据尚未核实，保留原会话和启动归属。');



const file=(home:string,id:string)=>path.join(home,'run','claude-recovery-'+encodeURIComponent(id)+'.json');
export interface RestartWait {
  version:1;phase:'waiting';launchId:string;sessionId?:string;at:number;revision:string;snapshot:string;eligible:boolean;
  supervisor?:Generation;scope?:WindowScope;
}
type ResumeSource=Pick<NativeOwnership,'configHome'|'configHomeExplicit'|'executable'|'profileId'|'profileSource'|'nativeImage'|'nativeScript'> &
  {version:1;phase:'resume';launchId:string;sessionId:string;handle:string;incidentId:string;legacy?:true};
function readRecovery(home:string,id:string):RestartWait|ResumeSource|undefined{
  let value:RestartWait|ResumeSource;
  try{value=readJson(file(home,id));}
  catch(error){if((error as NodeJS.ErrnoException).code==='ENOENT')return;throw invalid();}
  if(value?.version!==1||!value.launchId||!(value.phase==='resume'?value.sessionId&&value.configHome&&value.handle&&value.incidentId:
    value.phase==='waiting'&&value.revision&&Number.isFinite(value.at)&&typeof value.snapshot==='string'&&
    (!value.supervisor||valid(value.supervisor))))throw invalid();
  return value;
}

export function recordedWait(home:string,id:string):RestartWait|undefined{
  const saved=readRecovery(home,id);
  if(saved?.phase==='waiting')return saved;
}
export function restartBootChanged(binding:NativeOwnership,wait?:RestartWait):boolean{
  const boot=compareWindowScope(wait?.scope??binding.launchScope,currentWindowScope());
  return predatesLinuxBoot(binding.bootId)||boot!=='unknown'&&boot!=='same';
}
export function rememberRestartWait(binding:NativeOwnership,observation:{snapshot:string;eligible:boolean;supervisor?:Generation},cached?:RestartWait):RestartWait{
  const {home,peerId,sessionId,id:launchId}=binding;
  const durable=readRecovery(home,peerId),now=Date.now();
  const prior=durable?.phase==='waiting'&&durable.revision===cached?.revision?cached:durable;
  const pinned=binding.supervisor??(prior?.phase==='waiting'&&prior.launchId===launchId?prior.supervisor:undefined);
  const current=observation.supervisor;
  const eligible=observation.eligible&&!!current&&(!pinned||sameGeneration(current,pinned))&&
    !restartBootChanged(binding,prior?.phase==='waiting'&&prior.launchId===launchId?prior:undefined);
  if(prior?.phase==='waiting'&&prior.launchId===launchId&&prior.sessionId===sessionId&&prior.at<=now&&
    prior.snapshot===observation.snapshot&&prior.eligible===eligible)return prior;
  const next:RestartWait={version:1,phase:'waiting',launchId,sessionId,at:now,revision:randomUUID(),
    snapshot:observation.snapshot,eligible,scope:prior?.phase==='waiting'&&prior.launchId===launchId?prior.scope??currentWindowScope():currentWindowScope(),
    supervisor:pinned??(eligible&&current?{pid:current.pid,startedAt:current.startedAt}:undefined)};
  atomicJson(file(home,peerId),next);return next;
}
export function clearRecovery(home:string,id:string,launchId:string,phase:'waiting'|'resume'='waiting',revision?:string):void{
  const saved=readRecovery(home,id);
  if(saved?.launchId!==launchId||saved.phase!==phase)return;
  if(revision!==undefined&&revision!==(saved.phase==='resume'?saved.incidentId:saved.revision))return;
  try{unlinkSync(file(home,id));}catch(error){if((error as NodeJS.ErrnoException).code!=='ENOENT')throw error;}
}
export function rememberResumeSource(binding:NativeOwnership):void{
  const {id:launchId,sessionId,handle,configHome,configHomeExplicit,executable,profileId,profileSource,nativeImage,nativeScript}=binding;
  const incidentId=binding.recoveryStop?.incidentId;
  if(!sessionId||!handle||!incidentId)throw invalid();
  const target=recoveryTarget(binding);
  const saved=readRecovery(binding.home,binding.peerId);
  if(saved&&(saved.launchId!==launchId||saved.sessionId!==sessionId||
    saved.phase==='resume'&&(saved.incidentId!==incidentId||saved.handle!==handle||!sameLiteralPath(saved.configHome,configHome))))throw invalid();
  const source:ResumeSource={version:1,phase:'resume',launchId,sessionId,handle,incidentId,configHome,configHomeExplicit,
    executable,profileId,profileSource,nativeImage,nativeScript,...(!target?{legacy:true}:{})};
  atomicJson(file(binding.home,binding.peerId),source);
}
export function resumeSource(home:string,peerId:string,sessionId:string|null){
  const saved=readRecovery(home,peerId);
  if(saved?.phase==='resume'&&saved.sessionId===sessionId)return saved;
}

export function restartEvidence(binding:NativeOwnership,related:NativeAgent[],records:OwnedProcessRecord[],
    states:string[],launchKey:string,supervisor?:Generation):string{
  const {id,peerId,sessionId,handle,bootId,configHome,configHomeExplicit,native,profileSource}=binding;

  const known=(value:string|undefined,allowed:string[])=>value===undefined?null:allowed.includes(value)?value:'other';
  return JSON.stringify([id,peerId,sessionId,handle,bootId,configHome,configHomeExplicit,identity(native),identity(binding.supervisor),launchKey,
    binding.executable,binding.profileId,profileSource?.kind,profileSource?.sessionId,binding.nativeImage,binding.nativeScript,
    related.map(a=>[a.id===handle,a.sessionId===sessionId,a.kind==='background',Number.isSafeInteger(a.pid)?a.pid:null,
      known(a.state,['working','blocked']),known(a.status,['busy','waiting','idle']),!!a.waitingFor]).sort(),
    records.map(r=>[r.id,identity(r.identity),r.bootId,r.handle,r.configHome,r.releasedToUser]),states,identity(supervisor)]);
}


export function recoveryBeforeLaunch(home:string,peerId:string,sessionId:string|null){
  const saved=readRecovery(home,peerId);
  if(!saved||!sessionId||saved.sessionId!==sessionId)return;
  if(saved.phase==='resume')return saved;
  let snapshot:unknown;
  try{snapshot=JSON.parse(saved.snapshot);}catch{throw invalid();}
  if(!Array.isArray(snapshot))throw invalid();

  const [launchId,member,sid,handle,bootId,configHome,explicit,native]=snapshot;
  const records=snapshot[17];
  if(launchId!==saved.launchId||member!==peerId||sid!==sessionId||typeof handle!=='string'||!handle||
    typeof configHome!=='string'||!path.isAbsolute(configHome)||!Array.isArray(records)||
    explicit!=null&&typeof explicit!=='boolean'||bootId!=null&&typeof bootId!=='string')throw invalid();
  const processProof=(raw:unknown,boot:unknown)=>{
    if(!Array.isArray(raw)||boot!=null&&typeof boot!=='string')throw invalid();
    const identity:Generation={pid:raw[0],startedAt:raw[1]};
    if(!valid(identity))throw invalid();
    return{identity,bootId:boot??undefined};
  };
  const observed=records.map(row=>{
    if(!Array.isArray(row)||row[3]!=null&&row[3]!==handle||typeof row[4]!=='string'||!sameLiteralPath(row[4],configHome)||row[5])throw invalid();
    return processProof(row[1],row[2]);
  });
  if(native!=null)observed.push(processProof(native,bootId));
  return{phase:saved.phase,launchId:saved.launchId,sessionId,handle,configHome,configHomeExplicit:explicit??undefined,
    observed,revision:saved.revision,supervisor:saved.supervisor,bootId:bootId??undefined};
}


export function matchesStopReceipt(binding:NativeOwnership,receipt=binding.stopReceipt){
  return !!receipt&&receipt.launchId===binding.id&&receipt.handle===binding.handle&&
    receipt.sessionId===binding.sessionId&&receipt.bootId===binding.bootId&&typeof receipt.configHome==='string'&&
    sameLiteralPath(receipt.configHome,binding.configHome)&&valid(binding.native)&&sameGeneration(receipt.native,binding.native)&&
    valid(receipt.supervisor)&&(!binding.supervisor||sameGeneration(binding.supervisor,receipt.supervisor));
}

export function recoveryTarget(binding:NativeOwnership){
  const {recoveryStop,stopReceipt}=binding,target=recoveryStop?.target;
  if(binding.phase!=='bound'||binding.releasedToUser||!binding.handle||!binding.sessionId||!valid(binding.native)||
    !recoveryStop?.incidentId)throw invalid();
  for(const receipt of [target,stopReceipt]){
    if(receipt!==undefined&&!matchesStopReceipt(binding,receipt))throw invalid();
  }
  if(target&&stopReceipt&&!sameGeneration(target.supervisor,stopReceipt.supervisor))throw invalid();
  return target;
}


export function nativeStopSubmitted(home:string,peerId:string,sessionId:string,incidentId:string):boolean{
  const binding=nativeOwnership(home,peerId,{includePreviousBoot:true});
  if(!binding){
    return resumeSource(home,peerId,sessionId)?.incidentId===incidentId;
  }
  if(!binding.recoveryStop)return false;
  if(binding.peerId!==peerId||binding.sessionId!==sessionId||!sameDirectory(home,binding.home)||
    !recoveryTarget(binding))throw invalid();
  return binding.recoveryStop.incidentId===incidentId;
}


export function stoppedInventory(binding:NativeOwnership,agents:NativeAgent[]|undefined):boolean{
  const exact=!!recoveryTarget(binding);
  if(!agents)return exact;
  return terminalRows(binding,agents,exact);
}
export function terminalRows(binding:{handle?:string;sessionId?:string},agents:NativeAgent[],exact:boolean):boolean{
  const related=agents.filter(a=>a.id===binding.handle||a.sessionId===binding.sessionId);
  if(!related.length)return true;
  const row=related[0]!;
  if(related.length!==1||row.id!==binding.handle||row.sessionId!==binding.sessionId||
    row.kind!=='background'||row.pid!=null||row.waitingFor)return false;
  if(row.state==='done')return exact&&!Object.hasOwn(row,'pid')&&!Object.hasOwn(row,'status');
  return ['stopped','failed','exited','completed'].includes(row.state??'')&&(row.status===undefined||row.status==='idle');
}
