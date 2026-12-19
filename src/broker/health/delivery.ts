import {randomUUID} from 'node:crypto';
import {partnerOf,type Pair,type Peer} from '../../types.js';
import type {Store} from '../../storage/store.js';
import {claudeAutoKey,type ClaudeAutoFallback} from '../../storage/claude-resume-state.js';
import {effectEndpoint,effectReader,sameEffect,type EffectScope} from '../../storage/effect-scope.js';
import type {OutstandingDeliveryFact} from '../../storage/rooms.js';
import {HealthNoticePolicy,noticeTier,type WakeNotice} from './notice-policy.js';
import {type RuntimeAvailability,type DeliveryCounts,unsettledCount,type RuntimeNotice,type HealthStorage,deliveryHealthKey,noticeScope,roomNoticeScope,runtimeNoticeText} from './contracts.js';
import {missingClaudeInboxModelText,missingCodexSocketModelText} from './runtime-incidents.js';
import {refreshHealth,type ApplyChange} from './refresh.js';
import {legacyRoomSubject} from './legacy-notice.js';
interface DeliveryIncident {id:string;active:boolean;reasons:string[];notices:RuntimeNotice[];checkedAt:number;scope?:string;effect?:EffectScope;revision?:number;alertAdmitted?:boolean;restartSignature?:string;since?:number;dependencySince?:number;unverified?:{since:number;lastAt:number;count:number}}


export function matchesNoticeAttempt(notice:RuntimeNotice|undefined,id:string,attemptId:string|undefined):boolean{
  return !!notice?.admitted&&notice.id===id&&notice.batchId===id&&
    (attemptId===undefined?(notice.attempts??1)===1:attemptId===notice.attemptId);
}
export type RetainedNoticeAttempts=Map<string,Pick<RuntimeNotice,'id'|'attemptId'>>;
const manualCopyKind='room:claude_auto_mode:';

export function roomManualCopyResolved(store:Store,notice:RuntimeNotice):boolean{
  if(!notice.kind?.startsWith(manualCopyKind))return false;
  const subject=notice.subjectSession;
  if(!subject||!notice.factKey)return true;
  const value=store.setting<ClaudeAutoFallback>(claudeAutoKey(subject.id));
  return value?.group_kind!=='room'||value.phase!=='ready'||!!value.mode_mismatch||
    value.session_id!==subject.sessionId||value.launch_id!==notice.factKey||value.notice_id!==notice.id;
}

function noticeAuthority(n:RuntimeNotice){
  if(n.source==='takeover_permission_result')return 'pairResult' as const;
  if(n.kind==='bridge_restart'||n.kind==='room:reply_owed'||n.kind==='room:question_result'||n.kind==='room:codex_resume_mismatch')return 'session' as const;
  if(n.source==='takeover_permission_change'||n.source==='idle_unanswered'||n.source==='background_completed'||
    n.kind==='room:member_joined'||n.kind==='room:member_facts'||n.kind==='room:delivery_terminal'||n.kind?.startsWith(manualCopyKind))
    return 'subjectSession' as const;
}
function legacyNoticeEffect(storage:HealthStorage,group:string,recipient:string,n:RuntimeNotice,reader:ReturnType<typeof effectReader>){
  const member=storage.cooperationFor?.(recipient),peer=storage.getPeer?.(recipient);
  if(!peer||member?.id!==group)return;
  const binding=storage.bindings?.current(recipient);
  let subject=n.subjectSession?.id??n.subjectId;
  if(n.recipientSessionId!==undefined&&peer.sessionId!==n.recipientSessionId||
    n.subjectSession&&storage.getPeer?.(n.subjectSession.id)?.sessionId!==n.subjectSession.sessionId)return;
  if(member.kind==='pair'){
    const pair=storage.pairFor?.(recipient),partner=pair&&storage.getPeer?.(partnerOf(pair,recipient));
    if(!pair||!partner||subject&&subject!==partner.id)return;
    const permission=n.source==='takeover_permission_result'||n.source==='takeover_permission_change';
    if(!n.scope){
      if(!permission||!n.subjectSession||n.kind?.startsWith('room:')||n.source==='takeover_permission_change'&&!n.recipientSessionId)return;
    }else if(n.scope!==noticeScope(pair,peer,partner,binding?.epoch,storage.bindings?.current(partner.id)?.epoch))return;
  }else{
    const endpoint=effectEndpoint(storage,peer,binding);
    if(endpoint===null||n.scope!==roomNoticeScope(group,member.membershipId,peer,endpoint?.epoch,binding?.epoch))return;
    subject=legacyRoomSubject(storage,group,recipient,n);
    if(!subject)return;
  }
  return reader.capture(subject,noticeAuthority(n));
}
const pendingNotice=(n:RuntimeNotice)=>!n.admitted&&(n.state==='pending'||n.state==='sending');

const obsoleteRoomAdvice=(n:RuntimeNotice)=>/^room:health:[^:]+:contract_inactive$/.test(n.kind??'');
function resolveCondition(n:RuntimeNotice):void{
  delete n.retainUntilReconciled;
  if(n.submissionOpen)n.conditionResolved=true;
  else if(pendingNotice(n)){n.state='denied';n.error='condition resolved before delivery';}
}

function fitNotices(eligible:RuntimeNotice[],maxBytes:number,anchor?:RuntimeNotice):RuntimeNotice[]{
  if(!Number.isFinite(maxBytes))return eligible;
  let bytes=anchor?Buffer.byteLength(runtimeNoticeText(anchor)):0;
  if(bytes>maxBytes)return[];
  const messages=new Set(anchor?[anchor.message]:[]);
  return eligible.filter(candidate=>{
    if(messages.has(candidate.message))return true;
    const extra=messages.size?1+Buffer.byteLength(candidate.message):Buffer.byteLength(runtimeNoticeText(candidate));
    if(bytes+extra>maxBytes)return false;
    bytes+=extra;messages.add(candidate.message);return true;
  });
}


