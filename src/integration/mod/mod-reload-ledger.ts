import {randomUUID} from 'node:crypto';
import {BridgeError} from '../../shared/errors.js';
import {MOD_HEARTBEAT_MS,type ModObservation} from '../../storage/mod-observation.js';
import type {Endpoint} from '../../types.js';

export const MOD_RELOAD_STABLE_MS=20_000;
export const MOD_RELOAD_SETTLE_MS=120_000;
export const MOD_RELOAD_UNKNOWN_LIMIT=3;
export const RELOAD_RESULTS=['deferred','force_required','unavailable','executed','unknown','auto_refused','manual_required'] as const;
export function returningReload(update?:{kind?:string;lease_id?:string}){
  return !!update?.lease_id&&(update.kind==='returned'||RELOAD_RESULTS.some(kind=>kind===update.kind));
}
export const RELOAD_TRIGGERS=['turn','status'] as const;
export const RELOAD_BLOCKERS=['subagent','teammate','workflow','unknown'] as const;
export type ReloadBlocker=typeof RELOAD_BLOCKERS[number];
type ReloadTrigger=typeof RELOAD_TRIGGERS[number];
type ReloadResultKind=typeof RELOAD_RESULTS[number];
type ReloadResult={kind:ReloadResultKind;completed_at:number;lease_id?:string;text?:string;trigger?:ReloadTrigger;blocker?:ReloadBlocker};
export type ReloadUpdate={kind:'waiting'}|{kind:'blocked';completed_at:number;blocker:ReloadBlocker}
  |{kind:'reserve';completed_at:number;lease_protocol?:1}
  |{kind:'invoke';completed_at:number;lease_id:string}|{kind:'returned';completed_at:number;lease_id:string}|ReloadResult;
export interface ModReloadEvidence {
  scope:string;since:number;continuousSince?:number;seenAt?:number;previousUntil?:number;legacyOnly?:boolean;
  manualReload?:boolean;
}
export interface ReloadAction {
  kind:'reload_plugins';targetRevision:string;attemptId:string;outcomes:true;leaseProtocol?:1;
  completedAfter?:number;force?:true;retryTrigger?:ReloadTrigger;
}
export type ReloadSource=Pick<Endpoint,'epoch'|'bindingEpoch'|'generationFormat'>&{pid:number;procStart:string;sessionId?:string};
export interface ReloadCommand {
  attemptId:string;targetRevision:string;completedAt:number;leaseId:string;at:number;source?:ReloadSource;legacy?:true;
}
interface ReloadPhase {
  kind:'reserved'|ReloadResultKind;completedAt:number;at:number;force?:true;text?:string;unknowns?:number;
  retryTrigger?:ReloadTrigger;policy?:true;leaseId?:string;leaseProtocol?:1;source?:ReloadSource;invoked?:true;
}
interface ReloadBlock {kind:ReloadBlocker;completedAt:number;turns:number;cleared?:true}
interface ReloadEligibility {
  turnId?:string;firstCleanAt?:number;elapsed:number;openAt?:number;
}
export interface ModReloadRecord {
  targetRevision:string;attemptId:string;offeredAt?:number;scope?:string;attemptedAt?:number;
  progress?:{kind:'waiting'}|ReloadPhase;blocked?:ReloadBlock;command?:ReloadCommand;eligibility?:ReloadEligibility;
}
export interface SettingStore {setting<T>(key:string):T|undefined;setSetting(key:string,value:unknown):void}
const key=(peerId:string)=>'modReload:'+peerId;
const stale=()=>new BridgeError('reload_attempt_stale','自动重新加载的记录已过期。');
export const unconfirmedLimit=(progress:ModReloadRecord['progress'])=>progress?.kind==='unknown'&&(progress.unknowns??0)>=MOD_RELOAD_UNKNOWN_LIMIT;
const terminal=(progress:ModReloadRecord['progress'])=>progress?.kind==='executed'||progress?.kind==='unavailable'||unconfirmedLimit(progress);
export const occupied=(record?:ModReloadRecord)=>!!record?.command||record?.progress?.kind==='reserved';


export const holdsInbox=(record?:ModReloadRecord)=>!!record?.command||record?.progress?.kind==='reserved'&&
  (!record.progress.invoked||!record.progress.source);

export function tracksReload(record:ModReloadRecord){
  return record.offeredAt!==undefined&&record.attemptedAt===undefined&&!terminal(record.progress);
}

