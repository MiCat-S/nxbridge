import type {Endpoint,Peer,RegisterInput} from '../../types.js';
import type {Store} from '../../storage/store.js';
import type {CooperationMembership} from '../../shared/room-model.js';
import type {ClaudeAdapter} from '../../hosts/claude/adapter.js';
import {claudeChild} from '../../hosts/claude/claude-child.js';
import {workerExited} from '../../hosts/claude/claude-mode.js';
import {claudeAutoKey,observeClaudeAuto,rememberCopy,type ClaudeAutoFallback} from '../../hosts/claude/claude-auto-mode.js';
import {contextKey,holdKey,custodyFor,custodyKey,revokeResumes,physical,physicalHold,recordContextHold,resumeCurrent,resumeMember,
  resumeScope,sameWriter,retireLegacyPreflight,type ClaudeResume,type ContextResume,type ResumeCustody} from '../../storage/claude-resume-state.js';
import {nativeLaunchUnsubmitted,nativeOwnership,nativeResumeUnsubmitted,forgetNativeOwnership} from '../../process/owned-native.js';
import {ownedProcessState} from '../../process/process-stop.js';
import {predatesLinuxBoot} from '../../process/owned-processes.js';
import {BridgeError,describeError} from '../../shared/errors.js';
import {sameDirectory} from '../../shared/files.js';
import {roomDeletionHeld} from '../rooms/deleted-session-state.js';
import {restoreState} from '../pairing/pair-restore.js';
import {currentRecoveryScope,recoveryAttemptUnsettled,type ManagedIncident,type ManagedRecovery} from '../recovery/managed-recovery.js';
import {closeVerifiedEndpoint} from './closed-generation.js';

export interface ResumeRestart {
  kind:'manual'|'context';
  check:()=>void;
  commit:(id:string,worker:boolean)=>void;
  stopped:(receipt?:ClaudeAutoFallback['receipt'])=>void;
  resume:()=>Promise<void>;
}
export interface ResumeLaunch {
  guard:()=>void;
  claim:(attempt:string,workerId?:string)=>void;
}

interface Ports {
  store:Store;home:string;adapter:ClaudeAdapter;engine:ManagedRecovery;
  authorized:(peer:Peer,group:CooperationMembership)=>boolean;
  busy:(id:string)=>boolean;
  writing:(peer:Peer)=>boolean;
  reserve:(id:string)=>()=>void;
  incident:(peer:Peer,group:CooperationMembership)=>ManagedIncident;
  restart:(peer:Peer,ep:Endpoint,group:CooperationMembership,work:ResumeRestart)=>Promise<void>;
  prepare:(peer:Peer,group:CooperationMembership,work:ResumeLaunch)=>Promise<unknown>;
  verify:(peer:Peer)=>Promise<void>;
  notify:(peer:Peer,value:ClaudeAutoFallback)=>void;
}

const changed=()=>new BridgeError('fallback_changed','会话、成员资格或原生预约已改变，未继续操作。');
const unavailable=()=>new BridgeError('claude_start_pending','后台操作仍需核验，消息已保留，未重复启动。');
const keyFor=(id:string,value:ClaudeResume)=>'hold' in value?contextKey(id):claudeAutoKey(id);
const awaitingLaunch=(value:ClaudeResume)=>['launching','unknown','binding'].includes(value.phase);


export function resumeHasWork(store:Store,peer:Peer,group:CooperationMembership):boolean{
  if(group.membershipId?store.rooms.hasReplacementWork(group.membershipId,true):
    store.partnerRestartUnsettled(group.id,peer.id)||store.expectedReplyFacts(group.id,peer.id).length)return true;
  return store.questions(true).some(q=>q.from===peer.id||q.to===peer.id)||
    store.peers().some(p=>p.kind==='subagent'&&['busy','starting','needsHuman','unknown'].includes(p.state)&&
      (p.rootPeerId===peer.id||p.host===peer.host&&p.parentId===peer.sessionId));
}

