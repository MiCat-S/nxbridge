import { randomUUID } from 'node:crypto';
import { BridgeError, DeliveryError, RuntimeRecoveryHold, describeError, sessionObservationPending } from '../../shared/errors.js';
import type { ManagedIncident, ManagedRecovery } from './managed-recovery.js';
import { evidenceUnverifiedReason, type AuthorityLoss, type SuspendReason } from '../stuck-session-text.js';
import type { LaunchProfileAffinity } from '../../hosts/launch-profiles.js';
import type {EffectScope} from '../../storage/effect-scope.js';

export type CodexRecycleTrigger = 'native_thread_wedged' | 'cold_exhausted' | 'loaded_unleased' | 'loaded_unleased_expired';
export interface CodexRecycleGeneration { runtimeId:string; endpoint:string; pid:number; procStart:string;generationFormat?:import('../../process/process.js').GenerationFormat; bootId?:string }
export type CodexRecycleProcess=Pick<CodexRecycleGeneration,'pid'|'procStart'>;
export interface CodexRecycleProfileRef { sourceId:string; sessionId:string; file:string; settingsKey:string; lineage?:'native_catalog'|'saved_rollout';
  launch?:LaunchProfileAffinity&{executable:string;version:string;configHome:string;method:string;commandKey?:string};
}
export interface CodexRecycleLaunch { runtimeId:string }
export interface CodexRecycleInput { id:string; senderId:string; attempts?:number }
export interface CodexRecycleLedger {
  held:string[]; uncertain:CodexRecycleInput[]; uncertainSince?:number;

  recipients?:Record<string,EffectScope>;
}
export interface CodexRecycleHolder extends CodexRecycleProcess {
  generationFormat?:CodexRecycleGeneration['generationFormat'];role:string;parentPid?:number;image?:string;

  inContainer?:true;

  mcpGroup?:CodexRecycleProcess&{session:number};

  session?:number;
}
export interface CodexRecycleWork {
  activeTurnIds:string[];
  progress:'idle'|'progressing'|'stalled'|'unknown';
  lastProgressAt?:number;
  roles:string[];
  unresolved:string[];
  threadFacts?:string;
  census?:'incomplete'|'changed';
  unattested?:CodexRecycleHolder[];

  detached?:CodexRecycleHolder[];
}
export type CodexRecycleEvidence =
  | { kind:'available'; old:CodexRecycleGeneration; profile:CodexRecycleProfileRef; work:CodexRecycleWork }
  | { kind:'natural'; idleLoaded?:true }
  | { kind:'held'; code:string; reason:string };
type Available = Extract<CodexRecycleEvidence,{kind:'available'}>;
export interface CodexRecycleDecision {
  revision:string; facts:string; work:CodexRecycleWork; since:number; noticeId:string; autoEligible:boolean; noticePosted?:true;
}
export interface CodexRecycleAcceptance {
  incidentId:string;evidenceRevision:string;reason:string;by?:'partner'|'user';
  requester?:{memberId:string;sessionId:string;membershipId:string|null};
}
interface ObservationGap {
  since:number; attempts:number; reason:string; exhausted?:true; lapsedRevision?:string;

  censusSince?:number; checkedAt?:number;

  publication?:Omit<CodexRecycleBasis,'acceptance'>;
}
interface Stage { step:string; trigger:CodexRecycleTrigger; observationGap?:ObservationGap; waitSince?:number }
export interface CodexRecycleBasis { old:CodexRecycleGeneration; profile:CodexRecycleProfileRef; decision:CodexRecycleDecision; acceptance?:CodexRecycleAcceptance }
type Basis=CodexRecycleBasis;
interface Attempt extends Basis { id:string; at:number; stopDeadline:number; ledger:CodexRecycleLedger; interruptScope?:string }
interface StopRetry { reason:string; basis?:Basis }
type StopRequested = { phase:'stop_requested'; attempt:Attempt; signal?:'unsubmitted'|'possibly_submitted'; stopRetry?:StopRetry };
type Stopped = { phase:'stopped'; attempt:Attempt; drainUntil?:number };
type LaunchRequested = { phase:'launch_requested'; attempt:Attempt; launch:CodexRecycleLaunch };
type Verifying = { phase:'verifying'; attempt:Attempt; launch:CodexRecycleLaunch; fresh:CodexRecycleGeneration; resumeSubmitted:boolean };
type Consumed = StopRequested | Stopped | LaunchRequested | Verifying;
type Retiring = { phase:'retiring'; verification:Verifying; failure:{code:string;reason:string} };
const deadlineReason={alive:'停止期限已过，原进程仍在运行。',dead:'停止期限已过，已确认原进程退出，替代后台尚未启动。',
  unknown:'停止期限已过，原进程的退出结果仍未确认。'};

const ownedDrainMs=5000;
export type CodexRecycleOperation = Stage & (
  | { phase:'observing'; basis?:Basis; retrySample?:string }
  | { phase:'awaiting_partner'; basis:Basis; retrySample?:string }
  | { phase:'preflight'; basis:Basis; stopRetry?:StopRetry }
  | Consumed
  | { phase:'handback'; attempt:Attempt; fresh?:CodexRecycleGeneration; retiredRuntimeId?:string }
  | { phase:'held'; code:string; reason:string; basis?:Basis; paused?:Consumed|Retiring; suspend?:SuspendReason; leftover?:number; cleanupProcesses?:CodexRecycleProcess[]; retrySample?:string; retryPending?:true }
  | { phase:'ready'; attempt:Attempt; fresh:CodexRecycleGeneration; finalized:boolean }
);
type NextOperation = CodexRecycleOperation extends infer T ? T extends Stage ? Omit<T,keyof Stage> : never : never;
export interface CodexRecyclePorts {

