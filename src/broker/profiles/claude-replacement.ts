import {randomUUID} from 'node:crypto';
import type {BridgeConfig,Endpoint,ModelProfile,Peer} from '../../types.js';
import type {Store} from '../../storage/store.js';
import type {ClaudeAdapter} from '../../hosts/claude/adapter.js';
import {claudeChild} from '../../hosts/claude/claude-child.js';
import {claudeBackground,claudeBackgroundMode} from '../../hosts/claude/claude-capability.js';
import {nativeOwnership} from '../../process/owned-native.js';
import {assertClaudeUnwatched} from '../../hosts/claude/claude-session.js';
import {ownedCreationWasAbsent} from '../../hosts/owned-launch-policy.js';
import {nativeProfileEffort} from '../../integration/mod/mod-protocol.js';
import {BridgeError} from '../../shared/errors.js';
import {QUIET_MS} from '../../shared/status-visibility.js';
import {sameDirectory} from '../../shared/files.js';
import {currentMemberEndpoint} from '../rooms/member-facts.js';
import {roomMemberName} from '../rooms/presentation.js';
import type {BrokerLifecycleCoordinator} from '../lifecycle/coordinator.js';
import {hasProfile,profileMatches,type PartnerProfiles} from './partner-profile.js';
import {profileDefaults} from './frozen-profile.js';
import {activeReplacement,custody,family,key,matchesRelease,policyFor,readReplacement,receipt,releaseOf,releaseStatus,retirement,sameGeneration,sameReplacementRoute,stageKey,transferred,
  type Replacement} from './claude-replacement-ledger.js';
import {ClaudeReplacementReleases,offline,releaseText} from './claude-replacement-releases.js';

type Confirm=(form:{header:string;message:string;yes:string;no:string},settle:(approved:boolean)=>void)=>{request_id:string};
interface Ports {
  enabled:(id:string)=>boolean;
  blocked:(id:string)=>boolean;
  occupied:(peer:Peer)=>boolean;
  lifecycle:Pick<BrokerLifecycleCoordinator,'prepare'|'reconcileUnregisteredCreation'|'verifyOwnedClaudeLaunch'|'ownedClaudeLaunchReady'|'claudeReplacementIdle'|'queueRetirements'|'retirements'>;
  profile:PartnerProfiles;
  adapter:Pick<ClaudeAdapter,'list'|'discover'>;
  swap:(room:string,revision:number,old:string,next:string)=>void;
  notify:(id:string,key:string,message:string)=>void;
  pump:()=>void;
}
const failures='claudeReplacementFailure';
const failureKey=(id:string)=>failures+':'+id;
const changed=()=>new BridgeError('session_changed','房间、后台归属或会话已改变，未更换 Claude。');
const label=(profile:ModelProfile,fallback='宿主默认')=>[profile.model,profile.effort].filter(value=>value!==undefined).join(' · ')||fallback;
const context=(peer:Peer):ModelProfile=>({model:peer.model,effort:peer.effort});
const waitLimit=30*60_000;

function failureText(op:Replacement){
  if(op.failure==='busy')return{zh:`这次没换成：「${op.name}」一直在忙，原来的照常工作，可以稍后再试`,
    en:`replace cancelled: ${op.name} stayed busy 30 min; ${op.name} unchanged; retry later if still wanted.`};
  if(op.failure==='changed')return{zh:'房间或会话已经改变，这次没有更换后台 Claude',en:'replace cancelled: room or session changed.'};
  const [zh,en]=op.failure==='profile'?['未确认新设置生效','profile unverified']:op.failure==='permission'?['权限核验未通过','permission check failed']:
    op.failure==='inbox'?['未确认消息连接','inbox unverified']:['启动失败','launch failed'];
  return{zh:`新设置的 Claude 没能启动（${zh}），原来的「${op.name}」照常工作`,en:`replacement failed (${en}); ${op.name} unchanged.`};
}


