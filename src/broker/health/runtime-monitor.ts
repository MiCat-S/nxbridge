import { randomUUID } from 'node:crypto';
import type {Store} from '../../storage/store.js';
import {DeliveryError} from '../../shared/errors.js';
import { connectBroker, installationEnabled } from '../../ipc/ipc.js';
import {ipcTokenFile} from '../../ipc/token.js';
import {loadConfig} from '../../config/load.js';
import { probeProcesses } from '../../process/process.js';
import {acknowledgeContextSnapshot,acknowledgeRoomHealthNotice,readMonitorSnapshot,updateHealthSnapshot,withRoomOutageWindow,type CodexRoomHook,type HealthSnapshot,type RoomHealthSnapshot} from './snapshot.js';
import {probeAppServer,probePeerRuntime} from './probe.js';
import {type RuntimeNotice} from './contracts.js';
import type { Actor, Host } from '../../types.js';
import { lossNotices, pairLossKey } from '../pairing/pair-loss.js';
import { changeNotices, pairChangeKey } from '../pairing/pair-changes.js';
import { noticeSignal } from './notice-policy.js';
import { brokerOutageNotice, brokerRecoveryNotice, isBrokerOutageNotice, releaseBrokerOutageClaim } from '../broker-outage.js';
import {codexHookThread} from '../../hosts/codex/codex-hook-context.js';
import {claudeRoomOutageAllowed,outageClaimant,type ModOutageEvidence} from './room-outage.js';
import { startupHeldElsewhere, startupReservationNoticeObserver } from '../broker-startup.js';
import { retryStorageReceipt } from '../../storage/storage-errors.js';
import { remainingTime } from '../../shared/time-budget.js';
import { assertClaudeSession } from '../../hosts/claude/claude-session.js';

type Native={pid:number;procStart:string};
function sameNative(value:Pick<HealthSnapshot,'senderEndpoint'>,native:Native):boolean{
  const endpoint=value.senderEndpoint,recorded=endpoint?.native??(endpoint?.pid?{pid:endpoint.pid,procStart:endpoint.procStart}:undefined);
  return recorded?.pid===native.pid&&recorded.procStart===native.procStart;
}
interface MonitorOptions {
  admit?:boolean;noticeId?:string;binding?:Actor['binding'];deadline?:number;readyBoundary?:boolean;onDeferred?:()=>void;
  local?:{store:Store;monitor:(params:unknown)=>Promise<unknown>};
  hook?:CodexRoomHook;mod?:ModOutageEvidence;
}

export function brokerConnectionFailure(error:unknown,home:string):boolean{
  const cause=error as NodeJS.ErrnoException;

  if(cause?.code==='ENOENT'&&cause.syscall&&cause.syscall!=='connect')
    return cause.syscall==='open'&&cause.path===ipcTokenFile(home);
  return ['ENOENT','ECONNREFUSED','ECONNRESET','EPIPE','disconnected','broker_timeout','timeout','ETIMEDOUT']
    .includes((error as {code?:string})?.code??'');
}


