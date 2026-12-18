import {randomUUID} from 'node:crypto';
import {setTimeout as delay} from 'node:timers/promises';
import type {Peer} from '../../types.js';
import type {Store} from '../../storage/store.js';
import type {NativeControls} from '../../hosts/native-controls.js';
import type {CodexAdapter,CodexThread} from '../../hosts/codex/adapter.js';
import type {CodexTurnControl} from '../../hosts/codex/codex-turn-control.js';
import {codexRuntimeRoute} from '../../hosts/codex/codex-lineage.js';
import {codexHttpStatus,codexLoginRejection,codexImageRejection,MODEL_LOG_INTERVAL_MS,providerBlocked} from '../../hosts/codex/codex-model-request.js';
import {codexThreadIdle} from '../../hosts/codex/codex-thread-state.js';
import {BridgeError,describeError} from '../../shared/errors.js';
import {QUIET_MS} from '../../shared/status-visibility.js';
import type {BrokerHealthCoordinator} from '../health/coordinator.js';
import {codexInputScope,type CodexRecoveryFence} from '../health/codex-input.js';
import type {TurnHealth,TurnHealthTracker} from '../health/turn-health.js';
import type {CodexTurnStatuses} from './codex-turn-status.js';
import {activeTurnRoutes,turnTarget,turnFamily,type RecoveryTarget} from './codex-turn-target.js';

interface Ports {
  store:Store;adapter:CodexAdapter;daemons:Pick<CodexAdapter,'withTurnControl'>;controls:NativeControls;tracker:TurnHealthTracker;
  health:BrokerHealthCoordinator;rows:CodexTurnStatuses;
  available:(peer:Peer)=>boolean;
}
interface Request {
  request_id:string;peer_id:string;turn_id:string;session_id:string;pair_id:string;
}
interface Run {
  request:Request;scope:string;since:number;

  submittedTurn?:string;previousTurn?:string;phase:'interrupting'|'confirming'|'starting'|'running'|'backoff'|'uncertain';
  resumeAt?:number;terminalAt?:number;
}
interface Watch {scope:string;turnId:string;since:number;progress:number}
const runKey=(id:string)=>'codexTurnRun:'+id;
const fenceKey=(id:string)=>'codexRecoveryFence:'+id;
const failedKey=(id:string)=>'codexFailedRecovery:'+id;
const expectedTurn=(run:Run)=>run.submittedTurn??run.request.turn_id;
const previousTurn=(run:Run)=>run.submittedTurn?(run.previousTurn??run.request.turn_id):undefined;
const superseded=(run:Run,turnId:string|undefined)=>!!turnId&&turnId!==expectedTurn(run)&&turnId!==previousTurn(run);
const temporary=(code?:number)=>code!==undefined&&(code===408||code>=500&&code<600);
const continuation='nxbridge recovery: continue the previously authorized task in this same thread. First inspect partial file changes, command sessions and messages. Work may already have completed or may still be running. Do not repeat completed actions or replay requests with an unknown outcome. Verify what remains and continue from durable evidence. No new permission is granted.';

function providerHold(health?:TurnHealth){
  if(health?.loginRejection||health?.retry?.loginRejection||health?.modelRequest?.kind==='auth')
    return new BridgeError('login_required','模型服务拒绝了登录凭据，请先在原生窗口重新登录。');
  if(health?.retry?.statusCode===429||health?.modelRequest?.kind==='quota')
    return new BridgeError('quota_exceeded','模型服务限流或额度不足，请等额度恢复后再查看当前轮次。');
}

function blocked(health?:TurnHealth){
  if(health?.state==='needsHuman'||health?.humanRequests?.length)
    return new BridgeError('turn_waiting','请先在原生窗口答复审批或输入请求，再查看当前轮次。');
  const hold=providerHold(health);
  if(hold)return hold;
  if(!health||['failed','ready'].includes(health.state))
    return new BridgeError('turn_changed','原生轮次已经结束或已变化，请重新预览当前线程。');
  if(health.progressEvidence===false||health.imageRejection)
    return new BridgeError('progress_unverified','无法确认原生轮次的工作状态，请在原窗口核对当前任务。');
}


