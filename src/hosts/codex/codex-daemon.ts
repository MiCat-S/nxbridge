import { statSync } from 'node:fs';
import path from 'node:path';
import {connectAppServer,type CodexThread,type CodexContextReceipt,type CodexInjectionReadOptions} from './adapter.js';
import { readCodexHistory,type HistoryEvidence } from './codex-history.js';
import {codexThreadIdle} from './codex-thread-state.js';
import { readCodexThread } from './codex-evidence.js';
import { probeLoadedCodexThread } from './codex-runtime-work.js';
import { CodexNativeRpc, codexRequestWaiting, injectCodexPickup, codexStartedTurn, submitCodexMutation } from './codex-native-rpc.js';
import {CodexSubmissions} from './codex-submissions.js';
import {CodexTurnControl,type CodexTurnTarget} from './codex-turn-control.js';
import {isCodexIdentityError} from './codex-client-identity.js';
import type {CodexFunctionOutput,CodexInjectionGuard} from '../host-contract.js';
import { closeHostedWindow } from '../../broker/recovery/session-hosting.js';
import { codexIsManagedDaemon, generationFormat, liveProcess, probeProcesses, processIdentity } from '../../process/process.js';
import { normalizedHome, windowKey } from '../../integration/hooks/session-bindings.js';
import {codexHome} from '../../shared/local-paths.js';
import {runCli} from '../../process/host-command.js';
import {BridgeError,DeliveryError,RuntimeRecoveryHold,describeError} from '../../shared/errors.js';
import {pairMemberIds,HEALTH_WAKE_NOTICE,roomWakeNotice,type BridgeConfig,type Peer,type RegisterInput,type SessionBinding,type CodexPermissionEvidence} from '../../types.js';
import { daemonContextChanged, daemonWakeAuthorized, observeDaemonContext } from './daemon-wake.js';
import { classifyCodexPermission, codexEvidenceContext, persistedCodexPermission, observeCodexPermission } from './codex-permission.js';
import type { RpcClient } from '../../ipc/rpc.js';
import type { CodexTurnCause, CodexTurnOriginProvider } from './codex-turn-origin.js';
import type { Store } from '../../storage/store.js';
import type { Endpoint, PermissionClass } from '../../types.js';
import { codexParent, codexSubagent } from './codex-lineage.js';
import { captureDaemonLaunch, sameLiteralPath } from '../launch-profiles.js';
import { selectHostLaunch } from '../host-launch.js';
import {readJsonAfterWrite} from '../../shared/file-observation.js';
import {readJson,sameDirectory} from '../../shared/files.js';

export interface DaemonDomain {configHome:string;configHomeExplicit?:boolean;pid:number;procStart:string;address:string}
type Connection=DaemonDomain&{rpc:RpcClient;at:number;revision:number;threads:CodexThread[]};
function rememberThread(threads:CodexThread[],thread:CodexThread):void{
  const index=threads.findIndex(value=>value.id===thread.id);
  if(index<0)threads.push(thread);else threads[index]=thread;
}

function threadDomain(domain:DaemonDomain,endpoint:Endpoint|undefined):DaemonDomain{
  if(!endpoint?.configHome)return domain;
  const {address,pid,procStart}=domain;
  return{address,pid,procStart,configHome:endpoint.configHome,configHomeExplicit:endpoint.configHomeExplicit};
}
const parent=codexParent;
const interactive=(thread:CodexThread)=>!thread.ephemeral&&!codexSubagent(thread)&&['cli','vscode'].includes(thread.source);
const sameHome=(endpoint:Endpoint,home:string)=>!!endpoint.daemon&&!!endpoint.configHome&&normalizedHome(endpoint.configHome)===normalizedHome(home);
const sameGeneration=(endpoint:Endpoint,domain:DaemonDomain)=>sameHome(endpoint,domain.configHome)&&endpoint.pid===domain.pid&&endpoint.procStart===domain.procStart;
const daemonMember=(peer:Peer,route:Endpoint,domain:DaemonDomain,rootId:string)=>peer.host==='codex'&&peer.owner==='user'&&peer.enabled!==false&&
  !route.pendingContext&&route.mode==='embedded'&&route.peerId===peer.id&&route.address===domain.address&&route.daemon?.address===domain.address&&
  sameGeneration(route,domain)&&(route.daemon?.rootSessionId??peer.sessionId)===rootId;
const wakeRoute=(endpoint:Endpoint)=>JSON.stringify([endpoint.epoch,endpoint.bindingEpoch,endpoint.address,endpoint.daemon?.address,endpoint.configHome?normalizedHome(endpoint.configHome):null,endpoint.pid,endpoint.procStart]);
function turnRoute(peer:Peer,endpoint:Endpoint):string{
  const permission=endpoint.codexPermission??endpoint.daemon;
  return JSON.stringify([peer.id,peer.host,peer.kind,peer.owner,peer.sessionId,peer.parentId,peer.rootPeerId,peer.rootBinding?.key,peer.rootBinding?.epoch,
    endpoint.peerId,endpoint.mode,wakeRoute(endpoint),endpoint.deliveryRevision,endpoint.daemon?.rootSessionId??peer.sessionId,
    peer.permission,permission?.approval,permission?.sandbox,permission?.autoReview]);
}
const WAKE_RECHECK_MS=5000;
const SNAPSHOT_TIMEOUT_MS=30000;
const incompleteDaemonPid=()=>new BridgeError('daemon_pid_unverified','共享 daemon 的 PID 文件尚未完整写入，暂不使用这次读取结果。');
async function readDaemonPid(file:string,knownConnection:boolean):Promise<{pid:number;stamp:string}|undefined>{
  try{
    const value=await readJsonAfterWrite<{pid?:unknown}|null>(file,performance.now()+250,{missing:knownConnection});
    if(typeof value?.pid!=='number'||!Number.isSafeInteger(value.pid)||value.pid<=0)throw new BridgeError('daemon_pid_unverified','共享 daemon 的 PID 文件内容无法核验，暂不使用这次读取结果。');
    const stat=statSync(file);return{pid:value.pid,stamp:[stat.mtimeMs,stat.size,value.pid].join(':')};
  }catch(error){
    if(['ENOENT','ENOTDIR'].includes((error as NodeJS.ErrnoException).code??''))return;
    if(error instanceof SyntaxError)throw incompleteDaemonPid();
    throw error;
  }
}
interface WakeCheck {scope:string;at:number;ready?:boolean}
interface RegistrationCheck {keys:Set<string>;ended:boolean}
interface EndedThread {home:string;pid:number;procStart:string;id:string}
interface DaemonContinuity {pairId:string;sessionId:string;configHome:string;generation:string;losses?:string[];membershipId?:string}
export function daemonPermission(evidence:CodexPermissionEvidence):PermissionClass{
  return classifyCodexPermission(evidence);
}


export function daemonRegistration(thread:CodexThread,domain:DaemonDomain,rootSessionId?:string):RegisterInput{
  const flags=thread.status?.activeFlags??[],parentId=parent(thread);
  return{host:'codex',sessionId:thread.id,cwd:thread.cwd,name:thread.name??'Codex',kind:codexSubagent(thread)?'subagent':thread.forkedFromId?'fork':'root',parentId:parentId??thread.forkedFromId??undefined,
    model:thread.model,effort:thread.reasoningEffort,state:thread.status?.type==='notLoaded'?'offline':flags.some(value=>/approval|input/i.test(value))?'needsHuman':thread.status?.type==='active'?'busy':'ready',
    endpoint:{mode:'embedded',address:domain.address,epoch:JSON.stringify(['daemon',normalizedHome(domain.configHome),domain.pid,domain.procStart,thread.id]),pid:domain.pid,procStart:domain.procStart,generationFormat,configHome:domain.configHome,configHomeExplicit:domain.configHomeExplicit,processKind:'app-server',...(thread.path?{nativeSession:{transcriptPath:thread.path}}:{}),
      daemon:{address:domain.address,...(rootSessionId?{rootSessionId}:{}),...(thread.forkedFromId?{forkedFromId:thread.forkedFromId}:{})}}};
}

