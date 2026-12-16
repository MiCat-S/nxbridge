import {randomUUID} from 'node:crypto';
import {z} from 'zod';
import type {Store} from '../../storage/store.js';
import type {Actor,Peer} from '../../types.js';
import type {RoomFormationPlan,RoomFormationProfiles} from '../../shared/room-formation.js';
import {BridgeError} from '../../shared/errors.js';
import {requireMemberEnabled} from '../member-control.js';
import {actorSchema,host,roomSendSchema,text} from '../requests/contracts.js';
import {requireExternalTerminal,terminalOriginSchema} from '../../hosts/user-origin.js';
import {RoomFormation,type RoomFormationActivationRecord,type RoomFormationPorts,type RoomFormationRequest} from './formation.js';
import type {RoomFormationHosts} from './formation-hosts.js';
import type {RoomSendRequest} from './coordinator.js';
import {roomMemberName} from './presentation.js';
import {currentMemberEndpoint} from './member-facts.js';

const profile=z.object({model:text.optional(),effort:z.union([text,z.number().finite()]).optional(),serviceTier:text.optional()});
const profiles=z.partialRecord(host,profile);
const actorInput=z.object({actor:actorSchema});
const planInput=actorInput.extend({plan_id:z.string().uuid()});
const versionedInput=planInput.extend({version:z.number().int().positive()});
const nativeProof={source:z.enum(['mod','mcp','terminal']).optional(),credential:z.unknown().optional(),terminal_origin:terminalOriginSchema.optional()};
const leaseInput=planInput.extend({lease_id:z.string().uuid(),...nativeProof});
type Prepared=RoomFormationPlan&{pending_plan?:true;pending_draft?:true};
interface Current {status:'formation_current';room_id:string;members:{member_id:string;host:Peer['host'];name:string}[]}

interface FormationServicePorts extends Omit<RoomFormationPorts,'policies'|'observe'|'reserve'|'committed'> {
  hosts:RoomFormationHosts;
  syncInventory(peer:Peer):Promise<void>;
  rosterChanged(memberIds:string[],activations:RoomFormationActivationRecord[]):void;
}


export class RoomFormationService {
  readonly formation:RoomFormation;
  private queuedWork?:Promise<void>;

  constructor(private store:Store,private ports:FormationServicePorts){
    this.formation=new RoomFormation(store,{
      ...ports,policies:(peer,context)=>ports.hosts.policies(peer,context),observe:input=>ports.hosts.observe(input),
      reserve:activation=>ports.hosts.reserve(activation),
      committed:(receipt,activations)=>{
        ports.rosterChanged(store.rooms.members(receipt.room_id).map(member=>member.peerId),activations);
        ports.hosts.committed(receipt,activations);
      },
    });
  }

  get pending():boolean{return !!this.queuedWork;}
  drain():Promise<void>|undefined{return this.queuedWork;}

  poll(canAdvance:()=>boolean):void{
    if(this.queuedWork)return;
    const work=this.store.faults.run('room_formation_queued',()=>this.formation.advance(canAdvance));
    this.queuedWork=work.then(()=>{},()=>{}).finally(()=>{this.queuedWork=undefined;});
  }

  private peer(actor:Actor):Peer{
    const peer=this.store.resolve(actor);
    if(!peer||actor.via||!['root','fork'].includes(peer.kind)||peer.owner!=='user'||peer.sessionId!==actor.sessionId||
      peer.host==='agy'&&!currentMemberEndpoint(this.store,peer)?.nativeSession?.interactive)
      throw new BridgeError('subagent_denied','组队需要可核验的当前用户主窗口。');
    requireMemberEnabled(this.store,peer);
    return peer;
  }

  async prepare(actor:Actor,request:RoomFormationRequest={},draftRequestKey?:string):Promise<Prepared|Current>{
    const replay=this.formation.replay(actor,request);
    if(replay)return request.draft?replay:this.finishAutomatic(actor,replay);
    const peer=this.peer(actor);
    const recoveryChoice=actor.binding&&this.ports.recoveryChoice?.(peer);
    this.ports.assertRelationship?.(peer,{kind:request.draft&&!recoveryChoice?'establish':'inspect'});
    const waiting=this.formation.waiting(actor);
    if(waiting){const {plan,...prior}=waiting;return{...plan,...prior};}
    await this.ports.syncInventory(peer);
    const current=this.peer(actor),room=this.store.rooms.roomFor(current.id),mode=request.mode??(room?'grow':'form');
    if(room&&mode==='grow'&&!this.formation.missingHosts(current,room).length){
      const members=this.store.rooms.members(room.id).map(member=>this.store.peer(member.peerId));
      return{status:'formation_current',room_id:room.id,members:members.map(member=>({member_id:member.id,host:member.host,name:roomMemberName(member)}))};
    }
    let plan:Prepared;
    try{plan=await this.formation.prepare(actor,request,draftRequestKey);}
    catch(error){
      if(!(error instanceof BridgeError)||error.code!=='formation_pending')throw error;
      const prior=error as BridgeError&{formation_plan:RoomFormationPlan;draft_pending:boolean;retained?:boolean};
      if(request.draft){
        if(!prior.retained)this.formation.checkPreviousDraft(actor,prior.formation_plan);
        return{...prior.formation_plan,pending_plan:true,...(prior.draft_pending?{pending_draft:true}:{})};
      }
      const refreshed=prior.retained?prior.formation_plan:await this.formation.refresh(actor,prior.formation_plan,request.requestedProfiles);
      plan={...refreshed,pending_plan:true,...(prior.draft_pending?{pending_draft:true}:{})};
    }
    return this.finishAutomatic(actor,plan);
  }

