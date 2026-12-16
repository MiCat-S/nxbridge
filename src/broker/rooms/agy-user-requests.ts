import type {AgyMemberScope,AgyNativeDecision,AgyNativeReplyReceipt,AgyNativeRequest,AgyReattachOptions,AgyRoute} from '../../hosts/agy/contracts.js';
import {decisionResult} from '../../hosts/agy/protocol.js';
import type {Actor} from '../../types.js';
import {BridgeError} from '../../shared/errors.js';
import {nativeRequestWithdrawal,type NativeDecisionEnd} from '../../integration/room-copy.js';
import type {RoomMessage} from '../../shared/room-model.js';
import type {Store} from '../../storage/store.js';
import type {NativeApprovalPresentation,UserWindowOrigin} from '../../shared/native-user.js';
import {AgyApprovals,approvalKey,sameRoute,staleApproval,type AgyApproval} from './agy-approvals.js';
import {currentUserMembership,nativeDecision,sameUserOrigin,type NativeAnswer} from './native-user.js';

export type AgyUserOrigin=UserWindowOrigin;

export interface AgyNativeUserPort {
  unapplied?(origin:AgyUserOrigin,id:string,roomId:string,kind:AgyNativeRequest['kind'],source:'mod'|'mcp',reason:NativeDecisionEnd):void;
  hasRequest?(id:string):boolean;
  withdrawn?(origin:AgyUserOrigin,id:string,roomId:string,kind:AgyNativeRequest['kind'],sessionChanged:boolean):void;
  present(input:{
    origin:AgyUserOrigin;request:AgyNativeRequest;expiresAt:number;signal:AbortSignal;approvalPresentation?:NativeApprovalPresentation;
  }):Promise<AgyNativeDecision|undefined>;
}

type Reply=NonNullable<AgyReattachOptions['replies']>[number];
interface PendingRequest {
  key:string;
  route:AgyRoute;
  requestKey:string;
  requestId:string;
  abort:AbortController;
  timer:NodeJS.Timeout;
  waiting?:{authorized:()=>boolean;resolve:()=>void};
}
type StoredOrigin=AgyUserOrigin&{membershipId:string};
export type OriginLookup={kind:'absent'}|{kind:'stale';origin:StoredOrigin}|{kind:'live';origin:StoredOrigin};

const originKey=(id:string)=>'agyOrigin:'+id;
export type AgyNativeUnavailableCode='agy_native_user_unavailable'|'agy_native_user_ambiguous';

export class AgyUserRequests {
  private readonly pending=new Map<string,PendingRequest>();
  private readonly saved=new Map<string,Pick<AgyApproval,'route'|'requestKey'|'expiresAt'>>();
  private restored=false;
  private readonly approvals:AgyApprovals;
  constructor(private readonly store:Store,private readonly port:AgyNativeUserPort|undefined,private readonly timeoutMs:number,
    private readonly currentRoute:(route:AgyRoute)=>boolean,
    private readonly ownedRoute:(route:AgyRoute)=>boolean,
    private readonly answer:(request:AgyNativeRequest,decision:AgyNativeDecision,authorize:(commandId?:number)=>boolean,
      receipt:Reply['receipt'])=>Promise<void>,
    private readonly onUnavailable:(route:AgyRoute,code:AgyNativeUnavailableCode)=>void,home?:string,
    private readonly detachRoute?:(route:AgyRoute)=>void){
    this.approvals=new AgyApprovals(store,home);
  }

  remember(message:RoomMessage,actor:Actor,origin:AgyUserOrigin|undefined):void{
    if(!origin||actor.via)return;

    if(origin.membershipId!==undefined){
      this.store.setSetting(originKey(message.id),{...origin,membershipId:origin.membershipId});
      return;
    }
    const member=this.store.rooms.membership(message.roomId,origin.peerId);
    if(!member)return;
    const saved={...origin,membershipId:member.id};
    if(this.originCurrent(message.roomId,saved))this.store.setSetting(originKey(message.id),saved);
  }

  originState(message:Pick<RoomMessage,'id'|'roomId'>):OriginLookup{
    const origin=this.store.setting<StoredOrigin>(originKey(message.id));
    if(!origin)return{kind:'absent'};
    return this.originCurrent(message.roomId,origin)?{kind:'live',origin}:{kind:'stale',origin};
  }

  origin(message:Pick<RoomMessage,'id'|'roomId'>):StoredOrigin|undefined{
    const state=this.originState(message);
    return state.kind==='live'?state.origin:undefined;
  }

