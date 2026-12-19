import {isDeepStrictEqual} from 'node:util';
import type { Store } from '../../storage/store.js';
import type {CodexTurnEvidence} from './codex-turn-evidence.js';
import {CodexWakeHistory} from './codex-wake-history.js';
export {codexWakeScope} from '../../shared/codex-delivery-scope.js';
import {CodexSubmissionCancelled,describeError} from '../../shared/errors.js';
import {isCodexIdentityError} from './codex-client-identity.js';
import {redactDiagnosticText} from '../../shared/diagnostic-redaction.js';

export const CODEX_WAKE_RETRY_MS=30000,CODEX_WAKE_MAX_ATTEMPTS=3;
export interface WakeBudget {scope:string;anchor:string;attempts:number;at:number;exhausted?:boolean;notSubmitted?:true}
export interface WakeReservation extends WakeBudget {error?:string;turnId?:string;completed?:true;after?:number;through?:number;children?:true|string}
export const wakeReservationKey=(wake:WakeReservation)=>JSON.stringify([wake.scope,wake.anchor,wake.at,wake.turnId]);
interface RoomWakeReservations {scope:string;items:WakeReservation[]}
interface WakeSlot {read():WakeReservation|undefined;save(value:WakeReservation|undefined):void}
interface WakeSubmission {scope:string;completed:Set<string>;displaced?:WakeReservation}


export class CodexWakeSignals {
  private active=new Map<string,WakeSubmission>();
  readonly history:CodexWakeHistory;
  constructor(private store:Store,private now=Date.now){this.history=new CodexWakeHistory(store);}
  status(peerId:string):WakeReservation|undefined{return this.store.setting<WakeReservation>('codexWake:'+peerId);}
  pending(peerId:string):WakeReservation|undefined{
    const value=this.status(peerId);
    if(value&&!value.completed)return value;
  }
  inFlight(peerId:string,scope?:string):boolean{
    const work=this.active.get(peerId);
    return !!work&&(scope===undefined||work.scope===scope);
  }
  private roomReservations(peerId:string,scope:string):WakeReservation[]{
    const saved=this.store.setting<RoomWakeReservations>('roomCodexWake:'+peerId);
    return saved?.scope===scope?saved.items:[];
  }
  roomPickupExhausted(peerId:string,current:()=>{scope:string;membershipId:string|null}|undefined):WakeReservation|undefined{
    const saved=this.store.setting<RoomWakeReservations>('roomCodexWake:'+peerId);
    if(!saved)return;

    let room:ReturnType<typeof current>;
    for(const wake of saved.items){
      if(!wake.exhausted)continue;
      if(!room){
        room=current();
        if(!room||room.scope!==saved.scope)return;
      }
      const copy=this.store.rooms.deliveryFor(wake.anchor,peerId);
      if(copy?.membershipId===room.membershipId&&copy.eligibility==='ready'&&copy.state==='accepted')return wake;
    }
  }
  pendingTurnIds(peerId:string,scope:string):string[]{
    const wake=this.pending(peerId),room=this.roomReservations(peerId,scope);
    const values=wake?.scope===scope?[wake,...room]:room;
    return [...new Set(values.flatMap(value=>!value.completed&&value.turnId?[value.turnId]:[]))];
  }