export class ClaudeReplacements {
  private readonly running=new Set<string>();
  private readonly forms=new Set<string>();
  private readonly next=new Map<string,number>();
  readonly releases:ClaudeReplacementReleases;
  private nextRepair=0;
  constructor(private store:Store,private home:string,private config:BridgeConfig,private ports:Ports){
    this.releases=new ClaudeReplacementReleases(store,home,ports.lifecycle);
  }

  private generation(peer:Peer,ep=currentMemberEndpoint(this.store,peer)){
    if(peer.host!=='claude'||peer.owner!=='nxbridge'||!peer.sessionId||ep?.mode!=='claude-inbox'||!ep.pid||!ep.procStart||
      !ep.configHome||!ep.address||ep.nativeSession?.userSurface&&ep.nativeSession.userSurface!=='composer'||this.ports.blocked(peer.id))return;
    if(claudeChild(this.home,peer.id)||claudeBackgroundMode(claudeBackground(this.home,this.config))!=='native')return;
    const proof=nativeOwnership(this.home,peer.id);
    if(proof?.phase!=='bound'||!proof.handle||proof.releasedToUser||!sameDirectory(proof.home,this.home)||
      proof.peerId!==peer.id||proof.sessionId!==peer.sessionId||proof.native?.pid!==ep.pid||
      proof.native.startedAt!==ep.procStart||!proof.configHome||!sameDirectory(proof.configHome,ep.configHome))return;
    return JSON.stringify([proof.id,proof.handle,ep.pid,ep.procStart,ep.epoch,ep.bindingEpoch,ep.address,peer.cwd,ep.configHome,proof.bootId,ep.deliveryRevision]);
  }

  private permission(peer:Peer){
    const policy=this.store.setting<{sessionId:string;inboundAccept:boolean}>('ownedClaudePolicy:'+peer.id);
    if(policy?.sessionId===peer.sessionId&&typeof policy.inboundAccept==='boolean')return policy.inboundAccept?'prompting':'bypass';
  }

  private scope(op:Replacement){
    const installed=op.phase==='retiring',room=this.store.rooms.room(op.room);
    const member=this.store.getPeer(installed?op.stage!:op.old),caller=this.store.getPeer(op.caller);
    const membership=installed?op.installed?.membership:op.membership;
    if(!member||member.owner!=='nxbridge'||!caller||!membership||room?.kind!=='room'||room.archived||
      room.revision!==(installed?op.installed?.revision:op.revision)||
      this.store.rooms.membership(op.room,member.id)?.id!==membership||
      this.store.rooms.membership(op.room,op.caller)?.id!==op.origin||caller.sessionId!==op.callerSession||
      member.sessionId!==(installed?op.stageSession:op.session))return;
    const generation=installed?op.stageGeneration:op.generation;
    if(op.phase!=='failed'){
      const endpoint=currentMemberEndpoint(this.store,member);
      if(!generation||endpoint&&!sameReplacementRoute(member,endpoint,generation))return;
      if(!installed&&(member.model!==op.previous.model||member.effort!==op.previous.effort||this.permission(member)!==op.permission))return;
    }
    return member;
  }

  private enabled(op:Replacement,member:Peer){
    return !this.store.rooms.room(op.room)?.paused&&this.ports.enabled(member.id)&&this.ports.enabled(op.caller);
  }

  private current(op:Replacement){
    const old=this.scope(op);
    if(old&&this.enabled(op,old)&&sameGeneration(this.generation(old),op.generation))return old;
  }

