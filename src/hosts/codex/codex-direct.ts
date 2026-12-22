import type { CodexAdapter, CodexContextReceipt } from './adapter.js';
import {randomUUID} from 'node:crypto';
import {isDeepStrictEqual} from 'node:util';
import type {PairAttempt,Store} from '../../storage/store.js';
import {BridgeError,CodexSubmissionCancelled,DeliveryError,describeError} from '../../shared/errors.js';
import {type Endpoint,type Message,type Peer} from '../../types.js';
import type {CooperationMembership} from '../../shared/room-model.js';
import {directMemberScope} from '../../shared/codex-delivery-scope.js';
export {directScope} from '../../shared/codex-delivery-scope.js';
import {catchUpCodexHistory,type HistoryCursor} from './codex-history.js';
import {catchUpCodexTurnEvidence} from './codex-turn-evidence.js';
import {injectionSourceId,pairCallId} from './pair-call.js';
import { memberEnabled } from '../../broker/member-control.js';
import { hostingGate } from '../../broker/recovery/session-hosting.js';
import { codexThreadIdle } from './codex-thread-state.js';
import {isCodexIdentityError} from './codex-client-identity.js';
import { redactDiagnosticText } from '../../shared/diagnostic-redaction.js';
import type {CodexFunctionOutput,RoomReceiptToken,RoomWakeGrant} from '../host-contract.js';


export interface CodexDeliveryLedger {
  scope(peerId:string):string|undefined;
  message(id:string):Message;
  claim(id:string,attempts:number,endpoint:Endpoint):boolean|CodexClaim;
  transition(id:string,state:Message['state'],evidence?:string,error?:string,expected?:CodexClaim):unknown;
  canContinue?(source:WakeSource,phase:'inject'|'continue'):boolean;
  admitContinuation?(sources:readonly WakeSource[]):RoomWakeGrant|undefined;
  cancelClaim?(id:string,expected:CodexClaim):unknown;
  withdrawBatch?(receipt:RoomReceiptToken):boolean;
  batch?(receipt:RoomReceiptToken,claims:readonly {id:string;claim:CodexClaim}[],notices:readonly string[],noticeAttempts?:Record<string,string>):void;
  readAfterChange?(since:number):Promise<readonly CodexContextReceipt[]>;
  observedAfterChange?(receipt:CodexContextReceipt,original:{id:string;claim:CodexClaim;token:RoomReceiptToken}):void;
}
export interface RoomInjectionOutput {wire:CodexFunctionOutput;noticeIds:readonly string[];noticeAttempts?:Record<string,string>;noticeOrdinal?:number;imageScope?:string;referencesIfRevoked?:()=>CodexFunctionOutput|undefined;onInjected?:(replaced:boolean)=>void}

export interface CodexClaim {attempts:number;epoch:string|null;previous?:{epoch:string|null;updatedAt:number}}
interface WakeSource {id:string;notice?:boolean;noticeAttempt?:string;expected?:Pick<CodexClaim,'attempts'|'epoch'>;roomReceipt?:RoomReceiptToken}
interface Attempt extends WakeSource {callId:string;waitingTurn?:string;waitingRoute?:string;at?:number;checks?:number;historyCursor?:HistoryCursor;imageScope?:string;expected?:CodexClaim}
interface Continuation {anchor:string;notice?:boolean;baseline?:string;attempts:number;at:number;uncertain?:boolean;parkedUncertain?:boolean;error?:string;imageScopes?:string[];sources?:WakeSource[]}
interface ImageReceipt {baseline?:string;scopes:string[]}
interface Reservation {scope:string;attempts:Attempt[];continuation?:Continuation;imageReceipt?:ImageReceipt;parked?:string[];checkedAt?:number;wait?:{route?:string;native_status:string;active_flags:string[];turn_id?:string;since:number;message:string}}
const RECEIPT_GRACE_MS=3000,RECHECK_MS=10000,RETRY_MS=30000;
const key=(peerId:string)=>'codexDirect:'+peerId;
const pendingReservation=(value:Reservation|undefined)=>!!value&&(value.attempts.length>0||
  !!value.continuation&&(value.continuation.attempts<3||!!value.continuation.uncertain));
export const uncertainContinuation=(item:Continuation)=>!!(item.attempts&&(item.uncertain||item.parkedUncertain));
const scope=(peer:Peer,endpoint:Endpoint)=>JSON.stringify([peer.sessionId,endpoint.epoch]);
const identity=(peer:Peer,endpoint:Endpoint,pairId:string|undefined)=>JSON.stringify([pairId,scope(peer,endpoint)]);
const nativeRoute=(endpoint:Endpoint)=>JSON.stringify([endpoint.address,endpoint.bindingEpoch,endpoint.runtimeId,endpoint.native?.pid??endpoint.pid,endpoint.native?.procStart??endpoint.procStart]);
const matchesReceipt=(value:CodexContextReceipt,source:WakeSource,callId:string)=>value.callId===callId&&value.messageId===source.id&&
  (source.roomReceipt?value.roomReceipt?.id===source.roomReceipt.id&&value.roomReceipt.anchor===source.roomReceipt.anchor:!value.roomReceipt);

