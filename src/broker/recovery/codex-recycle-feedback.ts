import {randomUUID} from 'node:crypto';
import type {Store} from '../../storage/store.js';
import type {Peer} from '../../types.js';
import {effectReader,type EffectScope} from '../../storage/effect-scope.js';
import {appendRecycleFeedback,recycleFeedback,type RecycleFeedback} from '../../storage/recycle-feedback.js';
import {claudeForegroundWindow} from '../../hosts/claude/claude-session.js';
import {currentMemberEndpoint} from '../rooms/member-facts.js';
import {memberEnabled} from '../member-control.js';
import type {CodexRecycleLedger,CodexRecycleOperation} from './codex-recycle.js';
import type {ManagedIncident} from './managed-recovery.js';

export function recycleAttempt(stage:CodexRecycleOperation){
  const phase=stage.phase==='held'?stage.paused:stage;
  return phase?.phase==='retiring'?phase.verification.attempt:phase&&'attempt' in phase?phase.attempt:undefined;
}


export function publicRecycleIncident(incident:ManagedIncident|undefined){
  if(incident?.detached)return;
  if(!incident?.recycle)return incident;
  const stage=incident.recycle,attempt=recycleAttempt(stage);
  if(!attempt?.ledger.recipients&&!attempt?.acceptance?.requester&&!('basis' in stage&&stage.basis?.acceptance?.requester))return incident;
  const recycle=structuredClone(incident.recycle);
  if('basis' in recycle&&recycle.basis?.acceptance)delete recycle.basis.acceptance.requester;
  const copy=recycleAttempt(recycle);
  if(copy){
    if(copy.acceptance)delete copy.acceptance.requester;
    delete copy.ledger.recipients;
    for(const input of copy.ledger.uncertain)delete input.attempts;
  }
  return{...incident,recycle};
}


export function recycleRecipients(store:Store,groupId:string,subjectId:string,owners:Peer[]){
  const scopes:Record<string,EffectScope>={};
  for(const owner of owners){
    if(owner.owner!=='user'||!owner.sessionId)continue;
    const scope=effectReader(store,groupId,owner.id).capture(subjectId,'session');
    if(scope?.subjectId===subjectId)scopes[owner.id]=scope;
  }
  return scopes;
}

export function recycleFeedbackWindow(store:Store,peer:Peer){
  if(peer.host!=='claude'||peer.owner!=='user'||!['root','fork'].includes(peer.kind)||!memberEnabled(store,peer))return false;
  const endpoint=currentMemberEndpoint(store,peer);
  return endpoint?.mode==='claude-inbox'&&!!endpoint.bindingEpoch&&claudeForegroundWindow(peer,endpoint);
}


export function publishRecycleFeedback(store:Store,owner:Peer,incident:{id:string;pairId:string;peerId:string},
  ledger:CodexRecycleLedger,by:'auto'|'partner'|'user',line:string,uncertain:RecycleFeedback['uncertain']){
  if(by!=='user'&&!uncertain.length)return;
  const scope=ledger.recipients?.[owner.id];
  if(!scope||scope.subjectId!==incident.peerId||owner.owner!=='user'||
    effectReader(store,incident.pairId,owner.id).status(scope)==='cancelled')return;
  const toast=recycleFeedbackWindow(store,owner)?{id:randomUUID(),at:Date.now(),line}:undefined;
  if(toast||uncertain.length)appendRecycleFeedback(store,owner.id,{incidentId:incident.id,groupId:incident.pairId,scope,uncertain,toast});
}

export function recycleFeedbackView(store:Store,peer:Peer){
  const rows=peer.owner==='user'?recycleFeedback(store,peer.id):[];
  const ids=rows.some(row=>row.toast?.line)&&recycleFeedbackWindow(store,peer)?
    rows.flatMap(row=>row.toast?.line?[row.toast.id]:[]):[];
  const checks=rows.flatMap(row=>row.uncertain.length?
    [{recipientId:peer.id,subjectId:row.scope.subjectId,messageIds:row.uncertain.map(copy=>copy.id)}]:[]);
  return{ids,checks};
}