  request(caller:Peer,peer:Peer,wanted:ModelProfile,confirm:Confirm){
    if(!hasProfile(wanted)||wanted.serviceTier!==undefined||caller.id===peer.id||peer.host!=='claude'||peer.owner!=='nxbridge')
      throw new BridgeError('invalid_arguments','更换需要指定后台 Claude 的模型或推理强度。');
    const room=this.store.rooms.roomFor(peer.id),generation=this.generation(peer),permission=this.permission(peer);
    if(!room||room.kind!=='room'||room.paused||!['ready','busy'].includes(peer.state)||!peer.sessionId||!caller.sessionId||!generation||!permission)
      throw new BridgeError('replacement_unavailable','只能更换活动房间内已核验归属的后台 Claude，接管中的窗口不支持更换。');
    const prior=this.store.setting<Replacement>(key(peer.id));

    const installed=this.store.faults.map('replacement_read',this.store.settingKeys(family),k=>k,k=>{
      const saved=readReplacement(this.store,k);
      return saved?.phase==='retiring'&&saved.stage===peer.id&&!!this.scope(saved);
    });
    if(prior&&prior.phase!=='failed'||installed.includes(true)||this.releases.reserved(peer)||this.store.setting(custody(peer.id)))
      throw new BridgeError('replacement_pending','上次更换仍在等待确认或核实回收，请查看状态。');
    const previous=context(peer),profile=profileDefaults(this.home,this.config,'claude',{...previous,...wanted});
    if(profileMatches(profile,previous))throw new BridgeError('profile_unchanged','后台 Claude 已经在用所选设置。');
    const now=Date.now(),op:Replacement={id:randomUUID(),phase:'confirm',at:now,since:now,caller:caller.id,callerSession:caller.sessionId,
      room:room.id,revision:room.revision,membership:this.store.rooms.membership(room.id,peer.id)!.id,
      origin:this.store.rooms.membership(room.id,caller.id)?.id??'',permission,
      old:peer.id,name:roomMemberName(peer),generation,session:peer.sessionId,previous,profile};
    if(!this.current(op))throw changed();
    this.forms.add(op.id);
    try{
      const {request_id}=confirm({header:'更换后台 Claude',yes:'更换',no:'先不换',
        message:`要把后台 Claude「${op.name}」换成新的设置吗？（${label(previous)} → ${label(profile)}）新的会话不会带上原来的对话内容；新的准备好之后，原来的会退出房间并停止。`},
        approved=>this.settle(op,approved));
      op.request=request_id;
      this.store.deleteSetting(failureKey(peer.id));
      this.store.setSetting(key(peer.id),op);
      return{request_id,status:'awaiting_user',message:"replace requested; waiting for the user's confirmation in their window"};
    }catch(error){this.forms.delete(op.id);throw error;}
  }

  private settle(op:Replacement,approved:boolean){
    this.forms.delete(op.id);
    this.store.transaction(()=>{
      const saved=this.store.setting<Replacement>(key(op.old));
      if(saved?.id!==op.id||saved.phase!=='confirm')return;
      if(!approved||!this.current(op)){this.cancel(op);return;}
      const stage=this.store.placeholder('claude',this.store.peer(op.old).cwd,roomMemberName({host:'claude'}));
      this.ports.profile.set(stage,op.profile);
      this.store.setSetting(stageKey(stage.id),op.id);
      const now=Date.now();
      this.save(op,{phase:'approved',stage:stage.id,at:now,since:now});
    });
    this.ports.pump();
  }

  private save(op:Replacement,update:Partial<Replacement>){
    const saved=this.store.setting<Replacement>(key(op.old));
    if(saved?.id!==op.id||saved.phase!==op.phase)throw changed();
    this.store.setSetting(key(op.old),{...op,...update});
    Object.assign(op,update);
  }

  // A replacement still awaiting the user or in progress for this member; failed records are only kept for status text.
  pending(memberId:string):boolean{
    const op=this.store.setting<Replacement>(key(memberId));
    return !!op&&op.phase!=='failed';
  }