export class ClaudeResumeCoordinator {
  private readonly active=new Set<string>();
  constructor(private readonly ports:Ports){
    const {store}=ports;
    for(const family of ['claudeAutoFallback','claudeContextResume']){
      for(const key of store.settingKeys(family))store.faults.sync('claude_resume_restart:'+key,()=>{
        const value=store.setting<ClaudeResume>(key);
        if(value?.phase==='launching')store.setSetting(key,{...value,phase:'unknown'});
      });
    }
  }

  async sweep(peer:Peer):Promise<void>{
    const {store}=this.ports,id=peer.id;
    if(peer.host!=='claude'||this.active.has(id))return;
    this.active.add(id);
    try{
      const hold=store.setting<string>(holdKey(id));
      if(hold&&!store.setting(contextKey(id))){
        const binding=store.bindings.current(id);
        if(binding&&peer.owner==='nxbridge')store.transaction(()=>recordContextHold(store,peer,binding,true));
      }
      if(store.setting(contextKey(id))||store.setting(claudeAutoKey(id)))
        store.transaction(()=>revokeResumes(store,peer,roomDeletionHeld(store,id)||!!store.setting('takeover:'+id)));
      if(this.ports.busy(id))return;
      await this.reconcileCustody(id);
      peer=store.peer(id);
      if(peer.owner!=='nxbridge'||roomDeletionHeld(store,id)||store.setting('claudeReplacement:'+id)||
        custodyFor(store,id).some(entry=>sameWriter(peer,entry)))return;
      const ep=store.endpoint(id);
      if(ep)observeClaudeAuto(store,peer,ep);
      const value=store.setting<ContextResume>(contextKey(id))??store.setting<ClaudeAutoFallback>(claudeAutoKey(id));
      if(!value||value.phase==='resolved'||!resumeCurrent(store,peer,value))return;
      const group=resumeMember(store,peer,value)!;
      if(group.paused||!this.ports.authorized(peer,group)||this.ports.busy(id))return;
      if(retireLegacyPreflight(store,id,value,ep))return;
      if('reason' in value&&value.phase==='ready'){
        const mode=ep?.nativePermission?.mode;
        if(!value.mode_checked&&mode&&mode!=='unknown'){
          value.mode_checked=true;
          if(mode!=='default')Object.assign(value,{phase:'unknown',mode_mismatch:true,error:'副本首次上报的权限不是手动模式，未再次创建副本。'});
          store.setSetting(claudeAutoKey(id),value);
        }
        this.ports.notify(peer,value);return;
      }
      if('reason' in value&&value.mode_mismatch){
        if(ep?.nativePermission?.mode==='default')store.setSetting(claudeAutoKey(id),{...value,phase:'resolved',error:undefined});
        return;
      }
      if(value.transferred||value.phase==='failed')return;
      const task=new ClaudeResumeTask(this.ports,peer,group,value);
      await task.advance();
    }finally{this.active.delete(id);}
  }


  async open(peer:Peer):Promise<void>{
    const {store}=this.ports,id=peer.id;
    const value=store.setting<ClaudeAutoFallback>(claudeAutoKey(id)),group=value&&resumeMember(store,peer,value);
    if(value&&group&&resumeCurrent(store,peer,value)){
      if(physical(value)){
        if(!awaitingLaunch(value)||value.transferred||!value.launch_id)throw unavailable();
        await new ClaudeResumeTask(this.ports,peer,group,value).checkLaunch();
        if(store.setting<ClaudeAutoFallback>(claudeAutoKey(id))?.phase!=='ready')throw unavailable();
      }else if(value.phase==='ready'){
        if(!value.mode_checked)store.setSetting(claudeAutoKey(id),{...value,mode_checked:true});
      }else if(value.phase!=='resolved')store.setSetting(claudeAutoKey(id),{...value,phase:'resolved',error:undefined});
    }
    if(physicalHold(store,store.peer(id)))throw unavailable();
  }


