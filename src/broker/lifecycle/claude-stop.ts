import type {Actor,Peer} from '../../types.js';
import type {Store} from '../../storage/store.js';
import type {UserWindowOrigin} from '../../shared/native-user.js';
import type {CooperationMembership} from '../../shared/room-model.js';
import {BridgeError} from '../../shared/errors.js';
import {currentMemberStamp} from '../../storage/effect-scope.js';
import {compareWindowScope,currentWindowScope} from '../../process/window-scope.js';
import {nativeStopSubmitted,type ClaudeAdapter} from '../../hosts/claude/adapter.js';
import {currentUserMembership,sameUserOrigin} from '../rooms/native-user.js';
import {currentRecoveryScope,managedRecoveryKey,recoveryAttemptUnsettled,recoveryUserStep,type ManagedIncident} from '../recovery/managed-recovery.js';

export type ConfirmClaudeStop=(caller:Peer,peer:Peer,minutes:number,source:Actor|UserWindowOrigin,signal:AbortSignal,
  settle:(approved:boolean,reason?:'changed'|'expired'|'paused')=>void,deadline?:number)=>{request_id:string;origin:UserWindowOrigin;expiresAt:number};

interface Controls {
  confirm:ConfirmClaudeStop;
  authorized(peer:Peer,room:CooperationMembership,callerId:string):boolean;
  paused():boolean;
  busy(id:string):boolean;
  reserve(id:string):()=>void;
  background(id:string,check:()=>Promise<void>):void;
  clearDelay(id:string):void;
}
interface Watch {
  requestId?:string;
  answered?:true;
  patrol():void;
  close?():void;
}
type Request=NonNullable<ManagedIncident['claudeStopRequest']>;
type Result=Exclude<ManagedIncident['claudeStop'],'asked'|undefined>;
type Offer=NonNullable<ReturnType<ClaudeAdapter['restartStopOffer']>>;
const changed=()=>new BridgeError('incident_changed','原会话、后台归属或恢复进度已经变化，未停止。');
const expired=(deadline=0)=>!Number.isFinite(deadline)||Date.now()>=deadline;
export const claudeStalled=(value:ManagedIncident)=>value.host==='claude'&&value.state==='blocked'&&
  value.preconditionCode==='claude_native_recovery_waiting'&&!value.launchPark&&!recoveryAttemptUnsettled(value);


export class ClaudeStopQuestions {
  private forms=new Map<string,Watch>();
  constructor(private store:Store,private home:string,private adapter:ClaudeAdapter,private controls:Controls){}

  private read(id:string){return this.store.setting<ManagedIncident>(managedRecoveryKey(id));}

  live(value:ManagedIncident):boolean{
    const form=this.forms.get(value.peerId),request=value.claudeStopRequest;
    return value.claudeStop==='asked'&&!!request&&form?.requestId===request.requestId&&!form.answered&&
      !expired(value.claudeStopExpiresAt)&&!!currentUserMembership(this.store,request.origin,value.pairId);
  }
  private submission(value:ManagedIncident):'submitted'|'changed'|undefined{
    try{if(nativeStopSubmitted(this.home,value.peerId,value.sessionId,value.id))return 'submitted';}
    catch(error){
      this.store.event('claude.stop.unconfirmed',{peerId:value.peerId,code:(error as BridgeError).code});
      return 'changed';
    }
  }
  private scope(value:ManagedIncident,callerId:string){
    const {store}=this,peer=store.getPeer(value.peerId),caller=store.getPeer(callerId);
    const room=store.cooperationFor(value.peerId),sender=store.cooperationFor(callerId);
    if(peer?.host!=='claude'||!caller?.sessionId||peer.owner!=='nxbridge'||peer.sessionId!==value.sessionId||!room||!sender||room.id!==sender.id||
      !currentRecoveryScope(value,room)||!this.controls.authorized(peer,room,callerId))return;
    const stamp=(p:Peer,membership:CooperationMembership)=>{
      const binding=store.bindings.current(p.id);
      return binding?.transitioning?null:currentMemberStamp(store,p,membership,binding);
    };
    const source=stamp(caller,sender),target=stamp(peer,room);
    if(source&&target)return JSON.stringify([caller.host,caller.kind,caller.owner,source,peer.kind,target,value.attempts.at(-1)?.id,
      room.kind==='room'?store.rooms.room(room.id)?.revision:undefined]);
  }
  private close(id:string){
    const watch=this.forms.get(id);
    this.forms.delete(id);
    watch?.close?.();
  }
  private finish(value:ManagedIncident,phase:Result){
    value.claudeStop=phase;value.claudeStopUsed=true;
    delete value.claudeStopRequest;delete value.claudeStopRetryUntil;
    if(phase==='submitted'){value.nextAt=0;value.claudeWaitSince=Date.now();}
    this.store.setSetting(managedRecoveryKey(value.peerId),value);
    this.close(value.peerId);
  }
  private revoked(id:string,request?:Request){
    const boot=compareWindowScope(request?.boot,currentWindowScope());
    return boot!=='same'&&boot!=='unknown'||this.adapter.restartStopChanged(id,request?.revision);
  }