function noticeReader(storage:HealthStorage,group:string,recipient:string){
  const reader=effectReader(storage,group,recipient);
  function effect(n:RuntimeNotice){
    if(!n.effect&&pendingNotice(n))n.effect=legacyNoticeEffect(storage,group,recipient,n,reader);
    return n.effect;
  }
  return{...reader,effect,noticeStatus:(n:RuntimeNotice)=>pendingNotice(n)&&obsoleteRoomAdvice(n)?'cancelled' as const:reader.status(effect(n))};
}
const revoke=(n:RuntimeNotice)=>{n.state='denied';n.error='notice scope changed';delete n.retainUntilReconciled;};
const countsText=(c:DeliveryCounts)=>((Object.entries({unsent:c.accepted,sending:c.sending,'queued-unread':c.runtimeQueued,held:c.held,unknown:c.unknown}).filter(([,count])=>count).map(([label,count])=>`${label}=${count}`).join(', '))||'none');
const waitingIdle=(notice:RuntimeNotice)=>(notice.source==='idle_unanswered'||notice.source==='background_completed')&&!notice.admitted&&notice.state==='denied'&&notice.error==='condition resolved before delivery';

export const STALE_DELIVERY_AGE_MS=300000;
export const STALE_DELIVERY_NOTICE_PREFIX='stale-delivery:';
export const isStaleDeliveryNotice=(notice:RuntimeNotice)=>notice.kind==='stale_delivery';
export const isRoomHealthNotice=(notice:RuntimeNotice)=>isStaleDeliveryNotice(notice)||notice.kind?.startsWith('room:')===true;
interface NativeUserNoticeView {scope?:string;visible(notice:RuntimeNotice):boolean}
const runtimeOnlyNotice=(notice:RuntimeNotice)=>!notice.source&&!isStaleDeliveryNotice(notice)&&!['room:native_user','room:question_relay'].includes(notice.kind??'');
const nativeUserVisible=(notice:RuntimeNotice,view:NativeUserNoticeView|undefined)=>
  notice.kind==='room:question_relay'?!!view&&notice.scope===view.scope&&view.visible(notice):
    notice.kind!=='room:native_user'||!view||notice.scope===view.scope&&view.visible(notice);
export function staleDeliveryText(fact:OutstandingDeliveryFact):string{
  const state=fact.state==='unknown'?'Delivery is still unconfirmed for at least one recipient.':'Delivery is still pending for at least one recipient.';
  return `Your message ${fact.id} was saved at least 5 minutes ago. ${state} Do not resend this message.`;
}


export class DeliveryHealth {
  private policy:HealthNoticePolicy;
  constructor(private storage:HealthStorage,private readNativeUserView?:(recipient:string)=>NativeUserNoticeView,historyReview?:(id:string)=>boolean){this.policy=new HealthNoticePolicy(storage,historyReview);}
  private nativeUserView(recipient:string,value:DeliveryIncident|undefined,matches?:(notice:RuntimeNotice)=>boolean):NativeUserNoticeView|undefined{
    return value?.notices.some(notice=>['room:native_user','room:question_relay'].includes(notice.kind??'')&&(matches?matches(notice):!notice.admitted&&(notice.state==='pending'||notice.state==='sending')))
      ?this.readNativeUserView?.(recipient):undefined;
  }
  bindForegroundEdge(read:(recipient:string)=>string):void{this.policy.bindForegroundEdge(read);}
  bindForegroundWindow(read:(recipient:string)=>boolean):void{this.policy.bindForegroundWindow(read);}
  canWake(recipient:string,notice:WakeNotice):boolean{return this.policy.canWake(recipient,notice);}
  private retain(recipient:string,notices:RuntimeNotice[],keep:(notice:RuntimeNotice)=>boolean):RuntimeNotice[]{
    return notices.filter(notice=>{
      if(keep(notice))return true;

      if(notice.submissionOpen)return true;

      if(notice.state==='submitted'&&notice.source==='managed_recovery'&&notice.kind==='room:managed_recovery:'+notice.subjectId){
        const incident=this.storage.setting<import('../recovery/managed-recovery.js').ManagedIncident>('managedRecovery:'+notice.subjectId);
        if(incident&&incident.id===notice.incidentId&&incident.state!=='closed')return true;
      }

      if(notice.admitted)this.policy.resolve(recipient,notice.attemptId??notice.batchId??notice.id,true);
      if(notice.admitted&&notice.state==='unknown'){notice.message='';return true;}
      return false;
    });
  }