  private async reconcileCustody(id:string){
    const {home,store,adapter}=this.ports;
    for(const entry of custodyFor(store,id)){
      if(entry.worker){
        const child=claudeChild(home,id);
        if(child?.launchId&&child.launchId===(entry.launch_id??entry.stop_id)&&child.sessionId===entry.source&&
          !child.foreground&&!child.handoffId&&!['handoff','user'].includes(child.phase)&&
          (child.hostUnsubmitted||await workerExited(child))&&JSON.stringify(claudeChild(home,id))===JSON.stringify(child)&&
          !store.activeEndpoints(id).some(ep=>ep.pid===child.native?.pid&&ep.procStart===child.native.startedAt))
          this.settled(id,entry);
        continue;
      }
      const proof=nativeOwnership(home,id,{includePreviousBoot:true});
      if(!proof||proof.releasedToUser||proof.peerId!==id||proof.id!==(entry.launch_id??entry.stop_id)||
        entry.native&&(entry.native.pid!==proof.native?.pid||entry.native.startedAt!==proof.native.startedAt))continue;
      const current=()=>custodyFor(store,id).some(x=>JSON.stringify(x)===JSON.stringify(entry));
      const guard=()=>{if(!current()||nativeOwnership(home,id,{includePreviousBoot:true})?.id!==proof.id)throw changed();};
      if(entry.launch_id&&(entry.task==='manual'?nativeLaunchUnsubmitted(proof):nativeResumeUnsubmitted(proof))){
        guard();forgetNativeOwnership(proof);this.settled(id,entry);continue;
      }
      if(!proof.sessionId||proof.phase!=='bound'||!proof.handle||!proof.native||store.activeEndpoints(id).some(ep=>
        ep.pid===proof.native!.pid&&ep.procStart===proof.native!.startedAt))continue;
      const target=entry.task==='context'||entry.stop_id?entry.source:entry.target??proof.sessionId;
      if(proof.sessionId!==target)continue;
      let verified=false;
      try{
        await adapter.release({...store.peer(id),sessionId:target},undefined,{guard,observeStopOnly:true,retainNativeProof:true,
          generation:{kind:'native',peerId:id,launchId:proof.id,handle:proof.handle,sessionId:target,configHome:proof.configHome,bootId:proof.bootId,native:proof.native},
          settled:receipt=>{verified=receipt?.native?.pid===proof.native!.pid&&receipt.native.startedAt===proof.native!.startedAt;}});
        guard();
        if(verified&&!store.activeEndpoints(id).some(ep=>ep.pid===proof.native!.pid&&ep.procStart===proof.native!.startedAt))this.settled(id,entry);
      }catch(error){if(!(error instanceof BridgeError))throw error;}
    }
  }

  private settled(id:string,entry:ResumeCustody){
    const {store,engine}=this.ports,incident=entry.attempt&&engine.get(id);
    if(incident&&incident.sessionId===entry.source&&incident.attempts.at(-1)?.id===entry.attempt){
      engine.settled(incident,unavailable());
      engine.absent(incident);
    }
    const remaining=custodyFor(store,id).filter(x=>JSON.stringify(x)!==JSON.stringify(entry));
    if(remaining.length)store.setSetting(custodyKey(id),remaining);else store.deleteSetting(custodyKey(id));
  }
}


class ClaudeResumeTask {
  constructor(private readonly ports:Ports,private readonly peer:Peer,private readonly group:CooperationMembership,
    private readonly value:ClaudeResume){}

  private current(){
    const {store}=this.ports,{peer,value}=this;
    return JSON.stringify(store.setting(keyFor(peer.id,value)))===JSON.stringify(value);
  }

  private save(patch:Partial<ClaudeResume>){
    const {store}=this.ports,{value,peer}=this;
    if(!this.current())throw changed();
    const next={...value,...('reason' in value&&patch.phase&&patch.phase!==value.phase?{phase_at:Date.now()}:{}),...patch};
    store.setSetting(keyFor(peer.id,value),next);Object.assign(value,next);
  }

