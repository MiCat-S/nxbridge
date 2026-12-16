import {randomUUID} from 'node:crypto';
import type {Store} from '../../storage/store.js';
import {partnerOf,type Endpoint,type Peer} from '../../types.js';
import {memberToolName} from '../rooms/member-facts.js';
import {sameTakeoverPermission,sameTakeoverHistory,sameTakeoverScope,takeoverPermissionFields,type TakeoverPermissionEvidence,type TakeoverPermissionHold,type TakeoverPermissionView,type AcceptedTakeoverPermission,type TakeoverRestoreIntent,type TakeoverRestoreUnavailable} from '../../hosts/takeover-permission.js';
import {BridgeError,RuntimeRecoveryHold} from '../../shared/errors.js';
import type {DeliveryHealth} from '../health/delivery.js';
import type {Takeover} from './takeover.js';
import {compareWindowScope} from '../../process/window-scope.js';
import {sameWindowProcess} from '../../hosts/window-evidence.js';
import {takeoverWindowIdentity} from '../health/takeover-wait.js';
import type {CooperationMembership} from '../../shared/room-model.js';
import {codexRuntimeEndpoint} from '../../hosts/codex/codex-lineage.js';
import {takeoverPermissionNotice,takeoverPermissionResult} from './takeover-permission-copy.js';

import {changeView,migrate,retryable,revoke,type Choice,type InFlight,type NoticeRef,type PermissionState,type Recipient} from './takeover-permission-state.js';
export {permissionVisibility} from './takeover-permission-state.js';

interface PermissionHost {
  observe:(peer:Peer,opened:TakeoverPermissionEvidence)=>Promise<TakeoverPermissionEvidence>;
  probe:(peer:Peer,endpoint:Endpoint,before:TakeoverPermissionEvidence,guard:()=>void,submitting:()=>void,readOnly?:boolean,
    intent?:TakeoverRestoreIntent,ordered?:()=>void,detached?:true)=>Promise<TakeoverPermissionEvidence>;
  writerExited?:(intent:TakeoverRestoreIntent)=>Promise<boolean>;
  probeGeneration?:(peer:Peer,endpoint:Endpoint,detached?:TakeoverRestoreIntent)=>string|undefined;
  unavailable:(original:TakeoverPermissionEvidence,closed:TakeoverPermissionEvidence)=>TakeoverRestoreUnavailable|undefined;
  references?:(peer:Peer)=>TakeoverPermissionEvidence[];
  restore:(peer:Peer,endpoint:Endpoint,original:TakeoverPermissionEvidence,closed:TakeoverPermissionEvidence,guard:()=>void,submitting:(intent:TakeoverRestoreIntent)=>void,
    received?:(rejected?:string)=>void,ordered?:()=>void,sending?:()=>void)=>Promise<TakeoverPermissionEvidence>;
}
interface PermissionLifecycle {
  active:(id:string)=>boolean;
  available:(peer:Peer,opening?:true,readOnly?:boolean)=>boolean;
  authorized:(peer:Peer,endpoint:Endpoint,pair:CooperationMembership|undefined,requester?:Recipient)=>boolean;
  roomScope?:(peer:Peer)=>string;
  occupy:(id:string)=>()=>void;
  stopped:()=>boolean;
}
type PermissionRoute =
  | {membership:CooperationMembership;requester?:Recipient;observer?:never}
  | {membership?:CooperationMembership;requester?:never;observer:Peer};
const key=(id:string)=>'takeoverPermission:'+id;
const READ_ONLY_RECHECK_MS=5*60000;
const PROBE_BACKOFF_MS=[2000,8000,READ_ONLY_RECHECK_MS];
const PROBE_PREFLIGHT_BACKOFF_MS=[2000,8000,60000];
const reportRefs=(flight?:InFlight)=>Array.isArray(flight?.reported)?flight.reported:flight?.reported?[flight.reported]:[];
const resultNoticeId=(choice:Choice)=>'takeover-permission:'+choice.id+':'+choice.state+':'+(choice.attempt??1);
const pending=(choice?:Choice)=>choice?.state==='pending'||choice?.state==='restore_pending';
const sameRecipient=(left?:Recipient,right?:Recipient)=>!!left&&!!right&&left.pairId===right.pairId&&left.id===right.id&&left.sessionId===right.sessionId&&left.membershipId===right.membershipId;
const sameSnapshot=(left:TakeoverPermissionEvidence,right:TakeoverPermissionEvidence)=>sameTakeoverScope(left,right)&&sameTakeoverPermission(left.policy,right.policy);
function clearCarry(state:PermissionState):void{
  delete state.carry;delete state.carryOriginal;delete state.carrySubject;delete state.carryLease;
}
function submissionError(error:unknown,hasIntent:boolean):{kind:'retry'|'failed'|'superseded'|'unknown';code:string}{
  const code=String((error as BridgeError|null)?.code??'policy_unverified');
  if(hasIntent)return{kind:'unknown',code};
  if(code==='session_changed'||code==='policy_changed')return{kind:'superseded',code};
  if(error instanceof RuntimeRecoveryHold||['timeout','disconnected','rpc_backpressure','handoff_sealed','session_busy','response_too_large','route_unavailable','ambiguous_endpoint','context_transition'].includes(code))
    return{kind:'retry',code};
  return{kind:'failed',code};
}