export class CodexDaemons {
  turnOrigin?:CodexTurnOriginProvider;
  private clients=new Map<string,Connection>();
  private openings=new Map<string,Promise<Connection|undefined>>();
  private scans=new Map<string,{work:Promise<Connection|undefined>;fresh:boolean}>();
  private negative=new Map<string,string>();
  private failures=new Map<string,string>();
  private endedThreads=new Map<string,EndedThread>();
  private registrations=new Set<RegistrationCheck>();
  private wakeChecks=new Map<string,WakeCheck>();
  private closed=false;
  private readonly submissions=new CodexSubmissions();
  private readonly lifetime=new AbortController();
  pauseHandoff():()=>void{return this.closed?()=>{}:this.submissions.pause();}
  constructor(private store:Store,private config:BridgeConfig,private home:string,private register:(input:RegisterInput,guard?:()=>void)=>Promise<Peer>){}
  get hasWaits(){
    for(const {rpc} of this.clients.values())if(rpc instanceof CodexNativeRpc&&rpc.hasDaemonWaits)return true;
    return false;
  }
  waitSince(peer:Peer,endpoint:Endpoint):number|undefined{
    if(!endpoint.daemon||!endpoint.configHome||!peer.sessionId)return;
    const connection=this.clients.get(normalizedHome(endpoint.configHome));
    if(connection?.rpc instanceof CodexNativeRpc&&connection.address===endpoint.daemon.address&&connection.address===endpoint.address&&
      connection.pid===endpoint.pid&&connection.procStart===endpoint.procStart)return connection.rpc.daemonWaitSince(peer.sessionId);
  }
  prune(sessions:ReadonlyMap<string,string|null>,endpoints:readonly Endpoint[]):void{
    for(const [id,check] of this.wakeChecks)if(check.ready!==undefined&&!sessions.has(id))this.wakeChecks.delete(id);
    if(!this.endedThreads.size)return;

    const retained=new Set<string>(),active=new Set<string>();
    for(const endpoint of endpoints){
      if(!endpoint.daemon||!endpoint.pid||!endpoint.procStart)continue;
      const generation=JSON.stringify([endpoint.pid,endpoint.procStart]);
      retained.add(generation);
      if(endpoint.active)active.add(generation);
    }
    for(const [key,{home,pid,procStart}] of this.endedThreads){
      const connection=this.clients.get(home);
      if(connection?.pid===pid&&connection.procStart===procStart||this.openings.has(home)||this.scans.has(home)||
        (connection?active:retained).has(JSON.stringify([pid,procStart])))continue;
      this.endedThreads.delete(key);
    }
  }

  private wakeAuthorization(peer:Peer,endpoint:Endpoint){
    const current=this.store.peer(peer.id),active=this.store.endpoint(peer.id),room=this.store.cooperationFor(peer.id),binding=this.store.bindings.current(peer.id);
    const pair=room?.kind==='pair'?this.store.pairFor(peer.id):undefined;
    if(this.closed||!room||room.paused||!daemonWakeAuthorized(this.store,room,current)||daemonContextChanged(this.store,current,active)
      ||current.enabled===false||pair&&this.store.peer(pair.claude).enabled===false||current.sessionId!==peer.sessionId
      ||!['root','fork'].includes(current.kind)||!endpoint.daemon||!endpoint.configHome||!endpoint.pid||!endpoint.procStart||!active?.active||active.pendingContext||!binding?.active||binding.transitioning)return;
    const route=wakeRoute(endpoint);
    if(route===wakeRoute(active))return{current,active,binding,scope:JSON.stringify([room.id,room.membershipId,peer.sessionId,route])};
  }
  private wakeScope(peer:Peer,endpoint:Endpoint):string|undefined{
    const wake=this.wakeAuthorization(peer,endpoint);
    if(wake?.current.state==='ready')return wake.scope;
  }

  withTurnControl<T>(target:CodexTurnTarget,work:(control:CodexTurnControl)=>Promise<T>):Promise<T>{
    const {peer,endpoint,root,rootEndpoint,lineage}=target;
    return this.submissions.run(async permit=>{
      const key=rootEndpoint.configHome&&normalizedHome(rootEndpoint.configHome),connection=key?this.clients.get(key):undefined;
      if(!key||!connection||connection.rpc.closed)throw new RuntimeRecoveryHold('daemon_wake_unavailable','共享 daemon 尚未连接，暂不恢复。');
      const {rpc}=connection,child=peer.id!==root.id,rootId=root.sessionId;
      const changed=()=>new RuntimeRecoveryHold('session_changed','共享 daemon 的连接、线程归属或唤醒授权已变化，暂不恢复。');
      if(!rootId||!peer.sessionId||lineage[0]!==peer.sessionId||lineage.at(-1)!==rootId||child!==(lineage.length>1)||new Set(lineage).size!==lineage.length)throw changed();
      const registration:RegistrationCheck={keys:new Set(lineage.map(id=>this.threadKey(connection,id))),ended:false};
      const expectedRoot=turnRoute(root,rootEndpoint),expected=turnRoute(peer,endpoint);
      const bindingKey=windowKey({host:'codex',...connection,threadId:rootId});
      const boundary=(id:string)=>this.store.rawSetting('memberHookBoundary:'+id);
      const rootBoundary=boundary(root.id),childBoundary=child?boundary(peer.id):undefined;
      const matches=(member:Peer,route:Endpoint,identity:string)=>route.active&&['ready','busy'].includes(member.state)&&
        daemonMember(member,route,connection,rootId)&&turnRoute(member,route)===identity;
      const authorize=()=>{
        permit.check();
        if(registration.ended||rpc.closed||this.clients.get(key)!==connection||connection.rpc!==rpc||normalizedHome(connection.configHome)!==key||
          [...registration.keys].some(key=>this.endedThreads.has(key))||
          !connection.threads.some(thread=>thread.id===rootId&&interactive(thread)&&thread.status?.type!=='notLoaded'))throw changed();
        const wake=this.wakeAuthorization(root,rootEndpoint);
        if(!wake||!matches(wake.current,wake.active,expectedRoot)||rootBoundary!==boundary(root.id)||
          wake.binding.epoch!==rootEndpoint.bindingEpoch||wake.binding.sessionId!==rootId||wake.binding.key!==bindingKey)throw changed();
        if(child){
          const current=this.store.peer(peer.id),route=this.store.endpoint(peer.id);
          if(!route||!matches(current,route,expected)||childBoundary!==boundary(peer.id)||current.kind!=='subagent'||current.parentId!==lineage[1]||
            current.rootPeerId!==root.id||current.rootBinding?.key!==bindingKey||current.rootBinding?.epoch!==wake.binding.epoch)throw changed();
        }else if(expected!==expectedRoot)throw changed();
        return wake.scope;
      };
      const scope=authorize();
      const check=()=>{if(authorize()!==scope)throw changed();};
      this.registrations.add(registration);
      try{
        return await work(new CodexTurnControl(rpc,target,{check,permit,origin:async()=>this.turnOrigin?.(peer,'notice','recovery'),
          started:()=>{if(!child)this.clearWakeCheck(peer.id,scope);}}));
      }finally{registration.ended=true;this.registrations.delete(registration);}
    });
  }
  private clearWakeCheck(id:string,scope:string|undefined):void{
    if(scope!==undefined&&this.wakeChecks.get(id)?.scope===scope)this.wakeChecks.delete(id);
  }
  nativeReady(peer:Peer,endpoint:Endpoint):void{
    const check=this.wakeChecks.get(peer.id);
    if(check&&check.ready!==true)this.clearWakeCheck(peer.id,this.wakeScope(peer,endpoint));
  }