  status(roomId:string,now=Date.now()){
    const keys=[...this.store.settingKeys(family),...this.store.settingKeys(failures)];
    return this.store.faults.map('replacement_status',keys,k=>k,k=>{
      const op=k.startsWith(failures+':')?this.store.setting<Replacement>(k):readReplacement(this.store,k);
      const member=op?.room===roomId&&this.scope(op);
      if(!op||!member||!this.enabled(op,member))return[];
      const member_id=member.id;
      if(op.phase==='confirm')return[{member_id,zh:`正在等待你确认是否更换后台 Claude「${op.name}」`,en:"replace requested; waiting for the user's confirmation in their window",user:true}];
      if(op.phase==='failed')return now-op.at<waitLimit?[{member_id,code:'claude_replacement_failure',...failureText(op)}]:[];
      const since=op.phase==='waiting'?op.readyAt!:op.since!;
      if(now-since<QUIET_MS)return[];
      if(op.phase==='approved')return[{member_id,since,zh:'正在准备新的后台 Claude。',en:'Preparing the new background Claude.'}];
      const release=releaseOf(this.store,op);
      if(transferred(this.store,release))return[];
      if(op.phase==='retiring'||op.phase==='discarding')
        return[{member_id,since,...releaseText(release.target,op.phase==='retiring')}];
      const command='nxbridge retire --member '+op.stage;
      if(op.phase==='waiting'){
        const stage=this.store.getPeer(op.stage!),endpoint=currentMemberEndpoint(this.store,member);
        if(!stage||!endpoint||!this.idle(op,member,endpoint)||stage.state!=='ready'||this.ports.occupied(stage))
          return[{member_id,since,zh:`新的后台 Claude 已准备好，等「${op.name}」和新后台都空闲、消息和回复处理完后自动替换。`,
            en:`Replacement ready. Waiting for both sessions to be idle and for messages and replies to settle.`}];
      }
      const [zh,en]=op.phase==='submitted'?['新的后台 Claude 是否已经启动还没确认，nxbridge 在核对，不会重复启动。','Replacement launch unconfirmed. Checking without relaunch.']:
        op.phase==='waiting'?['新的后台 Claude 已准备好，正在核验双方是否空闲。','Replacement ready. Checking whether both sessions are idle.']:
        ['新的后台 Claude 还在核验，原成员继续工作。','Still checking the staged Claude. The original member remains in place.'];
      return[{member_id,since,zh:zh+
        '如需取消并回收新后台，运行 '+command+'。',
        en:en+' To cancel and reclaim the staged member on user request, run '+command+'.'}];
    }).flat();
  }

  private owns(op:Replacement){
    const saved=this.store.setting<Replacement>(key(op.old));
    return saved?.id===op.id&&saved.phase===op.phase;
  }

  private clear(op:Replacement){
    if(!this.owns(op))throw changed();
    this.store.deleteSetting(key(op.old));
    for(const target of [op.old,op.stage])if(target){
      for(const marker of [stageKey(target),retirement(target),receipt(target)])
        if(this.store.setting(marker)===op.id)this.store.deleteSetting(marker);
    }
    this.forms.delete(op.id);this.next.delete(op.id);
  }

  private cancel(op:Replacement){
    this.store.transaction(()=>{
      const unsubmitted=op.phase==='confirm'||op.phase==='approved';
      if(op.phase==='approved'&&op.stage&&this.store.setting(stageKey(op.stage))===op.id){
        const stage=this.store.getPeer(op.stage);
        if(stage?.owner==='nxbridge'&&!stage.sessionId&&!this.store.cooperationFor(stage.id))
          this.store.updatePeer(stage.id,{state:'offline'});
      }
      this.releases.detach(op);
      this.clear(op);
      if(unsubmitted){
        this.store.event('claude.replacement.cancelled',{operation:op.id,peerId:op.old});
        if(this.scope(op))this.ports.notify(op.caller,op.id,'Replacement cancelled or confirmation expired. Keep the current profile.');
      }
    });
  }


  rosterChanged(room:string){
    for(const k of this.store.settingKeys(family))this.store.faults.sync('replacement_roster:'+k,()=>{
      const op=readReplacement(this.store,k);
      if(op?.room===room&&!this.scope(op))this.cancel(op);
    });
  }