export function transientRetry(health:TurnHealth|undefined){
  if(!health||health.tools.length||blocked(health))return;
  const log=health.modelRequest,retry=health.retry;
  if(log&&log.at>=(retry?.at??0)){
    if(providerBlocked(health)&&(temporary(log.statusCode)||log.kind==='network'||log.kind==='timeout'))return log.at;
    return;
  }
  if(retry?.at&&temporary(retry.statusCode)&&retry.at>=health.lastProgressAt)return retry.at;
}

function failedTemporarily(thread:CodexThread,health?:TurnHealth){
  const latest=thread.turns?.at(-1),status=codexHttpStatus(latest?.error);
  if(!health||health.turnId!==latest?.id||providerHold(health)||health.imageRejection||
    codexLoginRejection(latest?.error)||codexImageRejection(latest?.error))return false;
  if(status)return temporary(status);

  const info=latest.error?.codexErrorInfo;
  if(info!=null&&!(info.httpConnectionFailed||info.responseStreamConnectionFailed||
    info.responseStreamDisconnected||info.responseTooManyFailedAttempts))return false;
  const log=health.modelRequest;

  return log?.state==='failed'&&(log.terminal||info!=null||log.at>=health.lastProgressAt)&&
    (temporary(log.statusCode)||log.kind==='network'||log.kind==='timeout');
}

export class CodexTurnRecovery {
  private watches=new Map<string,Watch>();
  private running=new Set<string>();
  private nextCheck=0;
  private patrolling=false;
  constructor(private ports:Ports){}


  rebindChild(peer:Peer,previousAddress:string,address:string){
    const {store,tracker,rows}=this.ports,id=peer.id;
    if(this.running.has(id))throw new BridgeError('recovery_already_requested','原子线程的恢复操作尚未结束，暂不切换绑定。');
    store.deleteSetting(runKey(id));
    store.afterCommit('daemon_child_rebind',()=>{
      this.watches.delete(id);rows.clear(id);
      tracker.forgetThread(previousAddress,peer.sessionId!);
      if(address!==previousAddress)tracker.forgetThread(address,peer.sessionId!);
    });
  }

  private transport(target:RecoveryTarget){
    return target.endpoint.daemon?this.ports.daemons:this.ports.adapter;
  }

  private guard(target:RecoveryTarget,caller?:()=>boolean){
    const {store,controls,available}=this.ports,{root,peer}=target;
    const current=controls.observe(root.id);
    return()=>{
      const member=store.getPeer(peer.id);
      if(!member||!current()||caller&&!caller())throw new BridgeError('session_changed','恢复期间原有成员身份已改变。');
      const fresh=turnTarget(store,member,root);
      if(fresh.membership.paused||!available(fresh.root)||peer.id!==root.id&&!available(member)||
        fresh.endpoint.pendingContext||fresh.rootEndpoint.pendingContext||
        store.questions(true).some(q=>q.from===peer.id||q.to===peer.id||q.from===root.id||q.to===root.id))
        throw new BridgeError('turn_waiting','成员尚未就绪，请先处理原窗口中的待答问题、审批或会话切换。');
      if(target.scope!==fresh.scope)throw new BridgeError('session_changed','恢复期间线程、父链或原生线路已改变。');
    };
  }

  private current(target:RecoveryTarget){
    const {peer,healthEndpoint:endpoint}=target;
    return this.ports.health.modelRequestHealth(peer,endpoint,this.ports.tracker.get(endpoint.address,peer.sessionId!));
  }

  private async probe(target:RecoveryTarget,control:CodexTurnControl,patrol=false){
    const {peer,healthEndpoint:endpoint}=target;
    let snapshot:CodexThread|undefined;
    const health=await this.ports.health.probeTurnHealth(peer,endpoint,patrol?'patrol':undefined,
      async()=>snapshot=await control.read(true));
    if(!snapshot)throw new BridgeError('progress_unverified','未收到原生线程状态，未提交恢复操作。');
    const thread=snapshot,turn=thread.turns?.at(-1);
    return{health,thread,turn,active:turn?.id===health?.turnId&&turn?.status==='inProgress'&&
      thread.status?.type==='active'&&!thread.status.activeFlags?.length&&thread.progressEvidence===true};
  }

