import type {ClaudeChildRecord} from '../../hosts/claude/claude-child.js';
import {matchesStopReceipt} from '../../hosts/claude/native-recovery.js';
import {sameHostImage} from '../../hosts/host-launch.js';
import {sameLiteralPath} from '../../hosts/launch-profiles.js';
import {recordedWindow,sampleWindowProcesses,windowDomain,type WindowProcess} from '../../hosts/takeover-window.js';
import {sameWindowProcess as same,type ProcessState} from '../../hosts/window-evidence.js';
import {verifiedWindowProcess} from '../../hosts/window-identity.js';
import {modLaunchUnsettled,type OwnedModRefresh} from '../../integration/mod/owned-mod-refresh.js';
import {validNativeHandle,type NativeOwnership} from '../../process/owned-native.js';
import {isCurrentLinuxBoot,predatesLinuxBoot} from '../../process/owned-processes.js';
import {compareGeneration,generationFormat,probeProcesses,type ProcessIdentity} from '../../process/process.js';
import {compareWindowScope,currentWindowScope,prepareWindowScope,type WindowScope} from '../../process/window-scope.js';
import {sameDirectory} from '../../shared/files.js';
import type {Store} from '../../storage/store.js';
import type {Endpoint,Peer} from '../../types.js';
import {sameNativeEndpoint} from '../lifecycle/closed-generation.js';
import {detachedModInventory,type DetachedModInventory} from './mod-detached-inventory.js';
import {claudeWindowEndpoint} from './takeover-custody.js';
import {detachedClaudeTranscript} from './takeover-transcript.js';

export interface DetachedModSubject {
  kind:'stop'|'launch';
  refresh:OwnedModRefresh;
  scope?:WindowScope;

  releasedAt?:number;

  successors?:string[];

  witnesses?:WindowProcess[];
}
export type DetachedModOwned={kind:'native';proof:NativeOwnership}|{kind:'child';proof:ClaudeChildRecord};
export interface DetachedModEvidence {
  exit?:'dead'|'reboot';
  live:'owned'|'other'|'none'|'unknown';
  owned?:DetachedModOwned;

  receipt?:'unverified'|Extract<DetachedModOwned,{kind:'native'}>;
  witnesses?:WindowProcess[];
  foreground:'none'|'idle'|'busy'|'conflict'|'unknown';
  writer?:Endpoint;

  activeSuccessors?:ReadonlySet<string>;
  transcript?:{file:string;stamp:string;configHome:string;modifiedAt:number};
  current:()=>boolean;
}
export interface DetachedModProbes {
  probe?:typeof probeProcesses;
  verify?:typeof verifiedWindowProcess;
  scope?:()=>Promise<WindowScope|undefined>;
}

type Native=Pick<ProcessIdentity,'pid'|'startedAt'|'generationFormat'>;
type ProbeState=(row:WindowProcess|undefined)=>ProcessState;
const validId=(id?:string)=>!!id&&/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(id);
const processRow=(row?:Native)=>row&&({pid:row.pid,procStart:row.startedAt,generationFormat:row.generationFormat});
const validRow=(row?:WindowProcess):row is WindowProcess=>!!row&&Number.isSafeInteger(row.pid)&&row.pid>0&&
  typeof row.procStart==='string'&&!!row.procStart&&(!row.generationFormat||row.generationFormat===generationFormat);

const validTarget=(row?:WindowProcess)=>validRow(row)&&compareGeneration(row.procStart,row.generationFormat,{generation:row.procStart})==='alive';
const endpointRow=(ep?:Endpoint)=>{
  const p=ep?.native??ep;
  if(p?.pid&&p.procStart)return{pid:p.pid,procStart:p.procStart,generationFormat:p.generationFormat};
};