export function eligibleElapsed(clock:ReloadEligibility,now:number,evidence:Pick<ModReloadEvidence,'seenAt'|'continuousSince'|'previousUntil'>){
  if(clock.firstCleanAt===undefined||clock.openAt===undefined)return clock.elapsed;
  const end=Math.min(now,(evidence.seenAt??now)+MOD_HEARTBEAT_MS);

  const from=evidence.continuousSince;
  if(from!==undefined&&clock.openAt<from&&evidence.previousUntil!==undefined)
    return clock.elapsed+Math.max(0,Math.min(end,evidence.previousUntil)-clock.openAt)+Math.max(0,end-from);
  return clock.elapsed+Math.max(0,end-clock.openAt);
}

export interface CleanTurn {turnId:string;completedAt:number}

export function observeReloadEligibility(store:SettingStore,id:string,raw:ModReloadRecord,now:number,
  evidence:ModReloadEvidence,availableAt:number|undefined,busy:boolean,completion?:CleanTurn){

  const record=project(raw,now);
  if(!tracksReload(record))return false;
  const prior=record.eligibility,phase=record.progress;
  if(record.command||record.blocked&&!record.blocked.cleared||now>=(evidence.seenAt??now)+MOD_HEARTBEAT_MS)
    availableAt=undefined;
  else if(availableAt!==undefined&&phase?.kind==='reserved')availableAt=(phase.unknowns??0)+1>=MOD_RELOAD_UNKNOWN_LIMIT?
    undefined:Math.max(availableAt,phase.at+MOD_RELOAD_SETTLE_MS);

  const previous=prior?prior.openAt:record.offeredAt;
  let openAt=availableAt===undefined?undefined:Math.max(availableAt,evidence.continuousSince??0,
    previous===undefined||previous>now?now:previous);
  let firstCleanAt=prior?.firstCleanAt,turnId=prior?.turnId;
  if(firstCleanAt===undefined&&completion&&completion.turnId!==turnId){
    turnId=completion.turnId;
    if(!busy&&openAt!==undefined&&completion.completedAt>record.offeredAt!&&
      completion.completedAt>=openAt&&completion.completedAt<=now)firstCleanAt=openAt=now;
  }

  if(firstCleanAt!==undefined&&busy)openAt=undefined;
  if(openAt===previous&&turnId===prior?.turnId&&firstCleanAt===prior?.firstCleanAt)return true;
  const elapsed=prior?eligibleElapsed(prior,Math.min(now,openAt??now),evidence):0;
  store.setSetting(key(id),{...raw,eligibility:{turnId,firstCleanAt,elapsed,openAt}});
  return true;
}


export function holdReloadClock(store:SettingStore,id:string,now:number,until:number){
  const record=store.setting<ModReloadRecord>(key(id));
  if(!record||!tracksReload(record))return;
  const prior=record.eligibility,openAt=prior?prior.openAt:record.offeredAt;
  if(openAt===undefined||openAt>=until)return;
  const observation=store.setting<ModObservation>('integration:'+id);
  const elapsed=prior?eligibleElapsed(prior,now,{seenAt:observation?.modSeenAt,
    continuousSince:observation?.modContinuousSince,previousUntil:observation?.modPreviousUntil}):0;
  store.setSetting(key(id),{...record,eligibility:{...prior,elapsed,openAt:until}});
}


function reloadBlock(previous:ReloadBlock|undefined,kind:ReloadBlocker,completedAt:number):ReloadBlock{
  if(previous&&completedAt===previous.completedAt)return previous.cleared?{kind,completedAt,turns:previous.turns}:previous;
  return{kind,completedAt,turns:(previous?.turns??0)+1};
}
const clearBlock=(previous?:ReloadBlock):ReloadBlock|undefined=>previous&&!previous.cleared?{...previous,cleared:true}:previous;


function originalSource(scope?:string):ReloadSource|undefined{
  if(!scope)return;
  try{
    const [window]=JSON.parse(scope);
    const [sessionId,bindingEpoch,epoch,pid,procStart]=JSON.parse(window);
    if(typeof sessionId==='string'&&(bindingEpoch==null||typeof bindingEpoch==='string')&&typeof epoch==='string'&&
      Number.isSafeInteger(pid)&&pid>0&&typeof procStart==='string'&&procStart)return{sessionId,bindingEpoch,epoch,pid,procStart};
  }catch{                            }
}
function sameSource(expected:ReloadSource,actual:ReloadSource){
  return expected.pid===actual.pid&&expected.procStart===actual.procStart&&expected.epoch===actual.epoch&&
    expected.bindingEpoch===actual.bindingEpoch&&(!expected.sessionId||expected.sessionId===actual.sessionId);
}
function commandFor(record:ModReloadRecord,phase:ReloadPhase,at:number):ReloadCommand{
  return{attemptId:record.attemptId,targetRevision:record.targetRevision,completedAt:phase.completedAt,
    leaseId:phase.leaseId!,at,source:phase.source,...(phase.leaseProtocol?{}:{legacy:true})};
}



