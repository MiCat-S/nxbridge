import {physicalHold,revokeResumes} from '../../storage/claude-resume-state.js';
import {randomUUID} from 'node:crypto';
import type {Store} from '../../storage/store.js';
import type {Endpoint,ModelProfile,Peer} from '../../types.js';
import type {StatusProblem} from '../../integration/room-copy.js';
import {QUIET_MS} from '../../shared/status-visibility.js';
import {BridgeError} from '../../shared/errors.js';
import {ownedCreationWasAbsent} from '../../hosts/owned-launch-policy.js';
import {memberEnabled} from '../member-control.js';
import {hostingRecord} from '../recovery/session-hosting.js';
import {preconditionRecheckAt} from '../recovery/managed-recovery.js';
import {recoveredTranscript} from '../recovery/takeover-transcript.js';
import type {HistoryAvailability} from '../recovery/unavailable-history.js';
import {recordSessionHistory,roomHistoryRecorded,sessionHistoryNeedsVerification,sessionHistoryState,
  sessionHistoryStillMissing,type HistoryDiscovery,type SessionHistoryPatrol,type SessionHistoryState} from '../recovery/session-history.js';
import type {PartnerProfiles} from '../profiles/partner-profile.js';
import {deletionBoundary,deletionCustody,deletionCustodyKey,deletionEndpoint,deletionKey,deletionRoute,deletionSource,
  deletionStage,deletionStageKey,roomDeletionHeld,stageReleasable,stageTransferred,type DeletionStage,type RoomDeletion} from './deleted-session-state.js';

export interface RoomDeletionPorts {
  enabled:(id:string)=>boolean;
  blocked:(peer:Peer)=>boolean;
  occupied:(peer:Peer)=>boolean;
  investigation:(peer:Peer)=>boolean;
  profile:Pick<PartnerProfiles,'set'|'intent'>;
  prepare:(peer:Peer,options:{permission:Peer['permission'];authorize:()=>void;beforeSubmit:()=>Promise<void>;beforeCreate:(scope?:{runtimeId:string})=>void;accept:(session:string)=>void})=>Promise<unknown>;
  reconcile:(peer:Peer,authorize:()=>void)=>Promise<void>;
  verify:(stage:DeletionStage,authorize:()=>void)=>Promise<'verified'|'waiting'|'invalid'|'transferred'>;
  valid:(stage:DeletionStage)=>boolean;
  retire:(id:string)=>void;
  retiring:(id:string)=>boolean;
  swap:(room:string,revision:number,previous:string,next:string)=>void;
  notify:(id:string,key:string,text:string,subject:string)=>void;
}
type Holder=(peer:Peer)=>Promise<'alive'|'dead'|'unknown'>;
type Verify=(peer:Peer,endpoint:Endpoint,fresh?:boolean)=>Promise<SessionHistoryState|'deferred'>;
interface HistorySearch extends HistoryDiscovery {op:RoomDeletion;nextAt?:number;current?:()=>boolean}
const changed=()=>new BridgeError('session_changed','删除恢复期间房间、原生代次或启动预约已改变。');
const eligible=(peer:Peer)=>!!peer.sessionId&&['root','fork'].includes(peer.kind)&&['claude','codex'].includes(peer.host);


export class RoomDeletedSessions {
  private evidence=new Map<string,'event'|'missing'>();
  private searches=new Map<string,HistorySearch>();
  constructor(private store:Store,private ports:RoomDeletionPorts,private holder:Holder,private availability?:HistoryAvailability){
    for(const key of store.settingKeys('roomDeletion'))store.faults.sync('room_deletion_restart:'+key,()=>{
      const op=store.setting<RoomDeletion>(key);
      if(op?.phase==='launching')store.setSetting(key,{...op,phase:'unknown'});
    });
  }

  held(id:string){return roomDeletionHeld(this.store,id);}

  authorizedDeletion(id:string){
    const op=this.read(id);
    return !!op&&(this.evidence.has(op.id)||op.phase!=='pending'||!!op.stage);
  }