async function roomOutage(home:string,value:RoomHealthSnapshot,native:Native,options:MonitorOptions,
  contextKey?:string,revision?:string,observedAt=options.hook?.startedAt):Promise<RuntimeNotice[]>{
  const {hook,noticeId,admit,deadline}=options,actor=outageClaimant(value,native);
  const eligible=(current:RoomHealthSnapshot)=>current.sender.host==='codex'?!!hook:
    !!options.binding&&claudeRoomOutageAllowed(current.sender,current.senderEndpoint,revision,options.mod);
  if(value.paused||!eligible(value)||noticeId!==undefined&&!isBrokerOutageNotice(noticeId))return[];

  if(hook?.appServer&&!hook.managedDaemon){
    try{if((await codexHookThread(hook.transcript!,actor.sessionId,deadline)).child)return[];}
    catch{return[];}
  }
  const timeout=()=>remainingTime(deadline,1500);
  const authorize=(commit:()=>RuntimeNotice|undefined)=>withRoomOutageWindow(home,value,native,(current,_storage,held)=>{
    if(!installationEnabled(home)||!eligible(current))return;
    if(held||!suppressed&&startupReservationNoticeObserver(home)()){options.onDeferred?.();return;}
    if(deadline!==undefined&&performance.now()>=deadline)return;
    return commit();
  },contextKey,hook,options.local?.store);
  let suppressed=false;
  if(hook?.reachable){

    const pending=brokerRecoveryNotice(home,actor,{admit:false});
    if(!pending)return[];
    const recovery=authorize(()=>brokerRecoveryNotice(home,actor,{noticeId:pending.id}));
    return recovery?[recovery]:[];
  }
  try{suppressed=await startupHeldElsewhere(home,timeout());}
  catch(error){process.stderr.write('nxbridge 启动预约无法核验：'+String((error as Error).message)+'\n');}
  const notice=await brokerOutageNotice(home,actor,{admit,noticeId,suppressed,observedAt},
    records=>probeProcesses(records,timeout()),authorize);
  return notice?[admit===false?noticeSignal(notice) as RuntimeNotice:notice]:[];
}