function project(record:ModReloadRecord,now:number):ModReloadRecord{
  let phase=record.progress;
  if(phase?.kind!=='reserved')return record;
  if(!phase.leaseId){
    phase={...phase,leaseId:record.attemptId,invoked:true,source:originalSource(record.scope),
      unknowns:Math.max(0,(phase.unknowns??1)-1)};

    record={...record,progress:phase,blocked:clearBlock(record.blocked),command:phase.source?commandFor(record,phase,phase.at):undefined};
  }
  const expiresAt=phase.at+MOD_RELOAD_SETTLE_MS;
  if(now<expiresAt)return record;
  return{...record,progress:{...phase,kind:'unknown',at:expiresAt,unknowns:(phase.unknowns??0)+1}};
}


export function reloadRecord(store:SettingStore,id:string,now:number):ModReloadRecord|undefined{
  const record=store.setting<ModReloadRecord>(key(id));
  return record&&project(record,now);
}
export function expireReload(store:SettingStore,id:string,now=Date.now()):void{
  const raw=store.setting<ModReloadRecord>(key(id));
  if(!raw)return;
  const record=project(raw,now);
  if(record!==raw)store.setSetting(key(id),record);
}

export function reconcileReload(store:SettingStore,id:string,evidence:ModReloadEvidence|undefined,targetRevision:string,now=Date.now()):void{
  const raw=store.setting<ModReloadRecord>(key(id));
  if(!raw)return;
  const record=project(raw,now);
  if(!occupied(record)&&(!evidence||record.scope!==evidence.scope||record.targetRevision!==targetRevision))store.setSetting(key(id),null);
  else if(record!==raw)store.setSetting(key(id),record);
}
export function reloadBlocked(store:SettingStore,id:string,now=Date.now()):boolean{
  return occupied(reloadRecord(store,id,now));
}
export function reloadCommand(store:SettingStore,id:string):ReloadCommand|undefined{
  return reloadRecord(store,id,Date.now())?.command;
}
export function reloadCommandPending(store:SettingStore,id:string,now=Date.now()):ReloadCommand|undefined{
  const record=reloadRecord(store,id,now);
  if(record?.progress?.kind!=='reserved')return record?.command;
}


export function clearReloadCommand(store:SettingStore,id:string,expected:ReloadCommand,now=Date.now()):boolean{
  const record=reloadRecord(store,id,now),command=record?.command;
  if(!record||!command||command.leaseId!==expected.leaseId||command.at!==expected.at||command.completedAt!==expected.completedAt||
    command.attemptId!==expected.attemptId||command.targetRevision!==expected.targetRevision||
    command.source&&(!expected.source||!sameSource(command.source,expected.source)))return false;
  store.setSetting(key(id),{...record,command:undefined});
  return true;
}


export function modReloadNeedsRecovery(store:SettingStore,id:string,evidence:ModReloadEvidence|undefined,targetRevision:string,now=Date.now()):boolean{
  if(!evidence||now-evidence.since<MOD_RELOAD_STABLE_MS)return false;
  const record=reloadRecord(store,id,now);
  if(occupied(record))return false;
  const current=record?.scope===evidence.scope&&record.targetRevision===targetRevision?record:undefined;
  const progress=current?.progress;
  if(progress?.kind==='unavailable'||unconfirmedLimit(progress))return true;
  const since=progress&&progress.kind!=='waiting'?progress.at:current?.attemptedAt??evidence.since;
  return now-since>=MOD_RELOAD_SETTLE_MS;
}


export function reloadAction(store:SettingStore,peerId:string,evidence:ModReloadEvidence|undefined,targetRevision:string,now=Date.now()):ReloadAction|undefined{
  if(!evidence||evidence.legacyOnly||now-evidence.since<MOD_RELOAD_STABLE_MS)return;
  let record=reloadRecord(store,peerId,now);
  if(occupied(record))return;
  if(!record?.attemptId||record.targetRevision!==targetRevision||record.scope!==evidence.scope){
    record={targetRevision,attemptId:randomUUID(),offeredAt:now,scope:evidence.scope};
    store.setSetting(key(peerId),record);
  }
  const progress=record.progress;
  if(record.attemptedAt!==undefined||terminal(progress))return;
  if(record.offeredAt===undefined){
    record={...record,attemptId:randomUUID(),offeredAt:now};
    store.setSetting(key(peerId),record);
  }
  return{kind:'reload_plugins',targetRevision,attemptId:record.attemptId,outcomes:true,leaseProtocol:1,
    ...(progress&&progress.kind!=='waiting'?{completedAfter:progress.completedAt,...(progress.force?{force:true}:{}),
      ...(progress.retryTrigger?{retryTrigger:progress.retryTrigger}:{})}:{})};
}