  async withdraw(target:string){
    const op=activeReplacement(this.store,target);
    if(op&&op.stage===target&&!['discarding','retiring'].includes(op.phase))this.cancel(op);
    await this.releases.tick(target);
    const release=releaseStatus(this.store,target);

    if(release?.receipt||!this.manages(target))return offline(this.store,target)?'finished':'waiting';
    return release&&matchesRelease(this.store,this.home,release)?'ready':'waiting';
  }

  manages(id:string){
    return !!(this.store.setting(stageKey(id))||this.store.setting(retirement(id))||this.store.setting(custody(id)));
  }

  projectRetirements<T extends {peerId:string}>(rows:T[]){
    return rows.map(row=>this.manages(row.peerId)?{...row,replacement:true}:row);
  }

  async tick(){
    const keys=this.store.settingKeys(family);
    if(this.nextRepair<=Date.now()){
      const active=this.store.faults.map('replacement_read',keys,k=>k,k=>readReplacement(this.store,k)?.id);
      if(active.length===keys.length&&!active.includes(undefined))this.releases.repair(new Set(active as string[]));
      this.nextRepair=Date.now()+60_000;
    }
    for(const k of this.store.settingKeys(failures))this.store.faults.sync('replacement_failure:'+k,()=>{
      const failure=this.store.setting<Replacement>(k);
      if(failure&&(!this.scope(failure)||Date.now()-failure.at>=waitLimit))this.store.deleteSetting(k);
    });
    for(const k of keys){
      const fault='replacement:'+k;
      try{
        const op=readReplacement(this.store,k);
        if(!op||this.running.has(op.id))continue;
        if(op.phase==='failed'){
          this.store.transaction(()=>{this.clear(op);if(this.scope(op)&&Date.now()-op.at<waitLimit)this.rememberFailure(op);});
          continue;
        }
        if(!this.scope(op)){this.cancel(op);continue;}
        if(op.phase==='confirm'){
          if(!this.forms.has(op.id))this.cancel(op);
          continue;
        }

        const due=Date.now()-(op.phase==='waiting'?op.readyAt!:op.since!)>=(op.phase==='approved'?QUIET_MS:waitLimit);
        if(!due&&((this.next.get(op.id)??0)>Date.now()||!this.store.faults.ready(fault)))continue;
        this.running.add(op.id);
        try{await this.advance(op,due);}
        finally{
          this.running.delete(op.id);
          if(this.owns(op))this.next.set(op.id,Date.now()+(op.phase==='submitted'&&Date.now()-op.since!>60_000?30_000:3000));
        }
        this.store.faults.recovered(fault);
      }catch(error){this.store.faults.failed(fault,error);}
    }
    await this.releases.tick();
  }

  private rememberFailure(op:Replacement){
    const {old,name,room,revision,membership,session,caller,origin,callerSession,failure,at}=op;
    this.store.setSetting(failureKey(old),{phase:'failed',old,name,room,revision,membership,session,caller,origin,callerSession,failure,at});
  }

  private fail(op:Replacement,failure:NonNullable<Replacement['failure']>,notify=true){
    this.clear(op);
    if(!this.scope(op))return;
    const result={...op,failure,at:Date.now()};
    this.rememberFailure(result);
    if(notify)this.ports.notify(op.caller,op.id,failureText(result).en);
  }

  private retire(op:Replacement,failure?:Replacement['failure']){
    const target=failure?op.stage!:op.old;
    const marker=this.store.setting(retirement(target));
    if(marker&&marker!==op.id||failure&&this.store.setting(stageKey(target))!==op.id){
      if(failure)return this.cancel(op);
      throw changed();
    }
    this.store.setSetting(retirement(target),op.id);
    if(!this.ports.lifecycle.queueRetirements([target]).includes(target)){
      if(failure)return this.cancel(op);
      throw changed();
    }
    const now=Date.now();
    if(failure){this.save(op,{phase:'discarding',failure,since:now});return;}
    const membership=this.store.rooms.membership(op.room,op.stage!),room=this.store.rooms.room(op.room);
    if(!membership||room?.revision!==op.revision+2)throw changed();
    this.save(op,{phase:'retiring',since:now,installed:{membership:membership.id,revision:room.revision}});
  }

