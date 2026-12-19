import type {Store} from '../../storage/store.js';
import {effectReader,type DeliveryScope} from '../../storage/effect-scope.js';
import type {Endpoint,Message,Peer,PermissionClass} from '../../types.js';
import type {RoomDelivery} from '../../shared/room-model.js';
import type {CodexClaim} from '../../hosts/codex/codex-direct.js';
import type {CodexContextReceipt} from '../../hosts/codex/adapter.js';
import type {AgyTranscriptBatchKind} from '../../hosts/agy/hook-bundle.js';
import type {RoomReceiptToken} from '../../hosts/host-contract.js';
import type {SampledRoomHookFrame} from '../../hosts/codex/codex-turn-evidence.js';
import {DeliveryError} from '../../shared/errors.js';
import {SHORT_MESSAGE_ID_MIN} from '../../shared/message-ids.js';
import {memberEnabled} from '../member-control.js';

export type Attempt={id:string;claim:CodexClaim;effect?:DeliveryScope};
export interface BatchReceipt {
  id:string;epoch:string;sessionId:string;transport:'codex'|'claude'|'agy';claims:Attempt[];notices?:string[];observedNotices?:string[];
  noticeAttempts?:Record<string,string>;
  bindingEpoch?:string;
  claudePickup?:true;

  claudeEnvelope?:{boundary?:string};

  claudeInbox?:{permission:PermissionClass;senderBoundary?:string;recipientBoundary?:string;passive?:string[]};
  hook?:CodexHookBatch;
  agyKind?:AgyTranscriptBatchKind;
  agyStep?:number;

  agyPromptId?:string;
}
export type CodexHookBoundary={turnId:string;toolUseId:string;carrier:'mcp'|'command'};
export interface CodexHookBatch extends CodexHookBoundary {fingerprint:string;observed?:true}
export interface RoomBatchTarget {
  membershipId:string;sessionId:string;epoch:string;transport:BatchReceipt['transport'];bindingEpoch?:string;agyKind?:AgyTranscriptBatchKind;
  noticeAttempts?:Record<string,string>;
  agyStep?:number;
  agyPromptId?:string;
  claudePickup?:true;
  claudeEnvelope?:BatchReceipt['claudeEnvelope'];
  claudeInbox?:BatchReceipt['claudeInbox'];
}
export type NativeRoomReceipt=Pick<CodexContextReceipt,'messageId'|'roomReceipt'>&Partial<Pick<CodexContextReceipt,'turnId'|'itemId'>>;
export interface NativeRoomContext {
  sessionId:string;epoch?:string;durable?:boolean;wholeBatch?:boolean;strictBatch?:true;messageIds?:readonly string[];

  currentTask?:true;
  nativeAppend?:true;
  hookFrame?:Pick<SampledRoomHookFrame,'fingerprint'|'carrier'|'roomId'>;
  agyKind?:AgyTranscriptBatchKind;
  stage?:'runtimeQueued'|'held'|'refused';
  approvalRequired?:true;
}
export const closeClaim=()=>new DeliveryError('room_claim_changed','房间收件记录已改变，未提交原文。');
export const sameAttempt=(copy:RoomDelivery,claim:CodexClaim)=>copy.attempts===claim.attempts&&copy.epoch===claim.epoch;
export const batchKey=(anchor:string)=>'roomBatch:'+anchor;
const receiptIndexKey=(tokenId:string)=>'roomReceipt:'+tokenId;
interface RoomReceiptIndex {anchor:string;membershipId:string}
export const roomReceiptIndex=(store:Store,id:string)=>store.setting<RoomReceiptIndex>(receiptIndexKey(id));


export const matchesOrderedIds=(claims:readonly Attempt[],ids:readonly string[])=>
  ids.length===claims.length&&ids.every((id,index)=>{
    const expected=claims[index]!.id;
    return id===expected||id.length>=SHORT_MESSAGE_ID_MIN&&expected.startsWith(id)&&
      !claims.some((other,i)=>i!==index&&other.id.startsWith(id));
  });


