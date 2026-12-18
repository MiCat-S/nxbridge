import {randomUUID} from 'node:crypto';
import type { Store } from '../../storage/store.js';
import type { BridgeConfig, Endpoint, Host, ModelProfile, Peer } from '../../types.js';
import type { CodexAdapter } from '../../hosts/codex/adapter.js';
import type { ClaudeAdapter } from '../../hosts/claude/adapter.js';
import type { AgyAdapter } from '../../hosts/agy/adapter.js';
import { claudeChild, claudeChildGeneration } from '../../hosts/claude/claude-child.js';
import { nativeProfileEffort, type NativeProfile } from '../../integration/mod/mod-protocol.js';
import { BridgeError, describeError } from '../../shared/errors.js';
import type { CommonHostOps, EffectiveModelProfile, ProfileApplyOptions } from '../../hosts/host-contract.js';
import { hostingGate } from '../recovery/session-hosting.js';
import {PartnerProfiles,codexProfileSchema,hasProfile,workerDeclinedProfile,type PartnerProfileIntent} from './partner-profile.js';
import { syncFrozenProfiles } from './frozen-profile.js';
import type {Takeover} from '../recovery/takeover.js';

interface ProfileEnvironment {
  readonly store:Store;
  readonly config:BridgeConfig;
  readonly adapters:Readonly<Record<Host,Pick<CommonHostOps,'modelProfile'|'setProfile'>>>&{
    readonly codex:Pick<CodexAdapter,'readProfile'|'publishedTier'>&Partial<Pick<CodexAdapter,'deliveryTurnSubscription'>>;
    readonly claude:Pick<ClaudeAdapter,'readProfile'>;
    readonly agy:Partial<Pick<AgyAdapter,'profileChoices'|'profilePlan'|'readProfile'>>;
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
  nativeIdle?:(peerId:string,profileOwner?:()=>void)=>boolean;
  claudeInboxHeld?(id:string):boolean;
  resumeClaudeDelivery?(id:string):void;
  applied?:(peer:Peer)=>void;
}


function nativeClaudeProfile(profile:NativeProfile|undefined,since=0):EffectiveModelProfile|undefined{
  if(!profile?.effective||profile.observedAt<since)return;
  const name=profile.flag?.model;
  return {model:profile.model,effort:nativeProfileEffort(profile),...(name&&name===profile.effective.model?{requestedModel:name}:{})};
}


const CHECK_DELAYS=[5000,5000,5000,10000,20000,40000,80000,160000,300000];
interface CheckScope {choice:string;generation:string;subscription?:object;unknownAt?:number}
const sameGeneration=(a:CheckScope,b:CheckScope)=>a.generation===b.generation&&a.subscription===b.subscription;
interface ProfileCheck extends CheckScope {at:number;attempts?:number}
function choiceKey(intent:PartnerProfileIntent|undefined){
  const auth=intent?.authorization;
  return intent&&[intent.serial,intent.at,auth?.roomId,auth?.membershipId,auth?.issuer?.id,auth?.issuer?.membershipId];
}


export class PartnerProfileCoordination {
  readonly profiles:PartnerProfiles;
  private profileChecks=new Map<string,ProfileCheck>();
  private profileStages=new Map<string,Promise<void>>();
  private claudeCalls=new Map<string,{waiting:boolean}>();
  private tierChecks=new Map<string,object>();
  constructor(private readonly environment:ProfileEnvironment,private readonly hooks:ProfileHooks){
    const {store,home,config,adapters}=environment;
    syncFrozenProfiles(home,config);
    this.profiles=new PartnerProfiles(store,home,config,(peer,intent)=>{
      const endpoint=store.endpoint(peer.id);
      return endpoint&&adapters.agy.profileChoices?.(peer,endpoint,intent.requested,intent.inheritedEffort||intent.sources?.effort==='recommended');
    },(peer,profile,inherited)=>{
      const endpoint=store.endpoint(peer.id);
      return endpoint&&adapters.agy.profilePlan?.(peer,endpoint,profile,inherited);
    },peer=>{
      const endpoint=store.endpoint(peer.id);
      return endpoint&&adapters.agy.readProfile?.(peer,endpoint);
    });
    this.profiles.syncConfiguration(true);
    const requestedProfile=(peer:Peer)=>this.profiles.requested(peer);
    adapters.codex.modelProfile=requestedProfile;adapters.claude.modelProfile=requestedProfile;
  }
  prune(peers:ReadonlyMap<string,unknown>):void{
    for(const id of this.profileChecks.keys())if(!peers.has(id))this.profileChecks.delete(id);
  }
  private ready(peer:Peer,profileOwner?:()=>void):boolean{
    return peer.state==='ready'||peer.host==='agy'&&this.hooks.nativeIdle?.(peer.id,profileOwner)===true;
  }
  private writeHeld(peer:Peer):boolean{
    return peer.host==='codex'&&this.hooks.permissionHeld(peer.id)||peer.host==='claude'&&!!this.hooks.claudeInboxHeld?.(peer.id);
  }