  private duplicate(target:RecoveryTarget,turnId:string){
    const old=this.ports.store.setting<CodexRecoveryFence>(fenceKey(target.peer.id));
    return old?.sessionId===target.peer.sessionId&&old.turnId===turnId;
  }


  failedRequest(peer:Peer,turnId:string){
    const previous=this.ports.store.setting<{sessionId:string;turnId:string;noticeId?:string}>(failedKey(peer.id));
    if(previous?.sessionId===peer.sessionId&&previous.turnId===turnId)return previous;
    const run=this.ports.store.setting<Run>(runKey(peer.id));
    if(run&&run.request.session_id===peer.sessionId&&
      (previousTurn(run)===turnId||expectedTurn(run)===turnId&&['starting','uncertain','interrupting'].includes(run.phase)))
      return {sessionId:peer.sessionId,turnId,noticeId:undefined};
  }

  claimFailed(peer:Peer,turnId:string,requestId:string,noticeId:string){
    if(this.failedRequest(peer,turnId)||this.running.has(peer.id))
      throw new BridgeError('recovery_already_requested','这个线程正在处理恢复请求，未重复提交。');
    const {store}=this.ports;
    const run=store.setting<Run>(runKey(peer.id));
    if(run?.request.session_id===peer.sessionId&&run?.submittedTurn===turnId)this.clear(peer.id);
    store.setSetting(failedKey(peer.id),{sessionId:peer.sessionId,turnId,noticeId,requestId,requestedAt:Date.now()});
  }

  async preview(target:RecoveryTarget){
    const {peer,healthEndpoint:endpoint,membership}=target;
    const identity={thread_id:peer.sessionId!,session_id:peer.sessionId!,peer_id:peer.id,kind:peer.kind,pair_id:membership.id,membership_id:membership.membershipId??undefined,
      runtime:endpoint.pid&&endpoint.procStart?{pid:endpoint.pid,procStart:endpoint.procStart}:undefined};
    const check=this.guard(target);
    let health=this.current(target);
    try{
      check();
      const read=await this.transport(target).withTurnControl(target,control=>this.probe(target,control));
      health=read.health;check();
      const hold=blocked(health);
      if(hold)throw hold;
      if(!read.active||!health)throw new BridgeError('turn_changed','原生轮次已经结束或不可核验，请在原窗口核对当前任务。');
      if(this.duplicate(target,health.turnId)||this.running.has(peer.id))
        throw new BridgeError('recovery_already_requested','本轮已有恢复请求，请在状态中查看进展。');
      return{...identity,health,turn_id:health.turnId,action:'recover_turn',
        message:'Interrupt only this turn, then check partial work and continue in the same thread. No process restart.'+
          (health.tools.length?' A tool is active. Work may still be running after interruption.':''),
        recoveryCommand:`nxbridge recover codex --member ${peer.id} --turn ${health.turnId}`};
    }catch(error){
      return{...identity,health,turn_id:health?.turnId,action:null,recoveryCommand:null,
        recoveryBlocked:(error as {code?:string}).code??'native_work_unverified',message:describeError(error)};
    }
  }

  private async family(root:Peer,routes?:ReturnType<typeof activeTurnRoutes>){
    const {store,adapter}=this.ports;
    let family=turnFamily(store,root,undefined,routes);
    const target=family.find(t=>t.peer.id===root.id);
    let loaded:ReadonlySet<string>|undefined;
    if(target&&!target.endpoint.daemon&&adapter.discoverTurnChildren){
      try{
        const check=this.guard(target);
        check();
        const known=new Set(family.map(t=>t.peer.sessionId!));
        loaded=await adapter.discoverTurnChildren(root,target.endpoint,known);
        check();
        if([...loaded].some(id=>!known.has(id)))family=turnFamily(store,root);
      }catch{

      }
    }

    return family.filter(t=>t.peer.id===root.id||t.peer.state==='busy'||loaded?.has(t.peer.sessionId!)||
      store.setting<Run>(runKey(t.peer.id))||this.current(t)?.retry);
  }

