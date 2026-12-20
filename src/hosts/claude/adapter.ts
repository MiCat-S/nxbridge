import {NativeControls} from '../native-controls.js';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import { EventEmitter } from 'node:events';
import {BridgeError} from '../../shared/errors.js';
import {type BridgeConfig,type DeliveryResult,type Endpoint,type Peer,type RegisterInput} from '../../types.js';
import {bridgeHome} from '../../shared/local-paths.js';
import {delay} from '../../shared/time.js';
import {remainingTime} from '../../shared/time-budget.js';
import {readJson,sameDirectory} from '../../shared/files.js';
import {readJsonAfterWrite} from '../../shared/file-observation.js';
import {runCli} from '../../process/host-command.js';
import { launchDiagnostics, prepareOwnedLaunch, recordHostLaunch, selectHostLaunch } from '../host-launch.js';
import {isClaudeNpmEntry} from '../host-image.js';
import {claudeBinaryImage,claudeNpmEntry,claudeProcessEntry} from '../../process/claude-entry.js';
import {claudeLaunchAffinity,claudeLaunchExecutable,claudeRestoreAffinity,requireClaudeLogin,type ClaudeLaunchAffinity} from './launch-affinity.js';
import {sameLiteralPath} from '../launch-profiles.js';
import {isLoaderEnvironment} from '../../config/launch-options.js';
import { selectSessionLaunch } from '../session-launch.js';
import {claudeBackgroundHost,liveProcess,processGeneration,processIdentity,processAncestors,processArguments,matchesProcess,type ProcessIdentity} from '../../process/process.js';
import type { CommonHostOps, DeliveryMessage, EffectiveModelProfile, HostRuntimeProbe, ProfileApplyOptions } from '../host-contract.js';
import { deliverClaudeInbox, type SessionRecord } from './claude-inbox.js';
import { ClaudeReplySockets } from './claude-reply-sockets.js';
import { claudeBackground, claudeBackgroundMode, claudeLaunchKey, probeClaudeBackground, saveClaudeBackground, requireClaudeBackground, CLAUDE_UNRESOLVED_LAUNCH_NOTICE } from './claude-capability.js';
import { assertClaudeChildRelease, assertClaudeChildStopGeneration, claudeChild, claudeChildGeneration, claudeChildRestoreAffinity, childCall, ensureClaudeChild, findClaudeChild, launchChild, reconcileClaudeChildStart, retireClaudeChild, stopClaudeChild, type BeforeClaudeLaunch, type ClaudeChildRecord, type ClaudeChildLaunchAffinity, type ClaudeChildStopGeneration } from './claude-child.js';
import {assertSessionOwner,assertWorkerMode,canResumeNatively,claudeModePending,nativeHandback,workerExited} from './claude-mode.js';
import {assertClaudeUnwatched} from './claude-session.js';
import {probePeerRuntime} from '../../broker/health/probe.js';
import { assertNativeSnapshot, nativeResumeUnsubmitted, assertNativeSupervisorRegistration, beginNativeLaunch, bindNativeLaunch, captureNativeProcess, failNativeLaunch, forgetNativeOwnership, isNativeResumeObservation, nativeLaunchHandle, nativeLaunchUnsubmitted, nativeOwnership, nativeOwnershipForSession, nativeSupervisorAvailable, nativeSupervisorIdentity, saveNativeOwnership, verifyNativeSupervisorIdentity, nativeCreationAbsent, nativeCreationHold, submitNativeLaunch, saveNativeReceipt, creationEvidenceMissing } from '../../process/owned-native.js';
import {creationInbox,corroborateCreation,inventoryState,requireUnusedInbox,type CreationClaim} from './creation-evidence.js';
import { ownedProcesses, ownedRecordMatchesGeneration, ownedRecordPredatesBoot, predatesLinuxBoot, releaseOwnedProcess, retireOwnedProcessRecord, type OwnedProcessRecord } from '../../process/owned-processes.js';
import { ownedProcessState, stopOwnedProcess } from '../../process/process-stop.js';
import type {ClaudeNativeReservation,ClaudeNativeRetirement} from '../../storage/process-retirements.js';
import type { NativeOwnership } from '../../process/owned-native.js';
import { restoreState } from '../../broker/pairing/pair-restore.js';
import { markOwnedCreationAbsent, ownedClaudeArgs, claudeInboxLaunchArgs } from '../owned-launch-policy.js';
import { claudeAutonomousEnvironment, requireClaudeBypassConsent } from './claude-autonomy.js';
import type { HostLaunch } from '../host-launch.js';
import { claudeProfileArgs } from '../../broker/profiles/profile-arguments.js';
import { profileChangeFailure, workerDeclinedProfile } from '../../broker/profiles/partner-profile.js';
import type { PermissionClass,ModelProfile } from '../../types.js';
import {claudeRegistration} from './identity.js';
import {assertClaudeResumeOptions,claudePtyHistoryMatches} from './claude-resume.js';
import {priorBootIntent} from '../../process/owned-native.js';
import {clearRecovery,recordedWait,restartBootChanged,rememberRestartWait,rememberResumeSource,resumeSource,restartEvidence,recoveryBeforeLaunch,sameGeneration,
  matchesStopReceipt,recoveryTarget,stoppedInventory,terminalRows,type NativeAgent,type RestartWait} from './native-recovery.js';
export {nativeStopSubmitted} from './native-recovery.js';
import {assertRuntimeWorkloadIdle,configuredMcpInfrastructure,mcpCommands,nxbridgeMcpCommands,nxbridgeRuntimeInfrastructure} from '../../process/runtime-workload.js';

const restartIncidentChanged=()=>new BridgeError('incident_changed','原后台的恢复状态已经变化，未执行新的停止操作。');
interface NativeInventory {agents:NativeAgent[];supervisor:ProcessIdentity;launch:HostLaunch}
type BeforeCreation=(scope?:{runtimeId:string})=>void|Promise<void>;
interface CreationAuthority {reservation:string;guard:(runtimeId?:string)=>void}
export type ClaudeReleaseGeneration={readonly kind:'child'}&ClaudeChildStopGeneration|{readonly kind:'native';readonly peerId:string}&ClaudeNativeReservation;
interface ClaudeReleaseControl {
  guard:()=>void;
  settled?:(receipt?:NonNullable<ClaudeNativeRetirement['settled']>)=>void;
  generation?:ClaudeReleaseGeneration;
  observeStopOnly?:boolean;
  legacyStopObservation?:true;
  acknowledgeStop?:()=>void;
  retainNativeProof?:boolean;
  deadline?:number;
}
const nativeRetirementPending=(reason?:string)=>new BridgeError('claude_native_retirement_waiting',
  '还没确认后台 Claude 已经停止，原会话和窗口都保留着。'+(reason??''));
const recoveryWaiting=()=>new BridgeError('claude_native_recovery_waiting','原后台的退出和会话归属仍在核验，未重复操作。');
type RecoverySource=NonNullable<ReturnType<typeof recoveryBeforeLaunch>>;
type RestartBinding=Pick<NativeOwnership,'id'|'peerId'|'sessionId'|'configHome'|'handle'>;

export class ClaudeAdapter extends EventEmitter implements CommonHostOps {
  modelProfile:(peer:Peer)=>ModelProfile=()=>({});
  private closed=false;
  nativeControls=new NativeControls();
  private readonly preparing=new Set<NativeOwnership>();
  get handoffPending():boolean{return !!this.nativeControls.pending;}
  private requireOpen=()=>{if(this.closed)throw new BridgeError('handoff_sealed','原协调器已封存，未更改 Claude 后台。');};
  private launchControl(memberId:string){
    const epoch=this.nativeControls.epoch;
    return()=>{
      this.requireOpen();
      return this.nativeControls.begin({memberId,operation:'launch'},epoch);
    };
  }
  private control<T>(memberId:string,work:(commit:()=>void)=>Promise<T>,operation:'settings'|'stop'='stop'):Promise<T>{
    this.requireOpen();
    return this.nativeControls.run({memberId,operation},begin=>work(()=>{this.requireOpen();begin();}));
  }
  private disabledMembers=new Set<string>();
  setEnabled(peer:Peer,_endpoint:Endpoint|undefined,enabled:boolean):void{if(enabled)this.disabledMembers.delete(peer.id);else this.disabledMembers.add(peer.id);}
  private requireMember(peer:Peer):void{this.requireOpen();if(this.disabledMembers.has(peer.id))throw new BridgeError('member_disabled','此成员的 nxbridge 已关闭，未访问原生宿主。');}
  private replySockets=new ClaudeReplySockets(receipt=>this.emit('receipt',receipt));
  private registrationProbes=new Map<string,{until:number;work:Promise<NativeOwnership|undefined>}>();
  private nativeRestartWaits=new Map<string,RestartWait>();
  private restartProbes=new Set<string>();
  private async withRestartProbe<T>(id:string,work:()=>Promise<T>):Promise<T>{
    if(this.restartProbes.has(id))throw new BridgeError('restart_in_progress','正在核对原后台，本次操作暂缓。');
    const previous=this.nativeRestartWaits.get(id);
    this.restartProbes.add(id);
    try{return await work();}
    catch(error){
      if((error as BridgeError).code==='claude_native_retirement_waiting')this.nativeRestartWaits.delete(id);
      throw error;
    }
    finally{
      this.restartProbes.delete(id);

      if(this.nativeRestartWaits.get(id)===previous)this.nativeRestartWaits.delete(id);
    }
  }
  private restartLaunches=new Map<string,{sessionId:string;key:string;launch:HostLaunch;profile?:ModelProfile}>();
  constructor(private config:BridgeConfig,private home=bridgeHome()){super();}
  probe(peer:Peer,endpoint?:Endpoint):Promise<HostRuntimeProbe>{return probePeerRuntime(peer,endpoint,this.home);}
  private childMode():boolean{return claudeBackgroundMode(claudeBackground(this.home,this.config))==='child';}
  private nextNativeCheck=0;

  private async recheckNativeMode(peer:Peer):Promise<void>{
    const prior=claudeBackground(this.home,this.config);
    if(!prior||prior.available||performance.now()<this.nextNativeCheck)throw claudeModePending();
    this.nextNativeCheck=performance.now()+30_000;
    const key=claudeLaunchKey(this.config);
    const result=await probeClaudeBackground(args=>runCli('claude',args,{config:this.config,home:this.home,timeout:5000,
      beforeSpawn:()=>this.requireMember(peer)}),this.config);
    this.requireMember(peer);
    const latest=claudeBackground(this.home,this.config);
    if(!result.available||claudeLaunchKey(this.config)!==key||latest?.checkedAt!==prior.checkedAt||latest.available)
      throw claudeModePending();
    saveClaudeBackground(this.home,this.config,result);
  }
  private requireNativeMode(peer:Peer,retiring?:ClaudeChildRecord):void{
    this.requireMember(peer);
    requireClaudeBackground(this.home,this.config);
    if(this.childMode())throw claudeModePending();
    assertSessionOwner(this.home,peer.id,peer.sessionId);
    const child=launchChild(this.home,peer);
    if(child||retiring){
      if(!retiring||JSON.stringify(child)!==JSON.stringify(retiring)||Object.keys(this.modelProfile(peer)).length)throw claudeModePending();
    }
  }
  private workerGuard(peer:Peer,previous?:ClaudeChildRecord){
    return()=>{
      this.requireMember(peer);

      if(!previous&&!this.childMode())throw claudeModePending();
    };
  }