export function roomReceiptMembership(store:Store,token:RoomReceiptToken):string|undefined{
  const entry=roomReceiptIndex(store,token.id);
  if(entry?.anchor===token.anchor)return entry.membershipId;
}


export function resolveRoomReceiptByToken(store:Store,tokenId:string,membershipId:string|undefined,append?:{peer:Peer;endpoint:Endpoint}):RoomReceiptToken|undefined{
  const entry=roomReceiptIndex(store,tokenId);
  if(!entry?.membershipId||typeof entry.anchor!=='string'||!entry.anchor)return;
  const token={id:tokenId,anchor:entry.anchor};
  if(entry.membershipId===membershipId)return token;

  if(!append)return;
  const {peer,endpoint}=append,current=store.getPeer(peer.id),active=store.cooperationFor(peer.id);
  if(!current||current.host!=='claude'||current.sessionId!==peer.sessionId||!current.sessionId||!memberEnabled(store,current)||
    (active?.kind==='room'?active.membershipId:undefined)!==membershipId||endpoint.peerId!==peer.id||!endpoint.bindingEpoch||
    receiptEndpoint(store,current,endpoint.epoch)?.bindingEpoch!==endpoint.bindingEpoch)return;
  const original=store.rooms.delivery({messageId:entry.anchor,membershipId:entry.membershipId});
  if(original?.peerId!==peer.id)return;
  const batch=readVerifiedRoomBatch(store,{membershipId:entry.membershipId,transport:'claude',
    sessionId:current.sessionId,epoch:endpoint.epoch,bindingEpoch:endpoint.bindingEpoch},token);
  if(batch?.claims.length)return token;
}

export function saveRoomBatch(store:Store,target:RoomBatchTarget,token:RoomReceiptToken,claims:readonly Attempt[],notices:readonly string[]=[],hook?:CodexHookBatch):Attempt[]{
  const key=batchKey(token.anchor),saved=store.setting<Record<string,BatchReceipt>>(key)??{};
  const previousId=saved[target.membershipId]?.id;
  if(previousId&&previousId!==token.id)store.deleteSetting(receiptIndexKey(previousId));

  let reader:ReturnType<typeof effectReader>|undefined;
  const issued=claims.map(item=>{
    const source=store.rooms.claimParticipants(item.id,target.membershipId);
    if(!source)return item;
    reader??=effectReader(store,source.roomId,source.peerId);
    const effect=reader.delivery(source.senderId);
    return effect?{...item,effect}:item;
  });
  saved[target.membershipId]={id:token.id,epoch:target.epoch,sessionId:target.sessionId,transport:target.transport,claims:issued,
    ...(notices.length&&target.noticeAttempts?{noticeAttempts:target.noticeAttempts}:{}),
    ...(target.bindingEpoch?{bindingEpoch:target.bindingEpoch}:{}),...(target.claudePickup?{claudePickup:true}:{}),
    ...(target.claudeEnvelope?{claudeEnvelope:target.claudeEnvelope}:{}),
    ...(target.claudeInbox?{claudeInbox:target.claudeInbox}:{}),
    ...(target.agyStep!==undefined?{agyStep:target.agyStep}:{}),
    ...(target.agyPromptId?{agyPromptId:target.agyPromptId}:{}),
    ...(target.agyKind&&target.agyKind!=='midturn'?{agyKind:target.agyKind}:{}),...(notices.length?{notices:[...notices]}:{}),...(hook?{hook}:{})};
  store.setSetting(key,saved);
  if(target.transport==='claude')store.setSetting(receiptIndexKey(token.id),{anchor:token.anchor,membershipId:target.membershipId} satisfies RoomReceiptIndex);
  return issued;
}