  restartNotices(pairId:string,recipient:string,retained?:Pick<RuntimeNotice,'id'|'attemptId'>):void{
    const key=deliveryHealthKey(pairId,recipient);
    refreshHealth(this.storage,apply=>{
      const value=this.storage.setting<DeliveryIncident>(key);if(!value?.notices)return;
      const reader=noticeReader(this.storage,pairId,recipient);
      const anchor=retained&&value.notices.find(n=>matchesNoticeAttempt(n,retained.id,retained.attemptId));
      const inBatch=(n:RuntimeNotice)=>!!anchor&&n.batchId===anchor.id&&n.attemptId===anchor.attemptId;
      const keep=anchor&&value.notices.every(n=>!inBatch(n)||n.admitted&&n.submissionOpen&&n.state==='unknown'&&reader.noticeStatus(n)!=='cancelled');
      const consumed=new Set<string>();
      let changed=false;
      for(const n of value.notices){
        if(pendingNotice(n)){
          if(!n.effect)changed=true;
          if(reader.noticeStatus(n)==='cancelled'){revoke(n);changed=true;}
          else if(n.state==='sending'){n.state='pending';delete n.claimedAt;changed=true;}
        }
        if(n.submissionOpen&&!(keep&&inBatch(n))){consumed.add(n.attemptId??n.batchId??n.id);delete n.submissionOpen;changed=true;}
      }
      if(changed)apply(()=>{
        for(const attempt of consumed)this.policy.resolve(recipient,attempt,true);
        this.storage.setSetting(key,value);
      });
    });
  }
  async reconcileAtStartup(store:Pick<Store,'faults'|'peer'|'deliveryCounts'|'unsettledDeliveryFacts'|'settingKeys'>,snapshot:ReturnType<Store['interruptedDeliverySnapshot']>,
    retained?:RetainedNoticeAttempts):Promise<void>{
    for(const key of store.settingKeys('turnHealthDelivery')){
      const split=key.lastIndexOf(':'),id=key.slice(split+1);
      store.faults.sync('startup_notices:'+id,()=>this.restartNotices(key.slice('turnHealthDelivery:'.length,split),id,retained?.get(key)));
    }
    for(const pair of snapshot.pairs)for(const id of [pair.codex,pair.claude])await store.faults.run('startup_delivery:'+id,()=>
      this.restarted(pair,store.peer(id),store.deliveryCounts(pair.id,id,'active'),store.unsettledDeliveryFacts(pair.id,id),snapshot.sending.get(id)??0));
  }
  reconcileStaleDelivery(cooperationId:string,senderId:string,scope:string,fact?:OutstandingDeliveryFact):void{
    const key=deliveryHealthKey(cooperationId,senderId),id=fact&&STALE_DELIVERY_NOTICE_PREFIX+fact.id;
    const desired:RuntimeNotice|undefined=fact&&id?{id,kind:'stale_delivery',factKey:fact.id,scope,since:fact.createdAt,
      effect:effectReader(this.storage,cooperationId,senderId).capture(fact.recipientId),
      message:staleDeliveryText(fact),state:'pending',tier:3,wake:false,retainUntilReconciled:true}:undefined;
    const obsolete=(notice:RuntimeNotice)=>isStaleDeliveryNotice(notice)&&notice.retainUntilReconciled&&
      (notice.id!==id||notice.admitted&&notice.scope!==scope);
    const resolved=(notice:RuntimeNotice)=>notice.state==='denied'&&
      (notice.error==='condition resolved before delivery'||notice.error==='notice scope changed');
    const refresh=(notice:RuntimeNotice)=>!!desired?.effect&&!notice.admitted&&
      (notice.state==='pending'||notice.state==='sending'||resolved(notice))&&
      (notice.scope!==scope||notice.message!==desired.message||resolved(notice)||!sameEffect(notice.effect,desired.effect));
    const snapshot=this.storage.setting<DeliveryIncident>(key),prior=snapshot?.notices.find(notice=>notice.id===id);
    const newFact=desired?.effect&&!prior&&!this.policy.sameFact(senderId,desired);
    if(!snapshot?.notices.some(obsolete)&&!newFact&&(!prior||!refresh(prior)))return;
    this.storage.transaction(()=>{
      const value=this.storage.setting<DeliveryIncident>(key)??{id:randomUUID(),active:false,reasons:[],notices:[],checkedAt:Date.now()};
      let changed=false;
      for(const notice of value.notices)if(obsolete(notice)){
        resolveCondition(notice);
        changed=true;
      }
      const existing=value.notices.find(notice=>notice.id===id);
      if(desired&&existing&&refresh(existing)){
        if(resolved(existing)){delete existing.error;delete existing.claimedAt;existing.state='pending';}
        Object.assign(existing,{scope,effect:desired.effect,message:desired.message,retainUntilReconciled:true,revision:(existing.revision??0)+1});
        changed=true;
      }else if(desired?.effect&&!existing&&!this.policy.sameFact(senderId,desired)){
        value.notices=this.retain(senderId,value.notices,notice=>!isStaleDeliveryNotice(notice)||!!notice.retainUntilReconciled);
        value.notices.push(desired);
        changed=true;
      }
      if(changed)this.storage.setSetting(key,value);
    });
  }
  enqueue(pairId:string,recipientId:string,input:RuntimeNotice):boolean{
    return refreshHealth(this.storage,apply=>{
      const reader=noticeReader(this.storage,pairId,recipientId);
      const effect=input.effect??reader.capture(input.subjectId??input.subjectSession?.id,noticeAuthority(input));
      if(!effect||reader.status(effect)==='cancelled')return false;
      const notice={...input,effect};
      if(this.policy.sameFact(recipientId,notice))return false;
      const key=deliveryHealthKey(pairId,recipientId),value=this.storage.setting<DeliveryIncident>(key)??{id:randomUUID(),active:false,reasons:[],notices:[],checkedAt:Date.now()};
      const existing=value.notices.find(n=>n.id===notice.id);
      if(existing){
        if(!sameEffect(reader.effect(existing),effect,this.storage.bindings)){

          if(!existing.admitted&&!existing.attempts&&(existing.effect||pendingNotice(existing)))apply(()=>{
            value.notices[value.notices.indexOf(existing)]=notice;this.storage.setSetting(key,value);
          });
          return false;
        }

        const cancelled=existing.state==='denied'&&existing.error==='condition resolved before delivery';
        if(notice.source==='managed_recovery'&&!existing.admitted&&(existing.state==='pending'||existing.state==='sending'||cancelled)){
          const before=JSON.stringify(existing);
          if(cancelled){delete existing.error;delete existing.claimedAt;}
          Object.assign(existing,notice);
          if(before!==JSON.stringify(existing))apply(()=>this.storage.setSetting(key,value));
        }
        return false;
      }
      apply(()=>{
        value.notices=this.retain(recipientId,value.notices,n=>{
          if(pendingNotice(n)&&reader.noticeStatus(n)==='cancelled')revoke(n);
          return !!n.retainUntilReconciled||pendingNotice(n)||waitingIdle(n)&&n.kind!==notice.kind;
        });
        value.notices.push(notice);this.storage.setSetting(key,value);
      });
      return true;
    });
  }
  cancel(pairId:string,recipientId:string,id:string,parent?:ApplyChange):void{
    this.cancelWhere(pairId,recipientId,notice=>notice.id===id,parent);
  }
  needsReconciliation(pairId:string,recipientId:string):boolean{
    return this.storage.setting<DeliveryIncident>(deliveryHealthKey(pairId,recipientId))?.notices.some(
      notice=>pendingNotice(notice)||notice.retainUntilReconciled)===true;
  }
  resolveRetainedWhere(pairId:string,recipientId:string,ended:(notice:RuntimeNotice)=>boolean,parent?:ApplyChange):void{
    refreshHealth(this.storage,apply=>{
      const key=deliveryHealthKey(pairId,recipientId),value=this.storage.setting<DeliveryIncident>(key);
      const resolved=value?.notices.filter(notice=>notice.retainUntilReconciled&&ended(notice))??[];
      if(!value||!resolved.length)return;
      for(const notice of resolved)resolveCondition(notice);
      apply(()=>this.storage.setSetting(key,value));
    },parent);
  }
  cancelWhere(pairId:string,recipientId:string,ended:(notice:RuntimeNotice)=>boolean,parent?:ApplyChange):void{
    const key=deliveryHealthKey(pairId,recipientId);
    refreshHealth(this.storage,apply=>{
      const value=this.storage.setting<DeliveryIncident>(key);let changed=false;
      for(const notice of value?.notices??[])if(pendingNotice(notice)&&ended(notice)){
        notice.state='denied';notice.error='condition resolved before delivery';changed=true;
      }
      if(changed)apply(()=>this.storage.setSetting(key,value));
    },parent);
  }
  reconcileNotice(pairId:string,recipientId:string,id:string,parent?:ApplyChange):boolean{
    return refreshHealth(this.storage,apply=>{
      const key=deliveryHealthKey(pairId,recipientId),value=this.storage.setting<DeliveryIncident>(key),notice=value?.notices.find(n=>n.id===id);
      if(!value||!notice)return false;
      if(!notice.retainUntilReconciled&&!pendingNotice(notice)&&(!notice.submissionOpen||notice.conditionResolved))return notice.admitted===true;
      resolveCondition(notice);
      apply(()=>this.storage.setSetting(key,value));
      return notice.admitted===true;
    },parent);
  }
  cancelSource(pairId:string,recipientId:string,source:string):void{
    this.cancelWhere(pairId,recipientId,notice=>notice.source===source);
  }
  cancelKind(pairId:string,recipientId:string,kind:string,keep?:string):void{
    this.cancelWhere(pairId,recipientId,notice=>notice.kind===kind&&notice.id!==keep);
  }