  private async submitLaunch(peer:Peer,intent:NativeOwnership,launch:HostLaunch,args:string[],beforeLaunch?:(begin:()=>void)=>void|Promise<void>,
    {beforeCreate,resumeBackground,autonomous,authority,login}:{beforeCreate?:BeforeCreation;resumeBackground?:boolean;autonomous?:boolean;authority?:Pick<CreationAuthority,'guard'>;login?:ClaudeLaunchAffinity}={}):Promise<NativeOwnership>{
    const begin=this.launchControl(peer.id);
    let marked=false,submitted=false;
    let receipt:NativeOwnership;
    const guard=()=>{this.requireMember(peer);authority?.guard(intent.id);};

    this.requireOpen();
    const prepared=intent;this.preparing.add(prepared);
    let done:(()=>void)|undefined;
    try{
      if(autonomous)launch={...launch,env:claudeAutonomousEnvironment(launch.env)};
      launch.env.NXBRIDGE_OWNED_LAUNCH='claude:'+intent.id;launch.env.NXBRIDGE_MANAGED_PEER=peer.id;
      this.requireMember(peer);

      const inboxArgs=resumeBackground?[]:await claudeInboxLaunchArgs(this.home,launch);
      const inbox=intent.submission?.reservation?await creationInbox(inboxArgs[1]):undefined;
      const output=await runCli('claude',[...args,...inboxArgs],{cwd:peer.cwd,home:this.home,config:this.config,launch,timeout:30000,
        beforeSpawn:async()=>{
          this.requireNativeMode(peer);await beforeLaunch?.(()=>{done??=begin();});this.requireOpen();authority?.guard();
          if(beforeCreate){done??=begin();await beforeCreate({runtimeId:intent.id});marked=true;}
        },
        commitBackground:exe=>{
          guard();
          if(login)requireClaudeLogin(login,launch);
          this.requireNativeMode(peer);
          if(inboxArgs[1])requireUnusedInbox(this.home,inboxArgs[1]);
          done??=begin();this.preparing.delete(prepared);
          const executable=claudeLaunchExecutable(exe);

          const direct=!exe.prefix.length||claudeBinaryImage(executable)||isClaudeNpmEntry(executable);
          intent=submitNativeLaunch(intent,executable,direct?inbox:undefined);submitted=true;
        },
        onBackgroundRefused:()=>{submitted=false;},onSpawn:()=>{this.restartLaunches.delete(peer.id);}});

      receipt=saveNativeReceipt(intent,nativeLaunchHandle(output));
    }catch(error){
      if(this.closed)throw error;
      if(submitted)failNativeLaunch(intent,error);
      if(submitted||marked)guard();
      else authority?.guard();
      const absent=!submitted&&failNativeLaunch(intent,launchDiagnostics(launch).text(String(error)),true);
      throw marked&&absent?markOwnedCreationAbsent(error):error;
    }finally{this.preparing.delete(prepared);done?.();}
    guard();
    recordHostLaunch(this.home,'claude-background',launch);
    return receipt;
  }
  async deliver(peer:Peer,endpoint:Endpoint,message:DeliveryMessage,sender:Peer):Promise<DeliveryResult>{
    this.requireMember(peer);
    return deliverClaudeInbox(peer,endpoint,message,sender,()=>endpoint.configHome??selectHostLaunch('claude',this.config,{cwd:peer.cwd,sessionId:peer.sessionId??undefined}).configHome,()=>this.replySockets.address(path.dirname(endpoint.address)),this.requireOpen);
  }
  async create(peer:Peer,beforeLaunch?:()=>void|Promise<void>,sourcePermission:PermissionClass='unknown',beforeCreate?:BeforeCreation,authority?:CreationAuthority):Promise<string>{
    this.requireMember(peer);
    requireClaudeBackground(this.home,this.config);
    let binding=nativeOwnership(this.home,peer.id,{includePreviousBoot:true});
    if(binding?.phase==='unproven')throw new BridgeError('resume_identity_mismatch','还没核实原会话的恢复条件，未创建另一个后台。');
    const name=`nxbridge-${peer.id}`;
    if(binding?.releasedToUser)throw new BridgeError('process_owned_by_user','该后台会话已经交给用户窗口，未自动恢复。');
    if(binding&&nativeCreationHold(binding)==='exhausted')throw creationEvidenceMissing(binding);
    const retry=binding&&nativeCreationAbsent(binding),childMode=this.childMode();
    const child=launchChild(this.home,peer,binding?.sessionId??peer.sessionId);

    const handback=(childMode||child)&&binding&&nativeHandback(binding,peer.sessionId,child);
    if(binding?.phase==='failed'&&!retry&&!handback)throw creationEvidenceMissing(binding);
    if(binding&&!binding.handle&&!retry&&authority)throw creationEvidenceMissing(binding);
    if(child||childMode&&(!binding||handback)){
      if(binding&&!handback)throw claudeModePending();
      return(await ensureClaudeChild(this.home,this.config,peer,beforeLaunch,sourcePermission,beforeCreate,{
        modelProfile:this.modelProfile(peer),expectedNative:binding,guard:()=>this.requireMember(peer),releaseGuard:authority?.guard,beginControl:this.launchControl(peer.id),checkMode:this.workerGuard(peer,child),
      })).sessionId;
    }
    if(childMode&&binding){
      if(!binding.sessionId)throw new BridgeError('claude_start_pending','已有原生启动记录，未改为启动托管子进程。');
      if(peer.sessionId&&peer.sessionId!==binding.sessionId)throw new BridgeError('session_changed','后台启动记录属于其他会话，未自动恢复。');
      await this.wake({...peer,sessionId:binding.sessionId},undefined,undefined,beforeLaunch);return binding.sessionId;
    }
    const guard=()=>{this.requireMember(peer);authority?.guard();};
    if(binding&&!retry&&predatesLinuxBoot(binding.bootId)){
      if(!binding.sessionId)throw new BridgeError('claude_start_pending','上次后台启动的会话 ID 尚未确认，保留启动记录，未创建其他会话。请运行 doctor。');
      if(peer.sessionId&&peer.sessionId!==binding.sessionId)throw new BridgeError('session_changed','后台启动记录属于其他会话，未自动恢复。');
      await this.wake({...peer,sessionId:binding.sessionId},undefined,undefined,beforeLaunch);return binding.sessionId;
    }
    const launch=await prepareOwnedLaunch(selectHostLaunch('claude',this.config,{home:this.home,cwd:peer.cwd,...claudeRestoreAffinity(binding)}));
    if(binding&&!retry){
      const before=await this.list(undefined,launch.configHome,undefined,binding);
      guard();
      const launched=before.filter(value=>value.id===binding!.handle&&value.kind==='background');
      if(launched.length===1){const bound=await(binding.phase==='intent'?bindNativeLaunch:captureNativeProcess)(binding,launched[0],undefined,undefined,guard);return bound.sessionId!;}
      if(binding.phase==='bound'&&binding.sessionId){await this.wake({...peer,sessionId:binding.sessionId},undefined,undefined,beforeLaunch);return binding.sessionId;}
      throw new BridgeError('claude_start_pending','上次后台启动结果尚未核验；保留启动记录，未重复创建。请运行 doctor。');
    }
    requireClaudeBypassConsent(launch.configHome,peer.cwd,launch);
    for(const note of launch.notes)this.emit('diagnostic',note);
    await beforeLaunch?.();
    binding=await beginNativeLaunch(this.home,peer,launch.configHome,{expected:binding,guard:()=>{guard();this.requireNativeMode(peer);},reservation:authority?.reservation??binding?.submission?.reservation??randomUUID(),
      ...claudeLaunchAffinity(launch),hostVersion:launch.profile&&launchDiagnostics(launch).text(launch.profile.version)});
    const profile=this.modelProfile(peer);
    binding=await this.submitLaunch(peer,binding,launch,['--bg','--name',name,...ownedClaudeArgs(sourcePermission,profile),...claudeProfileArgs(profile)],beforeLaunch,{beforeCreate,autonomous:true,authority});
    for(let i=0;i<15;i++){
      const agents=await this.list(undefined,launch.configHome,undefined,binding);
      const matches=agents.filter(r=>r.id===binding!.handle);
      if(matches.length===1&&matches[0].sessionId){binding=await bindNativeLaunch(binding,matches[0],undefined,undefined,()=>{this.requireMember(peer);authority?.guard(binding!.id);});return binding.sessionId!;}
      if(matches.length>1)throw new BridgeError('ambiguous_implicit','发现多个同名后台会话，需要人工选择。');
      await delay(300);
    }
    throw new BridgeError('claude_start_pending','后台 Claude 尚未发布可核验的会话身份；检查工作目录信任及插件状态。');
  }
  async list(sessionId?:string,configHome?:string,timeout?:number,affinity?:ClaudeLaunchAffinity):Promise<any[]>{
    this.requireOpen();
    const launch=selectHostLaunch('claude',this.config,{home:this.home,sessionId,...claudeRestoreAffinity(affinity,{configHome})});
    if(!await nativeSupervisorAvailable(launch.configHome))return[];
    return JSON.parse(await runCli('claude',['agents','--json','--all'],{config:this.config,home:this.home,sessionId,launch,timeout,beforeSpawn:this.requireOpen}));
  }
  private requireProfileWorker(child:ClaudeChildRecord):void{
    const current=claudeChild(this.home,child.peerId);
    if(current?.phase!=='active'||claudeChildGeneration(current)!==claudeChildGeneration(child))
      throw new BridgeError('session_changed','托管 Claude 已换代，原设置请求已失效。');
  }
  async setProfile(peer:Peer,_endpoint:Endpoint,profile:ModelProfile,guard:()=>void,application:ProfileApplyOptions={}):Promise<EffectiveModelProfile>{
    let submitted=false;
    try{
      this.requireMember(peer);guard();
      const child=claudeChild(this.home,peer.id);
      if(peer.owner!=='nxbridge')throw new BridgeError('process_owned_by_user','只能修改 nxbridge 自己启动的后台搭档的模型和推理强度；你自己打开的窗口请在那个窗口里设置。');
      if(child?.phase!=='active'||child.sessionId!==peer.sessionId)
        throw Object.assign(new BridgeError('profile_change_unsupported',`此 Claude 原生后台（成员 ${peer.id}）暂不能在保留会话 ID 的同时切换设置；请在新建搭档时指定。`),{model_message:`background Claude (${peer.id}, default native mode) cannot change model/effort live while keeping the same session; set the profile when creating a new bg member`});

      const check=()=>{this.requireMember(peer);guard();this.requireProfileWorker(child);};
      return await this.control(peer.id,async begin=>{
        let actual:EffectiveModelProfile;
        try{
          actual=await childCall<EffectiveModelProfile>(this.home,child,'profile',profile,undefined,check,()=>{
            begin();application.beforeSubmit?.();submitted=true;
          });
        }catch(error){
          if(submitted&&!workerDeclinedProfile(error))check();
          throw error;
        }
        check();
        return actual;
      },'settings');
    }catch(error){throw profileChangeFailure(error,submitted);}
  }
  async readProfile(peer:Peer):Promise<EffectiveModelProfile>{
    this.requireMember(peer);const child=claudeChild(this.home,peer.id);
    if(peer.owner!=='nxbridge')throw new BridgeError('process_owned_by_user','只能读取当前自有托管 Claude 的设置。');
    if(child?.phase!=='active'||child.sessionId!==peer.sessionId)throw new BridgeError('claude_child_offline','托管 Claude 尚未就绪，等待原生设置回读。');
    return this.childProfile(child);
  }
  private async childProfile(child:ClaudeChildRecord):Promise<EffectiveModelProfile>{

    const check=()=>{this.requireOpen();this.requireProfileWorker(child);};
    let actual:EffectiveModelProfile;
    try{actual=await childCall<EffectiveModelProfile>(this.home,child,'profile.get',undefined,undefined,check);}
    catch(error){if((error as BridgeError).code!=='profile_verification_failed')throw error;actual={};}
    check();
    return actual;
  }
  async corroborateRegistration(input:RegisterInput,proof:NativeOwnership):Promise<NativeOwnership|undefined>{
    if(!proof.handle||isNativeResumeObservation(proof)||proof.releasedToUser||predatesLinuxBoot(proof.bootId)||!input.endpoint.pid||!input.endpoint.procStart)return;
    const key=JSON.stringify([proof.id,proof.peerId,proof.handle,proof.configHome,proof.configHomeExplicit,proof.phase,proof.native,input.sessionId,input.endpoint.pid,input.endpoint.procStart,claudeLaunchKey(this.config)]),cached=this.registrationProbes.get(key);if(cached&&cached.until>Date.now())return cached.work;
    let timer:ReturnType<typeof setTimeout>|undefined;const deadline=performance.now()+1500;
    const probe=(async()=>{
      const matches=(await this.list(input.sessionId,proof.configHome,1000,proof)).filter(agent=>agent.kind==='background'&&agent.id===proof.handle&&agent.sessionId===input.sessionId&&agent.pid===input.endpoint.pid);
      if(matches.length!==1)return;
      const captured=await(proof.phase==='intent'?bindNativeLaunch:captureNativeProcess)(proof,matches[0],undefined,deadline,this.requireOpen);
      return captured.native?.startedAt===input.endpoint.procStart?captured:undefined;
    })();

    const work=Promise.race([probe,new Promise<undefined>((_resolve,reject)=>{timer=setTimeout(()=>reject(new BridgeError('managed_proof_unverified','后台归属核验超时，保留原启动记录。')),1500);})]).finally(()=>clearTimeout(timer));

    const forget=()=>{if(this.registrationProbes.get(key)?.work===work)this.registrationProbes.delete(key);};
    void work.then(result=>{if(!result)forget();},forget);
    this.registrationProbes.set(key,{until:Date.now()+30000,work});if(this.registrationProbes.size>128)this.registrationProbes.delete(this.registrationProbes.keys().next().value!);return work;
  }
  async handle(sessionId:string):Promise<string>{
    const proof=nativeOwnershipForSession(this.home,sessionId);
    const matches=(await this.list(sessionId,proof?.configHome,undefined,proof)).filter(a=>a.sessionId===sessionId);
    if(matches.length!==1||!matches[0].id)throw new BridgeError('ambiguous_background','无法确认唯一的 Claude 原生后台 handle。');
    return matches[0].id;
  }
  async discover(sessionId:string,peerId?:string,launchId?:string):Promise<RegisterInput|undefined>{
    if(launchId!==undefined){
      if(!peerId||!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(launchId))return;
      const proof=nativeOwnership(this.home,peerId);
      if(!proof||proof.id!==launchId||proof.sessionId!==sessionId)return;
      return this.registerNativeHandle(proof,true);
    }
    const child=findClaudeChild(this.home,sessionId,peerId?[peerId]:[]);
    if(child){if(child.phase!=='active'||!child.native||!liveProcess(child.native.pid)||(await processGeneration(child.native.pid)).startedAt!==child.native.startedAt)return;return child.registration?{...child.registration,state:child.human?'needsHuman':undefined}:undefined;}
    const binding=nativeOwnershipForSession(this.home,sessionId);
    if(binding&&binding.peerId===peerId&&this.childMode())return this.registerNativeHandle(binding,true);
    const launch=selectHostLaunch('claude',this.config,{home:this.home,sessionId,...claudeRestoreAffinity(binding)}),directory=launch.configHome;
    const live=(await this.list(sessionId,directory,undefined,claudeLaunchAffinity(launch))).filter(a=>a.sessionId===sessionId&&a.pid&&liveProcess(a.pid));
    if(live.length>1)throw new BridgeError('ambiguous_endpoint','Claude 同一会话有多个存活实例。');
    if(!live.length)return undefined;
    const agent=live[0],captured:{record?:SessionRecord}={};
    if(binding?.phase==='bound'&&!binding.releasedToUser)await captureNativeProcess(binding,agent,record=>{captured.record=record;},undefined,this.requireOpen);
    else{
      let record:SessionRecord;
      try{record=await readJsonAfterWrite(path.join(directory,'sessions',`${agent.pid}.json`),performance.now()+250,{missing:true});}
      catch{throw new BridgeError('claude_session_unverified','Claude 原生会话登记暂时无法核验，保留当前后台和启动记录。');}
      if(!record||typeof record.sessionId!=='string')throw new BridgeError('claude_session_unverified','Claude 原生会话登记暂时无法核验，保留当前后台和启动记录。');
      if(record.sessionId!==sessionId||!matchesProcess(record,await processGeneration(agent.pid)))return undefined;captured.record=record;
    }
    const record=captured.record;if(!record?.messagingSocketPath)return undefined;
    const registration=claudeRegistration({record,pid:agent.pid},record.messagingSocketPath,undefined,{configHome:directory,configHomeExplicit:launch.configHomeExplicit});
    return{...registration,state:inventoryState(agent)};
  }
  async wake(...args:Parameters<ClaudeAdapter['wakeMember']>):Promise<void>{
    return this.withRestartProbe(args[0].id,()=>this.wakeMember(...args));
  }
  private async wakeMember(peer:Peer,endpoint?:Endpoint,_signal?:AbortSignal,beforeLaunch?:BeforeClaudeLaunch,affinity?:ClaudeChildLaunchAffinity&{nativeLaunchId?:string;ownedAutonomous?:boolean;releaseGuard?:()=>void;resumeGuard?:()=>void;submittedStopId?:string;retiredStop?:(incidentId:string)=>void}):Promise<void>{
    this.requireMember(peer);
    requireClaudeBackground(this.home,this.config);
    const previous=nativeOwnership(this.home,peer.id,{includePreviousBoot:true});
    let expectedOwner=previous;

    const submitted=affinity?.submittedStopId;
    if(submitted&&previous&&previous.recoveryStop?.incidentId!==submitted)throw recoveryWaiting();
    if(previous?.recoveryStop){
      const {id:launchId,handle,sessionId,configHome,bootId,native}=previous;
      const pending=()=>new BridgeError('claude_native_recovery_waiting','停止结果还没确认，nxbridge 在核对，不会重复操作。');
      if(peer.owner!=='nxbridge'||!handle||!sessionId||sessionId!==peer.sessionId||!native)throw pending();
      const reservation={launchId,handle,sessionId,configHome,bootId,native};
      const guard=()=>{this.requireMember(peer);affinity?.releaseGuard?.();assertNativeSnapshot(this.home,peer.id,previous);};
      try{
        await this.releaseNativeReservation(peer.id,reservation,{
          guard,observeStopOnly:true,settled:receipt=>{
            if(!receipt)throw pending();
            guard();
            this.cleanupNativeRetirement(peer.id,reservation,receipt,guard);
            expectedOwner=undefined;
          },
        });
        if(expectedOwner)throw pending();
      }catch(error){
        if(error instanceof BridgeError&&error.code==='claude_native_retirement_waiting')throw pending();
        throw error;
      }
    }
    if(previous?.phase==='unproven')throw new BridgeError('resume_identity_mismatch','还没核实原会话的恢复条件，未重复启动。');
    if(previous?.releasedToUser)throw new BridgeError('process_owned_by_user','该后台会话已经交给用户窗口，未自动恢复。');
    if(previous&&!previous.sessionId&&!isNativeResumeObservation(previous))
      throw new BridgeError('claude_start_pending','上次后台创建尚未核验，未另行恢复。');
    if(previous?.sessionId&&previous.sessionId!==peer.sessionId)throw new BridgeError('session_changed','后台启动记录属于后继会话，未恢复旧会话或覆盖启动记录。');
    const prepared=this.restartLaunches.get(peer.id);
    const restart=prepared?.sessionId===peer.sessionId&&prepared.key===claudeLaunchKey(this.config)?prepared:undefined;
    const child=launchChild(this.home,peer),childMode=this.childMode();
    const preparedOnly=expectedOwner&&nativeResumeUnsubmitted(expectedOwner);
    const source=!expectedOwner||preparedOnly?recoveryBeforeLaunch(this.home,peer.id,peer.sessionId):undefined;
    const saved=source?.phase==='resume'?source:undefined;
    if(submitted&&saved?.incidentId!==submitted)throw recoveryWaiting();
    const original=claudeChildRestoreAffinity(child,previous,saved,restart&&claudeLaunchAffinity(restart.launch),affinity,endpoint);
    let consumed=false;
    const checkSource=()=>{
      this.requireMember(peer);
      if(source&&!consumed&&JSON.stringify(recoveryBeforeLaunch(this.home,peer.id,peer.sessionId))!==JSON.stringify(source))throw recoveryWaiting();
    };
    const consumeSource=()=>{
      if(!source||consumed)return;
      clearRecovery(this.home,peer.id,source.launchId,source.phase,source.phase==='resume'?source.incidentId:source.revision);
      consumed=true;
    };
    if(source){
      await this.checkRecoverySource(peer,source,original);
      checkSource();affinity?.releaseGuard?.();assertNativeSnapshot(this.home,peer.id,expectedOwner);
      if(saved)affinity?.retiredStop?.(saved.incidentId);
    }
    if(expectedOwner&&(expectedOwner.peerId!==peer.id||!sameDirectory(this.home,expectedOwner.home)))throw claudeModePending();
    const rebooted=!preparedOnly&&priorBootIntent(expectedOwner),unsubmitted=preparedOnly||rebooted;
    if(expectedOwner?.phase==='intent'&&!expectedOwner.handle&&!unsubmitted){
      if(childMode)throw claudeModePending();
      throw new BridgeError('claude_start_pending','上次后台启动结果尚未核验，未重复恢复。');
    }
    if(expectedOwner?.phase==='failed'&&!unsubmitted&&!nativeHandback(expectedOwner,peer.sessionId,child))throw claudeModePending();
    const transferable=!expectedOwner||unsubmitted||nativeHandback(expectedOwner,peer.sessionId,child);
    if(child&&!transferable)throw claudeModePending();
    const profile=restart?restart.profile:affinity?.modelProfile;
    const closing=child&&!child.workerStart&&['released','failed'].includes(child.phase)&&!!child.worker;
    if(closing&&!await workerExited(child))throw claudeModePending();
    const retiring=child&&!childMode&&(!expectedOwner||unsubmitted)&&!restart&&!Object.keys(profile??{}).length&&
      !Object.keys(this.modelProfile(peer)).length&&canResumeNatively(child)&&(closing||await workerExited(child))?child:undefined;
    if(child&&!retiring||childMode&&transferable){
      if(rebooted&&expectedOwner)await this.checkRebootedLaunch(expectedOwner);
      await ensureClaudeChild(this.home,this.config,peer,beforeLaunch,undefined,undefined,{
        ...original,modelProfile:profile,expectedNative:expectedOwner,guard:checkSource,releaseGuard:affinity?.releaseGuard,onGranted:consumeSource,
        authorizeWorkerStop:affinity?.authorizeWorkerStop,beginControl:this.launchControl(peer.id),checkMode:this.workerGuard(peer,child),
      });
      consumeSource();
      this.restartLaunches.delete(peer.id);return;
    }
    assertSessionOwner(this.home,peer.id,peer.sessionId);
    let binding=predatesLinuxBoot(expectedOwner?.bootId)||unsubmitted?undefined:expectedOwner;
    const agents=childMode&&expectedOwner?await this.officialResumeInventory(expectedOwner,true).catch(()=>undefined):
      await this.list(peer.sessionId??undefined,original.configHome,undefined,original).catch(error=>{
        if(source||rebooted)throw Object.assign(recoveryWaiting(),{cause:error});
        throw error;
      });
    if(!agents)throw claudeModePending();
    if(source&&!terminalRows(source,agents,!!saved&&!saved.legacy)||rebooted&&agents.some(row=>row.sessionId===peer.sessionId))throw recoveryWaiting();
    if(binding?.phase==='intent'){
      const launched=agents.filter(a=>a.kind==='background'&&a.id===binding!.handle&&a.sessionId===peer.sessionId);
      if(launched.length!==1&&childMode)throw claudeModePending();
      if(launched.length!==1)throw new BridgeError('claude_start_pending','上次后台启动结果尚未核验，未重复恢复。');
      binding=await bindNativeLaunch(binding,launched[0],undefined,undefined,this.requireOpen);
    }
    const live=agents.filter(a=>a.sessionId===peer.sessionId&&a.pid&&liveProcess(a.pid));
    if(live.length>1)throw new BridgeError('ambiguous_endpoint','同一 Claude 会话存在多个在线实例，未恢复或停止。');
    const existing=live[0];
    if(existing){
      if(binding)this.endRestartWait(binding);
      if(existing.kind!=='background')throw new BridgeError('process_owned_by_user','该会话已由前台窗口运行，未认领用户窗口。');
      if(binding?.phase==='bound'){await captureNativeProcess(binding,existing,undefined,undefined,this.requireOpen);return;}
      const actual=await processIdentity(existing.pid);
      if(ownedProcesses(this.home).records.some(value=>!value.releasedToUser&&value.role==='claude-native'&&value.peerId===peer.id&&value.sessionId===peer.sessionId&&ownedRecordMatchesGeneration(value,actual)))return;
      throw new BridgeError('claude_launch_unverified','同一会话的在线进程不是 nxbridge 启动的，未认领用户窗口。');
    }
    if(expectedOwner&&(rebooted||predatesLinuxBoot(expectedOwner.bootId)))await this.checkRebootedLaunch(expectedOwner);
    if(binding?.native){
      const state=await ownedProcessState(binding.native);
      if(state==='alive')this.endRestartWait(binding);
      if(state!=='dead'&&childMode)throw claudeModePending();
      if(state!=='dead')throw new BridgeError('claude_start_pending','原后台进程尚未核验退出，未重复恢复。');
    }
    if(binding){

      const managed=agents.some(agent=>agent.kind==='background'&&agent.id===binding!.handle&&agent.sessionId===peer.sessionId&&['working','blocked'].includes(agent.state));
      const observation=await this.restartObservation(binding,agents);
      const rebuilding=managed||observation.rebuilding||observation.incomplete;
      this.requireMember(peer);assertNativeSnapshot(this.home,peer.id,binding);
      if(rebuilding){
        if(childMode)throw claudeModePending();
        const wait=this.observeRestartWait(binding,observation);

        const error=Date.now()-wait.at>=60000?
          new BridgeError('claude_native_recovery_waiting','后台 Claude 的原会话超过一分钟没有恢复，nxbridge 会继续核对，消息已保留。'):
          new BridgeError('claude_start_pending','Claude 还在恢复原会话，正在等它重新连接。');
        throw Object.assign(error,{claudeWaitSince:wait.at});
      }
    }
    if(binding)this.endRestartWait(binding);
    if(binding?.phase==='bound'&&!binding.native&&binding.submission?.stage==='submitted'&&
      !agents.some(a=>a.id===binding!.handle&&a.sessionId===peer.sessionId&&!a.pid&&['completed','exited','failed','stopped'].includes(a.state)))throw claudeModePending();
    if(childMode){

      if(binding&&(!binding.native||agents.some(a=>(a.id===binding!.handle||a.sessionId===peer.sessionId)&&
        (a.pid||!['completed','exited','failed','stopped'].includes(a.state)))))throw claudeModePending();
      await this.recheckNativeMode(peer);
      assertNativeSnapshot(this.home,peer.id,binding??expectedOwner);
      return this.wakeMember(peer,endpoint,_signal,beforeLaunch,affinity);
    }
    const reuse=restart&&original.configHome&&sameLiteralPath(restart.launch.configHome,original.configHome)&&restart.launch.configHomeExplicit===original.configHomeExplicit;
    const launch=reuse?restart.launch:await prepareOwnedLaunch(await selectSessionLaunch('claude',this.config,{home:this.home,cwd:peer.cwd,sessionId:peer.sessionId??undefined,...original}));
    requireClaudeLogin(original,launch);
    assertClaudeResumeOptions(launch,previous?.nativeImage??saved?.nativeImage);
    const history=await restoreState(peer,launch.configHome);
    if(history==='gone')throw new BridgeError('session_not_found','原配置目录中没有该 Claude 会话，请先在原生窗口恢复原会话。');
    if((retiring||affinity?.resumeGuard)&&history!=='resumable')throw claudeModePending();

    const expected=binding??expectedOwner;
    let intent=await beginNativeLaunch(this.home,peer,launch.configHome,{expected,guard:()=>{this.requireNativeMode(peer,retiring);if(source)checkSource();affinity?.releaseGuard?.();},
      ...claudeLaunchAffinity(launch),hostVersion:launch.profile&&launchDiagnostics(launch).text(launch.profile.version)});
    if(retiring)retireClaudeChild(this.home,peer,retiring,intent);

    const resumeBackground=(!retiring&&(!unsubmitted&&previous?.sessionId===peer.sessionId||saved?.sessionId===peer.sessionId||prepared?.sessionId===peer.sessionId||
      !!affinity?.nativeLaunchId||endpoint?.managedSessionId===peer.sessionId))||
      agents.some(agent=>agent.kind==='background'&&agent.sessionId===peer.sessionId);

    const mode=endpoint?.nativePermission?.mode;
    const decision=endpoint?.nativeDecision;
    const autonomous=peer.owner==='nxbridge'&&(mode&&mode!=='unknown'?mode==='bypassPermissions'||mode==='auto':
      decision?decision.bash==='allow'&&decision.rule===undefined:affinity?.ownedAutonomous);
    try{
      intent=await this.submitLaunch(peer,intent,launch,['--resume',peer.sessionId!,'--bg'],begin=>beforeLaunch?.(undefined,undefined,begin),{resumeBackground,autonomous,
        login:original,authority:affinity?.resumeGuard?{guard:affinity.resumeGuard}:undefined});
    }finally{

      if(source){
        const current=nativeOwnership(this.home,peer.id,{includePreviousBoot:true});
        if(current?.id===intent.id&&!nativeResumeUnsubmitted(current))consumeSource();
      }
    }
    for(let i=0;i<20;i++){
      const matches=(await this.list(peer.sessionId??undefined,launch.configHome,undefined,intent)).filter(a=>a.sessionId===peer.sessionId&&a.id===intent.handle);
      if(matches.length===1&&matches[0].pid&&liveProcess(matches[0].pid)){await bindNativeLaunch(intent,matches[0],undefined,undefined,this.requireOpen);return;}
      await delay(250);
    }
    throw new BridgeError('resume_identity_mismatch','恢复后没有发现同一 ID 的存活 Claude；保持原配对，请核对是否创建了副本。');
  }
  async createManualCopy(peer:Peer,source:NativeOwnership,beforeLaunch:()=>void,onIntent?:(id:string)=>void):Promise<string>{
    this.requireMember(peer);
    if(peer.owner!=='nxbridge'||peer.sessionId!==source.sessionId||source.releasedToUser||predatesLinuxBoot(source.bootId))throw new BridgeError('claude_launch_unverified','自动权限恢复缺少原后台启动证明。');
    this.requireNativeMode(peer);
    if(nativeOwnership(this.home,peer.id))throw new BridgeError('claude_start_pending','后台已有未结算启动，未重复创建权限恢复副本。');
    const launch=await prepareOwnedLaunch(await selectSessionLaunch('claude',this.config,{home:this.home,cwd:peer.cwd,sessionId:peer.sessionId!,...claudeRestoreAffinity(source)}));
    beforeLaunch();
    let intent=await beginNativeLaunch(this.home,{...peer,sessionId:null},launch.configHome,{guard:()=>{beforeLaunch();this.requireNativeMode(peer);},
      ...claudeLaunchAffinity(launch),hostVersion:launch.profile&&launchDiagnostics(launch).text(launch.profile.version)});

    onIntent?.(intent.id);
    intent=await this.submitLaunch(peer,intent,launch,['--resume',peer.sessionId!,'--bg','--permission-mode','default'],beforeLaunch,{authority:{guard:beforeLaunch}});
    const registration=await this.manualCopyRegistration(peer,beforeLaunch,intent.id);
    if(!registration)throw new BridgeError('claude_start_pending','手动审批后台尚未发布可核验身份；保留启动记录，不重复创建。');
    return registration.sessionId;
  }
  async manualCopyRegistration(peer:Peer,guard?:()=>void,launchId?:string):Promise<RegisterInput|undefined>{
    const proof=nativeOwnership(this.home,peer.id);
    if(proof&&(!launchId||launchId===proof.id))return this.registerNativeHandle(proof,!!launchId,guard);
  }
  async observeCreation(peer:Peer,proof:NativeOwnership,guard:(claim?:CreationClaim)=>void):Promise<RegisterInput|undefined>{
    if(process.platform==='win32'||peer.owner!=='nxbridge'||peer.sessionId||peer.id!==proof.peerId||
      !sameDirectory(this.home,proof.home)||!proof.submission||!sameDirectory(peer.cwd,proof.submission.cwd))return;
    const current=(claim?:CreationClaim)=>{
      this.requireMember(peer);guard(claim);
      if(claudeChild(this.home,peer.id))throw new BridgeError('process_record_changed','该成员已改用托管子进程，未接管后台。');
    };
    return corroborateCreation(proof,current,async deadline=>{
      const read=(directory:string)=>verifyNativeSupervisorIdentity(directory,Math.min(deadline,performance.now()+250),deadline);
      const supervisor=await read(proof.configHome);
      if(!supervisor?.image||!proof.executable)return;
      current();
      return this.officialNativeInventory({...proof,expectedEntry:proof.executable},supervisor,read,deadline);
    });
  }
  protected async officialNativeInventory(scope:{configHome:string;configHomeExplicit?:boolean;sessionId?:string;nativeScript?:string;expectedEntry?:string},supervisor:ProcessIdentity,readSupervisor=verifyNativeSupervisorIdentity,deadline?:number):Promise<NativeInventory|undefined>{
    const {configHome,configHomeExplicit,sessionId}=scope;
    const entry=await claudeProcessEntry(supervisor,value=>processArguments(value,remainingTime(deadline,2000)));
    if(!entry||!supervisor.image||scope.expectedEntry&&!sameDirectory(entry,scope.expectedEntry)||scope.nativeScript&&scope.nativeScript!==entry)return;

    const claudeEnv=Object.fromEntries(Object.entries(this.config.claudeEnv??{}).filter(([name])=>!isLoaderEnvironment(name)));
    const config={...this.config,claudeCommand:undefined,claudeBinary:undefined,claudeHome:undefined,claudeArgs:undefined,claudeEnv};
    const selected=selectHostLaunch('claude',config,{home:this.home,sessionId,configHome,configHomeExplicit,executable:entry});

    for(const name of Object.keys(selected.env))if(isLoaderEnvironment(name)&&!/^(?:PATH|PATHEXT|COMSPEC|SYSTEMROOT|WINDIR)$/i.test(name))delete selected.env[name];
    const launch={...selected,executable:{command:supervisor.image,prefix:entry===supervisor.image?[]:[entry]},explicitExecutable:true};
    const result:unknown=JSON.parse(await runCli('claude',['agents','--json','--all'],{config,home:this.home,timeout:5000,deadline,launch}));
    const current=await readSupervisor(configHome);
    if(current?.pid!==supervisor.pid||current.startedAt!==supervisor.startedAt||current.image!==supervisor.image||
      !Array.isArray(result)||!result.every(agent=>agent&&typeof agent.id==='string'&&typeof agent.sessionId==='string'))return;
    return{agents:result,supervisor,launch};
  }
  private async officialResumeInventory(proof:Pick<NativeOwnership,'configHome'|'configHomeExplicit'|'nativeScript'|'sessionId'>,requireAbsenceProof=false):Promise<NativeAgent[]|undefined>{
    const readSupervisor=requireAbsenceProof?verifyNativeSupervisorIdentity:nativeSupervisorIdentity;
    const supervisor=await readSupervisor(proof.configHome);
    if(!supervisor)return requireAbsenceProof?[]:undefined;
    return (await this.officialNativeInventory(proof,supervisor,readSupervisor))?.agents;
  }

