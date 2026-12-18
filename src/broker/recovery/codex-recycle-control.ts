import { createHash } from 'node:crypto';
import type { Store } from '../../storage/store.js';
import {unconfirmedRecycleMessages} from '../../storage/recycle-feedback.js';
import {publishRecycleFeedback,recycleAttempt,recycleRecipients} from './codex-recycle-feedback.js';
import {codexInputScope} from '../health/codex-input.js';
import type { Peer } from '../../types.js';
import {currentMemberEndpoint} from '../rooms/member-facts.js';
import type {CooperationMembership} from '../../shared/room-model.js';
import type {RuntimeNotice} from '../health/contracts.js';
import type { CodexAdapter, CodexContextReceipt } from '../../hosts/codex/adapter.js';
import { CodexWedgeHold } from '../../hosts/codex/codex-native-rpc.js';
import { catchUpCodexHistory } from '../../hosts/codex/codex-history.js';
import {codexRestartSourceId} from '../../hosts/codex/codex-restart-profile.js';
import {checkCodexRecycleHolders} from '../../hosts/codex/codex-recycle.js';
import { timeCodexRestart, traceCodexRestartHeld, traceCodexRestartTarget, withCodexRestartTiming } from '../../hosts/codex/codex-restart-timing.js';
import { runtimeFor } from '../../hosts/managed-runtimes.js';
import { commitCodexLaunchProof } from './codex-launch-proof.js';
import { BridgeError } from '../../shared/errors.js';
import { sameDirectory } from '../../shared/files.js';
import type { DeliveryHealth } from '../health/delivery.js';
import { memberEnabled } from '../member-control.js';
import { hostingRecord, writeHosting } from './session-hosting.js';
import { CodexRecycle, codexRecycleCompleted, codexRecycleFenced, codexRecycleHasRequiredWork, codexRecycleNoticeKey, codexRecycleWorkKind, codexStalledAfter, observationExpired, partnerRecycleRevision, recycleReadInterruption, type CodexRecycleAcceptance, type CodexRecycleEvidence, type CodexRecycleOperation, type CodexRecycleTrigger, type CodexRecycleWork } from './codex-recycle.js';
import { currentRecoveryScope, recoveryMemberReachable, recoveryUserStep, recycleWaitingStatus, type ManagedIncident, type ManagedRecovery } from './managed-recovery.js';
import { recycleAcceptanceLapsedNotice, recycleAcceptanceQueuedResult, recycleAuthorityLostNotice, recycleCleanupBlockedNotice, recycleCleanupUserStep, recycleDoneNotice, recycleHeldNotice, recycleOldUnknownNotice, recycleOldUnknownUserStep, recycleStopFailedNotice, recycleStopFailedPendingNotice, recycleRefusedResult, staleRevisionResult, stuckNotice, stuckStatusText, stuckUserLine, type AuthorityLoss, type OldOutcome, type RecycleStage, type StaleChange, type StuckProgress, type StuckTrigger, type SuspendReason } from '../stuck-session-text.js';

type RecycleScope=Pick<ManagedIncident,'pairId'|'groupKind'|'membershipId'|'sessionId'|'detached'>;
interface Candidate extends RecycleScope {runtimeId:string; pid:number; procStart:string; trigger:CodexRecycleTrigger; at:number; idleSince?:number; waitId?:string }
interface DeliveryProgress extends RecycleScope {turns:Record<string,{received?:true;completedAt?:number}>;lastCompleted?:number}
const sameScope=(value:RecycleScope,room:CooperationMembership|undefined)=>
  currentRecoveryScope(value,room)&&(value.groupKind??'pair')===room?.kind;
const marker=(id:string)=>'codexRecycleCandidate:'+id;

const openRecycle=(incident:ManagedIncident|undefined)=>incident?.state==='closed'?undefined:incident?.recycle;
const sameCandidateRecord=(left:Candidate|undefined,right:Candidate|undefined)=>JSON.stringify(left)===JSON.stringify(right);
const progress=(id:string)=>'codexRecycleDeliveredTurn:'+id;
const copyTrigger=(trigger:CodexRecycleTrigger):StuckTrigger=>({
  native_thread_wedged:'native_thread_wedged',cold_exhausted:'cold_resume_exhausted',
  loaded_unleased:'lease_lost',loaded_unleased_expired:'unload_overdue',
})[trigger] as StuckTrigger;
const copyWork=(work:CodexRecycleWork)=>({work:codexRecycleWorkKind(work),subagents:Math.max(0,work.activeTurnIds.length-1),
  progress:{state:work.progress==='idle'?'unknown':work.progress,lastAt:work.lastProgressAt} satisfies StuckProgress});
const copyStage=(stage:Extract<CodexRecycleOperation,{phase:'held'}>):RecycleStage=>
  stage.paused?.phase==='retiring'||stage.paused?.phase==='verifying'?'verify':
    stage.paused?.phase==='launch_requested'||stage.paused?.phase==='stopped'?'launch':stage.paused||terminalStop(stage)?'stop':'preflight';
const terminalStop=(stage:CodexRecycleOperation|undefined)=>stage?.phase==='held'&&['codex_recycle_stop_cancelled','codex_recycle_stop_deadline'].includes(stage.code);
const basisOf=(stage:CodexRecycleOperation|undefined)=>stage&&('basis' in stage?stage.basis:'attempt' in stage?stage.attempt:
  stage.phase==='held'?(stage.paused?.phase==='retiring'?stage.paused.verification.attempt:stage.paused?.attempt):undefined);
interface Services {
  store:Store;home:string;codex:CodexAdapter;recovery:ManagedRecovery;delivery:DeliveryHealth;
  stopped:()=>boolean;scope:(room:CooperationMembership,peer:Peer)=>string;
  incident:(peer:Peer)=>ManagedIncident;
  noExternalHolder:(peer:Peer)=>Promise<void>;
  fold:(peer:Peer,receipt:CodexContextReceipt)=>void;
}

export class CodexRecycleControl {
  private engine:CodexRecycle;
  private due=new Map<string,number>();
  private observationBackoff=new Map<string,number>();
  private candidateObservations=new Set<string>();
  constructor(private services:Services){this.engine=new CodexRecycle(services.recovery);}