  private forgetSearch(id:string,search=this.searches.get(id)){
    search?.paused?.compressed?.close();
    if(this.searches.get(id)===search)this.searches.delete(id);
  }

  private read(id:string){return this.store.setting<RoomDeletion>(deletionKey(id));}
  private same(op:RoomDeletion){
    const current=this.read(op.old);
    return current?.id===op.id&&current.phase===op.phase&&current.stage===op.stage;
  }
  private save(op:RoomDeletion,patch:Partial<RoomDeletion>){
    if(!this.same(op))throw changed();
    Object.assign(op,patch);
    this.store.setSetting(deletionKey(op.old),op);
  }

  private start(peer:Peer,ep:Endpoint){
    const {store}=this,member=store.cooperationFor(peer.id);
    if(member?.kind!=='room'||member.paused||!member.membershipId||!eligible(peer)||!this.ports.enabled(peer.id))return;
    const room=store.rooms.room(member.id),current=store.peer(peer.id),endpoint=deletionEndpoint(store,peer.id);
    if(!room||room.archived||current.sessionId!==peer.sessionId||current.host!==peer.host||current.owner!==peer.owner||
      !endpoint||ep.peerId!==peer.id||deletionRoute(endpoint)!==deletionRoute(ep)||store.bindings.current(peer.id)?.transitioning)return;
    if(peer.host==='claude'){
      store.transaction(()=>revokeResumes(store,current,true));
      if(physicalHold(store,current))return;
    }
    const saved=this.read(peer.id);
    if(saved){
      if(deletionSource(store,saved)&&saved.revision===room.revision)return saved;
      this.cancel(saved);
    }
    const op:RoomDeletion={id:randomUUID(),old:peer.id,session:peer.sessionId!,owner:peer.owner,host:peer.host,route:deletionRoute(ep),
      room:member.id,membership:member.membershipId,revision:room.revision,boundary:deletionBoundary(store,peer.id),since:Date.now(),attempts:0,phase:'pending'};
    store.setSetting(deletionKey(peer.id),op);
    return op;
  }

  deleted(peer:Peer,ep:Endpoint){
    const op=this.start(peer,ep);
    if(op){this.forgetSearch(peer.id);this.evidence.set(op.id,'event');}
  }

  investigate(peer:Peer,ep:Endpoint){
    if(!roomHistoryRecorded(this.store,peer,ep)&&!this.ports.investigation(peer))return;
    const op=this.start(peer,ep);
    if(op&&roomHistoryRecorded(this.store,peer,ep)&&sessionHistoryStillMissing(this.store,peer,ep))
      this.evidence.set(op.id,'missing');
    return op;
  }

  observe(peer:Peer,ep:Endpoint){
    const stage=deletionStage(this.store,peer.id);
    if(stage&&peer.sessionId)this.register(stage);
    const custody=deletionCustody(this.store,peer.id);
    if(custody&&!custody.session&&peer.sessionId&&!stageTransferred(this.store,custody))
      this.store.setSetting(deletionCustodyKey(peer.id),{...custody,session:peer.sessionId,boundary:deletionBoundary(this.store,peer.id),route:deletionRoute(ep)});
    const op=this.read(peer.id);
    if(op&&deletionSource(this.store,op)&&sessionHistoryState(this.store,peer,ep)==='present')this.cancel(op);
  }

  rosterChanged(roomId:string){
    const {store}=this,room=store.rooms.room(roomId);
    if(room?.kind==='room'&&!room.archived&&!room.paused)for(const member of store.rooms.members(roomId)){
      const peer=store.peer(member.peerId),ep=store.endpoint(member.peerId);
      if(ep&&eligible(peer)&&this.ports.enabled(peer.id)&&!roomHistoryRecorded(store,peer,ep))
        recordSessionHistory(store,peer,ep);
    }
    for(const key of store.settingKeys('roomDeletion'))store.faults.sync('room_deletion_roster:'+key,()=>{
      const op=store.setting<RoomDeletion>(key);
      if(!op||op.room!==roomId)return;
      if(!room||!deletionSource(store,op))this.cancel(op);
      else if(room.revision!==op.revision){
        if(op.revision+1===room.revision&&(room.paused||op.paused)){
          this.save(op,{revision:room.revision,paused:room.paused||undefined});
        }else this.cancel(op);
      }
    });
  }