  async observeResumeHandle(proof:NativeOwnership):Promise<{differentSession:boolean;originalAbsent:boolean}|undefined>{
    if(!proof.handle||!proof.sessionId||proof.releasedToUser||proof.phase!=='intent'&&!isNativeResumeObservation(proof))return;
    const agents=await this.officialResumeInventory(proof,true);
    if(!agents)return;
    const returned=agents.filter(agent=>agent.id===proof.handle);
    if(returned.length>1)return;
    return {differentSession:returned.some(agent=>agent.kind==='background'&&agent.sessionId!==proof.sessionId),
      originalAbsent:!agents.some(agent=>agent.sessionId===proof.sessionId&&
        (agent.pid||!['completed','exited','failed','stopped'].includes(agent.state??'')))};
  }
  private async registerNativeHandle(proof:NativeOwnership,exact=false,guard?:()=>void):Promise<RegisterInput|undefined>{
    if(!proof.handle||proof.releasedToUser||proof.phase==='failed'||proof.phase==='unproven')return;
    const agents=exact?await this.officialResumeInventory(proof):await this.list(undefined,proof.configHome,5000,proof);
    const matches=(agents??[]).filter(agent=>agent.id===proof.handle&&agent.kind==='background');
    if(matches.length!==1||!matches[0].sessionId)return;
    if(exact){
      const current=nativeOwnership(this.home,proof.peerId);
      if(current?.id!==proof.id||current.phase!==proof.phase||current.releasedToUser||current.sessionId!==proof.sessionId||
        current.handle!==proof.handle||!sameLiteralPath(current.configHome,proof.configHome)||current.configHomeExplicit!==proof.configHomeExplicit||
        current.native?.pid!==proof.native?.pid||current.native?.startedAt!==proof.native?.startedAt)return;
    }
    const captured:{record?:SessionRecord}={};
    proof=await(proof.phase==='intent'?bindNativeLaunch:captureNativeProcess)(proof,matches[0],record=>{captured.record=record;},undefined,()=>{this.requireOpen();guard?.();});
    const agent=matches[0],record=captured.record;if(!agent.pid||!proof.native||!record?.messagingSocketPath)return;
    const registration=claudeRegistration({record,pid:agent.pid},record.messagingSocketPath,undefined,{configHome:proof.configHome,configHomeExplicit:proof.configHomeExplicit});
    return{...registration,state:inventoryState(agent)};
  }