  canWake(peer:Peer,endpoint:Endpoint|undefined):boolean{
    if(!endpoint)return false;const scope=this.wakeScope(peer,endpoint),checked=this.wakeChecks.get(peer.id);
    return !!scope&&checked?.scope===scope&&checked.ready===true&&Date.now()-checked.at<2000;
  }
  wakeMayAdvance(peer:Peer,endpoint:Endpoint,recheck?:(at:number)=>void):boolean{
    const scope=this.wakeScope(peer,endpoint),checked=this.wakeChecks.get(peer.id);
    if(!scope)return false;
    if(checked?.scope!==scope||checked.ready===true||checked.ready===false&&Date.now()-checked.at>=WAKE_RECHECK_MS)return true;
    recheck?.(checked.ready===false?checked.at+WAKE_RECHECK_MS:0);
    return false;
  }
  async verifyIdentity(peer:Peer,endpoint:Endpoint):Promise<void>{
    await this.readTarget(peer,endpoint,{acceptObservation:()=>false});
  }
  async wakeReady(peer:Peer,endpoint:Endpoint,onIdentity?:(error:BridgeError)=>void):Promise<boolean>{
    const scope=this.wakeScope(peer,endpoint);if(!scope)return false;
    const check:WakeCheck={scope,at:Date.now()},current=()=>this.wakeChecks.get(peer.id)===check;
    this.wakeChecks.set(peer.id,check);
    let idle=false;
    try{
      const {thread}=await this.readTarget(peer,endpoint,{acceptObservation:current});
      idle=thread.status?.type==='idle'&&this.wakeScope(peer,endpoint)===scope;
    }catch(error){
      if(current()&&isCodexIdentityError(error))onIdentity?.(error);
    }

    if(!current())return false;
    check.at=Date.now();check.ready=idle;return idle;
  }

  async inspectTransport(peer:Peer,endpoint:Endpoint,canInspect:()=>boolean):Promise<boolean>{
    const id=peer.sessionId;
    if(!id||!endpoint.configHome||!endpoint.daemon||endpoint.daemon.address!==endpoint.address)return false;
    const home=endpoint.configHome,key=normalizedHome(home),connection=this.clients.get(key);
    if(!connection||connection.address!==endpoint.address)return false;
    const {rpc,revision}=connection;
    const current=()=>!this.closed&&!rpc.closed&&this.clients.get(key)===connection&&connection.revision===revision&&
      normalizedHome(home)===key&&sameGeneration(endpoint,connection)&&!this.endedThreads.has(this.threadKey(connection,id))&&
      connection.threads.some(thread=>thread.id===id&&interactive(thread)&&thread.status?.type!=='notLoaded')&&canInspect();
    try{return await probeLoadedCodexThread(rpc,id,performance.now()+750,current);}
    catch{return false;}
  }

