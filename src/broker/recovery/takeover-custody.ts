import type {Store} from '../../storage/store.js';
import type {Endpoint,Peer,SessionBinding} from '../../types.js';
import type {WindowProcess} from '../../hosts/takeover-window.js';
import {memberEnabled} from '../member-control.js';
import {sameNativeEndpoint,closeVerifiedEndpoint} from '../lifecycle/closed-generation.js';
import type {Takeover} from './takeover.js';

export function takeoverMembershipMatches(store:Store,lease:Takeover):boolean{
  if(lease.detached)return false;
  const membership=store.cooperationFor(lease.peerId);
  return membership?.id===lease.pairId&&(lease.membershipId===undefined?
    membership.kind==='pair'||membership.legacyMember===true:membership.membershipId===lease.membershipId);
}

function markerMatches(store:Store,lease:Takeover){
  const marker=store.setting<{sessionId:string;at:number;leaseId?:string}>('managedAdopted:'+lease.peerId);
  if(!lease.adopted)return !marker;
  return marker?.sessionId===lease.sessionId&&(marker.leaseId?marker.leaseId===lease.id:marker.at>=lease.startedAt);
}


export function custodySnapshot(store:Store,id:string){
  const member=store.cooperationFor(id),binding=store.bindings.current(id);
  const endpoints=store.activeEndpoints(id);
  const identity=()=>{
    const peer=store.peer(id);
    return JSON.stringify([peer.sessionId,peer.owner,store.setting('managedAdopted:'+id)]);
  };
  const before=identity();
  return()=>{
    const seat=store.cooperationFor(id),current=store.bindings.current(id),active=store.activeEndpoints(id);
    return before===identity()&&member?.id===seat?.id&&member?.membershipId===seat?.membershipId&&member?.kind===seat?.kind&&
      binding?.key===current?.key&&binding?.epoch===current?.epoch&&binding?.pid===current?.pid&&binding?.procStart===current?.procStart&&
      binding?.sessionId===current?.sessionId&&binding?.transitioning===current?.transitioning&&binding?.transitionReason===current?.transitionReason&&
      active.length===endpoints.length&&active.every(ep=>endpoints.some(old=>sameNativeEndpoint(old,ep)));
  };
}

export function claudeWindowEndpoint(ep:Endpoint,native:WindowProcess):boolean{
  return (ep.mode==='claude-inbox'||ep.mode==='embedded')&&!ep.pendingContext&&ep.pid===native.pid&&ep.procStart===native.procStart&&
    (!ep.native||ep.native.pid===native.pid&&ep.native.procStart===native.procStart)&&
    (!ep.generationFormat||!native.generationFormat||ep.generationFormat===native.generationFormat);
}


export function legacyClaudeEndpoints(store:Store,lease:Takeover):Endpoint[]{
  if(lease.claude?.foreground||!lease.handoffId)return[];
  const {window,foreground}=lease;
  const prior=window?.previousClaudeBinding;
  if(prior)return store.endpoints(lease.peerId).filter(ep=>ep.bindingEpoch===prior.bindingEpoch&&claudeWindowEndpoint(ep,prior)&&
    store.bindings.context(lease.peerId,prior.bindingEpoch)?.sessionId===lease.sessionId);
  const natives=window?.natives.slice()??[];
  if(foreground&&(!window||window.legacy))natives.push(foreground);
  return store.endpoints(lease.peerId).filter(ep=>natives.some(p=>claudeWindowEndpoint(ep,p))&&ep.bindingEpoch&&
    store.bindings.context(lease.peerId,ep.bindingEpoch)?.sessionId===lease.sessionId);
}


export function endedOriginalWindow(binding:SessionBinding,lease:Takeover,endpoint:Endpoint|undefined,foreground:WindowProcess|undefined):boolean{
  if(binding.transitionReason!=='unknown'||binding.sessionId!==lease.sessionId||!endpoint||!foreground||
    endpoint.bindingEpoch!==binding.epoch||endpoint.pendingContext||binding.pid!==foreground.pid||binding.procStart!==foreground.procStart)return false;
  const native=endpoint.native??endpoint;
  return native.pid===foreground.pid&&native.procStart===foreground.procStart&&
    (!native.generationFormat||!foreground.generationFormat||native.generationFormat===foreground.generationFormat);
}


export function originalHolders(store:Store,lease:Takeover,peer:Peer):boolean{
  return matchHolders(store,lease,peer,false);
}