  async targets(root:Peer,threadId:string){
    const known=turnFamily(this.ports.store,root,threadId);
    if(known.length)return known;
    return (await this.family(root)).filter(target=>target.peer.sessionId===threadId);
  }

  async previews(root:Peer,childrenOnly=false){
    const targets=await this.family(root);
    const rows:Awaited<ReturnType<CodexTurnRecovery['preview']>>[]=[];
    for(const target of targets)if(!childrenOnly||target.peer.id!==root.id)rows.push(await this.preview(target));
    if(!childrenOnly&&!rows.length)return[{peer_id:root.id,thread_id:root.sessionId,kind:root.kind,
      action:null,recoveryCommand:null,recoveryBlocked:'unowned_runtime',
      message:'Cannot verify a native connection to this member. Check the current task in its original window.'}];
    return rows;
  }

  private record(target:RecoveryTarget,run:Run){
    const {store,rows}=this.ports,id=target.peer.id;
    store.setSetting(runKey(id),run);
    if(run.phase==='running')rows.clear(id);
    else rows.set(target,run.submittedTurn??run.request.turn_id,run.since,{
      state:run.phase==='starting'?'resuming':run.phase==='interrupting'?'confirming':run.phase,
      ...(run.resumeAt?{resume_at:run.resumeAt}:{}),
    });
  }

  private receipt(run:Run,state:'stopped'|'uncertain'|'pending'|'submitted'){
    const result={...run.request,state,recovered:state==='submitted',action:'interrupt_stalled',
      ...(run.submittedTurn?{continued_turn_id:run.submittedTurn}:{}),
      text:state==='submitted'?'原轮次已中断，已在原线程发出核对进度并继续的指令。':
        state==='pending'?'正在核对原生中断结果或等待续跑，系统会继续检查。':
        state==='uncertain'?'暂时无法确认请求结果，不会重复提交。请核对原线程的状态。':'原轮次或会话已变化，没有追加继续指令。'};
    this.ports.store.setSetting('codexRecovery:'+run.request.request_id,result);
    return result;
  }

  private clear(id:string){
    this.ports.store.deleteSetting(runKey(id));this.ports.rows.clear(id);this.watches.delete(id);
  }

  private async exclusive<T>(target:RecoveryTarget,work:(control:CodexTurnControl,commit:()=>void)=>Promise<T>){
    const id=target.peer.id;
    if(this.running.has(id))throw new BridgeError('recovery_already_requested','这个线程正在核对恢复状态，请勿重复提交。');
    this.running.add(id);
    try{
      return await this.ports.controls.run({operation:'resume',memberId:target.root.id,sessionId:target.peer.sessionId!},
        commit=>this.transport(target).withTurnControl(target,control=>work(control,commit)));
    }finally{this.running.delete(id);}
  }

  async explicit(target:RecoveryTarget,turnId:string,requestId:string,reason:string,caller?:()=>boolean){
    const check=this.guard(target,caller);
    check();
    const baseline=this.current(target);
    return this.exclusive(target,async(control,commit)=>{
      check();
      const read=await this.probe(target,control);
      check();
      if(read.turn?.id!==turnId||read.health?.turnId!==turnId)
        throw new BridgeError('turn_changed','原生当前轮次已改变或结束，未执行中断。');
      const hold=blocked(read.health);
      if(hold)throw hold;
      if(!read.active)throw new BridgeError('turn_changed','原生当前轮次已改变或结束，未执行中断。');
      if(baseline?.turnId===turnId&&baseline.lastProgressAt!==read.health.lastProgressAt)
        throw new BridgeError('turn_recovered','核验期间发现新进展，未执行中断。');
      return this.interrupt(target,control,read.health,requestId,reason,check,commit);
    });
  }