  work(peer:Peer,membership?:string){
    const {store}=this;
    const group=store.cooperationFor(peer.id);
    if(!group)return false;
    const seat=membership??group.membershipId;
    if(seat?store.rooms.hasReplacementWork(seat):store.pairPendingCount(group.id)>0||store.cooperationMembers(group.id).some(id=>store.expectedReplyFacts(group.id,id).length>0))return true;
    try{if(this.ports.occupied(peer))return true;}
    catch(error){

      if(membership||!(error instanceof BridgeError&&error.code==='ambiguous_endpoint'))throw error;
    }
    return (membership?store.questions(true):store.pendingQuestionsInRoom(group.id,true)).some(q=>q.from===peer.id||q.to===peer.id)||
      store.peers(child=>child.kind==='subagent'&&['busy','starting','needsHuman','unknown'].includes(child.state)&&
        (child.rootPeerId===peer.id||!!peer.sessionId&&child.host===peer.host&&child.parentId===peer.sessionId)).length>0;
  }

  private owner(peer:Peer){
    return peer.owner==='nxbridge'&&!this.store.setting('takeover:'+peer.id)&&!hostingRecord(this.store,peer)?.released;
  }

  private settings(peer:Peer){
    const intent=this.ports.profile.intent(peer),policy=this.store.setting<{sessionId:string;inboundAccept:boolean}>('ownedClaudePolicy:'+peer.id);
    const active=intent?.status==='applied'&&intent.sessionId===peer.sessionId?intent.resolved??intent.requested:undefined;
    const profile:ModelProfile={model:peer.model??active?.model,effort:peer.effort??active?.effort,
      ...(peer.host==='codex'?{serviceTier:peer.serviceTier??active?.serviceTier}: {})};
    const permission=peer.host==='claude'&&policy?.sessionId===peer.sessionId?(policy.inboundAccept?'prompting':'bypass'):peer.permission;
    return {profile,permission};
  }

  private authorized(op:RoomDeletion,stage?:DeletionStage){
    const {store}=this,source=deletionSource(store,op);
    if(!source||!this.same(op)||source.current.paused||store.rooms.room(op.room)?.revision!==op.revision)return false;
    const {peer,endpoint}=source;
    if(!this.owner(peer)||!this.ports.enabled(peer.id)||!memberEnabled(store,peer)||this.ports.blocked(peer)||
      ['paused','needsHuman','starting','busy'].includes(peer.state)||this.work(peer,op.membership))return false;
    const evidence=this.evidence.get(op.id);
    if(!evidence||(evidence==='event'?sessionHistoryState(store,peer,endpoint)==='present':
      !roomHistoryRecorded(store,peer,endpoint)||!sessionHistoryStillMissing(store,peer,endpoint)))return false;
    if(!stage)return true;
    const {profile,permission}=this.settings(peer);
    return stage.cwd===peer.cwd&&stage.name===peer.name&&permission===stage.permission&&
      JSON.stringify(profile)===JSON.stringify(stage.profile);
  }

  private cancel(op:RoomDeletion,failed=false){
    this.store.transaction(()=>{
      if(!this.same(op))return;
      this.forgetSearch(op.old);
      const stage=op.stage&&deletionStage(this.store,op.stage);
      if(stage&&stage.id===op.id){
        if(stage.runtimeId&&!stageTransferred(this.store,stage)){
          this.store.setSetting(deletionCustodyKey(stage.target),stage);
        }else if(!stage.runtimeId&&this.store.getPeer(stage.target)?.owner==='nxbridge')this.store.updatePeer(stage.target,{state:'offline'});
        this.store.deleteSetting(deletionStageKey(stage.target));
      }
      if(failed){this.save(op,{phase:'failed',stage:undefined});return;}
      this.store.deleteSetting(deletionKey(op.old));
      this.evidence.delete(op.id);
    });
  }

