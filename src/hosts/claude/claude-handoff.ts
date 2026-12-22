import {embeddedSource} from "../../shared/embedded-source.js";
import path from 'node:path';
import {createRequire} from 'node:module';
import type {DatabaseSync} from 'node:sqlite';
import {BridgeError,DeliveryError} from '../../shared/errors.js';
import {predatesLinuxBoot} from '../../process/owned-processes.js';
import {ownedProcessState,type OwnedIdentity,type ProcessState} from '../../process/process-stop.js';
import type {ClaudeChildRecord} from './claude-child.js';


export interface ClaudeHandoffTarget {
  version:1;peerId:string;sessionId:string;address:string;launchId?:string;bootId?:string;
  configHome?:string;configHomeExplicit?:boolean;
  worker?:OwnedIdentity;wrapper?:OwnedIdentity;native?:OwnedIdentity;
  handoffId:string;handoffProtocol?:1;legacyLease?:true;
}

function identity(value?:OwnedIdentity):OwnedIdentity|undefined{
  if(value)return{pid:value.pid,startedAt:value.startedAt,generationFormat:value.generationFormat};
}

export function claudeHandoffTarget(record:ClaudeChildRecord,handoffId:string,legacyLease=false):ClaudeHandoffTarget{
  const {peerId,sessionId,address,launchId,bootId,worker,wrapper,native,handoffProtocol,configHome,configHomeExplicit}=record;
  return{version:1,peerId,sessionId,address,launchId,bootId,handoffId,handoffProtocol,configHome,configHomeExplicit,
    worker:identity(worker),wrapper:identity(wrapper),native:identity(native),...(legacyLease?{legacyLease:true}:{})};
}

function generation(target:ClaudeHandoffTarget|ClaudeChildRecord):string{
  const {peerId,sessionId,address,launchId,bootId,worker,wrapper,native}=target;
  return JSON.stringify([peerId,sessionId,address,launchId,bootId,target.configHome,target.configHomeExplicit,target.handoffProtocol,
    identity(worker),identity(wrapper),identity(native)]);
}


export function childGeneration(record?:ClaudeChildRecord):string|undefined{
  if(record)return JSON.stringify([generation(record),record.phase,record.handoffId,identity(record.foreground),
    ...(record.workerStart?[record.workerStart]:[])]);
}

export function matchesClaudeHandoff(record:ClaudeChildRecord|undefined,target:ClaudeHandoffTarget):boolean{
  if(!record||record.handoffId!==target.handoffId)return false;

  const expected=predatesLinuxBoot(target.bootId)?{...target,worker:undefined,wrapper:undefined,native:undefined}:target;
  return generation(record)===generation(expected);
}

export const handoffChanged=()=>new BridgeError('handoff_changed','Claude 交接目标或进程代次已变化，未覆盖当前记录。');



export function withClaudeChildWrite<T>(home:string,work:(db:DatabaseSync)=>T):T{
  const {DatabaseSync:Database}=createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite');
  const db=new Database(path.join(home,'run','claude-handoff.db'),{timeout:500});
  try{
    db.exec(                          embeddedSource("sql", `BEGIN IMMEDIATE`));
    const result=work(db);
    db.exec(                          embeddedSource("sql", `COMMIT`));
    return result;
  }finally{db.close();}
}

type Receipt='armed'|'accepted'|'cancelled'|'partial'|'final';
type Decision=(previous:Receipt|undefined)=>Receipt|undefined;
function update(home:string,target:ClaudeHandoffTarget,decide:Decision):Receipt|undefined{
  return withClaudeChildWrite(home,db=>{
    db.exec(                          embeddedSource("sql", `CREATE TABLE IF NOT EXISTS stops (id TEXT PRIMARY KEY, generation TEXT NOT NULL, state TEXT NOT NULL)`));
    const key=generation(target);
    const row=db.prepare(                          embeddedSource("sql", `SELECT generation,state FROM stops WHERE id=?`)).get(target.handoffId);
    if(row&&row.generation!==key)throw handoffChanged();
    const next=decide(row?.state as Receipt|undefined);
    if(next&&next!==row?.state)db.prepare(                          embeddedSource("sql", `INSERT INTO stops(id,generation,state) VALUES(?,?,?) ON CONFLICT(id) DO UPDATE SET state=excluded.state`))
      .run(target.handoffId,key,next);
    return next;
  });
}


export function armClaudeHandoff(home:string,target:ClaudeHandoffTarget,check:()=>void,local=false):void{
  update(home,target,prior=>{
    if(prior)throw handoffChanged();
    check();

    return local?'partial':'armed';
  });
}


export function acceptClaudeHandoff(home:string,target:ClaudeHandoffTarget,armed:boolean,eligible:()=>boolean,stopping=false):void{
  const receipt=update(home,target,prior=>{
    if(prior&&prior!=='armed')throw handoffChanged();
    return !stopping&&(!armed||prior==='armed')&&eligible()?'accepted':'cancelled';
  });
  if(stopping)throw new BridgeError('claude_child_stopping','托管 Claude 正在退出。');
  if(receipt!=='accepted')throw handoffChanged();
}


export function finishClaudeHandoff(home:string,target:ClaudeHandoffTarget,result:'partial'|'final'):void{
  update(home,target,prior=>{
    if(prior!=='accepted'&&prior!=='partial'&&prior!==result)throw handoffChanged();
    return result;
  });
}


export function legacyClaudeRejection(home:string,target:ClaudeHandoffTarget,error:unknown):void{
  if(target.handoffProtocol===1||!(error instanceof DeliveryError)||error.uncertain||
    !['rpc_backpressure','claude_child_stopping','claude_control_rejected','claude_interrupt_timeout'].includes(error.code))return;
  update(home,target,prior=>prior==='armed'?'cancelled':prior);
}

export type ClaudeHandoffResult='cancelled'|'pending'|'dead'|'completed';
export type ClaudeHandoffProbe=(identity:OwnedIdentity)=>Promise<ProcessState>;


export async function reconcileClaudeStop(home:string,target:ClaudeHandoffTarget,current:()=>ClaudeChildRecord|undefined,probe:ClaudeHandoffProbe=ownedProcessState):Promise<ClaudeHandoffResult>{
  if(predatesLinuxBoot(target.bootId))return'dead';
  const holders=[target.worker,target.wrapper,target.native].filter((v):v is OwnedIdentity=>!!v);
  if(holders.length){
    if((await Promise.all(holders.map(v=>probe(v)))).every(state=>state==='dead'))return'dead';
  }else{

    const record=current();
    if(record&&['handoff','stopped'].includes(record.phase)&&matchesClaudeHandoff(record,target))return'completed';
  }
  const receipt=update(home,target,prior=>{
    if(!prior&&!target.legacyLease)return'cancelled';
    if((!prior||prior==='armed')&&target.handoffProtocol===1)return'cancelled';
    return prior;
  });
  return receipt==='cancelled'||receipt==='final'?'cancelled':'pending';
}