  observe(trigger:CodexRecycleTrigger,options:{guard:()=>void;hasHeldInput?:()=>boolean}):Promise<CodexRecycleEvidence>;

  guard(incident:ManagedIncident):void;
  interruptScope?():string;
  partnerReachable():boolean;
  deliveredTurnCompletedSince(at:number):boolean;
  ledger():CodexRecycleLedger;

  notify(incident:ManagedIncident,basis:Basis,ledger:CodexRecycleLedger):void;
  acceptanceLapsed?(incident:ManagedIncident,revision:string):void;
  persistProfile(evidence:Available):void;
  inspectOld(old:CodexRecycleGeneration):Promise<'alive'|'dead'|'unknown'>;
  stop(old:CodexRecycleGeneration,deadline:number,guard:()=>void,markSignal:()=>void,force:boolean):Promise<void>;
  retireOld(old:CodexRecycleGeneration,guard:()=>void,work:CodexRecycleWork,drainUntil?:number):Promise<void>;
  prepareLaunch(profile:CodexRecycleProfileRef):Promise<CodexRecycleLaunch>;
  launch(intent:CodexRecycleLaunch,guard:()=>void,profile:CodexRecycleProfileRef):Promise<void>;
  inspectLaunch(intent:CodexRecycleLaunch,expected?:CodexRecycleGeneration):Promise<
    { kind:'matched'; fresh:CodexRecycleGeneration } | { kind:'unstarted'|'absent'|'unknown' }
  >;
  verify(fresh:CodexRecycleGeneration,profile:CodexRecycleProfileRef,options:{
    resumeSubmitted:boolean; markSubmitted:()=>void; guard:()=>void; uncertainSince?:number;
  }):Promise<void>;
  admit?(incident:ManagedIncident,fresh:CodexRecycleGeneration):void;
  prepareUnsubscribed?(fresh:CodexRecycleGeneration,profile:CodexRecycleProfileRef):Promise<void>;
  admitUnsubscribed?():void;
  recoveredSubscription?():CodexRecycleGeneration|undefined;
  foldHandbackReceipts?(profile:CodexRecycleProfileRef,ledger:CodexRecycleLedger):Promise<()=>void>;
  authorityLost?(incident:ManagedIncident,loss:AuthorityLoss):void;

  finish(incident:ManagedIncident,ready:Extract<CodexRecycleOperation,{phase:'ready'}>):void;
}
export interface CodexRecycleResult { kind:'natural'|'current'|'stale'; incident:ManagedIncident; retryObservation?:true }

export function sameCodexRecycleGeneration(a:CodexRecycleGeneration,b:CodexRecycleGeneration):boolean {
  return a.runtimeId===b.runtimeId&&a.endpoint===b.endpoint&&a.pid===b.pid&&a.procStart===b.procStart&&a.bootId===b.bootId;
}

export {codexRecycleCompleted,codexRecycleFenced} from '../../shared/recovery-scope.js';

export function codexRecycleWorkKind(work:CodexRecycleWork):'active_turn'|'unknown_work'|'idle' {
  if(work.activeTurnIds.length)return 'active_turn';
  return work.progress!=='idle'||work.roles.length||work.unresolved.length||work.unattested?.length||work.census?'unknown_work':'idle';
}
const busy=(work:CodexRecycleWork)=>codexRecycleWorkKind(work)!=='idle';
const uniqueSorted=(values:string[])=>[...new Set(values)].sort();

export function partnerRecycleRevision(stage:CodexRecycleOperation|undefined):string|undefined{
  if(stage&&'basis' in stage&&stage.basis?.acceptance)return;
  if(stage?.phase==='awaiting_partner'||stage?.phase==='held'&&stage.code==='codex_recycle_stop_deadline'&&!stage.retryPending&&!stage.observationGap?.exhausted)
    return stage.basis?.decision.revision;
}

export const codexStalledAfter=15*60*1000;
const observationGapAttempts=6,observationGapMs=5*60*1000;
const censusLimitMs=30*60*1000;
export function observationExpired(gap:ObservationGap,now:number){
  return now<(gap.checkedAt??gap.since)||gap.attempts>=observationGapAttempts||
    gap.attempts>0&&now-gap.since>=observationGapMs||
    gap.censusSince!==undefined&&now-gap.censusSince>=censusLimitMs;
}

export function recycleCensusWait(stage:CodexRecycleOperation|undefined,now=Date.now()){
  const gap=stage?.observationGap;
  if(gap?.censusSince===undefined)return;
  const expired=!!gap.lapsedRevision||observationExpired(gap,now);
  return {since:gap.censusSince,expired,quiet:!expired&&now-gap.censusSince<observationGapMs};
}