  async nativeInboxIdle(peer:Peer,endpoint:Endpoint,proof:NativeOwnership):Promise<boolean>{
    const agents=await this.officialResumeInventory(proof);
    const matches=agents?.filter(row=>row.id===proof.handle||row.sessionId===peer.sessionId&&
      (row.pid||!['completed','exited','failed','stopped'].includes(row.state??'')));
    const agent=matches?.length===1?matches[0]:undefined;
    return !!agent&&agent.kind==='background'&&agent.id===proof.handle&&!!agent.pid&&agent.pid===endpoint.pid&&
      agent.sessionId===peer.sessionId&&agent.state!=='working'&&inventoryState(agent)==='ready'&&
      (await processGeneration(agent.pid)).startedAt===endpoint.procStart;
  }

  async inspectIdleRestart(peer:Peer,endpoint:Endpoint,proof:NativeOwnership):Promise<void>{
    if(!await this.nativeInboxIdle(peer,endpoint,proof))
      throw new BridgeError('claude_idle_stop_unverified','尚未核实原后台空闲，未停止会话。');
    await this.preflightRestart(peer,endpoint,false,'inspect');
    await this.assertIdleWorkload(peer,endpoint);
  }
  async preflightRestart(peer:Peer,endpoint:Endpoint,migrateInbox=false,policy?:'inspect'|'restart'):Promise<ModelProfile|undefined>{
    this.requireMember(peer);requireClaudeBackground(this.home,this.config);
    const child=launchChild(this.home,peer),binding=nativeOwnership(this.home,peer.id);
    if(child)assertWorkerMode(this.home,peer.id,child.sessionId,binding,child);
    else this.requireNativeMode(peer);
    if(migrateInbox&&!child)throw new BridgeError('claude_inbox_migration_forks','Claude 原生后台恢复时指定收件地址会另开会话，已保留原后台。若收件地址丢失，会在安全空闲时恢复原会话。');
    const key=claudeLaunchKey(this.config);
    const original=claudeRestoreAffinity(child,binding,endpoint);
    const launch=await prepareOwnedLaunch(await selectSessionLaunch('claude',this.config,{home:this.home,cwd:peer.cwd,sessionId:peer.sessionId??undefined,...original}));
    if(!child)assertClaudeResumeOptions(launch,binding?.nativeImage);
    const history=await restoreState(peer,launch.configHome);
    if(history==='gone'||policy&&history!=='resumable')throw new BridgeError('session_not_found','原配置目录中没有可核实的 Claude 会话，未停止原进程。');
    if(policy||child?.launchSourcePermission!==undefined||endpoint.nativePermission?.mode==='bypassPermissions')requireClaudeBypassConsent(launch.configHome,peer.cwd,launch);
    if(policy==='inspect')return;

    if(child)await claudeInboxLaunchArgs(this.home,launch,true);

    const actual=child?await this.childProfile(child):undefined,profile=actual?{...(actual.model!==undefined?{model:actual.model}:{}),...(actual.effort!==undefined?{effort:actual.effort}:{})}:undefined;this.requireMember(peer);
    this.restartLaunches.set(peer.id,{sessionId:peer.sessionId!,key,launch,profile});
    return profile;
  }
  async assertIdleWorkload(peer:Peer,endpoint:Pick<Endpoint,'pid'|'procStart'|'configHome'|'nativeSession'>):Promise<void>{
    if(!endpoint.pid||!endpoint.procStart)throw new BridgeError('runtime_workload_unverified','还不能确认是原来的 Claude 进程，已保留它。');
    const child=claudeChild(this.home,peer.id),binding=nativeOwnership(this.home,peer.id,{includePreviousBoot:true});
    if(predatesLinuxBoot(child?.bootId)||predatesLinuxBoot(binding?.bootId))throw new BridgeError('process_record_changed','上次系统启动的进程归属已失效，未停止 Claude。');
    const native=await processIdentity(endpoint.pid);
    if(native.startedAt!==endpoint.procStart)throw new BridgeError('process_record_changed','Claude 已经换了进程，未停止它。');
    const identities=[child?.worker,child?.wrapper,child?.native,binding?.native].filter(Boolean);
    const owners=ownedProcesses(this.home).records.filter(record=>!record.releasedToUser&&!(process.platform==='linux'&&ownedRecordPredatesBoot(record))&&
      record.peerId===peer.id&&(!record.sessionId||record.sessionId===peer.sessionId)&&
      (record.proof.launchId===binding?.id||identities.some(identity=>identity!.pid===record.identity.pid&&identity!.startedAt===record.identity.startedAt)||record.native?.pid===native.pid&&record.native.startedAt===native.startedAt));
    const configHome=endpoint.configHome??child?.configHome??binding?.configHome;
    const commands=configHome?nxbridgeMcpCommands(this.home,'claude',configHome):[];
    for(const file of [configHome&&path.join(configHome,'.claude.json'),path.join(peer.cwd,'.mcp.json')]){
      if(!file)continue;
      try{const config=readJson<any>(file);commands.push(...mcpCommands(config.mcpServers),...mcpCommands(config.projects?.[peer.cwd]?.mcpServers));}catch(error){if((error as NodeJS.ErrnoException).code!=='ENOENT')throw new BridgeError('runtime_workload_unverified','无法读取原会话的 MCP 启动配置，未停止 Claude。');}
    }
    await assertRuntimeWorkloadIdle({native,owners,infrastructure:async candidate=>
      (!child&&await this.nativePtyInfrastructure(peer,native,candidate,binding,owners,endpoint.nativeSession?.transcriptPath))||
      await nxbridgeRuntimeInfrastructure(this.home,candidate)||configuredMcpInfrastructure(native,commands,candidate)});
  }
  private async nativePtyInfrastructure(peer:Peer,native:ProcessIdentity,candidate:ProcessIdentity,binding:NativeOwnership|undefined,owners:OwnedProcessRecord[],transcript?:string):Promise<boolean>{
    if(!binding||binding.phase!=='bound'||binding.releasedToUser||!binding.handle||!binding.nativeImage||
      binding.peerId!==peer.id||binding.sessionId!==peer.sessionId||binding.native?.pid!==native.pid||binding.native.startedAt!==native.startedAt||
      candidate.pid!==native.parentPid||!native.image||!candidate.image||
      !sameDirectory(binding.nativeImage,native.image)||!sameDirectory(native.image,candidate.image))return false;
    const matches=(record:OwnedProcessRecord)=>record.role==='claude-native'&&record.proof.kind==='native-session'&&record.proof.launchId===binding.id&&
      record.peerId===peer.id&&record.sessionId===binding.sessionId&&record.handle===binding.handle&&!!record.configHome&&
      sameDirectory(record.configHome,binding.configHome)&&!record.releasedToUser&&ownedRecordMatchesGeneration(record,candidate);
    const owner=owners.find(matches);if(!owner)return false;

    const args=await processArguments(candidate,1500);
    if(!args.includes('--bg-pty-host')||binding.nativeScript&&claudeNpmEntry(args)!==binding.nativeScript)return false;
    const selectors=(option:string)=>args.flatMap((arg,i)=>arg===option?[args[i+1]]:arg.startsWith(option+'=')?[arg.slice(option.length+1)]:[]);
    const sessionId=binding.sessionId!,ids=selectors('--session-id'),history=selectors('--resume');
    const initial=ids.length===1&&ids[0]===sessionId&&!history.length;
    const resumed=!ids.length&&history.length===1&&!!history[0]&&(history[0]===sessionId||!!transcript&&
      claudePtyHistoryMatches(history[0],transcript,binding.configHome,sessionId));
    if(!initial&&!resumed)throw new BridgeError('claude_pty_session_unverified','无法核对原生后台控制进程与会话历史的对应关系，已保留原会话。');
    const [currentNative,currentParent]=await processAncestors(native.pid,2,1500);
    if(currentNative?.startedAt!==native.startedAt||currentParent?.pid!==candidate.pid||
      currentParent.startedAt!==candidate.startedAt)return false;
    const current=nativeOwnership(this.home,peer.id);
    return !!current&&current.phase==='bound'&&!current.releasedToUser&&current.id===binding.id&&
      current.peerId===binding.peerId&&current.sessionId===binding.sessionId&&current.handle===binding.handle&&
      current.native?.pid===native.pid&&current.native.startedAt===native.startedAt&&current.nativeImage===binding.nativeImage&&
      sameDirectory(current.configHome,binding.configHome)&&
      ownedProcesses(this.home).records.some(record=>record.id===owner.id&&matches(record));
  }
  private async releaseGeneration(peer:Peer,expected:ClaudeReleaseGeneration,control:ClaudeReleaseControl):Promise<void>{
    const changed=()=>new BridgeError('process_record_changed','Claude 后台的停止归属已经变化，保留当前进程与记录。');
    const unverified=()=>new BridgeError('claude_release_pending','还没确认原来的后台 Claude 已经退出，原窗口和会话都保留着。');
    control.guard();
    if(expected.peerId!==peer.id||expected.sessionId!==peer.sessionId)throw changed();
    if(expected.kind==='child'){
      const guard=()=>{this.requireOpen();control.guard();assertClaudeChildStopGeneration(claudeChild(this.home,peer.id),expected);};
      guard();
      const record=claudeChild(this.home,peer.id)!;
      const result=await this.control(peer.id,begin=>stopClaudeChild(this.home,record,undefined,undefined,()=>{guard();begin();},undefined,expected));
      assertClaudeChildStopGeneration(result,expected);
      if((await Promise.all([expected.native,expected.worker,...(expected.wrapper?[expected.wrapper]:[])].map(value=>ownedProcessState(value)))).some(state=>state!=='dead'))throw unverified();
      guard();control.settled?.();return;
    }
    return this.releaseNativeReservation(peer.id,expected,control);
  }
  private restartRecords(binding:RestartBinding,pending=nativeRetirementPending){
    const {records,notes}=ownedProcesses(this.home);
    const related=records.filter(r=>r.role==='claude-native'&&r.proof.launchId===binding.id&&!predatesLinuxBoot(r.bootId));
    if(notes.length||related.some(r=>r.peerId!==binding.peerId||r.sessionId!==binding.sessionId||r.handle!==undefined&&r.handle!==binding.handle||
      r.proof.kind!=='native-session'||!r.configHome||!sameLiteralPath(r.configHome,binding.configHome)||r.posixGroup||r.windowsJob||r.windowsHolder))
      throw pending('原启动的进程归属无法核验。');
    return related.sort((a,b)=>a.id.localeCompare(b.id));
  }
  private async verifyResumeAbsence(binding:RestartBinding,observed:{identity:NonNullable<NativeOwnership['native']>}[],read:()=>Promise<void>){
    const records=this.restartRecords(binding,recoveryWaiting);
    if(records.some(record=>record.releasedToUser))throw recoveryWaiting();
    const identities=new Map([...observed,...records].map(({identity})=>[identity.pid+':'+identity.startedAt,identity]));
    const states=await Promise.all(Array.from(identities.values(),identity=>ownedProcessState(identity)));
    if(states.some(state=>state!=='dead'))throw recoveryWaiting();
    await read();
    if(JSON.stringify(this.restartRecords(binding,recoveryWaiting))!==JSON.stringify(records))throw recoveryWaiting();
  }
  private async checkRebootedLaunch(binding:NativeOwnership){

    await this.verifyResumeAbsence(binding,[],async()=>{
      const entries=await this.officialResumeInventory(binding,true).catch(()=>undefined);
      if(!entries||!terminalRows(binding,entries,false))throw recoveryWaiting();
    });
    this.requireOpen();assertNativeSnapshot(this.home,binding.peerId,binding);
  }
  private async checkRecoverySource(peer:Peer,source:RecoverySource,original:ClaudeLaunchAffinity):Promise<void>{
    const {sessionId,configHome,handle,launchId}=source;
    if(source.phase==='waiting'){

      const launch=original.configHome?original:selectHostLaunch('claude',this.config,{home:this.home,sessionId,...original});
      if(!launch.configHome||!sameLiteralPath(launch.configHome,configHome)||source.configHomeExplicit!==undefined&&
        launch.configHomeExplicit!==undefined&&source.configHomeExplicit!==launch.configHomeExplicit)
        throw new BridgeError('original_home_changed','原后台等待记录所在的配置目录与恢复来源不同，未另行启动。');
    }
    const observed=source.phase==='waiting'?source.observed.filter(row=>!predatesLinuxBoot(row.bootId)):[];
    await this.verifyResumeAbsence({peerId:peer.id,id:launchId,sessionId,handle,configHome},observed,async()=>{
      const inventory=await this.retirementInventory(source).catch(()=>{throw recoveryWaiting();});
      if(!terminalRows(source,inventory?.agents??[],source.phase==='resume'&&!source.legacy))throw recoveryWaiting();
      if(!inventory&&source.phase==='waiting'&&source.supervisor&&!predatesLinuxBoot(source.bootId)&&
        await ownedProcessState(source.supervisor)!=='dead')throw recoveryWaiting();
    });
  }
  private endRestartWait(binding:NativeOwnership){
    this.requireOpen();assertNativeSnapshot(this.home,binding.peerId,binding);
    clearRecovery(this.home,binding.peerId,binding.id);
    this.nativeRestartWaits.delete(binding.peerId);
  }
  private async restartObservation(binding:NativeOwnership,agents:NativeAgent[],supervisor?:ProcessIdentity){
    const related=agents.filter(agent=>agent.id===binding.handle||agent.sessionId===binding.sessionId);
    const records=this.restartRecords(binding),controllers=records.filter(record=>!sameGeneration(record.identity,binding.native));
    const states=await Promise.all(controllers.map(record=>ownedProcessState(record.identity)));
    const rebuilding=states.some(state=>state!=='dead'),agent=related[0];
    let incomplete=states.includes('unknown')||related.length>1;
    if(!supervisor&&(rebuilding||agent?.state==='working'||agent?.state==='blocked')){
      try{supervisor=await verifyNativeSupervisorIdentity(binding.configHome);}
      catch{incomplete=true;}
    }
    const eligible=!!(binding.phase==='bound'&&binding.native&&!binding.releasedToUser&&!binding.recoveryStop&&!binding.stopReceipt&&
      binding.handle&&binding.sessionId&&supervisor&&(!binding.supervisor||sameGeneration(binding.supervisor,supervisor))&&
      related.length===1&&agent?.id===binding.handle&&agent.sessionId===binding.sessionId&&agent.kind==='background'&&
      (agent.pid===undefined||agent.pid===binding.native.pid&&!liveProcess(agent.pid))&&!agent.waitingFor&&
      (agent.status===undefined||agent.status==='idle'||agent.status==='busy')&&
      (agent.state==='working'||agent.state==='blocked')&&!states.includes('unknown')&&
      !records.some(record=>record.releasedToUser||record.handle!==binding.handle||sameGeneration(record.identity,supervisor)));
    const snapshot=restartEvidence(binding,related,records,states,claudeLaunchKey(this.config),supervisor);
    return{snapshot,eligible,rebuilding,records,supervisor,incomplete};
  }
  private observeRestartWait(binding:NativeOwnership,observation:{snapshot:string;eligible:boolean;supervisor?:ProcessIdentity;incomplete:boolean}){
    this.requireOpen();assertNativeSnapshot(this.home,binding.peerId,binding);
    const prior=this.nativeRestartWaits.get(binding.peerId);
    if(observation.incomplete){

      this.nativeRestartWaits.delete(binding.peerId);
      const saved=recordedWait(this.home,binding.peerId);
      if(saved?.launchId===binding.id&&saved.sessionId===binding.sessionId)return saved;
    }
    const wait=rememberRestartWait(binding,observation,prior);
    if(!observation.incomplete)this.nativeRestartWaits.set(binding.peerId,{...wait});
    return wait;
  }
  private restartEvidenceChanged(id:string,revision?:string):boolean|undefined{
    try{
      const wait=recordedWait(this.home,id),binding=nativeOwnership(this.home,id,{includePreviousBoot:true});
      if(binding&&(restartBootChanged(binding,wait)||binding.releasedToUser||binding.stopReceipt||binding.recoveryStop))return true;
      if(!revision)return false;
      return !wait||wait.revision!==revision||!binding||binding.id!==wait.launchId||binding.sessionId!==wait.sessionId;
    }catch{return;}
  }
  restartStopChanged(id:string,revision?:string):boolean{
    return this.restartEvidenceChanged(id,revision)===true;
  }
  restartStopOffer(id:string){
    const wait=this.nativeRestartWaits.get(id);
    if(wait?.eligible&&Date.now()-wait.at>=60000&&this.restartEvidenceChanged(id,wait.revision)===false)
      return{evidence_revision:wait.revision,minutes:Math.floor((Date.now()-wait.at)/60000)};
  }