  deferClaudeDelivery(id:string):boolean{
    const call=this.claudeCalls.get(id);
    if(!call)return false;
    call.waiting=true;
    return true;
  }

  private stage(id:string,work:()=>Promise<void>):Promise<void>{
    const active=this.profileStages.get(id);
    if(active)return active;
    let start!:()=>void;
    const pending=new Promise<void>((resolve,reject)=>{
      start=()=>{void work().then(resolve,reject);};
    }).finally(()=>{
      this.profileStages.delete(id);
      const call=this.claudeCalls.get(id);
      if(!call)return;
      this.claudeCalls.delete(id);
      if(call.waiting)this.hooks.resumeClaudeDelivery?.(id);
    });
    this.profileStages.set(id,pending);
    start();
    return pending;
  }
  private allowed(peer:Peer,initial=false,profileOwner?:()=>void):boolean{
    const {store}=this.environment,state=this.hooks.lifecycle(peer.id);
    return peer.owner==='nxbridge'&&!this.hooks.sealed?.()&&!this.hooks.paused?.()&&!state.stopped&&state.enabled&&
      !state.retiring&&!state.takingOver&&!store.cooperationFor(peer.id)?.paused&&!this.writeHeld(peer)&&
      (initial||!state.preparing&&(!!profileOwner||!state.restarting)&&this.ready(peer,profileOwner)&&!hostingGate(store,peer));
  }
  private operation(peer:Peer,intent:PartnerProfileIntent|undefined,mode:'read'|'write'|'initial'='read'){
    const {store}=this.environment,context=this.profiles.context(peer),membership=store.cooperationFor(peer.id);
    const boundary=()=>store.setting<{id:string}>('memberHookBoundary:'+peer.id)?.id;
    const token=boundary(),delivery=store.endpoint(peer.id)?.deliveryRevision;
    const worker=()=>{
      const child=peer.host==='claude'&&claudeChild(this.environment.home,peer.id);
      return child?claudeChildGeneration(child):undefined;
    };
    const generation=mode==='write'?worker():undefined;
    const sameRoute=(target:Peer)=>this.profiles.context(target)===context&&
      store.endpoint(peer.id)?.deliveryRevision===delivery&&(mode!=='write'||worker()===generation);
    const selection=()=>{
      if(this.hooks.sealed?.())return;
      const target=store.getPeer(peer.id);
      if(!target||target.owner!=='nxbridge'||target.sessionId!==peer.sessionId)return;
      const latest=this.profiles.intent(target);
      if(!store.membershipMatches(peer.id,membership)||latest?.foreground?.leaseId!==intent?.foreground?.leaseId||
        latest?.serial!==intent?.serial||latest?.at!==intent?.at||latest?.status!==intent?.status||latest?.attemptId!==intent?.attemptId||
        latest?.authorization?.issuer?.membershipId!==intent?.authorization?.issuer?.membershipId)return;
      return {target,latest};
    };
    const current=():Peer|undefined=>{
      const selected=selection();
      if(!selected)return;
      const {target}=selected;
      if(!sameRoute(target))return;

      if(boundary()!==token||!this.allowed(target,mode==='initial',mode==='write'?guard:undefined))return;
      return target;
    };
    const guard=():void=>{
      if(!current())throw new BridgeError('session_changed','设置核验期间会话、归属或原生提交条件已经改变。');
    };
    return {current,guard,selection,sameRoute,context,token};
  }
  apply(peer:Peer):Promise<void>{
    return this.stage(peer.id,()=>this.applyPending(this.environment.store.peer(peer.id)));
  }
  private async applyPending(peer:Peer):Promise<void>{
    const {store,adapters}=this.environment,intent=this.profiles.intent(peer),endpoint=store.endpoint(peer.id);
    if(!intent||intent.queued||intent.submitting||intent.foreground?.returned||this.profiles.evidence(peer)||
      intent.status!=='pending'&&!(peer.host==='agy'&&this.profiles.awaitingCatalog(intent))||
      (intent.sessionId?intent.sessionId!==peer.sessionId:peer.host!=='agy')||!hasProfile(intent.requested)||
      !endpoint||!store.cooperationFor(peer.id)||!this.allowed(peer))return;
    let optionalRecommendations=peer.host==='agy'?(['model','effort'] as const).filter(field=>intent.sources?.[field]==='recommended'):[];
    let original:Partial<PartnerProfileIntent>|undefined;
    if(peer.host==='agy'){
      const {requested,sources,explicitFields,inheritedEffort}=intent;
      original={requested,sources,explicitFields,inheritedEffort,resolved:undefined};
      const plan=adapters.agy.profilePlan?.(peer,endpoint,intent.requested,intent.inheritedEffort,optionalRecommendations);
      if(!this.profiles.prepareAgy(peer,intent,plan))return;
      if(plan?.combined)optionalRecommendations=[];
    }
    const attemptId=randomUUID();
    intent.attemptId=attemptId;
    const operation=this.operation(peer,intent,'write'),{current,guard,selection}=operation,release=this.hooks.beginChange(peer.id);
    let sent=false;
    const options:ProfileApplyOptions={optionalRecommendations,beforeSubmit:checkpoint=>{
      guard();
      if(peer.host==='codex'){

        const latest=this.profiles.intent(peer)!;
        store.setSetting('partnerProfile:'+peer.id,{...latest,tierCheckpoint:checkpoint??null});
      }
      sent=true;
    },unsubmitted:()=>{

      if(!this.hooks.sealed?.()&&peer.host==='agy'&&
        (this.profiles.intent(peer)?.attemptId===attemptId||this.profiles.evidence(peer)?.attemptId===attemptId))sent=false;
    }};
    const retire=()=>{
      if(!this.hooks.sealed?.())this.profiles.retireUnsent(peer,attemptId,original);
    };
    try{

      store.setSetting('partnerProfile:'+peer.id,{...intent,submitting:true});
      guard();
      if(peer.host==='claude')this.claudeCalls.set(peer.id,{waiting:false});
      const result=await adapters[peer.host].setProfile(peer,endpoint,this.profiles.pendingUpdate(peer,intent),guard,options)
        .then(actual=>({actual}),(error:unknown)=>({error}));
      if(peer.host==='claude'&&'error' in result&&workerDeclinedProfile(result.error)){
        retire();
        return;
      }
      const target=current();
      if(!target){
        const selected=selection();
        if(sent&&selected?.latest&&!operation.sameRoute(selected.target)){
          this.profiles.interrupted(selected.target,selected.latest);

          this.profileChecks.set(peer.id,{...this.checkScope(peer,selected.latest,operation,endpoint),at:Date.now(),attempts:0});
        }else if(!sent&&('error' in result||peer.host==='agy'))retire();
        return;
      }
      if('actual' in result){
        if(!this.profiles.applied(target,result.actual)){
          if(sent)this.profiles.interrupted(target,this.profiles.intent(target)!);
          return;
        }
        this.hooks.applied?.(store.peer(peer.id));
        store.event('partner.profile.applied',{peerId:peer.id,sessionId:peer.sessionId,...result.actual});
        return;
      }
      const {error}=result;
      const {code,uncertain}=error as BridgeError&{uncertain?:boolean};
      if(!sent&&['session_changed','session_busy','agy_profile_busy','owned_subscription_waiting'].includes(code)&&!uncertain){

        retire();
        return;
      }
      if(sent&&['session_changed','session_busy','agy_profile_busy'].includes(code)){
        this.profiles.interrupted(target,this.profiles.intent(target)!);
        return;
      }
      const observed=(error as {effectiveProfile?:ModelProfile}).effectiveProfile;
      if(observed)store.updatePeer(peer.id,observed);
      this.profiles.failed(target,error,sent);
      const saved=this.profiles.intent(target);
      if(saved?.status==='unknown'){
        this.profileChecks.delete(peer.id);

        if(peer.host==='agy')this.initialWait(peer.id,this.checkScope(target,saved,operation,endpoint));
      }
      store.event(saved?.submitting||saved?.status==='unknown'?'partner.profile.unverified':'partner.profile.failed',
        {peerId:peer.id,error:describeError(error)});
    }finally{release();}
  }
  verifyInitial(peer:Peer):Promise<void>{
    return this.stage(peer.id,()=>this.verifyLaunch(this.environment.store.peer(peer.id)));
  }
  private checkScope(peer:Peer,intent:PartnerProfileIntent|undefined,operation:{context:string;token?:string},
      endpoint:Endpoint|undefined,child?:ReturnType<typeof claudeChild>){
    const marker=intent?.foreground,evidence=this.profiles.evidence(peer);
    const choice=JSON.stringify([choiceKey(intent),choiceKey(intent?.queued),intent?.reference,choiceKey(evidence)]);
    const generation=JSON.stringify([operation.context,operation.token,endpoint?.deliveryRevision,marker?.returned&&marker.leaseId,
      child?claudeChildGeneration(child):endpoint?.nativeProfile?.observedAt]);
    const unknownAt=peer.host==='agy'&&intent?.status==='unknown'&&!intent.catalogMiss&&!intent.queued&&!marker?.returned&&!evidence
      ?intent.unknownAt??intent.at:undefined;
    const subscription=peer.host==='codex'&&endpoint?this.environment.adapters.codex.deliveryTurnSubscription?.(peer,endpoint):undefined;
    return {choice,generation,subscription,unknownAt};
  }
  private initialWait(id:string,scope:CheckScope){
    if(scope.unknownAt===undefined)return;
    const check={...scope,at:scope.unknownAt,attempts:0};
    this.profileChecks.set(id,check);
    return check;
  }
  private beginCheck(peer:Peer,intent:PartnerProfileIntent|undefined,scope:CheckScope,explicit:boolean){

    const previous=this.profileChecks.get(peer.id)??this.initialWait(peer.id,scope);
    const now=Date.now();
    let attempts=0;

    if(previous?.choice===scope.choice&&(sameGeneration(previous,scope)||
      previous.attempts===undefined&&!intent?.foreground?.returned)){
      attempts=previous.attempts??0;
      const elapsed=now-previous.at;
      if(!explicit&&elapsed>=0&&elapsed<CHECK_DELAYS[attempts]!)return;
    }

    const check:ProfileCheck={...scope,at:now,attempts:Math.min(attempts+1,CHECK_DELAYS.length-1)};
    this.profileChecks.set(peer.id,check);
    return check;
  }
  private async verifyLaunch(peer:Peer,automatic=false):Promise<void>{
    const intent=this.profiles.intent(peer);
    if(peer.host==='agy'||!peer.sessionId||!intent||intent.sessionId||intent.status!=='pending'||!hasProfile(intent.requested)||
      !automatic&&this.profiles.needsReconciliation(peer,intent))return;
    return this.check(peer,intent,automatic?'automatic':'explicit');
  }
  synchronize(id:string):Promise<void>{
    return this.stage(id,async()=>{
      if(this.hooks.paused?.())return;
      const {store}=this.environment,peer=store.getPeer(id);
      if(!peer||peer.owner!=='nxbridge')return;
      const intent=this.profiles.intent(peer);

      if(peer.host!=='agy'&&intent?.status==='pending'&&!intent.sessionId&&!intent.queued&&
        !this.profiles.needsReconciliation(peer,intent))return this.verifyLaunch(peer,true);
      if(!this.allowed(peer)||!store.cooperationFor(id))return;
      if(intent?this.profiles.needsReconciliation(peer,intent):this.profiles.evidence(peer))return this.check(peer,intent);
      if(intent?.queued){
        this.profiles.activateQueued(peer);return;
      }
      if(intent?.status==='applied')return this.refreshTier(peer,intent,false);
      await this.applyPending(peer);
    });
  }
  async returned(peer:Peer,lease:Takeover):Promise<void>{
    const {store}=this.environment;
    if(peer.host==='agy')return;
    const active=this.profileStages.get(peer.id);
    if(active)await active;
    const current=store.peer(peer.id),intent=this.profiles.intent(current);
    if(intent?.foreground?.leaseId!==lease.id||!intent.foreground.returned)return;
    await this.reconcile(current);
  }
  private async refreshTier(peer:Peer,intent:PartnerProfileIntent,explicit:boolean):Promise<void>{
    const {store,adapters}=this.environment;
    if(peer.host!=='codex'||peer.serviceTier!==null||intent.reference||intent.queued||intent.status!=='applied'||
      !this.allowed(peer))return;
    const endpoint=store.endpoint(peer.id);
    if(!endpoint||intent.context!==this.profiles.context(peer))return;
    const {current}=this.operation(peer,intent);
    if(!current())return;
    const token={},subscription=()=>adapters.codex.deliveryTurnSubscription?.(peer,endpoint),lease=subscription();
    this.tierChecks.set(peer.id,token);
    const valid=()=>{
      if(this.tierChecks.get(peer.id)!==token||subscription()!==lease)return;
      const latest=current();
      if(latest?.serviceTier!==null||latest.model!==peer.model||latest.effort!==peer.effort)return;
      const saved=this.profiles.intent(latest);
      if(saved&&!saved.queued&&saved.tier?.done===intent.tier?.done&&saved.tier?.saved===intent.tier?.saved)return latest;
    };
    try{
      const tier=await adapters.codex.publishedTier(peer,endpoint,explicit,{checkpoint:intent.tierCheckpoint,current:()=>!!valid()});
      if(tier===undefined)return;
      const latest=valid();
      if(latest)this.profiles.observed(store.updatePeer(peer.id,{serviceTier:tier}),{serviceTier:tier});
    }finally{if(this.tierChecks.get(peer.id)===token)this.tierChecks.delete(peer.id);}
  }
  reconcile(peer:Peer):Promise<void>{
    return this.stage(peer.id,async()=>{
      const {store}=this.environment,current=store.getPeer(peer.id);
      if(!current||!this.allowed(current)||!store.cooperationFor(peer.id))return;
      const intent=this.profiles.intent(current);
      if(intent&&!this.profiles.needsReconciliation(current,intent))return this.refreshTier(current,intent,false);
      if(intent||this.profiles.evidence(current))await this.check(current,intent);
    });
  }
  private async check(peer:Peer,intent:PartnerProfileIntent|undefined,launch?:'automatic'|'explicit'):Promise<void>{
    const {store,adapters,home}=this.environment,endpoint=store.endpoint(peer.id);
    const marker=intent?.foreground;
    if(!endpoint&&(!launch||peer.host!=='claude')||marker?.returned&&marker.agy)return;
    const operation=this.operation(peer,intent,launch?'initial':'read');
    if(launch&&!operation.current())return;
    try{
      const child=peer.host==='claude'?claudeChild(home,peer.id):undefined;
      const scope=this.checkScope(peer,intent,operation,endpoint,child);
      const check=this.beginCheck(peer,intent,scope,launch==='explicit');
      if(!check)return;
      if(!launch)operation.guard();
      if(child)this.claudeCalls.set(peer.id,{waiting:false});
      const result=await Promise.resolve(peer.host==='agy'?adapters.agy.readProfile?.(peer,endpoint!):
        peer.host==='codex'?adapters.codex.readProfile(peer,endpoint!,operation.guard,this.profiles.tierBoundary(peer,intent)):
        child?adapters.claude.readProfile(peer):
        nativeClaudeProfile(endpoint?.nativeProfile,launch?undefined:marker?.at??intent?.failedAt))
        .then(actual=>({actual}),(error:unknown)=>({error}));
      const current=operation.current();
      if(!current)return;

      const latest=this.checkScope(current,intent,operation,store.endpoint(peer.id),child&&claudeChild(home,peer.id));
      if(latest.choice!==scope.choice||!sameGeneration(latest,scope))return;
      if('error' in result)throw result.error;
      const {actual}=result;
      if(!actual)return;
      if(!(launch?this.profiles.applied(current,actual):this.profiles.readback(current,actual)))return;
      delete check.attempts;
      check.at=Date.now();
      if(!launch)this.hooks.applied?.(store.peer(peer.id));
    }catch(error){

      const current=operation.current();
      if(!current)return;
      if(launch&&(error as BridgeError).code==='profile_verification_failed')this.profiles.failed(current,error);
      else this.profiles.waiting(current,error);
    }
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
          (replace?`如果接受换成新会话，请依次运行：${replace}。把命令中的占位符换成需要的设置；新成员不会带上原会话的上下文。`:
            room?.kind==='room'?'请先回到仍属于这个房间的用户窗口，再通过该窗口调整成员并新建需要的后台会话；新会话不会带上原上下文。':'请按想要的设置新建一个后台成员。')),
        {model_message:`background Claude (${peer.id}, default native mode) cannot change model/effort live while keeping the same session; nothing changed. `+
          (replace?`Only on explicit user request, use partner_profile action=replace for a NEW room member without prior context (native user confirmation). Manual alternative only if the user accepts a NEW session without the old context, run in order (AI may run it for the user): nxbridge room leave --room ${room!.id} --member ${peer.id}; nxbridge retire --member ${peer.id}; wait for verified retirement completion, then nxbridge room grow --member ${origin!.id}${profile.model!==undefined?' --model claude=<model>':''}${profile.effort!==undefined?' --effort claude=<effort>':''}. Replace profile placeholders; the user picks the new member.`:
            room?.kind==='room'?'return to a user-owned member of this room before replacing the native background member; the replacement is a new session without prior context':'set the profile when creating a new bg member')});
      }
      const occupied=this.profileStages.has(peer.id);
      this.profiles.set(peer,codexProfileSchema.parse(profile),action==='reset',caller,occupied);
      if(!occupied)await this.apply(peer);
      queueMicrotask(()=>void this.hooks.pump());
    }
    return {member_id:peer.id,host:peer.host,session_id:peer.sessionId,
      ...this.profiles.view(this.environment.store.peer(peer.id),{diagnostics:action==='get'})};
  }
}