function originalAction(home:string,id:string,subject:DetachedModSubject,inventory:DetachedModInventory){
  const {kind,refresh}=subject,{sessionId,affinity,source,replacement,stopActuator}=refresh;
  const {native,child}=inventory;
  const launch=kind==='launch';
  const expected=launch?refresh.nativeLaunchId??refresh.workerLaunchId:stopActuator?.launchId;
  const nativeAction=launch?!!refresh.nativeLaunchId&&!refresh.workerLaunchId:stopActuator?.kind==='native';
  const childAction=launch?!!refresh.workerLaunchId&&!refresh.nativeLaunchId:stopActuator?.kind==='child';
  const match=(proof:NativeOwnership|ClaudeChildRecord)=>proof.peerId===id&&proof.sessionId===sessionId&&
    !!affinity?.configHome&&!!proof.configHome&&sameDirectory(affinity.configHome,proof.configHome)&&
    (affinity.configHomeExplicit===undefined||affinity.configHomeExplicit===proof.configHomeExplicit&&sameLiteralPath(affinity.configHome,proof.configHome))&&
    (!affinity.profileId||affinity.profileId===proof.profileId)&&
    (!affinity.executable||!!proof.executable&&sameHostImage(affinity.executable,proof.executable,'claude'));
  const worker=stopActuator?.kind==='child'?processRow(stopActuator.worker):undefined;
  let actor:DetachedModOwned|undefined;
  if(validId(expected)&&nativeAction&&native&&native.id===expected&&sameDirectory(native.home,home)&&match(native)&&
    (launch||stopActuator?.kind==='native'&&native.handle===stopActuator.handle&&(!refresh.stopHandle||native.handle===refresh.stopHandle)))
    actor={kind:'native',proof:native};
  if(validId(expected)&&childAction&&child&&child.launchId===expected&&match(child)&&
    (launch||same(worker,processRow(child.worker))||predatesLinuxBoot(child.bootId)))actor={kind:'child',proof:child};
  const bound=processRow(actor?.proof.native);
  const boundProof=actor?.kind==='native'?actor.proof.phase==='bound'&&!!actor.proof.handle&&validNativeHandle(actor.proof.handle):
    actor?.kind==='child'&&!!actor.proof.worker;
  const exact=actor&&boundProof&&validRow(bound)&&(launch?!same(bound,source)&&(!replacement||same(bound,replacement)):same(bound,source))?actor:undefined;
  const target=launch?exact&&bound:source;
  const required=[target];
  if(!launch&&childAction)required.push(worker);
  if(nativeAction&&validId(expected))for(const record of inventory.records){
    if(record.role==='claude-native'&&record.peerId===id&&record.proof?.launchId===expected)required.push(processRow(record.identity));
  }
  if(exact?.kind==='child'){
    if(launch)required.push(processRow(exact.proof.worker));
    if(exact.proof.wrapper)required.push(processRow(exact.proof.wrapper));
  }
  return{actor,exact,required,worker};
}

function busy(inventory:DetachedModInventory,writer:WindowProcess):DetachedModEvidence['foreground']{
  const status=inventory.sessions.find(row=>same(row,writer))?.status,health=inventory.endpoint?.nativeHealth;
  const state=inventory.peer?.state;
  if(status==='busy'||status==='waiting'||state==='busy'||state==='needsHuman'||health&&health.state!=='ready'&&health.state!=='failed')return'busy';
  return status==='idle'||state==='ready'||health?.state==='ready'?'idle':'unknown';
}


