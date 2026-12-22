import {randomUUID} from 'node:crypto';
import type {Store} from '../../storage/store.js';
import type {Peer} from '../../types.js';
import type {RoomReplyDuty} from '../../storage/rooms.js';
import {roomReplyOwedNotice} from '../../integration/room-copy.js';
import {roomAlias} from './presentation.js';
import {currentMemberEndpoint,observedMemberFacts} from './member-facts.js';
import {roomNoticeScope,type RuntimeNotice} from '../health/contracts.js';
import {memberEnabled} from '../member-control.js';
import {activeFollowups,followupCandidate,followupId,followupNotice,type Followup,type RoomWorkEvidence} from './followup.js';

export const replyNoticeId=(duty:RoomReplyDuty)=>'reply-owed:'+duty.owingMembershipId+':'+duty.messageId+(duty.closure?':'+duty.closure:'');
const turnKey=(membershipId:string,turnId:string)=>'roomReplyTurn:'+membershipId+':'+turnId;
const idleKey=(id:string)=>'roomReplyIdle:'+id;
export interface RoomCompletionWaiter {peerId:string;scope:string;idle:string;spent?:string}
export interface CompletedTurn {
  sessionId:Peer['sessionId'];
  pending:ReturnType<Store['rooms']['pendingReplyAttempts']>;
  at:number;
  waiters:RoomCompletionWaiter[];
  followup?:Followup;
}
export const isRoomReplyOwed=(notice:RuntimeNotice)=>notice.kind==='room:reply_owed';


export function completionWaiter(store:Store,peer:Peer,capture=false):RoomCompletionWaiter|undefined{
  if(peer.state!=='ready'||!memberEnabled(store,peer))return;
  const room=store.cooperationFor(peer.id),endpoint=currentMemberEndpoint(store,peer);
  if(room?.kind!=='room'||room.paused||!endpoint)return;
  const scope=roomNoticeScope(room.id,room.membershipId,peer,endpoint.epoch,endpoint.bindingEpoch);
  const key=idleKey(peer.id),previous=store.setting<string>(key);
  if(previous)return{peerId:peer.id,scope,idle:previous};
  if(capture){
    const idle=randomUUID();store.setSetting(key,idle);
    return{peerId:peer.id,scope,idle};
  }
}

function dutyText(store:Store,duty:RoomReplyDuty,waiting:Peer):string{
  const alias=roomAlias(store,duty.roomId,duty.owingMemberId);
  return roomReplyOwedNotice(Buffer.byteLength(alias)<=64?alias:duty.owingMemberId,duty.messageId,waiting.host,
    waiting.host==='codex'?currentMemberEndpoint(store,waiting):undefined);
}


export function currentRoomReplyNotices(store:Store,waiting:Peer,roomId:string,membershipId:string):Map<string,string>{
  const duties=store.rooms.replyDuties({waitingMemberId:waiting.id});
  const messages=new Map(duties.filter(duty=>duty.roomId===roomId&&duty.waitingMembershipId===membershipId)
    .map(duty=>[replyNoticeId(duty),dutyText(store,duty,waiting)]));
  for(const f of activeFollowups(store,waiting,roomId)){
    const notice=followupNotice(store,f);
    messages.set(notice.id,notice.message);
  }
  return messages;
}

export function activeReplyNoticeIds(store:Store,waiting:Peer,roomId:string,notices?:readonly RuntimeNotice[]){
  const active=new Set(store.rooms.replyDuties({waitingMemberId:waiting.id}).map(replyNoticeId));
  for(const f of activeFollowups(store,waiting,roomId,notices))active.add(followupId(f));
  return active;
}


export class RoomReplyDuties {
  private readonly generation=randomUUID();
  constructor(private store:Store,private enqueue:(waitingMemberId:string,id:string,message:string,completionTurn?:string,subjectId?:string)=>void){}

  ready(peer:Peer):void{
    const key=idleKey(peer.id);
    if(this.store.setting(key))this.store.setSetting(key,null);
  }

