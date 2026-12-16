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

interface Source {address?:string;configHome?:string;runtimeId?:string;unlinkedChild?:string}

function subject(store:Store,peer:Peer,source:Source,candidate:WindowProcess){
  const lease=store.setting<Takeover>('takeover:'+peer.id);
  const marker=!lease||lease.conflictOnly?store.setting<ResumedSession>('takeoverResumed:'+peer.id):undefined;
  if(lease?.sessionId!==peer.sessionId&&marker?.sessionId!==peer.sessionId)return;
  if(!lease&&!marker||marker&&peer.owner!=='nxbridge')return;

  if(lease&&lease.assertedAt===undefined){
    if(lease.kind==='child'?source.unlinkedChild!==lease.id:!lease.wait)return;
    if(originalProcess(lease,candidate))return;
  }
  let backend=marker?.backend??(lease?.adopted?lease.adopted.endpoint:lease?.claude?.endpoint??lease?.endpoint);
  const home=marker?.configHome??lease?.agy?.configHome??lease?.claude?.target?.configHome??
    lease?.claude?.foreground?.configHome??lease?.endpoint?.configHome??backend?.configHome??lease?.window?.previousClaudeBinding?.configHome;
  if(source.address){
    if(backend?.address!==source.address||source.runtimeId&&source.runtimeId!==backend.runtimeId){

      if(!marker||!source.runtimeId)return;
      backend=store.activeEndpoints(peer.id).find(ep=>ep.mode==='app-server'&&!ep.daemon&&
        ep.address===source.address&&ep.runtimeId===source.runtimeId&&ep.configHome&&sameDirectory(ep.configHome,marker.configHome)&&
        (!ep.managedSessionId||ep.managedSessionId===peer.sessionId));
      if(!backend)return;
    }
  }else if(!home||!source.configHome||!sameDirectory(home,source.configHome))return;
  const owned=(ep:typeof backend)=>ep&&(!source.runtimeId||source.runtimeId===ep.runtimeId)&&
    sameWindowProcess(ep.native??(ep.pid&&ep.procStart?{pid:ep.pid,procStart:ep.procStart}:undefined),candidate);
  if((!marker||peer.host!=='claude')&&owned(backend)||
    marker&&store.activeEndpoints(peer.id).some(ep=>ep.mode!=='agy-foreground'&&owned(ep)))return;
  return{lease,marker,backend};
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
    if(original&&lease?.assertedAt!==undefined&&!lease.conflictOnly){
      quiet.reset(lease.id);
      if(lease.foreign?.length)invalidateForeign(store,lease);
      held=true;continue;
    }
    const native=await verify({id:leaseId,sessionId,kind:'remote',endpoint:backend},host,
      {pid:candidate.pid,procStart:candidate.procStart,generationFormat:candidate.generationFormat??generationFormat},!source.address);
    if(!native){

      if(!source.address&&(marker||lease?.assertedAt!==undefined))held=true;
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
  if(registered&&!source.address)throw new BridgeError('foreground_active','原会话仍在等待核实关窗。');
  return held||registered;
}

function originalProcess(lease:Takeover,candidate:WindowProcess){
  return !lease.window?.previousClaudeBinding&&[lease.foreground,lease.window?.entry,...(lease.window?.natives??[])]
    .some(row=>sameWindowProcess(row,candidate));
}

function invalidateForeign(store:Store,lease:Takeover){
  store.setSetting('takeover:'+lease.peerId,{...lease,verifiedNative:undefined,foreignConfirmed:undefined,
    foreignSince:Date.now(),wait:{reason:'foreign',since:lease.wait?.since??Date.now()}});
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
