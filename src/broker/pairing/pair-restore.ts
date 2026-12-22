import {lstatSync,opendirSync,statSync,promises} from 'node:fs';
import path from 'node:path';
import type { Store } from '../../storage/store.js';
import type { BridgeConfig, Peer } from '../../types.js';
import {codexHome,claudeHome} from '../../shared/local-paths.js';
import { pairLoss, type PairLoss } from './pair-loss.js';
import { sessionHistoryCandidate } from '../recovery/session-history.js';
import {sameDirectory} from '../../shared/files.js';
import { partnerConfigHome } from './partner-home.js';
import { historyStores, matchesCodexRollout } from '../../hosts/history-layout.js';
import {physicalHold} from '../../storage/claude-resume-state.js';
import { hostingKey, type HostingRecord } from '../recovery/session-hosting.js';
import type {Takeover} from '../recovery/takeover.js';
import type {CooperationMembership} from '../../shared/room-model.js';
export { partnerConfigHome } from './partner-home.js';

export type RestoreState='resumable'|'gone'|'unverified';
type OwnedRestoreState=RestoreState|'ineligible';
type Observation={state:RestoreState;file?:string;at:number;stale?:true;pending?:true};
interface RestoreProbe {state:RestoreState;file?:string;continueScan?:true}
interface RestoreScope {home:string;host:Peer['host'];sessionId:string}
interface RestoreTarget {sessionId:string;observation:Observation}
interface RestoreWork {targets:Map<string,RestoreTarget>;done:Promise<void>}
interface RestoreCache {observations:Map<string,Observation>;background:Map<string,RestoreWork>}
const caches=new WeakMap<Store,RestoreCache>();
const observationTtl=30000,cacheLimit=256,syncEntries=256;
const absent=(error:unknown)=>(error as NodeJS.ErrnoException).code==='ENOENT';
export function refreshRestoreObservations(store:Store,unavailableOnly=false):void{
  for(const current of caches.get(store)?.observations.values()??[])if(!current.pending&&(!unavailableOnly||current.state!=='resumable'))current.stale=true;
}

export function restorableOwnedPartner(store:Store,peer:Peer,home=partnerConfigHome(store,peer),fresh=false,waiting?:Set<Promise<void>>,replacement?:CooperationMembership):boolean{
  return ownedPartnerRestoreState(store,peer,home,fresh,waiting,replacement,'pair')==='resumable';
}

export function ownedPartnerRestoreState(store:Store,peer:Peer,home=partnerConfigHome(store,peer),fresh=false,waiting?:Set<Promise<void>>,replacement?:CooperationMembership,purpose?:'pair'):OwnedRestoreState{
  const hold=ownedPartnerRestoreHold(store,peer,home,replacement,purpose);
  if(hold)return hold;
  const endpoint=store.endpoints(peer.id).filter(value=>value.configHome&&home&&sameDirectory(value.configHome,home)).sort((a,b)=>b.seenAt-a.seenAt)[0];
  if(endpoint&&sessionHistoryCandidate(store,peer,endpoint))return'resumable';
  return observeRestore(store,peer,home,fresh,waiting);
}


export function ownedPartnerRestoreHold(store:Store,peer:Peer,home:string|undefined,replacement?:CooperationMembership,purpose?:'pair'){
  const current=store.cooperationFor(peer.id);
  if(peer.owner!=='nxbridge'||peer.enabled===false||!['root','fork'].includes(peer.kind)||
    current&&!(replacement?.kind==='pair'&&store.membershipMatches(peer.id,replacement)))return'ineligible';
  if(!peer.sessionId)return'gone';
  if(store.bindings.current(peer.id)?.transitioning||store.claudeRetirement(peer.id))return'unverified';
  const hosting=store.setting<HostingRecord>(hostingKey(peer.id));

  if(hosting?.memberId===peer.id&&hosting.sessionId===peer.sessionId&&hosting.released)return'ineligible';

  const held=store.setting<Takeover>('takeover:'+peer.id);
  const lease=purpose==='pair'&&held?.detached&&held.peerId===peer.id&&held.sessionId===peer.sessionId?undefined:held;
  if(lease?.peerId===peer.id&&lease.sessionId===peer.sessionId)return'ineligible';
  const conflict=store.setting<{memberId?:string;sessionId?:string}>('managedSessionConflict:'+peer.id);
  const claimant=conflict?.memberId&&store.getPeer(conflict.memberId);
  if(conflict?.sessionId===peer.sessionId&&claimant&&claimant.id!==peer.id&&claimant.host===peer.host&&claimant.sessionId===peer.sessionId)return'ineligible';
  const leaseUnverified=!!lease&&(!lease.sessionId||lease.sessionId===peer.sessionId);
  const conflictUnverified=!!conflict&&(!conflict.sessionId||conflict.sessionId===peer.sessionId)&&
    (!conflict.memberId||!!claimant&&claimant.id!==peer.id&&claimant.host===peer.host&&(!claimant.sessionId||claimant.sessionId===peer.sessionId));
  let uncertain=leaseUnverified||conflictUnverified||!!physicalHold(store,peer);
  for(const holder of store.peersForSession(peer.host,peer.sessionId)){
    if(holder.id===peer.id||!store.cooperationFor(holder.id))continue;
    const holderHome=partnerConfigHome(store,holder);
    if(!home||!holderHome)uncertain=true;
    else if(sameDirectory(home,holderHome))return'ineligible';
  }
  if(uncertain)return'unverified';
}