export function originalResumeHolders(store:Store,lease:Takeover,peer:Peer):boolean{
  return matchHolders(store,lease,peer,true);
}
function matchHolders(store:Store,lease:Takeover,peer:Peer,returning:boolean):boolean{
  const {peerId,sessionId,endpoint,adopted,claude,agy,foreground}=lease;
  if(peer.sessionId!==sessionId||peer.owner!==(adopted?'user':'nxbridge')||!markerMatches(store,lease)||
    store.cooperationFor(peerId)&&!takeoverMembershipMatches(store,lease))return false;
  const originals=[endpoint,claude?.endpoint,claude?.foreground,...(claude?.otherEndpoints??[]),...legacyClaudeEndpoints(store,lease)];
  const same=(ep:Endpoint)=>[adopted?.endpoint,...originals].some(original=>original&&sameNativeEndpoint(ep,original))||
    !!agy?.endpointEpoch&&ep.epoch===agy.endpointEpoch&&ep.bindingEpoch===agy.bindingEpoch&&ep.pid===foreground?.pid&&ep.procStart===foreground?.procStart;
  const active=store.activeEndpoints(peerId);
  if(active.some(ep=>!same(ep)))return false;
  const binding=store.bindings.current(peerId);
  if(!binding)return true;
  if(binding.transitioning)return returning&&!lease.window?.previousClaudeBinding&&
    endedOriginalWindow(binding,lease,adopted?endpoint:claude?.foreground,foreground);
  if(binding.sessionId!==sessionId)return false;
  if(agy)return binding.epoch===agy.bindingEpoch&&binding.pid===foreground?.pid&&binding.procStart===foreground?.procStart;
  return originals.some(ep=>{
    const native=ep?.native??ep;
    return ep?.bindingEpoch===binding.epoch&&native?.pid===binding.pid&&native.procStart===binding.procStart;
  });
}

export function takeoverPaused(store:Store,peer:Peer,operation?:'release'):boolean{

  const restart=operation==='release'&&peer.host==='codex'&&peer.pauseReason==='restart_incomplete';
  return !memberEnabled(store,peer)||peer.state==='paused'&&!restart||!!store.cooperationFor(peer.id)?.paused;
}

function activeOriginalMember(store:Store,lease:Takeover,peer:Peer,operation?:'release'):boolean{
  return !lease.passive&&takeoverMembershipMatches(store,lease)&&!takeoverPaused(store,peer,operation)&&originalHolders(store,lease,peer);
}


export function activeTakeoverMember(store:Store,lease:Takeover,peer:Peer,operation?:'release'):boolean{
  return lease.assertedAt===undefined&&!lease.foreign?.length&&!lease.window?.previousClaudeBinding&&activeOriginalMember(store,lease,peer,operation);
}

export function followTakeover(store:Store,lease:Takeover,peer:Peer):boolean{
  return activeOriginalMember(store,lease,peer)&&matchingKind(store,lease);
}
export function followDeclaration(store:Store,lease:Takeover,peer:Peer):boolean{
  return takeoverMembershipMatches(store,lease)&&matchingKind(store,lease)&&!takeoverPaused(store,peer)&&
    originalResumeHolders(store,lease,peer);
}
function matchingKind(store:Store,lease:Takeover):boolean{
  const membership=store.cooperationFor(lease.peerId);
  return !!membership&&
    (lease.cooperationKind?membership.kind===lease.cooperationKind:!(membership.kind==='room'&&membership.legacyMember));
}


export function closeTakeoverEndpoint(store:Store,lease:Takeover,endpoint:Endpoint):void{
  const existing=store.endpoints(lease.peerId).find(ep=>ep.epoch===endpoint.epoch);
  if(!existing||sameNativeEndpoint(existing,endpoint))closeVerifiedEndpoint(store,lease.membershipId,endpoint,lease.sessionId);
  else if(lease.membershipId)store.rooms.recordClosedGeneration(lease.membershipId,lease.peerId,endpoint.epoch,endpoint.bindingEpoch);
}


export function returnRemoteCustody(store:Store,lease:Takeover,peer:Peer,backend?:Endpoint):boolean{
  const {peerId,sessionId,endpoint,adopted}=lease;
  const original=matchHolders(store,lease,peer,true);
  const follow=original&&!lease.passive&&takeoverMembershipMatches(store,lease)&&!takeoverPaused(store,peer)&&matchingKind(store,lease);
  if(backend&&!backend.daemon)closeTakeoverEndpoint(store,lease,backend);
  if(adopted&&endpoint)closeTakeoverEndpoint(store,lease,endpoint);
  if(!original)return false;
  if(adopted){
    store.updatePeer(peerId,{owner:'nxbridge'});store.setSetting('managedAdopted:'+peerId,null);
    store.event('takeover.custody_returned',{peerId,sessionId});
  }
  if((adopted||backend)&&takeoverMembershipMatches(store,lease)&&peer.state!=='paused'&&!store.cooperationFor(peerId)?.paused&&
    !store.activeEndpoints(peerId).length&&!store.bindings.current(peerId))store.updatePeer(peerId,{state:'offline'});
  return follow;
}