const sameCursor=(a:HistoryCursor|undefined,b:HistoryCursor)=>!!a&&a.offset===b.offset&&a.seam===b.seam&&
  a.dev===b.dev&&a.ino===b.ino&&a.exactDev===b.exactDev&&a.exactIno===b.exactIno&&a.birthtimeNs===b.birthtimeNs;


function takeContinuation(value:Reservation,turnId:string,submittedOnly=false):string[]|undefined{
  const {continuation, imageReceipt}=value;
  let scopes:string[]|undefined;
  if(continuation&&turnId!==continuation.baseline&&(!submittedOnly||continuation.attempts>0)){
    scopes=continuation.imageScopes??[];
    delete value.continuation;
  }
  if(imageReceipt&&turnId!==imageReceipt.baseline){
    scopes=[...(scopes??[]),...imageReceipt.scopes];
    delete value.imageReceipt;
  }
  return scopes;
}


export class CodexDirectDelivery {
  private active=new Map<string,{scope:string;physicalRoute:string;readyDuringRead:boolean}>();
  private readonly ledger:CodexDeliveryLedger;
  constructor(private store:Store,private adapter:Pick<CodexAdapter,'injectionState'|'inject'|'continueInjected'>,ledger?:CodexDeliveryLedger,private batchOutput=false){
    this.ledger=ledger??{scope:id=>store.pairFor(id)?.id,message:id=>store.message(id),
      claim:(id,attempts,endpoint)=>store.claimPair(id,attempts,endpoint),
      transition:(id,state,evidence,error,expected)=>expected&&store.settlePairAttempt(id,expected,state,evidence,error),
      canContinue:({id,expected},phase)=>{
        if(!expected)return phase==='continue';
        const current=store.pairAttempt(id,expected);
        return !!current&&(phase==='inject'?current.state==='sending':['sending','unknown','runtimeQueued','contextObserved'].includes(current.state));
      }};
  }
  static pending(store:Store,peerId:string):boolean{return pendingReservation(store.setting<Reservation>(key(peerId)));}
  pending(peerId:string):boolean{return CodexDirectDelivery.pending(this.store,peerId);}
  pendingFor(peer:Peer,endpoint:Endpoint,member:CooperationMembership):boolean{
    const reservation=this.restartReservation(peer,endpoint,member);
    return !!reservation?.matches&&pendingReservation(reservation.value);
  }

  recoverContinuations():void{
    for(const name of this.store.settingKeys('codexDirect')){
      const record=this.store.setting<Reservation>(name),item=record?.continuation;
      if(item&&item.attempts>=3&&item.uncertain===false&&item.parkedUncertain===undefined){
        item.parkedUncertain=true;
        this.store.setSetting(name,record);
      }
    }
  }
  inFlight(peerId:string):boolean{return this.active.has(peerId);}
  status(peerId:string):Reservation|undefined{return this.store.setting(key(peerId));}

  pairRestartCursor(peerId:string,snapshot:ReadonlyMap<string,PairAttempt>):HistoryCursor|undefined{
    if(!snapshot.size)return;
    const attempts=new Map(this.status(peerId)?.attempts.filter(a=>!a.notice&&!a.roomReceipt).map(a=>[a.id,a]));
    let cursor:HistoryCursor|undefined;
    for(const [id,copy] of snapshot){
      const entry=attempts.get(id);
      if(!entry?.historyCursor||entry.expected?.attempts!==copy.attempts||entry.expected.epoch!==copy.epoch||
        entry.callId!==pairCallId(id,copy.attempts)||cursor&&!sameCursor(cursor,entry.historyCursor))return;
      cursor=entry.historyCursor;
    }
    return cursor;
  }

  restartReservation(peer:Peer,endpoint:Endpoint,member?:CooperationMembership){
    const value=this.status(peer.id);
    if(!value?.attempts.length&&!value?.continuation)return;
    const room=member&&directMemberScope(member);
    return {value,matches:!!room&&value.scope===identity(peer,endpoint,room)};
  }