async function foreground(inventory:DetachedModInventory,sessionId:string,scope:WindowScope|undefined,
  state:ProbeState,verify:typeof verifiedWindowProcess):Promise<{value:DetachedModEvidence['foreground'];writer?:WindowProcess}>{
  const {peer,lease,adopted,endpoint,bindings,configHome}=inventory;
  if(lease&&(!adopted||lease.sessionId!==sessionId||lease.peerId!==peer?.id||windowDomain(recordedWindow(lease),scope)!=='same'))
    return{value:'conflict'};
  if(!peer||peer.owner!=='user'||peer.sessionId!==sessionId)return{value:'none'};
  const binding=bindings.find(row=>row.peerId===peer.id),candidate=endpointRow(endpoint);
  if(!candidate||!endpoint)return{value:lease||binding?'unknown':'none'};
  if(!binding||binding.transitioning||binding.epoch!==endpoint.bindingEpoch||!same(binding,candidate)||
    !endpoint.configHome||!configHome||!sameDirectory(endpoint.configHome,configHome)||!claudeWindowEndpoint(endpoint,candidate)||
    lease&&(!lease.endpoint||!sameNativeEndpoint(lease.endpoint,endpoint)||!same(lease.foreground,candidate)||!same(lease.verifiedNative,candidate))||
    !inventory.sessions.some(row=>same(row,candidate)&&row.kind!=='bg')||state(candidate)!=='alive')return{value:'unknown'};
  const verified=await verify(lease??{id:peer.id,sessionId,kind:'remote',endpoint},'claude',candidate,true).catch(()=>undefined);
  if(!same(verified,candidate))return{value:'unknown'};
  return{value:busy(inventory,candidate),writer:candidate};
}


function inCustody(inventory:DetachedModInventory,owned:DetachedModOwned,state:ProbeState){
  const {proof}=owned,native=processRow(proof.native);
  const registration=inventory.sessions.find(row=>same(row,native));
  if(!inventory.complete||!registration||state(native)!=='alive'||process.platform==='linux'&&!isCurrentLinuxBoot(proof.bootId))return false;
  const endpoints=inventory.endpoints.filter(ep=>same(endpointRow(ep),native));
  if(endpoints.some(ep=>ep.peerId!==proof.peerId||ep.pendingContext||ep.managedSessionId&&ep.managedSessionId!==proof.sessionId||
    ep.nativeSession?.userSurface&&ep.nativeSession.userSurface!=='composer')||
    inventory.bindings.some(b=>same(b,native)&&(b.peerId!==proof.peerId||b.transitioning)))return false;
  if(inventory.records.some(row=>row.releasedToUser&&(same(processRow(row.identity),native)||owned.kind==='child'&&
    [owned.proof.worker,owned.proof.wrapper].some(p=>same(processRow(row.identity),processRow(p))))))return false;
  if(owned.kind==='native'){
    const p=owned.proof;
    return !inventory.child&&p.phase==='bound'&&!p.releasedToUser&&!p.recoveryStop&&!!p.handle&&validNativeHandle(p.handle)&&
      registration.pidConfirmed&&registration.kind==='bg'&&registration.unwatched===true;
  }
  const p=owned.proof;
  return !inventory.native&&p.phase==='active'&&!p.foreground&&!p.handoffId&&registration.kind!=='bg'&&
    !same(processRow(p.worker),native)&&state(processRow(p.worker))==='alive'&&
    !endpoints.some(ep=>ep.nativeSession?.interactive||ep.nativeSession?.userSurface);
}

function managed(inventory:DetachedModInventory,owned:DetachedModOwned,state:ProbeState){
  return (owned.kind!=='native'||owned.proof.stopReceipt===undefined)&&inCustody(inventory,owned,state);
}


