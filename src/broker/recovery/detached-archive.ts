import {randomUUID} from 'node:crypto';
import {clearDetachedClaudeChild} from '../../hosts/claude/claude-child.js';
import {handoffChanged} from '../../hosts/claude/claude-handoff.js';
import {matchingCodexForegroundWindows} from '../../hosts/codex/codex-foreground.js';
import {cleanupWindowCompletion,observeWindow,prepareWindowScope,recordedWindow,sampleWindowProcesses,
  windowDomain,windowLocation} from '../../hosts/takeover-window.js';
import {sameWindowProcess,type WindowLease} from '../../hosts/window-evidence.js';
import {verifiedWindowProcess} from '../../hosts/window-identity.js';
import {probeProcesses} from '../../process/process.js';
import {sameDirectory} from '../../shared/files.js';
import {processRetirementsKey,type RetirementRecord} from '../../storage/process-retirements.js';
import type {Store} from '../../storage/store.js';
import type {Endpoint,Host,Peer} from '../../types.js';
import type {Takeover,TakeoverReturn} from './takeover.js';
import type {ResumedSession} from './takeover-resume.js';
import {invalidateDetached} from './detached-window.js';

const family='detachedArchive';
const key=(peerId:string,id:string)=>family+':'+peerId+':'+id;
type Outside=NonNullable<Takeover['foreign']>[number];
export interface DetachedArchive extends WindowLease {
  peerId:string;host:Host;configHome:string;pairId:string;membershipId?:string|null;startedAt:number;
  conflictOnly?:true;foreign?:Outside[];conflicts?:Outside[];relinquished?:true;revision:number;
  childCleanup?:string;
}

export function detachedArchive(store:Store,peerId:string,id:string){
  const row=store.setting<DetachedArchive>(key(peerId,id));
  if(row?.id===id&&row.peerId===peerId)return row;
}
export function hasDetachedArchive(store:Store,id:string):boolean{
  return store.settingKeys(family+':'+id).length>0;
}


export function detachedArchives(store:Store,peerId?:string):DetachedArchive[]{
  return store.settingKeys(peerId?family+':'+peerId:family).flatMap(k=>{
    const row=store.setting<DetachedArchive>(k);
    return row&&key(row.peerId,row.id)===k?[row]:[];
  });
}


function route(endpoint:Endpoint|undefined):Endpoint|undefined{
  if(!endpoint)return;
  const {peerId,epoch,mode,address,pid,procStart,generationFormat,native,seenAt,runtimeId,configHome}=endpoint;
  return{peerId,epoch,mode,address,pid,procStart,generationFormat,native,seenAt,runtimeId,configHome,active:false};
}


export function archiveDetached(store:Store,lease:Takeover,configHome:string):void{
  const {peerId,id,sessionId,kind,pairId,membershipId,startedAt,handle,controller,foreground,conflictOnly,foreign}=lease;
  const marker=conflictOnly?store.setting<ResumedSession>('takeoverResumed:'+peerId):undefined;
  const resumed=marker?.peerId===peerId&&marker.sessionId===sessionId&&sameDirectory(configHome,marker.configHome)?marker.backend:undefined;
  const backend=lease.adopted?lease.adopted.endpoint:lease.claude?.endpoint??lease.endpoint??resumed;
  const archive:DetachedArchive={peerId,id,sessionId,kind,pairId,membershipId,startedAt,host:store.peer(peerId).host,
    configHome,handle,controller,foreground,window:recordedWindow(lease),endpoint:route(backend),conflictOnly,foreign,revision:0,
    agy:lease.agy?.endpointEpoch?{endpointEpoch:lease.agy.endpointEpoch}:undefined};
  store.setSetting(key(peerId,id),archive);
  const retirements=store.setting<Record<string,RetirementRecord>>(processRetirementsKey),record=retirements?.[peerId];
  if(record&&!record.takeoverSessionId)
    store.setSetting(processRetirementsKey,{...retirements,[peerId]:{...record,takeoverSessionId:sessionId}});
}


