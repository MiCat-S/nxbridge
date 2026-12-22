import {peerAddress} from '../../hosts/claude/claude-inbox.js';
import type {RoomDelivery,RoomMessage} from '../../shared/room-model.js';
import {effectReader,memberStamp,runtimeStamp} from '../../storage/effect-scope.js';
import type {Store} from '../../storage/store.js';
import {memberEnabled} from '../member-control.js';
import {readVerifiedRoomBatch,roomReceiptIndex} from './batch-receipt.js';
import {recordRoomClaudeApproval} from './claude-approval.js';
import {currentMemberEndpoint} from './member-facts.js';

type Rejection='refused'|'expired';
type Receipt={orig_msg_id:string;from:unknown;status:unknown};
const prefix='claude-inbox:';
export const claudeRefusalId=(copy:RoomDelivery)=>prefix+copy.messageId+':'+copy.membershipId+':'+copy.attempts;

export function claudeRefusalResolved(store:Store,id:string):boolean{
  if(!id.startsWith(prefix))return false;
  const [,messageId,membershipId]=id.split(':');
  const copy=messageId&&membershipId&&store.rooms.delivery({messageId,membershipId});
  return !copy||copy.state!=='refused'||copy.eligibility!=='ready'||claudeRefusalId(copy)!==id;
}


export function observeClaudeRoomReceipt(store:Store,receipt:Receipt,
  rejected:(message:RoomMessage,copy:RoomDelivery,reason:Rejection)=>void):boolean{
  const {orig_msg_id:id,status}=receipt,index=roomReceiptIndex(store,id);
  if(!index)return false;
  if(status!=='held'&&status!=='delivered'&&status!=='refused'&&status!=='expired')return true;
  const {anchor,membershipId}=index;
  store.transaction(()=>{
    const original=store.rooms.originalMember(membershipId);
    if(!original||original.leftAt!==null)return;
    const peer=store.getPeer(original.peerId),member=store.cooperationFor(original.peerId);
    if(peer?.host!=='claude'||!peer.sessionId||member?.kind!=='room'||member.membershipId!==membershipId||
      !memberEnabled(store,peer))return;
    const endpoint=currentMemberEndpoint(store,peer);
    if(endpoint?.mode!=='claude-inbox'||!endpoint.bindingEpoch||receipt.from!==peerAddress(endpoint.address))return;
    const batch=readVerifiedRoomBatch(store,{membershipId,sessionId:peer.sessionId,epoch:endpoint.epoch,
      bindingEpoch:endpoint.bindingEpoch,transport:'claude'},{id,anchor});
    if(!batch?.claudeEnvelope||batch.claudeEnvelope.boundary!==store.rawSetting('memberHookBoundary:'+peer.id))return;
    const scope=runtimeStamp(memberStamp(peer,member,store.bindings.current(peer.id),endpoint),endpoint.deliveryRevision);
    const reader=effectReader(store,member.id,peer.id);

    const reason=status==='expired'||status==='refused'?status:undefined;
    const state=status==='delivered'?'runtimeQueued':status==='held'?'held':'refused';
    const evidence=status==='delivered'?'Claude 已确认原生入队。':status==='held'?'Claude 正等待原生审批。':
      status==='expired'?'Claude 收件审批已过期。':'Claude 已拒收原文。';
    for(const {id:messageId,claim,effect} of batch.claims){
      if(!effect||runtimeStamp(effect.recipient,effect.recipientRevision)!==scope||claim.epoch!==batch.epoch)continue;
      const copy=store.rooms.delivery({messageId,membershipId});
      if(!copy||copy.eligibility!=='ready'||copy.state==='runtimeQueued'&&state==='held')continue;
      const changed=store.rooms.transition(copy,state,{expected:claim,evidence,effect,error:reason?'claude_inbox_'+reason:undefined});
      if(changed&&state==='held')recordRoomClaudeApproval(store,batch,copy,'envelope');
      if(!changed||!reason||!('subjectId'in effect)||reader.deliveryStatus(effect)==='cancelled')continue;
      const message=store.rooms.message(messageId);
      if(message?.senderId===effect.subjectId)rejected(message,changed,reason);
    }
  });
  return true;
}