export function recycleWaitPhase(stage:CodexRecycleOperation|undefined){
  if(!stage)return;
  if(stage.phase==='held'&&stage.code==='process_census_incomplete')return 'census';
  const current=stage.phase==='held'?stage.paused:stage;
  if(!current)return;
  if(current.phase==='ready')return current.finalized?undefined:'ready';
  if(current.phase==='stop_requested'&&current.signal==='unsubmitted')return;
  if(current.phase==='retiring')return 'verifying';
  if(['stop_requested','stopped','launch_requested','verifying'].includes(current.phase))return current.phase;
}
const recycleEvidenceHeldCode='codex_recycle_evidence_unverified';
function withProgress(evidence:Available,previous:Basis|undefined,now:number):Available {
  const {work}=evidence;
  if(!work.activeTurnIds.length||work.progress!=='unknown')return evidence;
  const prior=previous&&sameCodexRecycleGeneration(previous.old,evidence.old)&&
    JSON.stringify(uniqueSorted(previous.decision.work.activeTurnIds))===JSON.stringify(uniqueSorted(work.activeTurnIds))?previous.decision.work:undefined;
  const event=work.lastProgressAt!==undefined&&work.lastProgressAt<=now?work.lastProgressAt:undefined;
  const lastProgressAt=event===undefined?prior?.lastProgressAt:Math.max(event,prior?.lastProgressAt??0);
  const advanced=event!==undefined&&(prior?.lastProgressAt===undefined||event>prior.lastProgressAt);
  const progress=lastProgressAt===undefined?'unknown':now-lastProgressAt>=codexStalledAfter||prior?.progress==='stalled'&&!advanced?'stalled':'progressing';
  return {...evidence,work:{...work,lastProgressAt,progress}};
}
function decisionFacts(evidence:Available,progressGate:boolean):string {
  const {work,old,profile}=evidence;
  return JSON.stringify([
    old.runtimeId,old.endpoint,old.pid,old.procStart,old.bootId,profile.sourceId,profile.sessionId,profile.file,profile.settingsKey,
    uniqueSorted(work.activeTurnIds),work.progress,uniqueSorted(work.roles),uniqueSorted(work.unresolved),progressGate,
    ...(work.threadFacts?[work.threadFacts]:[]),
  ]);
}

function compatiblePartial(sample:Available,basis:Basis,gate:boolean){
  const {work}=sample,previous=basis.decision.work;
  if(work.roles.some(role=>!previous.roles.includes(role)))return false;
  const unresolved=work.unresolved.filter(code=>code!=='process_scope_unavailable');
  const progress=work.progress==='unknown'&&!work.activeTurnIds.length&&!work.roles.length&&!unresolved.length?
    previous.progress:work.progress;
  return decisionFacts({...sample,work:{...work,roles:previous.roles,unresolved,progress}},gate)===basis.decision.facts;
}
function sameMcpGroup(a:CodexRecycleHolder['mcpGroup'],b:CodexRecycleHolder['mcpGroup']){
  return a?.pid===b?.pid&&a?.procStart===b?.procStart&&a?.session===b?.session;
}

function pinRecycleHolders(previous:CodexRecycleWork,current:CodexRecycleWork):CodexRecycleWork {
  const key=(holder:CodexRecycleHolder)=>holder.pid+':'+holder.procStart;
  const detached=new Set([...previous.detached??[],...current.detached??[]].map(key));
  let work=current;
  for(const kind of ['unattested','detached'] as const){
    if(!previous[kind]?.length&&!current[kind]?.length)continue;
    const before=new Map(previous[kind]?.map(holder=>[key(holder),holder] as const));
    const after=new Map(current[kind]?.map(holder=>[key(holder),holder] as const));
    const holders:CodexRecycleHolder[]=[];
    for(const id of new Set([...before.keys(),...after.keys()])){
      const prior=before.get(id),latest=after.get(id),pinned={...(latest??prior!)};

      if(prior?.session!==undefined)pinned.session=prior.session;
      if(detached.has(id)||pinned.session!==undefined||prior&&prior.inContainer!==true)delete pinned.inContainer;

      if(detached.has(id)||!sameMcpGroup(prior?.mcpGroup,latest?.mcpGroup))delete pinned.mcpGroup;
      holders.push(pinned);
    }
    work={...work,[kind]:holders};
  }
  return work;
}

export function codexRecycleNoticeKey(incidentId:string,basis:CodexRecycleBasis):string {
  const {decision}=basis,work=decision.work.activeTurnIds.length&&decision.work.progress==='progressing'?{...decision.work,roles:[]}:decision.work;
  return JSON.stringify([incidentId,decision.since,decisionFacts({kind:'available',old:basis.old,profile:basis.profile,work},decision.autoEligible)]);
}
function heldError(error:unknown):{code:string;reason:string} {
  return {code:error instanceof BridgeError?error.code:'codex_recycle_failed',reason:describeError(error).slice(0,1200)};
}

export function recycleReadInterruption(error:unknown):BridgeError|undefined {
  if(!(error instanceof BridgeError)||error instanceof DeliveryError&&!(error instanceof RuntimeRecoveryHold))return;
  if(error.code==='incident_changed'||error.code==='codex_recycle_authority_lost')return error;
  if(error.code==='handoff_sealed')return Object.assign(new BridgeError('incident_changed',error.message),{suspend:'broker_restarting'});
  const loss:AuthorityLoss|undefined=error.code==='member_disabled'?'member_disabled':
    error instanceof RuntimeRecoveryHold&&error.code==='session_changed'?'unpaired':undefined;
  if(loss)return Object.assign(new BridgeError('codex_recycle_authority_lost',error.message),{loss});
}
export function recycleEvidenceReadFailure(source:string,error:unknown):Extract<CodexRecycleEvidence,{kind:'held'}> {
  return {kind:'held',code:error instanceof BridgeError?error.code:recycleEvidenceHeldCode,
    reason:(error instanceof BridgeError?describeError(error):evidenceUnverifiedReason(source,describeError(error))).slice(0,1200)};
}
export const isCodexRecycleTransientObservation=(code:string)=>sessionObservationPending(code)||['timeout','rpc_backpressure','disconnected','process_census_incomplete','launch_probe_unavailable'].includes(code);
export const codexRecycleHasRequiredWork=(trigger:CodexRecycleTrigger,work:CodexRecycleWork,hasHeldInput:()=>boolean)=>
  trigger!=='loaded_unleased'||work.activeTurnIds.length>0&&hasHeldInput();

export class CodexRecycle {
  private operations=new Map<string,{id:string; work:Promise<CodexRecycleResult>}>();
  constructor(private recovery:ManagedRecovery,private now=Date.now) {}
  get pending():boolean{return this.operations.size>0;}
  running(id:string):boolean{return this.operations.has(id);}