  fenced(id:string,readFor?:Peer):boolean {
    const incident=this.services.recovery.get(id);

    if(!codexRecycleFenced(incident))return false;

    if(readFor&&incident?.recycle){
      const stage=incident.recycle;
      if(incident.detached||this.authorityLoss(readFor,incident))return true;
      if(stage.phase==='preflight'||stage.phase==='stop_requested'&&stage.signal==='unsubmitted')return false;
    }
    return true;
  }
  pending():boolean {return this.engine.pending||this.candidateObservations.size>0;}
  requireUnfenced(id:string):void {
    if(this.fenced(id))throw new BridgeError('restart_in_progress','专用 Codex 正在核对同会话恢复，请稍后查看恢复结果。');
  }

  reconcileAuthority(peer:Peer):void{
    const {store,recovery}=this.services,incident=recovery.get(peer.id);
    const candidate=store.setting<Candidate>(marker(peer.id));
    if(candidate&&this.authorityLoss(peer,candidate))this.clearCandidate(peer.id);
    if(!incident?.recycle||incident.detached)return;
    if(incident.state==='closed'){this.finalizeProfile(incident);return;}
    const loss=this.authorityLoss(peer,incident);
    if(loss){
      this.finalizeProfile(incident);
      recovery.revokeRecycle(incident,()=>this.notifyAuthorityLost(peer,incident,loss));
    }
  }

  private finalizeProfile(incident:ManagedIncident):void{
    const stage=incident.recycle;
    if(stage?.phase!=='ready'||!stage.finalized)return;
    try{this.services.codex.finalizeRecycle?.(incident.peerId,incident.sessionId,stage.fresh,stage.attempt.profile.sourceId);}
    catch(error){this.services.store.event('codex.recycle.profile_cleanup_pending',{peerId:incident.peerId,error:String(error)});}
  }


  async reconcileDetached(peer:Peer):Promise<boolean>{
    const {home,recovery,codex}=this.services,incident=recovery.get(peer.id);
    if(!incident?.detached||incident.state==='closed'||!incident.recycle)return false;
    if(!codexRecycleFenced(incident)){
      recovery.closeRecycle(incident);
      return false;
    }
    const operation=incident.recycle,paused=operation.phase==='held'?operation.paused:operation;
    const stage=paused?.phase==='retiring'?paused.verification:paused;
    if(!stage||this.engine.running(peer.id))return true;
    const now=Date.now(),remaining=(this.due.get(peer.id)??0)-now;
    if(remaining>0&&remaining<=30000)return true;
    this.due.set(peer.id,now+5000);
    if(stage.phase==='stop_requested'||stage.phase==='stopped'){
      const {old,decision,stopDeadline}=stage.attempt;
      const state=await codex.inspectRecycleOld(old).catch(()=>'unknown');
      if(state==='unknown'||state==='alive'&&(stage.phase!=='stop_requested'||now<stopDeadline))return true;
      if(state==='dead'){
        try{await checkCodexRecycleHolders(home,old,()=>{},decision.work);}
        catch(error){if(error instanceof BridgeError)return true;throw error;}
      }
    }else if(stage.phase==='launch_requested'||stage.phase==='verifying'){
      const target={id:peer.id,sessionId:incident.sessionId};
      const expected=stage.phase==='verifying'?stage.fresh:undefined;
      const launch=await codex.inspectRecycleLaunch(target,stage.launch,expected);
      if(launch.kind==='unknown')return true;
      if(launch.kind==='matched'){

        if(stage.phase==='verifying'&&stage.resumeSubmitted||launch.sourceId!==stage.attempt.profile.sourceId)return true;
        try{if(codexRestartSourceId(home,peer.id,incident.sessionId)!==launch.sourceId)return true;}
        catch(error){if(error instanceof BridgeError&&error.code==='restart_profile_unverified')return true;throw error;}
      }else if(launch.kind==='unstarted'&&expected){
        return true;
      }
    }
    recovery.closeRecycle(incident);
    this.due.delete(peer.id);this.observationBackoff.delete(peer.id);
    return true;
  }

  private hasRegistrationConflict(peerId:string):boolean{
    const {store}=this.services;
    return !!(store.setting('managedSessionConflict:'+peerId)||store.setting('managedRuntimeConflict:'+peerId));
  }

  reconcileFinishedProfile(peerId:string):void{
    const incident=this.services.recovery.get(peerId);
    if(incident)this.finalizeProfile(incident);
  }

  private clearCandidate(id:string):void{
    this.services.store.setSetting(marker(id),null);
    this.due.delete(id);this.observationBackoff.delete(id);
  }

  private authorityLoss(peer:Peer,scope:RecycleScope):AuthorityLoss|undefined{
    const {store}=this.services;
    if(hostingRecord(store,peer)?.released)return 'released_to_user';
    if(!memberEnabled(store,peer))return 'member_disabled';
    const room=store.cooperationFor(peer.id);
    if(!sameScope(scope,room))return 'unpaired';
    if(peer.owner!=='nxbridge'||peer.sessionId!==scope.sessionId||store.bindings.current(peer.id)||store.setting('takeover:'+peer.id))return 'adopted';
    if(this.hasRegistrationConflict(peer.id))return 'foreign_holder';
  }
  private recipients(room:CooperationMembership,peer:Peer):Peer[]{
    const {store}=this.services;
    return store.cooperationMembers(room.id).filter(id=>id!==peer.id).map(id=>store.peer(id));
  }
  private publish(room:CooperationMembership,recipient:Peer,notice:RuntimeNotice):void{
    const kind=room.kind==='room'?'room:'+notice.kind:notice.kind;
    this.services.delivery.enqueue(room.id,recipient.id,{...notice,kind,scope:this.services.scope(room,recipient)});
  }

