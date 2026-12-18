import {randomUUID} from 'node:crypto';
import {effectReader} from '../../storage/effect-scope.js';
import type {Store} from '../../storage/store.js';
import type {RoomWakeGrant as HostWakeGrant} from '../../hosts/host-contract.js';
import type {RoomPendingActivity} from '../../storage/rooms.js';
import type {Peer} from '../../types.js';
import type {RoomCompletionBudget} from './completion-budget.js';
import {deliveryHealthKey,roomNoticeScope,type RuntimeNotice} from '../health/contracts.js';
import {currentMemberEndpoint} from './member-facts.js';
import {currentRetryText,isRetryPickup,retryPrefix} from './retry.js';
import {activeReplyNoticeIds,completionWaiter,isRoomReplyOwed,type CompletedTurn} from './reply-duties.js';
import {isPassiveRoomCopy,RoomPassiveWake,type PassiveWakeBatch,type PassiveWakePolicy} from './wake-policy.js';

export type WakeReservation={kind:'passive';id:string}|
  {kind:'completion';roomId:string;scope:string;id:string;key:string;epoch:string};
export type RoomWakeGrant=HostWakeGrant&{reservation?:WakeReservation};
const noticeIds=(notice:RuntimeNotice)=>notice.componentIds??[notice.id];
const wakeIds=(notice:RuntimeNotice)=>notice.wakeComponentIds??(notice.wake?[notice.id]:[]);


export class RoomWakeAdmission {
  private readonly passive:RoomPassiveWake;
  constructor(private store:Store,private budget?:RoomCompletionBudget,private policy?:()=>PassiveWakePolicy|undefined){
    this.passive=new RoomPassiveWake(store);
  }

  private components(peer:Peer,ids:readonly string[]){
    if(!this.budget||!ids.length)return;
    const room=this.store.cooperationFor(peer.id),current=this.store.getPeer(peer.id);
    if(!current||current.sessionId!==peer.sessionId||room?.kind!=='room'||!room.membershipId)return;
    const ledger=this.store.setting<{notices:RuntimeNotice[]}>(deliveryHealthKey(room.id,peer.id));
    const reader=effectReader(this.store,room.id,peer.id);
    const notices=ledger?.notices.filter(n=>n.roomCompletionTurn&&isRoomReplyOwed(n)&&reader.status(n.effect)==='ready'&&
      (ids.includes(n.id)||!!n.batchId&&ids.includes(n.batchId)));
    if(!notices?.length)return;
    const endpoint=currentMemberEndpoint(this.store,current);
    if(!endpoint)return;
    const scope=roomNoticeScope(room.id,room.membershipId,current,endpoint.epoch,endpoint.bindingEpoch);
    return{roomId:room.id,current,scope,notices:notices.filter(n=>n.scope===scope),ledger:ledger!};
  }

  private opportunity(peer:Peer,ids:readonly string[],pickup=false,held?:string,injected=false){
    const group=this.components(peer,ids);
    if(!group||!this.budget)return;
    const {roomId,current,scope,notices}=group;
    const active=activeReplyNoticeIds(this.store,current,roomId,notices);
    const idle=completionWaiter(this.store,current);
    for(const notice of notices){
      if(!pickup&&notice.retryWake)continue;
      if(injected&&notice.continuationCharge!==held)continue;
      if(notice.state==='denied'||notice.state==='submitted'&&!injected||!active.has(notice.id))continue;
      const key=notice.roomCompletionTurn!,turn=this.store.setting<CompletedTurn>(key);
      const waiter=turn?.waiters?.find(w=>w.peerId===peer.id&&w.scope===scope);
      if(!turn||!waiter)continue;
      if(pickup&&waiter.spent===notice.id){
        if(!this.budget.acceptedId(roomId,[notice.id],scope))continue;
      }else{
        if(waiter.spent!==held||waiter.idle!==idle?.idle||(this.budget.humanInputAt(roomId)??0)>turn.at)continue;
        if(held?!this.budget.reservedAllowed(roomId,held,scope):!this.budget.canAdmit(roomId,notice.id,scope))continue;
      }
      return{roomId,scope,id:notice.id,key,turn,waiter,group};
    }
  }


  present(peer:Peer,notice:RuntimeNotice,pickup=false):RuntimeNotice{
    const ids=noticeIds(notice);

    if(peer.host==='codex'&&!pickup&&ids.some(id=>id.startsWith(retryPrefix))){
      const room=this.store.cooperationFor(peer.id);
      const ledger=room&&this.store.setting<{notices:RuntimeNotice[]}>(deliveryHealthKey(room.id,peer.id));
      const spent=new Set(ledger?.notices.filter(n=>n.retryWake).map(n=>n.id));
      const remaining=wakeIds(notice).filter(id=>!spent.has(id));
      notice={...notice,wake:remaining.length>0,wakeComponentIds:remaining};
    }
    if(!ids.some(id=>id.startsWith('reply-owed:')))return notice;
    const candidate=this.opportunity(peer,ids,pickup);
    return candidate?{...notice,wake:true,wakeComponentIds:[...wakeIds(notice),candidate.id]}:notice;
  }
  canContinue(peer:Peer,id:string):boolean{return !!this.opportunity(peer,[id],false,undefined,true);}