  promoteIdleNotices(pairId:string,recipientId:string):void{
    refreshHealth(this.storage,apply=>{
      const key=deliveryHealthKey(pairId,recipientId),value=this.storage.setting<DeliveryIncident>(key);
      if(!value)return;
      let changed=false;
      for(const notice of value.notices)if(notice.wakeWhenIdle&&!notice.admitted&&notice.state==='pending'){
        delete notice.wakeWhenIdle;notice.wake=true;notice.tier=4;changed=true;
      }
      if(changed)apply(()=>this.storage.setSetting(key,value));
    });
  }
  updatePending(pairId:string,recipientId:string,id:string,message:string,scope?:string,factKey?:string,fields?:Partial<RuntimeNotice>,parent?:ApplyChange):void{
    refreshHealth(this.storage,apply=>{
      const key=deliveryHealthKey(pairId,recipientId),value=this.storage.setting<DeliveryIncident>(key),notice=value?.notices.find(n=>n.id===id&&!n.admitted&&(n.state==='pending'||n.state==='sending'||waitingIdle(n)));
      if(notice){
        if(noticeReader(this.storage,pairId,recipientId).noticeStatus(notice)==='cancelled')return;
        const previous=JSON.stringify(notice);

        if(notice.state==='denied'){notice.state='pending';delete notice.error;delete notice.claimedAt;}
        notice.message=message;notice.scope=scope;if(factKey!==undefined)notice.factKey=factKey;if(fields)Object.assign(notice,fields);
        if(JSON.stringify(notice)===previous)return;
        notice.revision=(notice.revision??0)+1;apply(()=>this.storage.setSetting(key,value));
      }
    },parent);
  }
  succeeded(pairId:string,senderId:string,now=Date.now()):void{
    refreshHealth(this.storage,apply=>{
      const key=deliveryHealthKey(pairId,senderId),value=this.storage.setting<DeliveryIncident>(key);if(!value)return;
      const before=value.checkedAt===now?JSON.stringify(value):undefined;
      for(const notice of value.notices)if(notice.kind==='runtime'&&!notice.admitted){notice.state='denied';notice.error='condition resolved before delivery';}
      if(value.active)apply(()=>this.storage.event('health.delivery.recovered',{pairId,senderId,incidentId:value.id,functionalSuccessAt:now}));
      value.active=false;value.checkedAt=now;delete value.dependencySince;
      if(before===undefined||before!==JSON.stringify(value))apply(()=>this.storage.setSetting(key,value));
    });
  }
  observe(pair:Pair,sender:Peer,partner:Peer,counts:DeliveryCounts,availability:RuntimeAvailability,monitor=false,scope?:string,awaitingReply=false):void{
    refreshHealth(this.storage,apply=>{
      const key=deliveryHealthKey(pair.id,sender.id),previous=this.storage.setting<DeliveryIncident>(key),now=availability.checked_at;
      const reader=noticeReader(this.storage,pair.id,sender.id),effect=reader.capture(partner.id);
      if(!effect||reader.status(effect)!=='ready')return;
      const changedScope=previous?.effect!==undefined&&!sameEffect(previous.effect,effect);
      if(previous&&!changedScope&&(!scope||previous.scope===scope)&&now<previous.checkedAt)return;

      const before=previous?.checkedAt===now?JSON.stringify(previous):undefined;
      const save=(value:DeliveryIncident)=>{
        if(before===undefined||before!==JSON.stringify(value))apply(()=>this.storage.setSetting(key,value));
      };
      const managed=this.storage.setting<{pairId:string;state:string}>('managedRecovery:'+partner.id);
      if(managed?.pairId===pair.id&&managed.state!=='closed'){
        if(previous){previous.active=false;previous.checkedAt=now;for(const notice of previous.notices)if(notice.kind==='runtime'&&!notice.admitted)notice.state='denied';save(previous);}return;
      }
      let incident:DeliveryIncident=previous??{id:availability.incident?.id??randomUUID(),active:false,reasons:[],notices:[],checkedAt:now};
      if(previous&&(changedScope||previous.active&&!previous.effect)){
        for(const notice of previous.notices)if(pendingNotice(notice)&&reader.noticeStatus(notice)==='cancelled')revoke(notice);
        incident={id:availability.incident?.id??randomUUID(),active:false,reasons:[],notices:previous.notices,checkedAt:now};
      }
      incident.effect=effect;
      if(availability.state==='starting')return;
      const dependencySince=this.storage.deliveryDependencySince?.(pair.id,partner.id),unsettled=unsettledCount(counts)>0,dependent=unsettled||awaitingReply||dependencySince!==undefined;

      if(dependent)incident.dependencySince=dependencySince??(this.storage.deliveryDependencySince?now:incident.dependencySince??now);
      else delete incident.dependencySince;
      let bad=availability.state!=='reachable';
      const functional=availability.functionalSuccessAt;
      if(!bad&&incident.active&&unsettled&&(functional===undefined||functional<(incident.since??0)||now-functional<30000))bad=true;
      if(availability.incident?.state==='recovering'){
        for(const notice of incident.notices)if(notice.kind==='runtime'&&!notice.admitted)notice.state='denied';
        incident.checkedAt=now;save(incident);return;
      }
      if(!bad){
        for(const notice of incident.notices)if(notice.kind==='runtime'&&!notice.admitted)notice.state='denied';
        if(incident.active)apply(()=>this.storage.event('health.delivery.recovered',{pairId:pair.id,senderId:sender.id,incidentId:incident.id,functionalSuccessAt:functional}));
        incident.active=false;incident.checkedAt=now;incident.scope=scope??incident.scope;save(incident);return;
      }
      if(!dependent&&!incident.active&&!monitor)return;
      if(!incident.active){incident.id=availability.incident?.id??randomUUID();incident.since=availability.incident?.since??now;incident.alertAdmitted=false;}
      incident.active=true;incident.scope=scope??incident.scope;incident.checkedAt=now;incident.since??=now;incident.reasons=availability.reasons;

      if(!dependent){
        for(const notice of incident.notices)if(notice.kind==='runtime'&&!notice.admitted){notice.state='denied';notice.error='condition resolved before delivery';}
        save(incident);return;
      }
      const cause=availability.incident,hard=cause!==undefined&&!['transient','unknown'].includes(cause.causeClass),age=Math.max(0,Math.min(now-incident.since,now-(incident.dependencySince??now))),tier=dependent&&(hard||age>=300000)?3:1;
      const reason=cause?.action?.owner==='user'?cause.message:cause?.code??(availability.state==='reachable'?'awaiting context receipt':availability.reasons[0]??'runtime availability unverified');
      const missing=cause?.code==='claude_inbox_missing'||cause?.code==='codex_socket_target_missing';
      const message=cause?.code==='claude_inbox_missing'?missingClaudeInboxModelText(partner):cause?.code==='codex_socket_target_missing'?missingCodexSocketModelText(partner):`Partner delivery remains unconfirmed for ${Math.floor(age/60000)}min (${reason}); pending: ${unsettled?countsText(counts):'awaiting partner reply'}. Continue independent work; inspect the held dependency if it still blocks you.`;
      const action=missing&&cause?.action?{owner:cause.action.owner,text:partner.owner==='nxbridge'?'nxbridge restarts the same session only at safe idle.':`Tell user to resume ${partner.host} session ${partner.sessionId} in its original cwd at idle.`}:
        cause?.action?.owner==='user'?{owner:cause.action.owner,text:cause.message}:cause?.action;
      const alert=incident.notices.findLast(notice=>notice.incidentId===incident.id&&notice.kind==='runtime'&&sameEffect(notice.effect,effect));
      if(alert&&!alert.admitted){Object.assign(alert,{message,tier,scope,since:incident.since,layer:cause?.layer??'delivery',causeClass:cause?.causeClass??'unknown',action});if(alert.state==='denied'&&alert.error==='condition resolved before delivery'){alert.state='pending';delete alert.error;}}
      else if(!alert){

        incident.notices=incident.notices.filter(n=>n.kind!=='runtime'||n.source||n.retainUntilReconciled||
          n.incidentId===incident.id||n.state!=='submitted'&&n.state!=='denied');
        incident.notices.push({id:randomUUID(),message,effect,state:'pending',incidentId:incident.id,phase:'alert',kind:'runtime',tier,wake:false,since:incident.since,factKey:incident.id,layer:cause?.layer??'delivery',causeClass:cause?.causeClass??'unknown',action,...(scope?{scope}:{})});
        apply(()=>this.storage.event('health.delivery.alert',{pairId:pair.id,senderId:sender.id,incidentId:incident.id,code:cause?.code,counts}));
      }
      save(incident);
    });
  }
  restarted(pair:Pair,sender:Peer,counts:DeliveryCounts,messages:{id:string;state:string}[],recoveredSending:number):void{
    if(!unsettledCount(counts))return;

    const signature=JSON.stringify(messages.map(({id,state})=>[id,state]).sort((a,b)=>a[0]!.localeCompare(b[0]!)));
    refreshHealth(this.storage,apply=>{
      const key=deliveryHealthKey(pair.id,sender.id),value=this.storage.setting<DeliveryIncident>(key)??{id:randomUUID(),active:false,reasons:[],notices:[],checkedAt:Date.now()};
      const changed=value.restartSignature!==signature;
      if(!changed&&!value.notices.some(n=>n.kind==='bridge_restart'))return;
      apply(()=>{
        value.restartSignature=signature;
        value.notices=this.retain(sender.id,value.notices,n=>n.kind!=='bridge_restart');
        this.storage.setSetting(key,value);
        if(changed)this.storage.event('health.delivery.restart',{pairId:pair.id,senderId:sender.id,counts,recoveredSending});
      });
    });
  }
  private pending(pairId:string,value:DeliveryIncident|undefined,senderId:string,onlyRuntime:boolean,view?:NativeUserNoticeView):RuntimeNotice[]{
    const reader=noticeReader(this.storage,pairId,senderId);
    const eligible=value?.notices.filter(n=>pendingNotice(n)&&(n.state!=='sending'||Date.now()-(n.claimedAt??0)>=60000)&&
      (!onlyRuntime||runtimeOnlyNotice(n))&&reader.noticeStatus(n)==='ready'&&nativeUserVisible(n,view));
    return eligible?.length?this.policy.filterEligible(senderId,eligible):[];
  }
  private groups(notices:RuntimeNotice[],recipient:string,maxBytes=Infinity):RuntimeNotice[]{

    return[notices.filter(n=>!n.readyOnly),notices.filter(n=>n.readyOnly)]
      .map(group=>fitNotices(group,maxBytes)).filter(group=>group.length).map(group=>this.combined(group,recipient));
  }