export async function verifyOwnedPartnerHistories(store:Store,peers:Peer[],homes?:ReadonlyMap<string,string>,replacing?:ReadonlyMap<string,CooperationMembership>):Promise<void>{
  const waiting=new Set<Promise<void>>();
  for(const peer of peers)if(peer.owner==='nxbridge')restorableOwnedPartner(store,peer,partnerConfigHome(store,peer,homes?.get(peer.id)),true,waiting,replacing?.get(peer.id));
  await Promise.all(waiting);
}

function restoreScope(peer:Peer,home?:string):RestoreScope|undefined{
  if(peer.owner==='user'||!peer.sessionId||!home||!path.isAbsolute(home)||!/^[a-zA-Z0-9_-]+$/.test(peer.sessionId))return;
  return{home:path.resolve(home),host:peer.host,sessionId:peer.sessionId};
}
function matchesHistory(host:Peer['host'],sessionId:string,base:string,flatSessions:boolean):boolean{
  if(host==='claude')return base===sessionId+'.jsonl';
  return matchesCodexRollout(base,sessionId,flatSessions);
}
const rootsFor=({host,home}:RestoreScope)=>historyStores[host].map(name=>path.join(home,name)).reverse();


function probeRestore(scope:RestoreScope):RestoreProbe{
  const {home,host,sessionId}=scope,todo=rootsFor(scope),flat=path.join(home,'sessions'),deadline=performance.now()+10;
  let examined=0;
  try{
    if(!statSync(home).isDirectory())return{state:'unverified'};
    while(todo.length){
      const directory=todo.pop()!;let handle:ReturnType<typeof opendirSync>;
      try{handle=opendirSync(directory,{bufferSize:16});}catch(error){if(absent(error))continue;throw error;}
      try{
        let entry;while((entry=handle.readSync())!==null){
          const filename=path.join(directory,entry.name);
          if(entry.isFile()&&matchesHistory(host,sessionId,entry.name,directory===flat))return{state:'resumable',file:filename};
          if(entry.isDirectory())todo.push(filename);
          if(++examined>=syncEntries||examined%16===0&&performance.now()>=deadline)return{state:'unverified',continueScan:true};
        }
      }finally{handle.closeSync();}
    }
    return{state:'gone'};
  }catch{return{state:'unverified'};}
}

async function scanRestore(scope:RestoreScope,ids:Iterable<string>):Promise<{files:Map<string,string>;failed:boolean}>{
  const {host,home}=scope,todo=rootsFor(scope),flat=path.join(home,'sessions'),remaining=new Set(ids),files=new Map<string,string>();
  let failed=false;
  try{
    if(!(await promises.stat(home)).isDirectory())return{files,failed:true};
    while(todo.length&&remaining.size){
      const directory=todo.pop()!;

      let entries;
      try{entries=await promises.readdir(directory,{withFileTypes:true});}catch(error){if(!absent(error))failed=true;continue;}
      for(const entry of entries){
        if(entry.isDirectory()){todo.push(path.join(directory,entry.name));continue;}
        if(!entry.isFile())continue;
        for(const sessionId of remaining)if(matchesHistory(host,sessionId,entry.name,directory===flat)){
          files.set(sessionId,path.join(directory,entry.name));remaining.delete(sessionId);
        }
        if(!remaining.size)break;
      }
    }
  }catch{failed=true;}
  return{files,failed};
}

