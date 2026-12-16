import type {RoomDelivery,RoomMessage} from '../../shared/room-model.js';
import type {ImageRenderResult} from '../../media/contracts.js';
import type {Store} from '../../storage/store.js';
import {hostLabel} from '../../types.js';
import {roomAlias} from './presentation.js';

interface Original {message:RoomMessage;delivery:RoomDelivery}

export type TipOmission=ImageRenderResult['extrasOmitted'];


export function recordTipOmission(store:Store,reason:TipOmission):void{
  if(reason)store.afterCommit('room_completion_tip',()=>store.event('room.completion_tip.omitted',{reason}));
}

function completionTip(store:Store,message:RoomMessage):string{

  const alias=roomAlias(store,message.roomId,message.senderId);
  const worker=/^[\p{L}\p{N}_-]{1,64}$/u.test(alias)?alias:hostLabel(store.peer(message.senderId).host);
  return worker+" closed this. If it finishes nontrivial work you gave: even with nothing new to do, review the changes since the user's request top-down: goal, requirements, top-level design first (catch a wrong route); then a light, fast subagent check of key constraints vs the diff. Big or many problems -> keep improving (send to the owner); small -> note. Routine or dropped topic -> skip.";
}


export function liveRoomPayload<Row extends object,Payload extends string|object>(
  store:Store,originals:readonly Original[],rows:Row[],render:(rows:(Row&{tip?:string})[])=>Payload,budget:number,
):{payload:Payload;tipOmission:TipOmission}{
  const seen=new Set<string>();
  let projected:(Row&{tip?:string})[]=rows;
  let payload:Payload|undefined;
  let tipOmission:TipOmission;
  for(const [index,{message,delivery}] of originals.entries()){
    if(message.intent!=='close'||!message.inReplyTo||message.replySource!=='explicit'||message.senderId===delivery.peerId||
      delivery.state!=='accepted'||delivery.eligibility!=='ready'||delivery.attempts!==0)continue;
    const key=message.senderMembershipId+':'+delivery.membershipId;
    if(seen.has(key)||!store.rooms.addressedBy(message.inReplyTo,delivery.membershipId,message.senderMembershipId))continue;
    seen.add(key);
    const next=projected.slice();
    next[index]={...rows[index]!,tip:completionTip(store,message)};
    const candidate=render(next);
    if(Buffer.byteLength(typeof candidate==='string'?candidate:JSON.stringify(candidate))<=budget){
      projected=next;payload=candidate;
    }else tipOmission='text_budget';
  }
  return{payload:payload??render(rows),tipOmission};
}