  async stopStalledReservation(peer:Peer,incidentId:string,revision:string,commit:()=>void,guard?:()=>void):Promise<void>{
    this.requireMember(peer);

    const revoked=this.restartEvidenceChanged(peer.id,revision);
    if(peer.owner!=='nxbridge'||!incidentId||revoked)throw restartIncidentChanged();
    if(revoked===undefined)throw nativeRetirementPending();
    return this.withRestartProbe(peer.id,()=>this.confirmStalledReservation(peer,incidentId,revision,commit,guard));
  }
  private async confirmStalledReservation(peer:Peer,incidentId:string,revision:string,commit:()=>void,guard?:()=>void):Promise<void>{
    const proof=nativeOwnership(this.home,peer.id),saved=recordedWait(this.home,peer.id);
    if(!proof?.native||!proof.handle||!proof.sessionId||proof.sessionId!==peer.sessionId||
      proof.recoveryStop||proof.stopReceipt||proof.peerId!==peer.id||!sameDirectory(this.home,proof.home)||
      saved?.revision!==revision||!saved.eligible)throw restartIncidentChanged();
    if(Date.now()-saved.at<60000)throw nativeRetirementPending();
    const {id:launchId,sessionId,handle,configHome,bootId,native}=proof;
    const expected={launchId,sessionId,handle,configHome,bootId,native,configHomeExplicit:proof.configHomeExplicit,nativeScript:proof.nativeScript};
    const verify=async()=>{
      const inventory=await this.retirementInventory(expected);
      if(!inventory){this.endRestartWait(proof);throw restartIncidentChanged();}
      const observation=await this.restartObservation(proof,inventory.agents,inventory.supervisor);
      const state=await ownedProcessState(native);
      if(state==='alive'){this.endRestartWait(proof);throw restartIncidentChanged();}
      if(state!=='dead'||observation.incomplete)throw nativeRetirementPending();
      const wait=this.observeRestartWait(proof,observation);
      if(!wait.eligible||wait.revision!==revision)throw restartIncidentChanged();
      guard?.();
      return{inventory,observation};
    };
    await verify();
    const {inventory,observation}=await verify(),{pid,startedAt}=inventory.supervisor;
    const target={launchId,sessionId,handle,configHome,bootId,native,supervisor:{pid,startedAt}};
    const check=()=>{
      this.requireMember(peer);guard?.();
      const current=this.requiredNativeReservation(peer.id,expected);
      if(JSON.stringify(current)!==JSON.stringify(proof)||this.restartStopOffer(peer.id)?.evidence_revision!==revision||
        JSON.stringify(this.restartRecords(proof))!==JSON.stringify(observation.records))throw restartIncidentChanged();
      assertNativeSupervisorRegistration(configHome,inventory.supervisor);
    };
    check();
    await this.control(peer.id,begin=>this.stopOfficialNativeReservation(expected,inventory.launch,()=>{
      check();begin();

      clearRecovery(this.home,peer.id,launchId,'waiting');

      saveNativeOwnership({...proof,recoveryStop:{incidentId,target}});
      try{commit();}finally{this.nativeRestartWaits.delete(peer.id);}
    }));
    this.requireMember(peer);
    const current=this.requiredNativeReservation(peer.id,expected);
    if(JSON.stringify(current)!==JSON.stringify({...proof,recoveryStop:{incidentId,target}}))throw restartIncidentChanged();
    saveNativeOwnership({...current,stopReceipt:target});
  }
  private requiredNativeReservation(peerId:string,expected:ClaudeNativeReservation):NativeOwnership{
    const current=nativeOwnership(this.home,peerId,{includePreviousBoot:true});
    if(claudeChild(this.home,peerId)||!current||current.phase!=='bound'||current.releasedToUser||
      current.peerId!==peerId||current.id!==expected.launchId||current.handle!==expected.handle||
      current.sessionId!==expected.sessionId||current.bootId!==expected.bootId||
      !sameDirectory(current.home,this.home)||!sameDirectory(current.configHome,expected.configHome))
      throw new BridgeError('process_record_changed','Claude 后台的归属已经变化，保留当前会话与记录。');
    return current;
  }
  private async releaseBoundNative(binding:NativeOwnership&{handle:string;sessionId:string},control?:ClaudeReleaseControl,
    beforeStop?:Parameters<ClaudeAdapter['release']>[1]):Promise<void>{
    const {id:launchId,peerId,handle,sessionId,configHome,bootId,native}=binding;
    const reservation={launchId,handle,sessionId,configHome,bootId,native};
    return this.releaseNativeReservation(peerId,reservation,{...control,guard:()=>control?.guard(),settled:receipt=>{
      if(!receipt)return;
      control?.settled?.(receipt);
      if(!control?.retainNativeProof)this.cleanupNativeRetirement(peerId,reservation,receipt,()=>control?.guard());
    }},beforeStop);
  }
  private reservationRecords(peerId:string,expected:ClaudeNativeReservation):OwnedProcessRecord[]{
    const {records}=ownedProcesses(this.home);
    return records.filter(record=>record.role==='claude-native'&&record.peerId===peerId&&record.sessionId===expected.sessionId&&
      !!record.configHome&&sameDirectory(record.configHome,expected.configHome)&&record.proof.kind==='native-session'&&
      record.proof.launchId===expected.launchId&&record.handle===expected.handle);
  }
  private async retirementInventory(expected:ClaudeNativeReservation&{configHomeExplicit?:boolean;nativeScript?:string},deadline?:number):Promise<NativeInventory|undefined>{
    let inventory:NativeInventory|undefined;
    try{
      const supervisor=await verifyNativeSupervisorIdentity(expected.configHome,Math.min(deadline??Infinity,performance.now()+1500),deadline);
      if(!supervisor)return;
      inventory=await this.officialNativeInventory(expected,supervisor,
        deadline===undefined?undefined:directory=>verifyNativeSupervisorIdentity(directory,Math.min(deadline,performance.now()+250),deadline),deadline);
    }catch{                           }
    if(!inventory||inventory.agents.some(agent=>agent.pid!=null&&(!Number.isSafeInteger(agent.pid)||agent.pid<=0)))
      throw nativeRetirementPending('官方后台清单无法核验。');
    return inventory;
  }
  private async nativeRetirementInventory(expected:ClaudeNativeReservation&{configHomeExplicit?:boolean;nativeScript?:string},deadline?:number):Promise<NativeInventory>{
    const inventory=await this.retirementInventory(expected,deadline);
    if(!inventory)throw nativeRetirementPending('还在核对是否仍由原来的后台管理器运行。');
    return inventory;
  }