  peek(pairId:string,senderId:string,onlyRuntime=false,visible?:(notice:RuntimeNotice)=>boolean,maxBytes=Infinity):RuntimeNotice[]{
    const value=this.storage.setting<DeliveryIncident>(deliveryHealthKey(pairId,senderId));
    const pending=this.pending(pairId,value,senderId,onlyRuntime,this.nativeUserView(senderId,value));
    return this.groups(visible?pending.filter(visible):pending,senderId,maxBytes);
  }
  take(pairId:string,senderId:string,onlyRuntime=false):RuntimeNotice[]{
    return refreshHealth(this.storage,apply=>{
      const key=deliveryHealthKey(pairId,senderId),value=this.storage.setting<DeliveryIncident>(key);if(!value)return[];
      const pending=this.pending(pairId,value,senderId,onlyRuntime,this.nativeUserView(senderId,value));
      for(const notice of pending){notice.state='sending';notice.claimedAt=Date.now();}
      if(pending.length)apply(()=>this.storage.setSetting(key,value));return this.groups(pending,senderId);
    });
  }
  private recordedNotice(pairId:string,recipient:string,id:string):RuntimeNotice|undefined{
    return this.storage.setting<DeliveryIncident>(deliveryHealthKey(pairId,recipient))?.notices.find(notice=>notice.id===id);
  }
  recordedForSource(pairId:string,recipient:string,source:RuntimeNotice['source']):RuntimeNotice[]{
    const reader=noticeReader(this.storage,pairId,recipient);
    return this.storage.setting<DeliveryIncident>(deliveryHealthKey(pairId,recipient))?.notices.filter(notice=>notice.source===source&&reader.noticeStatus(notice)!=='cancelled')??[];
  }
  noticeState(pairId:string,recipient:string,id:string):RuntimeNotice['state']|undefined{
    const notice=this.recordedNotice(pairId,recipient,id);
    if(notice&&pendingNotice(notice)&&noticeReader(this.storage,pairId,recipient).noticeStatus(notice)==='cancelled')return'denied';
    return notice?.state;
  }
  currentNoticeState(group:string,recipient:string,id:string):RuntimeNotice['state']|undefined{
    const ledger=this.storage.setting<DeliveryIncident>(deliveryHealthKey(group,recipient));
    const reader=noticeReader(this.storage,group,recipient);
    return ledger?.notices.find(n=>(n.id===id||n.batchId===id)&&reader.noticeStatus(n)==='ready')?.state;
  }
  pendingNoticeReceipts(roomId:string,recipient:string):ReadonlyMap<string,number|undefined>{
    const incident=this.storage.setting<DeliveryIncident>(deliveryHealthKey(roomId,recipient));
    const reader=effectReader(this.storage,roomId,recipient);
    return new Map(incident?.notices.filter(n=>n.admitted&&n.state==='unknown'&&reader.status(n.effect)==='ready')
      .map(notice=>[notice.batchId??notice.id,notice.claimedAt??notice.since]));
  }