  async queueWakeReady(peer:Peer,endpoint:Endpoint,onIdentity?:(error:BridgeError)=>void):Promise<boolean>{
    const scope=this.wakeScope(peer,endpoint);if(!scope)return false;
    try{const {thread}=await this.readTarget(peer,endpoint,{connectedOnly:true});return thread.status?.type==='idle'&&this.wakeScope(peer,endpoint)===scope;}
    catch(error){if(isCodexIdentityError(error))onIdentity?.(error);return false;}
  }
  private async readTarget(peer:Peer,endpoint:Endpoint,{turns,connectedOnly,acceptObservation}:{turns?:Pick<CodexInjectionReadOptions,'turnIds'|'newDelivery'>;connectedOnly?:boolean;acceptObservation?:()=>boolean}={}){
    if(this.closed||!endpoint.daemon||!endpoint.configHome||!endpoint.pid||!endpoint.procStart||!peer.sessionId)throw new DeliveryError('daemon_wake_unavailable','目标共享 daemon 路由不完整。');
    const connection=connectedOnly?this.clients.get(normalizedHome(endpoint.configHome)):await this.connection(endpoint.configHome,{pid:endpoint.pid,procStart:endpoint.procStart},endpoint.configHomeExplicit);
    if(!connection||connection.rpc.closed)throw new DeliveryError('daemon_wake_unavailable','共享 daemon 暂未连接。');
    if(connection.pid!==endpoint.pid||connection.procStart!==endpoint.procStart||connection.address!==endpoint.daemon.address)throw new DeliveryError('daemon_identity_changed','共享 daemon 的原生路由已经改变。');
    const thread=turns?await readCodexThread(connection.rpc,peer.sessionId,turns):(await connection.rpc.request('thread/read',{threadId:peer.sessionId,includeTurns:false},{timeout:5000})).thread as CodexThread;
    if(thread?.id!==peer.sessionId||!interactive(thread)||thread.status?.type==='notLoaded'||this.endedThreads.has(this.threadKey(connection,peer.sessionId)))throw new DeliveryError('daemon_thread_ended','原生主会话已卸载或不再可投递。');
    const permission=await persistedCodexPermission(thread.path,peer.sessionId);
    if(this.closed)throw new DeliveryError('handoff_sealed','协调器已关闭，未继续读取共享会话。');
    if(acceptObservation&&!acceptObservation())return{connection,thread};
    const active=this.store.endpoint(peer.id),current=this.store.getPeer(peer.id);
    if(!active||wakeRoute(active)!==wakeRoute(endpoint)||current?.sessionId!==peer.sessionId)return{connection,thread};
    if(permission){const observed=observeCodexPermission(active,peer.sessionId,permission,'native-rollout');this.store.saveEndpoint(observed);this.store.updatePeer(peer.id,{permission:classifyCodexPermission(permission)});}
    const state=daemonRegistration(thread,connection).state;
    if(current.state!=='paused'&&state&&state!==current.state)this.store.updatePeer(peer.id,{state});
    return{connection,thread};
  }
  async injectionState(peer:Peer,endpoint:Endpoint,options:CodexInjectionReadOptions={}){
    const {thread}=await this.readTarget(peer,endpoint,{turns:{turnIds:options.turnIds,newDelivery:options.newDelivery}});
    if(options.newDelivery&&!codexThreadIdle(thread))
      return{thread,history:{status:'unavailable',receipts:[],calls:[]} as HistoryEvidence};
    const history=await readCodexHistory(thread.path,peer.sessionId!,options);
    if(this.closed)throw new DeliveryError('handoff_sealed','协调器已关闭，未继续核对共享会话。');
    this.store.setSetting('codexHistoryCompatibility:'+peer.id,{status:history.status,...(history.reason?{reason:history.reason}:{})});
    return{thread,history};
  }
  private async mutationTarget(peer:Peer,endpoint:Endpoint){
    const scope=this.wakeScope(peer,endpoint);if(!scope)throw new DeliveryError('daemon_wake_unavailable','共享 daemon 唤醒授权或当前上下文已改变。');
    let target:Awaited<ReturnType<CodexDaemons['readTarget']>>;
    try{target=await this.readTarget(peer,endpoint);}catch(error){throw new DeliveryError((error as BridgeError).code??'daemon_wake_unavailable',describeError(error));}

    if(target.thread.status?.type!=='idle'||this.wakeScope(peer,endpoint)!==scope){this.clearWakeCheck(peer.id,scope);throw new DeliveryError('daemon_wake_unavailable','原生线程不再空闲或唤醒授权已改变，继续等待原生取件。');}
    return target.connection.rpc;
  }
  async inject(peer:Peer,endpoint:Endpoint,callId:string,output:CodexFunctionOutput,authorize?:CodexInjectionGuard):Promise<void>{
    await this.submissions.run(permit=>submitCodexMutation('thread/inject_items',async options=>{
      const rpc=await this.mutationTarget(peer,endpoint);
      permit.check();
      await injectCodexPickup(rpc,peer,endpoint,callId,output,options,authorize);
    },permit));
  }
  async continueInjected(peer:Peer,endpoint:Endpoint,cause:'partner'|'notice'|'queue'|'children'='partner',authorize?:()=>void):Promise<string>{
    const {result,scope}=await this.submissions.run(permit=>submitCodexMutation('turn/start',async options=>{
      const scope=this.wakeScope(peer,endpoint);
      const rpc=await this.mutationTarget(peer,endpoint);permit.check();
      const origin=await this.turnOrigin?.(peer,cause);permit.check();
      if(this.wakeScope(peer,endpoint)!==scope)throw new DeliveryError('daemon_wake_unavailable','原生唤醒授权或上下文已改变。');
      const result=await rpc.request('turn/start',{threadId:peer.sessionId,input:[],...origin},authorize?{...options,beforeSend:authorize}:options);
      return {result,scope};
    },permit));
    this.clearWakeCheck(peer.id,scope);return codexStartedTurn(result);
  }
  async wake(peer:Peer,endpoint:Endpoint,beforeSubmit:()=>Promise<boolean>,message:string|(()=>string)=HEALTH_WAKE_NOTICE,
    cause:CodexTurnCause=typeof message==='function'?'notice':message===roomWakeNotice(endpoint)?'partner':'children'):Promise<string|undefined>{
    return this.submissions.run(async permit=>{
      const scope=this.wakeScope(peer,endpoint),rpc=await this.mutationTarget(peer,endpoint);permit.check();
      const origin=await this.turnOrigin?.(peer,cause);permit.check();
      if(!await beforeSubmit())return;
      permit.check();
      if(this.wakeScope(peer,endpoint)!==scope)throw new DeliveryError('daemon_wake_unavailable','共享 daemon 唤醒授权或当前上下文已改变。');
      const result=await submitCodexMutation('turn/start',options=>rpc.request('turn/start',{threadId:peer.sessionId,input:[{type:'text',text:typeof message==='function'?message():message}],...origin},options),permit);
      this.clearWakeCheck(peer.id,scope);
      return codexStartedTurn(result,true);
    });
  }
  private threadKey(domain:Pick<DaemonDomain,'configHome'|'pid'|'procStart'>,id:string):string{return JSON.stringify([normalizedHome(domain.configHome),domain.pid,domain.procStart,id]);}
  private async endDead(configHome:string,current?:DaemonDomain):Promise<void>{
    if(this.closed)return;

    const endpoints=this.store.withObservation(()=>this.store.readSnapshot(()=>this.store.codexPatrolRoutes('daemon').endpoints.filter(endpoint=>
      (!current||endpoint.pid!==current.pid||endpoint.procStart!==current.procStart)&&sameHome(endpoint,configHome)&&
      this.store.peer(endpoint.peerId).enabled!==false&&(endpoint.bindingEpoch?
        this.store.bindings.current(endpoint.peerId)?.epoch===endpoint.bindingEpoch:endpoint.active&&!!endpoint.daemon?.rootSessionId))));
    const states=await probeProcesses(endpoints.map(endpoint=>({pid:endpoint.pid!,procStart:endpoint.procStart!,generationFormat:endpoint.generationFormat})));
    if(this.closed)return;
    for(let index=0;index<endpoints.length;index++)if(states[index]==='dead'){
      const endpoint=endpoints[index]!,peer=this.store.getPeer(endpoint.peerId);
      if(!peer)continue;
      if(peer.kind==='subagent'){this.retireChild(peer,endpoint);continue;}
      const membership=this.store.cooperationFor(peer.id),pair=this.store.pairFor(peer.id);
      this.store.transaction(()=>{
        if(this.endPeer(peer,endpoint)&&membership)this.store.setSetting('daemonContinuity:'+peer.id,{pairId:membership.id,sessionId:peer.sessionId,configHome:normalizedHome(configHome),generation:endpoint.procStart,
          ...(pair?{losses:pairMemberIds(pair).map(id=>this.store.setting<{id:string}>('pairLoss:'+id)?.id)}:{membershipId:membership.membershipId})});
      });
    }
  }
  async scan(configHome:string,expected?:{pid:number;procStart:string},fresh=false,configHomeExplicit?:boolean):Promise<Connection|undefined>{
    const key=normalizedHome(configHome),pending=this.scans.get(key);

    if(fresh&&pending&&!pending.fresh){await pending.work;return this.scan(configHome,expected,true,configHomeExplicit);}
    let work=pending?.work;
    if(!work){const scanning=this.scanInner(configHome,fresh,configHomeExplicit).finally(()=>{if(this.scans.get(key)?.work===scanning)this.scans.delete(key);});work=scanning;this.scans.set(key,{work,fresh});}
    const connection=await work;
    if(connection&&expected&&(connection.pid!==expected.pid||connection.procStart!==expected.procStart))throw new BridgeError('daemon_identity_changed','扫描与调用的 daemon 代次不符。');

    if(connection&&fresh&&(!connection.at||connection.rpc.closed||this.clients.get(key)!==connection))throw new BridgeError('daemon_snapshot_changed','线程列表核验期间发生变化，当前持有者状态未知。');
    return connection;
  }

  private connection(configHome:string,expected?:{pid:number;procStart:string},configHomeExplicit?:boolean):Promise<Connection|undefined>{
    const key=normalizedHome(configHome);
    let opening=this.openings.get(key);
    if(!opening){
      const work=this.connectInner(key,path.resolve(configHome),configHomeExplicit).finally(()=>{if(this.openings.get(key)===work)this.openings.delete(key);});
      opening=work;this.openings.set(key,work);
    }
    return opening.then(connection=>{
      if(connection&&(normalizedHome(connection.configHome)!==key||normalizedHome(configHome)!==key))throw new BridgeError('daemon_identity_changed','共享 daemon 的目录链接已改变，未复用原连接。');
      if(connection&&expected&&(connection.pid!==expected.pid||connection.procStart!==expected.procStart))throw new BridgeError('daemon_identity_changed','调用与当前 daemon 的进程代次不符。');
      return connection;
    });
  }
  private async connectInner(configHome:string,loginHome:string,configHomeExplicit?:boolean):Promise<Connection|undefined>{
    if(this.closed)return;
    let connection=this.clients.get(configHome);
    const file=path.join(configHome,'app-server-daemon','daemon.pid'),observed=await readDaemonPid(file,!!connection&&!connection.rpc.closed);
    if(this.closed)return;
    connection=this.clients.get(configHome);
    const pid=observed?.pid,stamp=observed?.stamp??'missing';
    if(!pid||!liveProcess(pid)||this.negative.get(configHome)===stamp){

      if(connection&&!connection.rpc.closed&&liveProcess(connection.pid))throw new BridgeError('daemon_pid_unverified','共享 daemon 的 PID 文件与现有连接暂时对不上，保留连接等待重新核验。');
      this.negative.set(configHome,stamp);if(connection){connection.rpc.close();this.clients.delete(configHome);}await this.endDead(configHome);return;
    }


    if(!connection||connection.pid!==pid||connection.rpc.closed||normalizedHome(connection.configHome)!==configHome){
      let native:Awaited<ReturnType<typeof processIdentity>>;
      try{native=await processIdentity(pid);}catch(error){if((error as BridgeError).code==='process_missing'){this.negative.set(configHome,stamp);await this.endDead(configHome);return;}throw error;}
      if(!await codexIsManagedDaemon(native)){this.negative.set(configHome,stamp);await this.endDead(configHome);throw new BridgeError('daemon_identity_changed','官方 PID 文件已陈旧，该进程不是共享 daemon。');}
      if(this.closed)return;
      if(!native.image)throw new BridgeError('daemon_identity_changed','共享 daemon 的程序映像无法核验。');

      const launch=selectHostLaunch('codex',{...this.config,codexBinary:undefined,codexCommand:undefined,codexHome:undefined},
        {home:this.home,configHome:loginHome,configHomeExplicit,executable:native.image,unobserved:true});
      launch.executable={command:native.image,prefix:[]};
      const value=JSON.parse(await runCli('codex',['app-server','daemon','version'],{launch,timeout:5000}));
      if(value.status!=='running'||typeof value.socketPath!=='string')return;
      if((await readDaemonPid(file,true))?.pid!==pid||(await processIdentity(pid)).startedAt!==native.startedAt)throw new BridgeError('daemon_identity_changed','daemon 在连接核验期间改变，未登记旧路由。');
      const address='unix://'+value.socketPath,rpc=await connectAppServer(address,this.config,undefined,this.home,{readOnly:true,signal:this.lifetime.signal,launch});
      return this.activateConnection(connection,{configHome:loginHome,configHomeExplicit:launch.configHomeExplicit,pid,procStart:native.startedAt,address,rpc,at:0,revision:0,threads:[]},native,configHome);
    }
    return connection;
  }

