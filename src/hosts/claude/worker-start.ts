import type {ClaudeChildRecord} from './claude-child.js';
import {isDeepStrictEqual} from 'node:util';
import {childGeneration,withClaudeChildWrite} from './claude-handoff.js';
import {sameLiteralPath} from '../launch-profiles.js';
import {isCurrentLinuxBoot,ownedContainerComplete,ownedProcessById,ownedProcesses,ownedRecordMatchesGeneration,ownedRecordState,
  type OwnedProcessRecord} from '../../process/owned-processes.js';
import {ownedProcessState,stopOwnedProcess} from '../../process/process-stop.js';
import {readLinuxProcess} from '../../process/posix/posix-process.js';
import {linuxProcessAgeMs} from '../../process/process-wall-time.js';
import {hookClockMs} from '../../shared/time-budget.js';
import {BridgeError} from '../../shared/errors.js';


export type WorkerStart={stage:'reserved'|'newHold'}|{stage:'released'|'bound'|'hostPossible';recordId:string}|
  {stage:'revoking';recordId:string;signal?:'termCommitted'|'termPending'|'killCommitted';termAt?:number};
export type WorkerAuthority=(expected:ClaudeChildRecord)=>boolean;
export function pendingWorker(record?:ClaudeChildRecord){
  const since=record?.launchStartedAt??record?.updatedAt;
  return Object.assign(new BridgeError('claude_child_pending','上次后台 Claude 的启动结果尚未核验，保留原启动记录，不会重复启动。'),
    Number.isFinite(since)?{claudeWaitSince:since}:{});
}


export class WorkerRetirementWait extends BridgeError {
  constructor(readonly retryInMs:number){super('claude_child_pending','正在等待后台 Claude 的 worker 启动或退出。');}
}

export function workerStartProof(home:string,record:ClaudeChildRecord,onTransfer?:()=>void):OwnedProcessRecord|undefined{
  if(!record.launchId||!isCurrentLinuxBoot(record.bootId)||!record.configHome)return;
  const gate=record.workerStart;
  let proof:OwnedProcessRecord|undefined;
  if(gate){
    if(!('recordId' in gate)||!record.worker)return;
    proof=ownedProcessById(home,gate.recordId);
    if(!proof||!ownedRecordMatchesGeneration(proof,record.worker))return;
  }else{

    const {records,notes}=ownedProcesses(home);
    const owners=records.filter(item=>item.proof.launchId===record.launchId);
    if(notes.length||owners.length!==1)return;
    proof=owners[0];
  }
  if(proof?.releasedToUser||proof?.native){onTransfer?.();return;}
  if(proof?.role==='claude-worker'&&proof.proof.kind==='spawn'&&proof.proof.launchId===record.launchId&&
    proof.peerId===record.peerId&&proof.sessionId===record.sessionId&&proof.configHome&&
    sameLiteralPath(record.configHome,proof.configHome)&&proof.bootId===record.bootId&&
    proof.posixGroup&&proof.completionFile)return proof;
}


function exactLeader(proof:OwnedProcessRecord){
  if(ownedContainerComplete(proof))return false;
  const {pid,startedAt}=proof.identity;
  try{
    const live=readLinuxProcess(pid,false);
    return live?.startedAt===startedAt&&live.session===pid&&live.group===pid&&!['Z','X'].includes(live.state??'');
  }catch{return false;}
}

interface StartAccess{
  read:()=>ClaudeChildRecord|undefined;
  write:(next:ClaudeChildRecord)=>void;
  current:WorkerAuthority;
  authorizeStop?:WorkerAuthority;
}


export async function inspectWorkerStart(home:string,record:ClaudeChildRecord,access:StartAccess){
  const gate=record.workerStart;
  if(process.platform!=='linux'||record.phase!=='starting'||!isCurrentLinuxBoot(record.bootId)||!record.launchId||
    record.foreground||record.handoffId||record.native||record.wrapper||record.registration||
    gate?.stage==='hostPossible'||gate?.stage==='newHold'||!gate&&record.worker||!access.current(record))return;
  const reserved=gate?.stage==='reserved',proof=reserved?undefined:workerStartProof(home,record);
  if(!reserved&&!proof)return;
  let withdrawn=false;
  const guarded=(expected:ClaudeChildRecord,live:boolean)=>{
    if(withdrawn)return false;
    if(!access.current(expected)||live&&!access.authorizeStop?.(expected)){withdrawn=true;return false;}
    const actual=access.read();
    if(actual?.registration||childGeneration(actual)!==childGeneration(expected)){withdrawn=true;return false;}
    if(!proof)return !live;

    return isDeepStrictEqual(workerStartProof(home,expected,()=>{withdrawn=true;}),proof)&&(!live||exactLeader(proof));
  };
  const update=(expected:ClaudeChildRecord,next:ClaudeChildRecord,live=true)=>{
    let consumed=false;
    return()=>{
      if(consumed)return;
      consumed=true;
      return withClaudeChildWrite(home,()=>{
        if(!guarded(expected,live))return;
        access.write(next);return next;
      });
    };
  };
  const status=proof&&await ownedProcessState(proof.identity);
  if(reserved||proof&&status==='dead'&&await ownedRecordState(proof)==='dead'){
    return{kind:'failed' as const,commit:update(record,{...record,phase:'failed',workerStart:undefined,
      hostUnsubmitted:true,updatedAt:Date.now(),error:reserved?'启动预约在放行前中止。':'后台 Claude 的 worker 已在启动宿主前退出。'},false)};
  }
  if(!proof||!gate||status!=='alive'||!access.authorizeStop||!('recordId' in gate))return;
  const {recordId}=gate;
  if(gate.stage==='released'||gate.stage==='bound'){
    const age=await linuxProcessAgeMs(proof.identity.startedAt);
    if(age===undefined)return;
    if(age<60_000)return{kind:'wait' as const,retryInMs:Math.ceil(60_000-age)};

    return{kind:'revoke' as const,commit:update(record,{...record,workerStart:{stage:'revoking',recordId}})};
  }
  if(gate.stage!=='revoking')return;
  const force=gate.signal==='termPending';
  if(force){
    if(gate.termAt===undefined||!Number.isFinite(gate.termAt)||gate.termAt<0)return;
    const elapsed=hookClockMs()-gate.termAt;
    if(elapsed<0)return;
    if(elapsed<5000)return{kind:'wait' as const,retryInMs:Math.ceil(5000-elapsed)};
  }else if(gate.signal!==undefined)return;

  const commit=update(record,{...record,workerStart:{stage:'revoking',recordId,signal:force?'killCommitted':'termCommitted'}});
  return{kind:force?'kill' as const:'term' as const,commit:()=>{
    const intent=commit();
    if(!intent)return;
    let busy=false,used=false;
    return{intent,send:async()=>{
      if(busy||used)return;
      busy=true;
      let sentAt:number|undefined;
      try{
        await stopOwnedProcess(proof.identity,{force,timeout:250,beforeSignal:()=>{
          if(!withClaudeChildWrite(home,()=>guarded(intent,true)))throw pendingWorker(intent);
          used=true;
        },posixSignalSent:()=>{sentAt=hookClockMs();}});
      }catch(error){
        const code=(error as BridgeError).code;
        if(code==='claude_child_pending')return;
        if(code!=='process_stop_pending'&&code!=='process_identity_unknown')throw error;


        if(force||sentAt===undefined)return;
        return update(intent,{...intent,workerStart:{stage:'revoking',recordId,signal:'termPending',termAt:sentAt}});
      }finally{busy=false;}
    }};
  }};
}