  private transferred(op:RoomDeletion){
    this.store.transaction(()=>{
      if(!this.same(op))return;
      if(op.stage&&deletionStage(this.store,op.stage)?.id===op.id)this.store.deleteSetting(deletionStageKey(op.stage));
      this.save(op,{stage:undefined,phase:'transferred'});
    });
  }

  private absent(op:RoomDeletion,stage:DeletionStage){
    const {store}=this;
    store.transaction(()=>{
      if(!this.same(op)||deletionStage(store,stage.target)?.id!==op.id||store.peer(stage.target).sessionId||stageTransferred(store,stage))return;
      store.deleteSetting(deletionStageKey(stage.target));
      store.updatePeer(stage.target,{state:'offline'});
      const id=randomUUID(),previous=op.id;
      this.save(op,{stage:undefined,id,phase:op.attempts>=2?'failed':'pending'});
      const evidence=this.evidence.get(previous);
      if(evidence)this.evidence.set(id,evidence);
      this.evidence.delete(previous);
    });
  }

  private register(stage:DeletionStage){
    const {store}=this,op=this.read(stage.old),peer=store.getPeer(stage.target);
    if(!op||op.id!==stage.id||op.stage!==stage.target||!peer?.sessionId||!stage.runtimeId||deletionStage(store,stage.target)?.id!==op.id)return;
    if(stageTransferred(store,stage)){this.transferred(op);return;}
    if(peer.sessionId===op.session||peer.kind!=='root'){this.cancel(op,true);return;}
    const endpoint=store.endpoint(stage.target);
    store.transaction(()=>{
      if(!stage.session||!stage.route&&endpoint){
        stage={...stage,session:peer.sessionId!,boundary:deletionBoundary(store,peer.id),route:endpoint&&deletionRoute(endpoint)};
        store.setSetting(deletionStageKey(stage.target),stage);
      }
      if(op.phase!=='binding')this.save(op,{phase:'binding'});
    });
  }

  private async launch(op:RoomDeletion,source:Peer){
    const {store}=this;
    if(!this.authorized(op))return;
    const stage=store.transaction(()=>{
      const peer=store.placeholder(source.host,source.cwd,source.name);
      const record:DeletionStage={id:op.id,old:op.old,original:op.session,target:peer.id,host:peer.host,since:op.since,
        name:peer.name,cwd:peer.cwd,...this.settings(source)};
      this.ports.profile.set(peer,record.profile);
      store.setSetting(deletionStageKey(peer.id),record);
      this.save(op,{stage:peer.id,attempts:op.attempts+1});
      return record;
    });
    const id=stage.target;
    const authorize=()=>{
      const saved=deletionStage(store,id),target=store.getPeer(id);
      if(!saved||saved.id!==op.id||!target||!this.ports.enabled(id)||stageTransferred(store,saved)||
        !this.same(op)||op.phase==='pending'&&!this.authorized(op,stage))throw changed();
    };
    const beforeSubmit=async()=>{
      authorize();
      if(await this.holder(store.peer(source.id))!=='dead')throw changed();
    };
    const beforeCreate=(scope?:{runtimeId:string})=>store.transaction(()=>{
      authorize();
      if(!scope?.runtimeId||op.phase!=='pending'||store.peer(id).sessionId)throw changed();
      stage.runtimeId=scope.runtimeId;
      stage.reservation=store.setting<{reservation:string}>('ownedClaudePolicy:'+id)?.reservation;
      store.setSetting(deletionStageKey(id),stage);
      this.save(op,{phase:'launching'});
    });
    const accept=(session:string)=>{
      authorize();
      if(!session||session===op.session||!stage.runtimeId||store.peer(id).sessionId&&store.peer(id).sessionId!==session||
        store.peersForSession(stage.host,session).some(p=>p.id!==id&&!!store.cooperationFor(p.id)))throw changed();
    };
    try{
      await this.ports.prepare(store.peer(id),{permission:stage.permission,authorize,beforeSubmit,beforeCreate,accept});
    }catch(error){
      if(this.same(op)&&(!stage.runtimeId||ownedCreationWasAbsent(error))&&!store.getPeer(id)?.sessionId){
        this.absent(op,stage);return;
      }
    }
    this.register(stage);
  }

