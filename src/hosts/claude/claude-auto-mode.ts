import { z } from 'zod';
import {claudeAutoKey,contextHeld,copiedKey,detachResume,physicalHold,resumeCurrent,resumeScope,type ResumeReader,type ClaudeAutoFallback} from '../../storage/claude-resume-state.js';
export {claudeAutoKey};
import type { Store } from '../../storage/store.js';
import type { Endpoint, Peer } from '../../types.js';

export const nativeAutoModeSchema=z.object({
  observedAt:z.number().finite().nonnegative(),
  unavailable:z.object({at:z.number().finite().nonnegative(),tool:z.string().min(1).max(256),toolUseId:z.string().max(256).optional(),agent:z.literal(true).optional()}).optional(),
});
export const nativeBackgroundSchema=z.object({tasks:z.number().int().nonnegative().optional(),crons:z.number().int().nonnegative().optional(),observedAt:z.number().finite().nonnegative()});
export type NativeAutoMode=z.infer<typeof nativeAutoModeSchema>;
export type {ClaudeAutoFallback};
export function claudeAutoPhaseHolds(phase:ClaudeAutoFallback['phase']):boolean{return !['ready','resolved','blocked'].includes(phase);}
export function claudeAutoStatus(store:ResumeReader,peer:Peer){
  if(peer.host!=='claude'||peer.owner!=='nxbridge')return;
  const value=store.setting<ClaudeAutoFallback>(claudeAutoKey(peer.id));
  if(!value||!resumeCurrent(store,peer,value))return;
  return claudeAutoProjection(value);
}
const publicFields=['phase','old_session_id','session_id','source_epoch','pair_id','at','reason','tool','denied_at','error',
  'notice_id','notified_phase','phase_at','idle_at','requested_mode','mode_checked'] as const;
export type ClaudeAutoView=Pick<ClaudeAutoFallback,typeof publicFields[number]>&{status_text?:{zh:string;en:string}};
export function claudeAutoProjection(value:ClaudeAutoView):ClaudeAutoView{
  const keys=[...publicFields,'status_text' as const];
  return Object.fromEntries(keys.filter(key=>Object.hasOwn(value,key)).map(key=>[key,value[key]])) as ClaudeAutoView;
}
export function claudeAutoHolds(store:ResumeReader,peer:Peer,settlingMod=false):boolean{
  if(peer.host!=='claude'||peer.owner!=='nxbridge')return false;

  if(physicalHold(store,peer))return true;
  const value=claudeAutoStatus(store,peer);
  return !!value&&!(settlingMod&&value.phase==='pending')&&claudeAutoPhaseHolds(value.phase)||!settlingMod&&contextHeld(store,peer);
}
export function rememberCopy(store:Store,id:string,...sessions:string[]):void{
  const key=copiedKey(id);
  store.setSetting(key,[...new Set([...(store.setting<string[]>(key)??[]),...sessions])]);
}
export function observeClaudeAuto(store:Store,peer:Peer,endpoint:Endpoint):void{
  const observation=endpoint.nativeAutoMode;
  if(peer.host!=='claude'||peer.owner!=='nxbridge'||!peer.sessionId||endpoint.nativePermission?.mode!=='auto'||!observation?.unavailable)return;
  const group=store.cooperationFor(peer.id);
  if(!group||group.paused||peer.enabled===false||contextHeld(store,peer)||physicalHold(store,peer))return;
  const previous=store.setting<ClaudeAutoFallback>(claudeAutoKey(peer.id));

  if(previous&&(previous.old_session_id===peer.sessionId||previous.session_id===peer.sessionId)||
    store.setting<string[]>(copiedKey(peer.id))?.includes(peer.sessionId))return;
  if(previous)detachResume(store,peer.id,previous);
  store.setSetting(claudeAutoKey(peer.id),{...resumeScope(store,peer,endpoint,group),phase:'pending',
    reason:'classifier_unavailable',tool:observation.unavailable.tool,denied_at:observation.unavailable.at} satisfies ClaudeAutoFallback);
  store.event('claude.auto.unavailable',{peerId:peer.id,sessionId:peer.sessionId,tool:observation.unavailable.tool});
}
