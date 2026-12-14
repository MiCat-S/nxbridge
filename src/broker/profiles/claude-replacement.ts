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
import {sameDirectory} from '../../shared/files.js';
import {currentMemberEndpoint} from '../rooms/member-facts.js';
import {roomMemberName} from '../rooms/presentation.js';
import type {BrokerLifecycleCoordinator} from '../lifecycle/coordinator.js';
import {hasProfile,profileMatches,type PartnerProfiles} from './partner-profile.js';
import {profileDefaults} from './frozen-profile.js';

type Phase='confirm'|'approved'|'submitted'|'checking'|'waiting'|'retiring'|'discarding'|'failed';
interface Replacement {
  id:string;phase:Phase;at:number;caller:string;old:string;session:string;generation:string;name:string;
  room:string;revision:number;membership:string;origin:string;callerSession:string;permission:Peer['permission'];
  previous:ModelProfile;profile:ModelProfile;request?:string;stage?:string;stageSession?:string;stageGeneration?:string;
  readyAt?:number;failure?:'changed'|'launch'|'profile'|'permission'|'busy'|'inbox';
}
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
const family='claudeReplacement';
const key=(id:string)=>family+':'+id;
const stageKey=(id:string)=>'claudeReplacementStage:'+id;
const retirement=(id:string)=>'claudeReplacementRetire:'+id;
const receipt=(id:string)=>'claudeReplacementReceipt:'+id;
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
  constructor(private store:Store,private home:string,private config:BridgeConfig,private ports:Ports){}

  private generation(peer:Peer,ep=currentMemberEndpoint(this.store,peer)){
    if(peer.host!=='claude'||peer.owner!=='nxbridge'||!peer.sessionId||ep?.mode!=='claude-inbox'||!ep.pid||!ep.procStart||
      !ep.configHome||!ep.address||ep.nativeSession?.userSurface&&ep.nativeSession.userSurface!=='composer'||this.ports.blocked(peer.id))return;
    if(claudeChild(this.home,peer.id)||claudeBackgroundMode(claudeBackground(this.home,this.config))!=='native')return;
    const proof=nativeOwnership(this.home,peer.id);
    if(proof?.phase!=='bound'||!proof.handle||proof.releasedToUser||proof.peerId!==peer.id||proof.sessionId!==peer.sessionId||proof.native?.pid!==ep.pid||
      proof.native.startedAt!==ep.procStart||!proof.configHome||!sameDirectory(proof.configHome,ep.configHome))return;
    return JSON.stringify([proof.id,proof.handle,ep.pid,ep.procStart,ep.epoch,ep.bindingEpoch,ep.address,peer.cwd]);
  }

  private permission(peer:Peer){
    const policy=this.store.setting<{sessionId:string;inboundAccept:boolean}>('ownedClaudePolicy:'+peer.id);
    if(policy?.sessionId===peer.sessionId&&typeof policy.inboundAccept==='boolean')return policy.inboundAccept?'prompting':'bypass';
  }

  private current(op:Replacement){
    const room=this.store.rooms.room(op.room),old=this.store.getPeer(op.old),caller=this.store.getPeer(op.caller);
    if(!old||!caller||room?.kind!=='room'||room.archived||room.paused||room.revision!==op.revision||
      this.store.rooms.membership(op.room,op.old)?.id!==op.membership||this.store.rooms.membership(op.room,op.caller)?.id!==op.origin||
      !this.ports.enabled(old.id)||!this.ports.enabled(caller.id)||caller.sessionId!==op.callerSession||
      old.sessionId!==op.session||old.model!==op.previous.model||old.effort!==op.previous.effort||
      this.generation(old)!==op.generation||this.permission(old)!==op.permission)return;
    return old;
  }

  request(caller:Peer,peer:Peer,wanted:ModelProfile,confirm:Confirm){
    if(!hasProfile(wanted)||wanted.serviceTier!==undefined||caller.id===peer.id||peer.host!=='claude'||peer.owner!=='nxbridge')
      throw new BridgeError('invalid_arguments','更换需要指定后台 Claude 的模型或推理强度。');
    const room=this.store.rooms.roomFor(peer.id),generation=this.generation(peer),permission=this.permission(peer);
    if(!room||room.kind!=='room'||room.paused||!peer.sessionId||!caller.sessionId||!generation||!permission)
      throw new BridgeError('replacement_unavailable','只能更换活动房间内已核验归属的后台 Claude，接管中的窗口不支持更换。');
    const prior=this.store.setting<Replacement>(key(peer.id));
    if(prior&&prior.phase!=='failed')throw new BridgeError('replacement_pending','当前更换仍在等待确认或处理，请查看状态。');
    const previous=context(peer),profile=profileDefaults(this.home,this.config,'claude',{...previous,...wanted});
    if(profileMatches(profile,previous))throw new BridgeError('profile_unchanged','后台 Claude 已经在用所选设置。');
    const op:Replacement={id:randomUUID(),phase:'confirm',at:Date.now(),caller:caller.id,callerSession:caller.sessionId,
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
      this.store.setSetting(key(peer.id),op);
      return{request_id,status:'awaiting_user',message:"replace requested; waiting for the user's confirmation in their window"};
    }catch(error){this.forms.delete(op.id);throw error;}
  }

  private settle(op:Replacement,approved:boolean){
    this.forms.delete(op.id);
    this.store.transaction(()=>{
      const saved=this.store.setting<Replacement>(key(op.old));
      if(saved?.id!==op.id||saved.phase!=='confirm')return;
      if(!approved){
        this.store.deleteSetting(key(op.old));
        if(this.store.rooms.membership(op.room,op.caller)?.id===op.origin)
          this.ports.notify(op.caller,op.id,'user declined or confirmation expired; keep the current profile');
        return;
      }
      if(!this.current(op)){this.fail(op,'changed');return;}
      const stage=this.store.placeholder('claude',this.store.peer(op.old).cwd,roomMemberName({host:'claude'}));
      this.ports.profile.set(stage,op.profile);
      this.store.setSetting(stageKey(stage.id),op.id);
      this.save(op,{phase:'approved',stage:stage.id,at:Date.now()});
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
    return this.store.settingKeys(family).flatMap(k=>{
      const op=this.store.setting<Replacement>(k);
      if(!op||op.room!==roomId)return[];
      const member_id=op.phase==='retiring'?op.stage!:op.old;
      if(!this.store.rooms.membership(roomId,member_id))return[];
      if(op.phase==='confirm')return[{member_id,zh:`正在等待你确认是否更换后台 Claude「${op.name}」`,en:"replace requested; waiting for the user's confirmation in their window",user:true}];
      if(op.phase==='failed')return now-op.at<30*60_000?[{member_id,...failureText(op)}]:[];
      if(op.phase==='submitted')return[{member_id,zh:'新的后台 Claude 是否已经启动还没确认，nxbridge 在核对，不会重复启动',en:'replacement launch unconfirmed; checking without relaunch.'}];
      if(now-(op.readyAt??op.at)<300_000)return[];
      if(op.phase==='waiting')return[{member_id,zh:`新的后台 Claude 已准备好，等「${op.name}」手上的事做完就替换`,en:`replacement ready; waiting for ${op.name} to finish.`}];
      return[{member_id,zh:`正在更换后台 Claude「${op.name}」的设置`,en:`replacing background Claude ${op.name}.`}];
    });
  }

  async tick(){
    for(const k of this.store.settingKeys(family)){
      const op=this.store.setting<Replacement>(k);
      if(!op||this.running.has(op.id))continue;
      if(op.phase==='confirm'){if(!this.forms.has(op.id))this.store.deleteSetting(k);continue;}
      if(op.phase==='failed'){if(Date.now()-op.at>=30*60_000)this.store.deleteSetting(k);continue;}
      if((this.next.get(op.id)??0)>Date.now())continue;
      this.running.add(op.id);
      try{await this.advance(op);}
      finally{
        this.running.delete(op.id);
        const phase=this.store.setting<Replacement>(k)?.phase;
        if(phase&&phase!=='failed')this.next.set(op.id,Date.now()+(phase==='submitted'&&Date.now()-op.at>60_000?30_000:3000));
        else this.next.delete(op.id);
      }
    }
  }

  private fail(op:Replacement,failure:NonNullable<Replacement['failure']>){
    this.save(op,{phase:'failed',failure,at:Date.now()});
    if(this.store.rooms.membership(op.room,op.caller)?.id===op.origin)
      this.ports.notify(op.caller,op.id,failureText(op).en);
  }

  private retire(op:Replacement,failure?:Replacement['failure']){
    const id=failure?op.stage!:op.old;
    if(!this.ports.lifecycle.queueRetirements([id]).includes(id))throw changed();
    this.store.setSetting(retirement(id),op.id);
    this.save(op,{phase:failure?'discarding':'retiring',failure});
  }

  private finish(op:Replacement){
    const id=op.phase==='retiring'?op.old:op.stage!;
    if(this.ports.lifecycle.retirements()[id])return;
    if(this.store.setting(receipt(id))!==op.id){

      this.store.transaction(()=>{
        if(this.store.setting(retirement(id))===op.id)this.store.deleteSetting(retirement(id));
        if(this.store.setting(stageKey(id))===op.id)this.store.deleteSetting(stageKey(id));
        if(op.failure)this.save(op,{phase:'failed',at:Date.now()});
        else this.store.deleteSetting(key(op.old));
        this.store.event('claude.replacement.retirement_cancelled',{peerId:id,operation:op.id});
      });
      return;
    }
    if(this.store.endpoint(id)||
      this.store.peer(id).state!=='offline'||this.store.cooperationFor(id))return;
    this.store.transaction(()=>{
      for(const k of [receipt(id),retirement(id),stageKey(id)])this.store.deleteSetting(k);
      if(op.failure){this.fail(op,op.failure);return;}
      const next=this.store.peer(op.stage!);
      if(this.store.cooperationFor(next.id)?.id===op.room&&next.sessionId===op.stageSession){
        const name=roomMemberName(next);
        for(const member of this.store.rooms.members(op.room))
          this.ports.notify(member.peerId,op.id,`replaced: ${name} (${next.id}) joined with ${label(context(next),'host default')}; ${op.name} (${op.old}) retired. ${name} starts with no prior context; whoever owns its open tasks re-briefs it.`);
      }
      this.store.deleteSetting(key(op.old));
    });
  }

  private async launch(op:Replacement,stage:Peer){
    const authorize=()=>{
      if(!this.current(op)||this.store.setting(stageKey(stage.id))!==op.id||this.store.cooperationFor(stage.id)||
        this.store.peer(stage.id).sessionId||!this.ports.enabled(stage.id))throw changed();
    };
    try{
      await this.ports.lifecycle.prepare(stage,{stagedClaude:{permission:op.permission,authorize,beforeCreate:()=>{
        if(op.phase!=='approved')throw changed();
        this.save(op,{phase:'submitted'});
      }}});
    }catch(error){
      if(op.phase==='approved'||ownedCreationWasAbsent(error)){
        this.store.transaction(()=>{
          this.store.deleteSetting(stageKey(stage.id));
          this.store.updatePeer(stage.id,{state:'offline'});
          this.fail(op,this.current(op)?'launch':'changed');
        });return;
      }

      if(!this.store.peer(stage.id).sessionId)return;
      this.store.transaction(()=>this.retire(op,this.store.endpoint(stage.id)?'permission':'inbox'));return;
    }
    this.save(op,{phase:'checking',stageSession:this.store.peer(stage.id).sessionId??undefined});
  }

  private async reconcile(op:Replacement,stage:Peer){
    if(!stage.sessionId){
      try{
        await this.ports.lifecycle.reconcileUnregisteredCreation(stage,'continue',()=>{
          if(this.store.setting(stageKey(stage.id))!==op.id||this.store.cooperationFor(stage.id))throw changed();
        });
      }catch{return;}
      stage=this.store.peer(stage.id);
      if(!stage.sessionId){

        if(stage.state==='offline')this.store.transaction(()=>{
          this.store.deleteSetting(stageKey(stage.id));
          this.fail(op,'launch');
        });
        return;
      }
    }
    this.save(op,{phase:'checking',stageSession:stage.sessionId});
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
    const matches=agents.filter(agent=>agent.sessionId===peer.sessionId);
    return matches.length===1&&matches[0].kind==='background'&&matches[0].id===proof?.handle&&
      matches[0].pid===ep.pid&&matches[0].status==='idle';
  }

  private async advance(op:Replacement){
    if(op.phase==='retiring'||op.phase==='discarding'){this.finish(op);return;}
    let stage=this.store.peer(op.stage!);
    if(op.phase==='approved'){await this.launch(op,stage);return;}
    if(op.phase==='submitted'){await this.reconcile(op,stage);return;}
    const abort=(failure:NonNullable<Replacement['failure']>)=>this.store.transaction(()=>this.retire(op,failure));
    const old=this.current(op);
    if(!old||stage.sessionId!==op.stageSession||stage.sessionId===op.session||!this.ports.enabled(stage.id)||
      this.store.setting(stageKey(stage.id))!==op.id||this.store.cooperationFor(stage.id))return abort('changed');
    if(op.readyAt&&Date.now()-op.readyAt>=waitLimit)return abort('busy');
    if(!this.store.endpoint(stage.id)&&stage.sessionId){
      try{
        const registration=await this.ports.adapter.discover(stage.sessionId,stage.id);
        if(registration?.sessionId===stage.sessionId&&this.store.peer(stage.id).sessionId===stage.sessionId)
          stage=this.store.adopt(stage.id,registration);
      }catch{return abort('inbox');}
    }
    const ep=currentMemberEndpoint(this.store,stage),generation=this.generation(stage,ep);
    if(!ep||!generation||ep.roomCapability!==1||stage.state!=='ready'||op.stageGeneration&&op.stageGeneration!==generation)
      return abort('inbox');
    if(op.phase==='checking'){

      try{await this.ports.lifecycle.verifyOwnedClaudeLaunch(stage.id,false);}
      catch{return abort('permission');}
    }
    const policyMatches=()=>{
      const policy=this.store.setting<{sessionId:string|null;inboundAccept:boolean}>('ownedClaudePolicy:'+stage.id);
      return !!policy&&policy.sessionId===op.stageSession&&policy.inboundAccept===(op.permission==='prompting');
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
    if(!endpoint||!this.idle(op,old,endpoint)||this.ports.occupied(stage))return;
    try{
      const agents=await this.ports.adapter.list(old.sessionId!,endpoint.configHome,3000);
      const staged=sameDirectory(endpoint.configHome!,ep.configHome!)?agents:await this.ports.adapter.list(stage.sessionId!,ep.configHome,3000);
      if(!this.nativeIdle(old,endpoint,agents)||!this.nativeIdle(stage,ep,staged))return;
    }catch{return;}

    this.store.transaction(()=>{
      const previous=this.current(op),fresh=this.store.peer(stage.id),route=currentMemberEndpoint(this.store,fresh);
      if(!previous||fresh.sessionId!==op.stageSession||fresh.state!=='ready'||route?.roomCapability!==1||
        this.generation(fresh,route)!==op.stageGeneration||!policyMatches()||!this.ports.lifecycle.ownedClaudeLaunchReady(fresh)||
        !this.ports.enabled(fresh.id)||this.store.setting(stageKey(stage.id))!==op.id||
        route.nativePermission?.mode!==ep.nativePermission?.mode||route.nativeDecision?.bash!==ep.nativeDecision?.bash||
        route.nativeInbound?.policy!==ep.nativeInbound?.policy||route.nativeProfile?.model!==ep.nativeProfile?.model||
        route.nativeProfile&&ep.nativeProfile&&nativeProfileEffort(route.nativeProfile)!==nativeProfileEffort(ep.nativeProfile))
        return this.retire(op,'changed');
      if(Date.now()-op.readyAt!>=waitLimit)return this.retire(op,'busy');
      if(!this.idle(op,previous,currentMemberEndpoint(this.store,previous)!)||this.ports.occupied(fresh))return;
      if(!this.verifyProfile(fresh,route,op.profile))return this.retire(op,'profile');
      this.store.deleteSetting(stageKey(stage.id));
      this.ports.swap(op.room,op.revision,op.old,stage.id);
      this.retire(op);
    });
  }
}
