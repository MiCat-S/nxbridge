import {randomUUID} from 'node:crypto';
import {BridgeError} from '../../shared/errors.js';
import type {Store} from '../../storage/store.js';
import {takeoverAcquisitionError} from '../health/takeover-wait.js';
import type {Takeover} from './takeover.js';

export interface JoinRequest {
  peerId:string;sessionId:string;membershipId:string;roomId:string;revision:number;target:string;
}
interface Proof {identity:string;stamp:string;configHome:string;after:number}
interface Grant extends Proof {request?:JoinRequest}
export interface DetachedWindow {
  since:number;
  futureStamp?:string;
  offer?:Grant&{token:string};
  observation?:Grant&{receipt:string;noticeId?:string};
}
export type DetachedEvidence = {proof:Proof;modifiedAt:number}|'active'|'blocked'|'interrupted'|'exited';
type Outcome='ready'|'active'|'unavailable';
type Notify=(request:JoinRequest,noticeId:string,outcome:Outcome,needsQuiet?:boolean,previous?:string)=>void;
const notifiers=new WeakMap<Store,Notify>();
const key=(id:string)=>'takeover:'+id;
const resultKey=(id:string,receipt:string)=>'detachedResult:'+id+':'+receipt;
const unavailable=()=>new BridgeError('takeover_confirmation_unavailable','原窗口、成员身份或未决操作已经改变，请重试原操作以取得最新提示。');


function finish(store:Store,lease:Takeover,outcome:Outcome,notify=true){
  const observation=lease.detached?.observation;
  if(!observation)return;
  const {receipt,request,noticeId}=observation;
  store.setSetting(resultKey(lease.peerId,receipt),{outcome,at:Date.now()});
  if(request&&notify)notifiers.get(store)?.(request,randomUUID(),outcome,false,noticeId);
}


export function invalidateDetached(store:Store,lease:Takeover,outcome:'active'|'unavailable'='active'):Takeover{
  if(!lease.detached)return lease;
  finish(store,lease,outcome);
  return{...lease,detached:{since:Date.now()}};
}

export function currentJoinRequest(store:Store,request:JoinRequest){
  const {peerId,roomId,sessionId,membershipId,revision,target}=request;
  const room=store.rooms.room(roomId);
  return room&&!room.archived&&room.revision===revision&&store.getPeer(peerId)?.sessionId===sessionId&&
    store.rooms.membership(roomId,peerId)?.id===membershipId&&!store.cooperationFor(target);
}


interface Refusal {peerId:string;leaseId:string;request?:JoinRequest}

export class DetachedWindows {
  private admission?:{operation:'join'|'switch';selected:Set<string>;verified:Map<string,Takeover>;consumed:Set<string>};
  private refusals=new WeakMap<BridgeError,Refusal>();
  private samples=new Map<string,{receipt:string;since:number;last:number}>();
  constructor(private store:Store,private eligible:(lease:Takeover)=>boolean,
    private evidence:(lease:Takeover)=>Promise<DetachedEvidence>,private archive:(lease:Takeover)=>void){}
  onResult(notify:Notify){notifiers.set(this.store,notify);}
  refusal(lease:Takeover){
    const error=takeoverAcquisitionError(this.store.peer(lease.peerId),lease);
    if(this.admission?.selected.has(lease.peerId))this.refusals.set(error,{peerId:lease.peerId,leaseId:lease.id});
    return error;
  }
  private current(lease:Takeover){
    return this.store.rawSetting(key(lease.peerId))===JSON.stringify(lease);
  }
  private matured(lease:Takeover,after:number){
    return Date.now()-lease.detached!.since>=after;
  }
  private write(lease:Takeover,detached:DetachedWindow){
    this.store.setSetting(key(lease.peerId),{...lease,detached});
  }
  private reject(lease:Takeover,active:boolean){
    this.samples.delete(lease.peerId);
    this.store.transaction(()=>{
      if(active)this.store.setSetting(key(lease.peerId),invalidateDetached(this.store,lease));
      else{
        finish(this.store,lease,'unavailable');
        const {since,futureStamp}=lease.detached!;
        this.write(lease,{since,futureStamp});
      }
    });
  }
  private valid(lease:Takeover,result:DetachedEvidence):result is Exclude<DetachedEvidence,string>{
    if(!this.current(lease))return false;
    const {observation,offer}=lease.detached!,grant=observation??offer;
    if(result==='interrupted'||result==='exited'){
      this.samples.delete(lease.peerId);return false;
    }
    if(result==='active'||typeof result!=='string'&&grant&&
      (grant.identity!==result.proof.identity||grant.stamp!==result.proof.stamp)){
      this.reject(lease,true);return false;
    }
    if(result==='blocked'||!this.eligible(lease)||grant&&!this.matured(lease,result.proof.after)){
      if(grant)this.reject(lease,false);
      return false;
    }
    return true;
  }
  async explain(error:BridgeError):Promise<BridgeError>{
    const refusal=this.refusals.get(error);
    if(!refusal)return error;
    const {peerId,leaseId,request}=refusal,lease=this.store.setting<Takeover>(key(peerId));
    if(!lease?.detached||lease.id!==leaseId||this.store.cooperationFor(peerId))return error;
    const peer=this.store.peer(peerId);
    if(lease.detached.observation)return this.ready(lease)?error:takeoverAcquisitionError(peer,lease,{observing:true});
    if(!this.eligible(lease))return error;
    const result=await this.evidence(lease);
    if(!this.valid(lease,result))return error;

    const now=Date.now(),old=lease.detached;
    const sameFuture=old.futureStamp===result.proof.stamp;
    const futureStamp=sameFuture||result.modifiedAt>now?result.proof.stamp:undefined;
    const modified=sameFuture?old.since:Math.min(now,result.modifiedAt);
    const since=Math.max(Math.min(now,old.since),modified);
    if(now-since<result.proof.after){
      if(since!==old.since||futureStamp!==old.futureStamp)this.write(lease,{since,futureStamp});
      return error;
    }
    const prior=old.offer?.request;
    const candidate=old.offer?prior:request;
    const source=candidate&&currentJoinRequest(this.store,candidate)?candidate:undefined;
    const offer={...result.proof,token:old.offer?.token??randomUUID(),request:source};
    if(!old.offer||prior!==source||old.offer.after!==offer.after)this.write(lease,{since,futureStamp,offer});
    return takeoverAcquisitionError(peer,lease,{token:offer.token,notify:!!source});
  }
  async confirm(lease:Takeover,token:string,authorize:()=>void){
    const {offer,since,futureStamp}=lease.detached!;
    if(!offer||offer.token!==token)throw unavailable();
    const result=await this.evidence(lease);
    if(!this.valid(lease,result))throw unavailable();
    authorize();
    const request=offer.request&&currentJoinRequest(this.store,offer.request)?offer.request:undefined;
    const receipt=randomUUID(),name=this.store.peer(lease.peerId).name;
    this.store.transaction(()=>{
      this.write(lease,{since,futureStamp,observation:{...result.proof,request,receipt}});
      this.store.event('takeover.detached_asserted',{peerId:lease.peerId,leaseId:lease.id});
    });
    this.samples.delete(lease.peerId);
    return{confirmed:true as const,detached:{receipt,name,notify:!!request}};
  }
  async observe(lease:Takeover,read?:()=>Promise<DetachedEvidence>){
    const state=lease.detached!;
    if(!state.observation&&!state.offer)return;
    const result=await (read?read():this.evidence(lease));
    if(!this.valid(lease,result)||!state.observation)return;
    const {receipt,request}=state.observation,id=lease.peerId;
    const prior=this.samples.get(id),now=performance.now();
    if(!prior||prior.receipt!==receipt||now<prior.last||now-prior.last>45_000){
      this.samples.set(id,{receipt,since:now,last:now});return;
    }
    prior.last=now;
    if(request&&!state.observation.noticeId&&now-prior.since>=120_000){
      this.store.transaction(()=>{
        const noticeId=randomUUID();
        this.write(lease,{...state,observation:{...state.observation!,noticeId}});
        notifiers.get(this.store)?.(request,noticeId,'ready',true);
      });
    }
  }
  ready(lease:Takeover){
    const observation=lease.detached?.observation;
    if(!observation)return false;
    const sample=this.samples.get(lease.peerId),now=performance.now();
    return !!sample&&sample.receipt===observation.receipt&&sample.last-sample.since>=120_000&&
      now>=sample.last&&now-sample.last<=45_000&&this.matured(lease,observation.after)&&this.eligible(lease);
  }

