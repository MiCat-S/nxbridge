import {recoveryCustody,type RecoveryScope} from '../shared/recovery-scope.js';
import {randomUUID} from 'node:crypto';
import type {DatabaseSync} from 'node:sqlite';
import type {CooperationMembership} from '../shared/room-model.js';
import type {Endpoint,Peer,RegisterInput,SessionBinding} from '../types.js';
import {BridgeError} from '../shared/errors.js';
import {reservationMembership} from '../shared/codex-delivery-scope.js';
import type {Store} from './store.js';
import {statement} from './sql-statements.js';
import {promotedCodexInputScope} from './effect-scope.js';


interface Subject {roomId:string;membershipId:string}
type PermissionSubject=Subject&{kind?:'pair'|'room'};
interface Recipient {id:string;pairId:string;membershipId?:string|null}
interface RecoveryRecord extends RecoveryScope {claudeStopExpiresAt?:number;claudeStopRetryUntil?:number;claudeStopRequest?:unknown}
interface ProfileAuthority {
  at?:number;serial?:number;effectiveAtRequest?:object;
  authorization?:Subject&{issuer?:{id:string;membershipId:string}};
}
interface ProfileRecord extends ProfileAuthority {
  status:string;sessionId?:string;submitting?:boolean;attemptId?:string;blocked?:boolean;catalogMiss?:boolean;error?:{code:string};
  lastApplied?:ProfileRecord;queued?:ProfileAuthority;reference?:boolean;
  warnings?:string[];context?:string;foreground?:{at:number};tier?:unknown;unknownAt?:number;
}
interface PermissionChoice {
  error?:string;firstSeenAt?:number;at?:number;authorization?:string;
  subject?:PermissionSubject;state:string;offers?:Recipient[];requestMembership?:string|null;requester?:Recipient;
  requestPair?:string;requestedPairId?:string;restore?:{kind:string;requester?:Recipient};submitOffset?:number;detached?:true;
}
export interface PermissionRecord {
  closing?:{subject?:PermissionSubject;detached?:true};choice?:PermissionChoice;carry?:PermissionChoice;
  carryOriginal?:unknown;carrySubject?:PermissionSubject;
  inFlight?:{choice:PermissionChoice;detached?:true;intent?:{writer?:{runtimeId:string;pid:number;procStart:string}}};
}


function pendingPermission(store:Store,id:string):PermissionRecord|undefined{
  const state=store.setting<PermissionRecord>('takeoverPermission:'+id);
  if(state&&(state.inFlight||[state.choice,state.carry].some(choice=>
    choice?.restore?.kind==='checking'||choice?.submitOffset!==undefined)))return state;
}
export function permissionWritePending(store:Store,id:string):boolean{
  return !!pendingPermission(store,id);
}


export function windowRecoveryBlocked(store:Store,id:string):boolean{
  return !!store.setting('takeover:'+id)||permissionWritePending(store,id);
}