export async function collectRuntimeNotices(home:string,host:Host,sessionId:string,native:Native,contextKey?:string,modVersion?:string,modRevision?:string,options:MonitorOptions={}):Promise<RuntimeNotice[]>{
  const timeout=(limit:number)=>remainingTime(options.deadline,limit);
  if(!installationEnabled(home))return[];
  timeout(300);
  const value=readMonitorSnapshot(home,host,sessionId,native,contextKey,options.binding,options.local?.store,options.hook);
  if(!value||!sameNative(value,native))return[];
  if(value.sender.enabled===false)return[];
  if(options.binding&&(value.binding?.key!==options.binding.key||value.binding.epoch!==options.binding.epoch))return[];

  if(options.admit!==false&&options.deadline!==undefined&&options.deadline-performance.now()<4500)return[];
  const room='roomId'in value;
  if(room){
    if(host==='codex')return roomOutage(home,value,native,options,contextKey);
    if(options.admit!==false&&!options.binding)return[];
    if(options.noticeId?.startsWith('broker-recovered:')&&!claudeRoomOutageAllowed(value.sender,value.senderEndpoint,modRevision,options.mod))return[];
  }
  const requestNotices=async(requesting?:()=>void)=>{
    const rpc=options.local?undefined:await connectBroker(home,timeout(500));
    let timer:NodeJS.Timeout|undefined;
    try{
      const requestTimeout=timeout(3500);requesting?.();
      const params={actor:{host,memberId:value.sender.id,sessionId,callId:randomUUID(),...(value.binding?{binding:value.binding}:{})},...(contextKey?{context_key:contextKey}:{}),...(modVersion?{mod_version:modVersion}:{}),...(modRevision?{mod_revision:modRevision}:{}),admit:options.admit!==false,...(options.noticeId?{notice_id:options.noticeId}:{}),...(host==='claude'&&options.readyBoundary?{ready_boundary:true}:{})};
      type Result={notices:RuntimeNotice[];deferred?:boolean};
      const result=rpc?await rpc.request<Result>('health.monitor',params,{timeout:requestTimeout,mutation:params.admit}):
        await Promise.race([options.local!.monitor(params) as Promise<Result>,new Promise<never>((_,reject)=>{
          timer=setTimeout(()=>reject(new DeliveryError('timeout','运行时通知核验超时，领取结果未知。',params.admit)),requestTimeout);
        })]);
      if(result.deferred)options.onDeferred?.();
      return result.notices;
    }finally{clearTimeout(timer);rpc?.close();}
  };
  const held=(storage:{noticesHeld():boolean})=>{
    if(!storage.noticesHeld())return false;
    options.onDeferred?.();return true;
  };
  if(!room){
    if(value.change&&!value.change.admitted)return updateHealthSnapshot(home,host,sessionId,contextKey,(_health,current,storage)=>
      sameNative(current,native)&&!held(storage)?changeNotices(storage,current.sender,options):[],native)??[];
    if(value.pair.archived&&!value.loss)return[];
    if(value.partner.enabled===false)return[];

    if(value.loss)return updateHealthSnapshot(home,host,sessionId,contextKey,(_health,current,storage)=>{
      if(!current.loss||current.loss.id!==value.loss!.id||!sameNative(current,native)||held(storage))return[];
      return lossNotices(storage,current.sender,current.loss,options);
    },native)??[];
  }
  let brokerState:'blocked'|'unknown'='blocked',brokerFailure='broker endpoint unavailable';
  let requested=false;
  const observedAt=Date.now();
  try{
    return await requestNotices(()=>{requested=true;});
  }catch(error){

    if(options.local||requested&&(room||options.admit!==false&&(error as {uncertain?:boolean}).uncertain===true))throw error;
    const code=(error as {code?:string}).code??'';
    if(!brokerConnectionFailure(error,home))throw error;
    if(['broker_timeout','timeout','ETIMEDOUT'].includes(code)){brokerState='unknown';brokerFailure='broker runtime monitor timed out; delivery unverified';}
  }
  if(room)return roomOutage(home,value,native,options,contextKey,modRevision,observedAt);
  const claimant=outageClaimant(value,native);
  let suppressed=false;try{suppressed=await startupHeldElsewhere(home,timeout(1500));}catch(error){process.stderr.write('nxbridge startup reservation unverified: '+String((error as Error).message)+'\n');}
  const inbound=value.senderEndpoint?.nativeInbound,permission=value.senderEndpoint?.nativePermission?.permission??inbound?.permission;
  const eligible=value.sender.owner==='user'&&['root','fork'].includes(value.sender.kind)&&['ready','busy'].includes(value.sender.state)&&!value.pair.paused&&!value.pair.archived&&(!inbound||!['hold','refuse'].includes(inbound.policy))&&(inbound?.policy!=='default'||!!permission&&permission!=='unknown');

  let currentWindow=host!=='claude';
  const outage=await brokerOutageNotice(home,claimant,{...options,suppressed,eligible,observedAt},records=>probeProcesses(records,timeout(1500)),
    host==='claude'?commit=>updateHealthSnapshot(home,host,sessionId,contextKey,(_health,current,storage)=>{
      if(!sameNative(current,native)||current.scope!==value.scope||current.sender.owner!==value.sender.owner||held(storage))return;
      currentWindow=true;
      return commit();
    },native):undefined);
  if(!currentWindow)return[];
  if(outage)return[options.admit===false?noticeSignal(outage) as RuntimeNotice:outage];
  const config=loadConfig(home),token=config.codexAuthTokenEnv?process.env[config.codexAuthTokenEnv]:undefined;
  const [availability,bridge]=await Promise.all([
    probePeerRuntime(value.partner,value.endpoint,home,()=>value.endpoint?probeAppServer(value.endpoint.address,token,timeout(750)):Promise.resolve(false),options.deadline).catch(()=>({state:'unknown' as const,reasons:['partner runtime check failed'],checked_at:Date.now()})),
    host==='codex'&&value.senderEndpoint?.bridge&&!value.senderEndpoint.daemon?probeProcesses([value.senderEndpoint.bridge],timeout(1500)):Promise.resolve([]),
  ]);
  if(availability.state!=='blocked')availability.state=brokerState;
  availability.reasons.unshift(brokerFailure);
  if(bridge[0]&&bridge[0]!=='alive')availability.reasons.push(bridge[0]==='dead'?'sender MCP bridge exited or PID generation changed':'sender MCP bridge PID generation unverifiable');
  timeout(3000);
  return updateHealthSnapshot(home,host,sessionId,contextKey,(health,current,storage)=>{
    if(current.scope!==value.scope||current.senderEndpoint?.epoch!==value.senderEndpoint?.epoch||current.endpoint?.epoch!==value.endpoint?.epoch||!sameNative(current,native)||held(storage))return[];
    health.observe(current.pair,current.sender,current.partner,current.counts,availability,true,current.scope);
    if(['paused','needsHuman','offline'].includes(current.sender.state))return[];
    const notices=options.noticeId?([health.get(current.pair.id,current.sender.id,options.noticeId)].filter(Boolean) as RuntimeNotice[]):options.admit===false?health.peek(current.pair.id,current.sender.id,true):health.take(current.pair.id,current.sender.id,true);

    const fresh=notices.filter(n=>!n.source);
    return options.admit===false?fresh.map(n=>noticeSignal(n) as RuntimeNotice):fresh.flatMap(n=>{const prepared=health.prepare(current.pair.id,current.sender.id,n.id,current.scope,true);return prepared?[prepared]:[];});
  },native)??[];
}
export async function acknowledgeRuntimeNotice(home:string,host:Host,sessionId:string,native:Native,id:string,state:'submitted'|'denied'|'unknown'|'not_submitted',error?:string,contextKey?:string,timeoutMs=3000,binding?:Actor['binding'],attemptId?:string,outageStage?:'reserved'|'enqueued'):Promise<void>{
  if(id.startsWith('broker-recovered:'))return;
  if(isBrokerOutageNotice(id)){
    if(state==='denied'||state==='not_submitted'){
      const value=readMonitorSnapshot(home,host,sessionId,native,contextKey,binding);
      if(!value||!sameNative(value,native))return;

      if('roomId'in value){if(!binding||!outageStage)return;}
      else if(host==='claude')assertClaudeSession(value.senderEndpoint?.configHome,sessionId,native);
      releaseBrokerOutageClaim(home,outageClaimant(value,native),id,'roomId'in value?outageStage:undefined);
    }
    return;
  }
  const deadline=performance.now()+timeoutMs,remaining=()=>Math.max(0,deadline-performance.now());
  const modAttempt=host==='claude'&&!!attemptId;
  if(host==='claude'&&binding){
    const current=readMonitorSnapshot(home,host,sessionId,native,contextKey,binding);
    if(!current&&!modAttempt)return;
    if(current&&'roomId'in current){
      await retryStorageReceipt(()=>acknowledgeRoomHealthNotice(home,sessionId,native,binding,id,state==='not_submitted'?'pending':state,error?.slice(0,1200),attemptId),remaining());
      return;
    }
  }
  if(state==='submitted'&&!modAttempt)await retryStorageReceipt(()=>acknowledgeContextSnapshot(home,host,sessionId,native,id,contextKey),remaining());
  await retryStorageReceipt(()=>updateHealthSnapshot(home,host,sessionId,contextKey,(health,value,storage)=>{
    if(!sameNative(value,native))return;

    if(modAttempt&&binding&&(value.binding?.key!==binding.key||value.binding.epoch!==binding.epoch))return;
    if(modAttempt||state==='not_submitted')health.acknowledge(value.pair.id,value.sender.id,id,state==='not_submitted'?'pending':state,error?.slice(0,1200),attemptId);
    else if(value.change?.id===id){if(value.change.admitted)storage.setSetting(pairChangeKey(value.sender.id),{...value.change,state,...(error?{error:error.slice(0,1200)}:{})});}
    else if(value.loss?.id===id){if(value.loss.admitted)storage.setSetting(pairLossKey(value.sender.id),{...value.loss,state,...(error?{error:error.slice(0,1200)}:{})});}
    else health.acknowledge(value.pair.id,value.sender.id,id,state,error?.slice(0,1200),attemptId);
  },native,modAttempt?'receipt':'monitor'),remaining());
}