  private originCurrent(roomId:string,origin:AgyUserOrigin&{membershipId?:string}):boolean{
    return origin.membershipId!==undefined&&currentUserMembership(this.store,origin,roomId)!==undefined;
  }


  open(request:AgyNativeRequest,origin:AgyUserOrigin|undefined,code:AgyNativeUnavailableCode='agy_native_user_unavailable',authorizeTurn?:()=>boolean):Promise<void>{
    if(this.currentRoute(request.route)){
      const row=this.approvals.register(request,origin,this.timeoutMs);
      if(!row.reservation)this.store.afterCommit('agy_native_open',()=>{
        if(this.pending.has(approvalKey(request.route,request.requestKey)))return;
        const entry=this.attach(row);
        const authorized=()=>Date.now()<row.expiresAt&&!!origin&&!!row.origin&&sameUserOrigin(origin,row.origin)&&
          this.currentRoute(row.route)&&this.originCurrent(row.route.roomId,row.origin)&&(!authorizeTurn||authorizeTurn());
        const resolve=()=>this.complete(entry,request,authorized,undefined,code);
        entry.waiting={authorized,resolve};
        void Promise.resolve().then(()=>{
          if(!entry.waiting)return;

          const current=this.current(entry);
          if(!current||current.decision||!authorized()||!this.port||!row.origin){resolve();return;}
          return this.present(entry,request,current,row.origin,authorized);
        }).catch(()=>this.failed(entry));
      });
    }
    return Promise.resolve();
  }

  private attach({route,requestKey,requestId,expiresAt}:AgyApproval):PendingRequest{
    const key=approvalKey(route,requestKey),prior=this.pending.get(key);
    if(prior)this.release(prior,'detached');
    const timer=setTimeout(()=>{
      if(entry.waiting)entry.waiting.resolve();
      else this.approvals.discard(requestId);
    },Math.max(0,expiresAt-Date.now()));
    timer.unref();
    const entry:PendingRequest={key,route,requestKey,requestId,timer,abort:new AbortController()};
    this.pending.set(key,entry);
    return entry;
  }

  private current(entry:PendingRequest):AgyApproval|undefined{
    if(this.pending.get(entry.key)!==entry)return;
    const row=this.approvals.get(entry.route,entry.requestKey);
    if(row?.requestId===entry.requestId)return row;
  }

  private async present(entry:PendingRequest,request:AgyNativeRequest,row:AgyApproval,origin:AgyUserOrigin,authorized:()=>boolean):Promise<void>{
    const {requestId,expiresAt,nativeFormRequired}=row;
    let lease=row.lease;
    const live=()=>{
      const current=this.current(entry);
      if(!current||!entry.waiting||current.decision||current.lease?.id!==lease?.id||!authorized())throw staleApproval();
      return current;
    };
    const approvalPresentation:NativeApprovalPresentation={
      requestId,lease,nativeFormRequired,current:()=>this.currentRoute(row.route),
      leaseChanged:(next,reason)=>{
        const current=live();
        this.approvals.save({...current,lease:next,nativeFormRequired:reason==='unrenderable'?true:current.nativeFormRequired});
        this.store.afterCommit('agy_native_lease_changed',()=>{lease=next;});
      },
      decide:decision=>{this.approvals.decide(live(),decision);},
      detached:()=>this.suspend(entry),
    };
    let decision:AgyNativeDecision|undefined;
    try{decision=await this.port!.present({origin,request,expiresAt,signal:entry.abort.signal,approvalPresentation});}
    catch{                           }
    this.complete(entry,request,authorized,decision,'agy_native_user_unavailable');
  }

  private complete(entry:PendingRequest,request:AgyNativeRequest,authorized:()=>boolean,decision:AgyNativeDecision|undefined,code:AgyNativeUnavailableCode):void{
    if(!entry.waiting)return;
    entry.waiting=undefined;
    void this.submit(entry,request,authorized,decision,code).catch(()=>this.failed(entry));
  }

  private failed(entry:PendingRequest):void{

    if(this.pending.get(entry.key)===entry)this.store.faults.failed('agy_native_reply:'+entry.route.memberId,
      new BridgeError('agy_native_reply_pending','原生审批答复有待核验。'));
  }