export class TakeoverPermissions {
  private readonly running=new Map<string,Promise<void>>();
  private readonly ordered=new Map<string,{attempt:string;generation:string;membership?:CooperationMembership;detached?:true}>();
  private readonly armed=new Map<string,string>();
  constructor(private store:Store,private delivery:DeliveryHealth,private hosts:Partial<Record<Peer['host'],PermissionHost>>,private lifecycle:PermissionLifecycle){

    for(const name of store.settingKeys('takeoverPermission'))this.current(name.slice('takeoverPermission:'.length));
  }
  private state(peer:Peer):PermissionState|undefined{
    const name=key(peer.id),state=this.store.setting<PermissionState>(name);
    if(!state)return;
    const changed=migrate(state,()=>this.store.readSnapshot(db=>Number(db.prepare('SELECT updated_at FROM settings WHERE key=?').get(name)?.updated_at)));
    if(!state.isolated&&(peer.owner!=='nxbridge'||state.sessionId!==peer.sessionId)){
      const detached=this.detach(peer,state);
      if(detached)this.save(peer,detached);else this.store.deleteSetting(name);
      return detached;
    }
    if(changed)this.save(peer,state);
    return state;
  }
  private current(id:string):PermissionState|undefined{const peer=this.store.getPeer(id);return peer&&this.state(peer);}
  private save(peer:Peer,state:PermissionState):void{this.store.setSetting(key(peer.id),state);}
  private detach(peer:Peer,state:PermissionState):PermissionState|undefined{
    this.ordered.delete(peer.id);
    for(const choice of [state.choice,state.carry])if(choice)this.cancelOffers(peer,choice);
    if(state.closing?.subject)this.store.rooms.recordSettlement(state.closing.subject.membershipId);
    if(!state.inFlight)return;
    if(this.armed.get(peer.id)===this.attempt(state.inFlight)){
      this.armed.delete(peer.id);
      return;
    }
    state.inFlight.detached=true;
    return{sessionId:state.sessionId,isolated:true,inFlight:state.inFlight};
  }
  retire(id:string):void{
    const peer=this.store.getPeer(id),state=peer&&this.state(peer);
    if(!state)return;
    if(state.inFlight){
      if(this.armed.get(id)!==this.attempt(state.inFlight))throw new BridgeError('restore_unconfirmed','原来的设置写入还没核实，暂时不能交接。');
      this.armed.delete(id);delete state.inFlight;
    }
    this.detach(peer!,state);this.store.deleteSetting(key(id));
  }
  view(peer:Peer):TakeoverPermissionView|undefined{
    const state=this.state(peer);
    if(state?.choice)return changeView(state.choice);
    if(state?.inFlight&&!state.inFlight.detached)return changeView(state.inFlight.choice,state.inFlight);
  }
  hold(id:string):TakeoverPermissionHold|undefined{
    const flight=this.current(id)?.inFlight;
    if(!flight)return;
    const {choice,intent}=flight,{writer}=intent;

    const lease=writer&&!flight.openedDuringCheck&&!flight.crossed?this.store.setting<Takeover>('takeover:'+id):undefined;
    const window=writer&&lease?.peerId===id&&lease.sessionId===intent.before.sessionId&&lease.startedAt<=intent.at&&
      lease.endpoint?.runtimeId===writer.runtimeId&&compareWindowScope(writer.scope,lease.window?.scope)==='same'&&
      (sameWindowProcess(writer,lease.verifiedNative)||lease.window?.natives.some(native=>sameWindowProcess(writer,native)))?
      takeoverWindowIdentity(lease):undefined;
    return {at:flight.intent.at,overlap:!!flight.openedDuringCheck&&!flight.crossed,detached:!!flight.detached,
      ...(window?{window}:{}),
      ...(flight.probe?.unavailable?{order_unavailable:flight.probe.unavailable}:{}),
      changed_fields:takeoverPermissionFields(choice.original.policy,choice.final.policy)};
  }
  holdsDelivery(id:string):boolean{return !!this.current(id)?.inFlight;}
  blocksControl(id:string):boolean{return this.holdsDelivery(id);}
  accepted(id:string):AcceptedTakeoverPermission|undefined{return this.current(id)?.accepted;}
  tracked(lease:Takeover,peer:Peer):boolean{
    return !!this.hosts[peer.host]&&peer.owner==='nxbridge'&&lease.sessionId===peer.sessionId&&lease.kind==='remote'&&!lease.adopted&&!!lease.permissionBaseline;
  }
  opened(lease:Takeover,peer:Peer):void{
    const proof=this.ordered.get(peer.id);this.ordered.delete(peer.id);
    if(!proof||!this.tracked(lease,peer)||!lease.endpoint)return;
    const state=this.state(peer),flight=state?.inFlight;
    if(!state||!flight||state.isolated||proof.attempt!==this.attempt(flight)||proof.detached!==flight.detached||
      !this.store.membershipMatches(peer.id,proof.membership)||
      proof.generation!==this.hosts[peer.host]!.probeGeneration?.(peer,lease.endpoint))return;
    const opened=lease.permissionBaseline!;
    if(sameTakeoverScope(flight.intent.before,opened)&&opened.offset>flight.intent.before.offset)
      lease.permissionBaseline={...opened,orderedAttempt:proof.attempt};
  }
  private attempt(flight:InFlight):string{
    return flight.choice.authorization??JSON.stringify([flight.choice.id,flight.choice.attempt??1,flight.intent.at]);
  }
  private discardCarry(peer:Peer,state:PermissionState):void{
    if(state.carry)this.cancelOffers(peer,state.carry);
    clearCarry(state);
  }
  foregroundMayHaveOpened(lease:Takeover,peer:Peer):void{
    const state=this.state(peer);
    if(!state||state.isolated||!this.hosts[peer.host]||lease.kind!=='remote'||lease.adopted)return;
    const opened=lease.permissionBaseline,flight=state.inFlight;
    if(flight&&!flight.crossed){
      if(opened?.orderedAttempt===this.attempt(flight)){
        if(flight.openedDuringCheck){
          if(!state.accepted||!sameSnapshot(state.accepted.final,opened))delete state.accepted;
        }else if(sameSnapshot(opened,flight.choice.original))this.recordAccepted(peer,state,flight.intent.before,opened);
        else if(!sameSnapshot(opened,flight.intent.before))delete state.accepted;
        flight.crossed=true;flight.detached=true;
      }else flight.openedDuringCheck=true;
    }
    const tracked=this.tracked(lease,peer);

    const gap=!!(state.carry||state.carryOriginal)&&(state.closing?
      !!state.carryLease&&state.carryLease!==state.closing.id:state.carryLease!==lease.id);
    if(gap){this.discardCarry(peer,state);delete state.accepted;}
    if(state.closing){
      const prior=state.closing;
      if(prior.subject)this.store.rooms.recordSettlement(prior.subject.membershipId);
      if(tracked&&opened&&sameTakeoverScope(prior.opened,opened)&&opened.offset>=prior.opened.offset&&!flight?.openedDuringCheck){
        this.recordAccepted(peer,state,prior.opened,opened);
        if(prior.detached)this.discardCarry(peer,state);
        else if(!state.carryOriginal){
          state.carryOriginal=state.carry?.original??prior.opened;
          state.carrySubject=state.carry?.subject??prior.subject;
        }
      }else{
        this.discardCarry(peer,state);
        if(!tracked||!opened||!sameTakeoverScope(prior.opened,opened)||opened.offset<prior.opened.offset)delete state.accepted;
      }
      delete state.closing;
    }
    if(!tracked||!opened){
      if(state.choice)this.cancelOffers(peer,state.choice);
      this.discardCarry(peer,state);delete state.accepted;
      if(state.choice?.state==='restore_pending')revoke(state.choice);
      if(state.choice?.state==='pending')state.choice={...state.choice,state:'superseded',at:Date.now()};
      this.save(peer,state);return;
    }
    if(state.accepted&&(!sameSnapshot(state.accepted.final,opened)||opened.offset<state.accepted.final.offset))delete state.accepted;
    if(pending(state.choice)||state.choice?.state==='failed'){
      const choice=state.choice!;
      const continuous=!gap&&sameSnapshot(choice.final,opened)&&opened.offset>=choice.final.offset;
      if(choice.state==='restore_pending')revoke(choice);
      if(continuous)state.carry=choice;
      else{this.cancelOffers(peer,choice);delete state.carry;}
      if(choice.state!=='failed')state.choice={...choice,state:'superseded',at:Date.now()};
    }
    if(state.carry||state.carryOriginal)state.carryLease=lease.id;
    this.save(peer,state);
  }