export function withdrawRoomBatch(store:Store,membershipId:string,token:RoomReceiptToken,reason?:{evidence?:string;error?:string}):boolean{
  const key=batchKey(token.anchor),saved=store.setting<Record<string,BatchReceipt>>(key);
  const batch=saved?.[membershipId];
  if(!saved||!batch||batch.id!==token.id)return false;


  const now=Date.now();
  if(batch.claims.length)store.rooms.expireClosedClaims(membershipId,now);


  const claims=batch.claims.flatMap(({id,claim})=>{
    const copy=store.rooms.delivery({messageId:id,membershipId});
    return copy&&sameAttempt(copy,claim)?[copy]:[];
  });
  if(claims.some(copy=>['unknown','runtimeQueued','held','refused'].includes(copy.state))){
    for(const copy of claims)if(copy.state==='sending')store.rooms.transition(copy,'unknown',{expected:copy});
    return false;
  }


  for(const copy of claims)if(copy.state==='sending'&&store.rooms.closedDeadline(copy.messageId,copy.membershipId)!==undefined)
    store.rooms.transition(copy,'accepted',{...reason,expected:copy,now});
  delete saved[membershipId];
  if(Object.keys(saved).length)store.setSetting(key,saved);
  else store.deleteSetting(key);
  if(batch.transport==='claude')store.deleteSetting(receiptIndexKey(batch.id));
  return true;
}

export function claimRoomBatch(
  store:Store,
  target:RoomBatchTarget,
  deliveries:readonly RoomDelivery[],
  token:RoomReceiptToken,
  notices:readonly string[]=[],
  guard?:()=>boolean,
  hook?:CodexHookBatch,
):Attempt[]{
  return store.transaction(()=>{
    if(guard&&!guard())throw closeClaim();
    const claims=deliveries.map(delivery=>{
      if(delivery.membershipId!==target.membershipId||!store.rooms.claim(delivery,target.epoch,delivery.attempts))throw closeClaim();
      return{id:delivery.messageId,claim:{attempts:delivery.attempts+1,epoch:target.epoch}};
    });
    return saveRoomBatch(store,target,token,claims,notices,hook);
  });
}

function issuedBatch(store:Store,target:Omit<RoomBatchTarget,'epoch'>&{epoch?:string},token:RoomReceiptToken,history?:boolean){
  const key=batchKey(token.anchor),saved=store.setting<Record<string,BatchReceipt>>(key),batch=saved?.[target.membershipId];
  if(!saved||!batch||batch.id!==token.id||batch.sessionId!==target.sessionId||batch.transport!==target.transport||
    token.anchor!==(batch.claims[0]?.id??batch.notices?.[0]))return;
  if(target.transport==='agy'&&(batch.agyKind??'midturn')!==target.agyKind)return;

  if((!history||target.transport==='claude')&&(batch.epoch!==target.epoch||batch.bindingEpoch!==target.bindingEpoch))return;
  return{key,saved,batch};
}


function matchesBatchIds(batch:BatchReceipt,ids:readonly string[]){
  if(batch.transport!=='agy'||batch.claims.length)return matchesOrderedIds(batch.claims,ids);
  return ids.length>0&&ids.length===batch.notices?.length&&ids.every((id,index)=>id===batch.notices![index]);
}

export function readVerifiedRoomBatch(
  store:Store,target:RoomBatchTarget,token:RoomReceiptToken,options:{durable?:boolean;orderedIds?:readonly string[]}={},
):BatchReceipt|undefined{
  const issued=issuedBatch(store,target,token,options.durable);
  if(issued&&(!options.orderedIds||matchesBatchIds(issued.batch,options.orderedIds)))return issued.batch;
}

function receiptScope(batch:BatchReceipt,roomId:string,token:RoomReceiptToken,receipt:NativeRoomReceipt,context:NativeRoomContext){
  const {messageIds:ids,hookFrame:frame}=context,hook=batch.hook;

  if(hook||frame){
    if(hook&&(!hook.observed||context.currentTask)&&frame&&context.durable&&!context.stage&&receipt.messageId===token.anchor&&
      batch.transport==='codex'&&frame.roomId===roomId&&frame.carrier===hook.carrier&&
      frame.fingerprint===hook.fingerprint&&receipt.turnId===hook.turnId&&ids?.length===batch.claims.length&&
      batch.claims.every((claim,index)=>claim.id===ids[index]))return 'hook';
    return;
  }
  if(batch.transport==='codex'&&!context.strictBatch)return 'single';
  if(receipt.messageId!==token.anchor||batch.transport==='agy'&&!context.strictBatch)return;
  const ordered=ids&&(batch.claims.length||batch.transport==='agy'?matchesBatchIds(batch,ids):ids.length===1&&ids[0]===token.anchor);
  if(context.strictBatch&&!ordered)return;
  if(batch.transport==='codex')return 'single';

  return context.wholeBatch&&(ordered||!ids&&batch.claims.length<=1)?'whole':'single';
}