const families=['partnerProfile','partnerProfileEvidence','takeover','takeoverPermission','managedSessionConflict','transportMigration','communicationTips','roomFormationActivation',
  'roomDeliveryStatus','codexWake','roomCodexWake','codexDirect','codexIdentityConsent','codexInput','roomReplyIdle',
  'roomReplyCompletion','roomPassiveWake','functionalDeliveryScope','managedRecovery','runtimeIncident','pairIssues','pairChange','pairLoss','groupHealthFacts','agyForegroundTurn'];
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
function revokeProfile(store:Store,id:string,room:CooperationMembership|undefined,legacyCurrent:LegacyCurrent,lease?:WindowLease){
  const key='partnerProfile:'+id,evidenceKey='partnerProfileEvidence:'+id;
  const value=record<ProfileRecord>(store,key),evidence=record<ProfileRecord>(store,evidenceKey);
  if(!value&&!evidence)return;
  const peer=store.getPeer(id);


  const preflight=(entry:ProfileRecord)=>peer?.host==='agy'&&entry.catalogMiss===true&&!entry.submitting&&
    (entry.status==='unknown'||entry.status==='failed');
  if(evidence&&preflight(evidence))store.deleteSetting(evidenceKey);
  if(!value)return;
  if(!peer||peer.owner!=='nxbridge'||value.sessionId&&value.sessionId!==peer.sessionId){
    store.deleteSetting(key);
    store.deleteSetting(evidenceKey);
    return;
  }
  const target=({authorization:scope,at}:ProfileAuthority)=>scope
    ?room?.id===scope.roomId&&room.membershipId===scope.membershipId:legacyCurrent(key,at);
  const issuer=({authorization}:ProfileAuthority)=>!authorization?.issuer||
    store.cooperationFor(authorization.issuer.id)?.membershipId===authorization.issuer.membershipId;

  const same=target(value.reference&&!value.authorization&&value.foreground?value.foreground:value);
  const queued=value.queued&&target(value.queued)&&issuer(value.queued)?value.queued:undefined;
  const foreground=same?value.foreground:undefined;
  const custody=!!foreground||same&&!!room&&!!lease?.profileBefore&&!lease.detached&&lease.sessionId===peer.sessionId&&
    lease.pairId===room.id&&lease.membershipId===room.membershipId;

  const order=!queued&&value.queued?value.queued:value,serial=order.serial??value.serial;
  if(value.reference||same&&issuer(value)){
    const detached=!same&&(value.authorization||value.foreground||value.context);
    if(queued!==value.queued||detached)
      store.setSetting(key,{...value,queued,foreground,serial:value.submitting&&!custody?value.serial:serial,

        ...(custody&&order!==value?{effectiveAtRequest:{...order.effectiveAtRequest,at:order.at}}:{}),
        ...(detached?{authorization:undefined,context:undefined}:{})});
    return;
  }

  if(!preflight(value)&&(value.submitting||value.status==='unknown'||value.status==='failed'&&(value.attemptId||value.blocked!==false)))
    store.setSetting(evidenceKey,{...value,queued:undefined,foreground:undefined,lastApplied:undefined});
  const last=value.status==='applied'||value.error?.code==='profile_verification_failed'?value:value.lastApplied;

  if(!peer.sessionId||!last&&!custody&&!queued)return store.setSetting(key,queued??null);
  const saved=last??{requested:{},source:'defaults',at:value.at,sessionId:peer.sessionId};

  store.setSetting(key,{...saved,status:'applied',reference:true,serial,at:custody?order.at:saved.at,
    ...(custody?{effectiveAtRequest:order.effectiveAtRequest}:{}),
    authorization:custody&&room?.membershipId?{roomId:room.id,membershipId:room.membershipId}:undefined,
    lastApplied:undefined,queued,context:undefined,submitting:undefined,attemptId:undefined,foreground,tier:undefined,tierCheckpoint:undefined,
    warnings:undefined,blocked:undefined,error:undefined,unknownAt:undefined,failedAt:undefined,catalogMiss:undefined});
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
      choice.state=choice.error?'failed':'pending';choice.at=Date.now();delete choice.authorization;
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
  if(changed){

    let written:number|undefined;
    for(const item of [state.choice,state.carry,state.inFlight?.choice]){
      if(!item||item.firstSeenAt&&item.at)continue;
      written??=store.readSnapshot(db=>statement(db,'SELECT updated_at FROM settings WHERE key=?').get(key)?.updated_at as number)??Date.now();
      item.firstSeenAt??=written;item.at??=written;
    }
    store.setSetting(key,state);
  }
}

interface WindowLease {
  pairId:string;membershipId?:string|null;sessionId:string;cooperationKind?:string;
  profileBefore?:{serial:number};
  adopted?:unknown;endpoint?:Endpoint;detached?:{since:number};foreignSince?:number;
  assertedAt?:number;resumeRevoked?:true;foreignConfirmed?:true;archivedConflict?:true;
  agy?:{release?:true;releaseVersion?:number};wait?:{token?:string};
}


const transferGuards=new WeakMap<Store,Map<string|undefined,()=>void>>();
export function windowTransferGuard(store:Store,id?:string):()=>void{
  const guards=transferGuards.get(store)??new Map<string|undefined,()=>void>();
  const previous=guards.get(id);
  if(previous)return previous;
  transferGuards.set(store,guards);
  const check=()=>{
    if(guards.get(id)!==check)throw new BridgeError('session_changed','Gemini 的原转交请求已撤销，保留后台归属。');
  };
  guards.set(id,check);return check;
}


export function revokeWindowTransfer(store:Store,id:string,lease=record<WindowLease>(store,'takeover:'+id)){
  const guards=transferGuards.get(store);
  if(guards?.has(id))store.afterCommit('revoke_window_transfer',()=>guards.delete(id));
  if(!lease?.agy)return;
  const {agy}=lease;
  store.setSetting('takeover:'+id,{...lease,agy:{...agy,release:undefined,releaseVersion:(agy.releaseVersion??0)+1},
    wait:agy.release?undefined:lease.wait});
}