  complete(peerId:string,scope:string,turnId:string,expected?:WakeReservation):boolean{
    if(!turnId)return false;
    const active=this.active.get(peerId);

    if(active?.scope===scope)active.completed.add(turnId);
    const wake=this.pending(peerId),room=this.roomReservations(peerId,scope);
    const matches=(value:WakeReservation)=>value.scope===scope&&value.turnId===turnId&&!value.completed&&(!expected||isDeepStrictEqual(value,expected));
    const common=!!wake&&matches(wake),roomMatch=room.some(matches);
    if(!common&&!roomMatch)return false;
    this.store.transaction(()=>{
      if(common)this.store.setSetting('codexWake:'+peerId,{...wake,completed:true});
      if(roomMatch)this.store.setSetting('roomCodexWake:'+peerId,{scope,items:room.map(value=>matches(value)?{...value,completed:true}:value)});
      this.store.event('wake.completed',{peerId,turnId});
    });
    return true;
  }
  roomChoice(peerId:string,scope:string,anchors:readonly string[],unsettled:(anchor:string)=>boolean):{anchor?:string;hasBudget:boolean}{
    if(this.active.has(peerId))return{hasBudget:true};
    const key='roomCodexWake:'+peerId,saved=this.store.setting<RoomWakeReservations>(key),current=new Set(anchors);
    const previous=saved?.scope===scope?saved.items:[];
    const items=previous.filter(value=>current.has(value.anchor)||unsettled(value.anchor));

    const old=saved?undefined:this.status(peerId);
    if(old?.scope===scope&&current.has(old.anchor))items.push(old);
    if(previous.length!==items.length)this.store.setSetting(key,{scope,items});
    const byAnchor=new Map(items.map(value=>[value.anchor,value]));
    let hasBudget=false;
    for(const anchor of anchors){
      const reservation=byAnchor.get(anchor),state=this.disposition(reservation,scope,anchor);
      if(state!=='waiting'&&state!=='exhausted')return{anchor,hasBudget:true};
      if(state==='waiting'&&reservation!.attempts<CODEX_WAKE_MAX_ATTEMPTS)hasBudget=true;
    }
    return{hasBudget};
  }
  private disposition(previous:WakeReservation|undefined,scope:string,anchor:string,recheck?:(at:number)=>void):'fresh'|'retry'|'waiting'|'exhaust'|'exhausted'{
    if(previous?.scope!==scope||previous.anchor!==anchor)return'fresh';
    if(previous.exhausted)return'exhausted';
    if(this.now()-previous.at<CODEX_WAKE_RETRY_MS){recheck?.(previous.at+CODEX_WAKE_RETRY_MS);return'waiting';}
    return previous.attempts>=CODEX_WAKE_MAX_ATTEMPTS?'exhaust':'retry';
  }
  private pickupFloor(peerId:string,previous:WakeReservation|undefined,first?:string):number{
    if(!previous?.exhausted)return previous?.after??0;
    if(previous.through!==undefined)return previous.through;
    if(previous.after!==undefined)return previous.after;

    return previous.anchor===(first??this.store.firstPendingId(peerId))?this.store.lastPendingOrder(peerId,previous.at):0;
  }

  pickupPending(peerId:string,previous:WakeReservation|undefined):boolean{
    return previous?.through!==undefined&&!previous.exhausted&&this.store.hasPendingInRange(peerId,previous.after??0,previous.through);
  }
  pairPickup(peerId:string,scope:string,first?:string,recheck?:(at:number)=>void):{anchor:string;after:number}|undefined{
    if(this.active.has(peerId)){recheck?.(0);return;}
    const saved=this.status(peerId),previous=saved?.scope===scope?saved:undefined;
    const after=this.pickupFloor(peerId,previous,first);
    const id=after||first===undefined?this.store.firstPendingId(peerId,after):first;
    if(!id)return;
    const anchor=previous&&this.pickupPending(peerId,previous)?previous.anchor:id;
    const state=this.disposition(previous,scope,anchor,recheck);
    if(state!=='waiting'&&state!=='exhausted')return{anchor,after};
  }
  ready(peerId:string,scope:string,target:string|WakeBudget,recheck?:(at:number)=>void):boolean{
    if(this.active.has(peerId)){recheck?.(0);return false;}
    const state=typeof target==='string'?this.disposition(this.status(peerId),scope,target,recheck):this.disposition(target,scope,target.anchor,recheck);
    return state!=='waiting'&&state!=='exhausted';
  }
  clear(peerId:string):void{if(this.status(peerId))this.store.setSetting('codexWake:'+peerId,null);}

