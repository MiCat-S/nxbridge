import type {BridgeConfig,Peer,PermissionClass} from '../../types.js';
import {hostEnabled} from '../../config/host-enabled.js';
import type {RoomDelivery} from '../../shared/room-model.js';
import {approvalDuration,inboundAdmission} from '../../hosts/claude/claude-inbound.js';
import {effectReader,type EffectStatus} from '../../storage/effect-scope.js';
import type {Store} from '../../storage/store.js';
import type {DeliveryHealth} from '../health/delivery.js';
import {refreshHealth} from '../health/refresh.js';
import {batchKey,sameAttempt,type BatchReceipt} from './batch-receipt.js';
import {currentMemberEndpoint} from './member-facts.js';
import {roomAlias} from './presentation.js';

const family='roomClaudeApproval';
const key=(messageId:string)=>family+':'+messageId;
const coveredKey=(messageId:string)=>'roomApprovalAttempt:'+messageId;
type Attempts=Record<string,number>;
const queued=(store:Store,copy:RoomDelivery)=>
  store.setting<Attempts>('deliveryCredit:'+copy.messageId)?.[copy.membershipId]===copy.attempts;
interface Approval {
  roomId:string;senderId:string;anchor:string;token:string;attempts:number;expiresAt:number;issued?:true;
}
type Approvals=Record<string,Approval>;
const noticeId=(messageId:string,membershipId:string,a:Approval)=>'claude-approval:'+messageId+':'+membershipId+':'+a.attempts;


export function roomApprovalPolicy(store:Store,recipient:Peer,sender:PermissionClass,now=Date.now()){
  const endpoint=currentMemberEndpoint(store,recipient),inbound=endpoint?.nativeInbound;
  if(endpoint?.mode!=='claude-inbox'||!endpoint.address||inbound?.policy!=='default'||
    inboundAdmission(sender,endpoint)!=='approval_required')return;
  const binding=store.bindings.current(recipient.id),permission=endpoint.nativePermission;
  const start=Math.max(binding?.activatedAt??0,binding?.contextEndAt??0);
  const current=(at:number)=>at>=start&&at<=now;
  if(!current(inbound.observedAt)||permission&&(!current(permission.modeObservedAt??permission.observedAt)||
    permission.permission!==inbound.permission))return;
  return{endpoint,inbound};
}

function authority(store:Store,copy:RoomDelivery,batch:BatchReceipt,senderId:string):EffectStatus{
  const inbox=batch.claudeInbox,entry=batch.claims.find(item=>item.id===copy.messageId),effect=entry?.effect;
  if(!inbox||!entry||!sameAttempt(copy,entry.claim)||!effect||!('subjectId' in effect)||effect.subjectId!==senderId||
    inbox.senderBoundary!==store.rawSetting('memberHookBoundary:'+senderId)||
    inbox.recipientBoundary!==store.rawSetting('memberHookBoundary:'+copy.peerId))return 'cancelled';
  return effectReader(store,copy.roomId,copy.peerId).deliveryStatus(effect);
}


export function recordRoomClaudeApproval(store:Store,batch:BatchReceipt,before:RoomDelivery,carrier:'envelope'|'inline'){
  const inbox=batch.claudeInbox;
  if(!inbox||!batch.bindingEpoch||!!batch.claudeEnvelope!==(carrier==='envelope')||
    before.state!=='sending'&&before.state!=='unknown'||inbox.passive?.includes(before.messageId))return;
  const {roomId,messageId,membershipId,peerId,attempts}=before;
  const peer=store.peer(peerId),now=Date.now();
  const inbound=roomApprovalPolicy(store,peer,inbox.permission,now)?.inbound;
  if(!inbound)return;
  const {ms,verified}=approvalDuration(inbound.dialogExpiry,inbound.dialogTimeoutMs);
  if(!verified||ms===undefined||!Number.isSafeInteger(now+ms))return;
  const senderId=store.rooms.claimParticipants(messageId,membershipId)?.senderId;
  if(!senderId||authority(store,before,batch,senderId)==='cancelled')return;
  const saved=store.setting<Approvals>(key(messageId))??{};
  saved[membershipId]={roomId,senderId,attempts,anchor:batch.claims[0]!.id,token:batch.id,expiresAt:now+ms};
  store.setSetting(key(messageId),saved);

  const covered=coveredKey(messageId);
  store.setSetting(covered,{...store.setting<Attempts>(covered),[membershipId]:attempts});
}

