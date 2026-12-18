import type {AgyOpenResult,AgyTranscriptRoot} from '../../hosts/agy/contracts.js';
import {sameServiceTier} from '../../hosts/codex/codex-service-tier.js';
import {sameDirectory} from '../../shared/files.js';
import type {Store} from '../../storage/store.js';
import type {Peer} from '../../types.js';
import {matchesRemoteCodexTakeover,takeoverMembershipMatches,type Takeover} from '../recovery/takeover.js';
import {claudeWindowEndpoint} from '../recovery/takeover-custody.js';
import {profileFields} from './frozen-profile.js';
import type {PartnerProfileIntent,ProfileObservation} from './partner-profile.js';

export interface ProfileBaseline extends ProfileObservation {serial:number}
export interface ForegroundProfile {
  leaseId:string;
  serial:number;
  at:number;
  change?:ProfileObservation;
  before?:ProfileBaseline;
  returned?:true;
  context?:string;
  agy?:{generation:string;binding:string;root:string;dev?:string;ino?:string};
}
export const serialOf=(intent?:PartnerProfileIntent)=>intent?.queued?.serial??intent?.serial??0;

const valid=(store:Store,peer:Peer,lease:Takeover)=>peer.owner==='nxbridge'&&lease.peerId===peer.id&&
  lease.sessionId===peer.sessionId&&!lease.passive&&!lease.foreign?.length&&takeoverMembershipMatches(store,lease);

export function changedProfile(before:ProfileObservation,actual:ProfileObservation):ProfileObservation|undefined{
  const changed=profileFields.filter(field=>{
    const value=actual[field];
    if(value===undefined||value===null&&field!=='effort')return false;
    return field==='serviceTier'?!sameServiceTier(before[field],value as string):value!==(before[field]??null);
  });
  if(changed.length)return Object.fromEntries(changed.map(field=>[field,actual[field]]));
}


export function foregroundObservation(store:Store,peer:Peer,lease:Takeover,intent:PartnerProfileIntent|undefined,
  actual:ProfileObservation,at:number,root?:AgyTranscriptRoot,returning=false):ForegroundProfile|undefined{
  if(!valid(store,peer,lease)||at<lease.startedAt||at>Date.now()||!(returning||lease.verifiedNative||lease.agy))return;
  const endpoint=store.endpoint(peer.id);
  if(peer.host==='codex'&&(!endpoint||!matchesRemoteCodexTakeover(store,lease,peer,endpoint)))return;
  if(peer.host==='claude'&&!returning&&(!endpoint||!lease.verifiedNative||!claudeWindowEndpoint(endpoint,lease.verifiedNative)))return;
  const current=intent?.queued??intent;
  const order=serialOf(intent),prior=intent?.foreground;
  if(prior?.leaseId===lease.id&&prior.at>at)return;
  const opened=lease.profileBefore;
  const requested=current?.effectiveAtRequest;
  const since=requested?.at??current?.at;

  if(since!==undefined&&(at<since||at===since&&opened?.serial!==order))return;
  const before=opened&&opened.serial===order?opened:requested??peer;
  const evidence:ForegroundProfile={leaseId:lease.id,serial:order,at,change:changedProfile(before,actual)};
  if(peer.host==='agy'){
    const agy=lease.agy;
    if(!agy?.ready||agy.displaced||agy.release||!root||!sameDirectory(root.realRoot,agy.configHome)||
      !agy.endpointEpoch||!agy.bindingEpoch||endpoint?.mode!=='agy-foreground'||endpoint.epoch!==agy.endpointEpoch||
      endpoint.bindingEpoch!==agy.bindingEpoch||!lease.foreground||lease.foreground.pid!==endpoint.pid||
      lease.foreground.procStart!==endpoint.procStart)return;
    evidence.agy={generation:agy.endpointEpoch,binding:agy.bindingEpoch,root:root.realRoot,dev:root.dev?.toString(),ino:root.ino?.toString()};
  }
  return evidence;
}


export function profileReturned(store:Store,peer:Peer,lease:Takeover,intent:PartnerProfileIntent|undefined,context:string){
  if(!valid(store,peer,lease)||!lease.foreground)return;
  const active=store.setting<Takeover>('takeover:'+peer.id);
  if(active?active.id!==lease.id:!lease.agy||store.setting<{leaseId:string}>('takeoverResumed:'+peer.id)?.leaseId!==lease.id)return;
  const serial=serialOf(intent),old=intent?.foreground;
  const endpoint=store.endpoint(peer.id);
  const codex=peer.host==='codex'&&endpoint&&matchesRemoteCodexTakeover(store,lease,peer,endpoint);
  const previous=old?.serial===serial&&(old.leaseId===lease.id||old.returned&&old.context===context&&codex)?old:undefined;

  const marker:ForegroundProfile={leaseId:lease.id,serial,at:previous?.at??lease.startedAt,returned:true,context,
    change:previous?.change,before:codex&&lease.profileBefore?.serial===serial?previous?.before??lease.profileBefore:undefined};
  if(peer.host==='codex'&&!codex)return;
  if(peer.host==='agy'){
    const proof=previous?.agy;
    if(!proof||proof.generation!==lease.agy?.endpointEpoch||proof.binding!==lease.agy.bindingEpoch)return;
    marker.agy=proof;
    delete marker.context;
  }
  return marker;
}


export function resumeProfile(store:Store,peer:Peer,open:Pick<AgyOpenResult,'route'|'transcriptRoot'>,marker:ForegroundProfile){
  const {route,transcriptRoot:root}=open,source=marker.agy,current=store.cooperationFor(peer.id);
  if(!source||!marker.returned||peer.owner!=='nxbridge'||peer.sessionId!==route.sessionId||
    peer.id!==route.memberId||current?.id!==route.roomId||current.membershipId!==route.membershipId||
    store.setting('takeover:'+peer.id)||route.generation===source.generation||store.endpoint(peer.id)?.runtimeId!==route.generation)return false;
  const permit=store.setting<{leaseId:string}>('agyForegroundResume:'+peer.id);
  return (!permit||permit.leaseId===marker.leaseId)&&!!root&&sameDirectory(root.realRoot,source.root)&&
    source.dev===root.dev?.toString()&&source.ino===root.ino?.toString();
}