export function revokePendingAgyTransfers(store:Store):void{
  store.transaction(()=>{
    for(const key of store.settingKeys('takeover')){
      const lease=record<WindowLease>(store,key);
      if(lease?.agy?.release)revokeWindowTransfer(store,key.slice('takeover:'.length),lease);
    }
    store.afterCommit('revoke_agy_transfers',()=>transferGuards.get(store)?.clear());
  },true);
}

export function windowHoldsAcquisition(store:Store,id:string,switching:boolean,lease=store.setting<WindowLease>('takeover:'+id)):boolean{
  if(!lease)return false;
  if(!switching)return true;
  const peer=store.peer(id),room=store.cooperationFor(id);
  const hosting=store.setting<{memberId:string;pairId:string;membershipId?:string|null;sessionId:string;released?:boolean}>('hosting:'+id);
  return !(peer.host==='codex'&&peer.owner==='user'&&peer.sessionId===lease.sessionId&&room&&
    hosting?.released&&hosting.memberId===id&&hosting.sessionId===peer.sessionId&&hosting.pairId===room.id&&
    (hosting.membershipId===undefined||hosting.membershipId===room.membershipId));
}


export function checkPermissionRegistration(store:Store,peer:Peer,input:RegisterInput,binding?:SessionBinding):void{
  const pending=peer.host==='codex'&&pendingPermission(store,peer.id);
  if(!pending)return;
  if(binding?.active&&binding.peerId===peer.id&&binding.sessionId===input.sessionId&&peer.sessionId===input.sessionId)return;
  const ep=input.endpoint,native=ep.native??ep,writer=pending.inFlight?.intent?.writer;
  const originalWriter=peer.owner==='nxbridge'&&writer&&writer.runtimeId===ep.runtimeId&&writer.pid===native.pid&&writer.procStart===native.procStart;
  if(peer.sessionId===input.sessionId&&ep.mode==='app-server'&&native.pid&&native.procStart&&
    store.endpoints(peer.id).some(old=>{
      const owner=old.native??old;
      return (old.active||originalWriter)&&old.mode===ep.mode&&old.runtimeId===ep.runtimeId&&old.address===ep.address&&
        owner.pid===native.pid&&owner.procStart===native.procStart&&owner.generationFormat===native.generationFormat;
    }))return;
  throw new BridgeError('restore_unconfirmed','原权限写入尚待核验，未更换会话窗口。');
}


export function renewAdoptedWindow(store:Store,peer:Peer,endpoint:Endpoint):void{
  const key='takeover:'+peer.id,lease=store.setting<WindowLease>(key);
  if(!lease?.adopted||peer.sessionId!==lease.sessionId||!windowHoldsAcquisition(store,peer.id,true,lease))return;
  const original=lease.endpoint,issued=original?.native??original,native=endpoint.native??endpoint;
  if(!original||peer.owner!=='user'||original.mode!==endpoint.mode||
    !original.pid||!original.procStart||original.pid!==endpoint.pid||original.procStart!==endpoint.procStart||
    issued?.pid!==native.pid||issued?.procStart!==native.procStart||issued?.generationFormat!==native.generationFormat||
    original.daemon?.address!==endpoint.daemon?.address||!!original.pendingContext!==!!endpoint.pendingContext||
    original.runtimeId!==endpoint.runtimeId||original.bindingEpoch!==endpoint.bindingEpoch||
    (!original.bindingEpoch||original.epoch===endpoint.epoch)&&original.address!==endpoint.address)
    throw new BridgeError('foreground_active','临时接管仍属于原窗口，未更换成员绑定。');
  if(original.epoch===endpoint.epoch)return;
  store.setSetting(key,{...lease,endpoint});
  if(lease.membershipId)store.rooms.recordClosedGeneration(lease.membershipId,peer.id,original.epoch);
}


export function revokeAgyTurn(store:Store,id:string,membershipId?:string|null){
  const key='agyForegroundTurn:'+id,turn=record<{id:string;membershipId:string|null;ended?:string}>(store,key);
  if(!turn?.id||membershipId!==undefined&&membershipId===turn.membershipId)return;
  if(turn.ended&&membershipId!==undefined)return store.deleteSetting(key);
  store.setSetting(key,{...turn,id:randomUUID(),membershipId:membershipId===undefined?turn.membershipId:membershipId,wait:undefined,
    ...(membershipId!==undefined&&turn.membershipId?{anchor:undefined,root:undefined}:{})});
}


