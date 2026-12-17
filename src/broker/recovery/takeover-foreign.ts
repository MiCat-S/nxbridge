import {randomUUID} from 'node:crypto';
import {prepareWindowScope,sampleWindowProcesses,windowDomain,windowLocation,type WindowProcess} from '../../hosts/takeover-window.js';
import {compareWindowScope} from '../../process/window-scope.js';
import type {CodexForegroundWindow} from '../../hosts/codex/codex-foreground.js';
import {sameWindowProcess} from '../../hosts/window-evidence.js';
import type {verifiedWindowProcess} from '../../hosts/window-identity.js';
import {generationFormat,type probeProcesses} from '../../process/process.js';
import {BridgeError} from '../../shared/errors.js';
import {sameDirectory} from '../../shared/files.js';
import type {Store} from '../../storage/store.js';
import type {Endpoint,Host,Peer} from '../../types.js';
import type {Takeover} from './takeover.js';
import type {QuietTakeovers,ResumedSession} from './takeover-resume.js';
import {detachedArchive,detachedArchives,recordArchivedWindow,type DetachedArchive} from './detached-archive.js';
import {invalidateDetached} from './detached-window.js';

interface Source {address?:string;configHome?:string;runtimeId?:string;unlinkedChild?:string}

function sameEndpoint(ep:Endpoint|undefined,candidate:WindowProcess,source:Source){
  const process=ep?.native??ep;
  return !!ep&&!!process&&(!source.runtimeId||source.runtimeId===ep.runtimeId)&&
    process.pid===candidate.pid&&process.procStart===candidate.procStart&&
    (!candidate.generationFormat||!process.generationFormat||candidate.generationFormat===process.generationFormat);
}

function currentServer(store:Store,peer:Peer,source:Source,home:string){
  if(!source.runtimeId)return;
  return store.activeEndpoints(peer.id).find(ep=>ep.mode==='app-server'&&!ep.daemon&&
    ep.address===source.address&&ep.runtimeId===source.runtimeId&&ep.configHome&&sameDirectory(ep.configHome,home)&&
    (!ep.managedSessionId||ep.managedSessionId===peer.sessionId));
}

function subject(store:Store,peer:Peer,source:Source,candidate:WindowProcess){
  const lease=store.setting<Takeover>('takeover:'+peer.id);
  if(lease?.archivedConflict)return;
  const marker=!lease||lease.conflictOnly?store.setting<ResumedSession>('takeoverResumed:'+peer.id):undefined;
  if(lease?.sessionId!==peer.sessionId&&marker?.sessionId!==peer.sessionId)return;
  if(!lease&&!marker||marker&&peer.owner!=='nxbridge')return;

  if(lease?.kind==='child'&&lease.assertedAt===undefined&&source.unlinkedChild!==lease.id)return;
  if(lease&&!lease.detached&&lease.assertedAt===undefined){
    if(lease.kind!=='child'&&!lease.wait)return;
    if(originalProcess(lease,candidate))return;
  }
  let backend=marker?.backend??(lease?.adopted?lease.adopted.endpoint:lease?.claude?.endpoint??lease?.endpoint);
  const home=marker?.configHome??lease?.agy?.configHome??lease?.claude?.target?.configHome??
    lease?.claude?.foreground?.configHome??lease?.endpoint?.configHome??backend?.configHome??lease?.window?.previousClaudeBinding?.configHome;
  if(source.address){
    if(backend?.address!==source.address||source.runtimeId&&source.runtimeId!==backend.runtimeId){

      if(!marker)return;
      backend=currentServer(store,peer,source,marker.configHome);
      if(!backend)return;
    }
  }else if(!home||!source.configHome||!sameDirectory(home,source.configHome))return;
  if((!marker||peer.host!=='claude')&&sameEndpoint(backend,candidate,source)||
    marker&&store.activeEndpoints(peer.id).some(ep=>ep.mode!=='agy-foreground'&&sameEndpoint(ep,candidate,source)))return;
  return{lease,marker,backend};
}