  private guard=(checkWork=true)=>{
    const {store}=this.ports,{peer,value,group}=this,member=store.peer(peer.id);
    if(!this.current()||!resumeCurrent(store,member,value)||!this.ports.authorized(member,group)||
      roomDeletionHeld(store,peer.id)||store.setting('claudeReplacement:'+peer.id)||
      custodyFor(store,peer.id).some(entry=>sameWriter(member,entry)))throw changed();
    if(checkWork&&(this.ports.writing(member)||resumeHasWork(store,member,group)))
      throw new BridgeError('session_busy','原会话还有工作或未结算的投递。');
  };

  async advance(){
    const {peer,value,group}=this,{store,home,engine}=this.ports,id=peer.id;
    try{
      if(awaitingLaunch(value)){
        if(value.phase==='launching'||value.phase==='binding'&&Date.now()-('phase_at' in value?value.phase_at??value.at:value.at)>=60000)
          this.save({phase:'unknown'});
        await this.checkLaunch();return;
      }
      if(this.ports.writing(peer)||resumeHasWork(store,peer,group))return;
      const ep=store.endpoint(id)??store.endpoints(id).find(e=>e.epoch===value.source_epoch);
      if(!ep||ep.epoch!==value.source_epoch||!ep.configHome||!ep.pid||!ep.procStart)return;
      if(!value.route&&value.phase==='pending')this.save(resumeScope(store,peer,ep,group,value.at||store.settingUpdatedAt(keyFor(id,value))));
      if(value.phase==='stopping'&&!value.stopped){
        await this.observeStop(ep);return;
      }
      if('reason' in value){
        if(value.requested_mode&&value.phase==='blocked')return;
        const mode=ep.nativePermission?.mode;
        if(mode&&!['auto','unknown'].includes(mode)){this.save({phase:'resolved',session_id:peer.sessionId!,error:undefined});return;}
        if(!value.stopped&&(claudeChild(home,id)||ep.nativeBackground?.crons)){
          if(value.phase!=='blocked'||value.pre_stop)this.save({phase:'blocked',pre_stop:undefined,error:'原会话有定时任务或由 Claude worker 托管，保留原会话继续运行。'});
          return;
        }
        if(!value.stopped&&(ep.pendingContext||(ep.nativeBackground?.observedAt??-1)<value.denied_at))return;
      }
      if(value.stopped){
        const release=this.ports.reserve(id);
        try{await this.launch(ep);}finally{release();}
        return;
      }
      const source=nativeOwnership(home,id),worker=claudeChild(home,id),owner=worker??source;
      if(!owner?.configHome||owner.sessionId!==peer.sessionId||!sameDirectory(owner.configHome,ep.configHome)||
        owner.native?.pid!==ep.pid||owner.native.startedAt!==ep.procStart||
        (worker?worker.foreground||!worker.launchId||['user','handoff'].includes(worker.phase):
          source?.phase!=='bound'||source.releasedToUser||!source.handle))return;
      if(!ep.active||peer.state==='offline'||'hold' in value){
        const dead=predatesLinuxBoot(owner.bootId)||await ownedProcessState(owner.native)==='dead';
        this.guard();
        if(dead){
          if('reason' in value){this.save({phase:'resolved'});return;}
          if(worker&&!await workerExited(worker))return;
          if(this.ports.busy(id))return;
          const release=this.ports.reserve(id);
          try{
            this.guard();
            const current=worker?claudeChild(home,id):nativeOwnership(home,id);
            if(JSON.stringify(current)!==JSON.stringify(owner))return;
            if(await restoreState(peer,ep.configHome)!=='resumable')return;
            store.transaction(()=>{
              this.guard();
              if(JSON.stringify(worker?claudeChild(home,id):nativeOwnership(home,id))!==JSON.stringify(owner))throw changed();
              closeVerifiedEndpoint(store,group.membershipId,ep,peer.sessionId);
              store.updatePeer(id,{state:'offline'});
              this.save({stopped:true,stop_id:worker?worker.launchId:source!.id,worker:worker?true:undefined});
            });
            await this.launch(ep);
          }finally{release();}
          return;
        }
      }
      if(!ep.active||!ep.bindingEpoch||!value.binding_key||peer.state!=='ready')return;
      if('hold' in value&&!engine.due(this.ports.incident(peer,group)))return;
      if(await restoreState(peer,ep.configHome)!=='resumable')return;
      this.guard();
      await this.ports.restart(peer,ep,group,{
        kind:'hold' in value?'context':'manual',
        check:()=>{
          this.guard();
          if('reason' in value){
            const actual=store.endpoint(id);
            if(!actual||actual.pendingContext||(actual.nativeBackground?.observedAt??-1)<value.denied_at||
              !['auto','unknown'].includes(actual.nativePermission?.mode??'unknown'))throw changed();
          }
        },
        commit:(stop_id,worker)=>{
          this.guard();
          if('reason' in value&&(!source||worker||stop_id!==source.id))throw changed();
          this.save({phase:'stopping',stop_id,worker:worker?true:undefined,...('reason' in value?{source,pre_stop:undefined,error:undefined}:{})});
        },
        stopped:receipt=>this.save({phase:'pending',stopped:true,...('reason' in value?{receipt}:{})}),
        resume:()=>this.launch(ep),
      });
    }catch(error){
      if(!(error instanceof BridgeError))throw error;
      if(!this.current()||error.code==='fallback_changed'||!resumeCurrent(store,store.peer(id),value))return;
      if('reason' in value&&!value.stop_id&&error.code==='claude_mode_pending'){

        if(!value.pre_stop)this.save({phase:'blocked',pre_stop:true,error:undefined});
      }else if(awaitingLaunch(value)){
        if('reason' in value&&value.error!==describeError(error))this.save({error:describeError(error).slice(0,1200)});
      }
    }
  }

