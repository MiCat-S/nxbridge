import {partnerOf,type Endpoint,type Pair,type Peer,type SessionBinding} from '../types.js';
import type {CooperationMembership} from '../shared/room-model.js';
import type {Store} from './store.js';


export interface EffectStorage {
  getPeer?(id:string):Peer|undefined;
  rooms?:Pick<Store['rooms'],'originalMember'|'legacyMembershipCurrent'>;
  cooperationFor?(id:string):CooperationMembership|undefined;
  pairFor?(id:string):Pair|undefined;
  activeEndpoints?(id:string):Endpoint[];
  bindings?:Pick<Store['bindings'],'current'>&Partial<Pick<Store['bindings'],'continuesSession'>>;
}
export interface EffectScope {subjectId:string;subject:string;recipient:string;sessionOnly?:true;subjectSessionOnly?:true;recipientMembershipOnly?:true}

export type DeliveryScope=(EffectScope|{recipient:string})&{recipientRevision?:string;subjectRevision?:string};
export type EffectStatus='ready'|'blocked'|'cancelled';
export const sameEffect=(a:EffectScope|undefined,b:EffectScope|undefined,bindings?:EffectStorage['bindings'])=>
  !!a&&!!b&&a.recipient===b.recipient&&(a.subject===b.subject||
    a.subjectId===b.subjectId&&!!(b.sessionOnly||b.subjectSessionOnly)&&reconnectedSubject(a,b.subject,bindings)!=='cancelled');


export function selectActiveEndpoint(active:Endpoint[],foreground:boolean):Endpoint|undefined|null{
  const direct=active.filter(e=>foreground?e.mode!=='app-server':e.mode!=='embedded');
  const candidates=foreground||direct.length?direct:active;
  return candidates.length>1?null:candidates[0];
}
export function effectEndpoint(storage:EffectStorage,peer:Peer,binding:SessionBinding|undefined){
  return selectActiveEndpoint(storage.activeEndpoints?.(peer.id)??[],!!binding&&peer.owner==='user');
}


export function memberStamp(peer:Peer,room:CooperationMembership|undefined,binding:SessionBinding|undefined,endpoint:Endpoint|undefined):string{
  const native=endpoint?.native??endpoint;
  return JSON.stringify([room?.kind,room?.id,room?.membershipId,peer.id,peer.sessionId,binding?.key,binding?.epoch,
    endpoint?.epoch,endpoint?.bindingEpoch,endpoint?.runtimeId,native?.pid,native?.procStart]);
}


export function codexWindowScope(store:Store,peer:Peer,endpoint:Endpoint,bootId:string|undefined):string{
  const native=endpoint.native??endpoint;
  const lease=store.setting<{id:string}>('takeover:'+peer.id);
  return JSON.stringify([memberStamp(peer,store.cooperationFor(peer.id),store.bindings.current(peer.id),endpoint),
    peer.owner,endpoint.mode,endpoint.address,endpoint.daemon?.address,endpoint.deliveryRevision,endpoint.configHome,
    endpoint.pid,endpoint.procStart,native.generationFormat,bootId,lease?.id,store.rawSetting('memberHookBoundary:'+peer.id)]);
}


export function promotedCodexInputScope(scope:string,room:CooperationMembership,peerId:string):string|undefined{
  try{
    const parts=JSON.parse(scope);
    if(!Array.isArray(parts)||parts[1]!=='user'||parts[2]!=='app-server'||parts[4]!==null)return;
    const member=JSON.parse(parts[0]);
    if(!Array.isArray(member)||member[0]!=='pair'||member[1]!==room.id||member[2]!==room.membershipId||member[3]!==peerId)return;
    member[0]='room';
    parts[0]=JSON.stringify(member);
    return JSON.stringify(parts);
  }catch{return;}
}


export function sameSessionCredit(a:EffectScope,b:EffectScope):boolean{
  const matches=(left:string,right:string)=>{
    const x:unknown=JSON.parse(left),y:unknown=JSON.parse(right);
    return Array.isArray(x)&&Array.isArray(y)&&typeof x[4]==='string'&&x[4].length>0&&
      x.slice(0,5).every((field,index)=>field===y[index]);
  };
  try{return a.subjectId===b.subjectId&&matches(a.subject,b.subject)&&matches(a.recipient,b.recipient);}
  catch{return false;}
}


