import type {DatabaseSync} from 'node:sqlite';
import type {CooperationMembership} from '../shared/room-model.js';
import {reservationMembership} from '../shared/codex-delivery-scope.js';
import type {Store} from './store.js';
import {statement} from './sql-statements.js';


interface Subject {roomId:string;membershipId:string}
type PermissionSubject=Subject&{kind?:'pair'|'room'};
interface Recipient {id:string;pairId:string;membershipId?:string|null}
interface ProfileRecord {
  at?:number;
  authorization?:Subject&{issuer?:{id:string;membershipId:string}};
  lastApplied?:{status:string};status:string;submitting?:boolean;blocked?:boolean;error?:{code:string};
}
interface PermissionChoice {
  subject?:PermissionSubject;state:string;offers?:Recipient[];requestMembership?:string|null;requester?:Recipient;
  requestPair?:string;requestedPairId?:string;restore?:{kind:string;requester?:Recipient};submitOffset?:number;detached?:true;
}
export interface PermissionRecord {
  closing?:{subject?:PermissionSubject;detached?:true};choice?:PermissionChoice;carry?:PermissionChoice;
  carryOriginal?:unknown;carrySubject?:PermissionSubject;
  inFlight?:{choice:PermissionChoice;detached?:true};
}


const families=['partnerProfile','takeoverPermission','managedSessionConflict','transportMigration','communicationTips','roomFormationActivation',
  'roomDeliveryStatus','codexWake','roomCodexWake','codexDirect','codexIdentityConsent','roomReplyIdle',
  'roomReplyCompletion','roomPassiveWake','functionalDeliveryScope','runtimeIncident','pairIssues','pairChange','pairLoss','groupHealthFacts'];
export function membershipRepairCandidates(db:DatabaseSync):string[]{
  const sql="SELECT DISTINCT substr(key,instr(key,':')+1) AS id FROM settings WHERE value<>'null' AND ("+
    families.map(()=> 'key GLOB ?').join(' OR ')+") UNION SELECT substr(key,15,instr(substr(key,15),':')-1) FROM settings WHERE key GLOB 'agyRecreation:*:*'";
  return statement(db,sql).all(...families.map(f=>f+':*')).map(row=>String(row.id));
}


function record<T>(store:Store,key:string):T|undefined{
  const raw=store.rawSetting(key);
  if(!raw)return;
  try{return JSON.parse(raw) as T;}catch{return;}
}

type LegacyCurrent=(key:string,at?:number,roomId?:string)=>boolean;
function revokeProfile(store:Store,id:string,room:CooperationMembership|undefined,legacyCurrent:LegacyCurrent){
  const key='partnerProfile:'+id,value=record<ProfileRecord>(store,key);
  if(!value||!['pending','unknown','failed'].includes(value.status)||value.error?.code==='profile_verification_failed')return;
  const scope=value.authorization,issuer=scope?.issuer;
  if(scope?room?.id===scope.roomId&&room?.membershipId===scope.membershipId&&
    (!issuer||store.cooperationFor(issuer.id)?.membershipId===issuer.membershipId):legacyCurrent(key,value.at))return;

  if(value.submitting||value.status==='unknown'||value.status==='failed'&&value.blocked!==false)
    store.setSetting('partnerProfileEvidence:'+id,value);
  store.setSetting(key,value.lastApplied?.status==='applied'?value.lastApplied:null);
}

function revokePermission(store:Store,id:string,room:CooperationMembership|undefined,legacyCurrent:LegacyCurrent){
  const key='takeoverPermission:'+id,state=record<PermissionRecord>(store,key);
  if(!state)return;
  let changed=false;

  function departed(subject?:PermissionSubject){
    if(!subject||subject.kind==='pair')return room?.kind==='room';
    return room?.kind!=='room'||subject.roomId!==room.id||subject.membershipId!==room.membershipId;
  }
  function revoked(choice:PermissionChoice){
    if(choice.subject)return departed(choice.subject);
    const origin=choice.requester??choice.restore?.requester;
    const offered=Array.isArray(choice.offers)?choice.offers.find(ref=>ref?.membershipId):undefined;
    const group=choice.requestPair??choice.requestedPairId??origin?.pairId??offered?.pairId;
    if(!choice.requestMembership&&!origin?.membershipId&&!offered)return departed();
    if(room?.kind!=='room'||!room.membershipId||group&&group!==room.id)return true;
    if(choice.requestMembership?choice.requestMembership!==room.membershipId:!legacyCurrent(key,undefined,group))return true;

    choice.subject={kind:'room',roomId:room.id,membershipId:room.membershipId};changed=true;
    return false;
  }
  if(state.closing&&!state.closing.detached&&departed(state.closing.subject)){
    state.closing.detached=true;changed=true;
  }
  if(state.carryOriginal&&departed(state.carrySubject)){
    delete state.carryOriginal;delete state.carrySubject;changed=true;
  }
  for(const slot of ['choice','carry'] as const){
    const choice=state[slot];if(!choice||typeof choice!=='object')continue;
    const requester=choice.requester??choice.restore?.requester;
    const pairId=choice.requestPair??choice.requestedPairId??requester?.pairId;
    const subjectLeft=revoked(choice);
    const invalidRequest=pairId!==room?.id||room?.kind==='room'&&!requester?.membershipId||
      !!requester?.membershipId&&store.cooperationFor(requester.id)?.membershipId!==requester.membershipId;

    if(choice.restore?.kind==='checking'||choice.submitOffset!==undefined){
      if(!choice.detached&&(subjectLeft||invalidRequest&&(requester?.membershipId||pairId&&store.rooms.room(pairId)?.kind==='room'))){
        choice.detached=true;changed=true;
      }
      continue;
    }
    if(subjectLeft){delete state[slot];changed=true;continue;}
    if(choice.state==='restore_pending'&&(!pairId||invalidRequest)){
      choice.state='pending';
      delete choice.requester;delete choice.requestMembership;delete choice.requestPair;
      delete choice.requestedPairId;delete choice.restore;changed=true;
    }
    if(Array.isArray(choice.offers)){
      const active=choice.offers.filter(ref=>ref&&ref.pairId===room?.id&&
        (!ref.membershipId||store.cooperationFor(ref.id)?.membershipId===ref.membershipId));
      if(active.length!==choice.offers.length){choice.offers=active;changed=true;}
    }
  }
  const flight=state.inFlight,choice=flight?.choice;
  if(flight&&choice&&!flight.detached){
    const origin=choice.requester;
    if(revoked(choice)||origin?.membershipId&&store.cooperationFor(origin.id)?.membershipId!==origin.membershipId){
      flight.detached=true;changed=true;
    }
  }
  if(changed)store.setSetting(key,state);
}