  async advance(incident:ManagedIncident,trigger:CodexRecycleTrigger,ports:CodexRecyclePorts,acceptance?:CodexRecycleAcceptance):Promise<CodexRecycleResult> {
    const pending=this.operations.get(incident.peerId);
    if(pending){
      if(!acceptance&&pending.id===incident.id)return pending.work;
      await pending.work;
      return this.advance(incident,trigger,ports,acceptance);
    }
    const work=Promise.resolve().then(()=>this.run(incident,trigger,ports,acceptance));
    this.operations.set(incident.peerId,{id:incident.id,work});
    try{return await work;}finally{this.operations.delete(incident.peerId);}
  }

  private async run(original:ManagedIncident,trigger:CodexRecycleTrigger,ports:CodexRecyclePorts,acceptance?:CodexRecycleAcceptance):Promise<CodexRecycleResult> {
    let incident=this.recovery.get(original.peerId)??original,operation=incident.recycle;
    const stopRetry=operation?.phase==='preflight'||operation?.phase==='stop_requested'&&operation.signal==='unsubmitted'?operation.stopRetry:undefined;
    const stopFailed:Extract<CodexRecycleOperation,{phase:'held'}>|undefined=operation?.phase==='held'&&operation.code==='codex_recycle_stop_deadline'?operation:
      operation&&stopRetry?{phase:'held',code:'codex_recycle_stop_deadline',step:operation.step,trigger:operation.trigger,...stopRetry}:undefined;
    const retrySource=stopFailed&&{reason:stopFailed.reason,basis:stopFailed.basis&&{...stopFailed.basis,acceptance:undefined}};
    let retryObservation: true|undefined, gap=operation?.observationGap;
    const result=(kind:CodexRecycleResult['kind']='current'):CodexRecycleResult=>({kind,incident,retryObservation});
    if(incident.id!==original.id||incident.pairId!==original.pairId||incident.sessionId!==original.sessionId||incident.state==='closed'||incident.detached)return result('stale');
    const commit=(next:NextOperation|undefined,sideEffect?:(current:ManagedIncident)=>void,observationGap?:ObservationGap)=>{
      incident=this.recovery.updateRecycle(incident,operation,next?{...next,trigger,step:randomUUID(),observationGap}:undefined,sideEffect);
      operation=incident.recycle;
    };
    const guardAt=(step:string|undefined)=>{
      const current=this.recovery.get(incident.peerId);
      if(!current||current.detached||current.state==='closed'||current.id!==incident.id||current.pairId!==incident.pairId||current.sessionId!==incident.sessionId||current.recycle?.step!==step)
        throw new BridgeError('incident_changed','恢复阶段、会话或配对已变，已暂停回收。');
      ports.guard(current);
    };
    const guard=()=>guardAt(operation?.step);
    const progressGate=()=>{
      const last=this.recovery.lastRecycle(incident.peerId);
      return last===undefined||ports.deliveredTurnCompletedSince(last);
    };
    const hold=(code:string,reason:string,paused?:Consumed|Retiring,basis?:Basis,detail?:{suspend?:SuspendReason;leftover?:number;cleanupProcesses?:CodexRecycleProcess[]})=>{
      const {suspend,leftover,cleanupProcesses}=detail??{};
      if(operation?.phase==='held'&&operation.code===code&&operation.reason===reason&&operation.paused===paused
        &&operation.basis?.decision.revision===basis?.decision.revision&&operation.leftover===leftover
        &&JSON.stringify(operation.cleanupProcesses)===JSON.stringify(cleanupProcesses))return;
      commit({phase:'held',code,reason,paused,basis,suspend,leftover,cleanupProcesses});
    };
    const fail=(error:unknown,paused?:Consumed|Retiring)=>{
      const {code,reason}=heldError(error);if(code==='codex_recycle_authority_lost')throw error;
      const detail=error as {suspend?:SuspendReason;leftover?:number;cleanupProcesses?:CodexRecycleProcess[]}|undefined;
      hold(code,reason,paused,undefined,detail);
    };
    const awaitPartner=(basis:Basis)=>{
      const posted=basis.decision.noticePosted;
      const waiting={...basis,decision:{...basis.decision,noticePosted:true as const}};
      commit({phase:'awaiting_partner',basis:waiting},posted?undefined:current=>ports.notify(current,waiting,ports.ledger()));
    };
    const finish=()=>{
      if(operation?.phase!=='ready'||operation.finalized)return;
      const ready=operation;
      guard();commit({...ready,finalized:true},current=>ports.finish(current,ready));
    };
    const reobserve=async()=>{

      const step=operation!.step;
      guard();
      const evidence=await ports.observe(trigger,{guard:()=>guardAt(step)}).catch(error=>{
        const detail=heldError(error);if(!isCodexRecycleTransientObservation(detail.code))throw recycleReadInterruption(error)??error;
        return {kind:'held' as const,...detail};
      });
      guard();return evidence;
    };
    const observeAgain=(basis?:Basis,retrySample?:string,observationGap=basis?.acceptance?gap:undefined)=>commit(stopFailed?
      {...stopFailed,basis:basis??(stopFailed.basis&&{...stopFailed.basis,acceptance:undefined}),retrySample}:{phase:'observing',basis,retrySample},undefined,observationGap);
    const lapseObservation=(failure:ObservationGap,basis?:Basis)=>{
      const {since,attempts,reason,lapsedRevision,publication}=failure;
      const expired=lapsedRevision??basis?.acceptance?.evidenceRevision;
      const published=!expired&&(basis?.decision.noticePosted?{old:basis.old,profile:basis.profile,decision:basis.decision}:publication);
      const exhausted:ObservationGap={...failure,exhausted:true,lapsedRevision:expired,publication:published||undefined};
      const revision=exhausted.lapsedRevision;
      const notify=revision&&!lapsedRevision?(current:ManagedIncident)=>ports.acceptanceLapsed?.(current,revision):undefined;
      if(stopFailed){
        if(!stopFailed.observationGap?.exhausted||operation!==stopFailed||stopFailed.retrySample){
          const basis=stopFailed.basis&&{...stopFailed.basis,acceptance:undefined};
          commit({...stopFailed,basis,retryPending:true,retrySample:undefined},notify,exhausted);
        }
      }else if(operation?.phase!=='held'||!operation.observationGap?.exhausted||operation.basis){
        const elapsed=this.now()-since;
        const detail=elapsed>=observationGapMs?`已持续约 ${Math.floor(elapsed/60000)} 分钟`:`连续 ${attempts} 次取证失败`;
        const heldReason=operation?.phase==='held'&&operation.observationGap?.exhausted?operation.reason:
          failure.censusSince!==undefined?'无法在确认期限内核实进程范围，原确认已失效。':evidenceUnverifiedReason('回收证据',`${detail}：${reason}`);
        commit({phase:'held',code:recycleEvidenceHeldCode,reason:heldReason},notify,exhausted);
      }
      retryObservation=true;
    };
    const lapseIfOverdue=(basis?:Basis)=>{
      if(!basis?.acceptance||!gap||gap.exhausted)return false;
      const now=this.now();
      if(observationExpired(gap,now)){lapseObservation(gap,basis);return true;}
      gap={...gap,checkedAt:now};return false;
    };
    const postponeObservation=(reason:string,basis?:Basis,census=false)=>{
      const now=this.now();
      if(gap&&(gap.exhausted||observationExpired(gap,now))){lapseObservation(gap,basis);return;}
      const attempts=gap?.attempts??0;
      gap={since:gap?.attempts?gap.since:now,attempts:census?attempts:attempts+1,reason,checkedAt:now,
        censusSince:gap?.censusSince??(census?now:undefined)};
      if(observationExpired(gap,now)){lapseObservation(gap,basis);return;}

      if(!stopFailed&&basis?.decision.noticePosted&&(operation?.phase==='awaiting_partner'||operation?.phase==='preflight'||
        operation?.phase==='stop_requested'&&operation.signal==='unsubmitted')){
        commit({phase:'awaiting_partner',basis},undefined,gap);
      }else observeAgain(basis,undefined,gap);
      retryObservation=true;
    };
    const forgetApproval=()=>{
      if(stopFailed)commit({...stopFailed,basis:retrySource?.basis,retryPending:true,retrySample:undefined});
      else observeAgain();
    };

    const deferCensus=(sample:CodexRecycleEvidence,basis:Basis|undefined,gate:boolean)=>{
      const incomplete=sample.kind==='available'?sample.work.census==='incomplete'||sample.work.unresolved.includes('process_scope_unavailable'):
        sample.kind==='held'&&sample.code==='process_census_incomplete';
      const changed=sample.kind==='available'&&(sample.work.census==='changed'||sample.work.unresolved.includes('thread_work_changed'));
      if(!incomplete&&!changed)return false;
      retryObservation=true;
      if(gap?.exhausted&&gap.censusSince!==undefined)return true;
      if(changed||basis&&sample.kind==='available'&&!compatiblePartial(sample,basis,gate))forgetApproval();
      else if(basis?.acceptance)postponeObservation('进程清单不完整',basis,true);
      else if(stopFailed)forgetApproval();
      else if(operation?.phase==='awaiting_partner')return true;
      else if(sample.kind==='held')postponeObservation(sample.reason,basis);
      else if(!basis?.decision.noticePosted)hold('process_census_incomplete','未能完整核验原后台的进程范围，已保留会话和消息，稍后自动重查。');
      return true;
    };
    try{
      if(operation?.phase==='ready'){finish();return result();}
      if(operation?.phase==='handback'){
        const handback=operation,fresh=ports.recoveredSubscription?.();
        if(!fresh||fresh.runtimeId===operation.retiredRuntimeId||fresh.runtimeId===operation.attempt.old.runtimeId||fresh.pid===operation.attempt.old.pid&&fresh.procStart===operation.attempt.old.procStart)
          return result('natural');
        if(handback.fresh){
          const same=sameCodexRecycleGeneration(handback.fresh,fresh);
          const prior=await ports.inspectOld(handback.fresh).catch(()=>'unknown');
          if(prior==='dead'){
            guard();commit({...handback,fresh:undefined,retiredRuntimeId:handback.fresh.runtimeId});
            if(fresh.runtimeId===handback.fresh.runtimeId)return result('natural');
          }else if(!same||prior!=='alive')return result('natural');
        }
        const fold=await ports.foldHandbackReceipts?.(handback.attempt.profile,handback.attempt.ledger);
        const current=ports.recoveredSubscription?.();
        if(!current||!sameCodexRecycleGeneration(current,fresh))return result('natural');
        guard();
        commit({...handback,fresh,phase:'ready',finalized:false},fold);finish();return result();
      }
      const paused=operation?.phase==='held'?operation.paused:undefined;
      let stage:Consumed|undefined=operation?.phase==='held'?(paused?.phase==='retiring'?paused.verification:paused):
        operation&&'attempt' in operation?operation:undefined;
      const resumingVerification=stage?.phase==='verifying';
      if(stage){
        trigger=operation!.trigger;
        if(stage.phase==='stop_requested'&&stage.signal==='unsubmitted'&&lapseIfOverdue(stage.attempt))return result();
      }else{
        const awaiting:Basis|undefined=operation?.phase==='awaiting_partner'||operation?.phase==='preflight'||operation?.phase==='observing'?operation.basis:
          operation?.phase==='held'?operation.basis??operation.observationGap?.publication:undefined;
        const acceptedHere=acceptance&&awaiting&&(partnerRecycleRevision(operation)===acceptance.evidenceRevision||
          operation?.phase==='held'&&operation.code==='codex_recycle_partner_unreachable'&&acceptance.by==='user')&&
          acceptance.incidentId===incident.id&&acceptance.evidenceRevision===awaiting.decision.revision;
        if(acceptance&&awaiting?.acceptance&&!acceptedHere&&(acceptance.incidentId!==incident.id||acceptance.evidenceRevision!==awaiting.acceptance.evidenceRevision))
          return result('stale');
        const approved=awaiting?.acceptance??(acceptedHere?acceptance:undefined);
        const queued=approved&&awaiting?{...awaiting,acceptance:approved}:undefined;

        if(lapseIfOverdue(queued))return result(acceptance?'stale':'current');

        if(!operation){guard();commit({phase:'observing'});}
        const observed=await reobserve();
        const evidence=observed.kind==='available'?withProgress(observed,awaiting,this.now()):observed;
        const gate=!stopFailed&&progressGate();
        if(deferCensus(evidence,queued??awaiting,gate))return result(acceptance?'stale':'current');
        if(evidence.kind==='held'){
          if(isCodexRecycleTransientObservation(evidence.code)){
            postponeObservation(evidence.reason,queued??(operation?.phase==='awaiting_partner'?awaiting:undefined));
          }else if(operation?.phase==='held'&&operation.code==='codex_recycle_stop_deadline'){
            if(operation.retrySample||operation.basis?.acceptance)observeAgain(operation.basis&&{...operation.basis,acceptance:undefined});
          }else hold(evidence.code,evidence.reason);
          return result(acceptance?'stale':'current');
        }
        if(evidence.kind==='natural'||!codexRecycleHasRequiredWork(trigger,evidence.work,()=>ports.ledger().held.length>0)){
          commit(undefined);return result(acceptance?'stale':'natural');
        }
        if(lapseIfOverdue(queued))return result(acceptance?'stale':'current');
        const facts=decisionFacts(evidence,gate);

        const previous=awaiting?.decision??incident.recyclePublication;
        const decision:CodexRecycleDecision=previous?.facts===facts?
          {...previous,work:evidence.work,...(!awaiting?{noticePosted:undefined}:{})}:{facts,revision:randomUUID(),noticeId:randomUUID(),since:previous?.since??this.now(),work:evidence.work,autoEligible:gate};
        const basis:Basis={old:evidence.old,profile:evidence.profile,decision};
        if(queued&&gap?.censusSince!==undefined&&previous?.facts!==facts){
          forgetApproval();return result(acceptance?'stale':'current');
        }

        if(queued&&(awaiting?.acceptance||previous?.facts!==facts)){
          const sample=operation?.phase==='observing'||operation?.phase==='awaiting_partner'?operation.retrySample:stopFailed?.retrySample;
          if(sample!==facts){
            if(operation?.phase==='awaiting_partner'&&previous?.facts===facts)commit({phase:'awaiting_partner',basis:queued,retrySample:facts},undefined,gap);
            else observeAgain(queued,facts);
            return result(acceptance?'stale':'current');
          }
          if(previous?.facts!==facts&&!stopFailed&&(busy(evidence.work)||!gate)){
            if(ports.partnerReachable())awaitPartner(basis);
            else hold('codex_recycle_partner_unreachable','后台 Codex 可能还有工作，当前搭档无法确认是否回收。',undefined,basis);
            return result(acceptance?'stale':'current');
          }
        }
        const valid=approved&&decision.revision===approved.evidenceRevision?approved:undefined;
        if((busy(evidence.work)||!gate)&&!valid){
          if(stopFailed){
            if(!stopFailed.retryPending&&previous?.facts===facts){
              if(operation!==stopFailed||stopFailed.retrySample||gap)commit({...stopFailed,retrySample:undefined});
            }else if(stopFailed.retrySample===facts){
              const retryDecision=stopFailed.retryPending&&previous?.facts===facts?
                {...decision,revision:randomUUID(),noticeId:randomUUID(),noticePosted:undefined}:decision;
              commit({...stopFailed,basis:{...basis,decision:retryDecision},retryPending:undefined,retrySample:undefined});
            }else commit({...stopFailed,retrySample:facts},undefined,gap?.exhausted?gap:undefined);
            return result(acceptance?'stale':'current');
          }
          if(!ports.partnerReachable())hold('codex_recycle_partner_unreachable','后台 Codex 可能还有工作，当前搭档无法确认是否回收。',undefined,basis);
          else if(operation?.phase!=='awaiting_partner'||operation.basis.decision.revision!==decision.revision){
            const unverified=operation?.phase==='held'&&gap?.exhausted?operation:undefined;
            if((operation?.phase==='observing'||unverified)&&previous?.facts===facts)awaitPartner(basis);
            else if(unverified)commit({...unverified,basis},undefined,gap);
            else commit({phase:'observing',basis});
          }
          else if(gap||previous?.work.lastProgressAt!==decision.work.lastProgressAt||previous?.work.progress!==decision.work.progress)
            commit({phase:'awaiting_partner',basis});
          return result(acceptance?'stale':'current');
        }
        if(acceptance&&!valid)return result('stale');
        if(valid)basis.acceptance=valid;
        commit({phase:'preflight',basis,stopRetry:retrySource},undefined,gap);
        const sampled=await reobserve();
        const fresh=sampled.kind==='available'?withProgress(sampled,basis,this.now()):sampled;
        const currentGate=gate&&progressGate();
        if(deferCensus(fresh,basis,currentGate))return result(acceptance?'stale':'current');
        if(fresh.kind==='held'){
          if(isCodexRecycleTransientObservation(fresh.code))postponeObservation(fresh.reason,valid?basis:undefined);
          else observeAgain();
          return result(acceptance?'stale':'current');
        }
        const ledger=ports.ledger();
        if(fresh.kind==='natural'||!codexRecycleHasRequiredWork(trigger,fresh.work,()=>ledger.held.length>0)){
          commit(undefined);return result(acceptance?'stale':'natural');
        }
        if(lapseIfOverdue(basis))return result(acceptance?'stale':'current');
        const currentFacts=decisionFacts(fresh,currentGate);
        if(currentFacts!==facts){
          if(valid&&gap?.censusSince!==undefined)forgetApproval();
          else observeAgain(valid?basis:undefined,valid?currentFacts:undefined);
          return result(acceptance?'stale':'current');
        }
        ports.persistProfile(fresh);
        const at=this.now(),attempt:Attempt={...basis,decision:{...decision,work:pinRecycleHolders(decision.work,fresh.work)},id:randomUUID(),at,stopDeadline:at+15000,ledger};
        stage={phase:'stop_requested',attempt,signal:'unsubmitted',stopRetry:retrySource};
        commit(stage,undefined,gap);
      }
      if(stage.phase==='stop_requested'){
        const {attempt}=stage,state=await ports.inspectOld(attempt.old).catch(()=>'unknown' as const);
        guard();
        if(stage.signal==='unsubmitted'&&(state!=='alive'||this.now()>=attempt.stopDeadline)){
          observeAgain();return result('stale');
        }
        if(state==='alive'&&this.now()>=attempt.stopDeadline){
          const decision={...attempt.decision,autoEligible:false,
            facts:decisionFacts({kind:'available',old:attempt.old,profile:attempt.profile,work:attempt.decision.work},false)};
          commit({phase:'held',code:'codex_recycle_stop_deadline',reason:deadlineReason[state],basis:{old:attempt.old,profile:attempt.profile,decision},retryPending:true});return result();
        }
        if(state!=='dead'){
          if(state!=='alive'||stage.signal!=='unsubmitted'){
            hold('codex_recycle_old_unknown','原进程尚未核验退出，已保留原代次及消息。',stage);return result();
          }
          const sampled=await reobserve();
          const fresh=sampled.kind==='available'?withProgress(sampled,attempt,this.now()):sampled;

          const gate=attempt.decision.autoEligible;
          const latestFacts=fresh.kind==='available'?decisionFacts(fresh,gate):undefined;
          const acceptedBasis=attempt.acceptance?{old:attempt.old,profile:attempt.profile,decision:attempt.decision,acceptance:attempt.acceptance}:undefined;
          if(deferCensus(fresh,acceptedBasis,gate))return result(acceptance?'stale':'current');
          if(fresh.kind==='held'&&isCodexRecycleTransientObservation(fresh.code)){
            postponeObservation(fresh.reason,acceptedBasis);return result();
          }
          if(lapseIfOverdue(acceptedBasis))return result();
          if(acceptedBasis&&latestFacts!==undefined&&latestFacts!==attempt.decision.facts){
            if(gap?.censusSince!==undefined)forgetApproval();
            else observeAgain(acceptedBasis,latestFacts);
            return result();
          }
          if(fresh.kind!=='available'||latestFacts!==attempt.decision.facts){
            throw new BridgeError('codex_recycle_work_changed','发出停止请求前，原会话的工作或归属证据已改变。');
          }
          const previous=attempt.decision.work,work=pinRecycleHolders(previous,fresh.work);

          if((['unattested','detached'] as const).some(kind=>work[kind]?.length!==previous[kind]?.length||
            work[kind]?.some((holder,i)=>{
              const prior=previous[kind]?.[i];
              return holder.inContainer!==prior?.inContainer||holder.session!==prior?.session||!sameMcpGroup(holder.mcpGroup,prior?.mcpGroup);
            }))){
            stage={...stage,attempt:{...attempt,decision:{...attempt.decision,work}}};
            commit(stage,undefined,gap);
          }else if(operation?.phase==='held')commit(stage,undefined,gap);
          let stopping=stage;
          const authorize=()=>{
            guard();
            if(stopping.signal==='unsubmitted'&&lapseIfOverdue(acceptedBasis))
              throw new BridgeError('codex_recycle_approval_lapsed','回收确认已经过期，未发出停止信号。');
            if(trigger==='loaded_unleased'&&!ports.ledger().held.length)
              throw new BridgeError('codex_recycle_work_changed','停止前的原消息已不再等待，未停止已加载的会话。');
          };
          await ports.stop(attempt.old,attempt.stopDeadline,authorize,()=>{
            authorize();
            if(stopping.signal==='possibly_submitted')return;

            stopping={...stopping,signal:'possibly_submitted',attempt:{...stopping.attempt,interruptScope:ports.interruptScope?.()}};
            commit(stopping,()=>this.recovery.recordRecycle(incident.peerId,this.now()));
          },!!attempt.acceptance&&busy(attempt.decision.work));
          guard();
          stage=stopping;
        }
        stage={phase:'stopped',attempt:stage.attempt,
          ...(stage.signal==='possibly_submitted'?{drainUntil:Math.min(stage.attempt.stopDeadline,this.now()+ownedDrainMs)}:{})};commit(stage);
      }
      if(stage.phase==='stopped'){
        const {attempt}=stage;
        try{await ports.retireOld(attempt.old,guard,attempt.decision.work,stage.drainUntil);guard();}
        catch(error){fail(error,stage);return result();}
        let launch:CodexRecycleLaunch;
        try{launch=await ports.prepareLaunch(attempt.profile);guard();}
        catch(error){
          if(error instanceof BridgeError&&['incident_changed','codex_recycle_authority_lost'].includes(error.code)){fail(error,stage);return result();}
          guard();commit({phase:'handback',attempt});return result('natural');
        }
        stage={phase:'launch_requested',attempt,launch};commit(stage);
      }
      if(stage.phase==='launch_requested'){
        const {attempt,launch}=stage;
        guard();let state=await ports.inspectLaunch(launch);guard();
        if(state.kind==='unstarted'){
          if(operation?.phase==='held')commit(stage);
          try{await ports.launch(launch,guard,attempt.profile);guard();state=await ports.inspectLaunch(launch);guard();}
          catch(error){fail(error,stage);return result();}
        }
        if(state.kind==='absent'){
          commit({phase:'handback',attempt,retiredRuntimeId:launch.runtimeId});return result('natural');
        }
        if(state.kind!=='matched'){
          hold('codex_recycle_launch_unknown','替代进程的启动结果未确认，正在核对原启动记录。',stage);
          return result();
        }
        if(state.fresh.runtimeId!==launch.runtimeId||state.fresh.pid===attempt.old.pid&&state.fresh.procStart===attempt.old.procStart)
          throw new BridgeError('runtime_changed','替代进程代次与本次启动记录不符，未恢复。');
        stage={phase:'verifying',attempt,launch,fresh:state.fresh,resumeSubmitted:false};commit(stage);
      }
      if(stage.phase==='verifying'){
        let verifying=stage;

        if(resumingVerification){
          const latest=await ports.inspectLaunch(verifying.launch,verifying.fresh);guard();
          if(latest.kind==='absent'){
            commit({phase:'handback',attempt:verifying.attempt,retiredRuntimeId:verifying.fresh.runtimeId});return result('natural');
          }
          if(latest.kind!=='matched'||!sameCodexRecycleGeneration(latest.fresh,verifying.fresh)){
            hold('codex_recycle_verify_unknown','正在核对替代后台原代次，未重复恢复。',verifying);return result();
          }
        }
        const markSubmitted=()=>{
          guard();
          if(verifying.resumeSubmitted)throw new BridgeError('codex_recycle_verify_unknown','恢复请求已提交过，先核对原结果。');
          verifying={...verifying,resumeSubmitted:true};
          commit(verifying);
        };
        try{
          guard();await ports.verify(verifying.fresh,verifying.attempt.profile,{resumeSubmitted:verifying.resumeSubmitted,markSubmitted,guard,
            uncertainSince:verifying.attempt.ledger.uncertainSince});guard();
          commit({phase:'ready',attempt:verifying.attempt,fresh:verifying.fresh,finalized:false},current=>ports.admit?.(current,verifying.fresh));
        }catch(error){
          if(error instanceof BridgeError&&error.code==='codex_recycle_ack_missing'&&ports.prepareUnsubscribed&&ports.admitUnsubscribed){
            try{
              await ports.prepareUnsubscribed(verifying.fresh,verifying.attempt.profile);guard();
              commit({phase:'handback',attempt:verifying.attempt,fresh:verifying.fresh},ports.admitUnsubscribed);
              return result('natural');
            }catch(unverified){fail(unverified,verifying);return result();}
          }
          fail(error,verifying);return result();
        }
        finish();
      }
      return result();
    }catch(error){
      if(error instanceof BridgeError&&error.code==='codex_recycle_approval_lapsed')return result();
      if(error instanceof BridgeError&&error.code==='codex_recycle_authority_lost'){
        const loss=(error as BridgeError&{loss?:AuthorityLoss}).loss;
        this.recovery.revokeRecycle(incident,loss?()=>ports.authorityLost?.(incident,loss):undefined);
        incident=this.recovery.get(incident.peerId)!;return result('stale');
      }
      const latest=this.recovery.get(incident.peerId);
      if(latest?.detached||latest?.state==='closed'||latest?.id!==incident.id){incident=latest??incident;return result('stale');}
      const stopping=operation?.phase==='stop_requested'?operation:operation?.phase==='held'&&operation.paused?.phase==='stop_requested'?operation.paused:undefined;
      if(stopping?.signal==='unsubmitted'){
        try{observeAgain();}catch(changed){if(!(changed instanceof BridgeError)||changed.code!=='incident_changed')throw changed;}
        return result('stale');
      }
      if(stopping&&error instanceof BridgeError&&['incident_changed','codex_recycle_work_changed','foreground_active','session_changed','codex_recycle_owner_unverified'].includes(error.code)){
        try{
          fail(error,stopping);
        }catch(changed){if(!(changed instanceof BridgeError)||changed.code!=='incident_changed')throw changed;return result('stale');}
        return result();
      }
      if(error instanceof BridgeError&&error.code==='incident_changed'){
        try{
          if((error as BridgeError&{suspend?:SuspendReason}).suspend==='partner_changed'&&operation&&'basis' in operation&&operation.basis?.acceptance)
            forgetApproval();
          else if(operation?.phase==='launch_requested')fail(error,operation);
          else if(operation?.phase==='preflight'){

            observeAgain();
          }
        }catch(changed){if(!(changed instanceof BridgeError)||changed.code!=='incident_changed')throw changed;}
        return result('stale');
      }
      if(operation?.phase==='ready'||operation?.phase==='handback')throw error;
      const paused=operation&&'attempt' in operation?operation:operation?.phase==='held'?operation.paused:undefined;
      fail(error,paused);return result();
    }
  }
}