  private async observeRecoveryStop(binding:NativeOwnership,expected:ClaudeNativeReservation,control:ClaudeReleaseControl):Promise<void>{
    const {peerId,native,configHome}=binding,{deadline}=control;
    if(!native||expected.native&&!sameGeneration(expected.native,native))throw nativeRetirementPending();
    const target=recoveryTarget(binding);
    const guard=()=>{
      this.requireOpen();control.guard();
      assertNativeSnapshot(this.home,peerId,binding);
      if(claudeChild(this.home,peerId)||deadline!==undefined&&performance.now()>=deadline)throw nativeRetirementPending();
    };
    const read=async()=>{
      const inventory=await this.retirementInventory({...expected,configHome,configHomeExplicit:binding.configHomeExplicit,
        nativeScript:binding.nativeScript},deadline);
      guard();
      if(!stoppedInventory(binding,inventory?.agents))throw nativeRetirementPending();
      return inventory?.supervisor;
    };
    const supervisor=await read();
    const owned=()=>{
      const {records,notes}=ownedProcesses(this.home);
      const matching=records.filter(r=>r.proof.launchId===expected.launchId&&r.role==='claude-native');
      if(notes.length||matching.some(r=>r.peerId!==peerId||r.sessionId!==expected.sessionId||r.proof.kind!=='native-session'||
        r.handle!==expected.handle||!r.configHome||!sameLiteralPath(r.configHome,configHome)||r.releasedToUser||
        r.posixGroup||r.windowsJob||r.windowsHolder||(!predatesLinuxBoot(r.bootId)&&sameGeneration(r.identity,supervisor))))
        throw nativeRetirementPending();
      return matching.sort((a,b)=>a.id.localeCompare(b.id));
    };
    const records=owned();
    const identities=records.filter(r=>!predatesLinuxBoot(r.bootId)).map(r=>r.identity);

    const original=predatesLinuxBoot(binding.bootId)?[]:[native,...(!supervisor&&target?[target.supervisor]:[])];
    const states=await Promise.all([...original,...identities].map(identity=>ownedProcessState(identity,{deadline})));
    if(states.some(state=>state!=='dead'))throw nativeRetirementPending();
    const latest=await read();
    if(!sameGeneration(supervisor,latest)||JSON.stringify(owned())!==JSON.stringify(records))throw nativeRetirementPending();
    if(latest)assertNativeSupervisorRegistration(configHome,latest);
    guard();
    control.settled?.({native,recordIds:records.map(record=>record.id)});
  }
  private assertNativeStop(configHome:string,sessionId:string,native:ProcessIdentity,assertOwner:()=>void):void{
    assertOwner();
    if(!liveProcess(native.pid))throw new BridgeError('claude_attachment_unverified','还不能确认原来的后台 Claude 无人使用，未停止它。');
    assertClaudeUnwatched(configHome,sessionId,{pid:native.pid,procStart:native.procStartFt??native.procStart??native.startedAt});
  }
  private async releaseNativeReservation(peerId:string,expected:ClaudeNativeReservation,control:ClaudeReleaseControl,
    beforeStop?:Parameters<ClaudeAdapter['release']>[1]):Promise<void>{
    const guard=()=>{
      this.requireOpen();control.guard();
      if(control.legacyStopObservation===true){
        if(control.observeStopOnly!==true||!expected.native||claudeChild(this.home,peerId)||
          nativeOwnership(this.home,peerId,{includePreviousBoot:true}))throw nativeRetirementPending();
        return;
      }
      return this.requiredNativeReservation(peerId,expected);
    };
    const generation=(binding:NativeOwnership|undefined)=>binding?binding.native:expected.native;
    const related=(agent:NativeAgent)=>agent.id===expected.handle||agent.sessionId===expected.sessionId;
    const terminal=(agent:NativeAgent)=>!agent.pid&&['completed','exited','failed','stopped'].includes(agent.state??'');
    const reservationEntries=(inventory:NativeInventory)=>{
      const entries=inventory.agents.filter(agent=>agent.id===expected.handle);
      if(entries.length>1||entries.some(agent=>agent.sessionId!==expected.sessionId))throw nativeRetirementPending();
      return inventory.agents.filter(related);
    };
    const historicalStop=(entries:NativeAgent[],binding:NativeOwnership|undefined,supervisor:ProcessIdentity)=>{
      const [agent]=entries,receipt=binding?.stopReceipt??binding?.recoveryStop?.target;

      return entries.length===1&&!!agent&&agent.id===expected.handle&&agent.sessionId===expected.sessionId&&
        agent.kind==='background'&&agent.state==='done'&&!Object.hasOwn(agent,'pid')&&!Object.hasOwn(agent,'status')&&
        !!receipt&&!!binding?.native&&receipt.launchId===expected.launchId&&receipt.handle===expected.handle&&
        receipt.sessionId===expected.sessionId&&receipt.bootId===expected.bootId&&!predatesLinuxBoot(binding.bootId)&&
        typeof receipt.configHome==='string'&&sameDirectory(receipt.configHome,expected.configHome)&&
        sameGeneration(receipt.native,binding.native)&&sameGeneration(receipt.supervisor,supervisor);
    };
    const reservationStopped=(entries:NativeAgent[],binding:NativeOwnership|undefined,supervisor:ProcessIdentity)=>
      entries.every(terminal)||historicalStop(entries,binding,supervisor);
    const preflight=guard();
    if(preflight?.recoveryStop)return this.observeRecoveryStop(preflight,expected,control);
    const scope={...expected,configHome:preflight?.configHome??expected.configHome,configHomeExplicit:preflight?.configHomeExplicit,nativeScript:preflight?.nativeScript};
    const inventory=await this.nativeRetirementInventory(scope,control.deadline);
    let binding=guard();
    if(!sameGeneration(generation(preflight),generation(binding)))throw nativeRetirementPending();
    let entries=reservationEntries(inventory),observationDeadline:number|undefined,stoppedNative:NativeOwnership['native'];
    const stopped=reservationStopped(entries,binding,inventory.supervisor);

    if(stopped&&historicalStop(entries,binding,inventory.supervisor)&&control.deadline!==undefined){
      stoppedNative=binding?.native;
      observationDeadline=Math.min(control.deadline,performance.now()+3500);
    }
    if(!stopped){
      const live=entries.filter(agent=>!terminal(agent));
      const agent=live[0]!;
      if(!binding||binding.stopReceipt!==undefined||binding.recoveryStop||control.observeStopOnly||predatesLinuxBoot(binding.bootId)||live.length!==1||
        agent.id!==expected.handle||
        agent.sessionId!==expected.sessionId||agent.kind!=='background'||!agent.pid)
        throw nativeRetirementPending();

      if(agent.pid!==binding.native?.pid||await ownedProcessState(binding.native,{deadline:control.deadline})!=='alive'){

        if(beforeStop)throw nativeRetirementPending();
        try{
          const before=binding,proofDeadline=Math.min(control.deadline??Infinity,performance.now()+1500);
          binding=await captureNativeProcess(before,agent,undefined,proofDeadline,()=>{
            if(!sameGeneration(generation(guard()),before.native))throw nativeRetirementPending();
          },control.deadline);
        }
        catch{throw nativeRetirementPending();}
      }
      const identity=binding.native;
      if(!identity||identity.pid!==agent.pid||sameGeneration(identity,inventory.supervisor))throw nativeRetirementPending();
      const native=await processIdentity(identity.pid,{deadline:control.deadline}).catch(()=>undefined);
      if(native?.startedAt!==identity.startedAt)throw nativeRetirementPending();
      const assertOwner=()=>{
        const current=guard();
        if(current?.stopReceipt!==undefined||!sameGeneration(generation(current),identity))throw nativeRetirementPending();
        const records=this.reservationRecords(peerId,expected);
        if(records.some(record=>
          record.releasedToUser||record.windowsJob||record.posixGroup||record.windowsHolder))throw nativeRetirementPending();

        if(ownedProcesses(this.home).records.some(record=>record.peerId===peerId&&record.releasedToUser&&ownedRecordMatchesGeneration(record,native)))
          throw nativeRetirementPending();
        assertNativeSupervisorRegistration(expected.configHome,inventory.supervisor);
      };
      const beforeSpawn=()=>{

        if(control.deadline!==undefined&&control.deadline-performance.now()<10000)throw nativeRetirementPending();
        try{this.assertNativeStop(expected.configHome,expected.sessionId,native,assertOwner);}
        catch(error){if(error instanceof BridgeError&&['claude_attachment_unverified','session_changed'].includes(error.code))
          throw nativeRetirementPending();throw error;}
      };
      beforeSpawn();
      const commit=await beforeStop?.(agent);
      await this.control(peerId,begin=>this.stopOfficialNativeReservation(expected,inventory.launch,()=>{beforeSpawn();begin();commit?.();},control.deadline));
      const stopped=guard();
      if(!stopped||!sameGeneration(stopped.native,identity))throw nativeRetirementPending();
      const {launchId,handle,sessionId,configHome,bootId}=expected,{pid,startedAt}=inventory.supervisor;

      saveNativeOwnership({...stopped,stopReceipt:{launchId,handle,sessionId,configHome,bootId,
        native:identity,supervisor:{pid,startedAt}}});
      control.acknowledgeStop?.();
      stoppedNative=identity;
      observationDeadline=Math.min(control.deadline??Infinity,performance.now()+3500);
    }
    const deadline=observationDeadline??control.deadline;
    let native:NativeOwnership['native'],records:OwnedProcessRecord[];
    let rereadAfterStop=!stopped;
    for(;;){
      if(observationDeadline!==undefined&&rereadAfterStop){
        if(!sameGeneration(generation(guard()),stoppedNative)||performance.now()>=observationDeadline)
          throw nativeRetirementPending('还在核对停止请求的结果。');
        const observed=await this.nativeRetirementInventory(scope,observationDeadline);
        if(!sameGeneration(observed.supervisor,inventory.supervisor))throw nativeRetirementPending();
        entries=reservationEntries(observed);
        if(entries.some(agent=>agent.pid&&agent.pid!==stoppedNative?.pid))throw nativeRetirementPending();
      }
      const known=guard();native=generation(known);
      if(stoppedNative&&!sameGeneration(native,stoppedNative))throw nativeRetirementPending();
      records=this.reservationRecords(peerId,expected);
      const currentRecords=records.filter(record=>!predatesLinuxBoot(record.bootId));
      if(records.some(record=>record.releasedToUser||record.windowsJob||record.posixGroup||record.windowsHolder)||
        currentRecords.some(record=>sameGeneration(record.identity,inventory.supervisor)))throw nativeRetirementPending('停止范围内有待核对的进程归属。');

      const previousBoot=predatesLinuxBoot(known?.bootId);
      const ownedIdentities=previousBoot?[]:[expected.native,native].filter(value=>value!==undefined);
      const identities=ownedIdentities.concat(currentRecords.map(record=>record.identity));
      if(!previousBoot&&!identities.length&&!records.length)throw nativeRetirementPending();
      const states=await Promise.all(identities.map(identity=>ownedProcessState(identity,{deadline})));
      if(reservationStopped(entries,known,inventory.supervisor)&&states.every(state=>state==='dead'))break;

      if(observationDeadline===undefined||states.includes('unknown')||performance.now()>=observationDeadline)
        throw nativeRetirementPending(states.some(state=>state!=='dead')?'尚未核验原启动的全部进程已经退出。':'Claude 的后台列表还没有确认它已经停止。');
      await delay(Math.min(150,Math.max(0,observationDeadline-performance.now())));
      rereadAfterStop=true;
    }

    const refreshed=await this.nativeRetirementInventory(scope,deadline);
    const current=guard();
    if(!sameGeneration(refreshed.supervisor,inventory.supervisor)||!sameGeneration(generation(current),native)||
      !reservationStopped(reservationEntries(refreshed),current,refreshed.supervisor))throw nativeRetirementPending('Claude 的后台列表或管理器已经变化。');
    assertNativeSupervisorRegistration(expected.configHome,refreshed.supervisor);
    const snapshot=(entries:OwnedProcessRecord[])=>entries.map(record=>JSON.stringify(record)).sort().join('\n');
    if(snapshot(this.reservationRecords(peerId,expected))!==snapshot(records)||deadline!==undefined&&performance.now()>=deadline)
      throw nativeRetirementPending('最终归属记录或退出核验期限已经变化。');
    control.settled?.({native,recordIds:records.map(record=>record.id).sort()});
  }
  protected stopOfficialNativeReservation(expected:ClaudeNativeReservation,launch:HostLaunch,beforeSpawn:()=>void,deadline?:number):Promise<string>{
    return runCli('claude',['stop',expected.handle],{config:this.config,home:this.home,timeout:10000,deadline,launch,beforeSpawn});
  }
  private forgetNative(binding:NativeOwnership):void{
    const {peerId,id}=binding;
    assertNativeSnapshot(this.home,peerId,binding);

    if(binding.sessionId&&(binding.phase==='bound'||binding.submission?.stage==='submitted')){
      const prior=resumeSource(this.home,peerId,binding.sessionId);
      if(prior&&prior.launchId!==id)clearRecovery(this.home,peerId,prior.launchId,'resume',prior.incidentId);
    }

    if(binding.recoveryStop)rememberResumeSource(binding);
    else clearRecovery(this.home,peerId,id,'waiting');
    forgetNativeOwnership(binding);
    if(this.nativeRestartWaits.get(peerId)?.launchId===id)this.nativeRestartWaits.delete(peerId);
  }
  cleanupNativeRetirement(peerId:string,expected:ClaudeNativeReservation,receipt:NonNullable<ClaudeNativeRetirement['settled']>,guard:()=>void):string|void{
    this.requireOpen();guard();
    const current=nativeOwnership(this.home,peerId,{includePreviousBoot:true});
    if(current){

      const binding=this.requiredNativeReservation(peerId,expected);
      if(!sameGeneration(binding.native,receipt.native))throw nativeRetirementPending();
    }
    const records=this.reservationRecords(peerId,expected);
    if(records.some(record=>!receipt.recordIds.includes(record.id)||record.releasedToUser||
      record.windowsJob||record.posixGroup||record.windowsHolder))throw nativeRetirementPending();
    for(const record of records)retireOwnedProcessRecord(record,'owned-release',guard);
    if(current){guard();this.forgetNative(current);return current.recoveryStop?.incidentId;}

    const saved=resumeSource(this.home,peerId,expected.sessionId);
    if(saved?.launchId===expected.launchId&&saved.handle===expected.handle&&sameLiteralPath(saved.configHome,expected.configHome))
      return saved.incidentId;
    if(!saved)clearRecovery(this.home,peerId,expected.launchId,'waiting');
  }
  async release(peer:Peer,beforeStop?:(agent:any)=>void|(()=>void)|Promise<void|(()=>void)>,control?:ClaudeReleaseControl):Promise<void>{
    this.requireOpen();
    if(peer.owner!=='nxbridge')throw new BridgeError('process_owned_by_user','用户窗口不由 nxbridge 停止。');
    return this.releaseOwned(peer,beforeStop,control);
  }
  private async idleChild(peer:Peer,child:ClaudeChildRecord){
    if(!child.idleStop)throw new BridgeError('claude_idle_stop_unsupported','当前的 Claude 后台无法在停止前确认空闲，已保留原会话。');
    const current=await childCall(this.home,child,'status'),health=current.health;
    if(!current.idleStop||current.sessionId!==peer.sessionId||current.phase!=='active'||current.human||!health||
      !['ready','failed'].includes(health.state)||health.tools.length||health.humanRequests?.length||
      !current.native||current.native.pid!==child.native?.pid||current.native.startedAt!==child.native?.startedAt)
      throw new BridgeError('session_busy','托管 Claude 仍在工作或身份无法核验，未自动停止。');
    return{current,health,native:current.native};
  }