  private async interrupt(target:RecoveryTarget,control:CodexTurnControl,health:TurnHealth,requestId:string,reason:string,
    check:()=>void,commit:()=>void,automatic?:Watch){
    const {store}=this.ports,{peer,endpoint,root,membership}=target,id=peer.id,turnId=health.turnId;
    const request={request_id:requestId,peer_id:id,pair_id:membership.id,session_id:peer.sessionId!,turn_id:turnId};
    const run:Run={request,scope:target.scope,since:automatic?.since??Date.now(),phase:'interrupting'};
    const fence:CodexRecoveryFence={requestId,turnId,sessionId:request.session_id,route:codexRuntimeRoute(endpoint),endpointEpoch:endpoint.epoch,
      pairId:membership.id,membershipId:membership.membershipId,interruptScope:codexInputScope(store,peer,endpoint),
      rootId:root.id,rootScope:codexInputScope(store,root,target.rootEndpoint),direct:true};
    const before=()=>{
      check();
      if(this.duplicate(target,turnId))throw new BridgeError('recovery_already_requested','本轮已有恢复请求，未重复中断。');
      const live=this.current(target);
      if(!live||live.turnId!==turnId||blocked(live)||live.lastProgressAt!==health.lastProgressAt||
        automatic&&!this.due(automatic,live))
        throw new BridgeError('turn_recovered','提交前轮次、进展或重试状态已改变，未执行中断。');
    };
    before();
    try{
      await control.interrupt(turnId,before,()=>{
        commit();
        store.transaction(()=>{
          store.setSetting(fenceKey(id),fence);this.record(target,run);
          store.setSetting('codexRecovery:'+requestId,{...request,state:'interrupting'});
          store.event('codex.turn.interrupt',{peerId:id,turnId,requestId,automatic:!!automatic,reason});
        });
      });
    }catch(error){
      if(store.setting<CodexRecoveryFence>(fenceKey(id))?.requestId===requestId){
        if((error as {uncertain?:boolean}).uncertain===false){
          store.deleteSetting(fenceKey(id));this.clear(id);this.receipt(run,'stopped');
        }else{run.phase='uncertain';this.record(target,run);this.receipt(run,'uncertain');}
      }
      throw error;
    }
    run.phase='confirming';
    store.transaction(()=>{store.setSetting(fenceKey(id),{...fence,acknowledged:true});this.record(target,run);this.receipt(run,'pending');});
    this.watches.delete(id);
    const deadline=performance.now()+5000;
    do{

      if(superseded(run,this.current(target)?.turnId)){this.clear(id);return this.receipt(run,'stopped');}
      const revision=this.ports.tracker.revision(endpoint.address,request.session_id);
      let thread:CodexThread;
      try{thread=await control.read();}
      catch{return this.receipt(run,'pending');}
      const last=thread.turns?.at(-1);

      if(last?.id===turnId&&last.status==='interrupted'&&codexThreadIdle(thread))
        this.ports.tracker.read(endpoint.address,thread,revision);
      if(last?.id!==turnId||last.status!=='inProgress'&&last.status!=='interrupted'||codexThreadIdle(thread))
        return await this.reconcile(target,run,control,thread,check,commit)??this.receipt(run,'pending');
      if(performance.now()>=deadline)break;
      await delay(100);
    }while(true);
    return this.receipt(run,'pending');
  }

