import type {Endpoint,ModelProfile,Peer} from '../../types.js';
import type {Store} from '../../storage/store.js';
import {nativeOwnership} from '../../process/owned-native.js';
import {claudeChild} from '../../hosts/claude/claude-child.js';
import {sameDirectory} from '../../shared/files.js';
import {RuntimeRecoveryHold} from '../../shared/errors.js';
import type {OwnedClaudePolicy} from '../lifecycle/claude-launch-policy.js';

type Phase='confirm'|'approved'|'submitted'|'checking'|'waiting'|'retiring'|'discarding'|'failed';
export interface Replacement {
  id:string;phase:Phase;at:number;since?:number;caller:string;old:string;session:string;generation:string;name:string;
  room:string;revision:number;membership:string;origin:string;callerSession:string;permission:Peer['permission'];
  previous:ModelProfile;profile:ModelProfile;request?:string;stage?:string;stageSession?:string;stageGeneration?:string;
  launchId?:string;reservation?:string;installed?:{membership:string;revision:number};
  readyAt?:number;failure?:'changed'|'launch'|'profile'|'permission'|'busy'|'inbox';
}


export interface ReplacementRelease {
  id:string;phase:'checkLaunch'|'releaseStage'|'releaseOld';since:number;
  old?:string;session?:string;target:string;targetSession?:string;generation?:string;
  launchId?:string;reservation?:string;receipt?:true;
}

export const family='claudeReplacement';
export const key=(id:string)=>family+':'+id;
export const stageKey=(id:string)=>'claudeReplacementStage:'+id;
export const retirement=(id:string)=>'claudeReplacementRetire:'+id;
export const receipt=(id:string)=>'claudeReplacementReceipt:'+id;
export const custodyFamily='claudeReplacementCustody';
export const custody=(id:string)=>custodyFamily+':'+id;
export const policyFor=(store:Store,id:string)=>store.setting<OwnedClaudePolicy>('ownedClaudePolicy:'+id);


export function sameReplacementRoute(peer:Peer,endpoint:Endpoint,generation:string){
  const [,,pid,start,epoch,binding,address,cwd,configHome,,revision]=JSON.parse(generation);
  return endpoint.mode==='claude-inbox'&&endpoint.pid===pid&&endpoint.procStart===start&&
    endpoint.epoch===epoch&&(endpoint.bindingEpoch??null)===binding&&endpoint.address===address&&
    peer.cwd===cwd&&(!configHome||!!endpoint.configHome&&sameDirectory(endpoint.configHome,configHome))&&
    (revision===undefined||(endpoint.deliveryRevision??null)===revision);
}

export function sameGeneration(current:string|undefined,expected:string|undefined){
  if(!current||!expected)return false;
  return current===expected||JSON.stringify(JSON.parse(current).slice(0,8))===expected;
}

const time=(n:number|undefined)=>n&&Number.isSafeInteger(n)&&n>0?n:undefined;
export function readReplacement(store:Store,k:string):Replacement|undefined{
  const saved=store.setting<Replacement>(k);
  if(!saved||!saved.id||key(saved.old)!==k)return;

  const since=time(saved.since)??time(saved.at)??time(store.settingUpdatedAt(k))??Date.now();
  return {...saved,since,...(saved.phase==='waiting'?{readyAt:time(saved.readyAt)??since}:{})};
}

export function releaseOf(store:Store,op:Replacement):ReplacementRelease{
  const previous=op.phase==='retiring',target=previous?op.old:op.stage!;
  const policy=previous?undefined:policyFor(store,target);
  return {id:op.id,old:op.old,session:op.session,since:op.since??op.at,target,
    phase:previous?'releaseOld':op.stageSession?'releaseStage':'checkLaunch',
    targetSession:previous?op.session:op.stageSession,generation:previous?op.generation:op.stageGeneration,
    launchId:previous?undefined:op.launchId??policy?.creationRuntimeId,
    reservation:previous?undefined:op.reservation??policy?.reservation,
    receipt:store.setting(retirement(target))===op.id&&store.setting(receipt(target))===op.id?true:undefined};
}

export function transferred(store:Store,release:ReplacementRelease){
  const peer=store.getPeer(release.target);
  return !!peer&&(peer.host!=='claude'||peer.owner!=='nxbridge'||!!store.cooperationFor(peer.id)||
    !!release.targetSession&&peer.sessionId!==release.targetSession);
}

export function superseded(store:Store,release:ReplacementRelease){
  return [stageKey(release.target),retirement(release.target)].some(k=>{
    const owner=store.setting(k);
    return !!owner&&owner!==release.id;
  });
}


export function matchesRelease(store:Store,home:string,release:ReplacementRelease):boolean{
  const {target,targetSession,generation,launchId,reservation}=release;
  if(!targetSession||superseded(store,release)||transferred(store,release)||!store.getPeer(target)||claudeChild(home,target))return false;
  const proof=nativeOwnership(home,target,{includePreviousBoot:true});
  const prior=store.claudeRetirement(target)?.reservation;
  if(proof&&(proof.peerId!==target||proof.phase!=='bound'||proof.releasedToUser||!sameDirectory(proof.home,home)||
    proof.sessionId!==targetSession||reservation&&proof.submission?.reservation!==reservation))return false;
  const launch=proof?.id??prior?.launchId;
  if(!launch||launchId&&launchId!==launch||prior&&(prior.launchId!==launch||prior.sessionId!==targetSession))return false;
  if(!generation)return !!launchId;
  const [id,handle,pid,start,,,,,configHome,boot]=JSON.parse(generation),native=proof?.native??prior?.native;
  return id===launch&&handle===(proof?.handle??prior?.handle)&&pid===native?.pid&&start===native?.startedAt&&
    (!configHome||sameDirectory(configHome,(proof??prior)!.configHome))&&(!boot||boot===(proof??prior)!.bootId);
}

export function activeReplacement(store:Store,id:string){
  const retiring=store.setting<string>(retirement(id)),owner=retiring??store.setting<string>(stageKey(id));
  if(!owner)return;
  return store.faults.map('replacement_read',store.settingKeys(family),k=>k,k=>readReplacement(store,k))
    .find(op=>op?.id===owner&&(op.phase==='retiring'?op.old:op.stage)===id);
}

export function releaseStatus(store:Store,id:string){
  const saved=store.setting<ReplacementRelease>(custody(id));
  if(saved)return saved;
  const op=activeReplacement(store,id);
  if(op&&['retiring','discarding'].includes(op.phase)&&store.setting(retirement(id))===op.id)return releaseOf(store,op);
}


export function replacementReleaseId(store:Store,home:string,id:string):string|undefined{
  const hold=()=>new RuntimeRecoveryHold('claude_native_retirement_waiting','还在核对更换前后的 Claude 后台，原会话已保留。');
  const release=releaseStatus(store,id);
  if(!release&&!store.setting(retirement(id))&&!store.setting(stageKey(id)))return;
  if(!release||release.target!==id||release.receipt||!matchesRelease(store,home,release))throw hold();
  return release.id;
}


export function recordReplacementRelease(store:Store,id:string,operation:string):void{
  const pending=store.setting<ReplacementRelease>(custody(id));
  if(pending?.id===operation&&pending.target===id){
    store.setSetting(custody(id),{...pending,receipt:true});
  }else if(store.setting(retirement(id))===operation){
    const saved=store.setting(receipt(id));
    if(!saved||saved===operation)store.setSetting(receipt(id),operation);
  }
}