  private notifyAuthorityLost(peer:Peer,incident:ManagedIncident,loss:AuthorityLoss):void{
    const {store,delivery}=this.services,pair=store.cooperationFor(peer.id),stage=incident.recycle;
    if(!pair||!sameScope(incident,pair)||!stage||stage.phase==='ready'&&stage.finalized)return;
    const phase=stage.phase==='held'?stage.paused??stage:stage;
    const attempt=recycleAttempt(stage);
    const old:OldOutcome=phase.phase==='stop_requested'&&phase.signal!=='unsubmitted'||terminalStop(stage)?'unknown':
      ['stopped','launch_requested','verifying','retiring','handback','ready'].includes(phase.phase)?'ended':'untouched';
    const fields={peerName:peer.name,peerHost:'codex' as const,loss,old,trigger:copyTrigger(stage.trigger)};
    for(const owner of this.recipients(pair,peer)){
      delivery.cancelKind(pair.id,owner.id,(pair.kind==='room'?'room:':'')+'codex_recycle_decision:'+peer.id);
      this.publish(pair,owner,{subjectId:peer.id,id:incident.id+':authority-lost',source:'managed_recovery',kind:'codex_recycle_authority_lost:'+peer.id,
        incidentId:incident.id,state:'pending',wake:false,tier:3,consumesNoticeCredit:false,factKey:incident.id,message:recycleAuthorityLostNotice(fields)});
      if(attempt){
        const copies=unconfirmedRecycleMessages(store,pair.id,owner.id,peer.id,attempt.ledger.uncertain.filter(row=>row.senderId===owner.id));
        publishRecycleFeedback(store,owner,incident,attempt.ledger,attempt.acceptance?.by??'auto',stuckUserLine('authority_lost',fields),copies);
      }
    }
  }


  private queueSettled(id:string,candidate:Candidate):void{
    const {store,recovery,delivery}=this.services;
    store.transaction(()=>{
      if(!sameCandidateRecord(store.setting<Candidate>(marker(id)),candidate))return;
      const peer=store.peer(id),room=store.cooperationFor(id),endpoint=store.endpoint(id),native=endpoint?.native??endpoint;
      if(!room||this.authorityLoss(peer,candidate)||endpoint?.runtimeId!==candidate.runtimeId||
        native?.pid!==candidate.pid||native.procStart!==candidate.procStart)return;
      const incident=recovery.get(id),stage=openRecycle(incident);
      if(incident&&stage){
        if(incident.detached||!sameScope(incident,room)||incident.sessionId!==candidate.sessionId||
          stage.trigger!=='native_thread_wedged'||terminalStop(stage))return;
        if(!(stage.phase==='observing'||stage.phase==='awaiting_partner'||stage.phase==='held'&&!stage.paused||
          stage.phase==='preflight'&&!stage.stopRetry||stage.phase==='stop_requested'&&stage.signal==='unsubmitted'&&!stage.stopRetry))return;
        recovery.updateRecycle(incident,stage,undefined);
        for(const owner of this.recipients(room,peer))for(const kind of ['codex_recycle_decision','codex_recycle_held'])
          delivery.cancelKind(room.id,owner.id,(room.kind==='room'?'room:':'')+kind+':'+id);
      }
      this.clearCandidate(id);
    });
  }

  noteHold(peer:Peer,error:unknown):boolean {
    const {store,home}=this.services,pair=store.cooperationFor(peer.id),endpoint=store.endpoint(peer.id);
    peer=store.getPeer(peer.id)??peer;
    if(openRecycle(this.services.recovery.get(peer.id))?.phase==='handback')return false;
    if(peer.host!=='codex'||peer.owner!=='nxbridge'||!peer.sessionId||!pair||!endpoint?.runtimeId||endpoint.daemon)return false;
    const scope={pairId:pair.id,groupKind:pair.kind,membershipId:pair.membershipId,sessionId:peer.sessionId};
    if(this.authorityLoss(peer,scope))return false;
    const runtime=runtimeFor(home,{id:endpoint.runtimeId})?.value;
    if(!runtime?.dedicated||runtime.kind!=='owned'||runtime.peerId!==peer.id||runtime.sessionId!==peer.sessionId||!runtime.pid||!runtime.procStart)return false;
    const wait=error as {code?:string;recycleEvidence?:string},cold=runtime.coldResumeUnconfirmed;
    const trigger=wait.code==='native_thread_wedged'?'native_thread_wedged':
      wait.recycleEvidence==='cold_exhausted'&&cold?.attempts===2&&cold.transportClosed?'cold_exhausted':
      wait.recycleEvidence==='loaded_unleased'||wait.recycleEvidence==='busy_unleased'?'loaded_unleased':undefined;
    if(!trigger)return false;
    const batch=error instanceof CodexWedgeHold?error.batch:undefined;
    if(batch&&!batch.current(peer.sessionId,endpoint.address))return false;
    const prior=store.setting<Candidate>(marker(peer.id));
    if(prior?.runtimeId===runtime.id&&prior.procStart===runtime.procStart&&sameScope(prior,pair)&&prior.sessionId===peer.sessionId
      &&(prior.trigger===trigger&&(!batch||prior.waitId===batch.id)||prior.trigger!=='loaded_unleased'&&trigger==='loaded_unleased'))return true;
    const candidate:Candidate={...scope,runtimeId:runtime.id,pid:runtime.pid,procStart:runtime.procStart,trigger,at:Date.now(),waitId:batch?.id};
    store.setSetting(marker(peer.id),candidate);
    if(batch)batch.onSettled=()=>this.queueSettled(peer.id,candidate);
    this.due.delete(peer.id);this.observationBackoff.delete(peer.id);return true;
  }

  observeDeliveredTurn(peer:Peer,turnId:string,phase:'received'|'completed',at=Date.now()):void {
    const {store}=this.services,pair=store.cooperationFor(peer.id);
    if(peer.host!=='codex'||peer.owner!=='nxbridge'||!peer.sessionId||!pair||!turnId)return;
    const key=progress(peer.id),saved=store.setting<DeliveryProgress>(key);
    const value:DeliveryProgress=saved?.sessionId===peer.sessionId&&sameScope(saved,pair)?
      saved:{sessionId:peer.sessionId,pairId:pair.id,groupKind:pair.kind,membershipId:pair.membershipId,turns:{}};
    const turn=value.turns[turnId]??{};
    if(phase==='received')turn.received=true;else turn.completedAt??=at;
    if(turn.received&&turn.completedAt)value.lastCompleted=Math.max(value.lastCompleted??0,turn.completedAt);
    value.turns[turnId]=turn;
    const ids=Object.keys(value.turns);
    if(ids.length>32)delete value.turns[ids[0]!];
    store.setSetting(key,value);
  }