export function deferDetachedClaude(store:Store,home:string,lease:Takeover,proof:string):void{
  const {peerId,id}=lease,row=detachedArchive(store,peerId,id);
  if(row?.host!=='claude'||row.sessionId!==lease.sessionId)throw handoffChanged();
  store.setSetting(key(peerId,id),{...row,childCleanup:proof});
  store.afterCommit('detached_claude:'+id,()=>finishDetachedClaude(store,home,peerId,id));
}


export function finishDetachedClaude(store:Store,home:string,peerId:string,id:string){
  const row=detachedArchive(store,peerId,id);
  if(!row?.childCleanup)return row;
  clearDetachedClaudeChild(home,peerId,row.childCleanup);
  const next={...row,childCleanup:undefined};
  store.setSetting(key(peerId,id),next);
  return next;
}

export function archivedClaude(store:Store,peer:Peer,configHome:string){
  if(peer.host!=='claude'||!peer.sessionId)return;
  const found=detachedArchives(store,peer.id).find(row=>!row.relinquished&&row.host===peer.host&&
    row.sessionId===peer.sessionId&&sameDirectory(row.configHome,configHome));
  if(found)return{leaseId:found.id,peerId:peer.id,sessionId:found.sessionId,configHome:found.configHome};
}

export function hasDetachedConflict(store:Store,id:string,sessionId:string,configHome?:string):boolean{
  return detachedArchives(store,id).some(row=>!row.relinquished&&row.sessionId===sessionId&&!!row.conflicts?.length&&
    (!configHome||sameDirectory(configHome,row.configHome)));
}

function sameSession(store:Store,row:DetachedArchive,peer:Peer|undefined,configHome?:string){
  if(peer?.host!==row.host||peer.sessionId!==row.sessionId)return false;
  const binding=store.bindings.current(peer.id);
  if(binding?.sessionId===peer.sessionId)return sameDirectory(row.configHome,binding.configHome);
  const homes=store.activeEndpoints(peer.id).flatMap(ep=>ep.configHome&&
    (!ep.managedSessionId||ep.managedSessionId===peer.sessionId)?[ep.configHome]:[]);
  return homes.length?homes.some(home=>sameDirectory(row.configHome,home)):!configHome||sameDirectory(row.configHome,configHome);
}


function projectConflict(store:Store,peerId:string,configHome?:string){
  const activeKey='takeover:'+peerId,current=store.setting<Takeover>(activeKey);
  const peer=store.getPeer(peerId);
  const matches=detachedArchives(store,peerId).filter(row=>!row.relinquished&&row.conflicts?.length&&sameSession(store,row,peer,configHome));
  const first=matches[0];
  if(!first){
    if(current?.archivedConflict)store.deleteSetting(activeKey);
    return;
  }
  const foreign=matches.flatMap(row=>row.conflicts!);

  if(current&&!current.archivedConflict){
    if(current.sessionId!==first.sessionId)return;
    let all=current.foreign??[];
    for(const native of foreign)all=withOutside(all,native);
    if(JSON.stringify(all)!==JSON.stringify(current.foreign))
      store.setSetting(activeKey,{...invalidateDetached(store,current),foreign:all,verifiedNative:undefined,
        foreignConfirmed:undefined,foreignSince:Date.now(),wait:{since:current.wait?.since??Date.now(),reason:'foreign'}});
    return;
  }
  const prior=current?.sessionId===first.sessionId?current:undefined;
  const conflict:Takeover={id:prior?.id??randomUUID(),kind:'remote',conflictOnly:true,archivedConflict:true,
    resumeRevoked:true,peerId,sessionId:first.sessionId,pairId:first.pairId,membershipId:first.membershipId,
    startedAt:first.startedAt,foreign,wait:{since:prior?.wait?.since??Date.now(),reason:'foreign'}};
  if(JSON.stringify(current)!==JSON.stringify(conflict))store.setSetting(activeKey,conflict);
}


