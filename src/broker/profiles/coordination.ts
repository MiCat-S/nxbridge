import type { Store } from '../../storage/store.js';
import type { BridgeConfig, Host, ModelProfile, Peer } from '../../types.js';
import type { CodexAdapter } from '../../hosts/codex/adapter.js';
import type { ClaudeAdapter } from '../../hosts/claude/adapter.js';
import type { AgyAdapter } from '../../hosts/agy/adapter.js';
import { claudeChild } from '../../hosts/claude/claude-child.js';
import { nativeProfileEffort } from '../../integration/mod/mod-protocol.js';
import { BridgeError, describeError } from '../../shared/errors.js';
import type { CommonHostOps, EffectiveModelProfile } from '../../hosts/host-contract.js';
import { hostingGate } from '../recovery/session-hosting.js';
import { PartnerProfiles, codexProfileSchema, hasProfile, type PartnerProfileIntent } from './partner-profile.js';
import { syncFrozenProfiles } from './frozen-profile.js';
import {matchesRemoteCodexTakeover,type Takeover} from '../recovery/takeover.js';

interface ProfileEnvironment {
  readonly store:Store;
  readonly config:BridgeConfig;
  readonly adapters:Readonly<Record<Host,Pick<CommonHostOps,'modelProfile'|'setProfile'>>>&{
    readonly codex:Pick<CodexAdapter,'readProfile'|'publishedTier'>;
    readonly claude:Pick<ClaudeAdapter,'readProfile'>;
    readonly agy:Partial<Pick<AgyAdapter,'profilePlan'|'profileChoices'>>;
  };
  readonly home:string;
}
interface ProfileLifecycle {
  stopped:boolean;enabled:boolean;preparing:boolean;restarting:boolean;retiring:boolean;takingOver:boolean;
}
interface ProfileHooks {
  sealed?():boolean;
  paused?():boolean;
  lifecycle:(id:string)=>ProfileLifecycle;
  permissionHeld:(id:string)=>boolean;
  beginChange:(id:string)=>()=>void;
  pump:()=>Promise<void>;
  nativeIdle?:(peerId:string)=>boolean;
  applied?:(peer:Peer)=>void;
}