  private async activateConnection(previous:Connection|undefined,next:Connection,native:Awaited<ReturnType<typeof processIdentity>>,key=normalizedHome(next.configHome)):Promise<Connection|undefined>{
    try{
      if(this.closed)return;
      const file=path.join(next.configHome,'app-server-daemon','daemon.pid'),observed=await readDaemonPid(file,true);
      if(this.closed)return;
      const changed=()=>new BridgeError('daemon_identity_changed','新建的共享 daemon 连接或原生身份无法确认；保留原来的连接，未采用新路由。');
      if(observed?.pid!==next.pid)throw changed();
      const current=await processIdentity(next.pid);
      if(this.closed)return;
      let publishedPid:unknown;
      try{publishedPid=readJson<{pid?:unknown}|null>(file)?.pid;}catch(error){if(error instanceof SyntaxError)throw incompleteDaemonPid();throw error;}
      if(next.rpc.closed||current.startedAt!==native.startedAt||current.image!==native.image||publishedPid!==next.pid||normalizedHome(next.configHome)!==key)throw changed();
      if(next.rpc instanceof CodexNativeRpc)next.rpc.bindSharedDaemon(()=>!this.closed&&!next.rpc.closed&&this.clients.get(key)===next);
      this.clients.set(key,next);this.negative.delete(key);
      previous?.rpc.close();return next;
    }finally{
      if(this.clients.get(key)!==next)next.rpc.close();
    }
  }
  private async scanInner(loginHome:string,fresh:boolean,configHomeExplicit?:boolean):Promise<Connection|undefined>{
    const configHome=normalizedHome(loginHome),connection=await this.connection(loginHome,undefined,configHomeExplicit);if(!connection)return;
    if(!fresh&&connection.at&&Date.now()-connection.at<2000)return connection;

    connection.at=0;
    const threads:CodexThread[]=[],rpc=connection.rpc,revision=connection.revision,observedBefore=new Map(connection.threads.map(thread=>[thread.id,thread]));
    const seenCursors=new Set<string>(),listed=new Set<string>(),deadline=performance.now()+SNAPSHOT_TIMEOUT_MS;
    const remaining=()=>{
      const ms=Math.ceil(deadline-performance.now());
      if(ms<=0)throw new BridgeError('daemon_snapshot_incomplete','共享 daemon 的线程列表未能在期限内读完。');
      return Math.min(ms,3000);
    };
    const checkAbsent=rpc instanceof CodexNativeRpc?rpc.daemonAbsenceCheck():undefined;
    let cursor:string|undefined;
    do{
      const result=await rpc.request('thread/loaded/list',{limit:100,...(cursor?{cursor}:{})},{timeout:remaining()});
      if(!Array.isArray(result?.data))throw new BridgeError('daemon_snapshot_incomplete','共享 daemon 未返回有效的线程列表。');
      for(const entry of result.data){
        const threadId=typeof entry==='string'?entry:entry?.id;
        if(typeof threadId!=='string'||!threadId)throw new BridgeError('daemon_snapshot_incomplete','共享 daemon 返回了无法核验的线程标识。');
        listed.add(threadId);
      }
      cursor=result.nextCursor??undefined;
      if(cursor!==undefined){
        if(typeof cursor!=='string'||!cursor||seenCursors.has(cursor))throw new BridgeError('daemon_snapshot_incomplete','共享 daemon 返回了无效或重复的分页游标。');
        seenCursors.add(cursor);
      }
    }while(cursor&&!this.closed);
    if(connection.revision===revision)checkAbsent?.(listed);
    let held:RuntimeRecoveryHold|undefined;
    for(const threadId of listed){
      if(this.closed||rpc.closed||this.clients.get(configHome)!==connection)return;
      if(this.store.peersForSession('codex',threadId).some(peer=>peer.enabled===false))continue;
      let value;
      try{value=await rpc.request('thread/read',{threadId,includeTurns:false},{timeout:remaining()});}
      catch(error){
        if(!(error instanceof RuntimeRecoveryHold)||!['native_thread_unconfirmed','native_thread_wedged'].includes(error.code))throw error;

        held??=error;continue;
      }
      const thread=value?.thread as CodexThread|undefined;
      if(thread?.id!==threadId||typeof thread.cwd!=='string'||!thread.cwd)throw new BridgeError('daemon_snapshot_incomplete','共享 daemon 返回的线程与读取目标不符。');
      if(thread.status?.type!=='notLoaded')threads.push(thread);
      else listed.delete(threadId);
    }
    if(this.closed||rpc.closed||this.clients.get(configHome)!==connection)return;
    remaining();

    if(connection.revision!==revision){if(held)throw held;return connection;}

    for(const observed of connection.threads)if(observedBefore.get(observed.id)!==observed)rememberThread(threads,observed);
    if(held){
      await this.applySnapshot(connection,threads,revision,false);

      throw held;
    }

    for(const [key,ended] of this.endedThreads)if(ended.home===configHome&&ended.pid===connection.pid&&
      ended.procStart===connection.procStart&&!listed.has(ended.id))this.endedThreads.delete(key);
    await this.applySnapshot(connection,threads,revision);
    if(connection.revision!==revision){connection.at=0;return connection;}
    connection.threads=threads;connection.at=Date.now();await this.endDead(configHome,connection);return connection;
  }
  async registration(configHome:string,runtime:{pid:number;procStart:string},sessionId:string,contextStart=false,configHomeExplicit?:boolean,guard?:()=>void,deadline?:number):Promise<RegisterInput>{
    if(this.store.peersForSession('codex',sessionId).some(peer=>peer.enabled===false))throw new BridgeError('member_disabled','该 Codex 成员的 nxbridge 已关闭。');


    const remaining=()=>{
      const ms=deadline===undefined?Infinity:Math.floor(deadline-performance.now()-150);
      if(ms<=0)throw new RuntimeRecoveryHold('native_thread_unconfirmed',codexRequestWaiting);
      return ms;
    };
    const budget=remaining(),opening=this.connection(configHome,runtime,configHomeExplicit);
    let timer:NodeJS.Timeout|undefined,connection:Connection|undefined;
    try{
      connection=deadline===undefined?await opening:await Promise.race([opening,new Promise<never>((_,reject)=>{
        timer=setTimeout(()=>reject(new RuntimeRecoveryHold('native_thread_unconfirmed',codexRequestWaiting)),budget);
      })]);
    }finally{clearTimeout(timer);}
    if(!connection)throw new BridgeError('daemon_unavailable','未找到当前配置目录的共享 daemon。');
    guard?.();
    const domain:DaemonDomain={address:connection.address,pid:connection.pid,procStart:connection.procStart,configHome:path.resolve(configHome),
      configHomeExplicit:configHomeExplicit??(sameLiteralPath(connection.configHome,configHome)?connection.configHomeExplicit:undefined)};
    const check:RegistrationCheck={keys:new Set(),ended:false};
    this.registrations.add(check);
    try{
      const chain:CodexThread[]=[];let id:string|undefined=sessionId;
      while(id){
        const key=this.threadKey(connection,id);
        if(check.keys.has(key))throw new BridgeError('unverified_parent','原生子线程父链存在循环。');
        check.keys.add(key);
        const timeout=Math.min(2000,remaining());

        if(id===sessionId&&connection.rpc instanceof CodexNativeRpc)connection.rpc.daemonActivity(sessionId);

        const thread=(await connection.rpc.request('thread/read',{threadId:id,includeTurns:false},{timeout}))?.thread as CodexThread|undefined;
        if(thread?.id!==id)throw new RuntimeRecoveryHold('native_thread_unconfirmed',codexRequestWaiting);
        if(contextStart&&id===sessionId&&!check.ended)this.endedThreads.delete(key);
        if(thread.status?.type==='notLoaded'||thread.ephemeral||this.endedThreads.has(key))throw new BridgeError('daemon_thread_ended','原生线程已结束或不属于可配对的持久会话。');
        chain.unshift(thread);id=parent(thread);
      }
      if(!chain[0]||!interactive(chain[0]))throw new BridgeError('unverified_parent','线程父链没有到达已核验的交互主会话。');
      const validate=()=>{guard?.();if(this.closed||connection.rpc.closed||this.clients.get(normalizedHome(configHome))!==connection||check.ended)throw new BridgeError('daemon_thread_ended','原生线程在核验期间已结束，请在当前线程重新交互。');};validate();

      if(chain.some(thread=>{const known=connection.threads.find(value=>value.id===thread.id);return!known||known.status?.type==='notLoaded';})){connection.revision++;connection.at=0;}
      for(const thread of chain)rememberThread(connection.threads,thread);
      let expectedBinding:RegisterInput['expectedBinding'];
      for(const thread of chain.slice(0,-1)){
        validate();
        const registered=await this.register({...daemonRegistration(thread,domain,chain[0].id),expectedBinding},guard);
        if(thread===chain[0]){
          const root=this.store.bindings.current(registered.id);
          if(!root||root.transitioning||root.key!==windowKey({host:'codex',...domain,threadId:thread.id}))
            throw new BridgeError('stale_context','主线程登记期间窗口已改变，请重新核验子线程。');
          expectedBinding={key:root.key,epoch:root.epoch};
        }
      }
      validate();
      return{...daemonRegistration(chain.at(-1)!,domain,chain[0].id),expectedBinding};
    }finally{this.registrations.delete(check);}
  }
  async sync():Promise<void>{
    const homes=new Map<string,boolean|undefined>([[this.config.codexHome??codexHome(),!!(this.config.codexHome||process.env.CODEX_HOME)]]);
    for(const endpoint of this.store.codexPatrolRoutes('daemon').endpoints)if(endpoint.configHome&&!homes.has(endpoint.configHome))homes.set(endpoint.configHome,endpoint.configHomeExplicit);
    await Promise.all([...homes].map(async([configHome,explicit])=>{try{await this.scan(configHome,undefined,false,explicit);}catch(error){if(this.closed)return;const failure=describeError(error);if(this.failures.get(configHome)!==failure){this.failures.set(configHome,failure);this.store.event('daemon.discovery.failed',{configHome,error:failure});}}}));
  }

