import { compareGeneration, pidPresence, probeProcesses, processAncestry, processGeneration, type ProcessIdentity, type ProcessAncestry } from './process.js';
import {delay} from '../shared/time.js';
import { stopWindowsProcess } from './windows/windows-hook-identity.js';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import {psEnvironment,selectLinuxProcesses} from './posix/posix-process.js';
import {BridgeError} from '../shared/errors.js';
import {remainingTime} from '../shared/time-budget.js';

export type OwnedIdentity=Pick<ProcessIdentity,'pid'|'startedAt'|'generationFormat'>;
export type ProcessState='alive'|'dead'|'unknown';


export function ownedDrainWait(expiresAt:number){
  let deadline=performance.now()+Math.max(0,expiresAt-Date.now());
  const usable=()=>{
    deadline=Math.min(deadline,performance.now()+expiresAt-Date.now());
    return deadline-performance.now();
  };
  return {
    current:()=>usable()>=1?deadline:undefined,
    async next(interval=250):Promise<number|undefined>{
      const remaining=usable();
      if(remaining<1)return;
      await delay(Math.min(remaining,interval));
      if(usable()>=1)return deadline;
    }
  };
}

export function ownedProcessState(identity:OwnedIdentity):Promise<ProcessState>;
export function ownedProcessState(identity:OwnedIdentity,options:{deadline?:number}):Promise<ProcessState>;
export async function ownedProcessState(identity:OwnedIdentity,options?:{deadline?:number}):Promise<ProcessState>{
  const state=await probeOwnedProcess(identity,options?.deadline);
  return state==='timeout'?'unknown':state;
}

async function probeOwnedProcess(identity:OwnedIdentity,deadline?:number):Promise<ProcessState|'timeout'>{
  if(!Number.isSafeInteger(identity.pid)||identity.pid<=0)return'unknown';
  try{
    remainingTime(deadline,10000);
    const presence=pidPresence(identity.pid);
    if(presence!=='alive')return presence;
    if(process.platform==='win32'&&identity.pid!==process.pid){
      const [state]=await probeProcesses([{pid:identity.pid,procStart:identity.startedAt,generationFormat:identity.generationFormat}],10000,deadline);
      remainingTime(deadline,10000);return state!;
    }
    const current=await processGeneration(identity.pid,{deadline});remainingTime(deadline,10000);
    if(['Z','X'].includes(current.state??''))return 'dead';
    return compareGeneration(identity.startedAt,identity.generationFormat,{generation:current.startedAt,localTicks:current.procStart,
      ticks:current.procStartFt?String(BigInt(current.procStartFt)+504911232000000000n):undefined});
  }
  catch(error){
    const code=(error as BridgeError).code;
    return code==='process_missing'?'dead':code==='timeout'?'timeout':'unknown';
  }
}

export function verifyStopAncestry(identity:OwnedIdentity,chain:ProcessAncestry):void{
  if(chain.ancestors.some(value=>value.pid===identity.pid))
    throw new BridgeError('process_is_caller','要停止的是当前命令自身或它的上级进程，未停止。请在外部终端重新执行。');
  if(chain.complete)return;

  const oldest=chain.ancestors.at(-1)?.startedAt;
  const newer=oldest&&(/^\d+$/.test(oldest)&&/^\d+$/.test(identity.startedAt)?BigInt(identity.startedAt)>BigInt(oldest):Date.parse(identity.startedAt+' UTC')>Date.parse(oldest+' UTC'));
  if(!newer)throw new BridgeError('process_identity_unknown','调用者的祖先链尚不可完整核验，保留进程及归属记录。');
}
export async function stopOwnedProcess(identity:OwnedIdentity,options:{timeout?:number;deadline?:number;force?:boolean;prepareSignal?:()=>Promise<void>;beforeSignal?:()=>void;posixSignalSent?:()=>void}={}):Promise<void>{
  if(!Number.isSafeInteger(identity.pid)||identity.pid<=0||!identity.startedAt)throw new BridgeError('process_identity_unknown','无法核验自有进程代次，保留进程及归属记录。');
  verifyStopAncestry(identity,await processAncestry(process.pid,64));
  if(options.prepareSignal)await options.prepareSignal();
  if(process.platform==='win32'){

    if(!/^\d+$/.test(identity.startedAt))return;
    await stopWindowsProcess(identity,options.timeout??5000,options);return;
  }else{

    const current=await ownedProcessState(identity);if(current==='dead')return;
    if(current==='unknown')throw new BridgeError('process_identity_unknown','发出信号前无法核验自有进程代次，保留归属记录。');
    options.beforeSignal?.();
    if(options.deadline!==undefined&&Date.now()>=options.deadline)throw new BridgeError('process_stop_pending','停止期限已到，保留自有进程和归属记录。');

    let sent=false;
    try{sent=process.kill(identity.pid,options.force?'SIGKILL':'SIGTERM');}catch(error){if((error as NodeJS.ErrnoException).code!=='ESRCH')throw error;}
    if(sent)options.posixSignalSent?.();
  }
  await waitForOwnedProcessExit(identity,options.deadline??Date.now()+(options.timeout??5000));
}