  private async submit(entry:PendingRequest,request:AgyNativeRequest,authorized:()=>boolean,decision:AgyNativeDecision|undefined,code:AgyNativeUnavailableCode){
    if(!this.ownedRoute(entry.route)){this.suspend(entry);return;}
    let row=this.current(entry);
    if(!row||row.reservation)return;

    const allowed=authorized();
    if(!row.decision&&decision&&allowed){
      try{decisionResult(request,decision);}
      catch(error){

        if(!(error instanceof BridgeError&&error.code==='agy_invalid_native_decision'))throw error;
        decision=undefined;
      }
      if(decision)row=this.approvals.decide(row,decision);
    }

    if(row.decision==='user'&&allowed&&!decision){
      decision=this.approvals.decision(row);
      try{decisionResult(request,decision);}
      catch(error){
        if(!(error instanceof BridgeError&&error.code==='agy_invalid_native_decision'))throw error;
        decision=undefined;
        row=this.cancelDecision(row,'invalid');
      }
    }
    if(!row.decision||row.decision==='user'&&!allowed){
      row=this.cancelDecision(row);
      entry.abort.abort();
      this.onUnavailable(entry.route,code);
    }
    let revoked=false;
    const reserve=(commandId?:number)=>{
      const current=this.current(entry);
      if(!current||current.reservation||!current.decision||!this.ownedRoute(entry.route)||
        current.requestSeq!==undefined&&commandId===undefined)return false;
      if(current.decision==='user'&&!authorized()){revoked=true;return false;}
      this.approvals.save({...current,reservation:{commandId}});
      return true;
    };
    const send=(value:AgyApproval)=>this.answer(request,value.decision==='user'&&decision?decision:this.approvals.decision(value),
      reserve,result=>this.receipt(entry,result));
    try{await send(row);}
    catch(error){

      if(!revoked)throw error;
      const current=this.current(entry);
      if(!current||current.reservation||!this.ownedRoute(entry.route))throw error;
      this.onUnavailable(entry.route,code);
      await send(this.cancelDecision(current));
    }
  }

  private async receipt(entry:PendingRequest,value:AgyNativeReplyReceipt):Promise<void>{
    const row=this.current(entry);
    if(!row?.reservation)return;

    if(value.state==='not_submitted'){
      this.approvals.save({...row,reservation:undefined});
      this.store.afterCommit('agy_native_unreserved',()=>this.release(entry,'detached'));
    }else this.finish(row);
  }


  replies(route:AgyRoute):Reply[]{
    return this.approvals.rows(route,route.generation).flatMap(row=>{
      const commandId=row.reservation?.commandId;
      if(commandId===undefined||!sameRoute(row.route,route))return [];
      const entry=this.attach(row);
      return [{commandId,requestKey:row.requestKey,receipt:value=>this.receipt(entry,value)}];
    });
  }

  private suspend(entry:PendingRequest):void{
    if(this.pending.get(entry.key)!==entry)return;
    this.release(entry,'detached');
    this.detachRoute?.(entry.route);
  }

  private release(entry:PendingRequest,reason:'detached'|'closed'):void{
    if(this.pending.get(entry.key)!==entry)return;
    this.pending.delete(entry.key);
    clearTimeout(entry.timer);entry.waiting=undefined;
    entry.abort.abort(reason);
  }

  private finish(row:AgyApproval):void{
    if(row.savedBy&&row.decision==='user'&&!row.reservation)this.notifyLoss(row);
    this.approvals.close(row);
    this.store.afterCommit('agy_native_closed',()=>{
      this.saved.delete(row.requestId);
      const entry=this.pending.get(approvalKey(row.route,row.requestKey));
      if(entry?.requestId===row.requestId)this.release(entry,'closed');
    });
  }

  close(route:AgyRoute,key:string):void{
    const row=this.approvals.get(route,key);

    if(row&&!row.reservation)this.finish(row);
  }

  byId(id:string,peerId:string):AgyApproval|undefined{
    return this.approvals.byId(id,peerId);
  }


  private suspendedLease(row:AgyApproval,actor:Actor,input:Pick<NativeAnswer,'request_id'|'lease'>):void{
    const {origin,requestId,lease,route}=row,now=Date.now();
    if(!origin?.membershipId||actor.via||actor.sessionId!==origin.sessionId||actor.binding?.epoch!==origin.bindingEpoch||
      this.store.resolve(actor)?.id!==origin.peerId||!currentUserMembership(this.store,origin,route.roomId,true)||
      requestId!==input.request_id||lease?.id!==input.lease||lease.expiresAt<=now||row.expiresAt<=now||
      row.reservation||row.decision||row.withdrawn)throw staleApproval();
  }

  releaseSuspended(row:AgyApproval,actor:Actor,input:Pick<NativeAnswer,'request_id'|'lease'>,reason?:'unrenderable'):void{
    this.suspendedLease(row,actor,input);
    this.approvals.save({...row,lease:undefined,nativeFormRequired:reason==='unrenderable'?true:row.nativeFormRequired});
  }