  resumed(lease:Takeover,peer:Peer):void{
    if(!this.hosts[peer.host]||lease.kind!=='remote'||lease.peerId!==peer.id||lease.sessionId!==peer.sessionId)return;
    const current=this.store.setting<Takeover>('takeover:'+peer.id);
    if(current?.id!==lease.id)return;

    const state=this.store.setting<PermissionState>(key(peer.id));
    if(!state||state.sessionId!==lease.sessionId||state.isolated||state.inFlight)return;
    if(!current.adopted&&state.carryLease&&state.carryLease!==lease.id&&state.carryLease!==state.closing?.id)return;
    const choice=state.choice,untracked=!current.foreground||!!current.adopted;
    if(choice&&choice.id===state.carry?.id)delete state.choice;
    else if(choice&&!state.carry&&untracked&&(pending(choice)||choice.state==='failed'&&retryable(choice))){
      this.cancelOffers(peer,choice);delete state.choice;
    }
    this.discardCarry(peer,state);
    if(untracked||state.closing?.id===lease.id)delete state.closing;
    delete state.accepted;
    this.save(peer,state);
  }
  returned(lease:Takeover,peer:Peer):void{
    if(!this.tracked(lease,peer))return;
    const state=this.state(peer)??{sessionId:lease.sessionId};
    if(state.isolated||state.ignoredLease===lease.id)return;

    if((state.carry||state.carryOriginal)&&!state.carryLease){
      if(lease.foreground&&this.store.setting<Takeover>('takeover:'+peer.id)?.id===lease.id)state.carryLease=lease.id;
      else this.discardCarry(peer,state);
    }
    const room=this.store.cooperationFor(peer.id);

    const kind=lease.cooperationKind??(lease.membershipId&&room?.id===lease.pairId&&!room.legacyMember?room.kind:'pair');
    const subject=lease.membershipId?{kind,roomId:lease.pairId,membershipId:lease.membershipId}:undefined;
    const detached=kind==='pair'?room?.kind==='room':room?.id!==lease.pairId||room.membershipId!==lease.membershipId;
    this.save(peer,{...state,closing:{id:lease.id,opened:lease.permissionBaseline!,subject,...(detached?{detached:true}:{})}});
  }
  private recipients(peer:Peer):Recipient[]{
    const room=this.store.cooperationFor(peer.id);if(!room)return[];
    return this.store.cooperationMembers(room.id).flatMap(id=>{
      const sessionId=this.store.getPeer(id)?.sessionId;
      return id!==peer.id&&sessionId?[{pairId:room.id,id,sessionId,...(room.kind==='room'?{membershipId:this.store.cooperationFor(id)?.membershipId}:{})}]:[];
    });
  }
  private notify(recipient:Recipient|undefined,peer:Peer,choice:Choice,result=false,flight?:InFlight):NoticeRef|undefined{
    if(!recipient)return;
    const source=result?'takeover_permission_result':'takeover_permission_change';
    const noticeId=(result?resultNoticeId(choice):'takeover-permission:'+choice.id+':'+recipient.sessionId)+(recipient.membershipId?':'+recipient.membershipId:'');
    const view=changeView(choice,flight),partner={host:peer.host,name:peer.name,member_id:peer.id};
    const profileTool=memberToolName(this.store,this.store.getPeer(recipient.id),'partner_profile');
    const message=result?takeoverPermissionResult(view,partner,profileTool):takeoverPermissionNotice(view,partner,profileTool);
    if(!message)return;
    const roomScope=this.store.cooperationFor(recipient.id)?.kind==='room'?this.lifecycle.roomScope?.(this.store.peer(recipient.id)):undefined;
    this.delivery.enqueue(recipient.pairId,recipient.id,{id:noticeId,factKey:noticeId,source,kind:roomScope?'room:'+source:source,...(roomScope?{scope:roomScope}:{}),tier:3,wake:false,consumesNoticeCredit:false,
      ...(!result?{recipientSessionId:recipient.sessionId}:{}),subjectSession:{id:peer.id,sessionId:choice.final.sessionId},state:'pending',message,...(flight?{retainUntilReconciled:true}:{})});
    return{...recipient,noticeId};
  }