export async function restoreState(peer:Peer,configHome?:string):Promise<RestoreState>{
  if(!peer.sessionId)return'gone';
  const scope=restoreScope(peer,configHome);if(!scope)return'unverified';
  const {files,failed}=await scanRestore(scope,[scope.sessionId]);
  return files.has(scope.sessionId)?'resumable':failed?'unverified':'gone';
}

function queueRestore(cache:RestoreCache,group:string,key:string,scope:RestoreScope,observation:Observation):Promise<void>{
  let work=cache.background.get(group);
  if(!work){
    const queued=new Map<string,RestoreTarget>();
    const done=Promise.resolve().then(async()=>{
      try{
        while(queued.size){
          const targets=[...queued].filter(([key,{observation}])=>cache.observations.get(key)===observation);
          queued.clear();if(!targets.length)continue;
          const {files,failed}=await scanRestore(scope,targets.map(([,target])=>target.sessionId));
          for(const [key,{sessionId,observation}] of targets){
            if(cache.observations.get(key)!==observation)continue;
            const file=files.get(sessionId);
            cache.observations.set(key,{state:file?'resumable':failed?'unverified':'gone',file,at:Date.now()});
          }
        }
      }finally{
        cache.background.delete(group);
      }
    });
    work={targets:queued,done};cache.background.set(group,work);
  }
  work.targets.set(key,{sessionId:scope.sessionId,observation});
  return work.done;
}

function observeRestore(store:Store,peer:Peer,home:string|undefined,fresh:boolean,waiting?:Set<Promise<void>>):RestoreState{
  if(!peer.sessionId)return'gone';
  const scope=restoreScope(peer,home);if(!scope)return'unverified';
  let cache=caches.get(store);if(!cache){cache={observations:new Map(),background:new Map()};caches.set(store,cache);}
  const group=JSON.stringify([scope.host,scope.home]),key=JSON.stringify([group,scope.sessionId]),before=cache.observations.get(key),now=Date.now();
  if(before?.pending){
    if(waiting)waiting.add(cache.background.get(group)!.done);
    return'unverified';
  }
  if(before&&!fresh&&!before.stale&&now-before.at<observationTtl)return before.state;
  if(before?.file)try{
    if(lstatSync(before.file).isFile()){before.at=now;delete before.stale;return'resumable';}
  }catch(error){if(!absent(error))return'unverified';}
  const probe:RestoreProbe=cache.background.has(group)?{state:'unverified',continueScan:true}:probeRestore(scope);
  const pending=probe.continueScan===true;
  const observation:Observation={state:probe.state,file:probe.file,at:now,...(pending?{pending:true}:{})};
  cache.observations.delete(key);cache.observations.set(key,observation);
  if(cache.observations.size>cacheLimit)cache.observations.delete(cache.observations.keys().next().value!);
  if(pending){const done=queueRestore(cache,group,key,scope,observation);waiting?.add(done);}
  return probe.state;
}
export function pairLossView(store:Store,peer:Peer,config?:BridgeConfig,fresh=false,waiting?:Set<Promise<void>>):(PairLoss&{restore_state:RestoreState})|undefined{
  const loss=pairLoss(store,peer);if(!loss)return;
  const partner=store.getPeer(loss.partner_id);if(!partner)return{...loss,restore_state:'gone'};
  if(store.claudeRetirement(partner.id))return{...loss,restore_state:'unverified'};
  if(loss.reason==='session_deleted'){
    const endpoint=store.endpoint(partner.id)??store.endpoints(partner.id).sort((a,b)=>b.seenAt-a.seenAt)[0];
    return{...loss,restore_state:partner.sessionId===loss.partner_session_id&&endpoint&&sessionHistoryCandidate(store,partner,endpoint)?'resumable':'gone'};
  }
  const home=partnerConfigHome(store,partner,loss.partner_config_home)??(partner.host==='codex'?config?.codexHome??codexHome():config?.claudeHome??claudeHome());
  const state=partner.owner==='user'||partner.sessionId===loss.partner_session_id?observeRestore(store,partner,home,fresh,waiting):'gone';
  return{...loss,restore_state:state};
}