function receiptEndpoint(store:Store,peer:Peer,epoch:string|undefined){
  const active=store.endpoint(peer.id);
  if(!active||active.epoch!==epoch||active.pendingContext)return;
  const binding=store.bindings.current(peer.id);
  if(binding?.transitioning||binding&&binding.sessionId!==peer.sessionId||binding?.epoch!==active.bindingEpoch)return;
  return active;
}

export function verifiedNativeReceipt(store:Store,peer:Peer,roomId:string,membershipId:string,receipt:NativeRoomReceipt,context:NativeRoomContext){
  const token=receipt.roomReceipt,append=peer.host==='claude'&&context.nativeAppend&&!context.durable;
  if(!token||!peer.sessionId||peer.sessionId!==context.sessionId||
    (context.stage?context.durable||peer.host!=='claude':!receipt.itemId||!receipt.turnId&&!append))return;
  const history=context.durable&&!context.currentTask&&peer.host!=='claude';
  const active=history?undefined:receiptEndpoint(store,peer,context.epoch);
  if(!history&&!active)return;
  const issued=issuedBatch(store,{membershipId,sessionId:peer.sessionId,transport:peer.host,epoch:context.epoch,
    bindingEpoch:active?.bindingEpoch,agyKind:context.agyKind},token,history);
  if(!issued)return;
  const {batch}=issued,scope=receiptScope(batch,roomId,token,receipt,context);
  if(!scope)return;

  if(context.stage==='held'&&batch.claudeEnvelope)return;
  const claims=scope==='single'?batch.claims.filter(entry=>entry.id===receipt.messageId):batch.claims;
  const notices=scope==='single'?(batch.notices??[]).filter(id=>id===receipt.messageId):batch.notices??[];
  if(claims.length||notices.length)return{...issued,claims,notices,sampledHook:scope==='hook'};
}


export interface PinnedCodexClaim extends Attempt {membershipId:string;token:RoomReceiptToken}


export function observeDetachedReceipt(store:Store,peer:Peer,receipt:NativeRoomReceipt,context:NativeRoomContext,evidence:string,
  origin?:PinnedCodexClaim,observedNotice?:(roomId:string,id:string,attemptId:string)=>void):void{
  const token=receipt.roomReceipt;
  if(!token||context.stage||context.hookFrame)return;
  if(origin&&(peer.host!=='codex'||!context.durable||context.currentTask||receipt.messageId!==origin.id||
    token.id!==origin.token.id||token.anchor!==origin.token.anchor))return;

  if(peer.host!=='codex'&&(!context.wholeBatch||!context.messageIds?.length))return;
  const appendMember=peer.host==='claude'&&context.nativeAppend&&!context.durable?roomReceiptMembership(store,token):undefined;
  const membershipId=origin?.membershipId??appendMember??Object.entries(store.setting<Record<string,BatchReceipt>>(batchKey(token.anchor))??{})
    .find(([,batch])=>batch?.id===token.id)?.[0];
  if(!membershipId)return;
  const original=store.rooms.delivery({messageId:token.anchor,membershipId});
  const owner=original??(observedNotice&&!origin?store.rooms.originalMember(membershipId):undefined);
  if(owner?.peerId!==peer.id||store.rooms.membership(owner.roomId,peer.id)?.id===membershipId)return;
  const checked=verifiedNativeReceipt(store,peer,owner.roomId,membershipId,receipt,
    peer.host==='claude'?{...context,strictBatch:true}:context);
  if(!checked)return;
  const {batch}=checked;

  const append=!!batch.bindingEpoch&&appendMember===membershipId;
  const candidates=checked.claims.filter(({id,claim})=>{
    const copy=id===token.anchor?original:store.rooms.delivery({messageId:id,membershipId});
    if(origin&&(!copy||!sameAttempt(copy,origin.claim)))return false;
    const pinnedCodex=origin&&copy?.state==='unknown';
    return copy?.eligibility==='ready'&&claim.epoch===batch.epoch&&sameAttempt(copy,claim)&&
      (pinnedCodex||copy.state==='held'||copy.state==='runtimeQueued'||append&&(copy.state==='unknown'||copy.state==='refused'));
  });
  const notices=observedNotice&&!origin?checked.notices.filter(id=>batch.noticeAttempts?.[id]&&!batch.observedNotices?.includes(id)):[];
  if(candidates.length||notices.length)store.transaction(()=>{
    for(const {id,claim} of candidates)store.rooms.transition({messageId:id,membershipId},'contextObserved',{expected:claim,evidence});
    if(notices.length){
      for(const id of notices)observedNotice!(owner.roomId,id,batch.noticeAttempts![id]!);
      batch.observedNotices=[...batch.observedNotices??[],...notices];
      store.setSetting(checked.key,checked.saved);
    }
  });
}