function successor(home:string,inventory:DetachedModInventory,subject:DetachedModSubject,state:ProbeState):DetachedModOwned|undefined{
  const {releasedAt,refresh}=subject,{peer,member,endpoint,configHome,native,child}=inventory;
  if(releasedAt===undefined||!peer||peer.owner!=='nxbridge'||!member||inventory.lease||peer.sessionId!==refresh.sessionId||
    !subject.successors&&subject.kind==='launch'&&!validId(refresh.nativeLaunchId??refresh.workerLaunchId)||
    endpoint?.mode!=='claude-inbox'||!configHome||!endpoint.configHome||!sameDirectory(configHome,endpoint.configHome)||
    endpoint.managedSessionId&&endpoint.managedSessionId!==peer.sessionId)return;
  const candidate=endpointRow(endpoint);
  if(!candidate||same(candidate,refresh.source)||same(candidate,refresh.replacement))return;
  const independent=(id?:string)=>validId(id)&&![refresh.nativeLaunchId,refresh.workerLaunchId,refresh.stopActuator?.launchId].includes(id);
  const oldHandle=refresh.stopActuator?.kind==='native'?refresh.stopActuator.handle:refresh.stopHandle;

  const reserved=(id:string,at:number)=>subject.successors?subject.successors.includes(id):at>releasedAt;
  const owned:DetachedModOwned|undefined=native&&independent(native.id)&&native.handle!==oldHandle&&sameDirectory(native.home,home)&&reserved(native.id,native.createdAt)?
    {kind:'native',proof:native}:child&&independent(child.launchId)&&inventory.records.some(row=>row.role==='claude-worker'&&!row.releasedToUser&&
      row.peerId===peer.id&&row.sessionId===peer.sessionId&&reserved(child.launchId!,row.createdAt)&&same(processRow(row.identity),processRow(child.worker)))?
      {kind:'child',proof:child}:undefined;
  const proof=owned?.proof;

  const deadChild=owned?.kind==='native'&&child&&!child.foreground&&!child.handoffId&&!child.workerStart&&
    child.peerId===peer.id&&child.sessionId===refresh.sessionId&&child.phase!=='user'&&child.phase!=='handoff'&&
    [child.worker,child.native,...(child.wrapper?[child.wrapper]:[])].every(identity=>{
      const row=processRow(identity);
      return validTarget(row)&&state(row)==='dead';
    });
  if(owned&&proof?.peerId===peer.id&&proof.sessionId===peer.sessionId&&proof.configHome&&sameDirectory(proof.configHome,configHome)&&
    same(candidate,processRow(proof.native))&&managed(deadChild?{...inventory,child:undefined}:inventory,owned,state))return owned;
}