  private partialRoot(domain:DaemonDomain,thread:CodexThread,peers:Peer[],retained?:Endpoint):boolean{
    if(thread.forkedFromId||this.store.bindings.related('codex',thread.id,retained?.peerId).length)return false;
    const key=windowKey({host:'codex',...domain,threadId:thread.id}),binding=this.store.bindings.get(key);
    if(!retained)return !peers.length&&!binding&&!this.store.setting('pendingCodex:'+key);
    const peer=peers[0],route=this.store.endpoint(retained.peerId);
    return peers.length===1&&peer?.id===retained.peerId&&peer.owner==='user'&&peer.kind==='root'&&
      ['ready','busy','needsHuman'].includes(peer.state)&&!!route&&!route.pendingContext&&route.address===domain.address&&
      wakeRoute(route)===wakeRoute(retained)&&binding?.active===true&&binding.epoch===retained.bindingEpoch;
  }

  retiredChildRoute(child:Peer,input:RegisterInput,binding:SessionBinding):Endpoint{
    const previous=child.rootBinding!,old=this.store.bindings.get(previous.key);
    const context=this.store.bindings.context(binding.peerId,previous.epoch);
    const root=this.store.peer(binding.peerId),route=this.store.endpoint(root.id);
    const endpoints=this.store.endpoints(child.id);
    const prior=endpoints.find(ep=>ep.daemon?.rootSessionId===binding.sessionId&&ep.pid&&ep.procStart&&ep.configHome&&
      windowKey({host:'codex',configHome:ep.configHome,pid:ep.pid,procStart:ep.procStart,threadId:binding.sessionId})===previous.key);
    if(!prior||child.state!=='offline'||child.pauseReason||endpoints.some(ep=>ep.active)||
      !old||old.epoch===previous.epoch&&(old.active||old.transitioning)||
      context?.sessionId!==binding.sessionId||!sameDirectory(context.configHome,binding.configHome))
      throw new BridgeError('stale_context','无法确认子线程原窗口已结束或属于同一登录，未更换绑定。');
    if(!route||root.sessionId!==binding.sessionId||route.bindingEpoch!==binding.epoch||
      !daemonMember(root,route,{...binding,address:input.endpoint.address},binding.sessionId)||!['ready','busy'].includes(root.state)||
      this.wakeAuthorization(root,route)?.binding.epoch!==binding.epoch)
      throw new BridgeError('stale_context','主线程当前没有有效的唤醒授权，未恢复子线程。');
    return prior;
  }

  private retireChild(peer:Peer,route:Endpoint):void{
    const active=this.store.endpoint(peer.id);
    if(peer.enabled===false||active?.epoch!==route.epoch||active.deliveryRevision!==route.deliveryRevision)return;
    this.store.transaction(()=>{
      this.store.deactivate(peer.id,route.epoch);
      if(peer.state!=='paused')this.store.updatePeer(peer.id,{state:'offline'});
    });
  }