  clearPickup(peerId:string):void{
    const saved=this.status(peerId);
    if(saved&&!saved.children)this.store.setSetting('codexWake:'+peerId,null);
  }
  bindChildWake(peerId:string,scope:string,anchor:string,id:string):void{
    const wake=this.pending(peerId);

    if(wake?.scope===scope&&wake.anchor===anchor&&wake.children)
      this.store.setSetting('codexWake:'+peerId,{...wake,children:id});
  }

  childReceipt(peerId:string,scope:string,ids:readonly string[],turnId?:string):void{
    const matches=(wake:WakeReservation)=>wake.scope===scope&&typeof wake.children==='string'&&ids.includes(wake.children)&&!wake.completed;
    const update=(wake:WakeReservation):WakeReservation=>turnId?{...wake,turnId:wake.turnId??turnId}:{...wake,completed:true};
    const wake=this.pending(peerId);
    if(wake&&matches(wake))this.store.setSetting('codexWake:'+peerId,update(wake));
    const work=this.active.get(peerId),old=work?.displaced;
    if(work&&old&&matches(old))this.store.afterCommit('child_wake_receipt',()=>{work.displaced=update(old);});
  }

  settleRejectedBatch(peerId:string,expected:WakeReservation):void{
    if(!expected.notSubmitted||expected.turnId||expected.completed||this.active.has(peerId))return;
    if(isDeepStrictEqual(this.pending(peerId),expected))this.store.setSetting('codexWake:'+peerId,{...expected,completed:true});
  }

  supersede(peerId:string,expected:WakeReservation,start:NonNullable<CodexTurnEvidence['latestStart']>,settled:()=>boolean):boolean{
    if(expected.children||this.active.has(peerId)||start.at<=expected.at||start.at>this.now()||start.turnId===expected.turnId)return false;

    if(!expected.turnId&&(start.previousAt===undefined||start.previousAt<=expected.at))return false;
    const current=this.pending(peerId);
    if(!current||wakeReservationKey(current)!==wakeReservationKey(expected)||current.attempts!==expected.attempts||!settled())return false;
    this.store.transaction(()=>{
      this.store.setSetting('codexWake:'+peerId,{...current,completed:true});
      this.store.event('wake.superseded',{peerId,turnId:current.turnId,laterTurnId:start.turnId});
    });
    return true;
  }

  refreshReservations(peerId:string):WakeReservation[]{
    const common=this.pending(peerId),room=this.store.setting<RoomWakeReservations>('roomCodexWake:'+peerId);
    return [...(common?[common]:[]),...(room?.items??[]).filter(item=>!item.completed)];
  }

