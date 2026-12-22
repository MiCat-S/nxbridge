import type {Store} from '../../storage/store.js';
import type {Endpoint,Peer} from '../../types.js';
import type {Adapters} from '../coordinator.js';
import type {BrokerLifecycleCoordinator} from '../lifecycle/coordinator.js';
import {claudeLaunchProof,type OwnedClaudePolicy} from '../lifecycle/claude-launch-policy.js';
import {claudeChild} from '../../hosts/claude/claude-child.js';
import {assertClaudeUnwatched} from '../../hosts/claude/claude-session.js';
import {nativeOwnership} from '../../process/owned-native.js';
import {ownedProcessState} from '../../process/process-stop.js';
import {managedRuntimes,managedRuntimeNativeState,runtimeFor} from '../../hosts/managed-runtimes.js';
import {boundCodexRuntime} from '../recovery/duplicate-codex-runtime.js';
import {nativeProfileEffort} from '../../integration/mod/mod-protocol.js';
import {sameDirectory} from '../../shared/files.js';
import {BridgeError} from '../../shared/errors.js';
import {profileMatches} from '../profiles/partner-profile.js';
import {currentMemberEndpoint} from './member-facts.js';
import {deletionRoute,stageTransferred,type DeletionStage} from './deleted-session-state.js';

type Result='verified'|'waiting'|'invalid'|'transferred';


export function matchesDeletionLaunch(store:Store,home:string,stage:DeletionStage):boolean{
  if(!stage.session||!stage.runtimeId)return false;
  if(stage.host==='codex'){
    const runtime=runtimeFor(home,{id:stage.runtimeId})?.value;
    return runtime?.kind==='owned'&&runtime.peerId===stage.target&&runtime.sessionId===stage.session&&
      store.activeEndpoints(stage.target).every(ep=>ep.runtimeId===runtime.id&&ep.pid===runtime.pid&&ep.procStart===runtime.procStart);
  }
  const native=nativeOwnership(home,stage.target,{includePreviousBoot:true}),child=claudeChild(home,stage.target);
  if(child)return !native&&child.launchId===stage.runtimeId&&child.sessionId===stage.session&&
    !child.foreground&&child.phase!=='handoff'&&child.phase!=='user';
  const saved=store.claudeRetirement(stage.target)?.reservation;
  if(saved&&(saved.launchId!==stage.runtimeId||saved.sessionId!==stage.session))return false;
  return native?native.id===stage.runtimeId&&native.phase==='bound'&&!native.releasedToUser&&native.sessionId===stage.session&&
    !!stage.reservation&&native.submission?.reservation===stage.reservation:!!saved;
}


export class DeletionCandidate {
  constructor(private store:Store,private home:string,private adapters:Adapters,
    private lifecycle:()=>Pick<BrokerLifecycleCoordinator,'verifyOwnedClaudeLaunch'|'ownedClaudeLaunchReady'>,
    private runtimeState=managedRuntimeNativeState){}

  private codex(stage:DeletionStage,peer:Peer){
    const bound=boundCodexRuntime(peer,this.store.endpoints(peer.id),managedRuntimes(this.home));
    if(bound&&bound.keeper.id===stage.runtimeId&&bound.keeper.sessionId===stage.session&&bound.keeper.dedicated)return bound.keeper;
  }

  private claude(stage:DeletionStage,ep:Endpoint):Result{
    const policy=this.store.setting<OwnedClaudePolicy>('ownedClaudePolicy:'+stage.target);
    if(!policy||policy.reservation!==stage.reservation||policy.sessionId!==stage.session||
      policy.creationRuntimeId!==stage.runtimeId||policy.inboundAccept!==(stage.permission!=='bypass'))return'invalid';
    const proof=claudeLaunchProof(policy,ep);
    if(proof==='restricted'||proof==='denied')return'invalid';
    if(proof!=='grant'||!policy.verified||!this.lifecycle().ownedClaudeLaunchReady(this.store.peer(stage.target)))return'waiting';
    const child=claudeChild(this.home,stage.target),owner=nativeOwnership(this.home,stage.target);
    if(owner?.releasedToUser||child?.foreground||child?.phase==='user'||child?.phase==='handoff')return'transferred';
    const native=child?.native??owner?.native;
    if(!native||native.pid!==ep.pid||native.startedAt!==ep.procStart||ep.mode!=='claude-inbox'||!ep.configHome||
      !!child===!!owner||(child?child.phase!=='active'||child.launchId!==stage.runtimeId||child.sessionId!==stage.session||
        child.registration?.endpoint.address!==ep.address||!child.configHome||!sameDirectory(child.configHome,ep.configHome):
        owner?.phase!=='bound'||!owner.handle||owner.sessionId!==stage.session||owner.id!==stage.runtimeId||
        owner.submission?.reservation!==stage.reservation||!sameDirectory(owner.configHome,ep.configHome)))return'invalid';
    const profile=ep.nativeProfile;
    if(!profile?.model||!profile.effective||ep.roomCapability!==1)return'waiting';
    if(!profileMatches(stage.profile,{model:profile.model,effort:nativeProfileEffort(profile)}))return'invalid';
    const background=ep.nativeBackground,health=ep.nativeHealth;
    if(!health||!['ready','failed'].includes(health.state)||health.tools.length||health.humanRequests?.length||
      background?.tasks!==0||background.crons!==0||background.observedAt<health.lastProgressAt)return'waiting';

    if(owner)try{
      assertClaudeUnwatched(ep.configHome,stage.session!,{pid:native.pid,procStart:native.startedAt});
    }catch(error){
      if(error instanceof BridgeError&&['session_changed','claude_attachment_unverified'].includes(error.code))return'waiting';
      throw error;
    }
    return'verified';
  }