function reconnectedSubject(effect:EffectScope,current:string,bindings:EffectStorage['bindings']):EffectStatus{
  if(!(effect.sessionOnly||effect.subjectSessionOnly)||!bindings?.continuesSession)return'cancelled';
  let previous,now;
  try{previous=JSON.parse(effect.subject);now=JSON.parse(current);}catch{return'cancelled';}
  if(!Array.isArray(previous)||!Array.isArray(now))return'cancelled';
  const [,,,peerId,sessionId,key,epoch]=previous,next=now[6];
  if(peerId!==effect.subjectId||typeof sessionId!=='string'||typeof key!=='string'||typeof epoch!=='string'||
    next!==null&&typeof next!=='string')return'cancelled';
  previous[5]=now[5];previous[6]=next;
  if(JSON.stringify(previous)!==current||!bindings.continuesSession(peerId,sessionId,epoch,next))return'cancelled';

  return next===null?'blocked':'ready';
}


export function effectReader(storage:EffectStorage,group:string,recipientId:string){
  const members=new Map<string,{stamp:string;blocked:boolean;room:CooperationMembership;connected:boolean;revision?:string}>();
  function member(id:string,sessionOnly=false){
    const key=sessionOnly?'session:'+id:id;
    const cached=members.get(key);if(cached)return cached;
    const peer=storage.getPeer?.(id),room=storage.cooperationFor?.(id);
    if(!peer||room?.id!==group)return;
    const binding=storage.bindings?.current(id);
    const endpoint=sessionOnly?undefined:effectEndpoint(storage,peer,binding);
    if(endpoint===null)return;
    const root=peer.rootPeerId?storage.getPeer?.(peer.rootPeerId):peer;
    const value={room,stamp:memberStamp(peer,room,binding,endpoint),connected:!!endpoint,revision:endpoint?.deliveryRevision,
      blocked:room.paused||peer.enabled===false||!root||root.enabled===false||
      !!binding?.transitioning||!!endpoint?.pendingContext};
    members.set(key,value);return value;
  }

  function recipientStamp(recipient:{room:CooperationMembership;stamp:string},membershipOnly?:boolean){
    const {room,stamp}=recipient;
    return membershipOnly?JSON.stringify([room.kind,room.id,room.membershipId,recipientId]):stamp;
  }
  function capture(subjectId?:string,scope?:'session'|'subjectSession'|'pairResult'):EffectScope|undefined{
    const sessionOnly=scope==='session'||scope==='pairResult';
    const recipient=member(recipientId,sessionOnly);if(!recipient)return;
    if(recipient.room.kind==='pair'){
      const pair=storage.pairFor?.(recipientId);if(pair?.id!==group)return;
      subjectId=partnerOf(pair,recipientId);
    }
    subjectId??=recipientId;
    const subject=member(subjectId,sessionOnly||scope==='subjectSession');
    const recipientMembershipOnly=scope==='pairResult'&&recipient.room.kind==='pair';
    if(subject)return{subjectId,subject:subject.stamp,recipient:recipientStamp(recipient,recipientMembershipOnly),
      ...(sessionOnly?{sessionOnly:true}:scope==='subjectSession'?{subjectSessionOnly:true}:{}),...(recipientMembershipOnly?{recipientMembershipOnly:true}:{})};
  }
  function status(effect:EffectScope|undefined):EffectStatus{
    if(!effect)return'cancelled';
    const recipient=member(recipientId,effect.sessionOnly),subject=member(effect.subjectId,effect.sessionOnly||effect.subjectSessionOnly);
    if(!recipient||!subject||effect.recipient!==recipientStamp(recipient,effect.recipientMembershipOnly))return'cancelled';
    if(effect.subject!==subject.stamp){
      if(effect.subjectId===recipientId)return'cancelled';
      const result=reconnectedSubject(effect,subject.stamp,storage.bindings);
      if(result!=='ready')return result;
    }
    return recipient.blocked||subject.blocked?'blocked':'ready';
  }
  function delivery(subjectId:string|null):DeliveryScope|undefined{
    const recipient=member(recipientId);
    if(!recipient?.connected)return;
    const proof={recipient:recipient.stamp,recipientRevision:recipient.revision};
    if(!subjectId)return proof;
    const subject=member(subjectId);
    return subject?.connected?{...proof,subjectId,subject:subject.stamp,subjectRevision:subject.revision}:proof;
  }
  function deliveryStatus(proof:DeliveryScope&EffectScope):EffectStatus{
    const recipient=member(recipientId),subject=member(proof.subjectId);
    if(!recipient?.connected||!subject?.connected||proof.recipientRevision!==recipient.revision||proof.subjectRevision!==subject.revision)return'cancelled';
    return status(proof);
  }
  return{capture,status,delivery,deliveryStatus};
}