export async function observeDetachedMod(environment:{store:Store;home:string},peer:Peer,subject:DetachedModSubject,
  deps:DetachedModProbes={}):Promise<DetachedModEvidence>{
  const {store,home}=environment,{refresh}=subject,{id}=peer;
  const read=()=>detachedModInventory(environment,id,refresh),inventory=read();
  const {configHome,child,native,records,sessions,bindings,endpoints}=inventory;
  const action=originalAction(home,id,subject,inventory);
  const scope=deps.scope?await deps.scope():await prepareWindowScope().then(currentWindowScope);
  const domain=subject.scope?compareWindowScope(subject.scope,scope):'same';
  const check=()=>{try{return read().stamp===inventory.stamp;}catch{return false;}};
  if(domain!=='same'&&domain!=='reboot'||peer.host!=='claude'||!refresh.committed||subject.kind==='stop'&&modLaunchUnsettled(refresh))
    return{live:'unknown',foreground:'unknown',witnesses:subject.witnesses,current:check};
  const boot=action.actor?.proof.bootId;
  const reboot=domain==='reboot'||!subject.scope&&validId(boot)&&predatesLinuxBoot(boot);
  const relevant=(proof?:NativeOwnership|ClaudeChildRecord)=>proof&&proof.peerId===id&&
    (!configHome||!proof.configHome||sameDirectory(proof.configHome,configHome))&&
    (proof.sessionId===refresh.sessionId||('id' in proof?
      proof.id===refresh.nativeLaunchId||refresh.stopActuator?.kind==='native'&&
        (proof.id===refresh.stopActuator.launchId||proof.handle===refresh.stopActuator.handle):
      !!proof.launchId&&(proof.launchId===refresh.workerLaunchId||proof.launchId===refresh.stopActuator?.launchId)));

  const entries:(WindowProcess|undefined)[]=[...sessions,...records.map(row=>processRow(row.identity)),
    ...(!reboot?[refresh.source,refresh.replacement,action.worker,...action.required,...subject.witnesses??[]]:[]),
    ...(relevant(native)&&!predatesLinuxBoot(native?.bootId)?[processRow(native?.native)]:[]),
    ...(relevant(child)?[child?.native,child?.worker,child?.wrapper,child?.foreground].map(processRow):[])];
  const key=(row:WindowProcess)=>row.pid+':'+row.procStart;

  const unique=new Map<string,WindowProcess>();
  for(const row of entries)if(validRow(row)&&(row.generationFormat||!unique.has(key(row))))unique.set(key(row),row);
  const observed=await sampleWindowProcesses([...unique.values()],deps.probe??probeProcesses);
  const state:ProbeState=row=>validRow(row)?observed(unique.get(key(row))):'unknown';
  const front=await foreground(inventory,refresh.sessionId,scope,state,deps.verify??verifiedWindowProcess);
  const next=successor(home,inventory,subject,state);
  if(next)front.value=busy(inventory,processRow(next.proof.native)!);
  const promoted=next?.kind==='native'?next.proof.id:next?.proof.launchId;
  const activeSuccessors=promoted&&subject.successors?new Set([promoted]):undefined;
  if(activeSuccessors)for(const record of records){
    const launch=record.proof?.launchId;
    if(launch&&record.peerId===id&&state(processRow(record.identity))!=='dead')activeSuccessors.add(launch);
  }
  const associated=(row:WindowProcess,owned?:DetachedModOwned)=>{
    if(!owned)return false;
    if(same(row,processRow(owned.proof.native)))return true;
    if(owned.kind==='child')return same(row,processRow(owned.proof.worker))||same(row,processRow(owned.proof.wrapper));

    if(sessions.some(session=>same(session,row))||bindings.some(binding=>same(binding,row))||endpoints.some(ep=>same(endpointRow(ep),row)))return false;
    return records.some(record=>record.role==='claude-native'&&!record.releasedToUser&&record.peerId===id&&record.sessionId===refresh.sessionId&&
      record.proof?.kind==='native-session'&&record.proof.launchId===owned.proof.id&&record.handle===owned.proof.handle&&same(row,processRow(record.identity)));
  };
  const remaining=[...unique.values()].filter(row=>!same(row,front.writer)&&!associated(row,next));
  const alive=remaining.filter(row=>state(row)==='alive');
  const uncertain=!inventory.complete||remaining.some(row=>state(row)==='unknown')||entries.some(row=>row&&!validRow(row));
  const {actor,exact,required}=action;
  const exit=reboot?'reboot':required.every(row=>validTarget(row)&&state(row)==='dead')&&
    !remaining.some(row=>associated(row,actor)&&state(row)!=='dead')?'dead':undefined;
  const candidate=!exit&&subject.releasedAt===undefined&&!uncertain&&exact&&required.every(validTarget)&&
    (front.value==='none'||front.value==='idle')&&(!front.writer||!associated(front.writer,exact))&&
    alive.every(row=>associated(row,exact))&&inCustody(inventory,exact,state)&&
    !sessions.some(row=>same(row,processRow(exact.proof.native))&&row.status&&row.status!=='idle')?exact:undefined;
  const received=actor?.kind==='native'&&actor.proof.stopReceipt!==undefined;
  const receipt=received?candidate?.kind==='native'&&matchesStopReceipt(candidate.proof)?candidate:'unverified':undefined;
  const owned=received?undefined:candidate;
  const witnesses=remaining.filter(row=>!associated(row,owned)&&(state(row)==='alive'||state(row)==='unknown'&&subject.witnesses?.some(old=>same(old,row))))
    .map(({pid,procStart,generationFormat})=>({pid,procStart,generationFormat}));
  const live=owned?'owned':witnesses.length?'other':uncertain||!exit?'unknown':'none';
  const transcript=inventory.complete&&configHome?await detachedClaudeTranscript(store,peer,refresh.sessionId,configHome,inventory.paths,inventory.history):undefined;
  const current=()=>{try{return check()&&(!transcript||transcript.current());}catch{return false;}};
  return{exit,live,owned,receipt,witnesses,foreground:front.value,writer:front.writer||next?inventory.endpoint:undefined,
    activeSuccessors,transcript:transcript?.sample,current};
}