  private async reconcile(target:RecoveryTarget,run:Run,control:CodexTurnControl,thread:CodexThread,check:()=>void,commit:()=>void){
    const {peer}=target,id=peer.id,latest=thread.turns?.at(-1);
    const expected=expectedTurn(run);
    const stop=()=>{this.clear(id);if(run.phase!=='running')return this.receipt(run,'stopped');};
    const live=this.current(target);
    if(superseded(run,live?.turnId)||superseded(run,latest?.id))return stop();
    if(!latest||latest.id!==expected)return;
    if(live?.turnId===expected&&live.completion==='completed')return stop();
    if(latest.status==='inProgress'){
      if(run.terminalAt!==undefined){delete run.terminalAt;this.record(target,run);}
      if(run.phase==='running'&&transientRetry(live)!==undefined)
        this.ports.rows.set(target,expected,run.since,{state:'native_retry'});
      else if(run.phase==='running')this.ports.rows.clear(id);
      return;
    }
    if(!codexThreadIdle(thread)||live?.tools.length||live?.humanRequests?.length||live?.state==='needsHuman')return;

    if(run.phase==='running'&&latest.status==='interrupted'){
      if(run.terminalAt===undefined){run.terminalAt=Date.now();this.record(target,run);return;}
      if(Date.now()-run.terminalAt<MODEL_LOG_INTERVAL_MS)return;
    }
    if(latest.status!==(run.submittedTurn?'failed':'interrupted')||providerHold(live)||live?.imageRejection)return stop();

    if(live?.turnId!==expected||live.completion!==latest.status)return;
    if(run.phase==='running'){
      if(!failedTemporarily(thread,live)){

        if(!codexHttpStatus(latest.error)&&!live?.loginRejection&&!live?.imageRejection&&!live?.modelRequest){
          if(run.terminalAt===undefined){run.terminalAt=Date.now();this.record(target,run);return;}
          if(Date.now()-run.terminalAt<MODEL_LOG_INTERVAL_MS)return;
        }
        return stop();
      }
      this.backoff(target,run);
      return;
    }
    if(run.phase==='backoff'&&run.resumeAt!>Date.now())return;
    if(run.submittedTurn&&!failedTemporarily(thread,live))return stop();
    check();
    const before=(snapshot?:CodexThread)=>{
      check();
      const fresh=this.current(target);
      if(fresh?.turnId!==expected||fresh.completion!==latest.status||fresh.tools.length||fresh.humanRequests?.length||
        fresh.state==='needsHuman'||providerHold(fresh)||fresh.imageRejection||fresh.lastProgressAt!==live.lastProgressAt||
        run.submittedTurn&&(!snapshot||!failedTemporarily(snapshot,fresh)))
        throw new BridgeError('turn_changed','原会话已有新任务，未重复提交。');
    };
    let turnId:string;
    try{
      turnId=await control.start('Previous turn '+expected+'. '+continuation,before,()=>{
        commit();run.phase='starting';delete run.resumeAt;this.record(target,run);
      },{id:expected,status:latest.status});
    }catch(error){
      if((error as {code?:string}).code==='turn_changed')return stop();
      if(run.phase!=='starting'||(error as {uncertain?:boolean}).uncertain===false){
        this.backoff(target,run);return this.receipt(run,'pending');
      }
      run.phase='uncertain';this.record(target,run);
      return this.receipt(run,'uncertain');
    }

    run.phase='running';run.previousTurn=expected;run.submittedTurn=turnId;delete run.resumeAt;delete run.terminalAt;
    this.record(target,run);
    return this.receipt(run,'submitted');
  }

  private backoff(target:RecoveryTarget,run:Run){
    run.phase='backoff';run.resumeAt=Date.now()+15*60*1000;
    this.record(target,run);
  }

  private due(watch:Watch,health:TurnHealth){
    const evidence=transientRetry(health),now=Date.now();
    return watch.turnId===health.turnId&&health.lastProgressAt===watch.progress&&evidence!==undefined&&
      evidence>=watch.since+QUIET_MS&&now>=evidence&&now-evidence<60000;
  }