  noticeProof(group:string,recipient:string,id:string,attemptId:string,afterRestart=false){
    const value=this.storage.setting<DeliveryIncident>(deliveryHealthKey(group,recipient));
    const batch=value?.notices.filter(n=>n.batchId===id&&n.attemptId===attemptId);
    const anchor=batch?.find(n=>n.id===id);
    if(!value||!batch||!anchor||anchor.state!=='unknown'&&!(afterRestart&&anchor.state==='submitted')||
      batch.some(n=>n.submissionOpen||!n.admitted||n.state!==anchor.state)||
      !afterRestart&&(!attemptId||!this.batchCurrent(group,recipient,value,batch,anchor,'proof')))return;
    return {id,attemptId,ordinal:anchor.attempts??1,components:batch.map(n=>n.id),messages:batch.flatMap(n=>n.affectedMessageIds??[]),state:anchor.state};
  }
  submissionOpen(group:string,recipient:string):boolean{
    return this.storage.setting<DeliveryIncident>(deliveryHealthKey(group,recipient))?.notices.some(n=>n.submissionOpen)??false;
  }
  get(pairId:string,senderId:string,id:string):RuntimeNotice|undefined{
    const value=this.storage.setting<DeliveryIncident>(deliveryHealthKey(pairId,senderId)),notice=value?.notices.find(notice=>notice.id===id);
    if(notice&&pendingNotice(notice)&&noticeReader(this.storage,pairId,senderId).noticeStatus(notice)!=='cancelled'&&nativeUserVisible(notice,this.nativeUserView(senderId,value)))
      return {...notice,...this.policy.presentation(senderId,notice)};
  }
  acknowledgePassiveRoomNotice(roomId:string,senderId:string,scope:string,id:string,state:RuntimeNotice['state'],error?:string,attemptId?:string):boolean{
    return this.storage.transaction(()=>{
      const notice=this.recordedNotice(roomId,senderId,id);
      if(!notice?.admitted||notice.batchId!==id||notice.scope!==scope||!isRoomHealthNotice(notice)||this.policy.canWake(senderId,notice))return false;
      return this.acknowledge(roomId,senderId,id,state,error,attemptId).length>0;
    });
  }