export function relinquishDetached(store:Store,peer:Peer,configHome?:string):void{
  for(const row of detachedArchives(store,peer.id)){
    if(row.relinquished||!sameSession(store,row,peer,configHome))continue;
    store.setSetting(key(peer.id,row.id),{...row,relinquished:true});
  }
  projectConflict(store,peer.id,configHome);
}

function withOutside(previous:Outside[]|undefined,native:Outside):Outside[]{
  const conflicts=previous?.slice()??[];
  const known=conflicts.findIndex(row=>sameWindowProcess(row,native)&&row.address===native.address&&
    row.runtimeId===native.runtimeId&&row.generationFormat===native.generationFormat&&
    (row.localBroker&&row.localBroker===native.localBroker||windowDomain(row)==='same'&&windowDomain(native)==='same'));
  if(known<0)conflicts.push(native);else conflicts[known]=native;
  return conflicts;
}


export function recordArchivedWindow(store:Store,row:DetachedArchive,native:Outside):void{
  const conflicts=withOutside(row.conflicts,native);
  store.setSetting(key(row.peerId,row.id),{...row,conflicts,revision:row.revision+1});
  projectConflict(store,row.peerId);
}

function remoteWindows(store:Store,row:DetachedArchive){
  if(row.host!=='codex'||!row.endpoint)return[];
  const {address,runtimeId}=row.endpoint;
  return matchingCodexForegroundWindows(store,address,row.sessionId)
    .filter(other=>!runtimeId||!other.runtimeId||other.runtimeId===runtimeId);
}


export async function inspectDetachedArchive(store:Store,home:string,peerId:string,id:string,outcome?:TakeoverReturn,
  probe=probeProcesses,verify=verifiedWindowProcess):Promise<boolean|undefined>{
  const report=typeof outcome==='object'?outcome:undefined;
  for(let attempt=0;attempt< (report?2:1);attempt++){
    let row=detachedArchive(store,peerId,id);
    if(!row)return;
    await prepareWindowScope();
    if(row.childCleanup){
      row=finishDetachedClaude(store,home,peerId,id);
      if(!row)return;
    }
    const remote=remoteWindows(store,row),others=remote.map(value=>value.foreground);
    const foreign=row.foreign??[],conflicts=row.conflicts??[];
    const state=await sampleWindowProcesses([...foreign,...conflicts,...(row.conflictOnly?others:[])],probe);
    const result=row.conflictOnly?undefined:await observeWindow(row,row.host,{home,others,report,probe,verify});
    if(store.rawSetting(key(peerId,id))!==JSON.stringify(row)||
      JSON.stringify(remoteWindows(store,row))!==JSON.stringify(remote))continue;
    const remaining=foreign.filter(p=>state(p)!=='dead');
    let outside=conflicts.filter(p=>state(p)!=='dead');
    if(!row.relinquished){
      for(const p of remaining)if(state(p)==='alive')outside=withOutside(outside,p);
      if(result?.native)outside=withOutside(outside,{...result.native,...windowLocation()});
    }
    const exited=!remaining.length&&!outside.length&&(result?result.verdict!=='unknown'&&result.verdict!=='active':
      others.every(p=>state(p)==='dead'));
    const next:DetachedArchive={...row,window:result?.window??row.window,
      foreign:remaining.length?remaining:undefined,conflicts:outside.length?outside:undefined};
    if(!exited&&JSON.stringify(next)===JSON.stringify(row)){
      if(outside.length)projectConflict(store,peerId);
      return false;
    }
    store.transaction(()=>{
      if(exited){
        store.deleteSetting(key(peerId,id));
        store.event('takeover.archive_exited',{peerId,leaseId:id});
      }else store.setSetting(key(peerId,id),next);
      projectConflict(store,peerId);
    });
    if(exited)cleanupWindowCompletion(home,next);
    return exited;
  }
  return false;
}