  private async observeStop(ep:Endpoint){
    const {peer,value,group}=this,{home,store,adapter}=this.ports;
    const source=nativeOwnership(home,peer.id),worker=claudeChild(home,peer.id);
    const id=value.stop_id??('reason' in value?value.source?.id:undefined);
    if(!id)return;
    const release=this.ports.reserve(peer.id);
    let receipt:ClaudeAutoFallback['receipt'];
    try{
      if(worker){
        if(!value.worker||worker.launchId!==id||worker.sessionId!==peer.sessionId||worker.foreground||
          !worker.worker||!worker.native||worker.native.pid!==ep.pid||worker.native.startedAt!==ep.procStart||
          !await workerExited(worker)||
          JSON.stringify(claudeChild(home,peer.id))!==JSON.stringify(worker))return;
      }else{
        if(!source?.native||source.id!==id||source.sessionId!==peer.sessionId||source.releasedToUser||source.phase!=='bound'||
          source.native.pid!==ep.pid||source.native.startedAt!==ep.procStart||!source.handle)return;
        await adapter.release(peer,undefined,{guard:()=>this.guard(false),observeStopOnly:true,retainNativeProof:true,
          settled:result=>{if(result?.native?.pid===ep.pid&&result?.native?.startedAt===ep.procStart)receipt=result;}});
        if(!receipt)return;
      }
      store.transaction(()=>{
        this.guard(false);closeVerifiedEndpoint(store,group.membershipId,ep,peer.sessionId);
        store.updatePeer(peer.id,{state:'offline'});this.save({phase:'pending',stopped:true,...('reason' in value?{receipt}:{})});
      });
      await this.launch(ep);
    }finally{release();}
  }