  private resultRecipient(peer:Peer,{requestPair,requester}:Choice):Recipient|undefined{
    if(requester)return this.recipients(peer).find(recipient=>recipient.id===requester.id&&recipient.pairId===requester.pairId&&recipient.membershipId===requester.membershipId);
    const pair=this.store.pairFor(peer.id);
    if(!pair||pair.id!==requestPair)return;
    const id=partnerOf(pair,peer.id);
    return {pairId:pair.id,id,sessionId:this.store.getPeer(id)?.sessionId??''};
  }
  private cancelOffers(peer:Peer,choice:Choice):void{
    for(const ref of choice.offers??[])this.delivery.cancel(ref.pairId,ref.id,ref.noticeId);

    if(choice.noticed)for(const recipient of this.recipients(peer))this.delivery.cancel(recipient.pairId,recipient.id,'takeover-permission:'+choice.id);
  }
  private offer(peer:Peer,state:PermissionState,choice:Choice):void{
    for(const recipient of this.recipients(peer))if(!choice.offers?.some(ref=>sameRecipient(ref,recipient)))this.store.transaction(()=>{
      if(choice.noticed){
        const legacyId='takeover-permission:'+choice.id;
        const sent=this.delivery.reconcileNotice(recipient.pairId,recipient.id,legacyId);
        delete choice.noticed;
        if(sent){(choice.offers??=[]).push({...recipient,noticeId:legacyId});this.save(peer,state);return;}
      }
      const ref=this.notify(recipient,peer,choice);
      if(ref)(choice.offers??=[]).push(ref);
      this.save(peer,state);
    });
  }
  decide(peer:Peer,id:string,action:'keep'|'restore',caller?:Peer):TakeoverPermissionView{
    const state=this.state(peer),choice=state?.choice,room=this.store.cooperationFor(peer.id);
    const recipients=this.recipients(peer);
    const requester=caller?recipients.find(recipient=>recipient.id===caller.id&&recipient.sessionId===caller.sessionId):
      recipients.length===1?recipients[0]:undefined;
    if(state?.inFlight?.choice.id===id&&!state.inFlight.detached&&requester&&action==='restore')return changeView(state.inFlight.choice,state.inFlight);
    if(!state||!choice||choice.id!==id||!requester||this.lifecycle.active(peer.id)||state.closing)
      throw new BridgeError('permission_choice_changed','权限选择已改变，请重新查看搭档设置。');
    if(action==='restore'&&choice.unavailable)throw new BridgeError(choice.unavailable,'无法精确恢复原权限。');
    const retry=action==='restore'&&choice.state==='failed'&&retryable(choice);
    const keep=action==='keep'&&(choice.state==='restore_pending'||choice.state==='failed');
    if(choice.state==='pending'||retry||keep)this.store.transaction(()=>{
      choice.state=action==='keep'?'kept':'restore_pending';choice.at=Date.now();
      choice.authorization=action==='restore'?randomUUID():undefined;
      if(retry)choice.attempt=(choice.attempt??1)+1;
      choice.requestPair=action==='restore'?requester.pairId:undefined;
      choice.requester=action==='restore'&&room?.kind==='room'?requester:undefined;
      choice.requestMembership=action==='restore'&&room?.kind==='room'?room.membershipId:undefined;
      if(!retry){delete choice.error;delete choice.errorPhase;delete choice.actual;delete choice.nativeCode;}
      this.cancelOffers(peer,choice);
      this.save(peer,state);
    });
    else if(!(action==='keep'&&choice.state==='kept'||action==='restore'&&['restore_pending','restoring','restored','failed'].includes(choice.state)))
      throw new BridgeError('permission_choice_changed','该权限选择已结算。');
    return changeView(choice);
  }