  private finish(op:Replacement,due:boolean){
    const release=releaseOf(this.store,op),id=release.target;
    if(transferred(this.store,release)){
      this.store.transaction(()=>{
        if(op.failure&&!release.receipt)this.fail(op,op.failure,false);
        else this.clear(op);
        this.store.event('claude.replacement.retirement_cancelled',{peerId:id,operation:op.id});
      });
      return;
    }
    const queued=this.ports.lifecycle.retirements()[id];
    if(!release.receipt||!offline(this.store,id)||queued){
      if(due||this.store.setting(retirement(id))!==op.id||!release.receipt&&!queued)this.cancel(op);
      return;
    }
    this.store.transaction(()=>{
      if(op.failure){this.fail(op,op.failure);return;}
      const next=this.scope(op);
      if(next&&sameGeneration(this.generation(next),op.stageGeneration)){
        const name=roomMemberName(next);
        for(const member of this.store.rooms.members(op.room))
          this.ports.notify(member.peerId,op.id,`replaced: ${name} (${next.id}) joined with ${label(context(next),'host default')}; ${op.name} (${op.old}) retired. ${name} starts with no prior context; whoever owns its open tasks re-briefs it.`);
      }
      this.clear(op);
    });
  }

  private stage(op:Replacement){
    const peer=op.stage&&this.store.getPeer(op.stage);
    return peer&&peer.owner==='nxbridge'&&peer.host==='claude'&&!this.store.cooperationFor(peer.id)&&
      this.store.setting(stageKey(peer.id))===op.id&&this.owns(op)?peer:undefined;
  }

  private registered(op:Replacement){
    const peer=this.stage(op);
    if(!peer||!this.current(op)||Date.now()-op.since!>=waitLimit)return this.cancel(op);
    if(!peer.sessionId)return;
    const release={...releaseOf(this.store,op),targetSession:peer.sessionId};
    if(peer.sessionId===op.session||!matchesRelease(this.store,this.home,release))return;
    this.save(op,{phase:'checking',stageSession:peer.sessionId,launchId:release.launchId,reservation:release.reservation});
  }

  private async launch(op:Replacement,stage:Peer){
    const authorize=()=>{
      const current=this.stage(op);
      if(!current||current.sessionId||!this.current(op)||!this.ports.enabled(stage.id)||
        op.phase==='approved'&&Date.now()-op.since!>=QUIET_MS)throw changed();
    };
    try{
      await this.ports.lifecycle.prepare(stage,{stagedClaude:{permission:op.permission,authorize,beforeCreate:launchId=>{
        if(op.phase!=='approved'||!launchId)throw changed();
        this.save(op,{phase:'submitted',launchId,reservation:policyFor(this.store,stage.id)?.reservation});
      }}});
    }catch(error){
      if(!this.owns(op))return;
      const current=this.stage(op);
      if(!current)return this.cancel(op);
      if(!current.sessionId&&(op.phase==='approved'||ownedCreationWasAbsent(error))){
        this.store.transaction(()=>{
          this.store.updatePeer(stage.id,{state:'offline'});
          this.fail(op,this.current(op)?'launch':'changed');
        });return;
      }

      this.registered(op);
      if(op.phase==='checking')this.store.transaction(()=>this.retire(op,this.store.endpoint(stage.id)?'permission':'inbox'));
      return;
    }
    if(this.owns(op))this.registered(op);
  }