function archivedSubject(store:Store,row:DetachedArchive,source:Source,candidate:WindowProcess){
  if(row.relinquished)return;
  const peer=store.getPeer(row.peerId),same=peer?.host===row.host&&peer.sessionId===row.sessionId;
  const active=same?store.setting<Takeover>('takeover:'+row.peerId):undefined;
  if(active&&!active.archivedConflict&&!active.detached&&active.assertedAt===undefined&&
    (originalProcess(active,candidate)||active.kind==='child'&&source.unlinkedChild!==active.id))return;
  let backend=row.endpoint;
  if(source.address){
    if(backend?.address!==source.address||source.runtimeId&&source.runtimeId!==backend.runtimeId){
      if(!same||peer.owner!=='nxbridge')return;
      backend=currentServer(store,peer,source,row.configHome);
      if(!backend)return;
    }
  }else if(!source.configHome||!sameDirectory(source.configHome,row.configHome))return;
  if(same&&peer.owner==='nxbridge'&&store.activeEndpoints(peer.id).some(ep=>
    !ep.daemon&&!ep.pendingContext&&ep.mode!=='agy-foreground'&&ep.configHome&&sameDirectory(ep.configHome,row.configHome)&&
    (!ep.managedSessionId||ep.managedSessionId===row.sessionId)&&sameEndpoint(ep,candidate,source)))return;
  return{backend};
}


export async function foreignRegistration(store:Store,verify:typeof verifiedWindowProcess,quiet:QuietTakeovers,
  host:Host,sessionId:string,candidate:WindowProcess,source:Source):Promise<boolean>{
  let held=false,registered=false;
  for(const peer of store.peersForSession(host,sessionId)){
    const before=subject(store,peer,source,candidate);
    if(!before)continue;
    const {lease,marker,backend}=before;
    const leaseId=marker?.leaseId??lease!.id;
    const original=lease&&originalProcess(lease,candidate);
    if(original&&(lease?.assertedAt!==undefined||lease?.detached)&&!lease.conflictOnly){
      quiet.reset(lease.id);
      if(lease.foreign?.length)invalidateForeign(store,lease);
      else if(lease.detached)store.transaction(()=>store.setSetting('takeover:'+lease.peerId,invalidateDetached(store,lease)));
      held=true;continue;
    }
    const native=await verify({id:leaseId,sessionId,kind:'remote',endpoint:backend},host,
      {pid:candidate.pid,procStart:candidate.procStart,generationFormat:candidate.generationFormat??generationFormat},!source.address);
    if(!native){

      if(!source.address&&(marker||lease?.assertedAt!==undefined||lease?.detached))held=true;
      continue;
    }
    await prepareWindowScope();
    const current=store.getPeer(peer.id);
    const target=current?.sessionId===sessionId&&subject(store,current,source,native);
    if(!target||(target.marker?.leaseId??target.lease?.id)!==leaseId){held=true;continue;}
    const resumed=target.marker;
    const active:Takeover=target.lease??{
      id:randomUUID(),kind:'remote',conflictOnly:true,peerId:peer.id,sessionId,
      pairId:resumed!.pairId,membershipId:resumed!.membershipId,cooperationKind:resumed!.cooperationKind,
      startedAt:resumed!.startedAt,assertedAt:resumed!.assertedAt,
    };
    quiet.reset(active.id);
    const foreign=active.foreign?.slice()??[];
    const known=foreign.findIndex(p=>sameWindowProcess(p,native)&&windowDomain(p)==='same');
    const row={...native,...windowLocation(),address:source.address,runtimeId:source.runtimeId};
    if(known<0)foreign.push(row);else foreign[known]=row;

    invalidateForeign(store,{...active,foreign});
    registered=true;
  }

  for(const row of detachedArchives(store)){
    if(row.host!==host||row.sessionId!==sessionId)continue;
    const before=archivedSubject(store,row,source,candidate);
    if(!before)continue;
    if(!source.address)held=true;
    const native=await verify({id:row.id,sessionId,kind:'remote',endpoint:before.backend},host,
      {pid:candidate.pid,procStart:candidate.procStart,generationFormat:candidate.generationFormat??generationFormat},!source.address);
    if(!native)continue;
    await prepareWindowScope();
    const current=detachedArchive(store,row.peerId,row.id);
    if(!current||current.host!==host||current.sessionId!==sessionId||
      !archivedSubject(store,current,source,native))continue;
    const outside={...native,...windowLocation(),address:source.address,runtimeId:source.runtimeId};
    store.transaction(()=>recordArchivedWindow(store,current,outside));
    registered=true;
  }
  if(registered&&!source.address)throw new BridgeError('foreground_active','原会话仍在等待核实关窗。');
  return held||registered;
}

