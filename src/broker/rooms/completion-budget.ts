import type {Store} from '../../storage/store.js';
import type {Peer} from '../../types.js';
import {CompletionWakeBudget,COMPLETION_WAKE_LIMIT,type Budget,type Reservation} from '../health/completion-wake-budget.js';
import {roomNoticeScope} from '../health/contracts.js';
import {memberEnabled} from '../member-control.js';
import type {TurnEndStats} from '../turn-end-evidence.js';
import {currentMemberEndpoint,observedMemberFacts} from './member-facts.js';

const family='roomCompletionBudget';
const awaiting=(entry:Reservation)=>entry.state==='reserved'||entry.state==='unproven'||entry.state==='started';


export class RoomCompletionBudget extends CompletionWakeBudget {
  private configured:number;
  constructor(private store:Store,limit:number|(()=>number)=COMPLETION_WAKE_LIMIT,
    private completedStats?:(peer:Peer,turnId:string)=>TurnEndStats|undefined){
    super(store,limit);
    this.configured=this.limit();
    this.configure(true);
  }
  protected override key(roomId:string):string{return family+':'+roomId;}

  initialize(roomId:string):void{
    if(this.store.rawSetting(this.key(roomId)))return;
    const value=super.read(roomId);if(value)this.save(roomId,value);
  }

  configure(restarting=false):void{
    const limit=this.limit();
    if(!restarting&&limit===this.configured)return;
    this.store.transaction(()=>{
      const at=Date.now();
      for(const id of this.store.activeGroupIds()){
        const value=super.read(id);if(!value)continue;
        const fresh=!this.store.rawSetting(this.key(id));
        if(fresh)value.limit=this.configured;
        const previous=value.raises?.at(-1)?.limit??value.limit;
        let changed=fresh||previous!==limit;
        if(limit>previous)(value.raises??=[]).push({at,limit});
        else if(limit<previous){
          value.limit=Math.min(value.limit,limit);
          if(value.limit===limit)delete value.raises;
          else if(value.raises){
            const index=value.raises.findIndex(step=>step.limit>=limit);
            value.raises.length=index+1;
            value.raises[index]!.limit=limit;
          }
        }

        if(restarting)for(const entry of value.reservations)if(entry.state==='reserved'){
          this.transition(value,entry,{...entry,state:'unproven'});changed=true;
        }
        if(changed)this.save(id,value);
      }
    });
    this.configured=limit;
  }
  protected override read(roomId:string):Budget|undefined{
    if(this.limit()!==this.configured)this.configure();
    return super.read(roomId);
  }
  protected override newBatchLimit(value:Budget,at:number):number{
    let limit=value.limit;
    while(value.raises?.length&&value.raises[0]!.at<at)limit=value.raises.shift()!.limit;
    if(!value.raises?.length)delete value.raises;
    return limit;
  }
  protected override save(roomId:string,value:Budget):void{

    const old=new Set(value.reservations.filter(entry=>entry.epoch!==value.epoch&&awaiting(entry)).slice(-64));
    value.reservations=value.reservations.filter(entry=>entry.epoch===value.epoch||old.has(entry));
    super.save(roomId,value);
  }
  private scope(peer:Peer){
    const room=this.store.cooperationFor(peer.id);
    if(room?.kind!=='room'||!room.membershipId)return;
    const endpoint=currentMemberEndpoint(this.store,peer);if(!endpoint)return;
    return{roomId:room.id,scope:roomNoticeScope(room.id,room.membershipId,peer,endpoint.epoch,endpoint.bindingEpoch)};
  }

