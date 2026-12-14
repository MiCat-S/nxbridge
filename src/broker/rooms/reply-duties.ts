import type {Store} from '../../storage/store.js';
import type {Peer} from '../../types.js';
import type {RoomReplyDuty} from '../../storage/rooms.js';
import {roomReplyOwedNotice} from '../../integration/room-copy.js';
import {roomAlias} from './presentation.js';
import {currentMemberEndpoint} from './member-facts.js';
import type {RuntimeNotice} from '../health/contracts.js';

const noticeId=(duty:RoomReplyDuty)=>'reply-owed:'+duty.owingMembershipId+':'+duty.messageId;
const turnKey=(membershipId:string,turnId:string)=>'roomReplyTurn:'+membershipId+':'+turnId;
interface CompletedTurn {
  sessionId:Peer['sessionId'];
  pending:ReturnType<Store['rooms']['pendingReplyAttempts']>;
}
export const isRoomReplyOwed=(notice:RuntimeNotice)=>notice.kind==='room:reply_owed';

function dutyText(store:Store,duty:RoomReplyDuty,waiting:Peer):string{
  const alias=roomAlias(store,duty.roomId,duty.owingMemberId);
  return roomReplyOwedNotice(Buffer.byteLength(alias)<=64?alias:duty.owingMemberId,duty.messageId,waiting.host,
    waiting.host==='codex'?currentMemberEndpoint(store,waiting):undefined);
}


export function currentRoomReplyNotices(store:Store,waiting:Peer,roomId:string,membershipId:string):Map<string,string>{
  const duties=store.rooms.replyDuties({waitingMemberId:waiting.id});
  return new Map(duties.filter(duty=>duty.roomId===roomId&&duty.waitingMembershipId===membershipId)
    .map(duty=>[noticeId(duty),dutyText(store,duty,waiting)]));
}


export class RoomReplyDuties {
  constructor(private store:Store,private enqueue:(waitingMemberId:string,id:string,message:string)=>void){}

  ended(peer:Peer,turnId?:string):void{
    const current=this.store.getPeer(peer.id),membership=this.store.cooperationFor(peer.id);
    if(!current||current.sessionId!==peer.sessionId||membership?.kind!=='room')return;

    if(turnId&&membership.membershipId){
      const pending=this.store.rooms.pendingReplyAttempts(membership.membershipId);
      if(pending.length)this.store.setSetting(turnKey(membership.membershipId,turnId),{sessionId:peer.sessionId,pending} satisfies CompletedTurn);
    }
    this.remind(peer);
  }

  observed(peer:Peer,turnId:string,ids:readonly string[]):void{
    const membershipId=this.store.cooperationFor(peer.id)?.membershipId;
    if(!membershipId||this.store.getPeer(peer.id)?.sessionId!==peer.sessionId)return;
    const completed=this.store.setting<CompletedTurn>(turnKey(membershipId,turnId));
    if(!completed){

      const previous=this.store.setting<{membershipId:string;sessionId:string;turnId:string}>('roomReplyCompletion:'+peer.id);
      if(previous?.turnId===turnId&&previous.sessionId===peer.sessionId&&previous.membershipId===membershipId)this.remind(peer,ids);
      return;
    }
    if(completed.sessionId!==peer.sessionId)return;
    const matching=completed.pending.filter(attempt=>{
      if(!ids.includes(attempt.id))return false;
      const copy=this.store.rooms.delivery({membershipId,messageId:attempt.id});
      return copy?.attempts===attempt.attempts&&copy.epoch===attempt.epoch;
    });
    if(matching.length)this.remind(peer,matching.map(attempt=>attempt.id));
  }

  private remind(peer:Peer,ids?:readonly string[]):void{
    for(const duty of this.store.rooms.replyDuties({owingMemberId:peer.id})){
      if(ids&&!ids.includes(duty.messageId))continue;
      this.enqueue(duty.waitingMemberId,noticeId(duty),dutyText(this.store,duty,this.store.peer(duty.waitingMemberId)));
    }
  }

  currentNoticeIds(waitingMemberId:string):Set<string>{
    return new Set(this.store.rooms.replyDuties({waitingMemberId}).map(noticeId));
  }
}