function originalProcess(lease:Takeover,candidate:WindowProcess){
  return !lease.window?.previousClaudeBinding&&[lease.foreground,lease.window?.entry,...(lease.window?.natives??[])]
    .some(row=>sameWindowProcess(row,candidate));
}

function invalidateForeign(store:Store,lease:Takeover){
  const save=(current:Takeover)=>store.setSetting('takeover:'+lease.peerId,{...current,
    verifiedNative:undefined,foreignConfirmed:undefined,foreignSince:Date.now(),
    wait:{reason:'foreign',since:lease.wait?.since??Date.now()}});
  if(lease.detached)store.transaction(()=>save(invalidateDetached(store,lease)));
  else save(lease);
}


export function coveredWindow(lease:Takeover,window:CodexForegroundWindow){
  const {foreground}=window;
  return window.sessionId===lease.sessionId&&lease.foreign?.some(row=>
    sameWindowProcess(row,foreground)&&(!row.generationFormat||!foreground.generationFormat||row.generationFormat===foreground.generationFormat)&&
    (row.address??lease.endpoint?.address)===window.endpoint&&(!row.runtimeId||row.runtimeId===window.runtimeId)&&
    (!!row.localBroker&&row.localBroker===foreground.localBroker||compareWindowScope(foreground.scope,row.scope)==='same'));
}


export function resumedSource(store:Store,lease:Takeover,peer:Peer){
  const marker=store.setting<ResumedSession>('takeoverResumed:'+peer.id);
  if(!marker||marker.peerId!==peer.id||peer.owner!=='nxbridge'||peer.sessionId!==lease.sessionId||
    marker.sessionId!==lease.sessionId||marker.assertedAt!==lease.assertedAt||marker.pairId!==lease.pairId||
    marker.membershipId!==lease.membershipId||marker.cooperationKind!==lease.cooperationKind)return;
  const binding=store.bindings.current(peer.id),endpoints=store.activeEndpoints(peer.id);
  if(binding&&(binding.sessionId!==lease.sessionId||binding.transitioning||!sameDirectory(binding.configHome,marker.configHome)))return;
  let backend:Endpoint|undefined;
  for(const ep of endpoints){
    if(ep.pendingContext||ep.daemon||ep.mode==='agy-foreground'||ep.managedSessionId&&ep.managedSessionId!==lease.sessionId||
      !ep.configHome||!sameDirectory(ep.configHome,marker.configHome)||ep.bindingEpoch&&
      (ep.bindingEpoch!==binding?.epoch||binding.sessionId!==lease.sessionId))return;
    if(ep.mode==='app-server'){
      if(backend||peer.host!=='codex'||!ep.runtimeId)return;
      backend=ep;
    }
  }
  return{marker,endpoints,backend};
}


export async function checkForeignWindows(lease:Takeover,others:WindowProcess[],probe:typeof probeProcesses){
  const foreign=lease.foreign!;
  await prepareWindowScope();
  const state=await sampleWindowProcesses([...foreign,...others],probe);
  const remaining=foreign.filter(p=>state(p)!=='dead');
  const active=remaining.some(p=>state(p)==='alive')||others.some(p=>state(p)!=='dead');
  const after=remaining.every(p=>p.localBroker&&windowDomain(p)!=='same')?300_000:3_600_000;
  return{remaining,active,after};
}