  private async launch(ep:Endpoint){
    const {peer,value,group}=this,{home,store,adapter,engine}=this.ports,id=peer.id;
    if(!value.stopped||await restoreState(peer,ep.configHome)!=='resumable')return;
    this.guard();
    if('reason' in value){
      const source=value.source;
      if(!source?.handle||value.launch_id||source.id!==value.stop_id||!value.receipt||!source.sessionId)return;

      adapter.cleanupNativeRetirement(id,{launchId:source.id,handle:source.handle,sessionId:source.sessionId,
        configHome:source.configHome,bootId:source.bootId,native:source.native},value.receipt,this.guard);
      const before=()=>{
        this.guard();
        if(value.launch_id&&nativeOwnership(home,id)?.id!==value.launch_id)throw changed();
      };
      const session_id=await adapter.createManualCopy(peer,source,before,launch_id=>store.transaction(()=>{
        this.guard();
        if(value.launch_id||nativeOwnership(home,id)?.id!==launch_id)throw changed();
        this.save({phase:'launching',requested_mode:'default',launch_id});rememberCopy(store,id,value.old_session_id);
      }));
      before();
      if(!value.launch_id||!session_id||session_id===peer.sessionId)throw unavailable();
      this.save({phase:'binding',session_id});
    }else{
      if(value.launch_id||(value.attempts??0)>=2)return;
      const incident=this.ports.incident(store.peer(id),group);
      if(!engine.due(incident)||recoveryAttemptUnsettled(incident))return;
      const guard=()=>{
        this.guard();
        if(value.launch_id&&!value.worker&&nativeOwnership(home,id)?.id!==value.launch_id)throw changed();
        if(value.launch_id&&value.worker){
          const child=claudeChild(home,id);
          if(child?.launchId!==value.launch_id||child.sessionId!==peer.sessionId||child.foreground||child.handoffId)throw changed();
        }
      };
      await this.ports.prepare(store.peer(id),group,{guard,claim:(attempt,workerId)=>{
        guard();
        const source=workerId?undefined:nativeOwnership(home,id),launch_id=workerId??source?.id;
        if(!launch_id||launch_id===value.stop_id||value.launch_id||
          !workerId&&(!source||source.sessionId!==peer.sessionId||!nativeResumeUnsubmitted(source)))throw changed();
        this.save({phase:'launching',attempt,attempts:(value.attempts??0)+1,worker:workerId?true:undefined,launch_id});
      }});
      guard();
      if(!value.launch_id)return;
      this.save({phase:'binding'});
    }
    await this.checkLaunch();
  }

  private recovery(value:ContextResume){
    const {engine}=this.ports,current=engine.get(this.peer.id);
    return current&&currentRecoveryScope(current,this.group)&&current.sessionId===value.old_session_id&&value.attempt&&
      current.attempts.at(-1)?.id===value.attempt?current:undefined;
  }