  private async finishAutomatic(actor:Actor,plan:Prepared):Promise<Prepared>{
    if(plan.status==='pending'&&!plan.reason_code&&!plan.slots.some(slot=>slot.mode==='choose'||slot.mode==='unavailable')){
      const result=actor.formationCapability===2?await this.formation.submit(actor,plan):await this.formation.commitAutomatic(actor,plan);
      plan='members' in result?{...plan,status:'committed',receipt:result}:{...plan,...result};
    }
    return plan;
  }

  async firstSend(input:RoomSendRequest,draftRequestKey?:string){
    const {actor,...draft}=input,peer=this.peer(actor);
    const recovery=actor.binding&&this.ports.recoveryChoice?.(peer);
    if(!recovery)await this.ports.hosts.observeAgyLaunches(peer);
    const plan=recovery?await this.prepare(actor,{mode:'form',draft},draftRequestKey):await this.formation.sendToNewMembers(input,draftRequestKey);
    if(plan.status==='formation_current')throw new BridgeError('formation_changed','当前窗口已经加入房间，请查看状态后发送。');
    return{status:'formation_required',plan,...(plan.status==='pending'?{member_id:peer.id}:{}),
      ...(plan.pending_plan?{pending_plan:true,reason_code:'formation_pending'}:{}),
      ...(plan.pending_draft?{pending_draft:true}:{})};
  }

  async dispatch(method:string,raw:unknown):Promise<unknown>{
    if(method==='room.formation.origin'){

      const input=z.object({member_id:text,terminal_origin:terminalOriginSchema}).parse(raw);
      await requireExternalTerminal(input.terminal_origin);
      const peer=this.store.peer(input.member_id),binding=this.store.bindings.current(peer.id),endpoint=this.store.endpoint(peer.id);
      if(!peer.sessionId||!endpoint?.active||endpoint.pendingContext||binding&&(!binding.active||binding.transitioning))
        throw new BridgeError('formation_changed','这个成员没有可核验的当前窗口。');
      const actor:Actor={host:peer.host,memberId:peer.id,sessionId:peer.sessionId,callId:randomUUID(),
        ...(binding?{binding:{key:binding.key,epoch:binding.epoch}}:{})};
      this.peer(actor);return actor;
    }
    if(method==='room.formation.prepare'){
      const input=actorInput.extend({mode:z.enum(['form','grow']).optional(),draft:roomSendSchema.omit({actor:true}).optional(),requested_profiles:profiles.optional()}).parse(raw);
      return this.prepare(input.actor,{mode:input.mode,draft:input.draft,requestedProfiles:input.requested_profiles});
    }
    if(method==='room.formation.get'){
      const input=planInput.parse(raw);return this.formation.inspect(input.actor,input.plan_id);
    }
    if(method==='room.formation.refresh'){
      const input=versionedInput.extend({requested_profiles:profiles.optional()}).parse(raw);
      await this.ports.syncInventory(this.peer(input.actor));
      const refreshed=await this.formation.refresh(input.actor,input,input.requested_profiles as RoomFormationProfiles|undefined);
      return this.finishAutomatic(input.actor,refreshed);
    }
    if(method==='room.formation.form'){
      const input=versionedInput.extend(nativeProof).parse(raw);
      return this.formation.claim(input.actor,input,input);
    }
    if(method==='room.formation.commit'){
      const input=versionedInput.extend({...nativeProof,lease_id:z.string().uuid(),selections:z.record(text,text)}).parse(raw);
      return input.actor.formationCapability===2?this.formation.submit(input.actor,input,input,input):this.formation.commit(input.actor,input,input);
    }
    if(method==='room.formation.cancel'){
      const input=leaseInput.extend({reopen:z.literal(true).optional()}).parse(raw);
      return this.formation.cancel(input.actor,input,input,input.reopen);
    }
    if(method==='room.formation.release'){
      const input=leaseInput.extend({unanswered:z.literal(true).optional()}).parse(raw);
      return this.formation.release(input.actor,input,input.unanswered);
    }
    throw new BridgeError('unknown_method','未知的组队操作。');
  }
}