  patrolIds():Set<string>{
    const ids=new Set<string>();
    for(const family of ['takeover','takeoverPermission'])
      for(const name of this.store.settingKeys(family))ids.add(name.slice(family.length+1));
    return ids;
  }
  synchronize(id:string,compareOnly=false):Promise<void>{
    const current=this.running.get(id);if(current)return current;
    const peer=this.store.getPeer(id),state=peer&&this.state(peer);
    if(!peer||!state||!state.closing&&(compareOnly||!pending(state.choice)&&!state.inFlight))return Promise.resolve();
    return this.run(id,()=>this.advance(peer,state,compareOnly));
  }
  private run(id:string,start:()=>Promise<void>):Promise<void>{
    const work=start().finally(()=>{if(this.running.get(id)===work)this.running.delete(id);});
    this.running.set(id,work);
    return work;
  }
  async prepareOpen(id:string):Promise<void>{
    for(let running=this.running.get(id);running;running=this.running.get(id))await running;
    this.ordered.delete(id);
    const peer=this.store.getPeer(id),state=peer&&this.state(peer);
    const host=peer&&this.hosts[peer.host];
    if(!peer||!state||!host||this.lifecycle.active(id)||this.lifecycle.stopped())return;
    await this.run(id,async()=>{
      if(state.inFlight)await this.reconcile(peer,state,true);
      const latest=this.current(id);
      if(latest?.closing)await this.close(peer,latest,host);
    });
  }
  private returnRequestToChoice(peer:Peer,id:string):boolean{
    const state=this.current(peer.id),choice=state?.choice;
    if(state&&choice?.id===id&&choice.state==='pending'){this.offer(peer,state,choice);return true;}
    if(!state||choice?.id!==id||choice.state!=='restore_pending'||this.requestCurrent(peer,choice))return false;
    this.store.transaction(()=>{
      revoke(choice);
      if(pending(choice))this.offer(peer,state,choice);this.save(peer,state);
    });
    return true;
  }
  private requestCurrent(peer:Peer,choice:Choice):boolean{
    const room=this.store.cooperationFor(peer.id);
    return !!room&&choice.requestPair===room.id&&
      (choice.requestMembership===undefined||choice.requestMembership===room.membershipId)&&
      (!choice.requester||this.recipients(peer).some(recipient=>sameRecipient(recipient,choice.requester)));
  }
  private recordAccepted(peer:Peer,state:PermissionState,opened:TakeoverPermissionEvidence,final:TakeoverPermissionEvidence):void{
    const accepted=state.accepted,continuous=accepted&&opened.offset>=accepted.final.offset&&sameSnapshot(opened,accepted.final);
    let previous=continuous?accepted.previous:[];
    const host=this.hosts[peer.host];
    try{
      const references=host?.references?.(peer);
      if(references)previous=previous.filter(value=>references.some(reference=>sameSnapshot(value,reference)));
    }catch{                            }
    if(sameTakeoverScope(opened,final)&&!sameTakeoverPermission(opened.policy,final.policy))
      previous=[...previous.filter(value=>!sameSnapshot(value,opened)),opened];
    state.accepted=previous.length&&sameTakeoverScope(opened,final)?{previous,final}:undefined;
  }
  private async close(peer:Peer,state:PermissionState,host:PermissionHost):Promise<PermissionState|undefined>{
    const {id,opened,subject}=state.closing!;
    if(state.inFlight?.openedDuringCheck&&!state.inFlight.crossed)return state;
    let final:TakeoverPermissionEvidence;
    try{final=await host.observe(peer,opened);}catch{return;}
    const current=this.current(peer.id);
    if(this.lifecycle.stopped()||this.lifecycle.active(peer.id)||current?.closing?.id!==id||!sameTakeoverHistory(opened,final)||final.offset<opened.offset)return;
    this.store.transaction(()=>{

      if(current.carryLease&&current.carryLease!==id){this.discardCarry(peer,current);delete current.accepted;}
      const previous=current.carry;
      const original=!sameTakeoverScope(opened,final)?opened:current.carryOriginal??previous?.original??opened;
      this.recordAccepted(peer,current,opened,final);
      const reusable=previous&&sameSnapshot(previous.original,original)&&sameSnapshot(previous.final,final)&&!sameTakeoverPermission(original.policy,final.policy);
      if(previous&&!reusable)this.cancelOffers(peer,previous);
      if(current.closing?.detached){

        if(subject)this.store.rooms.recordSettlement(subject.membershipId);
        current.choice=undefined;
      }else if(sameTakeoverPermission(original.policy,final.policy)){
        if(previous?.state==='failed'){
          current.choice={...previous,state:'restored',at:Date.now(),error:undefined,errorPhase:undefined,actual:undefined,nativeCode:undefined};
        }else if(previous)current.choice=undefined;
      }else{
        const at=Date.now();
        current.choice=reusable?{...previous!,final,subject}:
          {id,original,final,state:'pending',subject,firstSeenAt:at,at,unavailable:host.unavailable(original,final)};
      }
      clearCarry(current);delete current.closing;
      if(current.choice?.state==='pending')this.offer(peer,current,current.choice);
      this.save(peer,current);
    });
    return current;
  }
  private finish(peer:Peer,id:string,status:'restored'|'failed'|'superseded',phase:TakeoverPermissionView['error_phase'],code?:string,evidence?:TakeoverPermissionEvidence):void{
    const state=this.current(peer.id),flight=state?.inFlight?.choice.id===id?state.inFlight:undefined;
    const choice=flight?.choice??state?.choice;
    if(this.lifecycle.stopped()||!state||choice?.id!==id||!flight&&choice.state!=='restore_pending')return;
    this.store.transaction(()=>{
      choice.state=status;choice.error=code;choice.errorPhase=code?phase:undefined;choice.at=Date.now();
      if(code==='permission_order_unsupported')choice.unavailable=code;
      if(code==='restore_attribution_unconfirmed')choice.ambiguous=true;
      delete choice.authorization;delete choice.actual;delete choice.nativeCode;
      if(code==='native_error')choice.nativeCode=flight?.intent.rejected;
      if(evidence){
        if(flight?.openedDuringCheck&&!flight.crossed){
          if(state.accepted&&!sameSnapshot(evidence,state.accepted.final))delete state.accepted;
          if(state.closing?.subject)this.store.rooms.recordSettlement(state.closing.subject.membershipId);
          delete state.closing;
        }else if(!flight?.crossed){
          if(status==='restored')this.recordAccepted(peer,state,flight?.intent.before??choice.final,evidence);
          else if(state.accepted&&!sameSnapshot(state.accepted.final,evidence))delete state.accepted;
        }
        if(status!=='restored')choice.actual=evidence;
      }
      const reports=reportRefs(flight);
      for(const ref of reports){
        const reported=this.delivery.reconcileNotice(ref.pairId,ref.id,ref.noticeId);
        if(reported&&status==='restored')choice.correction=true;
      }
      if(reports.length)choice.attempt=(choice.attempt??1)+1;
      if(flight){
        this.ordered.delete(peer.id);delete state.inFlight;
        if(!flight.detached)state.choice??=choice;
        else{
          const member=choice.subject?.membershipId??choice.requestMembership;
          if(member)this.store.rooms.recordSettlement(member);
          if(choice.requester?.membershipId)this.store.rooms.recordSettlement(choice.requester.membershipId);
        }
      }
      if(flight&&!flight.detached&&code==='restore_not_applied'&&state.choice===choice&&choice.requestPair!==this.store.cooperationFor(peer.id)?.id){

        delete choice.error;delete choice.errorPhase;delete choice.actual;delete choice.nativeCode;
        revoke(choice);choice.attempt=(choice.attempt??1)+1;
        this.offer(peer,state,choice);
      }else if(!flight?.detached)this.notify(this.resultRecipient(peer,choice),peer,choice,true);
      if(state.isolated)this.store.deleteSetting(key(peer.id));else this.save(peer,state);
    });
  }
  private settle(peer:Peer,attempt:string,evidence:TakeoverPermissionEvidence):boolean{
    const flight=this.current(peer.id)?.inFlight;
    if(!flight||this.attempt(flight)!==attempt||this.lifecycle.active(peer.id))return false;
    const {choice,intent}=flight;
    if(evidence.sessionId!==intent.before.sessionId)return false;
    const sameHistory=sameTakeoverHistory(intent.before,evidence);
    if(sameHistory&&evidence.offset<=intent.before.offset)return false;

    const code=flight.openedDuringCheck?'restore_attribution_unconfirmed':intent.rejected?'native_error':
      !sameTakeoverScope(choice.original,evidence)?'restore_verification_mismatch':
      sameTakeoverPermission(choice.original.policy,evidence.policy)?undefined:
      sameSnapshot(intent.before,evidence)?'restore_not_applied':'restore_mismatch';
    this.finish(peer,choice.id,code?'failed':'restored','after_write',code,evidence);
    return true;
  }
  private async discharged(peer:Peer,flight:InFlight):Promise<boolean>{
    const host=this.hosts[peer.host];
    if(!host?.writerExited)return false;
    let exited=false;
    try{exited=await host.writerExited(flight.intent);}catch{return false;}
    if(!exited||this.lifecycle.stopped())return false;
    const state=this.current(peer.id),old=state?.inFlight;
    if(!state||!old||this.attempt(old)!==this.attempt(flight))return true;

    this.store.transaction(()=>{
      this.ordered.delete(peer.id);
      for(const ref of reportRefs(old))this.delivery.reconcileNotice(ref.pairId,ref.id,ref.noticeId);
      for(const member of new Set([old.choice.subject?.membershipId,old.choice.requester?.membershipId]))
        if(member)this.store.rooms.recordSettlement(member);
      if(!old.crossed){
        if(state.closing?.subject)this.store.rooms.recordSettlement(state.closing.subject.membershipId);
        delete state.closing;delete state.accepted;
        if(old.openedDuringCheck){
          const lease=this.store.setting<Takeover>('takeover:'+peer.id);
          if(lease?.sessionId===state.sessionId)state.ignoredLease=lease.id;
        }
      }
      delete state.inFlight;
      if(state.isolated)this.store.deleteSetting(key(peer.id));else this.save(peer,state);
    });
    return true;
  }
  private routeGuard(peer:Peer,endpoint:Endpoint,{membership,requester,observer}:PermissionRoute,validate:()=>boolean,readOnly=false):()=>void{
    return ()=>{
      const current=this.store.getPeer(peer.id),route=this.store.endpoint(peer.id),pair=observer?undefined:this.store.cooperationFor(peer.id);
      if(!current||current.owner!==peer.owner||current.sessionId!==peer.sessionId||!observer&&(current.owner!=='nxbridge'||!pair)||
         !this.store.membershipMatches(peer.id,membership)||!validate())
        throw new BridgeError('session_changed','恢复期间搭档或会话已改变。');
      if(this.lifecycle.stopped()||this.lifecycle.active(peer.id)||!route||!codexRuntimeEndpoint(route,endpoint,'route')||
        route.bindingEpoch!==endpoint.bindingEpoch||route.native?.pid!==endpoint.native?.pid||route.native?.procStart!==endpoint.native?.procStart||
        !readOnly&&(pair?.paused||current.state==='paused')||!this.lifecycle.authorized(current,route,pair,requester)||
        observer&&observer.sessionId!==current.sessionId&&!this.lifecycle.authorized(observer,route,undefined))
        throw new RuntimeRecoveryHold('owned_subscription_waiting','等待后台重新接通后核对权限。');
    };
  }
  private async reconcile(peer:Peer,state:PermissionState,opening?:true):Promise<void>{
    const host=this.hosts[peer.host]!,flight=state.inFlight!,attempt=this.attempt(flight);
    const current=()=>{
      const latest=this.current(peer.id);
      return latest?.inFlight&&this.attempt(latest.inFlight)===attempt?latest:undefined;
    };
    if(await this.discharged(peer,flight))return;
    const latest=current();
    if(this.lifecycle.stopped()||this.lifecycle.active(peer.id)||!latest?.inFlight)return;

    const target=latest.isolated?{...peer,sessionId:latest.sessionId}:peer;
    const endpoint=this.store.endpoint(peer.id),pair=this.store.cooperationFor(peer.id);
    const pending=latest.inFlight,detached=pending.detached?pending.intent:undefined;
    const route:PermissionRoute|undefined=detached?{membership:pair,observer:target}:pair?{membership:pair}:undefined;
    if(!route)return;
    const paused=peer.state==='paused'||!!pair?.paused;
    const original=paused?pending.intent:detached;
    const liveGeneration=endpoint&&(host.probeGeneration?host.probeGeneration(target,endpoint,original):endpoint.epoch);
    const generation=liveGeneration??(endpoint&&'route:'+endpoint.epoch);
    const probe=pending.probe?.generation===generation?pending.probe:undefined;

    if(probe?.unavailable)return;
    const readOnly=!!original||pending.choice.requestPair!==pair?.id||!!pending.openedDuringCheck||
      !opening&&(probe?.attempts??0)>=PROBE_BACKOFF_MS.length;
    if(endpoint&&this.lifecycle.authorized(peer,endpoint,detached?undefined:pair)&&generation
      &&(opening||((paused?probe?.pausedUntil:probe?.nextAt)??0)<=Date.now())){
      const guard=this.routeGuard(peer,endpoint,route,()=>{
        const active=current()?.inFlight;
        return !!active&&!!active.detached===!!detached&&(readOnly||!active.openedDuringCheck)&&
          (!host.probeGeneration||host.probeGeneration(target,endpoint,original)===liveGeneration);
      },readOnly);
      let release:(()=>void)|undefined,submitted=false;
      const attempts=probe?.attempts??0;
      const retry=(count:number,preflightFailures:number,after:number,unavailable?:TakeoverPermissionHold['order_unavailable'])=>{
        const state=current();
        if(!state?.inFlight)return;

        state.inFlight.probe=paused?{generation,attempts:count,...probe,nextAt:probe?.nextAt??0,pausedUntil:Date.now()+after,unavailable}:
          {generation,attempts:count,preflightFailures,nextAt:Date.now()+after,unavailable};
        this.save(peer,state);
      };
      const deferPreflight=()=>{
        if(this.lifecycle.stopped())return;
        const failures=Math.min((probe?.preflightFailures??0)+1,PROBE_PREFLIGHT_BACKOFF_MS.length);
        retry(attempts,failures,PROBE_PREFLIGHT_BACKOFF_MS[failures-1]!);
      };
      if(readOnly)retry(attempts,0,READ_ONLY_RECHECK_MS);
      if(!liveGeneration||!this.lifecycle.available(peer,opening,readOnly)){if(!readOnly)deferPreflight();}
      else{
        try{
          if(!opening)release=this.lifecycle.occupy(peer.id);
          guard();
          let ordered=false;
          const evidence=await host.probe(target,endpoint,flight.intent.before,guard,()=>{
            if(readOnly)throw new BridgeError('policy_unverified','自动探测已转为只读核对。');
            const count=Math.min(attempts+1,PROBE_BACKOFF_MS.length);
            retry(count,0,PROBE_BACKOFF_MS[count-1]!);submitted=true;
          },readOnly,pending.intent,()=>{
            guard();ordered=true;
            if(opening)this.ordered.set(peer.id,{attempt,generation:liveGeneration,membership:pair,detached:pending.detached});
          },original?true:undefined);
          guard();
          if(ordered)this.settle(peer,attempt,evidence);
        }catch(error){
          if(error instanceof BridgeError&&error.code==='permission_order_unsupported'){
            try{guard();}catch{return;}
            retry(attempts,0,0,error.code);
          }else if(!submitted&&!readOnly)deferPreflight();
        }finally{release?.();}
      }
    }
  }
  private async advance(peer:Peer,state:PermissionState,compareOnly:boolean):Promise<void>{
    const host=this.hosts[peer.host];if(!host||this.lifecycle.stopped())return;
    if(this.lifecycle.active(peer.id)){
      if(state.inFlight)await this.discharged(peer,state.inFlight);
      return;
    }
    if(state.closing){
      const closed=await this.close(peer,state,host);
      if(closed)state=closed;
    }
    if(compareOnly)return;
    if(state.inFlight){
      await this.reconcile(peer,state);
      return;
    }
    const choice=state.choice;if(!choice||state.closing)return;
    if(choice.state==='pending'){this.offer(peer,state,choice);return;}
    if(choice.state!=='restore_pending')return;
    const pair=this.store.cooperationFor(peer.id),endpoint=this.store.endpoint(peer.id);
    if(this.returnRequestToChoice(peer,choice.id)||!pair)return;
    if(!endpoint||pair.paused||!this.lifecycle.available(peer))return;
    let flight:InFlight|undefined,release:(()=>void)|undefined,ordered=false;
    const guard=this.routeGuard(peer,endpoint,{membership:pair,requester:choice.requester},()=>{
      const current=this.current(peer.id),latest=current?.choice;
      return flight?!!current?.inFlight&&this.attempt(current.inFlight)===this.attempt(flight)&&!current.inFlight.detached:
        !current?.inFlight&&latest?.id===choice.id&&latest.state==='restore_pending'&&latest.authorization===choice.authorization&&
        (!choice.requester||sameRecipient(choice.requester,latest.requester))&&this.requestCurrent(peer,latest);
    });
    try{
      release=this.lifecycle.occupy(peer.id);
      const final=await host.restore(peer,endpoint,choice.original,choice.final,guard,intent=>{

        guard();
        const latest=this.current(peer.id)!;
        flight={choice:{...latest.choice!,state:'restoring',at:intent.at},intent};
        this.armed.set(peer.id,this.attempt(flight));
        this.save(peer,{...latest,choice:undefined,inFlight:flight});
      },rejected=>{
        if(!flight||this.lifecycle.stopped())return;
        const current=this.current(peer.id),active=current?.inFlight;
        if(!current||!active||this.attempt(active)!==this.attempt(flight))return;
        if(rejected)active.intent.rejected=rejected;else active.intent.enqueued=true;
        this.save(peer,current);
      },()=>{guard();ordered=true;},()=>{

        if(!flight||this.armed.get(peer.id)!==this.attempt(flight))throw new BridgeError('session_changed','权限写入已撤销。');
        this.armed.delete(peer.id);
      });
      guard();
      if(flight){if(ordered)this.settle(peer,this.attempt(flight),final);}
      else if(sameSnapshot(choice.original,final))this.finish(peer,choice.id,'restored',undefined,undefined,final);
    }catch(error){
      if(!flight){
        const latest=this.current(peer.id)?.choice;
        if(this.returnRequestToChoice(peer,choice.id)||latest?.authorization!==choice.authorization)return;
        try{guard();}catch{return;}
      }
      const outcome=submissionError(error,!!flight);
      if(outcome.kind==='failed'||outcome.kind==='superseded')this.finish(peer,choice.id,outcome.kind,'before_write',outcome.code);
    }finally{this.armed.delete(peer.id);release?.();}
  }
}