  private async reconcile(op:Replacement,stage:Peer){
    if(!stage.sessionId){
      const release=releaseOf(this.store,op);
      if(!this.releases.submissionMatches(release))return;
      try{
        await this.ports.lifecycle.reconcileUnregisteredCreation(stage,'continue',()=>{
          if(!this.stage(op)||!this.current(op)||Date.now()-op.since!>=waitLimit||!this.releases.submissionMatches(release))throw changed();
        });
      }catch{return;}
      if(!this.owns(op))return;
      stage=this.store.peer(stage.id);
      if(!stage.sessionId){
        if(offline(this.store,stage.id))this.store.transaction(()=>this.fail(op,'launch'));
        return;
      }
    }
    this.registered(op);
  }

  private verifyProfile(stage:Peer,ep:Endpoint,wanted:ModelProfile){
    const profile=ep.nativeProfile;
    const actual=profile?.effective&&profile.model?{model:profile.model,effort:nativeProfileEffort(profile),
        requestedModel:profile.flag?.model===profile.effective.model?profile.effective.model:undefined}:undefined;
    if(!actual?.model||!profileMatches(actual.requestedModel===wanted.model?{...wanted,model:actual.model}:wanted,actual))return false;
    if(this.store.endpoint(stage.id)?.epoch!==ep.epoch)return false;
    this.ports.profile.applied(stage,actual);
    return true;
  }

  private idle(op:Replacement,peer:Peer,ep:Endpoint){
    return this.ports.lifecycle.claudeReplacementIdle(peer,ep)&&!this.ports.occupied(peer)&&
      !this.store.rooms.hasReplacementWork(op.membership);
  }

  private nativeIdle(peer:Peer,ep:Endpoint,agents:Awaited<ReturnType<ClaudeAdapter['list']>>){
    const proof=nativeOwnership(this.home,peer.id);
    assertClaudeUnwatched(ep.configHome!,peer.sessionId!,{pid:ep.pid!,procStart:ep.procStart!});
    const matches=agents.filter(agent=>agent.sessionId===peer.sessionId||agent.pid===ep.pid||agent.id===proof?.handle);
    return matches.length===1&&matches[0].kind==='background'&&matches[0].sessionId===peer.sessionId&&matches[0].id===proof?.handle&&
      matches[0].pid===ep.pid&&matches[0].status==='idle';
  }