  private async install(op:RoomDeletion,stage:DeletionStage){
    const {store}=this;
    const authorize=()=>{
      const saved=deletionStage(store,stage.target);
      if(!saved||saved.id!==op.id||saved.session!==stage.session||saved.route!==stage.route||
        stageTransferred(store,stage)||!this.ports.enabled(stage.target)||!this.authorized(op,stage))throw changed();
    };
    authorize();
    const result=await this.ports.verify(stage,authorize);
    if(!this.same(op))return;
    if(result==='transferred'||stageTransferred(store,stage)){this.transferred(op);return;}
    if(result==='waiting')return;
    if(result==='invalid'){this.cancel(op,true);return;}
    const source=deletionSource(store,op);
    if(!source||await this.holder(source.peer)!=='dead')return;
    store.transaction(()=>{
      authorize();
      if(!this.ports.valid(stage))return;
      const target=store.peer(stage.target);
      if(this.ports.occupied(target)||target.state!=='ready')return;
      store.deleteSetting(deletionKey(op.old));
      store.deleteSetting(deletionStageKey(target.id));
      store.updatePeer(target.id,{name:stage.name});
      this.ports.swap(op.room,op.revision,op.old,target.id);
      const membership=store.rooms.membership(op.room,target.id)!;
      const reset='nxbridge room member facts changed '+JSON.stringify({member_id:target.id,previous_member_id:op.old,
        name:stage.name,context_reset:true,reason:'session_deleted'})+' Fresh session. No prior context or replay. Re-brief the new member as needed.';
      for(const member of store.rooms.members(op.room))this.ports.notify(member.peerId,'member-reset:'+membership.id+':'+op.id,reset,target.id);
      store.event('room.session.replaced',{roomId:op.room,previous:op.old,memberId:target.id,membership:membership.id,operation:op.id});
      this.ports.retire(op.old);
    });
    if(!this.read(op.old))this.evidence.delete(op.id);
  }

  private async reconcile(stage:DeletionStage,detached:boolean){
    const {store}=this;
    const guard=()=>{
      const saved=detached?deletionCustody(store,stage.target):deletionStage(store,stage.target);
      if(saved?.id!==stage.id||saved.runtimeId!==stage.runtimeId||stageTransferred(store,stage))throw changed();
    };
    guard();
    const peer=store.getPeer(stage.target);
    if(!peer)return;
    if(!peer.sessionId){
      await this.ports.reconcile(peer,guard);
      guard();
      const current=store.peer(stage.target);
      if(!current.sessionId){
        if(current.state==='offline'&&!store.activeEndpoints(current.id).length){
          if(detached)store.deleteSetting(deletionCustodyKey(stage.target));
          else{
            const op=this.read(stage.old);
            if(op?.id===stage.id)this.absent(op,stage);
          }
        }
        return;
      }
    }
    if(!detached){this.register(stage);return;}
    const session=store.peer(stage.target).sessionId!,endpoint=store.endpoint(stage.target);
    store.setSetting(deletionCustodyKey(stage.target),{...stage,session,boundary:deletionBoundary(store,stage.target),route:endpoint&&deletionRoute(endpoint)});
  }

  private async release(id:string){
    const {store}=this,stage=deletionCustody(store,id);
    if(!stage||stage.target!==id)return;
    if(stageTransferred(store,stage)||stage.receipt&&store.getPeer(id)?.state==='offline'&&!store.activeEndpoints(id).length){
      store.deleteSetting(deletionCustodyKey(id));return;
    }
    if(this.ports.retiring(id)||stage.receipt||!store.getPeer(id))return;
    if(!stage.session)await this.reconcile(stage,true);
    const current=deletionCustody(store,id);
    if(current?.id===stage.id&&stageReleasable(store,current))this.ports.retire(id);
  }