  async reconcileIdentity(peer:Peer,endpoint:Endpoint,member:CooperationMembership,history:()=>string|undefined,guard:()=>void,
    observed:(receipt:CodexContextReceipt,noticeAttempt?:string)=>boolean,continued:(turnId:string)=>void):Promise<void>{
    const original=this.restartReservation(peer,endpoint,member);
    if(!original?.matches||!peer.sessionId)return;
    const {value}=original,notices=value.attempts.filter(item=>item.notice);
    const pending=value.continuation;
    if(!pending&&!notices.length)return;
    guard();
    const file=history();
    if(!file)return;
    const current=()=>{guard();return isDeepStrictEqual(value,this.status(peer.id));};
    const evidence=await catchUpCodexTurnEvidence(file,peer.sessionId,current);
    if(evidence.status!=='supported'||!evidence.caughtUp||!current())return;
    const turns=evidence.turns.filter(turn=>turn.sampledInjection&&turn.completedAt<=Date.now());
    if(!turns.length)return;

    const since=Math.min(pending?.at??Infinity,...notices.map(item=>item.at??0));
    const result=await catchUpCodexHistory(file,peer.sessionId,since);
    if(result.status!=='supported'||!result.complete||!current())return;
    const sampled=(callId:string,at:number|undefined,sources:readonly WakeSource[],baseline?:string)=>{

      if(at===undefined)return;
      const receipt=result.receipts.find(item=>sources.some(source=>matchesReceipt(item,source,callId)));
      if(!receipt)return;
      const turn=turns.find(item=>item.turnId!==baseline&&item.startedAt>at&&
        item.sampledInjection?.messageId===injectionSourceId(callId)&&item.sampledInjection.itemId===receipt.itemId);
      if(turn)return{receipt,turnId:turn.turnId};
    };
    const resume=pending&&sampled(pending.anchor,pending.at,pending.sources??[{id:injectionSourceId(pending.anchor)}],pending.baseline);
    this.store.transaction(()=>{
      const attempts=value.attempts.filter(item=>{
        if(!item.notice)return true;
        const proof=sampled(item.callId,item.at,[item]);
        return !proof||!observed(proof.receipt,item.noticeAttempt);
      });
      if(attempts.length!==value.attempts.length)this.store.setSetting(key(peer.id),{...value,attempts});
      if(resume)continued(resume.turnId);
    });
  }
  currentWait(peer:Peer,endpoint:Endpoint,member:CooperationMembership){
    const record=this.status(peer.id);
    const room=directMemberScope(member);
    if(!record?.wait||record.scope!==identity(peer,endpoint,room)||record.wait.route!==nativeRoute(endpoint))return;
    const {native_status,active_flags,turn_id,message}=record.wait;
    return{native_status,active_flags,...(turn_id?{turn_id}:{}),message};
  }
  private canCheck(value:Reservation|undefined,route:string,endpoint:Endpoint,hasNewMessages:boolean,recheck?:(at:number)=>void):boolean{
    if(!value||value.scope!==route)return true;
    const waiting=value.wait?.route===nativeRoute(endpoint),continuation=value.continuation;
    if(!waiting&&hasNewMessages)return true;
    let at:number;
    if(waiting||value.attempts.length||continuation?.attempts===0&&!continuation.uncertain){
      if(value.checkedAt===undefined)return true;
      at=value.checkedAt+RECHECK_MS;
    }else{
      if(!continuation||continuation.attempts>=3&&!continuation.uncertain)return false;
      at=continuation.at+RETRY_MS;
    }
    if(Date.now()>=at)return true;
    recheck?.(at);
    return false;
  }
  ready(peer:Peer,endpoint:Endpoint,pairId:string,hasMessages:boolean,recheck?:(at:number)=>void):boolean{
    if(this.active.has(peer.id)){recheck?.(0);return false;}
    return this.canCheck(this.status(peer.id),identity(peer,endpoint,pairId),endpoint,hasMessages,recheck);
  }
  continuationUncertain(peer:Peer,endpoint:Endpoint,pairId:string):boolean{
    const value=this.status(peer.id);
    return value?.scope===identity(peer,endpoint,pairId)&&value.continuation?.uncertain===true;
  }
  nativeReady(peer:Peer,endpoint:Endpoint,pairId:string):boolean{
    const scope=identity(peer,endpoint,pairId),route=nativeRoute(endpoint),running=this.active.get(peer.id);
    if(running?.scope===scope&&running.physicalRoute===route)running.readyDuringRead=true;
    const value=this.status(peer.id);
    if(value?.scope===scope&&value.checkedAt!==undefined&&(value.wait?value.wait.route===route:value.continuation?.attempts===0&&!value.continuation.uncertain)){
      delete value.checkedAt;this.store.setSetting(key(peer.id),value);return true;
    }
    return false;
  }
  continued(peer:Peer,endpoint:Endpoint,turnId:string,submittedOnly=false):readonly string[]{
    const value=this.status(peer.id);
    if(!value?.continuation&&!value?.imageReceipt)return[];
    const member=this.store.cooperationFor(peer.id);
    if(!member||value.scope!==identity(peer,endpoint,directMemberScope(member)))return[];
    const scopes=takeContinuation(value,turnId,submittedOnly);
    if(scopes)this.store.setSetting(key(peer.id),value);
    return scopes??[];
  }
  async deliver(peer:Peer,endpoint:Endpoint,messages:(Message&{notice?:boolean})[],output:(message:Message&{notice?:boolean},batch:readonly (Message&{notice?:boolean})[],roomReceipt?:RoomReceiptToken)=>Promise<CodexFunctionOutput|RoomInjectionOutput|undefined>,guard:()=>boolean,observed:(receipt:CodexContextReceipt,expected?:CodexClaim,noticeAttempt?:string)=>unknown,noticeCanContinue:(id:string,noticeAttempt?:string)=>boolean=()=>true,continued?:(turnId:string,scopes:readonly string[])=>void,notSubmitted?:(id:string,noticeAttempt?:string)=>void,noticeCurrent?:(id:string,attemptId:string)=>boolean,noticeUnknown?:(id:string,attemptId:string)=>void):Promise<void>{
    if(hostingGate(this.store,peer))return;
    const enabled=()=>memberEnabled(this.store,this.store.peer(peer.id));if(!enabled())return;
    if(this.active.has(peer.id))return;
    const scopeId=this.ledger.scope(peer.id),route=identity(peer,endpoint,scopeId),physical=nativeRoute(endpoint),running={scope:route,physicalRoute:physical,readyDuringRead:false};
    const pairCurrent=()=>{
      const pair=this.store.pairFor(peer.id),current=this.store.peer(peer.id),active=this.store.endpoint(peer.id),binding=this.store.bindings.current(peer.id);
      return !!pair&&pair.id===scopeId&&!pair.paused&&current.sessionId===peer.sessionId&&memberEnabled(this.store,current)&&
        memberEnabled(this.store,this.store.peer(pair.claude))&&!!active&&!active.pendingContext&&active.epoch===endpoint.epoch&&
        !binding?.transitioning&&binding?.epoch===active.bindingEpoch&&nativeRoute(active)===physical;
    };
    const allowed=()=>guard()&&(this.batchOutput||pairCurrent());
    const current=()=>this.batchOutput?guard():pairCurrent();
    const canContinue=(source:WakeSource,phase:'inject'|'continue')=>source.notice?noticeCanContinue(source.id,source.noticeAttempt):this.ledger.canContinue?.(source,phase)??true;
    const authorize=(sources:readonly WakeSource[],phase:'inject'|'continue')=>()=>{
      if(!allowed())throw new DeliveryError('room_route_changed','收件上下文已变化，未提交原生请求。');
      if(phase==='inject'&&noticeCurrent&&sources.some(s=>s.notice&&s.noticeAttempt&&!noticeCurrent(s.id,s.noticeAttempt)))
        throw new DeliveryError('room_turn_unneeded','整批通知中存在失效分量，未提交原生请求。');
      if(!sources.some(source=>canContinue(source,phase)))throw new DeliveryError('room_turn_unneeded','当前已无需开启新轮次，未提交原生请求。');
    };
    const submitted:Attempt[]=[];
    this.active.set(peer.id,running);
    try{
      if(!scopeId||!current())return;
      const previous=this.status(peer.id);
      if(previous&&previous.scope!==route){
        this.store.setSetting(key(peer.id),null);
        if(previous.wait)this.store.deliveryChanged(peer.id);
        return;
      }
      const reservation:Reservation=previous??{scope:route,attempts:[]},save=()=>this.store.setSetting(key(peer.id),reservation);

      const currentPairAttempt=(attempt:Attempt)=>{
        const current=this.store.pairAttempt(attempt.id,attempt.expected);
        return current?.pairId===scopeId&&current?.to===peer.id&&current.state!=='accepted'&&
          attempt.callId===pairCallId(attempt.id,current.attempts);
      };
      if(!this.batchOutput){
        const live=reservation.attempts.filter(attempt=>attempt.notice||currentPairAttempt(attempt));
        if(live.length!==reservation.attempts.length){reservation.attempts=live;save();}
      }
      const continuationCanRun=(continuation:Continuation)=>{
        if(continuation.sources)return continuation.sources.some(source=>canContinue(source,'continue'));
        const id=continuation.anchor.slice('nxbridge-'.length);let message=continuation.notice===false;
        if(continuation.notice===undefined)try{message=this.ledger.message(id).to===peer.id;}catch(error){if(!(error instanceof BridgeError)||error.code!=='message_missing')throw error;}
        return message?canContinue({id},'continue'):noticeCanContinue(id);
      };
      const cancelContinuation=(item:Continuation)=>{
        if(item.attempts>0&&item.imageScopes?.length){
          const prior=reservation.imageReceipt;
          reservation.imageReceipt={baseline:item.baseline,scopes:[...new Set([...(prior?.baseline===item.baseline?prior?.scopes??[]:[]),...item.imageScopes])]};
        }
        delete reservation.continuation;save();
      };

      const old=reservation.continuation;
      const cancelled=old&&!continuationCanRun(old);
      if(cancelled)cancelContinuation(old);
      if(!(cancelled&&reservation.imageReceipt)&&!this.canCheck(reservation,route,endpoint,messages.some(message=>!reservation.attempts.some(attempt=>attempt.id===message.id))))return;
      const historyOptions=()=>{

        if(reservation.attempts.some(value=>!value.historyCursor))return{since:Math.min(...reservation.attempts.map(value=>value.at??0))};
        const cursors=reservation.attempts.flatMap(value=>value.historyCursor?[value.historyCursor]:[]).sort((a,b)=>a.offset-b.offset);return cursors.length?{cursor:cursors[0]}:{tail:true};
      };
      let checkedCursor:HistoryCursor|undefined;
      const readState=async()=>{
        running.readyDuringRead=false;
        reservation.checkedAt=Date.now();
        if(previous)save();
        const turnIds=reservation.attempts.flatMap(attempt=>attempt.waitingTurn?[attempt.waitingTurn]:[]);

        const newDelivery=!reservation.attempts.length&&!reservation.continuation&&!reservation.imageReceipt;
        const options=historyOptions();
        checkedCursor=options.cursor;
        try{return await this.adapter.injectionState(peer,endpoint,{...options,turnIds,newDelivery});}
        finally{

          if(reservation.continuation||reservation.imageReceipt){
            const saved=this.status(peer.id);
            if(saved?.scope===route){
              if(!saved.continuation)delete reservation.continuation;
              if(!saved.imageReceipt)delete reservation.imageReceipt;
            }
          }

          if(running.readyDuringRead&&current()){delete reservation.checkedAt;if(previous||reservation.attempts.length)save();}
        }
      };
      let state=await readState();
      const receiptFor=(attempt:Attempt,receipts:readonly CodexContextReceipt[]=state.history.receipts)=>receipts.find(value=>matchesReceipt(value,attempt,attempt.callId));
      const observeAfterChange=(attempts:readonly Attempt[],receipts:readonly CodexContextReceipt[])=>{

        if(this.batchOutput||this.store.pairFor(peer.id)?.id!==scopeId)for(const attempt of attempts){
          if(attempt.notice||!attempt.expected)continue;
          const receipt=receiptFor(attempt,receipts);
          if(!receipt)continue;
          if(!this.batchOutput)observed(receipt,attempt.expected);
          else if(attempt.roomReceipt)this.ledger.observedAfterChange?.(receipt,{id:attempt.id,claim:attempt.expected,token:attempt.roomReceipt});
        }
      };
      const canReconcile=()=>{
        if(!enabled())return false;
        if(current())return true;
        observeAfterChange(reservation.attempts,state.history.receipts);
        return false;
      };
      if(!canReconcile())return;
      const latest=()=>state.thread.turns?.at(-1),idle=()=>codexThreadIdle(state.thread);
      const confirmContinuation=(turnId:string)=>{
        const scopes=takeContinuation(reservation,turnId,true);
        if(!scopes)return;
        const consume=()=>{continued?.(turnId,scopes);save();};
        if(scopes.length)this.store.transaction(consume);
        else consume();
      };
      const recordWait=()=>{

        if(!this.batchOutput){
          const target=this.store.getPeer(peer.id),active=this.store.endpoint(peer.id),member=this.store.cooperationFor(peer.id);
          if(!target||!active||member?.kind!=='pair'||identity(target,active,member.id)!==route||nativeRoute(active)!==physical)return;
        }
        if(idle()){
          if(reservation.wait){delete reservation.wait;save();this.store.deliveryChanged(peer.id);this.store.event('codex.delivery.resumed',{peerId:peer.id});}
          return;
        }
        const turn=state.thread.turns?.find(turn=>turn.status==='inProgress'),facts={native_status:state.thread.status?.type??'unknown',active_flags:state.thread.status?.activeFlags??[],...(turn?{turn_id:turn.id}:{})};
        if(reservation.wait?.route===physical&&reservation.wait.native_status===facts.native_status&&JSON.stringify(reservation.wait.active_flags)===JSON.stringify(facts.active_flags)&&reservation.wait.turn_id===facts.turn_id)return;
        const wait={...facts,since:Date.now(),message:'原生 Codex 尚未空闲（'+facts.native_status+(facts.active_flags.length?'；'+facts.active_flags.join(', '):'')+(turn?'；轮次 '+turn.id+' 仍在运行':'')+'）；消息保留，等待原生任务或输入处理完成后继续投递。'};
        reservation.wait={...wait,route:physical};save();this.store.deliveryChanged(peer.id);this.store.event('codex.delivery.wait',{peerId:peer.id,...wait});
      };
      recordWait();
      const reconcile=()=>{

        const turnId=latest()?.id;
        if(turnId)confirmContinuation(turnId);
        if(reservation.continuation&&!continuationCanRun(reservation.continuation))cancelContinuation(reservation.continuation);
        for(const attempt of [...reservation.attempts]){
          if(!this.batchOutput&&!attempt.notice&&!currentPairAttempt(attempt)){
            reservation.attempts=reservation.attempts.filter(value=>value!==attempt);save();continue;
          }
          const candidate=receiptFor(attempt);
          const receipt=candidate&&(!this.batchOutput||observed(candidate)!==false)?candidate:undefined;
          if(receipt){
            reservation.attempts=reservation.attempts.filter(value=>value!==attempt);
            const current=reservation.continuation;
            const actionable=canContinue(attempt,'continue');
            if(actionable&&(!current||current.attempts>=3&&!current.uncertain))reservation.continuation={anchor:attempt.callId,notice:attempt.notice===true,baseline:latest()?.id,attempts:0,at:0};
            else if(current&&!attempt.notice&&actionable){
              if(current.notice){current.attempts=0;if(!current.uncertain){current.at=0;current.baseline=latest()?.id;}}
              current.anchor=attempt.callId;current.notice=false;
            }
            if(actionable&&reservation.continuation){
              const sources=reservation.continuation.sources??=[];
              const {id,notice,noticeAttempt,expected,roomReceipt}=attempt;
              if(!sources.some(source=>source.id===id&&!!source.notice===!!notice&&source.noticeAttempt===noticeAttempt))sources.push({id,notice,noticeAttempt,roomReceipt,
                ...(expected?{expected:{attempts:expected.attempts,epoch:expected.epoch}}:{})});
            }
            if(attempt.imageScope&&reservation.continuation){
              const scopes=reservation.continuation.imageScopes??=[];
              if(!scopes.includes(attempt.imageScope))scopes.push(attempt.imageScope);
            }
            save();if(!this.batchOutput)observed(receipt,attempt.expected,attempt.noticeAttempt);
          }else if(!this.batchOutput&&!attempt.notice&&attempt.expected&&attempt.waitingRoute===physical&&
            attempt.expected.epoch===(endpoint.bindingEpoch??endpoint.epoch)&&attempt.historyCursor&&sameCursor(checkedCursor,attempt.historyCursor)&&
            Date.now()-(attempt.at??Date.now())>=RECEIPT_GRACE_MS&&state.history.status==='supported'&&state.history.complete===true&&
            !state.history.calls.includes(attempt.callId)&&attempt.waitingTurn&&idle()&&
            state.thread.turns?.some(turn=>turn.id===attempt.waitingTurn&&['interrupted','completed','failed'].includes(turn.status))&&allowed()){

            this.store.settlePairAttempt(attempt.id,attempt.expected,'dropped','原生轮次已结束且成对调用未进入持久历史，继续原编号投递');
            reservation.attempts=reservation.attempts.filter(value=>value!==attempt);save();
          }else{
            if(!attempt.notice&&Date.now()-(attempt.at??Date.now())>=RECEIPT_GRACE_MS&&this.ledger.message(attempt.id).state==='sending')
              this.ledger.transition(attempt.id,'unknown','注入已请求，尚无完整原生持久历史证明',undefined,attempt.expected);
            const waiting=state.thread.turns?.find(turn=>turn.id===attempt.waitingTurn);
            if(attempt.waitingTurn&&(!idle()||waiting&&!['interrupted','completed','failed'].includes(waiting.status)))continue;

            if(state.history.scanning||Date.now()-(attempt.at??Date.now())<RETRY_MS)continue;

            if(!this.batchOutput&&attempt.waitingRoute===physical&&attempt.historyCursor&&!sameCursor(checkedCursor,attempt.historyCursor))continue;
            attempt.checks=(attempt.checks??0)+1;
            if(attempt.checks>=3){reservation.parked=[...(reservation.parked??[]),attempt.id];reservation.attempts=reservation.attempts.filter(value=>value!==attempt);this.store.event('codex.injection.unknown',{peerId:peer.id,id:attempt.id});}
            save();
          }
        }
      };
      reconcile();
      const continuation=reservation.continuation;
      if(continuation?.uncertain&&idle()&&Date.now()-continuation.at>=RETRY_MS){

        if(continuation.attempts>=3)continuation.parkedUncertain=true;
        continuation.uncertain=false;save();
      }
      if(!idle()||!allowed())return;
      const acknowledged=new Set<Attempt>();
      const finishBatch=async()=>{
        if(!enabled())return;
        if(!current()){

          const since=submitted.find(attempt=>attempt.roomReceipt&&!attempt.notice)?.at;
          if(since!==undefined&&this.ledger.readAfterChange){
            const receipts=await this.ledger.readAfterChange(since);
            if(receipts.length&&enabled())observeAfterChange(submitted,receipts);
          }
          return;
        }
        if(submitted.length){
          state=await readState();if(!canReconcile())return;recordWait();
          const active=latest();
          if(!idle()&&active?.status==='inProgress')for(const attempt of submitted){
            if(!this.batchOutput&&!acknowledged.has(attempt))continue;
            attempt.waitingTurn=active.id;
            if(!this.batchOutput)attempt.waitingRoute=physical;
          }
          save();reconcile();if(!idle()||!allowed())return;
        }
        const start=reservation.continuation;if(!start||!allowed()||start.uncertain||start.attempts>=3||Date.now()-start.at<30000&&start.attempts>0)return;
        if(!continuationCanRun(start)){cancelContinuation(start);return;}
        const before={...start};
        start.attempts++;start.at=Date.now();start.baseline=latest()?.id;start.uncertain=true;save();
        let grant:RoomWakeGrant|undefined;
        try{
          const sources=start.sources??[{id:start.anchor.slice('nxbridge-'.length),notice:start.notice}];
          const verify=authorize(sources,'continue');

          const beforeSubmit=this.ledger.admitContinuation?()=>{
            verify?.();
            grant=this.ledger.admitContinuation!(sources);
            if(!grant)throw new DeliveryError('room_turn_unneeded','当前已无需开启新轮次，未提交原生请求。');
          }:verify;
          const turnId=await this.adapter.continueInjected(peer,endpoint,start.notice?'notice':'partner',beforeSubmit);
          grant?.sent?.(turnId);
          if(!enabled()||!current())return;
          confirmContinuation(turnId);
        }
        catch(error){
          if((error as {uncertain?:boolean}).uncertain===false)grant?.unsent?.();else grant?.sent?.();
          const live=this.status(peer.id),pending=live?.continuation;
          if(live?.scope!==route||pending?.anchor!==start.anchor||pending.attempts!==start.attempts||pending.at!==start.at||!pending.uncertain)return;
          if(error instanceof CodexSubmissionCancelled){

            live.continuation=before;this.store.setSetting(key(peer.id),live);
            return;
          }
          if(!enabled()||!current())return;
          if(error instanceof DeliveryError&&error.code==='room_turn_unneeded'&&!error.uncertain){cancelContinuation(before);return;}
          start.error=redactDiagnosticText(describeError(error)).slice(0,1200);
          start.uncertain=(error as {uncertain?:boolean}).uncertain!==false;
          if(!start.uncertain&&start.attempts>=3)start.parkedUncertain=false;
          save();this.store.event('codex.continuation.failed',{peerId:peer.id,error:start.error,uncertain:start.uncertain});
          if(isCodexIdentityError(error))throw error;
        }
      };
      let identityRejected=false;
      try{
      const eligible=messages.flatMap<Message&{notice?:boolean}>(message=>{
        if(reservation.attempts.some(value=>value.id===message.id))return[];
        if(message.notice)return[message];
        const current=this.batchOutput?this.ledger.message(message.id):this.store.pairAttempt(message.id);
        return current?.state==='accepted'?[current.attempts===message.attempts||this.batchOutput?message:{...message,attempts:current.attempts}]:[];
      });
      for(const batch of this.batchOutput?[eligible]:eligible.map(message=>[message])){
        const message=batch[0];if(!message)continue;
        const roomReceipt=this.batchOutput?{id:randomUUID(),anchor:message.id}:undefined;
        const prepared=await output(message,batch,roomReceipt);if(prepared===undefined)continue;
        const packet=typeof prepared==='object'&&'wire'in prepared?prepared:undefined,body=packet?packet.wire:prepared as CodexFunctionOutput;
        const selected=packet?batch.filter(item=>!item.notice||packet.noticeIds.includes(item.id)):batch;
        const notices=selected.filter(item=>item.notice).map(item=>item.id),cancelNotices=()=>{for(const id of notices)notSubmitted?.(id,packet?.noticeAttempts?.[id]);};
        if(!selected.length)continue;
        if(!allowed()||notices.some(id=>{
          const attempt=packet?.noticeAttempts?.[id];
          return attempt&&noticeCurrent?.(id,attempt)===false;
        })){cancelNotices();continue;}

        const attempts:Attempt[]=selected.map(item=>({id:item.id,callId:roomReceipt?'nxbridge-room-'+roomReceipt.id:pairCallId(message.id,packet?.noticeOrdinal??1),at:Date.now(),
          ...(state.history.cursor?{historyCursor:state.history.cursor}:{}),...(item.notice?{notice:true,noticeAttempt:packet?.noticeAttempts?.[item.id]}:{}),...(roomReceipt?{roomReceipt}:{}),
          ...(!item.notice&&packet?.imageScope?{imageScope:packet.imageScope}:{})}));
        const changed={};
        try{this.store.transaction(()=>{
          const claims:{id:string;claim:CodexClaim}[]=[];
          for(const [index,attempt] of attempts.entries())if(!attempt.notice){
            const claim=this.ledger.claim(attempt.id,selected[index]!.attempts,endpoint);
            if(!claim||roomReceipt&&claim===true)throw changed;
            if(claim!==true){attempt.expected=claim;claims.push({id:attempt.id,claim:{attempts:claim.attempts,epoch:claim.epoch}});}
            if(!roomReceipt&&attempt.expected)attempt.callId=pairCallId(attempt.id,attempt.expected.attempts);
          }
          if(roomReceipt)this.ledger.batch?.(roomReceipt,claims,notices,packet?.noticeAttempts);
          reservation.attempts.push(...attempts);save();
        });}catch(error){cancelNotices();if(error===changed)continue;throw error;}
        const authorizeInjection=authorize(attempts,'inject'),referencesIfRevoked=packet?.referencesIfRevoked;
        let replaced=false;
        const beforeSend=referencesIfRevoked?()=>{
          authorizeInjection();
          const replacement=referencesIfRevoked();
          if(replacement!==undefined){
            replaced=true;
            for(const attempt of attempts)delete attempt.imageScope;
            save();
            return replacement;
          }
        }:authorizeInjection;
        submitted.push(...attempts);try{
          await this.adapter.inject(peer,endpoint,attempts[0]!.callId,body,beforeSend);
          packet?.onInjected?.(replaced);
          if(!this.batchOutput)for(const attempt of attempts)acknowledged.add(attempt);
        }
        catch(error){
          const stale=!current(),unsent=(error as {uncertain?:boolean}).uncertain===false;
          if(stale||unsent){
            const unneeded=unsent&&(error instanceof CodexSubmissionCancelled||error instanceof DeliveryError&&error.code==='room_turn_unneeded');
            if(unsent)submitted.splice(submitted.length-attempts.length);
            this.store.transaction(()=>{

              if(stale&&unsent){
                const live=this.status(peer.id);
                if(live?.scope===route){
                  live.attempts=live.attempts.filter(value=>!attempts.some(attempt=>attempt.callId===value.callId&&attempt.expected?.epoch===value.expected?.epoch));
                  this.store.setSetting(key(peer.id),live);
                }
              }else if(unsent){
                reservation.attempts=reservation.attempts.filter(value=>!attempts.includes(value));save();
              }
              if(unsent&&roomReceipt&&this.ledger.withdrawBatch?.(roomReceipt)===false)return;
              for(const attempt of attempts)if(attempt.notice){
                if(unsent)notSubmitted?.(attempt.id,attempt.noticeAttempt);
              }
              else if(unneeded&&attempt.expected&&this.ledger.cancelClaim)this.ledger.cancelClaim(attempt.id,attempt.expected);
              else this.ledger.transition(attempt.id,unsent?'accepted':'unknown',undefined,unneeded?undefined:describeError(error),attempt.expected);
            });
            if(stale||unneeded||!this.batchOutput&&error instanceof DeliveryError&&error.code==='room_route_changed')return;
            throw error;
          }
          if(isCodexIdentityError(error))throw error;
          for(const attempt of attempts)if(!attempt.notice)this.ledger.transition(attempt.id,'unknown',undefined,describeError(error),attempt.expected);
        }
        if(!this.batchOutput&&!pairCurrent()){
          for(const attempt of attempts)if(!attempt.notice)this.ledger.transition(attempt.id,'unknown','提交后配对或原生端点已变化，需核验原会话',undefined,attempt.expected);
          return;
        }
      }
      }catch(error){

        identityRejected=isCodexIdentityError(error);
        throw error;
      }finally{if(!identityRejected)await finishBatch();}
    }catch(error){

      if(isCodexIdentityError(error))for(const attempt of submitted){

        if(attempt.notice){if(attempt.noticeAttempt)noticeUnknown?.(attempt.id,attempt.noticeAttempt);}
        else this.ledger.transition(attempt.id,'unknown',undefined,describeError(error),attempt.expected);
      }
      throw error;
    }finally{this.active.delete(peer.id);}
  }
}