  private async advance(op:Replacement,due:boolean){
    if(op.phase==='retiring'||op.phase==='discarding'){this.finish(op,due);return;}
    let stage=this.stage(op);
    if(!stage)return this.cancel(op);
    const abort=(failure:NonNullable<Replacement['failure']>)=>this.store.transaction(()=>{
      if(!this.owns(op))return;
      if(!this.scope(op)||!this.stage(op)||transferred(this.store,releaseOf(this.store,op)))return this.cancel(op);
      this.retire(op,failure);
    });
    if(due){
      if(op.phase==='waiting')return abort('busy');
      if(op.phase==='checking')return abort('inbox');
      return this.cancel(op);
    }
    const member=this.scope(op)!;
    if(!this.enabled(op,member)||!this.ports.enabled(stage.id))return;
    if(this.ports.blocked(member.id)||this.ports.blocked(stage.id)||!currentMemberEndpoint(this.store,member))return;
    const old=this.current(op);
    if(!old)return this.cancel(op);
    if(op.phase==='approved'){await this.launch(op,stage);return;}
    if(op.phase==='submitted'){await this.reconcile(op,stage);return;}
    if(!op.stageSession||stage.sessionId!==op.stageSession||stage.sessionId===op.session||
      !matchesRelease(this.store,this.home,releaseOf(this.store,op)))return this.cancel(op);
    if(!this.store.endpoint(stage.id)&&stage.sessionId){
      try{
        const registration=await this.ports.adapter.discover(stage.sessionId,stage.id);
        if(registration?.sessionId===stage.sessionId&&this.stage(op)?.sessionId===stage.sessionId&&this.current(op)&&
          matchesRelease(this.store,this.home,releaseOf(this.store,op)))
          stage=this.store.adopt(stage.id,registration);
      }catch{return abort('inbox');}
    }
    const ep=currentMemberEndpoint(this.store,stage),generation=this.generation(stage,ep);
    if(stage.state==='busy'||stage.state==='needsHuman'||stage.state==='paused')return;
    if(!ep||!generation||ep.roomCapability!==1||stage.state!=='ready'||op.phase==='waiting'&&!sameGeneration(generation,op.stageGeneration))
      return abort('inbox');
    if(op.phase==='checking'){

      try{await this.ports.lifecycle.verifyOwnedClaudeLaunch(stage.id,false);}
      catch{return abort('permission');}
      const fresh=this.stage(op);
      if(!fresh||!this.current(op)||fresh.sessionId!==op.stageSession||this.generation(fresh)!==generation||
        !this.ports.enabled(fresh.id)||Date.now()-op.since!>=waitLimit)return abort('changed');
    }
    const policyMatches=()=>{
      const policy=policyFor(this.store,stage.id);
      return !!policy&&policy.sessionId===op.stageSession&&policy.inboundAccept===(op.permission==='prompting')&&
        (!op.reservation||policy.reservation===op.reservation)&&(!op.launchId||policy.creationRuntimeId===op.launchId);
    };
    if(!policyMatches()||
      ep.nativePermission?.mode&&ep.nativePermission.mode!=='unknown'&&ep.nativePermission.mode!=='bypassPermissions'||
      ep.nativeDecision&&ep.nativeDecision.bash!=='allow'||op.permission==='prompting'&&ep.nativeInbound?.policy!=='accept')return abort('permission');
    if(op.phase==='checking'){
      if(!this.verifyProfile(stage,ep,op.profile))return abort('profile');
      this.save(op,{phase:'waiting',readyAt:Date.now(),stageGeneration:generation});
      return;
    }
    const endpoint=currentMemberEndpoint(this.store,old);
    if(!endpoint||!this.idle(op,old,endpoint)||this.ports.occupied(stage)||!this.ports.lifecycle.claudeReplacementIdle(stage,ep))return;
    try{
      const agents=await this.ports.adapter.list(old.sessionId!,endpoint.configHome,3000);
      const staged=sameDirectory(endpoint.configHome!,ep.configHome!)?agents:await this.ports.adapter.list(stage.sessionId!,ep.configHome,3000);
      if(!this.nativeIdle(old,endpoint,agents)||!this.nativeIdle(stage,ep,staged))return;
    }catch{return;}

    this.store.transaction(()=>{
      if(!this.owns(op))return;
      const previous=this.current(op),fresh=this.stage(op);
      if(!previous||!fresh||fresh.sessionId!==op.stageSession)return this.cancel(op);
      if(fresh.state!=='ready')return;
      const route=currentMemberEndpoint(this.store,fresh);
      if(route?.roomCapability!==1||
        !sameGeneration(this.generation(fresh,route),op.stageGeneration)||!policyMatches()||!this.ports.lifecycle.ownedClaudeLaunchReady(fresh)||
        !this.ports.enabled(fresh.id)||
        route.nativePermission?.mode!==ep.nativePermission?.mode||route.nativeDecision?.bash!==ep.nativeDecision?.bash||
        route.nativeInbound?.policy!==ep.nativeInbound?.policy||route.nativeProfile?.model!==ep.nativeProfile?.model||
        route.nativeProfile&&ep.nativeProfile&&nativeProfileEffort(route.nativeProfile)!==nativeProfileEffort(ep.nativeProfile))
        return this.retire(op,'changed');
      if(Date.now()-op.readyAt!>=waitLimit)return this.retire(op,'busy');
      if(!this.idle(op,previous,currentMemberEndpoint(this.store,previous)!)||this.ports.occupied(fresh)||
        !this.ports.lifecycle.claudeReplacementIdle(fresh,route))return;
      if(!this.verifyProfile(fresh,route,op.profile))return this.retire(op,'profile');
      this.store.deleteSetting(stageKey(stage.id));
      this.ports.swap(op.room,op.revision,op.old,stage.id);
      this.retire(op);
    });
  }
}