  private async search(op:RoomDeletion,peer:Peer,endpoint:Endpoint,reads?:SessionHistoryPatrol['reads']){
    const {store}=this,id=op.old,prior=this.searches.get(id);
    const search:HistorySearch=prior?.op.id===op.id?prior:{op};
    if(search.nextAt&&search.nextAt>Date.now())return;
    const pending=()=>{
      const source=deletionSource(store,op);
      return source&&this.same(op)&&!this.evidence.has(op.id)&&!source.current.paused&&
        store.rooms.room(op.room)?.revision===op.revision&&this.ports.enabled(id)&&!this.ports.blocked(source.peer)&&
        !roomHistoryRecorded(store,source.peer,source.endpoint);
    };
    if(await this.holder(peer)!=='dead'||!pending())return;
    search.resume=search.paused;search.paused=undefined;
    const current=await recoveredTranscript(store,peer,endpoint,search,reads);
    if(!search.paused)search.resume?.compressed?.close();
    search.resume=undefined;
    if(!current){
      if(search.paused&&!pending()){this.forgetSearch(id,search);return;}

      if(!search.paused){
        const code=peer.launchFailure?.code??'session_not_found';
        search.nextAt=preconditionRecheckAt(code,search.nextAt?code:undefined,search.nextAt??0,Date.now());
      }
      this.searches.set(id,search);
      return;
    }

    if(await this.holder(peer)!=='dead'||!pending()||!current())return;
    this.cancel(op);
    this.searches.set(id,{op,current});
  }

  private async check(id:string,verify:Verify,reads?:SessionHistoryPatrol['reads'],fresh=false){
    const {store}=this;
    let op=this.read(id);
    if(op&&!deletionSource(store,op)){this.cancel(op);op=undefined;}
    const peer=store.getPeer(id);
    if(peer?.host==='agy'){await this.availability?.review(peer,reads,fresh);return;}
    if(!peer||!eligible(peer)||!this.ports.enabled(id))return;
    const member=store.cooperationFor(id);
    if(member?.kind!=='room'||member.paused)return;
    if(op&&store.rooms.room(member.id)?.revision!==op.revision){this.cancel(op);op=undefined;}
    const endpoint=deletionEndpoint(store,id);
    if(!endpoint)return;
    const recorded=roomHistoryRecorded(store,peer,endpoint);
    if(!op){
      const investigating=this.ports.investigation(peer);
      if(!investigating||recorded)this.forgetSearch(id);
      if(!investigating&&!(recorded&&sessionHistoryNeedsVerification(store,peer,endpoint))){
        if(!recorded)await this.availability?.review(peer,reads,fresh);
        return;
      }

      if(!recorded&&this.ports.blocked(peer)){

        this.availability?.view(peer);
        return;
      }

      const found=this.searches.get(id);
      if(found?.current&&deletionSource(store,found.op)&&store.rooms.room(member.id)?.revision===found.op.revision&&
        !this.availability?.held(id)&&found.current())return;
      this.forgetSearch(id);
      op=this.investigate(peer,endpoint);
      if(!op)return;
    }
    let stage=op.stage?deletionStage(store,op.stage):undefined;
    if(stage&&stage.id===op.id){
      if(stageTransferred(store,stage)){this.transferred(op);return;}
      if(op.phase==='pending'){

        if(!stage.runtimeId)this.absent(op,stage);
        return;
      }
      if(store.getPeer(stage.target)?.sessionId){
        this.register(stage);
        stage=deletionStage(store,stage.target);
        op=this.read(id);
        if(!op)return;
      }
    }
    if(sessionHistoryState(store,peer,endpoint)==='present'){this.cancel(op);return;}
    if(op.phase==='transferred'||op.phase==='failed')return;
    if(op.phase==='launching'&&Date.now()-op.since>=QUIET_MS)this.save(op,{phase:'unknown'});
    if(!recorded&&!this.evidence.has(op.id)){
      if(op.phase==='pending'&&!op.stage){
        const sample=await this.availability?.review(peer,reads,fresh);
        if(!sample)await this.search(op,peer,endpoint,reads);
        else if(sample.current&&this.same(op)&&!this.evidence.has(op.id)&&deletionSource(store,op)&&
          store.rooms.room(op.room)?.revision===op.revision&&!this.ports.blocked(peer)&&sample.current()){
          this.cancel(op);
          this.searches.set(id,{op,current:sample.current});
        }
      }
      return;
    }
    if(await this.holder(peer)!=='dead'||!this.same(op)||!deletionSource(store,op))return;
    if(recorded){
      const history=await verify(peer,endpoint);
      if(!this.same(op)||!deletionSource(store,op))return;
      if(history==='present'){this.cancel(op);return;}
      if(history==='missing')this.evidence.set(op.id,'missing');
      else if(this.evidence.get(op.id)!=='event'){this.evidence.delete(op.id);return;}
    }
    if(!this.authorized(op,stage))return;
    if(!stage){
      if(op.phase!=='pending'||op.stage)return;
      const reserved=store.settingKeys('roomDeletionCustody').some(key=>{
        const saved=store.setting<DeletionStage>(key);
        return saved?.old===id&&saved.original===peer.sessionId;
      });
      if(!reserved)await this.launch(op,store.peer(id));
    }else if(op.phase==='binding')await this.install(op,stage);
    else if(stage.runtimeId)await this.reconcile(stage,false);
  }