  submissionCurrent(group:string,recipient:string,id:string,attemptId?:string,phase:'submit'|'replay'|'continue'='submit',visible?:(notice:RuntimeNotice)=>boolean):boolean{
    const value=this.storage.setting<DeliveryIncident>(deliveryHealthKey(group,recipient));
    const batch=value?.notices.filter(n=>n.batchId===id&&n.attemptId===attemptId);
    const anchor=batch?.find(n=>n.id===id);
    if(!attemptId||!value||!batch||!anchor)return false;
    return this.batchCurrent(group,recipient,value,batch,anchor,phase,visible);
  }
  private batchCurrent(group:string,recipient:string,value:DeliveryIncident,batch:RuntimeNotice[],anchor:RuntimeNotice,
    phase:'submit'|'replay'|'continue'|'proof',visible?:(notice:RuntimeNotice)=>boolean):boolean{
    const history=phase==='replay'||phase==='proof';
    if(history&&anchor.batchSize!==undefined&&batch.length!==anchor.batchSize)return false;
    const reader=effectReader(this.storage,group,recipient);
    const view=this.nativeUserView(recipient,value,n=>batch.includes(n));
    const current=(n:RuntimeNotice)=>n.admitted&&!n.conditionResolved&&(phase==='proof'||!obsoleteRoomAdvice(n))&&
      reader.status(n.effect)==='ready'&&nativeUserVisible(n,view)&&(!visible||visible(n));
    return phase==='continue'?batch.some(current):batch.every(n=>current(n)&&(history||n.submissionOpen&&n.state==='unknown'));
  }
  recordedCanWake(pairId:string,recipient:string,id:string,visible?:(notice:RuntimeNotice)=>boolean,attemptId?:string|null):boolean{
    const value=this.storage.setting<DeliveryIncident>(deliveryHealthKey(pairId,recipient));
    const matches=(notice:RuntimeNotice)=>(notice.id===id||notice.batchId===id)&&
      (attemptId===undefined||notice.admitted===true&&(attemptId===null?(notice.attempts??1)===1:notice.attemptId===attemptId));

    const view=this.nativeUserView(recipient,value,matches);
    const reader=noticeReader(this.storage,pairId,recipient);
    return value?.notices.some(n=>matches(n)&&!n.conditionResolved&&n.state!=='denied'&&!obsoleteRoomAdvice(n)&&
      reader.noticeStatus(n)==='ready'&&nativeUserVisible(n,view)&&(!visible||visible(n))&&this.policy.canWake(recipient,n))===true;
  }
  eligible(pairId:string,recipient:string,id:string):boolean{const notice=this.get(pairId,recipient,id);return !!notice&&this.policy.eligible(recipient,notice);}
  retryHold(pairId:string,recipient:string,id:string):'notice_retry_held'|undefined{const notice=this.get(pairId,recipient,id);return notice?this.policy.retryHold(recipient,notice):undefined;}
  private combined(notices:RuntimeNotice[],recipient:string):RuntimeNotice{
    const interventionIds=notices.flatMap(notice=>notice.interventionIds??(notice.interventionId?[notice.interventionId]:[]));
    const wakeComponentIds:string[]=[];
    const tiers=notices.map(notice=>{
      const {wake,tier}=this.policy.presentation(recipient,notice);
      if(wake)wakeComponentIds.push(notice.id);
      return tier;
    });
    return{...notices[0]!,tier:Math.max(...tiers) as 3|4,wake:wakeComponentIds.length>0,wakeComponentIds,...(notices.some(n=>n.readyOnly)?{readyOnly:true}:{}),message:[...new Set(notices.map(n=>n.message))].join('\n'),componentIds:notices.map(n=>n.id),...(interventionIds.length?{interventionIds:[...new Set(interventionIds)]}:{})};
  }
  due(pairId:string,senderId:string):boolean{
    const value=this.storage.setting<DeliveryIncident>(deliveryHealthKey(pairId,senderId));
    return this.pending(pairId,value,senderId,false,this.nativeUserView(senderId,value)).length>0;
  }
  prepare(pairId:string,senderId:string,id:string,scope?:string,onlyRuntime=false,requireWake=false,readyBoundary=false,visible?:(notice:RuntimeNotice)=>boolean,maxBytes=Infinity):RuntimeNotice|undefined{
    return this.storage.transaction(()=>{
      const key=deliveryHealthKey(pairId,senderId),value=this.storage.setting<DeliveryIncident>(key),notice=value?.notices.find(n=>n.id===id&&!n.admitted&&(n.state==='pending'||n.state==='sending'));
      if(!value||!notice||notice.readyOnly&&!readyBoundary)return;
      const view=this.nativeUserView(senderId,value),reader=noticeReader(this.storage,pairId,senderId);

      const valid=(n:RuntimeNotice)=>!(n.scope&&(n.kind==='room:native_user'&&view?view.scope:scope)!==n.scope||n.source!=='managed_recovery'&&n.incidentId&&(n.incidentId!==value.id||n.phase==='alert'&&!value.active||n.phase==='recovery'&&value.active));
      let denied=false;
      const eligible=this.policy.filterEligible(senderId,value.notices.filter(n=>{
        if(!pendingNotice(n))return false;
        const status=reader.noticeStatus(n);
        if(status==='cancelled'||!valid(n)){
          if(!isStaleDeliveryNotice(n)){revoke(n);denied=true;}
          return false;
        }
        return status==='ready'&&(!onlyRuntime||runtimeOnlyNotice(n))&&nativeUserVisible(n,view)&&
          !!n.readyOnly===!!notice.readyOnly&&(!visible||visible(n));
      }));
      if(!eligible.includes(notice)){if(denied)this.storage.setSetting(key,value);return;}
      const pending=fitNotices(eligible,maxBytes,notice);
      if(!pending.length)return;
      const combined=this.combined([notice,...pending.filter(n=>n!==notice)],senderId);
      if(requireWake&&!combined.wake){if(denied)this.storage.setSetting(key,value);return;}

      const claimedAt=Date.now(),attemptId=randomUUID();
      if(pending.length>1)notice.batchSize=pending.length;
      for(const n of pending){
        n.admitted=true;n.state='unknown';n.batchId=id;n.claimedAt=claimedAt;n.attemptId=attemptId;n.attempts=(n.attempts??0)+1;n.submissionOpen=true;
        if(!n.source&&n.phase==='alert')value.alertAdmitted=true;
        if(n.source==='managed_recovery'&&n.recovery){const incident=this.storage.setting<import('../recovery/managed-recovery.js').ManagedIncident>('managedRecovery:'+n.kind?.replace(/^(?:room:)?managed_recovery:/,''));if(incident&&incident.id===n.incidentId&&(n.id===incident.noticeId||n.id===incident.noticeId+':action')){incident.noticeAdmitted=true;if(n.recovery.wake)incident.wakeAdmitted=true;this.storage.setSetting('managedRecovery:'+incident.peerId,incident);}}
      }
      this.policy.claim(senderId,attemptId,pending);
      this.storage.setSetting(key,value);return {...combined,attemptId,attempts:notice.attempts};
    });
  }