  ended(peer:Peer,turnId?:string,evidence?:RoomWorkEvidence,stop=false):void{
    const current=this.store.getPeer(peer.id),membership=this.store.cooperationFor(peer.id);
    if(!current||current.sessionId!==peer.sessionId||membership?.kind!=='room'||!membership.membershipId)return;
    const membershipId=membership.membershipId,key=turnKey(membershipId,turnId??randomUUID());
    this.store.transaction(()=>{

      const previous=this.store.setting<CompletedTurn>(key);
      if(previous){

        const saved=previous.followup;
        if(stop||saved?.stopped!==this.generation)return;
        const confirmed=followupCandidate(this.store,current,membership.id,membershipId,evidence);
        if(confirmed&&confirmed.request===saved.request&&confirmed.report===saved.report&&
          confirmed.workerScope===saved.workerScope&&confirmed.authorScope===saved.authorScope)previous.followup=confirmed;
        else delete previous.followup;
        this.store.setSetting(key,previous);
        if(previous.followup)this.remindFollowup(previous.followup,key);
        return;
      }
      const watched=observedMemberFacts(this.store,current).user_window==='here';
      const duties=watched?[]:this.store.rooms.replyDuties({owingMemberId:peer.id});
      const pending=watched?[]:this.store.rooms.pendingReplyAttempts(membershipId);
      const followup=!watched&&turnId?followupCandidate(this.store,current,membership.id,membershipId,evidence):undefined;
      const waiters:RoomCompletionWaiter[]=[];
      const authors=new Set([...duties,...pending].map(duty=>duty.waitingMemberId));
      if(followup)authors.add(followup.authorId);
      for(const id of authors){
        const candidate=completionWaiter(this.store,this.store.peer(id),true);
        if(candidate)waiters.push(candidate);
      }
      if(stop&&followup)followup.stopped=this.generation;
      this.store.setSetting(key,{sessionId:peer.sessionId,at:Date.now(),pending,waiters,followup} satisfies CompletedTurn);
      for(const duty of duties)this.remind(duty,key,waiters);
      if(followup&&!stop)this.remindFollowup(followup,key);
    });
  }

  observed(peer:Peer,turnId:string,ids:readonly string[]):void{
    const membershipId=this.store.cooperationFor(peer.id)?.membershipId;
    if(!membershipId||this.store.getPeer(peer.id)?.sessionId!==peer.sessionId)return;
    const key=turnKey(membershipId,turnId),completed=this.store.setting<CompletedTurn>(key);
    if(!completed){

      const previous=this.store.setting<{membershipId:string;sessionId:string;turnId:string}>('roomReplyCompletion:'+peer.id);
      if(previous?.turnId===turnId&&previous.sessionId===peer.sessionId&&previous.membershipId===membershipId)
        for(const duty of this.store.rooms.replyDuties({owingMemberId:peer.id}))
          if(!duty.closure&&ids.includes(duty.messageId))this.remind(duty,key,[]);
      return;
    }
    if(completed.sessionId!==peer.sessionId)return;
    if(completed.followup&&ids.some(id=>id!==completed.followup!.request&&this.store.rooms.delivery({messageId:id,membershipId}))){
      delete completed.followup;
      this.store.setSetting(key,completed);
    }
    const matching=completed.pending.filter(attempt=>{
      if(!ids.includes(attempt.id))return false;
      const copy=this.store.rooms.delivery({membershipId,messageId:attempt.id});
      return copy?.attempts===attempt.attempts&&copy.epoch===attempt.epoch;
    });
    if(matching.length)for(const duty of this.store.rooms.replyDuties({owingMemberId:peer.id})){
      if(matching.some(attempt=>attempt.id===duty.messageId&&(attempt.closure??0)===duty.closure))
        this.remind(duty,key,completed.waiters??[]);
    }
  }

  private remind(duty:RoomReplyDuty,key:string,waiters:RoomCompletionWaiter[]):void{
    const waiting=this.store.peer(duty.waitingMemberId);
    this.enqueue(waiting.id,replyNoticeId(duty),dutyText(this.store,duty,waiting),
      waiters.some(candidate=>candidate.peerId===waiting.id)?key:undefined,duty.owingMemberId);
  }

  private remindFollowup(f:Followup,key:string):void{
    const {id,message}=followupNotice(this.store,f);
    this.enqueue(f.authorId,id,message,key,f.workerId);
  }

  currentNoticeIds(waitingMemberId:string):Set<string>{
    const room=this.store.cooperationFor(waitingMemberId);
    return room?.kind==='room'?activeReplyNoticeIds(this.store,this.store.peer(waitingMemberId),room.id):new Set();
  }
}