export function observeBatchClaims(
  store:Store,
  membershipId:string,
  claims:readonly Attempt[],
  state:Message['state'],
  evidence:string,
  observed?:string[],
  historyOnly?:true,
  onHeld?:(before:RoomDelivery)=>void,
):boolean{
  let proved=false;
  for(const {id,claim,effect} of claims){
    const key={messageId:id,membershipId},copy=store.rooms.delivery(key);
    if(!copy||copy.eligibility!=='ready'||!sameAttempt(copy,claim)||copy.state==='accepted'||copy.state==='expired')continue;
    if(copy.state===state||store.rooms.transition(key,state,{expected:claim,evidence,effect,historyOnly})){
      if(state==='held'&&copy.state!=='held')onHeld?.(copy);
      proved=true;observed?.push(id);
    }
  }
  return proved;
}

export function observeRoomBatch(
  store:Store,
  target:RoomBatchTarget,
  token:RoomReceiptToken,
  orderedIds:readonly string[],
  evidence:string,
  observed?:string[],
  historyOnly?:true,
):boolean{
  const batch=readVerifiedRoomBatch(store,target,token,{orderedIds});
  if(!batch?.claims.length)return false;
  const anchor=store.rooms.delivery({messageId:token.anchor,membershipId:target.membershipId});
  const peer=anchor&&store.getPeer(anchor.peerId);
  if(!peer||peer.host!==target.transport||peer.sessionId!==target.sessionId||!memberEnabled(store,peer))return false;

  const attached=store.cooperationFor(peer.id)?.membershipId===target.membershipId;
  if(!attached&&target.transport!=='agy')return false;
  const proved=store.transaction(()=>observeBatchClaims(store,target.membershipId,batch.claims,'contextObserved',evidence,attached?observed:undefined,historyOnly));
  return attached&&proved;
}

export function failRoomBatch(
  store:Store,
  target:RoomBatchTarget,
  token:RoomReceiptToken,
  errorCode:string,
  historyOnly?:true,
):RoomDelivery[]|undefined{
  const batch=readVerifiedRoomBatch(store,target,token);
  if(!batch)return;
  return store.transaction(()=>{
    const failed:RoomDelivery[]=[];
    for(const {id,claim} of batch.claims){
      const key={messageId:id,membershipId:target.membershipId},copy=store.rooms.delivery(key);
      if(copy?.state!=='sending'&&copy?.state!=='runtimeQueued')continue;
      const saved=store.rooms.transition(key,'unknown',{expected:claim,error:errorCode,historyOnly});
      if(saved)failed.push(saved);
    }
    return failed;
  });
}