  notice(id:string,noticeId:string){
    const lease=this.store.setting<Takeover>(key(id));
    if(lease?.detached?.observation?.noticeId!==noticeId)return 'obsolete';
    return this.ready(lease)?'ready':'waiting';
  }
  status(id:string,receipt:string){
    const lease=this.store.setting<Takeover>(key(id));
    if(lease?.detached?.observation?.receipt===receipt)return{status:this.ready(lease)?'ready':'observing'};
    const result=this.store.setting<{at:number;outcome:Outcome}>(resultKey(id,receipt));
    return{status:result&&Date.now()-result.at<=600_000?result.outcome:'unavailable'};
  }
  exited(lease:Takeover){
    this.samples.delete(lease.peerId);
    finish(this.store,lease,'ready');
  }

  identityChanged(id:string){
    if(this.admission?.consumed.has(id))return;
    const lease=this.store.setting<Takeover>(key(id));
    if(lease?.detached)this.store.setSetting(key(id),invalidateDetached(this.store,lease,'unavailable'));
  }

  consume(id:string,operation:'join'|'switch'){
    const active=this.admission,lease=active?.verified.get(id);
    if(!active||active.operation!==operation||!lease||!this.current(lease)||!this.ready(lease))return false;
    active.consumed.add(id);
    this.archive(lease);
    this.store.setSetting(key(id),null);
    this.store.afterCommit('detached_acquired',()=>this.samples.delete(id));
    return true;
  }
  async acquire<T>(ids:readonly string[],run:()=>T,request?:JoinRequest,operation:'join'|'switch'='join'):Promise<T>{
    const selected=new Set(ids.filter(id=>this.store.setting<Takeover>(key(id))?.detached));
    if(!selected.size)return run();
    const verified=new Map<string,Takeover>(),consumed=new Set<string>();
    for(const id of selected){
      const lease=this.store.setting<Takeover>(key(id));
      if(!lease||!this.ready(lease))continue;
      await this.observe(lease);
      if(this.current(lease)&&this.ready(lease))verified.set(id,lease);
    }
    try{
      return this.store.transaction(()=>{
        this.admission={operation,selected,verified,consumed};
        try{
          const value=run();
          for(const id of consumed){
            const lease=verified.get(id)!;
            if(operation==='join'?!this.store.cooperationFor(id):this.store.peer(id).sessionId===lease.sessionId)
              throw new BridgeError('context_changed','成员资格没有改变，原窗口仍待核验。');
            finish(this.store,lease,'ready',false);
          }
          return value;
        }finally{this.admission=undefined;}
      });
    }catch(error){
      const refusal=error instanceof BridgeError&&this.refusals.get(error);
      if(refusal&&request&&request.target===refusal.peerId)refusal.request=request;
      throw error;
    }
  }
}