export async function waitForOwnedProcessExit(identity:OwnedIdentity,expiresAt:number,probe=probeOwnedProcess):Promise<void>{
  const drain=ownedDrainWait(expiresAt);
  let deadline=drain.current(),current:ProcessState='unknown';
  while(deadline!==undefined){
    const state=await probe(identity,deadline);
    if(state==='dead')return;
    deadline=await drain.next(50);


    if(state==='timeout'&&deadline===undefined)break;
    current=state==='timeout'?'unknown':state;
  }
  if(current==='unknown')throw new BridgeError('process_identity_unknown','停止后无法核验进程状态，保留归属记录。');
  throw new BridgeError('process_stop_pending','自有进程尚未退出，保留归属记录。');
}

async function groupRunning(pid:number,deadline?:number):Promise<boolean>{
  const left=()=>remainingTime(deadline,2000);
  if(process.platform==='linux')return(await selectLinuxProcesses(row=>row.group===pid&&row.session===pid,performance.now()+left(),false)).length>0;
  try{
    const selection=process.platform==='darwin'?['-p',(await promisify(execFile)('/usr/bin/pgrep',['-g',String(pid)],{env:psEnvironment(),timeout:left()})).stdout.trim().split(/\s+/).join(',')]:['-s',String(pid)];
    const {stdout}=await promisify(execFile)(process.platform==='darwin'?'/bin/ps':'ps',[...selection,'-o','pgid=,stat='],{env:psEnvironment(),timeout:left()});
    return stdout.split('\n').some(line=>{const value=/^\s*(\d+)\s+(\S+)/.exec(line);return value&&Number(value[1])===pid&&!/^[ZX]/.test(value[2]!);});
  }catch(error){if((error as {code?:number}).code===1)return false;throw error;}
}

export async function ownedGroupState(identity:OwnedIdentity,deadline?:number):Promise<ProcessState>{
  try{
    try{
      const leader=await processGeneration(identity.pid,{deadline});remainingTime(deadline,2000);
      const state=compareGeneration(identity.startedAt,identity.generationFormat,{generation:leader.startedAt});
      if(state!=='alive')return state;
      if(!['Z','X'].includes(leader.state??''))return'alive';
    }catch(error){if((error as BridgeError).code!=='process_missing')throw error;}

    const running=await groupRunning(identity.pid,deadline);remainingTime(deadline,2000);
    return running?'unknown':'dead';
  }catch{return'unknown';}
}


export async function waitForOwnedGroupExit(identity:OwnedIdentity,drain=ownedDrainWait(Date.now()+5000)):Promise<boolean>{

  let probeDeadline=drain.current();
  while(probeDeadline!==undefined){
    if(await ownedGroupState(identity,probeDeadline)==='dead')return true;
    probeDeadline=await drain.next();
  }
  return false;
}


export async function stopOwnedGroup(identity:OwnedIdentity,timeout=5000,beforeSignal?:()=>void):Promise<void>{
  const deadline=Date.now()+timeout,drain=ownedDrainWait(deadline);
  await stopOwnedProcess(identity,{deadline,beforeSignal});
  if(await waitForOwnedGroupExit(identity,drain))return;
  throw new BridgeError('process_identity_unknown','监督进程已退出，但组内仍可能有未确认的后代；数字组号不能授权停止，保留记录。');
}