export function currentMemberStamp(storage:EffectStorage,peer:Peer,room:CooperationMembership|undefined,binding:SessionBinding|undefined){
  const endpoint=effectEndpoint(storage,peer,binding);
  return endpoint===null?null:memberStamp(peer,room,binding,endpoint);
}


export function runtimeStamp(stamp:string,revision?:string):string{
  return revision?JSON.stringify([stamp,revision]):stamp;
}
export function runtimeTarget(store:Store,id:string){
  const peer=store.getPeer(id),member=store.cooperationFor(id);
  if(!peer||!member)return;
  const binding=store.bindings.current(id),endpoint=effectEndpoint(store,peer,binding);
  if(!endpoint?.active)return;
  const stamp=memberStamp(peer,member,binding,endpoint);
  return{peer,member,binding,endpoint,scope:runtimeStamp(stamp,endpoint.deliveryRevision),
    changing:!!binding?.transitioning||!!endpoint.pendingContext||endpoint.bindingEpoch!==binding?.epoch||
      !!binding&&binding.sessionId!==peer.sessionId};
}
interface RuntimeRow {scope:string;closed?:boolean;successAt?:number}
export const runtimeStable=(value:RuntimeRow,now:number)=>value.successAt!==undefined&&now-value.successAt>=30000;


export function reconcileRuntimeIncident(store:Store,id:string,now=Date.now()){
  const key='runtimeIncident:'+id,raw=store.rawSetting(key);
  if(!raw||raw==='null')return;
  let row:RuntimeRow;
  try{row=JSON.parse(raw);}catch{return;}
  const target=runtimeTarget(store,id);
  if(row.closed||!row.scope||row.scope!==target?.scope||runtimeStable(row,now)){store.deleteSetting(key);return;}
  if(row.successAt!==undefined&&row.successAt>now)store.setSetting(key,{...row,successAt:now});
  return target;
}

export function functionalDeliveryAt(store:Store,peerId:string,senderId?:string):number|undefined{
  const mark=store.setting<DeliveryScope>('functionalDeliveryScope:'+peerId);
  if(!mark||!('subjectId'in mark)||senderId&&mark.subjectId!==senderId)return;
  const member=store.cooperationFor(peerId);
  if(member&&effectReader(store,member.id,peerId).deliveryStatus(mark)!=='cancelled')
    return store.setting<number>('functionalDelivery:'+peerId);
}


export function reconcileHealthMembership(store:Store,peerId:string):void{
  reconcileRuntimeIncident(store,peerId);
  const member=store.cooperationFor(peerId);
  function drop(prefix:string,keep?:(record:{activePairId?:string;scope?:string})=>boolean){
    const key=prefix+':'+peerId,raw=store.rawSetting(key);
    if(!raw||raw==='null')return;

    let value;
    try{value=JSON.parse(raw);}catch{return;}
    if(value&&!keep?.(value))store.setSetting(key,null);
  }
  drop('pairIssues',record=>member?.kind==='pair'&&!!record.scope&&
    record.scope===JSON.stringify(effectReader(store,member.id,peerId).capture()));
  if(member)drop('pairLoss');
  drop('pairChange',record=>member?.kind!=='room'&&member?.id===record.activePairId);
  if(!member)drop('groupHealthFacts');
}
