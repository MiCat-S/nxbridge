import {managedRuntimes,managedRuntimeState} from '../../hosts/managed-runtimes.js';
import {nativeOwnership,nativeOwnershipRecords} from '../../process/owned-native.js';
import {ownedProcesses,ownedRecordState,predatesLinuxBoot} from '../../process/owned-processes.js';
import {claudeChild} from '../../hosts/claude/claude-child.js';
import type {Peer,Endpoint} from '../../types.js';
import {ownedProcessState,type OwnedIdentity,type ProcessState} from '../../process/process-stop.js';
import type {RetirementRecord} from '../../storage/process-retirements.js';
import type {StatusProblem} from '../../integration/room-copy.js';
import {liveRetirementPids,type RetirementObservation} from '../../shared/status-visibility.js';
import type {Store} from '../../storage/store.js';
import type {Takeover} from './takeover.js';
import {originalHolders} from './takeover-custody.js';

export const RETIREMENT_RECHECK_MS=10*60000;


export function canQueueRetirement(store:Store,peer:Peer):boolean{
  if(peer.host==='agy'||store.cooperationFor(peer.id))return false;
  if(peer.owner==='nxbridge')return true;
  const lease=store.setting<Takeover>('takeover:'+peer.id);
  return !!lease?.adopted&&lease.peerId===peer.id&&originalHolders(store,lease,peer);
}


export function recoverRetirementWait(record:RetirementRecord):RetirementRecord{
  if(record.code!=='foreground_active'||record.error!=='接管窗口仍存活，未回收后台。'||record.attempts<1)return record;
  const {code,error,recheckAt,...rest}=record,attempts=record.attempts-1;
  return attempts>=3?{...rest,attempts,nextAt:Number.MAX_SAFE_INTEGER,recheckAt}:{...rest,attempts,nextAt:0};
}


export async function retirementExited(home:string,peer:Peer,endpoint?:Endpoint):Promise<boolean>{
  const owned=ownedProcesses(home).records,records=owned.filter(record=>record.peerId===peer.id);
  if((await Promise.all(records.map(ownedRecordState))).some(state=>state!=='dead'))return false;
  if(peer.host==='codex'){
    const runtimes=managedRuntimes(home).filter(({value})=>value.peerId===peer.id);
    if(runtimes.length)return (await Promise.all(runtimes.map(({value})=>managedRuntimeState(home,value,owned)))).every(state=>state==='dead');

    if(!peer.sessionId)return true;
    const native=endpoint?.native??endpoint;
    return !!(native?.pid&&native.procStart&&await ownedProcessState({pid:native.pid,startedAt:native.procStart,generationFormat:native.generationFormat})==='dead');
  }
  const binding=nativeOwnership(home,peer.id,{includePreviousBoot:true}),child=claudeChild(home,peer.id);
  if(binding?.releasedToUser||child?.foreground||child?.phase==='user'||child?.phase==='handoff')return false;
  const identities=[child?.worker,child?.wrapper,child?.native,predatesLinuxBoot(binding?.bootId)?undefined:binding?.native];
  for(const identity of identities)if(identity&&await ownedProcessState(identity)!=='dead')return false;
  return !!(child||binding||records.length);
}

export function retirementStatus(peerId:string,value:RetirementRecord){
  const {claudeNative,takeoverSessionId,...status}=value,exhausted=value.nextAt===Number.MAX_SAFE_INTEGER;
  return{peerId,...status,exhausted,
    ...(exhausted&&value.code!=='creation_evidence_missing'?{action:'nxbridge retire --member '+peerId}:{})};
}

export function retirementProblem(row:ReturnType<typeof retirementStatus>&RetirementObservation):StatusProblem{
  const base={member_id:row.peerId,owner:'auto' as const,code:'retirements'};
  if(!row.exhausted||row.state!=='alive'&&row.state!=='unknown')return{...base,quiet:true,
    zh:'后台回收仍待核验，已保留记录，无需操作。',en:'Background cleanup is pending verification. Records kept. No action needed.'};
  const pids=liveRetirementPids(row);
  return{...base,
    zh:(pids.length?'后台进程仍在运行（PID '+pids.join('、')+'）。':'后台进程或启动结果仍无法核验。')+
      '已保留记录，继续自动核验。'+(row.action?'需要立即复核时，可运行 '+row.action+'。':''),
    en:(pids.length?'Background process still running (PID '+pids.join(', ')+'). ':'Process or launch outcome unverified. ')+
      'Records kept for automatic rechecks.'+(row.action?' For an immediate recheck, optionally run '+row.action+'.':'')};
}

export async function retirementViews(home:string,pending:Record<string,RetirementRecord>,inspect:(identity:OwnedIdentity)=>Promise<ProcessState>=ownedProcessState){
  const runtimes=managedRuntimes(home),nativeNotes=new Map<string,string>(),bindings=nativeOwnershipRecords(home,(peerId,note)=>nativeNotes.set(peerId,note)),owned=ownedProcesses(home),records=new Map(Object.entries(pending));

  for(const peerId of nativeNotes.keys())if(!records.has(peerId))records.set(peerId,{attempts:0,nextAt:0});
  return Promise.all([...records].map(async([peerId,{error,...value}])=>{
    const identities=new Map<string,OwnedIdentity>();let unsettled=false;
    const add=(pid:number|undefined,startedAt:string|undefined)=>{if(pid&&startedAt)identities.set(pid+':'+startedAt,{pid,startedAt});else if(pid)unsettled=true;};
    for(const {value:runtime}of runtimes.filter(record=>record.value.peerId===peerId)){
      add(runtime.pid,runtime.procStart);add(runtime.wrapperPid,runtime.wrapperProcStart);
      if(!runtime.launchSettled&&!runtime.pid)unsettled=true;
      for(const record of owned.records.filter(record=>record.proof.launchId===runtime.id))add(record.identity.pid,record.identity.startedAt);
    }
    for(const binding of bindings.filter(binding=>binding.peerId===peerId)){
      add(binding.native?.pid,binding.native?.startedAt);if(binding.phase==='intent')unsettled=true;
    }
    for(const record of owned.records.filter(record=>record.peerId===peerId))add(record.identity.pid,record.identity.startedAt);
    const processes=await Promise.all([...identities.values()].map(async identity=>({...identity,state:await inspect(identity)})));
    const note=nativeNotes.get(peerId),state=processes.some(process=>process.state==='alive')?'alive':note||owned.notes.length||processes.some(process=>process.state==='unknown')?'unknown':!processes.length?'record-only':unsettled?'unknown':'dead';
    const currentReason=value.claudeNative&&!value.claudeNative.settled?
      '仍需核对 Claude 原生后台预约；已登记的进程退出不代表该预约已停止。':
      {alive:'记录的进程代次仍存活；回收时会重新核验独占归属。',dead:'记录的进程代次均已退出，仍需核验关联容器和启动记录。','record-only':'仅剩未结算记录；没有已登记的可核验进程，不代表未知启动已经退出。',unknown:'当前进程或启动结果无法核验；保留记录，未执行停止。'}[state];
    return{...retirementStatus(peerId,value),state,currentReason,processes,...(note?{notes:[note]}:{}),...(error?{lastFailure:error}:{})};
  }));
}