export function reconcileMembershipEffects(store:Store,peerId:string):void{
  const room=store.cooperationFor(peerId);
  revokeAgyTurn(store,peerId,room?.membershipId??null);
  const legacyCurrent:LegacyCurrent=(key,at,roomId)=>{
    const writtenAt=at??store.readSnapshot(db=>statement(db,'SELECT updated_at FROM settings WHERE key=?').get(key)?.updated_at as number|undefined);
    return store.rooms.legacyMembershipCurrent(peerId,room,writtenAt,roomId);
  };
  const matches=(key:string,value:{pairId:string;membershipId?:string|null;at?:number})=>room?.id===value.pairId&&
    (value.membershipId===undefined?room?.kind==='pair'||room?.legacyMember===true||legacyCurrent(key,value.at,value.pairId):value.membershipId===room?.membershipId);
  const leaseKey='takeover:'+peerId;
  let lease=record<WindowLease>(store,leaseKey);

  if(lease&&!room&&!lease.detached&&!lease.archivedConflict&&typeof lease.pairId==='string'){
    const previous=typeof lease.membershipId==='string'?store.rooms.originalMember(lease.membershipId):undefined;
    const left=previous?.leftAt??store.rooms.room(lease.pairId)?.archivedAt??Date.now();
    lease={...lease,detached:{since:Math.max(left,lease.foreignSince??0)},foreignConfirmed:undefined,
      resumeRevoked:lease.assertedAt!==undefined?true:lease.resumeRevoked,
      wait:lease.wait&&{...lease.wait,token:undefined}};
    store.setSetting(leaseKey,lease);
  }
  if(lease?.agy&&(!matches(leaseKey,lease)||lease.cooperationKind&&lease.cooperationKind!==room?.kind||
      room?.paused||store.getPeer(peerId)?.enabled===false||store.getPeer(peerId)?.state==='paused'))
    revokeWindowTransfer(store,peerId,lease);

  for(const prefix of ['codexRecycleCandidate:','codexRecycleDeliveredTurn:']){
    const key=prefix+peerId,value=record<{pairId:string;membershipId?:string|null;groupKind?:string}>(store,key);
    if(value&&(!matches(key,value)||(value.groupKind??'pair')!==room?.kind))store.deleteSetting(key);
  }
  const recoveryKey='managedRecovery:'+peerId,recovery=record<RecoveryRecord>(store,recoveryKey);
  if(recovery?.version===1&&Array.isArray(recovery.attempts)){
    const kind=recovery.groupKind??(recovery.recycle?'pair':undefined);
    const detach=!recovery.detached&&recovery.state!=='closed'&&
      (!matches(recoveryKey,recovery)||kind&&kind!==room?.kind);

    const staleForm=(recovery.detached||recovery.state==='closed')&&
      (recovery.claudeStop&&recovery.claudeStop!=='submitted'||recovery.claudeStopRequest!==undefined||
        recovery.claudeStopExpiresAt!==undefined||recovery.claudeStopRetryUntil!==undefined);
    if(detach||staleForm){
      if(detach)recovery.detached=true;
      if(recovery.claudeStop!=='submitted')delete recovery.claudeStop;
      delete recovery.claudeStopExpiresAt;delete recovery.claudeStopRetryUntil;delete recovery.claudeStopRequest;
      if(!recoveryCustody(recovery))recovery.state='closed';
      store.setSetting(recoveryKey,recovery);
    }
  }
  const conflictKey='managedSessionConflict:'+peerId;
  const conflict=record<{pairId?:string;membershipId?:string|null}>(store,conflictKey);
  if(conflict?.pairId&&!matches(conflictKey,{...conflict,pairId:conflict.pairId}))store.deleteSetting(conflictKey);
  const inputKey='codexInput:'+peerId;
  const input=record<{group?:string;kind?:string;membershipId?:string|null;scope:string;reconnect?:string;wait?:unknown}>(store,inputKey);
  if(input&&(input.group!==room?.id||input.kind!==room?.kind||input.membershipId!==room?.membershipId)){

    const upgrade=room?.kind==='room'&&room.legacyMember&&input.kind==='pair'&&
      input.group===room.id&&input.membershipId===room.membershipId&&!input.wait;
    const scope=upgrade&&promotedCodexInputScope(input.scope,room,peerId);
    if(scope)store.setSetting(inputKey,{...input,kind:'room',scope,
      reconnect:input.reconnect&&promotedCodexInputScope(input.reconnect,room,peerId)});
    else store.deleteSetting(inputKey);
  }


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
  revokeProfile(store,peerId,room,legacyCurrent,lease);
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