  private state(stage:DeletionStage):Result{
    const peer=this.store.getPeer(stage.target);
    if(stageTransferred(this.store,stage))return'transferred';
    if(!peer||peer.sessionId!==stage.session||peer.kind!=='root'||!sameDirectory(peer.cwd,stage.cwd))return'invalid';
    const ep=currentMemberEndpoint(this.store,peer);
    if(!ep)return peer.state==='offline'&&!!stage.route?'invalid':'waiting';
    if(!stage.route||deletionRoute(ep)!==stage.route||ep.processKind==='foreground'||
      ep.nativeSession?.interactive&&(peer.host!=='claude'||ep.nativeSession.userSurface&&ep.nativeSession.userSurface!=='composer'))return'invalid';
    if(peer.state!=='ready'||this.store.setting('managedSessionConflict:'+peer.id))return'waiting';
    if(peer.host==='claude')return this.claude(stage,ep);
    if(!this.codex(stage,peer)||!profileMatches(stage.profile,peer)||
      peer.permission!==(stage.permission==='bypass'?'bypass':'prompting'))return'invalid';
    return this.adapters.codex.hasSubscription(peer,ep)?'verified':'waiting';
  }

  valid(stage:DeletionStage){return this.state(stage)==='verified';}

  async verify(stage:DeletionStage,authorize:()=>void):Promise<Result>{
    const peer=this.store.peer(stage.target),endpoint=currentMemberEndpoint(this.store,peer);
    if(!peer.sessionId||!endpoint||!stage.route)return this.state(stage);
    if(deletionRoute(endpoint)!==stage.route)return'invalid';
    if(peer.host==='claude'){
      await this.lifecycle().verifyOwnedClaudeLaunch(peer.id,false);
      authorize();
      const state=this.state(stage);
      if(state!=='verified')return state;
      const child=claudeChild(this.home,peer.id);
      if(child?.native){
        const alive=await ownedProcessState(child.native);
        return alive==='alive'?'verified':alive==='dead'?'invalid':'waiting';
      }
      const agents=await this.adapters.claude.list(peer.sessionId,endpoint.configHome,3000);
      const found=agents.filter(agent=>agent.sessionId===peer.sessionId);
      if(found.length!==1||found[0]?.kind!=='background'||found[0].id!==nativeOwnership(this.home,peer.id)?.handle||
        found[0].pid!==endpoint.pid||!endpoint.pid||!endpoint.procStart||!endpoint.configHome)return'invalid';
      return found[0].status==='idle'?'verified':'waiting';
    }
    const runtime=this.codex(stage,peer);
    if(!runtime)return'invalid';
    const state=await this.runtimeState(this.home,runtime);
    if(state!=='alive')return state==='dead'?'invalid':'waiting';
    authorize();
    const adapter=this.adapters.codex;
    if(!adapter.hasSubscription(peer,endpoint)){
      if(await adapter.sessionState(peer,endpoint)!=='alive')return'waiting';
      authorize();
      await adapter.restoreRegisteredRoute(peer,endpoint,()=>({prepare:authorize,
        beforeColdResume:()=>{throw new Error('候选会话不在原运行时内，未另行启动。');},
        subscribeLoaded:{purpose:'repair',authorize:async()=>authorize}}));
    }
    authorize();
    const checked=this.state(stage);
    if(checked!=='verified')return checked;
    return await adapter.queueWakeReady(peer,endpoint)?'verified':'waiting';
  }
}