  acknowledge(pairId:string,senderId:string,id:string,state:RuntimeNotice['state'],error?:string,attemptId?:string):RuntimeNotice[]{
    return this.outcome(pairId,senderId,id,state,error,attemptId??null);
  }
  outcome(pairId:string,senderId:string,id:string,state:RuntimeNotice['state'],error?:string,attemptId?:string|null):RuntimeNotice[]{
    return this.storage.transaction(()=>{
      const key=deliveryHealthKey(pairId,senderId),value=this.storage.setting<DeliveryIncident>(key),notice=value?.notices.find(n=>n.id===id);if(!notice)return[];
      if(attemptId!==undefined&&!matchesNoticeAttempt(notice,id,attemptId??undefined))return[];
      if(notice.state==='submitted'||notice.state==='denied'||notice.batchId&&notice.batchId!==id)return[];
      if(notice.state==='unknown'&&!notice.submissionOpen&&state!=='submitted')return[];
      const reader=noticeReader(this.storage,pairId,senderId);
      const batch=notice.batchId?value!.notices.filter(n=>n.batchId===id&&n.attemptId===notice.attemptId):[notice];
      this.policy.resolve(senderId,notice.attemptId??notice.batchId??id,state!=='pending');
      const current:RuntimeNotice[]=[];
      for(const n of batch){
        const scope=reader.noticeStatus(n);
        delete n.submissionOpen;
        if(state==='pending'||state==='denied'){
          if(state==='pending'&&n.admitted&&!n.conditionResolved)n.retryBeforeSubmit=true;
          n.admitted=false;delete n.batchId;delete n.batchSize;
          if(n.conditionResolved){
            delete n.conditionResolved;
            if(state==='pending'){n.state='denied';n.error='condition resolved before delivery';continue;}
          }
          if(scope==='cancelled'){revoke(n);continue;}
        }
        if(state==='submitted')n.admitted=true;
        if(!n.source&&n.phase==='alert'&&n.incidentId===value!.id)value!.alertAdmitted=n.admitted;
        n.state=state;if(error)n.error=error;

        if(scope==='ready'||scope==='blocked'&&state==='pending')current.push({...n});
      }
      this.storage.setSetting(key,value);
      if(current.length)this.storage.event('health.notice',{noticeId:id,peerId:senderId,state,...(error?{error}:{})});
      return current;
    });
  }
  active(pairId:string,senderId:string):boolean{
    const value=this.storage.setting<DeliveryIncident>(deliveryHealthKey(pairId,senderId));
    return value?.active===true&&effectReader(this.storage,pairId,senderId).status(value.effect)==='ready';
  }
  notes(pairId:string,recipient:string,viewerId?:string,limit=3):{text:string}[]{
    const select=(value:DeliveryIncident|undefined)=>{
      const reader=noticeReader(this.storage,pairId,recipient);
      return (value?.notices??[]).filter(notice=>noticeTier(notice)===2&&notice.state!=='denied'&&reader.noticeStatus(notice)==='ready'&&
        (!viewerId||!notice.reportedTo?.includes(viewerId))).slice(-limit);
    };
    const key=deliveryHealthKey(pairId,recipient);
    const current=select(this.storage.setting<DeliveryIncident>(key));
    if(!viewerId||!current.length)return current.map(notice=>({text:notice.message}));
    return this.storage.transaction(()=>{
      const value=this.storage.setting<DeliveryIncident>(key),notices=select(value);

      for(const notice of notices)notice.reportedTo=[...notice.reportedTo??[],viewerId];
      if(notices.length)this.storage.setSetting(key,value);
      return notices.map(notice=>({text:notice.message}));
    });
  }

  hasPending(pairId:string,senderId:string,visible?:(notice:RuntimeNotice)=>boolean):boolean{
    const reader=noticeReader(this.storage,pairId,senderId);
    return this.storage.setting<DeliveryIncident>(deliveryHealthKey(pairId,senderId))?.notices.some(n=>
      noticeTier(n)>=3&&pendingNotice(n)&&reader.noticeStatus(n)==='ready'&&(!visible||visible(n)))===true;
  }
}