  private observeChildren(domain:DaemonDomain,threads:CodexThread[],endpoints:Endpoint[],complete:boolean):void{
    const loaded=new Map(threads.map(thread=>[thread.id,thread]));
    const targets=new Set(threads.filter(thread=>parent(thread)&&thread.status?.type==='active').map(thread=>thread.id));
    for(const route of endpoints){
      const rootId=route.daemon?.rootSessionId;
      if(!rootId||route.bindingEpoch||!route.active)continue;
      this.store.faults.sync('daemon_endpoint:'+route.peerId,()=>{
        const peer=this.store.peer(route.peerId);
        if(peer.kind!=='subagent'||!peer.sessionId||!daemonMember(peer,route,domain,rootId))return;
        if(loaded.has(peer.sessionId)){
          targets.add(peer.sessionId);
          const lease=peer.rootBinding&&this.store.bindings.get(peer.rootBinding.key);
          if(!lease||lease.active&&lease.epoch===peer.rootBinding?.epoch)return;
        }

        if(!complete||this.store.peersForSession('codex',peer.sessionId).some(value=>value.enabled===false))return;
        this.retireChild(peer,route);
      });
    }
    for(const id of targets)this.store.faults.sync('daemon_thread:'+id,()=>{
      const chain:CodexThread[]=[],seen=new Set<string>();
      let thread=loaded.get(id);
      while(thread){
        if(thread.ephemeral||thread.status?.type==='notLoaded'||seen.has(thread.id)||this.endedThreads.has(this.threadKey(domain,thread.id)))return;
        const parentId=parent(thread);if(!parentId)break;
        seen.add(thread.id);chain.push(thread);thread=loaded.get(parentId);
      }
      if(!thread||!chain.length||!interactive(thread))return;
      const key=windowKey({host:'codex',...domain,threadId:thread.id}),binding=this.store.bindings.get(key);
      if(!binding?.active||binding.transitioning||binding.sessionId!==thread.id)return;
      const root=this.store.peer(binding.peerId),route=this.store.endpoint(root.id);
      if(!route||root.sessionId!==thread.id||route.bindingEpoch!==binding.epoch||!daemonMember(root,route,domain,thread.id)||
        !['ready','busy'].includes(root.state)||this.wakeAuthorization(root,route)?.binding.epoch!==binding.epoch)return;
      const login=threadDomain(domain,route),changes:RegisterInput[]=[];

      for(const child of chain.reverse()){
        const peers=this.store.peersForSession('codex',child.id),prior=peers[0];
        const input=daemonRegistration(child,login,thread.id);
        if(prior){
          if(peers.length!==1)throw new BridgeError('ambiguous_context','同一子线程有多个登记，无法确定原成员，暂不恢复。');
          if(prior.kind!=='subagent'||prior.parentId!==input.parentId||prior.rootPeerId!==root.id||
            prior.state==='paused'||prior.enabled===false)return;
          if(prior.rootBinding?.key!==key||prior.rootBinding.epoch!==binding.epoch){

            if(!complete||loaded.get(id)?.status?.type!=='active')return;
          }else{
            const active=this.store.endpoint(prior.id),previous=active??this.store.endpoints(prior.id).find(ep=>ep.epoch===input.endpoint.epoch);
            if(!previous||!active&&prior.state!=='offline'||previous.epoch!==input.endpoint.epoch||!daemonMember(prior,previous,domain,thread.id))return;
            if(active&&prior.state===input.state)continue;
          }
        }else if(loaded.get(id)?.status?.type!=='active')return;
        changes.push({...input,expectedBinding:{key,epoch:binding.epoch}});
      }
      if(changes.length)this.store.transaction(()=>{for(const input of changes)this.store.register(input);});
    });
  }