  async advance(peer:Peer,acceptance?:CodexRecycleAcceptance,onProgress?:()=>void):Promise<boolean> {
    const {store,home,codex,recovery,delivery}=this.services,pair=store.cooperationFor(peer.id);
    peer=store.getPeer(peer.id)??peer;
    this.reconcileAuthority(peer);
    if(recovery.get(peer.id)?.detached&&await this.reconcileDetached(peer))return true;

    if(this.hasRegistrationConflict(peer.id)){
      return false;
    }
    if(!pair||peer.host!=='codex'||!peer.sessionId||!codex.recycleHost)return false;
    let incident=recovery.get(peer.id);
    let candidate=store.setting<Candidate>(marker(peer.id));
    if(codexRecycleCompleted(incident)){
      this.finalizeProfile(incident!);

      if(!candidate)return false;
      incident=undefined;
    }
    const operation=openRecycle(incident);
    if(!operation&&(!candidate||candidate.pairId!==pair.id||candidate.sessionId!==peer.sessionId))return false;
    const recipients=()=>this.recipients(pair,peer);
    const recipient=(owner:Peer)=>{
      const endpoint=owner.host==='codex'?currentMemberEndpoint(store,owner):undefined;
      return {recipientHost:owner.host,mcpNamespace:endpoint?.mcpNamespace};
    };
    const cancel=(kind:string,keep?:string)=>{
      for(const recipient of recipients())delivery.cancelKind(pair.id,recipient.id,(pair.kind==='room'?'room:':'')+kind+':'+peer.id,keep);
    };
    const cancelDecisions=(keep?:string)=>cancel('codex_recycle_decision',keep);
    const now=Date.now(),gap=operation?.observationGap;
    const due=(this.due.get(peer.id)??0)<=now||gap&&!gap.exhausted&&basisOf(operation)?.acceptance&&observationExpired(gap,now);
    if(this.candidateObservations.has(peer.id)||!acceptance&&!due)return terminalStop(operation)||this.fenced(peer.id);
    const selected=store.endpoint(peer.id),fenced=this.fenced(peer.id);
    const runtimeId=operation?.phase==='ready'?operation.fresh.runtimeId:operation?.phase==='handback'?undefined:basisOf(operation)?.old.runtimeId??candidate?.runtimeId;
    const otherRuntime=runtimeId&&selected?.runtimeId!==runtimeId;
    const mayCancel=!fenced&&operation?.phase!=='ready'&&operation?.phase!=='handback';
    const cancelObservation=(keepCandidate=false)=>{
      if(incident&&operation)recovery.updateRecycle(incident,operation,undefined);
      cancelDecisions();
      if(!keepCandidate)this.clearCandidate(peer.id);
      return false;
    };

    if(mayCancel&&selected&&otherRuntime)return cancelObservation(!!candidate&&candidate.runtimeId===selected.runtimeId);
    const endpoint=otherRuntime?store.endpoints(peer.id).filter(value=>value.runtimeId===runtimeId).at(-1):selected;
    if(!endpoint?.runtimeId)return fenced;
    let trigger=candidate?.trigger??operation?.trigger;
    if(!trigger)return false;
    const native=endpoint.native??endpoint;
    const sameCandidate=candidate?.runtimeId===endpoint.runtimeId&&candidate.pid===native.pid&&candidate.procStart===native.procStart
      &&candidate.pairId===pair.id&&candidate.sessionId===peer.sessionId;
    if(mayCancel&&candidate&&(trigger==='loaded_unleased'||trigger==='loaded_unleased_expired')&&
      (!sameCandidate||codex.hasSubscription(peer,endpoint)))return cancelObservation();
    const running=runtimeFor(home,{id:endpoint.runtimeId})?.value;
    if(trigger==='loaded_unleased'&&sameCandidate&&candidate&&running?.id===candidate.runtimeId&&running.procStart===candidate.procStart){

      if(candidate.idleSince!==undefined&&Date.now()-candidate.idleSince>=(running.threadUnloadDelaySecs??60)*1000+5000){
        trigger='loaded_unleased_expired';
        candidate={...candidate,trigger};
        store.setSetting(marker(peer.id),candidate);
      }
    }
    const legacyOwner=pair.kind==='pair'?recipients()[0]:undefined;
    const reachable=(member:Peer)=>recoveryMemberReachable(store,member);
    const host=codex.recycleHost(peer,endpoint,legacyOwner?.sessionId??undefined);
    const interruptScope=codexInputScope(store,peer,endpoint);
    const guard=(current:RecycleScope&Pick<ManagedIncident,'recycle'>,requireOriginal=false)=>{
      const live=store.getPeer(peer.id),paired=store.cooperationFor(peer.id),active=store.endpoint(peer.id);
      const stage=current.recycle,ready=stage?.phase==='ready'||stage?.phase==='handback'?stage.fresh:undefined;
      const original=active?.epoch===endpoint.epoch&&active.address===endpoint.address&&active.runtimeId===endpoint.runtimeId&&(active.native??active).pid===(endpoint.native??endpoint).pid
        &&(active.native??active).procStart===(endpoint.native??endpoint).procStart&&active.configHome===endpoint.configHome;
      const replacement=ready&&active?.runtimeId===ready.runtimeId&&active.address===ready.endpoint&&(active.native??active).pid===ready.pid&&(active.native??active).procStart===ready.procStart;
      const loss=live?this.authorityLoss(live,current):'unpaired';
      const foreign=(active||requireOriginal)&&!original&&!replacement||store.peersForSession('codex',peer.sessionId!).some(other=>other.id!==peer.id&&other.owner==='user'
        &&store.endpoints(other.id).some(ep=>ep.active&&(!ep.configHome||!endpoint.configHome||sameDirectory(ep.configHome,endpoint.configHome))));
      if(loss||!live||!paired||!sameDirectory(live.cwd,peer.cwd)||foreign)
        throw Object.assign(new BridgeError('codex_recycle_authority_lost','原后台归属已改变，回收已结束。'),{loss:loss??'foreign_holder'});
      const source=legacyOwner&&store.getPeer(legacyOwner.id);
      const beforeStop=!stage||!('attempt' in stage)&&!(stage.phase==='held'&&stage.paused)||
        stage.phase==='stop_requested'&&stage.signal==='unsubmitted';
      if(beforeStop&&candidate?.waitId&&!currentCandidate())throw new BridgeError('incident_changed','原队列等待已经结束，已撤销本轮回收。');
      const approval=beforeStop?basisOf(stage)?.acceptance??acceptance:undefined;
      const requester=approval?.requester;
      const explicitSource=requester&&store.getPeer(requester.memberId);
      const explicitMembership=requester&&store.cooperationFor(requester.memberId);

      const replaced=approval?.by==='partner'&&!requester||requester&&(!explicitSource||
        explicitSource.sessionId!==requester.sessionId||explicitMembership?.id!==pair.id||explicitMembership.kind!==pair.kind||
        explicitMembership.membershipId!==requester.membershipId||!memberEnabled(store,explicitSource));
      const suspend:SuspendReason|undefined=replaced?'partner_changed':this.services.stopped()?'broker_restarting':
        paired.paused||live.state==='paused'?'pair_paused':live.state==='needsHuman'||store.questions(true).some(q=>q.pairId===pair.id&&(pair.kind==='pair'||q.from===peer.id||q.to===peer.id))?'question_open':
          legacyOwner&&(!source||source.sessionId!==legacyOwner.sessionId||!memberEnabled(store,source))?'partner_changed':undefined;
      if(suspend)throw Object.assign(new BridgeError('incident_changed','当前无法继续恢复，回收已暂停。'),{suspend});
    };
    const readLedger=()=>{
      const pending=store.recycleDeliveryFacts(pair.id,peer.id);
      const uncertain=pending.filter(row=>['sending','runtimeQueued','unknown'].includes(row.state));
      return {held:pending.filter(row=>['accepted','held'].includes(row.state)).map(row=>row.id),
        uncertain:uncertain.map(row=>({id:row.id,senderId:row.from,attempts:row.attempts})),...(uncertain.length?{uncertainSince:uncertain[0]!.createdAt}:{})};
    };
    const observe=async(kind:CodexRecycleTrigger,checkRead:()=>void):Promise<CodexRecycleEvidence>=>{
      const evidence=await timeCodexRestart('recycle_evidence',()=>host.observe(kind,{guard:checkRead,hasHeldInput:()=>readLedger().held.length>0}));

      if((kind==='loaded_unleased'||kind==='loaded_unleased_expired')&&evidence.kind==='available'&&evidence.work.activeTurnIds.length){
        const {progress,lastProgressAt}=evidence.work,now=Date.now();
        const observed=lastProgressAt!==undefined&&lastProgressAt<=now;
        if(observed&&now-lastProgressAt<codexStalledAfter){
          onProgress?.();
          return {kind:'natural'};
        }
        if(!observed&&progress!=='stalled'&&candidate&&now-candidate.at<codexStalledAfter)return {kind:'natural'};
      }
      if(evidence.kind==='held'&&sameCandidate&&candidate&&running?.id===candidate.runtimeId&&running.pid===candidate.pid&&running.procStart===candidate.procStart
        &&await host.inspectOld({runtimeId:running.id,endpoint:running.endpoint,pid:candidate.pid,procStart:candidate.procStart,bootId:running.bootId}).catch(()=>'unknown')==='dead')
        return {kind:'natural'};
      return evidence;
    };
    const candidateKey=marker(peer.id);
    const currentCandidate=()=>sameCandidateRecord(store.setting<Candidate>(candidateKey),candidate);
    const rememberIdle=(evidence:CodexRecycleEvidence)=>{
      if(candidate?.trigger!=='loaded_unleased'||!currentCandidate())return;
      const idleSince=evidence.kind==='natural'&&evidence.idleLoaded?candidate.idleSince??Date.now():undefined;
      if(candidate.idleSince!==idleSince){
        candidate={...candidate,idleSince};
        store.setSetting(candidateKey,candidate);
      }
    };
    const scope={pairId:pair.id,groupKind:pair.kind,membershipId:pair.membershipId,sessionId:peer.sessionId};
    const interruptedCandidate=(error:unknown)=>{
      const interruption=recycleReadInterruption(error);
      if(!interruption)return false;
      if(interruption.code==='codex_recycle_authority_lost'&&currentCandidate())this.clearCandidate(peer.id);
      return true;
    };
    const candidateAuthorized=(requireOriginal=false)=>{
      try{guard(scope,requireOriginal);return true;}catch(error){
        if(interruptedCandidate(error))return false;
        throw error;
      }
    };
    this.due.set(peer.id,Date.now()+5000);
    let firstObservation:(()=>Promise<CodexRecycleEvidence>)|undefined;
    if(!operation){
      if(acceptance||!candidateAuthorized())return false;
      if(trigger==='loaded_unleased'){

        this.candidateObservations.add(peer.id);
        try{
          let evidence:CodexRecycleEvidence|undefined;
          try{
            evidence=await observe(trigger,()=>{
              if(!currentCandidate())throw new BridgeError('incident_changed','原回收候选已改变，已结束取证。');
              guard(scope,!!selected);
            });
          }catch(error){
            if(interruptedCandidate(error))return false;
            firstObservation=async()=>{throw error;};
          }
          if(!currentCandidate()||!candidateAuthorized(!!selected))return false;
          if(codex.hasSubscription(peer,endpoint)){this.clearCandidate(peer.id);return false;}
          if(evidence){
            rememberIdle(evidence);
            if(evidence.kind==='natural'||evidence.kind==='available'&&!codexRecycleHasRequiredWork(trigger,evidence.work,()=>readLedger().held.length>0))return false;
            firstObservation=async()=>evidence;
          }
        }finally{this.candidateObservations.delete(peer.id);}
      }
      incident=this.services.incident(peer);
    }
    if(!incident)return false;
    const initialIncident=incident;
    let unsubscribed:Awaited<ReturnType<typeof host.prepareUnsubscribed>>|undefined;
    return withCodexRestartTiming({kind:'recycle',incidentId:initialIncident.id},timing=>{
      if(timing.stages.stop_process||timing.stages.start_replacement)store.event('codex.restart.timing',timing);
    },async()=>{
    traceCodexRestartTarget(peer,endpoint);
    const result=await this.engine.advance(initialIncident,trigger,{
      ...host,guard,interruptScope:()=>{
        const current=store.peer(peer.id),active=store.endpoint(peer.id);
        if(codexInputScope(store,current,active??endpoint)!==interruptScope)
          throw new BridgeError('codex_recycle_authority_lost','原后台成员或线路已改变，未发出停止信号。');
        return interruptScope;
      },
      authorityLost:(current,loss)=>{
        if(currentCandidate())this.clearCandidate(peer.id);
        this.notifyAuthorityLost(peer,current,loss);
      },
      observe:async(kind,{guard:checkRead})=>{
        const initial=firstObservation;firstObservation=undefined;
        const evidence=await (initial?initial():observe(kind,checkRead));
        if(kind==='loaded_unleased')rememberIdle(evidence);
        return evidence;
      },
      stop:async(old,deadline,authorize,markSignal,force)=>{authorize();await this.services.noExternalHolder(peer);authorize();await timeCodexRestart('stop_process',()=>host.stop(old,deadline,authorize,markSignal,force));},
      retireOld:(old,guard,work,drainUntil)=>timeCodexRestart('cleanup_owners',async()=>{
        await host.retireOld(old,guard,work,drainUntil);
        guard();cancel('codex_recycle_held');
      }),
      launch:async(intent,authorize,profile)=>{authorize();await this.services.noExternalHolder(peer);authorize();await timeCodexRestart('start_replacement',()=>host.launch(intent,authorize,profile));},
      verify:(fresh,profile,options)=>timeCodexRestart('restore_replacement',()=>host.verify(fresh,profile,options)),
      prepareUnsubscribed:async(fresh,profile)=>{unsubscribed=await host.prepareUnsubscribed(fresh,profile);},
      recoveredSubscription:()=>{
        const route=store.endpoint(peer.id),native=route?.native??route;
        if(!route?.runtimeId||!native?.pid||!native.procStart||!codex.hasSubscription(store.peer(peer.id),route))return;
        const expected=operation?.phase==='handback'?operation.fresh:undefined;
        const bootId=route.runtimeId===expected?.runtimeId?expected?.bootId:runtimeFor(home,{id:route.runtimeId})?.value.bootId;
        return {runtimeId:route.runtimeId,endpoint:route.address,pid:native.pid,procStart:native.procStart,bootId};
      },
      foldHandbackReceipts:async(profile,ledger)=>{
        const pending=store.recycleDeliveryFacts(pair.id,peer.id);
        const ids=new Set([...ledger.uncertain.map(row=>row.id),...ledger.held]);
        const tracked=pending.filter(row=>ids.has(row.id));
        if(!tracked.length)return ()=>{};
        const since=tracked.reduce((earliest,row)=>Math.min(earliest,row.createdAt),Infinity);
        const history=await catchUpCodexHistory(profile.file,peer.sessionId!,since);
        const receipts=history.receipts.filter(receipt=>ids.has(receipt.messageId));
        return ()=>{const target=store.peer(peer.id);for(const receipt of receipts)this.services.fold(target,receipt);};
      },
      admitUnsubscribed:()=>{
        const {runtime,...input}=unsubscribed!;
        for(const previous of store.endpoints(peer.id))if(previous.active&&previous.address!==input.endpoint.address)store.deactivate(peer.id,previous.epoch);
        const target=store.adopt(peer.id,input);
        commitCodexLaunchProof(store,target,runtime);
        writeHosting(store,target,{verified:false,verifying:false,verificationError:undefined});
        cancelDecisions();store.setSetting(marker(peer.id),null);
      },
      partnerReachable:()=>recipients().some(reachable),
      deliveredTurnCompletedSince:at=>{
        const evidence=store.setting<DeliveryProgress>(progress(peer.id));
        return evidence?.sessionId===peer.sessionId&&sameScope(evidence,pair)&&(evidence.lastCompleted??0)>at;
      },
      ledger:()=>({...readLedger(),recipients:recycleRecipients(store,pair.id,peer.id,recipients())}),
      notify:(current,basis,ledger)=>{
        const {decision}=basis;
        cancelDecisions(decision.noticeId);
        for(const owner of recipients())this.publish(pair,owner,{subjectId:peer.id,id:decision.noticeId,source:'managed_recovery',kind:'codex_recycle_decision:'+peer.id,incidentId:current.id,
          state:'pending',wake:true,tier:4,factKey:codexRecycleNoticeKey(current.id,basis),
          message:stuckNotice({peerName:peer.name,peerHost:'codex',...recipient(owner),trigger:copyTrigger(trigger),since:decision.since,
            ...copyWork(decision.work),held:ledger.held.length,
            ...(pair.kind==='room'?{targetMemberId:peer.id}:{}),
            incidentId:current.id,revision:decision.revision,updated:operation?.phase==='awaiting_partner'})});
      },
      acceptanceLapsed:(current,revision)=>{
        cancelDecisions();cancel('codex_recycle_held');
        const fact=JSON.stringify([current.id,revision]);
        const held=readLedger().held.length;
        for(const owner of recipients()){
          const wake=!!store.endpoint(owner.id)&&owner.state==='ready';
          this.publish(pair,owner,{subjectId:peer.id,id:'recycle-lapsed:'+createHash('sha256').update(fact).digest('hex').slice(0,32),
            source:'managed_recovery',kind:'codex_recycle_acceptance_lapsed:'+peer.id,incidentId:current.id,
            state:'pending',wake,tier:wake?4:3,factKey:fact,...(!wake?{wakeWhenIdle:true as const}:{}),
            message:recycleAcceptanceLapsedNotice({peerName:peer.name,peerHost:'codex',revision,held})});
        }
      },
      admit:(_current,fresh)=>{
        const admitted=host.admission(fresh);
        for(const previous of store.endpoints(peer.id))if(previous.active&&previous.address!==fresh.endpoint)store.deactivate(peer.id,previous.epoch);
        const target=store.adopt(peer.id,admitted.input),route=store.endpoint(peer.id);
        if(!route||route.runtimeId!==fresh.runtimeId)throw new BridgeError('runtime_changed','结果事务未登记同一替代后台。');
        commitCodexLaunchProof(store,target,admitted.runtime);
        writeHosting(store,target,{policy:admitted.policy,verified:true,verifying:false,verificationError:undefined});
        for(const receipt of admitted.receipts)this.services.fold(target,receipt);
        host.subscribe({peer:target,endpoint:route},admitted);
      },
      finish:(current,ready)=>{
        const unknown:string[]=[];
        const by=ready.attempt.acceptance?.by??(ready.attempt.acceptance?'partner':'auto'),work=codexRecycleWorkKind(ready.attempt.decision.work);
        const delivered=ready.attempt.ledger.held.filter(id=>{
          const state=pair.kind==='room'&&pair.membershipId?store.rooms.delivery({messageId:id,membershipId:pair.membershipId})?.state:store.getMessage(id)?.state;
          return state==='contextObserved'||state==='responded';
        }).length;
        const userLine=stuckUserLine(by==='auto'?'auto_recovered':by==='partner'?'partner_recovered':'user_recovered',
          {peerName:peer.name,peerHost:'codex',trigger:copyTrigger(trigger),since:ready.attempt.decision.since,work});
        cancelDecisions();
        cancel('codex_recycle_held');
        for(const owner of recipients()){
          const copies=unconfirmedRecycleMessages(store,pair.id,owner.id,peer.id,ready.attempt.ledger.uncertain.filter(row=>row.senderId===owner.id));
          const visible=copies.map(row=>row.id);
          unknown.push(...visible);
          const actionable=visible.length>0||work!=='idle'&&by!=='auto',wake=actionable&&owner.state==='ready';
          this.publish(pair,owner,{subjectId:peer.id,id:ready.attempt.id+':result',source:'managed_recovery',kind:'codex_recycle_result:'+peer.id,
            incidentId:current.id,state:'pending',wake,tier:wake?4:3,factKey:ready.attempt.id,affectedMessageIds:visible,
            ...(actionable&&!wake?{wakeWhenIdle:true as const}:{}),
            ...(!actionable?{consumesNoticeCredit:false as const}:{}),
            message:recycleDoneNotice({peerName:peer.name,peerHost:'codex',sessionId:peer.sessionId!,by,work,delivered,uncertainIds:visible})});
          publishRecycleFeedback(store,owner,current,ready.attempt.ledger,by,userLine,copies);
        }
        store.setSetting(marker(peer.id),null);
        store.event('codex.recycle.ready',{incidentId:current.id,peerId:peer.id,sessionId:peer.sessionId,uncertain:unknown,userLine});
      },
    },acceptance);

    const saved=recovery.get(peer.id);
    if(saved?.id!==initialIncident.id||saved.recycle?.step!==result.incident.recycle?.step||!sameScope(saved,store.cooperationFor(peer.id)))return codexRecycleFenced(saved);
    timeCodexRestart('broker_post_ack',()=>this.finalizeProfile(result.incident));
    const stage=openRecycle(result.incident);
    if(stage?.phase==='held')traceCodexRestartHeld(stage.code);
    else if(stage&&stage.phase!=='ready'&&stage.phase!=='handback')traceCodexRestartHeld(stage.phase);
    if(result.retryObservation||!acceptance&&operation?.phase==='observing'&&stage?.phase==='observing'){
      const delay=Math.min(30000,2*(this.observationBackoff.get(peer.id)??5000));
      this.observationBackoff.set(peer.id,delay);this.due.set(peer.id,Date.now()+delay);
    }else this.observationBackoff.delete(peer.id);
    if((stage?.phase==='observing'&&operation?.phase==='awaiting_partner')||stage?.observationGap?.censusSince!==undefined)cancelDecisions();
    if(!stage){
      cancelDecisions();
      cancel('codex_recycle_held');
      if(trigger!=='loaded_unleased'&&currentCandidate())store.setSetting(marker(peer.id),null);
    }
    const exhausted=stage?.phase==='held'&&stage.observationGap?.exhausted;
    const lapsed=exhausted?stage?.observationGap?.lapsedRevision:undefined;

    const publication=exhausted&&stage.observationGap?.publication;
    if(exhausted&&!lapsed&&!publication)cancelDecisions();
    if(publication)cancel('codex_recycle_held');
    if(operation?.observationGap?.exhausted&&!exhausted&&stage&&stage.phase!=='held')
      cancel('codex_recycle_held');
    const wait=stage?.phase==='held'?recycleWaitingStatus(store,result.incident,peer.name,0):undefined;
    if(wait?.quiet)cancel('codex_recycle_held');
    if(!wait?.quiet&&!lapsed&&!publication&&stage?.phase==='held'&&stage.observationGap?.censusSince===undefined&&stage.code!=='codex_recycle_partner_unreachable'&&stage.code!=='incident_changed'&&(result.kind!=='stale'||exhausted)){
      const stopFailed=stage.code==='codex_recycle_stop_deadline',revision=partnerRecycleRevision(stage);
      const fact=JSON.stringify([result.incident.id,copyStage(stage),stage.code,stage.reason,stage.leftover,stopFailed?revision:undefined,...(stage.retryPending?['awaiting_stable_evidence']:[])]);
      const id='recycle-held:'+createHash('sha256').update(fact).digest('hex').slice(0,32);
      const common={peerName:peer.name,peerHost:'codex' as const,held:readLedger().held.length};
      if(!exhausted)cancelDecisions();
      if(stopFailed||exhausted)cancel('codex_recycle_held',id);
      for(const owner of recipients().filter(reachable)){
        const wake=!wait&&owner.state==='ready';
        const message=stopFailed?!revision?recycleStopFailedPendingNotice(common):recycleStopFailedNotice({...common,...recipient(owner),
          incidentId:result.incident.id,revision,...(pair.kind==='room'?{targetMemberId:peer.id}:{})}):stage.paused?.phase==='stopped'?
          recycleCleanupBlockedNotice({...common,leftover:stage.leftover||undefined,userStep:recycleCleanupUserStep(stage.cleanupProcesses)}):stage.paused?.phase==='stop_requested'?
          recycleOldUnknownNotice({...common,reason:stage.reason,userStep:recycleOldUnknownUserStep(stage.paused.attempt.old.pid,stage.paused.attempt.old.procStart)}):
          wait?.status_text.en??recycleHeldNotice({...common,stage:copyStage(stage),reason:stage.reason,userStep:recoveryUserStep(store,peer,result.incident,false)});
        this.publish(pair,owner,{subjectId:peer.id,id,source:'managed_recovery',kind:'codex_recycle_held:'+peer.id,incidentId:result.incident.id,
          state:'pending',wake,tier:wake?4:3,factKey:fact,...(wait?{consumesNoticeCredit:false as const}:!wake?{wakeWhenIdle:true as const}:{}),
          message});
      }
    }
    if(terminalStop(stage))return true;
    if(trigger==='loaded_unleased'&&!this.fenced(peer.id))return false;
    return result.kind!=='natural'&&!!stage&&stage.phase!=='ready'&&stage.phase!=='handback';
    });
  }