function settle(record:ModReloadRecord,phase:ReloadPhase,update:ReloadResult,now:number):ModReloadRecord{
  if(update.kind==='auto_refused'&&!update.trigger)throw stale();
  const policy=update.kind==='manual_required'||update.kind==='auto_refused'&&!!phase.retryTrigger;
  const retryTrigger=update.kind==='auto_refused'&&!policy?(update.trigger==='turn'?'status':'turn'):phase.retryTrigger;
  const blocked=update.kind==='deferred'&&update.blocker?reloadBlock(record.blocked,update.blocker,phase.completedAt):record.blocked;
  return{...record,blocked,command:undefined,progress:{...phase,kind:policy?'unavailable':update.kind,at:now,
    unknowns:update.kind==='unknown'?(phase.unknowns??0)+1:0,retryTrigger,
    ...(update.kind==='force_required'?{force:true}:{}),...(update.text?{text:update.text}:{}),...(policy?{policy:true}:{})}};
}


export function recordReloadAttempt(store:SettingStore,peerId:string,attemptId:string,targetRevision:string,
  evidence:ModReloadEvidence|undefined,now=Date.now(),update?:ReloadUpdate,source?:ReloadSource
):{recorded:boolean;leaseId?:string;expiresAt?:number}{
  const record=reloadRecord(store,peerId,now);
  if(!record||record.attemptId!==attemptId||record.targetRevision!==targetRevision||record.attemptedAt!==undefined)throw stale();
  const save=(value:ModReloadRecord)=>store.setSetting(key(peerId),value);
  const current=evidence&&record.scope===evidence.scope;
  const previous=record.progress,phase=previous&&previous.kind!=='waiting'?previous:undefined;
  if(!update||update.kind==='waiting'||update.kind==='blocked'||update.kind==='reserve'){
    if(!current||record.offeredAt===undefined||evidence.legacyOnly||occupied(record)||terminal(previous))throw stale();
    if(!update){
      if(previous)throw stale();
      save({...record,attemptedAt:now});
    }else if(update.kind==='waiting'){
      if(!previous)save({...record,progress:{kind:'waiting'}});
    }else{
      const completedAt=update.completed_at;
      if(phase&&completedAt<=phase.completedAt||record.blocked&&completedAt<record.blocked.completedAt)throw stale();
      if(update.kind==='blocked'){
        const blocked=reloadBlock(record.blocked,update.blocker,completedAt);
        if(blocked!==record.blocked)save({...record,progress:previous??{kind:'waiting'},blocked});
      }else{
        const leaseId=randomUUID(),leaseProtocol=update.lease_protocol;
        const progress:ReloadPhase={kind:'reserved',completedAt,at:now,leaseId,leaseProtocol,source,
          unknowns:phase?.unknowns??0,force:phase?.force,retryTrigger:phase?.retryTrigger,...(leaseProtocol?{}:{invoked:true})};
        save({...record,progress,blocked:clearBlock(record.blocked),command:leaseProtocol?undefined:commandFor(record,progress,now)});
        if(leaseProtocol)return{recorded:true,leaseId,expiresAt:now+MOD_RELOAD_SETTLE_MS};
      }
    }
    return{recorded:true};
  }



  if(!phase||phase.completedAt!==update.completed_at||(phase.leaseProtocol||update.kind==='returned'?phase.leaseId:undefined)!==update.lease_id)throw stale();
  const authorized=phase.source?source&&sameSource(phase.source,source):current;
  if(!authorized)throw stale();
  if(update.kind==='invoke'){
    if(!current||record.offeredAt===undefined||evidence.legacyOnly||phase.kind!=='reserved'||phase.invoked||record.command)throw stale();
    save({...record,progress:{...phase,invoked:true},command:commandFor(record,phase,now)});
  }else if(update.kind==='returned'){
    if(!phase.invoked)throw stale();
    if(record.command)save({...record,command:undefined});
  }else if(phase.kind==='reserved'){
    if(!phase.invoked&&update.kind!=='deferred')throw stale();
    save(settle(record,phase,update,now));
  }else if(record.command){

    save({...record,command:undefined});
  }else if(phase.kind!==update.kind&&!(phase.policy&&(update.kind==='manual_required'||update.kind==='auto_refused')))throw stale();
  return{recorded:true};
}