  private review(value:ManagedIncident,request:Request):'expired'|'changed'|'wait'|{caller:Peer;offer:Offer}{
    if(expired(value.claudeStopExpiresAt??value.claudeStopRetryUntil))return 'expired';
    const caller=this.store.getPeer(request.callerId);
    const membership=currentUserMembership(this.store,request.origin,value.pairId);
    if(!caller||!claudeStalled(value)||!membership||membership!==request.origin.membershipId&&membership!==value.pairId||
      request.scope!==this.scope(value,caller.id)||this.revoked(value.peerId,request))return 'changed';
    const offer=this.adapter.restartStopOffer(value.peerId);
    if(!offer)return 'wait';
    return offer.evidence_revision===request.revision?{caller,offer}:'changed';
  }

  restart(id:string){
    const value=this.read(id);
    if(!value||value.detached||value.state==='closed'||value.claudeStop&&value.claudeStop!=='asked')return;
    const request=value.claudeStopRequest,asked=value.claudeStop==='asked';
    if(!asked&&!request&&value.claudeStopRetryUntil===undefined)return;
    if(request&&this.forms.get(id)?.requestId===request.requestId)return;

    const phase=this.submission(value);
    if(phase==='submitted')return this.finish(value,phase);
    const deadline=asked?value.claudeStopExpiresAt:value.claudeStopRetryUntil;
    if(request?.repeated||expired(deadline))return this.finish(value,'expired');
    if(phase||!claudeStalled(value)||this.revoked(id,request))return this.finish(value,'changed');

    if(!request?.requestId||!request.origin?.peerId||!request.origin.sessionId||!request.origin.endpointEpoch||
      !request.callerId||!request.scope||!request.revision){
      if(asked?value.claudeStopUsed:request)return this.finish(value,'changed');
      delete value.claudeStopRequest;
    }
    if(asked){
      delete value.claudeStop;delete value.claudeStopExpiresAt;
      value.claudeStopUsed=true;value.claudeStopRetryUntil=deadline;
      this.store.setSetting(managedRecoveryKey(id),value);
    }
    this.forms.set(id,{patrol:()=>{
      const current=this.read(id);
      if(!current||current.id!==value.id||current.claudeStopRetryUntil===undefined){this.close(id);return;}
      if(expired(current.claudeStopRetryUntil)){this.finish(current,'expired');return;}
      if(current.claudeStopRequest){
        const result=this.review(current,current.claudeStopRequest);
        if(result==='changed'||result==='expired')this.finish(current,result);
      }else if(!claudeStalled(current)||this.revoked(id))this.finish(current,'changed');
    }});
  }

  offer(value:ManagedIncident){
    if(claudeStalled(value)&&!value.claudeStop&&!value.claudeStopRequest&&
      (!value.claudeStopUsed||!expired(value.claudeStopRetryUntil)))return this.adapter.restartStopOffer(value.peerId);
  }

  reoffer(peer:Peer,incident:ManagedIncident){
    if(!incident.claudeStopRequest||this.controls.paused())return;
    const value=this.read(peer.id),request=value?.claudeStopRequest;
    if(!value||value.id!==incident.id||!request||request.requestId!==incident.claudeStopRequest.requestId)return;
    if(value.claudeStop==='asked'){
      const watch=this.forms.get(peer.id);
      if(watch?.requestId===request.requestId)watch.patrol();
      return;
    }
    if(value.claudeStop)return;
    const result=this.review(value,request);
    if(result==='wait')return;
    if(typeof result==='string')return this.finish(value,result);
    try{this.present(peer,value,result.offer,result.caller,request.origin,request.scope);}
    catch(error){
      if(!(error instanceof BridgeError&&error.code==='native_request_unavailable'))throw error;

    }
  }

  patrol(id:string){
    const watch=this.forms.get(id);
    if(watch&&!this.controls.paused()&&!this.controls.busy(id))watch.patrol();
  }

  patrolUnscheduled(scheduled:ReadonlyMap<string,unknown>){

    for(const id of this.forms.keys())if(!scheduled.has(id))this.patrol(id);
  }

  ask(peer:Peer,incident:ManagedIncident,revision:string,caller:Peer,source:Actor){
    const prior=this.read(peer.id);
    if(!prior||prior.id!==incident.id)throw changed();
    if(prior.claudeStop==='asked'&&expired(prior.claudeStopExpiresAt))this.finish(prior,'expired');
    else if(prior.claudeStopRetryUntil!==undefined){
      if(expired(prior.claudeStopRetryUntil))this.finish(prior,'expired');
      else if(this.revoked(peer.id,prior.claudeStopRequest))this.finish(prior,'changed');
    }
    if(prior.claudeStop)return{status:prior.claudeStop,message:recoveryUserStep(this.store,peer,prior,false)};
    const offer=this.offer(prior);
    if(!offer||this.controls.busy(peer.id))return{status:'waiting',message:'No verified sustained stall yet. nxbridge keeps watching.'};
    const scope=this.scope(prior,caller.id);
    if(!scope||offer.evidence_revision!==revision)throw changed();
    return this.present(peer,prior,offer,caller,source,scope);
  }