  saveSuspended(row:AgyApproval,actor:Actor,input:NativeAnswer,source:'mod'|'mcp'):void{
    this.suspendedLease(row,actor,input);
    const {requestId,route}=row;
    this.store.transaction(()=>{
      this.approvals.decide({...row,savedBy:source},nativeDecision(row.kind,input));
      this.store.afterCommit('agy_native_saved',()=>{
        this.saved.set(requestId,row);
        const entry=this.pending.get(approvalKey(route,row.requestKey));
        if(entry?.requestId===requestId)this.release(entry,'detached');
      });
    });
  }

  private notifyLoss(row:AgyApproval,reason:NativeDecisionEnd=row.expiresAt<=Date.now()?'expired':'changed'):void{
    if(!row.savedBy||row.decision!=='user'||row.reservation||!row.origin)return;
    this.port?.unapplied?.(row.origin,row.requestId,row.route.roomId,row.kind,row.savedBy,reason);
    this.store.afterCommit('agy_native_forget',()=>this.saved.delete(row.requestId));
  }

  private cancelDecision(row:AgyApproval,reason?:NativeDecisionEnd):AgyApproval{
    return this.store.transaction(()=>{
      this.notifyLoss(row,reason);
      return this.approvals.decide(row);
    });
  }


  depart(scope:AgyMemberScope,generation:string,endedSession?:string):void{
    this.store.transaction(()=>{
      for(const row of this.approvals.rows(scope,generation)){
        if(row.reservation||row.withdrawn||endedSession&&row.route.sessionId!==endedSession)continue;
        const {requestId,origin,kind}=row;
        const sessionChanged=!!endedSession;
        this.approvals.save({...this.cancelDecision(row,sessionChanged?'changed':'withdrawn'),withdrawn:sessionChanged?'session_changed':true});
        if(!origin)continue;
        this.store.event('agy.native_user.withdrawn',{requestId,peerId:origin.peerId,roomId:scope.roomId,kind,
          sessionChanged,message:nativeRequestWithdrawal(kind,false,sessionChanged).zh});
        this.store.afterCommit('agy_native_withdraw',()=>{
          const entry=this.pending.get(approvalKey(row.route,row.requestKey));
          if(entry?.requestId===requestId)this.release(entry,'detached');
          if(!row.savedBy)this.port?.withdrawn?.(origin,requestId,scope.roomId,kind,sessionChanged);
        });
      }
    });
  }


  withdraw(request:AgyNativeRequest,current:()=>boolean,sessionChanged=false):void{
    const {route}=request;
    const row=this.approvals.register(request,undefined,this.timeoutMs);
    if(row.reservation)return;
    if(!row.withdrawn)this.depart(route,route.generation,sessionChanged?route.sessionId:undefined);
    const entry=this.attach(row);
    const reserve=(commandId?:number)=>{
      if(!current()||commandId===undefined)return false;
      const saved=this.current(entry);
      if(!saved?.withdrawn||saved.reservation)return false;
      this.approvals.save({...saved,reservation:{commandId}});
      return true;
    };
    const cancel:AgyNativeDecision=request.kind==='permission'?{kind:'permission',outcome:'cancelled'}:{kind:'form',action:'cancel'};
    void this.answer(request,cancel,reserve,receipt=>this.receipt(entry,receipt)).catch(()=>this.failed(entry));
  }

  retire(scope:AgyMemberScope,generation:string):void{
    for(const row of this.approvals.rows(scope,generation))this.finish(row);
  }

  detach(route:AgyRoute):void{
    for(const entry of this.pending.values())if(sameRoute(entry.route,route))this.release(entry,'detached');
  }

  sweep():void{

    if(!this.restored){
      for(const row of this.approvals.saved())this.saved.set(row.requestId,row);
      this.restored=true;
    }
    for(const [id,{route,requestKey,expiresAt}] of this.saved){
      if(expiresAt>Date.now())continue;
      const row=this.approvals.get(route,requestKey);
      if(row?.requestId===id&&row.decision==='user'&&!row.reservation)this.cancelDecision(row);
      else this.saved.delete(id);
    }
    if(!this.pending.size)return;
    this.store.afterCommit('agy_native_sweep',()=>{
      for(const entry of this.pending.values()){
        if(!entry.waiting)continue;
        try{
          if(!this.ownedRoute(entry.route))this.suspend(entry);
          else if(!entry.waiting.authorized())entry.waiting.resolve();
        }catch{this.failed(entry);}
      }
    });
  }

  cancelAll():void{
    this.saved.clear();
    for(const entry of this.pending.values())this.release(entry,'detached');
  }
}