export function reconcileMembershipEffects(store:Store,peerId:string):void{
  const room=store.cooperationFor(peerId);
  const legacyCurrent:LegacyCurrent=(key,at,roomId)=>{
    const writtenAt=at??store.readSnapshot(db=>statement(db,'SELECT updated_at FROM settings WHERE key=?').get(key)?.updated_at as number|undefined);
    return store.rooms.legacyMembershipCurrent(peerId,room,writtenAt,roomId);
  };
  const matches=(key:string,value:{pairId:string;membershipId?:string|null;at?:number})=>room?.id===value.pairId&&
    (value.membershipId===undefined?room?.kind==='pair'||room?.legacyMember===true||legacyCurrent(key,value.at,value.pairId):value.membershipId===room?.membershipId);
  const conflictKey='managedSessionConflict:'+peerId;
  const conflict=record<{pairId?:string;membershipId?:string|null}>(store,conflictKey);
  if(conflict?.pairId&&!matches(conflictKey,{...conflict,pairId:conflict.pairId}))store.deleteSetting(conflictKey);


  const consentKey='codexIdentityConsent:'+peerId;
  const consent=record<{requestId:string;risk:{member:CooperationMembership}}>(store,consentKey);
  const member=consent?.risk?.member;
  if(consent&&member&&(!room||member.kind!==room.kind||member.id!==room.id||member.membershipId!==room.membershipId)){
    store.deleteSetting(consentKey);
    store.event('codex.identity.consent_superseded',{peerId,requestId:consent.requestId});
  }

  const transportKey='transportMigration:'+peerId;
  const migration=record<{pairId:string;membershipId?:string|null;attempts:number;retired?:boolean}>(store,transportKey);
  if(migration?.pairId&&!migration.retired&&!matches(transportKey,migration)){
    if(migration.attempts===0)store.deleteSetting(transportKey);
    else if(migration.attempts>0)store.setSetting(transportKey,{...migration,retired:true});
  }

  const activationKey='roomFormationActivation:'+peerId;
  const activation=record<Subject&{kind:string;state:string;submissionTracked?:true}>(store,activationKey);
  if(activation?.membershipId&&activation.membershipId!==room?.membershipId&&['pending','blocked'].includes(activation.state)){
    const target=store.getPeer(peerId);
    if(target&&(target.host!=='agy'||activation.kind==='restore'||activation.submissionTracked||target.sessionId))
      store.deleteSetting(activationKey);
  }


  for(const key of store.settingKeys('agyRecreation:'+peerId)){
    const permit=record<{holder:Subject;caller:{id:string;membershipId:string;sessionId:string|null}}>(store,key);
    if(!permit?.holder||!permit.caller)continue;
    if(permit.holder.membershipId!==room?.membershipId||store.cooperationFor(permit.caller.id)?.membershipId!==permit.caller.membershipId||
      store.getPeer(permit.caller.id)?.sessionId!==permit.caller.sessionId)store.deleteSetting(key);
  }
  revokeProfile(store,peerId,room,legacyCurrent);
  revokePermission(store,peerId,room,legacyCurrent);
  const key='communicationTips:'+peerId,tips=record<{membershipId?:string|null;calls:unknown[]}>(store,key);
  const current=room?.membershipId??null;
  if(tips&&Array.isArray(tips.calls)&&(tips.membershipId===undefined?store.rooms.hasPreviousMembership(peerId,current):tips.membershipId!==current)){

    store.setSetting(key,{...tips,membershipId:current,calls:[],turns:[],lastTip:undefined,lastFired:{},firedContext:undefined});
  }
  for(const family of ['roomPassiveWake','roomReplyCompletion','roomDeliveryStatus']){
    const key=family+':'+peerId,saved=record<{membershipId?:string;at?:number;roomId?:string}>(store,key);
    if(saved&&(room?.kind!=='room'||(saved.membershipId?saved.membershipId!==current:!legacyCurrent(key,saved.at,saved.roomId))))store.deleteSetting(key);
  }
  if(!room&&store.rawSetting('roomReplyIdle:'+peerId))store.deleteSetting('roomReplyIdle:'+peerId);
  for(const family of ['codexDirect','codexWake','roomCodexWake']){
    const key=family+':'+peerId,saved=record<{scope:string}>(store,key);
    if(!saved?.scope)continue;
    const owner=reservationMembership(saved.scope,family==='codexDirect');
    if(!owner||room&&owner.matches(room))continue;

    if(!room&&store.rooms.room(owner.group)?.kind==='pair'&&store.rooms.membership(owner.group,peerId))continue;
    store.deleteSetting(key);
  }
}