  private async inspect(target:RecoveryTarget){
    const {peer}=target,id=peer.id,{store,rows}=this.ports;
    if(this.running.has(id))return;
    const prior=store.setting<Run>(runKey(id)),check=this.guard(target);
    let known=this.current(target);

    const subscribed=peer.kind!=='subagent'&&!target.endpoint.daemon&&this.ports.adapter.hasSubscription(peer,target.endpoint);
    if(!prior&&subscribed&&known&&!known.retry&&!known.modelRequest?.blocking){
      this.watches.delete(id);rows.clear(id);return;
    }
    try{
      check();

      if(prior&&(prior.scope!==target.scope||superseded(prior,known?.turnId))){this.clear(id);return;}
      const waiting=prior?.phase==='backoff'&&prior.resumeAt!>Date.now();
      if(waiting&&subscribed&&known?.turnId===expectedTurn(prior)){
        rows.set(target,expectedTurn(prior),prior.since,{state:'backoff',resume_at:prior.resumeAt});
        return;
      }
      if(prior&&(prior.phase==='interrupting'||prior.phase==='starting')){
        prior.phase='uncertain';this.record(target,prior);this.receipt(prior,'uncertain');
      }
      await this.exclusive(target,async(control,commit)=>{
        if(prior&&superseded(prior,this.current(target)?.turnId)){this.clear(id);return;}
        if(prior?.phase==='uncertain'||waiting){

          const latest=(await control.read()).turns?.at(-1);
          check();
          if(superseded(prior,latest?.id)||latest?.id===expectedTurn(prior)&&latest.status==='completed'||
            superseded(prior,this.current(target)?.turnId))this.clear(id);
          else rows.set(target,expectedTurn(prior),prior.since,waiting?{state:'backoff',resume_at:prior.resumeAt}:{state:'uncertain'});
          return;
        }
        const {health,thread,active}=await this.probe(target,control,true);
        known=health;
        check();
        if(prior){
          if(prior.phase==='confirming')rows.set(target,prior.request.turn_id,prior.since,{state:'confirming'});
          await this.reconcile(target,prior,control,thread,check,commit);
          return;
        }
        const evidence=transientRetry(health);
        if(!active||!health||evidence===undefined||this.duplicate(target,health.turnId)){
          this.watches.delete(id);rows.clear(id);return;
        }
        const previous=this.watches.get(id);
        const watch=previous?.scope===target.scope&&previous.turnId===health.turnId&&previous.progress===health.lastProgressAt?
          previous:{scope:target.scope,turnId:health.turnId,progress:health.lastProgressAt,since:Date.now()};
        this.watches.set(id,watch);
        rows.set(target,health.turnId,watch.since,{state:'observing'});
        if(this.due(watch,health))
          await this.interrupt(target,control,health,randomUUID(),'持续收到临时服务错误且没有新进展',check,commit,watch);
      });
    }catch(error){
      const watch=this.watches.get(id);
      if(prior&&prior.scope!==target.scope||watch&&watch.scope!==target.scope)return;
      if(!prior)this.watches.delete(id);
      if(prior||watch||known&&transientRetry(known)!==undefined){
        const turnId=prior?.submittedTurn??prior?.request.turn_id??watch?.turnId??known!.turnId;
        rows.set(target,turnId,prior?.since??watch?.since??known!.lastProgressAt,
          {state:'blocked',reason:(error as {code?:string}).code??'native_work_unverified'});
      }
    }
  }


  async patrol(){
    const now=Date.now();
    if(this.patrolling||this.nextCheck>now&&this.nextCheck-now<=30000)return;
    this.nextCheck=now+30000;
    this.patrolling=true;
    try{await this.inspectActive();}finally{this.patrolling=false;}
  }

  private async inspectActive(){
    const {store,rows}=this.ports,active=new Set<string>();
    const roots=new Set([...store.pairs().map(pair=>pair.codex),...store.activeGroupMembers()]);
    const routes=store.withObservation(()=>activeTurnRoutes(store));
    const work=roots.values();
    const worker=async()=>{
      for(const id of work){
        const root=store.getPeer(id);
        if(root?.host!=='codex'||root.enabled===false)continue;
        for(const target of await this.family(root,routes)){
          if(target.peer.id===root.id&&root.state!=='busy'&&!store.setting<Run>(runKey(root.id))&&!this.current(target)?.retry)continue;
          active.add(target.peer.id);
          await this.inspect(target);
        }
      }
    };
    await Promise.all(Array.from({length:Math.min(2,roots.size)},worker));
    for(const id of this.watches.keys())if(!active.has(id))this.watches.delete(id);
    rows.prune(active);
  }
}