  recordHuman(peer:Peer,id:string,at:number):boolean{
    if(!id||!Number.isFinite(at)||at<=0||at>Date.now())return false;
    const current=this.store.getPeer(peer.id),room=this.store.cooperationFor(peer.id);
    if(room?.kind!=='room'||!current||!current.sessionId||current.sessionId!==peer.sessionId||
      !['root','fork'].includes(current.kind)||!memberEnabled(this.store,current))return false;
    const member=this.store.rooms.membership(room.id,current.id);
    if(!member||at<member.joinedAt||at<(this.store.bindings.current(current.id)?.activatedAt??0)||
      observedMemberFacts(this.store,current).user_window!=='here')return false;
    return this.store.transaction(()=>{
      if(!this.human(room.id,{id:JSON.stringify([current.host,current.sessionId,id]),at}))return false;
      this.store.rooms.followups.human(room.id);
      return true;
    });
  }
  override admit(roomId:string,id:string,scope:string,peerId:string):{epoch:string}|undefined{
    return this.store.transaction(()=>{
      const peer=this.store.getPeer(peerId),target=peer&&this.scope(peer);
      if(!target||target.roomId!==roomId||target.scope!==scope)return;
      return super.admit(roomId,id,scope,peerId);
    });
  }
  override reservedAllowed(roomId:string,id:string,scope:string):boolean{
    const value=this.read(roomId);if(!value)return false;
    const entry=value.reservations.find(entry=>entry.id===id);
    const limit=this.ceiling(value);
    return entry?.state==='reserved'&&entry.scope===scope&&entry.epoch===value.epoch&&limit>0&&value.used<=limit;
  }
  acceptedId(roomId:string,ids:readonly string[],scope:string):string|undefined{
    const matches=this.read(roomId)?.reservations.filter(entry=>entry.scope===scope&&awaiting(entry)&&ids.includes(entry.id));
    return matches?.length===1?matches[0]!.id:undefined;
  }
  override retire(roomId:string,id:string,scope:string):void{
    this.store.transaction(()=>{
      const value=this.read(roomId),entry=value?.reservations.find(entry=>entry.id===id&&entry.scope===scope);
      if(!value||entry?.state!=='reserved')return;
      this.transition(value,entry,{...entry,state:'unproven'});this.save(roomId,value);
    });
  }
  override beforeSubmitFailed(roomId:string,id:string,scope:string,unsubmittedTurnId?:string,originalEpoch?:string):boolean{
    return this.store.transaction(()=>{
      const value=this.read(roomId),entry=value?.reservations.find(entry=>entry.id===id&&entry.scope===scope);
      if(!value||!entry||!awaiting(entry)||entry.state==='started'&&(entry.sent||entry.turnId!==unsubmittedTurnId))return false;
      if(originalEpoch!==undefined&&(entry.epoch!==originalEpoch||entry.sent||entry.state==='started'))return false;
      this.transition(value,entry,{...entry,state:'released'});this.save(roomId,value);return true;
    });
  }
  override started(roomId:string,id:string,scope:string,turnId:string):boolean{
    if(!turnId||!super.started(roomId,id,scope,turnId))return false;

    const recipient=this.read(roomId)?.reservations.find(entry=>entry.id===id)?.recipientId;
    const peer=recipient&&this.store.getPeer(recipient);
    if(peer&&peer.host==='codex'){
      const stats=this.completedStats?.(peer,turnId);
      if(stats)this.settle(peer,turnId,stats);
    }
    return true;
  }
  sent(peer:Peer,turnId?:string):void{
    const target=this.scope(peer);if(!target)return;
    const {roomId,scope}=target,value=this.read(roomId);if(!value)return;
    let changed=false;
    for(const entry of value.reservations)if(entry.scope===scope&&awaiting(entry)&&!entry.sent&&
      (entry.state!=='started'||!turnId||entry.turnId===turnId)){
      entry.sent=true;changed=true;
    }
    if(changed)this.save(roomId,value);
  }
  settle(peer:Peer,turnId:string,stats?:TurnEndStats,receipts?:{id:string;inert:boolean}[]):void{
    const target=this.scope(peer);if(!target||!turnId)return;
    const {roomId,scope}=target;

    const matches=this.read(roomId)?.reservations.filter(entry=>entry.scope===scope&&awaiting(entry)&&
      (entry.state==='started'?entry.turnId===turnId:receipts?.some(receipt=>receipt.id===entry.id)));
    if(matches?.length!==1)return;
    const entry=matches[0]!;
    if(entry.state!=='started'&&!super.started(roomId,entry.id,scope,turnId))return;
    const acted=entry.sent||stats?.actions||stats?.workTools||stats?.lastWorkAt!==undefined||
      receipts?.some(receipt=>receipt.id===entry.id&&!receipt.inert);
    if(!acted&&!stats?.covered)return;
    this.completed(roomId,entry.id,scope,turnId,!acted&&stats?.actions===0&&stats.workTools===0);
  }
}