  acceptanceText(peer:Peer,previous:ManagedIncident|undefined,acceptance:CodexRecycleAcceptance,progressResumed=false):string|undefined {
    const current=this.services.recovery.get(peer.id),stage=current?.recycle,before=basisOf(previous?.recycle),after=basisOf(stage);
    if(!stage&&progressResumed)return acceptance.by==='user'?'原轮次最近 15 分钟内有新进展，已取消这次回收，任务继续运行。':
      'No recycle was performed. The active turn made progress within the last 15 minutes, so the previous decision expired.';
    if(!stage)return 'No recycle was performed. There is no current recycle decision. See recovery status.';
    if(current?.id===acceptance.incidentId&&after?.acceptance?.evidenceRevision===acceptance.evidenceRevision&&(stage.phase==='awaiting_partner'||stage.phase==='observing'||stage.phase==='held'&&stage.code==='codex_recycle_stop_deadline'))
      return recycleAcceptanceQueuedResult({revision:acceptance.evidenceRevision});
    if(current?.id===acceptance.incidentId&&stage.observationGap?.lapsedRevision===acceptance.evidenceRevision)
      return recycleAcceptanceLapsedNotice({peerName:peer.name,peerHost:'codex',revision:acceptance.evidenceRevision,
        held:this.services.store.recycleDeliveryFacts(current.pairId,peer.id).filter(message=>['held','accepted'].includes(message.state)).length});
    if(stage?.phase==='held')return recycleRefusedResult(stage.code);
    if(stage?.phase!=='awaiting_partner'||after?.decision.revision===acceptance.evidenceRevision)return;
    const changes:StaleChange[]=[];
    if(!before||before.old.runtimeId!==after?.old.runtimeId||before.old.procStart!==after?.old.procStart)changes.push('target_changed');
    else if(before.profile.settingsKey!==after?.profile.settingsKey)changes.push('preflight_changed');
    else if(before.decision.work.progress!=='progressing'&&after?.decision.work.progress==='progressing')changes.push('progress_resumed');
    else if(after?.decision.work.activeTurnIds.length&&JSON.stringify(before.decision.work.activeTurnIds)!==JSON.stringify(after.decision.work.activeTurnIds))changes.push('turn_changed');
    else if(JSON.stringify(before.decision.work.roles)!==JSON.stringify(after?.decision.work.roles))changes.push('process_changed');
    return after?staleRevisionResult({oldRevision:acceptance.evidenceRevision,newRevision:after.decision.revision,changes,...copyWork(after.decision.work),
      held:this.services.store.recycleDeliveryFacts(current!.pairId,peer.id).filter(message=>['held','accepted'].includes(message.state)).length}):undefined;
  }