  async applySnapshot(domain:DaemonDomain,threads:CodexThread[],revision?:number,complete=true):Promise<void>{
    const roots=threads.filter(thread=>interactive(thread)&&!this.endedThreads.has(this.threadKey(domain,thread.id))),loaded=new Set(roots.map(thread=>thread.id));
    const connection=this.clients.get(normalizedHome(domain.configHome));
    const previous=new Map((connection?.threads??[]).map(thread=>[thread.id,thread]));
    const generationEndpoints=this.store.codexPatrolRoutes('daemon').endpoints.filter(endpoint=>sameGeneration(endpoint,domain));
    const old=generationEndpoints.filter(endpoint=>endpoint.bindingEpoch&&this.store.bindings.current(endpoint.peerId)?.epoch===endpoint.bindingEpoch);
    const current=()=>!this.closed&&(revision===undefined||connection===domain&&this.clients.get(normalizedHome(domain.configHome))===connection&&!connection.rpc.closed&&connection.revision===revision);
    for(const thread of roots){
      if(!current())return;
      await this.store.faults.run('daemon_thread:'+thread.id,async()=>{
      const peers=this.store.peersForSession('codex',thread.id);
      if(peers.some(peer=>peer.enabled===false))return;
      if(!current())return;
      const retained=old.find(endpoint=>this.store.peer(endpoint.peerId).sessionId===thread.id),login=threadDomain(domain,retained);
      const before=previous.get(thread.id),input=daemonRegistration(thread,login),prior=before?daemonRegistration(before,login):undefined;
      if(!prior||JSON.stringify(prior)!==JSON.stringify(input)||!retained){

        if(retained&&this.store.bindings.current(retained.peerId)?.transitioning)return;
        if(!complete&&!this.partialRoot(domain,thread,peers,retained))return;
        if(old.length&&!retained)observeDaemonContext(this.store,{sessionId:thread.id,cwd:thread.cwd},domain);
        const guard=complete?undefined:()=>{
          if(!current()||connection?.threads.find(value=>value.id===thread.id)!==before)
            throw new BridgeError('daemon_snapshot_changed','登记期间出现更新的线程证据，未使用旧观察。');
        };
        const peer=await this.register(input,guard);
        if(!current())return;
        const key='daemonContinuity:'+peer.id,continuity=this.store.setting<DaemonContinuity>(key);
        try{await captureDaemonLaunch(this.home,peer,input.endpoint,{guard:()=>this.lifetime.signal.throwIfAborted()});}catch(error){if(!this.closed)this.store.event('launch.daemon.capture.failed',{peerId:peer.id,code:(error as BridgeError).code??'capture_failed'});}
        if(!current())return;
        if(!complete){

          if(connection&&connection.threads.find(value=>value.id===thread.id)===before)rememberThread(connection.threads,thread);
          return;
        }
        if(continuity&&continuity.sessionId===thread.id&&continuity.configHome===normalizedHome(domain.configHome)&&continuity.generation!==domain.procStart){
          const pair=this.store.pairById(continuity.pairId);
          if(pair?.archived&&continuity.losses&&pairMemberIds(pair).every((id,index)=>!this.store.cooperationFor(id)&&this.store.setting<{id:string}>('pairLoss:'+id)?.id===continuity.losses![index]))this.store.restorePair(pair.id);
          this.store.setSetting(key,null);
        }
      }
      });
    }
    const children=()=>{
      if(!current())return;

      for(const observed of connection?.threads??[])if(previous.get(observed.id)!==observed)rememberThread(threads,observed);
      this.observeChildren(domain,threads,generationEndpoints,complete);
    };
    if(!complete)return children();


    for(const thread of roots.filter(thread=>thread.status?.type==='idle')){
      if(!current())return;
      const endpoint=old.find(endpoint=>this.store.peer(endpoint.peerId).sessionId===thread.id),peer=endpoint?this.store.peer(endpoint.peerId):undefined,binding=peer?this.store.bindings.current(peer.id):undefined,room=peer?this.store.cooperationFor(peer.id):undefined;
      if(!peer||!endpoint||!binding?.transitioning||binding.transitionReason!=='unknown'||!room||room.paused||!daemonWakeAuthorized(this.store,room,peer)||daemonContextChanged(this.store,peer,endpoint)||['paused','needsHuman'].includes(peer.state)||peer.enabled===false||!endpoint.active)continue;
      await this.register(daemonRegistration(thread,threadDomain(domain,endpoint)));
      if(!current())return;
      this.store.event('daemon.context.reopened',{peerId:peer.id,sessionId:thread.id});
    }
    if(!current())return;
    const metadata=new Map(threads.map(thread=>[thread.id,thread.forkedFromId]));
    const bindings=this.store.bindings.all(),leases=new Map(bindings.map(binding=>[binding.epoch,binding]));
    for(const endpoint of generationEndpoints){
      const binding=endpoint.bindingEpoch?leases.get(endpoint.bindingEpoch):undefined;
      if(binding?.peerId===endpoint.peerId&&!metadata.has(binding.sessionId))metadata.set(binding.sessionId,endpoint.daemon?.forkedFromId);
    }
    const descendant=(thread:CodexThread,id:string)=>{const seen=new Set<string>();let from=thread.forkedFromId;while(from&&!seen.has(from)){if(from===id)return true;seen.add(from);from=metadata.get(from);}return false;};
    const known=new Set(old.map(endpoint=>endpoint.peerId)),retained=this.store.codexPatrolRoutes('daemon').endpoints.filter(endpoint=>{
      if(known.has(endpoint.peerId)||!sameHome(endpoint,domain.configHome)||this.store.bindings.current(endpoint.peerId))return false;
      const binding=endpoint.bindingEpoch&&leases.get(endpoint.bindingEpoch);
      const peer=this.store.getPeer(endpoint.peerId),membership=peer&&this.store.cooperationFor(peer.id);
      if(!peer||!binding||binding.active||binding.sessionId!==peer.sessionId||!membership)return false;
      const continuity=this.store.setting<DaemonContinuity>('daemonContinuity:'+peer.id);
      const ended=sameGeneration(endpoint,domain)||!!continuity&&continuity.pairId===membership.id&&continuity.sessionId===peer.sessionId&&
        continuity.configHome===normalizedHome(domain.configHome)&&continuity.generation===endpoint.procStart&&
        (membership.kind==='pair'||membership.membershipId===continuity.membershipId);
      if(ended){
        known.add(endpoint.peerId);
        if(!metadata.has(binding.sessionId))metadata.set(binding.sessionId,endpoint.daemon?.forkedFromId);
      }
      return ended;
    });
    for(const endpoint of [...old,...retained]){
      this.store.faults.sync('daemon_endpoint:'+endpoint.peerId,()=>{
      if(!current())return;
      const active=this.store.bindings.current(endpoint.peerId);
      const before=active??(endpoint.bindingEpoch?leases.get(endpoint.bindingEpoch):undefined);
      if(!before||before.epoch!==endpoint.bindingEpoch)return;
      const peer=this.store.peer(endpoint.peerId);if(!peer.sessionId||loaded.has(peer.sessionId))return;
      if(peer.enabled===false||peer.owner!=='user'||before.sessionId!==peer.sessionId)return;
      const forks=roots.filter(thread=>descendant(thread,peer.sessionId!));
      const membership=this.store.cooperationFor(peer.id);
      if(membership&&forks.length===1){
        const next=forks[0]!,candidates=this.store.peersForSession('codex',next.id);
        const successors=candidates.flatMap(candidate=>{
          const binding=this.store.bindings.current(candidate.id);
          if(binding?.sessionId!==next.id||binding.transitioning)return [];
          return this.store.endpoints(candidate.id).filter(route=>route.active&&route.bindingEpoch===binding.epoch&&sameGeneration(route,domain));
        });
        const successor=successors.length===1?successors[0]:undefined;
        const otherHolder=this.store.endpoints(peer.id).some(route=>route.active&&(!route.daemon||!sameGeneration(route,domain))&&
          (route.bindingEpoch===undefined||route.bindingEpoch===before.epoch));
        if(successor&&!otherHolder&&!this.store.hasPairHistory(successor.peerId)&&sameDirectory(peer.cwd,next.cwd)){
          const input=daemonRegistration(next,threadDomain(domain,successor)),observed=successor.codexPermissionObservation;
          const evidence=observed?(observed.context===codexEvidenceContext(next.id,successor)?observed.value:undefined):successor.codexPermission??successor.daemon;
          this.store.transaction(()=>{
            this.store.deactivate(peer.id);
            Object.assign(input.endpoint.daemon!,{sandbox:evidence?.sandbox,approval:evidence?.approval,autoReview:evidence?.autoReview});
            this.store.adopt(peer.id,input,successor.peerId);
            this.store.rotateContext(peer.id,before,'fork',{continuation:true});
            this.store.updatePeer(peer.id,{permission:daemonPermission(evidence??{})});
            this.store.setSetting('daemonContinuity:'+peer.id,null);
            this.store.event('daemon.fork.inherited',{peerId:peer.id,from:peer.sessionId,sessionId:next.id});
          });return;
        }
      }
      if(active)this.endPeer(peer,endpoint);
      });
    }
    children();
  }
  nativeInteraction(peer:Peer):void{
    const endpoint=this.store.endpoint(peer.id);if(peer.host==='codex'&&['root','fork'].includes(peer.kind)&&endpoint?.daemon)observeDaemonContext(this.store,peer,endpoint);
  }
  private endPeer(peer:Peer,endpoint:Endpoint):boolean{
    if(peer.enabled===false)return false;
    return this.store.transaction(()=>{
      const binding=this.store.bindings.current(peer.id);
      const {epoch}=endpoint;
      if(!binding||binding.sessionId!==peer.sessionId||binding.epoch!==endpoint.bindingEpoch||!this.store.endpoints(peer.id).some(current=>wakeRoute(current)===wakeRoute(endpoint)))return false;

      if(peer.kind!=='subagent'&&!binding.transitioning)this.store.endBoundContext(binding,'unknown',Date.now(),{preserveQuestions:true});
      this.store.deactivate(peer.id,epoch);this.store.updatePeer(peer.id,{state:'offline'});
      this.store.bindings.save({...binding,active:false,transitioning:false});
      this.store.selections.invalidate(peer.id);
      if(this.store.cooperationFor(peer.id))closeHostedWindow(this.store,peer,epoch);
      return true;
    });
  }
  async ended(peer:Peer):Promise<void>{
    const binding=this.store.bindings.current(peer.id);
    if(!binding||binding.sessionId!==peer.sessionId)return;
    const endpoint=this.store.endpoints(peer.id).find(route=>route.bindingEpoch===binding.epoch&&route.daemon);
    if(!endpoint?.configHome||!endpoint.pid||!endpoint.procStart)return;
    const home=normalizedHome(endpoint.configHome),connection=this.clients.get(home);
    if(this.store.setting('daemonContinuity:'+peer.id))this.store.setSetting('daemonContinuity:'+peer.id,null);
    const key=this.threadKey({configHome:endpoint.configHome,pid:endpoint.pid,procStart:endpoint.procStart},peer.sessionId!);
    this.endedThreads.set(key,{home,pid:endpoint.pid,procStart:endpoint.procStart,id:peer.sessionId!});

    for(const check of this.registrations)if(check.keys.has(key))check.ended=true;
    if(connection&&sameGeneration(endpoint,connection)){
      const complete=connection.at!==0;
      connection.revision++;connection.at=0;
      if(complete){await this.applySnapshot(connection,connection.threads.filter(thread=>thread.id!==peer.sessionId),connection.revision);return;}
    }
    this.endPeer(peer,endpoint);
  }
  close():void{this.closed=true;this.submissions.pause();this.lifetime.abort();for(const connection of this.clients.values())connection.rpc.close();this.clients.clear();this.wakeChecks.clear();}
  async reconcile(peer:Peer,endpoint:Endpoint,options:{since?:number}={}):Promise<CodexContextReceipt[]>{
    if(this.store.peer(peer.id).enabled===false)return[];
    if(!endpoint.configHome)return[];const connection=await this.scan(endpoint.configHome,undefined,false,endpoint.configHomeExplicit);if(!connection||connection.pid!==endpoint.pid||connection.procStart!==endpoint.procStart)return[];
    const thread=await readCodexThread(connection.rpc,peer.sessionId!);
    const history=await readCodexHistory(thread.path,peer.sessionId!,options.since===undefined?{tail:true}:{since:options.since});
    if(this.closed)return[];
    this.store.setSetting('codexHistoryCompatibility:'+peer.id,{status:history.status,...(history.reason?{reason:history.reason}:{})});
    return history.receipts;
  }
}