function current(store:Store,config:BridgeConfig,messageId:string,membershipId:string,a:Approval){
  const copy=store.rooms.delivery({messageId,membershipId});
  if(!copy||copy.state!=='held'||copy.eligibility!=='ready'||copy.attempts!==a.attempts)return;

  if(queued(store,copy))return;
  const batch=store.setting<Record<string,BatchReceipt>>(batchKey(a.anchor))?.[membershipId];
  if(batch?.id!==a.token)return;
  const status=authority(store,copy,batch,a.senderId);
  if(status==='cancelled')return;
  const facts=store.rooms.pickupFacts(copy);
  if(!facts||facts.linked||facts.resolution)return;

  const blocked=!facts.open||!hostEnabled(config,'claude')||!hostEnabled(config,store.peer(a.senderId).host);
  return{status:blocked?'blocked' as const:status,peerId:copy.peerId};
}

export function roomClaudeApprovalStatus(store:Store,config:BridgeConfig,id:string):EffectStatus{
  const [,messageId,membershipId]=id.split(':');
  if(!messageId||!membershipId)return 'cancelled';
  const a=store.setting<Approvals>(key(messageId))?.[membershipId];
  if(!a?.issued||noticeId(messageId,membershipId,a)!==id)return 'cancelled';
  return current(store,config,messageId,membershipId,a)?.status??'cancelled';
}


export function skipClaudeHoldNotice(store:Store,messageId:string,membershipId:string){
  const copy=store.rooms.delivery({messageId,membershipId});
  if(!copy||copy.state!=='held')return true;
  if(store.setting<Attempts>(coveredKey(messageId))?.[membershipId]===copy.attempts||queued(store,copy))return true;
  return copy.repliedAt!==null||store.rooms.pickupFacts(copy)?.linked===true;
}


export function sweepRoomClaudeApprovals(store:Store,config:BridgeConfig,health:DeliveryHealth,
  enqueue:(senderId:string,id:string,text:string,subjectId:string)=>boolean,changedMessage?:string){
  const keys=changedMessage?[key(changedMessage)]:store.settingKeys(family);
  for(const name of keys)refreshHealth(store,apply=>{
    const saved=store.setting<Approvals>(name);
    if(!saved)return;
    const messageId=name.slice(family.length+1);
    for(const [membershipId,a] of Object.entries(saved)){
      const active=current(store,config,messageId,membershipId,a);
      const id=noticeId(messageId,membershipId,a);
      if(!active)apply(()=>{
        if(a.issued)health.reconcileNotice(a.roomId,a.senderId,id);
        delete saved[membershipId];
        if(Object.keys(saved).length)store.setSetting(name,saved);
        else store.deleteSetting(name);
      });
      else if(!a.issued&&active.status==='ready'&&Date.now()>=a.expiresAt)apply(()=>{
        const label=roomAlias(store,a.roomId,active.peerId);
        const text=`nxbridge: msg ${messageId} to ${label} has waited for approval in its Claude window longer than its approval timeout, with no final result yet. It may still be pending, or approved and queued. Not auto-resent; don't resend. If it blocks you, ask the user to check that window.`;
        if(enqueue(a.senderId,id,text,active.peerId)){
          a.issued=true;
          store.setSetting(name,saved);
        }
      });
    }
  });
}