  retireUnconfirmed(peerId:string,expected:readonly WakeReservation[]):void{
    const matches=(item:WakeReservation)=>expected.some(old=>isDeepStrictEqual(old,item));
    const common=this.pending(peerId);
    if(common&&matches(common))this.clear(peerId);
    const key='roomCodexWake:'+peerId,room=this.store.setting<RoomWakeReservations>(key);
    if(room){
      const items=room.items.filter(item=>item.completed||!matches(item));
      if(items.length!==room.items.length)this.store.setSetting(key,{scope:room.scope,items});
    }
  }
  restartCandidate(peerId:string,scope:string):WakeReservation|undefined{
    const value=this.pending(peerId);
    if(!this.active.has(peerId)&&value?.scope===scope&&!value.children&&value.attempts===1&&value.error===undefined&&!value.exhausted)return value;
  }
  settleQuiesced(peerId:string,expected:WakeReservation,terminalTurnId?:string):boolean{
    if(expected.turnId&&expected.turnId!==terminalTurnId)return false;
    const current=this.restartCandidate(peerId,expected.scope);
    if(!current||wakeReservationKey(current)!==wakeReservationKey(expected))return false;
    this.clear(peerId);this.store.event('wake.quiesced',{peerId,attempts:current.attempts,turnId:current.turnId});return true;
  }
  async signal(peerId:string,scope:string,target:string|WakeBudget,submit:(accepted:(turnId:string)=>void)=>Promise<void|false>,pickupAfter?:number|'children'):Promise<void>{
    return this.reserve(peerId,scope,target,{
      read:()=>this.status(peerId),
      save:value=>this.store.setSetting('codexWake:'+peerId,value??null),
    },submit,pickupAfter==='children'?undefined:pickupAfter,pickupAfter==='children');
  }
  async signalRoom(peerId:string,scope:string,anchor:string,submit:(accepted:(turnId:string)=>void)=>Promise<void|false>):Promise<void>{
    return this.reserve(peerId,scope,anchor,{
      read:()=>this.roomReservations(peerId,scope).find(item=>item.anchor===anchor),
      save:value=>{
        const other=this.roomReservations(peerId,scope).filter(item=>item.anchor!==anchor);
        const items=value?[...other,value]:other;
        this.store.setSetting('roomCodexWake:'+peerId,items.length?{scope,items}:null);
      },
    },submit);
  }
  private async reserve(peerId:string,scope:string,target:string|WakeBudget,slot:WakeSlot,submit:(accepted:(turnId:string)=>void)=>Promise<void|false>,pickupAfter?:number,children=false):Promise<void>{
    if(this.active.has(peerId))return;
    const work:WakeSubmission={scope,completed:new Set()};
    this.active.set(peerId,work);
    try{
      const saved=slot.read(),anchor=typeof target==='string'?target:target.anchor;

      const previous=typeof target==='string'||saved?.scope===scope&&saved.anchor===anchor&&
        (saved.exhausted||saved.attempts>target.attempts)?saved:target;
      const state=this.disposition(previous,scope,anchor);
      if(state==='waiting'||state==='exhausted')return;

      const after=pickupAfter??this.pickupFloor(peerId,saved?.scope===scope?saved:undefined);
      if(state==='exhaust'){

        const receipt:WakeReservation=saved?.scope===scope&&saved.anchor===anchor&&saved.attempts===previous!.attempts?saved:previous!;
        slot.save({...receipt,...(after?{after}:{}),...(children&&!receipt.children?{children:true}:{}),exhausted:true});
        this.store.event('wake.exhausted',{peerId,anchor,attempts:receipt.attempts});
        return;
      }
      const reservation:WakeReservation={scope,anchor,attempts:state==='retry'?previous!.attempts+1:1,at:this.now()};
      if(children)reservation.children=true;
      if(after)reservation.after=after;
      if(pickupAfter!==undefined)reservation.through=Math.max(state==='retry'?saved?.through??0:0,this.store.lastPendingOrder(peerId));
      work.displaced=saved;
      slot.save(reservation);
      const restore=()=>{
        const old=work.displaced;
        slot.save(old?.scope===scope&&old.turnId&&work.completed.has(old.turnId)?{...old,completed:true}:old);
      };
      const pending=()=>{
        const value=slot.read();
        return value?.scope===scope&&value.anchor===anchor&&value.at===reservation.at&&!value.completed?value:undefined;
      };
      try{
        const accepted=(turnId:string)=>{
          const value=pending();if(!turnId||!value||value.turnId||this.active.get(peerId)!==work)return;
          slot.save({...value,turnId});
          if(work.completed.has(turnId))this.complete(peerId,scope,turnId);
        };
        if(await submit(accepted)===false&&pending())restore();
      }
      catch(error){
        const value=pending();if(!value)return;
        if(error instanceof CodexSubmissionCancelled&&!value.turnId){restore();return;}
        const identity=isCodexIdentityError(error);
        if(!value.turnId&&identity&&(error as {uncertain?:boolean}).uncertain===false){
          restore();
          throw error;
        }
        const detail=redactDiagnosticText(describeError(error)).slice(0,1200);

        const rejected=!value.turnId&&(error as {uncertain?:boolean}|null)?.uncertain===false&&(state==='fresh'||previous?.notSubmitted);
        slot.save({...value,error:detail,...(rejected?{notSubmitted:true as const}:{})});
        this.store.event(rejected?'wake.rejected':'wake.unknown',{peerId,error:detail});
        if(identity)throw error;
      }
    }finally{this.active.delete(peerId);}
  }
}