  summary(peer:Peer,incident:ManagedIncident,censusText?:string) {
    const stage=incident.recycle;
    if(!stage)return;
    const basis=basisOf(stage);
    const fields={peerName:peer.name,peerHost:'codex' as const,trigger:copyTrigger(stage.trigger),since:basis?.decision.since,
      work:basis&&codexRecycleWorkKind(basis.decision.work),
      ...(stage.phase==='held'?{stage:copyStage(stage),reasonText:stage.reason,userStep:recoveryUserStep(this.services.store,peer,incident),suspend:stage.suspend,retryPending:stage.retryPending,
        leftover:stage.leftover||undefined}:{})};
    const offer=!basis?.acceptance&&!fields.userStep?partnerRecycleRevision(stage):undefined;
    return {phase:stage.phase,trigger:stage.trigger,work:basis?.decision.work,
      ...(offer?{action:'recycle',target_member_id:peer.id,incident_id:incident.id,evidence_revision:offer,revision:offer}:{}),
      since:basis?.decision.since,old_generation:basis?.old,reason:stage.phase==='held'?stage.reason:undefined,
      ...(stage.phase==='held'&&stage.cleanupProcesses?.length?{cleanup_processes:stage.cleanupProcesses}:{}),
      original_source:basis?.profile?{lineage:basis.profile.lineage,rollout:basis.profile.file,version:basis.profile.launch?.version}:undefined,
      status_text:censusText??(stage.phase==='handback'?stuckStatusText(stage.fresh?'reconnecting':'handed_to_recovery',fields):stage.phase==='held'&&stage.code==='codex_recycle_partner_unreachable'?stuckUserLine('no_partner',fields):
        stage.phase==='held'&&stage.code==='incident_changed'?stuckStatusText('suspended',fields):stage.phase==='held'&&stage.code==='codex_recycle_stop_deadline'?stuckUserLine('stop_failed',fields):
        stage.phase==='held'&&stage.paused&&['launch_requested','verifying','retiring'].includes(stage.paused.phase)?stuckUserLine('launch_unknown',fields):
        stage.phase==='held'&&stage.paused?.phase==='stopped'?stuckStatusText('cleanup_blocked',{...fields,userStep:recycleCleanupUserStep(stage.cleanupProcesses)}):
        stage.phase==='held'&&stage.paused?.phase==='stop_requested'?stuckStatusText('old_unknown',fields):stuckStatusText(stage.phase,fields))};
  }
}