  reservePickup(peer:Peer,ids:readonly string[],injected?:ReadonlyMap<string,string|undefined>,
    work:readonly RoomPendingActivity[]=[],batches?:readonly PassiveWakeBatch[]):RoomWakeGrant|undefined{
    if(!ids.length)return;
    return this.store.transaction(()=>{
      const room=this.store.cooperationFor(peer.id);
      if(room?.kind!=='room'||!room.membershipId||room.paused)return;
      const key=deliveryHealthKey(room.id,peer.id);
      const ledger=this.store.setting<{notices:RuntimeNotice[]}>(key);
      if(!ledger)return;
      const reader=effectReader(this.store,room.id,peer.id);
      const batch=ledger.notices.filter(n=>injected?n.batchId&&injected.has(n.batchId)&&
        (injected.get(n.batchId)===undefined?(n.attempts??1)===1:injected.get(n.batchId)===n.attemptId):ids.includes(n.id));
      const active=batch.filter(n=>isRetryPickup(n)&&(!injected||ids.includes(n.batchId!))&&!n.retryWake&&reader.status(n.effect)==='ready'&&
        (injected?n.admitted&&n.state==='submitted':!n.admitted&&n.state==='pending')&&
        currentRetryText(this.store,peer,room.membershipId!,n.id));
      if(!active.length)return;
      const token=randomUUID();
      for(const n of active)n.retryWake=token;

      for(const n of batch)if(isRoomReplyOwed(n)&&!n.retryWake)n.retryWake=token;
      const passive=work.length&&work.every(isPassiveRoomCopy)?
        this.passive.admit(peer,work.map(item=>item.message.id),this.policy?.(),batches):undefined;
      this.store.setSetting(key,ledger);
      let settled=false;
      return{sent:()=>{if(passive)this.passive.sent(passive);settled=true;},unsent:()=>this.store.transaction(()=>{
        if(settled)return;
        settled=true;
        if(passive)this.passive.unsent(peer,passive);
        const current=this.store.setting<typeof ledger>(key);if(!current)return;
        for(const n of current.notices)if(n.retryWake===token)delete n.retryWake;
        this.store.setSetting(key,current);
      })};
    });
  }


  admit(peer:Peer,work:readonly RoomPendingActivity[],signals:readonly RuntimeNotice[],
    batch?:PassiveWakeBatch|readonly PassiveWakeBatch[]):RoomWakeGrant|undefined{
    const ids=signals.flatMap(wakeIds);
    if(peer.host==='codex'&&ids.some(id=>id.startsWith(retryPrefix))){
      const grant=this.reservePickup(peer,signals.flatMap(noticeIds),undefined,work);
      if(grant)return grant;
      if(!work.length&&ids.every(id=>id.startsWith(retryPrefix)))return;
    }
    if(work.some(item=>!isPassiveRoomCopy(item))||ids.some(id=>!id.startsWith('reply-owed:')))return{};
    if(work.length){
      const result=this.passive.admit(peer,work.map(row=>row.message.id),this.policy?.(),batch);
      if(!result)return;
      return{reservation:{kind:'passive',id:result.id},valid:()=>this.store.getPeer(peer.id)?.state==='ready',
        unsent:()=>this.passive.unsent(peer,result),sent:()=>this.passive.sent(result)};
    }
    return this.reserve(peer,ids);
  }

  reserve(peer:Peer,ids:readonly string[],injected=false):RoomWakeGrant|undefined{
    const budget=this.budget;if(!budget)return;
    return this.store.transaction(()=>{
      const candidate=this.opportunity(peer,ids,false,undefined,injected);if(!candidate)return;
      const {roomId,scope,id,key,turn,waiter,group}=candidate;
      const charge=budget.admit(roomId,id,scope,peer.id);
      if(!charge)return;
      waiter.spent=id;this.store.setSetting(key,turn);


      const ledgerKey=deliveryHealthKey(roomId,peer.id);
      if(injected){
        for(const item of group.notices)if(!item.continuationCharge)item.continuationCharge=id;
        this.store.setSetting(ledgerKey,group.ledger);
      }
      let settled=false;
      const valid=()=>!settled&&!!this.opportunity(peer,[id],false,id,injected);
      return{
        reservation:{kind:'completion',roomId,scope,id,key,epoch:charge.epoch},
        valid,
        unsent:()=>this.store.transaction(()=>{
          if(settled)return;
          const retry=valid();
          settled=true;
          if(!budget.beforeSubmitFailed(roomId,id,scope))return;
          if(injected){
            const ledger=this.store.setting<typeof group.ledger>(ledgerKey);
            if(ledger){
              for(const item of ledger.notices)if(item.continuationCharge===id)delete item.continuationCharge;
              this.store.setSetting(ledgerKey,ledger);
            }
          }
          if(!retry)return;
          const saved=this.store.setting<CompletedTurn>(key),slot=saved?.waiters.find(w=>w.spent===id);
          if(slot){delete slot.spent;this.store.setSetting(key,saved);}
        }),
        sent:(turnId?:string)=>{
          if(settled)return;
          settled=true;
          if(turnId)budget.started(roomId,id,scope,turnId);
          else budget.retire(roomId,id,scope);
        },
      };
    });
  }


  settleRecovered(peerId:string,grant:WakeReservation,unsent:boolean):void{
    if(grant.kind==='passive'){
      if(unsent)this.passive.releaseUnsent(peerId,grant.id);
      return;
    }
    const {roomId,id,scope,key,epoch}=grant;
    if(!unsent){this.budget?.retire(roomId,id,scope);return;}
    if(!this.budget?.beforeSubmitFailed(roomId,id,scope,undefined,epoch))return;
    const turn=this.store.setting<CompletedTurn>(key);
    const waiter=turn?.waiters.find(w=>w.peerId===peerId&&w.scope===scope&&w.spent===id);
    if(waiter){delete waiter.spent;this.store.setSetting(key,turn);}
  }


  observed(peer:Peer,turnId:string,ids:readonly string[]):void{
    const group=this.components(peer,ids);if(!group||!this.budget)return;
    const {roomId,scope,notices}=group;
    const id=this.budget.acceptedId(roomId,notices.map(n=>n.id),scope);
    if(id)this.budget.started(roomId,id,scope,turnId);
  }
}