  async detachedStopHandle(peer:Peer,expected:ClaudeReleaseGeneration,guard:()=>void){
    this.requireMember(peer);guard();
    if(peer.id!==expected.peerId||peer.sessionId!==expected.sessionId||!expected.native)throw nativeRetirementPending();
    if(expected.kind==='child'){
      const child=claudeChild(this.home,peer.id);
      if(child?.phase!=='active'||child.handoffId||nativeOwnership(this.home,peer.id))throw nativeRetirementPending();
      assertClaudeChildStopGeneration(child,expected);
      const {current}=await this.idleChild(peer,child);
      guard();
      assertClaudeChildStopGeneration(current,expected);
      return;
    }
    const check=()=>{
      const binding=this.requiredNativeReservation(peer.id,expected);
      if(!sameGeneration(binding.native,expected.native)||binding.recoveryStop||
        binding.stopReceipt!==undefined&&!matchesStopReceipt(binding))throw nativeRetirementPending();
      return binding;
    };
    const binding=check();
    const inventory=await this.retirementInventory({...expected,configHomeExplicit:binding.configHomeExplicit,nativeScript:binding.nativeScript});
    this.requireMember(peer);guard();
    const current=check(),supervisor=current.stopReceipt?.supervisor??current.supervisor;
    if(!inventory||terminalRows(current,inventory.agents,!!current.stopReceipt))return;
    const related=inventory.agents.filter(agent=>agent.id===expected.handle||agent.sessionId===expected.sessionId);
    const agent=related[0];
    if(related.length!==1||!agent||agent.kind!=='background'||agent.id!==expected.handle||agent.sessionId!==expected.sessionId||
      agent.pid!==expected.native?.pid||agent.status!=='idle'||agent.waitingFor||
      supervisor&&!sameGeneration(supervisor,inventory.supervisor))throw nativeRetirementPending();
    assertNativeSupervisorRegistration(expected.configHome,inventory.supervisor);
    return expected.handle;
  }