export class PartnerProfileCoordination {
  readonly profiles:PartnerProfiles;
  private profileChecks=new Map<string,{intentAt:number;next:number}>();
  private profileStages=new Set<string>();
  constructor(private readonly environment:ProfileEnvironment,private readonly hooks:ProfileHooks){
    const {store,home,config,adapters}=environment;
    syncFrozenProfiles(home,config);
    this.profiles=new PartnerProfiles(store,home,config,(peer,intent)=>{
      const endpoint=store.endpoint(peer.id);
      return endpoint&&adapters.agy.profileChoices?.(peer,endpoint,intent.requested,intent.inheritedEffort||intent.sources?.effort==='recommended');
    });
    this.profiles.syncConfiguration();
    const requestedProfile=(peer:Peer)=>this.profiles.requested(peer);
    adapters.codex.modelProfile=requestedProfile;adapters.claude.modelProfile=requestedProfile;
  }
  prune(peers:ReadonlyMap<string,unknown>):void{
    for(const id of this.profileChecks.keys())if(!peers.has(id))this.profileChecks.delete(id);
  }
  private ready(peer:Peer):boolean{
    return peer.state==='ready'||peer.host==='agy'&&this.hooks.nativeIdle?.(peer.id)===true;
  }
  private writeHeld(peer:Peer):boolean{
    return peer.host==='codex'&&this.hooks.permissionHeld(peer.id);
  }
  private operation(peer:Peer,intent:PartnerProfileIntent,ownRestart=false){
    const {store}=this.environment,membership=store.cooperationFor(peer.id),requested=JSON.stringify(intent.requested);
    const scope=(peer:Peer)=>{const ep=store.endpoint(peer.id);return JSON.stringify([peer.sessionId,ep?.mode,ep?.epoch,ep?.pid,ep?.procStart,ep?.address,ep?.bindingEpoch,ep?.runtimeId,ep?.native?.pid,ep?.native?.procStart]);};
    const context=scope(peer);
    const current=(checkLifecycle=true)=>{
      if(this.hooks.sealed?.())return;
      const target=store.getPeer(peer.id);
      if(!target||target.owner!=='nxbridge')return;
      const latest=this.profiles.intent(target);
      if(!store.membershipMatches(peer.id,membership)||scope(target)!==context||latest?.at!==intent.at||latest.status!==intent.status||
        latest.authorization?.issuer?.membershipId!==intent.authorization?.issuer?.membershipId||JSON.stringify(latest.requested)!==requested)return;
      if(checkLifecycle){
        const state=this.hooks.lifecycle(peer.id);
        if(state.stopped||!state.enabled||!ownRestart&&state.restarting||state.retiring||state.takingOver||store.cooperationFor(peer.id)?.paused)return;
      }
      return target;
    };
    const guard=()=>{
      if(this.hooks.paused?.())throw new BridgeError('session_busy','协调器正在交接，设置保留到恢复后核验。');
      if(!current())throw new BridgeError('session_changed','设置核验期间会话、归属或所选设置已经改变。');
    };
    return{current,guard};
  }
  async apply(peer:Peer):Promise<void>{
    const {store,adapters}=this.environment,intent=this.profiles.intent(peer),room=store.cooperationFor(peer.id),endpoint=store.endpoint(peer.id);
    if(!intent||intent.submitting||intent.status!=='pending'&&!(peer.host==='agy'&&this.profiles.awaitingCatalog(intent))||
      (intent.sessionId?intent.sessionId!==peer.sessionId:peer.host!=='agy')||!hasProfile(intent.requested)||peer.owner!=='nxbridge'||!this.ready(peer)||!endpoint||!room||room.paused)return;
    const state=this.hooks.lifecycle(peer.id);
    if(state.stopped||!state.enabled||state.preparing||state.restarting||state.retiring||state.takingOver||hostingGate(store,peer)||this.writeHeld(peer))return;
    let optionalRecommendations=peer.host==='agy'?(['model','effort'] as const).filter(field=>intent.sources?.[field]==='recommended'):[];
    if(peer.host==='agy'){
      const plan=adapters.agy.profilePlan?.(peer,endpoint,intent.requested,intent.inheritedEffort,optionalRecommendations);
      if(!this.profiles.prepareAgy(peer,intent,plan))return;
      if(plan?.combined)optionalRecommendations=[];
    }
    const {current,guard:check}=this.operation(peer,intent,true),release=this.hooks.beginChange(peer.id);

    const guard=()=>{
      check();
      if(this.writeHeld(peer))throw new BridgeError('session_busy','权限改回结果仍待核对，设置保留到核对后再应用。');
    };
    let acknowledged=false;
    try{
      check();

      store.setSetting('partnerProfile:'+peer.id,{...intent,submitting:true});
      const actual=await adapters[peer.host].setProfile(peer,endpoint,this.profiles.pendingUpdate(peer,intent),guard,{optionalRecommendations});
      acknowledged=true;guard();
      this.profiles.applied(peer,actual,peer.host==='agy');this.hooks.applied?.(store.peer(peer.id));store.event('partner.profile.applied',{peerId:peer.id,sessionId:peer.sessionId,...actual});
    }catch(error){const target=current(false);if(target){

      const code=(error as BridgeError).code;
      if(acknowledged&&(code!=='session_changed'||this.hooks.lifecycle(peer.id).enabled))return;
      if(['session_busy','agy_profile_busy'].includes(code)&&!(error as {uncertain?:boolean}).uncertain){
        store.setSetting('partnerProfile:'+peer.id,intent);return;
      }

      const actual=(error as {effectiveProfile?:ModelProfile;lastObservedProfile?:ModelProfile});
      const observed=actual.effectiveProfile??actual.lastObservedProfile;
      if(observed)store.updatePeer(peer.id,observed);
      this.profiles.failed(target,error);
      store.event(this.profiles.intent(target)?.status==='unknown'?'partner.profile.unverified':'partner.profile.failed',
        {peerId:peer.id,error:describeError(error)});
    }}finally{release();}
  }
  async verifyInitial(peer:Peer):Promise<void>{
    const {store,adapters,home}=this.environment,intent=this.profiles.intent(peer);
    if(peer.host==='agy'||peer.owner!=='nxbridge'||!peer.sessionId||!intent||intent.sessionId||intent.status!=='pending'||!hasProfile(intent.requested))return;
    const operation=this.operation(peer,intent,true);
    try{
      let actual:EffectiveModelProfile;
      if(peer.host==='codex'){const endpoint=store.endpoint(peer.id);if(!endpoint)return;actual=await adapters.codex.readProfile(peer,endpoint,operation.guard);}
      else if(claudeChild(home,peer.id))actual=await adapters.claude.readProfile(peer);
      else{
        const profile=store.endpoint(peer.id)?.nativeProfile;
        if(!profile?.model||!profile.effective)return;
        actual={model:profile.model,...(intent.requested.model?{requestedModel:intent.requested.model}:{}),effort:nativeProfileEffort(profile)};
      }
      const current=operation.current();if(current)this.profiles.applied(current,actual);
    }catch(error){const current=operation.current();if(current){

      if((error as BridgeError).code==='profile_verification_failed')this.profiles.failed(current,error);else this.profiles.waiting(current,error);
    }}
  }
  async synchronize(id:string):Promise<void>{
    if(this.profileStages.has(id)||this.hooks.paused?.())return;
    this.profileStages.add(id);
    try{
      const {store}=this.environment;
      await this.verifyInitial(store.peer(id));
      if(!this.hooks.paused?.())await this.reconcile(store.peer(id));
      if(!this.hooks.paused?.())await this.apply(store.peer(id));
    }
    finally{this.profileStages.delete(id);}
  }
  async returned(peer:Peer,lease:Takeover):Promise<void>{
    const {store,adapters}=this.environment,endpoint=store.endpoint(peer.id),before=this.profiles.intent(peer),startedAt=Date.now();
    if(peer.host!=='codex'||!endpoint)return;
    const guard=()=>{
      const current=store.peer(peer.id),intent=this.profiles.intent(current),active=store.endpoint(peer.id);
      if(current.owner!=='nxbridge'||!active||!matchesRemoteCodexTakeover(store,lease,current,active)||
        store.setting('takeover:'+peer.id)||intent?.at!==before?.at)throw new BridgeError('session_changed','前台归还核对期间会话、原生进程或用户选择已经改变。');
    };
    try{
      guard();const actual=await adapters.codex.readProfile(peer,endpoint,guard);guard();

      if(before?.status==='pending'&&before.source==='explicit'&&before.at>=lease.startedAt)return;
      if(this.profiles.adoptObserved(store.peer(peer.id),actual,startedAt,true,lease))this.profiles.applied(store.peer(peer.id),actual);
    }catch(error){if((error as BridgeError).code!=='session_changed')store.event('partner.profile.return_observation_unavailable',{peerId:peer.id,error:describeError(error)});}
  }
  private async refreshTier(peer:Peer,intent:PartnerProfileIntent,explicit:boolean):Promise<void>{
    const {store,adapters}=this.environment;
    if(peer.host!=='codex'||peer.owner!=='nxbridge'||peer.serviceTier!==null||intent.status!=='applied'||!this.ready(peer))return;
    const endpoint=store.endpoint(peer.id);
    if(!endpoint||intent.context!==this.profiles.context(peer))return;
    const {current}=this.operation(peer,intent);
    if(!current())return;
    const tier=await adapters.codex.publishedTier(peer,endpoint,explicit);
    if(tier===undefined)return;
    const latest=current();
    if(latest?.serviceTier===null&&latest.model===peer.model&&latest.effort===peer.effort)
      store.updatePeer(peer.id,{serviceTier:tier});
  }
  async reconcile(peer:Peer):Promise<void>{
    const {store,adapters,home}=this.environment,intent=this.profiles.intent(peer),endpoint=store.endpoint(peer.id),room=store.cooperationFor(peer.id);
    if(intent?.status==='failed'&&intent.error?.code==='agy_profile_unsupported')return;
    if(!intent||!hasProfile(intent.requested)||peer.owner!=='nxbridge'||!endpoint||!this.ready(peer)||!room||room.paused)return;
    const state=this.hooks.lifecycle(peer.id);
    if(!state.enabled||state.restarting||state.retiring||state.takingOver||hostingGate(store,peer))return;
    if(!this.profiles.needsReconciliation(peer,intent))return this.refreshTier(peer,intent,false);
    const operation=this.operation(peer,intent),previous=this.profileChecks.get(peer.id),now=Date.now();
    if(previous?.intentAt===intent.at&&previous.next>now)return;
    this.profileChecks.set(peer.id,{intentAt:intent.at,next:now+5000});
    try{
      operation.guard();const native=endpoint.nativeProfile;
      const actual=peer.host==='agy'?adapters.agy.modelProfile(peer):peer.host==='codex'?await adapters.codex.readProfile(peer,endpoint,operation.guard):claudeChild(home,peer.id)?await adapters.claude.readProfile(peer):native?.model&&native.effective&&(!intent.failedAt||native.observedAt>=intent.failedAt)?{model:native.model,...(native.flag?.model&&native.flag.model===native.effective.model?{requestedModel:native.flag.model}:{}),effort:nativeProfileEffort(native)}:undefined;
      const current=operation.current();if(actual&&current&&(actual.model!==undefined||actual.effort!==undefined||actual.serviceTier!==undefined)){
        if(peer.host!=='agy')this.profiles.adoptObserved(current,actual,peer.host==='claude'&&!claudeChild(home,peer.id)?native!.observedAt:now,true);
        this.profiles.applied(current,actual);this.hooks.applied?.(store.peer(peer.id));
      }
    }catch(error){const current=operation.current();if(current){
      if((error as BridgeError).code==='profile_verification_failed')this.profiles.failed(current,error);else this.profiles.waiting(current,error);
    }}
  }
  async command(peer:Peer,action:'get'|'set'|'reset',profile:ModelProfile,caller?:Peer):Promise<unknown>{
    if(profile.serviceTier!==undefined&&(peer.host!=='codex'||action!=='set'))throw new BridgeError('invalid_arguments','service_tier 只能用于修改 Codex 后台搭档。');
    if(action==='get'){
      const intent=this.profiles.intent(peer);
      if(intent)await this.refreshTier(peer,intent,true);
    }else{
      if(peer.owner!=='nxbridge')throw new BridgeError('process_owned_by_user','只能修改 nxbridge 自己启动的后台搭档的模型和推理强度；你自己打开的窗口请在那个窗口里设置。');
      if(action==='set'&&!hasProfile(profile))throw new BridgeError('invalid_arguments','修改时至少要指定模型、推理强度或 Codex 服务档位其中一项。');
      if(action!=='reset'&&peer.sessionId&&peer.host==='claude'&&!claudeChild(this.environment.home,peer.id)){
        const room=this.environment.store.cooperationFor(peer.id),origin=room?.kind==='room'?
          this.environment.store.cooperationMembers(room.id).map(id=>this.environment.store.peer(id)).find(member=>member.owner==='user'&&member.host!=='agy'):undefined;
        const replace=room?.kind==='room'&&origin?
          `nxbridge room leave --room ${room.id} --member ${peer.id}；nxbridge retire --member ${peer.id}；等确认回收完成后运行 nxbridge room grow --member ${origin.id}${profile.model!==undefined?' --model claude=<模型>':''}${profile.effort!==undefined?' --effort claude=<推理强度>':''}`:undefined;
        throw Object.assign(new BridgeError('profile_change_unsupported',`后台 Claude（默认模式，成员 ${peer.id}）不能在后台直接修改模型或推理强度；`+
          (replace?`如果接受换成新会话，请在独立终端依次运行：${replace}。把命令中的占位符换成需要的设置；新成员不会带上原会话的上下文。`:
            room?.kind==='room'?'请先回到仍属于这个房间的用户窗口，再通过该窗口调整成员并新建需要的后台会话；新会话不会带上原上下文。':'请按想要的设置新建一个后台成员。')),
        {model_message:`background Claude (${peer.id}, default native mode) cannot change model/effort live while keeping the same session; nothing changed. `+
          (replace?`Only on explicit user request, use partner_profile action=replace for a NEW room member without prior context (native user confirmation). Manual alternative only if the user accepts a NEW session without the old context, tell them to run in an independent terminal: nxbridge room leave --room ${room!.id} --member ${peer.id}; nxbridge retire --member ${peer.id}; wait for verified retirement completion, then nxbridge room grow --member ${origin!.id}${profile.model!==undefined?' --model claude=<model>':''}${profile.effort!==undefined?' --effort claude=<effort>':''}. Replace profile placeholders; the user picks the new member.`:
            room?.kind==='room'?'return to a user-owned member of this room before replacing the native background member; the replacement is a new session without prior context':'set the profile when creating a new bg member')});
      }
      this.profiles.set(peer,codexProfileSchema.parse(profile),action==='reset',caller);await this.apply(peer);
      queueMicrotask(()=>void this.hooks.pump());
    }
    return{member_id:peer.id,host:peer.host,session_id:peer.sessionId,...this.profiles.view(this.environment.store.peer(peer.id))};
  }
}