  private present(peer:Peer,incident:ManagedIncident,offer:Offer,caller:Peer,source:Actor|UserWindowOrigin,scope:string){
    const {store,controls}=this,id=peer.id,revision=offer.evidence_revision;
    const controller=new AbortController();
    let wait=250,timer:NodeJS.Timeout|undefined;
    const current=()=>{
      if(controller.signal.aborted)return;
      const value=this.read(id),saved=value?.claudeStopRequest;
      if(value?.id===incident.id&&value.claudeStop==='asked'&&saved?.requestId===form.request_id)return value;
    };
    const save=(phase:Result)=>{
      const value=current();
      if(!value){
        if(this.forms.get(id)?.requestId===form.request_id)this.close(id);
        return false;
      }
      this.finish(value,phase);return true;
    };
    const revoke=(reason:'expired'|'changed',code:string)=>{
      if(save(reason))store.event('claude.stop.revoked',{peerId:id,code:reason==='expired'?'confirmation_expired':code});
    };
    const inspect=()=>{
      const value=current();
      if(!value)return 'changed';
      if(expired(form.expiresAt))return 'expired';
      const saved=value.claudeStopRequest!;
      if(value.claudeStopExpiresAt!==form.expiresAt||saved.scope!==scope||saved.revision!==revision||
        saved.callerId!==caller.id||!saved.origin||!sameUserOrigin(saved.origin,form.origin))return 'changed';
      return this.review(value,saved);
    };

    const interrupt=()=>{
      if(this.forms.get(id)?.requestId!==form.request_id)return;
      this.close(id);
      this.forms.set(id,{patrol:()=>{this.forms.delete(id);this.restart(id);}});
    };
    const guard=(beforeRead=false)=>{
      if(controls.paused())throw new BridgeError('handoff_retry','协调器正在交接，未提交停止。');
      const result=inspect();
      if(result==='wait'){

        if(beforeRead)return;
        throw new BridgeError('claude_native_retirement_waiting','正在核实原预约。');
      }

      if(typeof result==='string'){revoke(result,'incident_changed');throw changed();}
    };
    const check=async()=>{
      let unlock:(()=>void)|undefined;
      try{

        if(controls.busy(id))throw new BridgeError('restart_in_progress','正在核对原后台。');
        unlock=controls.reserve(id);guard(true);
        await this.adapter.stopStalledReservation(peer,incident.id,revision,()=>{
          if(!save('submitted'))throw changed();
        },guard);
      }catch(error){
        const code=(error as BridgeError).code;
        if(controls.paused()||code==='handoff_retry'||code==='stopping'){interrupt();return;}
        if(!current()){
          const value=this.read(id);
          if(value?.id===incident.id&&value.claudeStop==='submitted')store.event('claude.stop.unconfirmed',{peerId:id,code});
          return;
        }
        const phase=unlock&&this.submission(incident);
        if(phase==='submitted'){save(phase);return;}
        const remaining=form.expiresAt-Date.now();
        if(!phase&&remaining>0&&(code==='restart_in_progress'||code==='claude_native_retirement_waiting')){
          timer=setTimeout(schedule,Math.min(wait,remaining)).unref();
          wait=Math.min(5000,wait*2);return;
        }
        revoke(remaining<=0?'expired':'changed',code);
      }finally{
        unlock?.();
        if(!controls.paused()&&this.read(id)?.claudeStop!=='asked')controls.clearDelay(id);
      }
    };
    const schedule=()=>{if(controls.paused())interrupt();else controls.background(id,check);};
    const form:ReturnType<ConfirmClaudeStop>=controls.confirm(caller,peer,offer.minutes,source,controller.signal,(approved,reason)=>{
      const active=this.forms.get(id);
      if(active?.requestId!==form.request_id)return;
      if(reason==='paused'){interrupt();return;}
      if(!approved){save(reason??'declined');return;}
      active.answered=true;
      schedule();
    },incident.claudeStopRetryUntil);
    try{
      const next:ManagedIncident={...incident,claudeStop:'asked',claudeStopExpiresAt:form.expiresAt,claudeStopUsed:true,
        claudeStopRequest:{requestId:form.request_id,callerId:caller.id,origin:form.origin,scope,revision,
          boot:incident.claudeStopRequest?.boot??currentWindowScope(),...(incident.claudeStopUsed?{repeated:true}:{})}};
      delete next.claudeStopRetryUntil;
      store.setSetting(managedRecoveryKey(id),next);
    }catch(error){controller.abort();throw error;}
    this.close(id);
    this.forms.set(id,{requestId:form.request_id,close:()=>{clearTimeout(timer);controller.abort();},patrol:()=>{
      const result=inspect();
      if(result==='expired'||result==='changed')save(result);
    }});
    return{status:'asked',request_id:form.request_id};
  }
}
