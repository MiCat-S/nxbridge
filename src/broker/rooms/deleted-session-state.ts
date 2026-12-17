import type {Endpoint,ModelProfile,Peer} from '../../types.js';
import type {Store} from '../../storage/store.js';
import {memberEnabled} from '../member-control.js';
import {hostingRecord} from '../recovery/session-hosting.js';

export interface RoomDeletion {
  id:string;old:string;room:string;membership:string;revision:number;session:string;route:string;
  owner:Peer['owner'];host:Peer['host'];since:number;attempts:number;
  phase:'pending'|'launching'|'unknown'|'binding'|'failed'|'transferred';
  stage?:string;paused?:true;boundary?:string;
}


export interface DeletionStage {
  id:string;target:string;old:string;original:string;since:number;host:Peer['host'];cwd:string;name:string;
  profile:ModelProfile;permission:Peer['permission'];runtimeId?:string;reservation?:string;
  session?:string;route?:string;receipt?:true;boundary?:string;
}

export const deletionKey=(id:string)=>'roomDeletion:'+id;
export const deletionStageKey=(id:string)=>'roomDeletionStage:'+id;
export const deletionCustodyKey=(id:string)=>'roomDeletionCustody:'+id;
export const deletionStage=(store:Store,id:string)=>store.setting<DeletionStage>(deletionStageKey(id));
export const deletionCustody=(store:Store,id:string)=>store.setting<DeletionStage>(deletionCustodyKey(id));
export const roomDeletionStage=(store:Store,id:string):boolean=>!!(deletionStage(store,id)||deletionCustody(store,id));
export const deletionBoundary=(store:Store,id:string)=>store.setting<{id:string}>('memberHookBoundary:'+id)?.id;

export const deletionEndpoint=(store:Store,id:string)=>store.endpoint(id)??store.endpoints(id).sort((a,b)=>b.seenAt-a.seenAt)[0];


export function deletionRoute(ep:Endpoint):string{
  return JSON.stringify([ep.epoch,ep.address,ep.mode,ep.pid,ep.procStart,ep.native,ep.runtimeId,ep.configHome,
    ep.bindingEpoch,ep.daemon?.address,ep.managedSessionId,ep.nativeSession?.transcriptPath,ep.deliveryRevision]);
}

export function matchesDeletionRoute(route:string,ep:Endpoint):boolean{
  if(ep.active)return route===deletionRoute(ep);
  const prior=JSON.parse(route);
  return JSON.stringify(prior.slice(0,-1))===JSON.stringify(JSON.parse(deletionRoute(ep)).slice(0,-1));
}

export function deletionSource(store:Store,op:RoomDeletion){
  const current=store.cooperationFor(op.old);
  if(current?.kind!=='room'||current.id!==op.room||current.membershipId!==op.membership)return;
  const peer=store.getPeer(op.old),endpoint=deletionEndpoint(store,op.old);
  if(!peer||peer.host!==op.host||peer.sessionId!==op.session||peer.owner!==op.owner||
    deletionBoundary(store,op.old)!==op.boundary||!endpoint||!matchesDeletionRoute(op.route,endpoint)||store.bindings.current(op.old)?.transitioning)return;
  return {peer,endpoint,current};
}

export function roomDeletionHeld(store:Store,id:string):boolean{
  const op=store.setting<RoomDeletion>(deletionKey(id));
  return !!op&&op.old===id&&!!deletionSource(store,op);
}

export function stageTransferred(store:Store,stage:DeletionStage):boolean{
  const peer=store.getPeer(stage.target);
  return !!peer&&(peer.owner!=='nxbridge'||peer.host!==stage.host||!!store.cooperationFor(peer.id)||
    !!stage.session&&(peer.sessionId!==stage.session||deletionBoundary(store,peer.id)!==stage.boundary)||
    !!store.setting('takeover:'+peer.id)||!!hostingRecord(store,peer)?.released);
}

export function stageReleasable(store:Store,stage:DeletionStage):boolean{
  const peer=store.getPeer(stage.target);
  if(!peer||!memberEnabled(store,peer)||stage.receipt||!stage.session||stage.session===stage.original||
    stageTransferred(store,stage)||store.setting('managedSessionConflict:'+stage.target))return false;
  const active=store.activeEndpoints(peer.id);
  return !active.length||!!stage.route&&active.every(ep=>matchesDeletionRoute(stage.route!,ep));
}

export function recordDeletionRelease(store:Store,id:string,operation:string){
  const stage=deletionCustody(store,id);
  if(stage?.id===operation&&!stageTransferred(store,stage))store.setSetting(deletionCustodyKey(id),{...stage,receipt:true});
}