  async stopDetachedBackground(peer:Peer,expected:ClaudeReleaseGeneration,beforeStop:(agent:any)=>Promise<()=>void>,guard:()=>void){
    const changed=()=>new BridgeError('process_record_changed','原后台的启动归属已改变，未提交停止。');
    const check=()=>{
      this.requireMember(peer);guard();
      if(!expected.launchId||expected.peerId!==peer.id||expected.sessionId!==peer.sessionId||!expected.native)throw changed();
      if(expected.kind==='native'){
        const binding=this.requiredNativeReservation(peer.id,expected);
        if(!sameGeneration(binding.native,expected.native)||binding.recoveryStop||binding.stopReceipt!==undefined)throw changed();
      }else{
        const child=claudeChild(this.home,peer.id);
        if(child?.phase!=='active'||child.handoffId||nativeOwnership(this.home,peer.id))throw changed();
        assertClaudeChildStopGeneration(child,expected);
      }
    };
    check();
    return this.releaseOwned(peer,async agent=>{
      if(agent.status!=='idle'||agent.pid!==expected.native?.pid)throw changed();
      if(expected.kind==='native'){
        if(agent.id!==expected.handle)throw changed();
      }else assertClaudeChildStopGeneration(agent.worker,expected);
      return beforeStop(agent);
    },{guard:check,retainNativeProof:true});
  }
  private async releaseOwned(peer:Peer,beforeStop?:Parameters<ClaudeAdapter['release']>[1],control?:ClaudeReleaseControl):Promise<void>{
    if(control?.generation)return this.releaseGeneration(peer,control.generation,control);
    control?.guard();
    let binding=nativeOwnership(this.home,peer.id,{includePreviousBoot:true});

    const observation=isNativeResumeObservation(binding),unverifiedStop=()=>new BridgeError('claude_release_pending','还不能确认恢复的进程属于原会话，也无法确认停止结果。');
    if(binding?.phase==='unproven'){
      if(beforeStop||control?.settled)throw unverifiedStop();
      return;
    }
    const memberChild=claudeChild(this.home,peer.id);
    if(binding&&memberChild&&!nativeHandback(binding,memberChild.sessionId,memberChild))throw unverifiedStop();
    if(beforeStop&&!memberChild){
      this.requireNativeMode(peer);
      const prepare=beforeStop;
      beforeStop=async agent=>{
        const commit=await prepare(agent);
        return()=>{this.requireNativeMode(peer);commit?.();};
      };
    }
    if(observation&&(!memberChild||memberChild.sessionId!==(peer.sessionId??binding?.sessionId))){
      if(beforeStop||control?.settled)throw unverifiedStop();
      return;
    }

    if(memberChild){
      let child=memberChild;
      if(peer.sessionId&&child.sessionId!==peer.sessionId)throw new BridgeError('session_changed','托管 Claude 已切换会话，未停止。');
      const guard=(expected=child)=>{this.requireOpen();control?.guard();assertClaudeChildRelease(this.home,expected);};
      guard();
      if(!beforeStop&&!binding&&child.phase==='starting'){
        const authorized=this.nativeControls.observe(peer.id);
        const current=(expected:ClaudeChildRecord)=>{
          guard(expected);assertNativeSnapshot(this.home,peer.id,undefined);
          return authorized();
        };
        child=await reconcileClaudeChildStart(this.home,child,current,control&&!control.observeStopOnly?current:undefined,true)??child;
      }
      const expected=child.launchId&&child.configHome&&child.worker&&child.native?{
        peerId:child.peerId,sessionId:child.sessionId,address:child.address,configHome:child.configHome,configHomeExplicit:child.configHomeExplicit,
        launchId:child.launchId,bootId:child.bootId,worker:child.worker,wrapper:child.wrapper,native:child.native,
      }:undefined;
      if(beforeStop){

        if(predatesLinuxBoot(child.bootId)||child.native&&(await Promise.all([child.native,child.worker,child.wrapper].filter(Boolean).map(identity=>ownedProcessState(identity!)))).every(state=>state==='dead'))return;
        const {current,health,native}=await this.idleChild(peer,child);
        guard();
        const commit=await beforeStop({status:'idle',pid:native.pid,worker:current});
        const idle={native,lastEventAt:health.lastEventAt};
        await this.control(peer.id,begin=>stopClaudeChild(this.home,current,undefined,idle,guard,()=>{guard();begin();commit?.();},expected));
      }else await this.control(peer.id,begin=>stopClaudeChild(this.home,child,undefined,undefined,()=>{guard();begin();},undefined,expected));
      control?.settled?.();
      return;
    }
    if(binding?.releasedToUser)throw new BridgeError('process_owned_by_user','该后台会话已经交给用户窗口，未停止。');
    if(binding&&!binding.sessionId&&!binding.handle){
      if(!nativeLaunchUnsubmitted(binding))
        throw new BridgeError('claude_release_unresolved',CLAUDE_UNRESOLVED_LAUNCH_NOTICE);
      if(!beforeStop){control?.settled?.();this.forgetNative(binding);}
      return;
    }
    if(binding?.phase==='failed'){if(!beforeStop){control?.settled?.();this.forgetNative(binding);}return;}
    const previousBoot=predatesLinuxBoot(binding?.bootId);
    if(binding?.handle&&binding.sessionId&&binding.phase==='bound'){
      if(peer.sessionId&&peer.sessionId!==binding.sessionId)throw new BridgeError('session_changed','后台归属与要释放的会话不符，未停止。');
      return this.releaseBoundNative({...binding,handle:binding.handle,sessionId:binding.sessionId},control,beforeStop);
    }
    if(binding?.phase==='bound'&&(binding.handle||previousBoot))
      throw nativeRetirementPending();
    const readOwned=()=>ownedProcesses(this.home).records.filter(value=>value.role==='claude-native'&&value.peerId===peer.id&&(!previousBoot||ownedRecordPredatesBoot(value)));
    const sessionId=peer.sessionId??binding?.sessionId;
    const records=readOwned().filter(value=>(!sessionId||value.sessionId===sessionId)&&
      (!binding||value.proof.launchId===binding.id||value.proof.launchId===undefined&&value.configHome&&sameDirectory(value.configHome,binding.configHome)));
    if(!binding&&!records.length){if(!peer.sessionId&&!control?.settled)return;throw new BridgeError('claude_launch_unverified','缺少后台会话启动归属，保留进程。请运行 doctor 核对。');}
    if(binding?.sessionId&&peer.sessionId&&binding.sessionId!==peer.sessionId)throw new BridgeError('session_changed','后台归属与要释放的会话不符，未停止。');
    const changed=()=>new BridgeError('process_record_changed','Claude 后台的停止归属已经变化，已保留当前归属记录。');
    const assertOriginalBinding=()=>{
      this.requireOpen();control?.guard();
      if(claudeChild(this.home,peer.id))throw changed();
      const current=nativeOwnership(this.home,peer.id,{includePreviousBoot:true});
      if(!binding){if(current)throw changed();return;}
      if(!current||current.id!==binding.id||current.bootId!==binding.bootId||current.phase!==binding.phase||current.releasedToUser||
        current.peerId!==binding.peerId||current.sessionId!==binding.sessionId||current.handle!==binding.handle||
        current.native?.pid!==binding.native?.pid||current.native?.startedAt!==binding.native?.startedAt||
        !sameDirectory(current.home,binding.home)||!sameLiteralPath(current.configHome,binding.configHome)||current.configHomeExplicit!==binding.configHomeExplicit)throw changed();
    };
    const directory=binding?.configHome??records[0]?.configHome??selectHostLaunch('claude',this.config,{sessionId:sessionId??undefined}).configHome;

    const supervisor=previousBoot?undefined:await nativeSupervisorIdentity(directory);
    const agents=supervisor?await this.list(sessionId??undefined,directory,undefined,binding):[],matches=agents.filter(value=>
      !!sessionId&&value.sessionId===sessionId||!!binding?.handle&&value.id===binding.handle);
    const live=matches.filter(value=>value.pid||!['completed','exited','failed','stopped'].includes(value.state));
    if(live.length>1||matches.filter(value=>binding?.handle&&value.id===binding.handle).length>1||
      matches.some(value=>binding?.handle&&value.id===binding.handle&&sessionId&&value.sessionId!==sessionId))
      throw new BridgeError('ambiguous_background','原 handle 或会话对应的后台实例无法唯一核验，未停止。');
    const agent=live[0];
    let nativeForFallback:ProcessIdentity|undefined;
    if(agent){
      if(control?.observeStopOnly)throw nativeRetirementPending();
      if(agent.kind!=='background')throw new BridgeError('process_owned_by_user','当前会话由前台窗口运行，未停止用户窗口。');
      const native=agent.pid?await processIdentity(agent.pid):undefined;
      if(!native||typeof agent.sessionId!=='string'||!agent.sessionId||typeof agent.id!=='string'||!agent.id)
        throw new BridgeError('claude_attachment_unverified','Claude 后台尚未发布可核验的原生进程与接入状态，未停止。');
      let assertStopAuthority=assertOriginalBinding;
      if(binding){
        const capture=binding.phase==='intent'?bindNativeLaunch:captureNativeProcess;
        binding=await capture(binding,agent,undefined,undefined,this.requireOpen);
        if(binding.phase==='bound'&&binding.handle&&binding.sessionId)
          return this.releaseBoundNative({...binding,handle:binding.handle,sessionId:binding.sessionId},control,beforeStop);
        assertStopAuthority=()=>{
          assertOriginalBinding();
          if(!sameGeneration(binding?.native,native))throw changed();
        };
      }else{
        const recorded=records.find(value=>!value.releasedToUser&&value.sessionId===agent.sessionId&&
          !!value.configHome&&sameDirectory(value.configHome,directory)&&(!value.handle||value.handle===agent.id)&&ownedRecordMatchesGeneration(value,native));
        if(!recorded)throw new BridgeError('claude_launch_unverified','当前后台 handle 不属于已记录的启动，未停止。');
        assertStopAuthority=()=>{
          assertOriginalBinding();
          if(!readOwned().some(value=>value.id===recorded.id&&!value.releasedToUser&&value.handle===recorded.handle&&
            value.sessionId===recorded.sessionId&&value.configHome===recorded.configHome&&
            value.proof.kind===recorded.proof.kind&&value.proof.launchId===recorded.proof.launchId&&ownedRecordMatchesGeneration(value,native)))throw changed();
        };
      }
      const guard=()=>this.assertNativeStop(directory,agent.sessionId,native,()=>{
        assertStopAuthority();assertNativeSupervisorRegistration(directory,supervisor!);
      });
      guard();
      const commit=await beforeStop?.(agent);
      await this.control(peer.id,begin=>runCli('claude',['stop',agent.id],{config:this.config,home:this.home,sessionId:sessionId??undefined,
        launch:selectHostLaunch('claude',this.config,{home:this.home,sessionId:sessionId??undefined,...claudeRestoreAffinity(binding,{configHome:directory})}),beforeSpawn:()=>{guard();begin();commit?.();}}));
      assertOriginalBinding();
      const terminal=await this.list(agent.sessionId,directory,undefined,binding);
      const current=await nativeSupervisorIdentity(directory);
      assertOriginalBinding();
      if(!sameGeneration(supervisor,current)||terminal.some(value=>(value.id===agent.id||value.sessionId===agent.sessionId)&&
        (value.pid||!['completed','exited','failed','stopped'].includes(value.state)))||await ownedProcessState(native)!=='dead')
        throw nativeRetirementPending();
      for(const record of records)if(await ownedProcessState(record.identity)!=='dead')throw nativeRetirementPending();
    }else if(beforeStop){
      if(previousBoot){

        assertOriginalBinding();if(binding)this.forgetNative(binding);return;
      }

      const native=binding?.native;
      if(!native||!(await Promise.all([native,...records.map(record=>record.identity)].map(ownedProcessState))).every(state=>state==='dead'))
        throw new BridgeError('claude_idle_stop_unverified','Claude 后台未发布可核验的空闲 handle，已保留原会话。');
      assertOriginalBinding();

      if(binding?.phase==='bound')this.forgetNative(binding);
      return;
    }else if(!previousBoot){
      const identities=binding?.native?[binding.native,...records.map(record=>record.identity)]:records.map(record=>record.identity);
      if((await Promise.all(identities.map(identity=>ownedProcessState(identity)))).some(state=>state!=='dead')){
        if(control?.observeStopOnly)throw nativeRetirementPending();

        const candidates=await Promise.all((binding?.native?[binding.native]:identities).map(identity=>processIdentity(identity.pid).then(value=>
          value.startedAt===identity.startedAt?value:undefined,()=>undefined)));
        if(sessionId)for(const candidate of candidates){
          if(!candidate)continue;
          try{this.assertNativeStop(directory,sessionId,candidate,assertOriginalBinding);nativeForFallback=candidate;break;}catch(error){
            if(!(error instanceof BridgeError)||!['claude_attachment_unverified','session_changed'].includes(error.code))throw error;
          }
        }
        if(!nativeForFallback)throw new BridgeError('claude_attachment_unverified','无法核验原 Claude 后台无人接入，已保留进程。');
      }
    }
    const selected=new Set(records.map(record=>record.id));
    for(let pending=records;;pending=[]){
      assertOriginalBinding();

      if(binding)for(const record of readOwned())if(record.proof.launchId===binding.id&&record.sessionId===sessionId&&
        record.configHome&&sameDirectory(record.configHome,directory)&&!selected.has(record.id)){
        selected.add(record.id);pending.push(record);
      }
      if(!pending.length)break;

      const parent=nativeForFallback&&await claudeBackgroundHost(nativeForFallback,binding?undefined:sessionId??undefined,undefined,binding?.nativeScript);
      for(const record of pending.sort((a,b)=>Number(!!parent&&sameGeneration(b.identity,parent))-Number(!!parent&&sameGeneration(a.identity,parent)))){
        const state=previousBoot?'dead':await ownedProcessState(record.identity);
        if(state==='dead'){
          await this.control(peer.id,begin=>{
            const submit=()=>{assertOriginalBinding();begin();};

            if(record.windowsJob||record.posixGroup)submit();
            return releaseOwnedProcess(record,submit);
          });
        }else{
          const native=nativeForFallback,sid=sessionId??agent?.sessionId;
          if(!native||!sid||!sameGeneration(record.identity,native)&&!sameGeneration(record.identity,parent)||
            record.sessionId!==sid||!record.configHome||!sameDirectory(record.configHome,directory)||
            record.windowsJob||record.posixGroup||record.windowsHolder)
            throw new BridgeError('claude_attachment_unverified','无法核验后继 Claude 进程的接入状态，已保留进程。');
          await this.control(peer.id,begin=>stopOwnedProcess(record.identity,{beforeSignal:()=>{
            this.assertNativeStop(directory,sid,native,()=>{
              assertOriginalBinding();
              const current=readOwned().find(value=>value.id===record.id);
              if(!current||current.releasedToUser||!sameGeneration(current.identity,record.identity)||
                current.proof.kind!==record.proof.kind||current.proof.launchId!==record.proof.launchId||
                current.handle!==record.handle||current.sessionId!==record.sessionId||current.configHome!==record.configHome||
                current.windowsJob||current.posixGroup||current.windowsHolder)throw changed();
            });
            begin();
          }}));
          retireOwnedProcessRecord(record,'owned-release',assertOriginalBinding);
        }
      }
    }
    if(!previousBoot&&binding?.phase==='intent')throw new BridgeError(binding.handle?'claude_release_pending':'claude_release_unresolved',binding.handle?'原生后台启动结果尚未确认，保留归属记录。':CLAUDE_UNRESOLVED_LAUNCH_NOTICE);
    if(control?.settled){
      if(!previousBoot&&(!binding?.native||await ownedProcessState(binding.native)!=='dead'))
        throw new BridgeError('claude_release_pending','还没确认原来的 Claude 进程已经退出，仍保留它的启动记录。');
      assertOriginalBinding();control.settled();
    }
    if(binding)this.forgetNative(binding);
  }

  sealForHandoff():void{
    this.closed=true;
    try{

      for(const intent of this.preparing)failNativeLaunch(intent,'原协调器已关闭，未提交启动。',true);
    }finally{this.preparing.clear();}
  }
  close():void{
    try{this.sealForHandoff();}finally{this.replySockets.close();}
  }
}