  async sweep(verify:Verify,reads?:SessionHistoryPatrol['reads'],fresh=false){
    const {store}=this;
    const ids=new Set([...store.activeGroupMembers(),...store.settingKeys('roomDeletion').map(k=>k.split(':')[1]!)]);
    for(const id of this.searches.keys())if(!ids.has(id))this.forgetSearch(id);
    await Promise.all([...ids].map(id=>store.faults.run('room_deletion:'+id,()=>this.check(id,verify,reads,fresh))));
    for(const key of store.settingKeys('roomDeletionCustody'))await store.faults.run('room_deletion_release:'+key,()=>this.release(key.split(':')[1]!));
  }

  status(roomId:string,now=Date.now()){
    return this.store.faults.map('room_deletion_status',this.store.settingKeys('roomDeletion'),k=>k,k=>{
      const op=this.store.setting<RoomDeletion>(k);
      if(!op||op.room!==roomId)return[];
      const source=deletionSource(this.store,op);
      if(!source||source.current.paused||!this.ports.enabled(op.old))return[];
      const {peer}=source,known=this.evidence.has(op.id),late=now-op.since>=QUIET_MS;
      const exit=op.phase==='transferred'||known&&(op.phase==='failed'||!this.owner(peer)||this.work(peer,op.membership)||late);
      const command='nxbridge room leave --room '+op.room+' --member '+op.old;
      const text=exit?{
        zh:'原生会话历史已删除，原消息和回复记录已保留。确认移除该成员时，运行 '+command+'。',
        en:'Native history was deleted. Existing deliveries and replies remain recorded. To remove this member on user request, run '+command+'.',
      }:late?{
        zh:'还没确认「'+peer.name+'」原会话的记录是否已删除，消息先留着，nxbridge 会继续核对。',
        en:'History loss unconfirmed for '+peer.name+'. Messages held while nxbridge checks again.',
      }:{zh:'正在核验原生历史，原消息仍保留在该成员名下。',en:'Checking native session history. Original deliveries retained.'};
      return [{member_id:op.old,code:'room_session_deleted',user:exit,since:op.since,quiet:!exit&&!late,...text}];
    }).flat();
  }

  retirements(now=Date.now()):StatusProblem[]{
    return this.store.faults.map('room_deletion_retirement',this.store.settingKeys('roomDeletionCustody'),k=>k,k=>{
      const stage=this.store.setting<DeletionStage>(k);
      if(!stage||stageTransferred(this.store,stage)||now-stage.since<QUIET_MS)return[];
      const command='nxbridge retire --member '+stage.target;
      return [{code:'room_deletion_retirement',owner:'auto' as const,member_id:stage.target,since:stage.since,
        zh:'替代会话未入房，仍在核实原生启动和退出情况。需要立即复核时，运行 '+command+'。',
        en:'Staged session did not join. For an immediate recheck, run '+command+'.'}];
    }).flat();
  }
}