  async checkLaunch(){
    const {peer,value}=this,{home,store,engine,adapter}=this.ports,id=peer.id;
    const manual='reason' in value;
    if(!value.launch_id||value.transferred)return;
    const proof=nativeOwnership(home,id),child=claudeChild(home,id);
    if(value.worker?child?.launchId!==value.launch_id:proof?.id!==value.launch_id)return;
    if(value.worker?child?.foreground||child?.phase==='user'||child?.phase==='handoff':proof?.releasedToUser){
      this.save({transferred:true});return;
    }
    if(value.worker?!manual&&child?.hostUnsubmitted:proof&&(manual?nativeLaunchUnsubmitted(proof):nativeResumeUnsubmitted(proof))){
      store.transaction(()=>{
        this.guard(false);
        if(manual){

          if(!proof)return;
          forgetNativeOwnership(proof);
          this.save({phase:'blocked',error:'手动副本没有提交，保留原会话。'});
        }else{
          const incident=this.recovery(value);
          if(!incident)return;
          engine.settled(incident,unavailable());engine.absent(incident);
          this.save({phase:(value.attempts??0)<2?'pending':'failed',launch_id:undefined,attempt:undefined});
        }
      });
      return;
    }
    const guard=()=>{
      this.guard();
      const current=nativeOwnership(home,id);
      if(value.worker?claudeChild(home,id)?.launchId!==value.launch_id:!current||current.id!==value.launch_id||current.releasedToUser)throw changed();
    };
    guard();
    const result=manual?await adapter.manualCopyRegistration(peer,guard,value.launch_id):
      await adapter.discover(value.old_session_id,id,value.worker?undefined:value.launch_id);
    if(!result)return;
    guard();
    if(result.host!=='claude'||result.endpoint.mode!=='claude-inbox'||!result.endpoint.address||!result.sessionId||
      (manual?result.sessionId===value.old_session_id||value.session_id&&result.sessionId!==value.session_id:result.sessionId!==value.old_session_id))return;
    const ep=store.endpoints(id).find(ep=>ep.epoch===value.source_epoch);
    if(!ep?.configHome||!this.matchesLaunch(result,ep))return;
    if(value.phase!=='binding')this.save({phase:'binding',...(manual?{session_id:result.sessionId}:{})});
    if(result.state&&result.state!=='ready'||await restoreState(peer,ep.configHome)!=='resumable')return;
    const installed=store.transaction(()=>{
      guard();
      if(!this.matchesLaunch(result,ep))return;
      const provisional=store.peersForSession('claude',result.sessionId).find(candidate=>candidate.id!==id&&store.endpoints(candidate.id).some(route=>
        route.pid===result.endpoint.pid&&route.procStart===result.endpoint.procStart));
      if(provisional&&(store.cooperationFor(provisional.id)||store.setting('takeover:'+provisional.id)))return;
      const observed=provisional?store.endpoint(provisional.id):undefined;
      if(observed&&(observed.pid!==result.endpoint.pid||observed.procStart!==result.endpoint.procStart||observed.address!==result.endpoint.address||
        observed.pendingContext||observed.nativeHealth&&!['ready','failed'].includes(observed.nativeHealth.state)))return;
      const permission=observed?.nativePermission??result.endpoint.nativePermission;
      if(manual&&permission&&permission.mode!=='unknown'&&permission.mode!=='default')throw new BridgeError('policy_verification_failed','手动副本的实际权限与启动请求不符。');
      const incident=manual?undefined:this.recovery(value);
      if(!manual&&!incident)return;
      if(manual)store.deleteSetting(claudeAutoKey(id));
      else{store.deleteSetting(contextKey(id));store.deleteSetting(holdKey(id));}
      const installed=store.adopt(id,{...result,...(manual?{contextReason:'fork' as const}:{}),
        endpoint:{...observed,...result.endpoint,managedSessionId:result.sessionId}},provisional?.id);
      if(manual){
        Object.assign(value,{phase:'ready',phase_at:Date.now(),session_id:result.sessionId,mode_checked:permission?.mode==='default',error:undefined});
        store.setSetting(claudeAutoKey(id),value);
        rememberCopy(store,id,value.old_session_id,result.sessionId);
        store.event('claude.auto.replaced',{peerId:id,oldSessionId:value.old_session_id,sessionId:result.sessionId});
        this.ports.notify(installed,value);
      }else{
        engine.settled(incident!);
        store.event('claude.context.resumed',{peerId:id,sessionId:result.sessionId});
      }
      return installed;
    });
    if(installed&&!manual)await this.ports.verify(installed);
  }

  private matchesLaunch(result:RegisterInput,source:Endpoint){
    const {peer,value}=this,{home}=this.ports,ep=result.endpoint;
    if(!ep.pid||!ep.procStart||!ep.configHome||!source.configHome||!sameDirectory(ep.configHome,source.configHome)||
      ep.pid===source.pid&&ep.procStart===source.procStart||ep.pendingContext)return false;
    const child=claudeChild(home,peer.id),proof=nativeOwnership(home,peer.id);
    if(value.worker){
      return !!child&&child.launchId===value.launch_id&&child.phase==='active'&&!child.foreground&&!child.handoffId&&
        child.sessionId===result.sessionId&&child.native?.pid===ep.pid&&child.native.startedAt===ep.procStart&&
        !!child.configHome&&sameDirectory(child.configHome,ep.configHome);
    }
    return !!proof&&proof.id===value.launch_id&&proof.peerId===peer.id&&proof.phase==='bound'&&proof.handle&&
      !proof.releasedToUser&&proof.sessionId===result.sessionId&&proof.native?.pid===ep.pid&&proof.native.startedAt===ep.procStart&&
      !predatesLinuxBoot(proof.bootId)&&sameDirectory(proof.configHome,ep.configHome)&&
      (!proof.submission||proof.submission.stage==='submitted'&&sameDirectory(peer.cwd,proof.submission.cwd));
  }
}
