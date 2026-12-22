import type {CooperationMembership} from '../../shared/room-model.js';
import type {Store} from '../../storage/store.js';
import type {Endpoint,Peer} from '../../types.js';
import type {CodexDeliveryHold} from './codex-delivery-gate.js';
import type {DeliveryWait} from './delivery-guidance.js';
import {roomNoticeScope} from '../health/contracts.js';
import {conditionSince,nextCondition,type ClockSample,type ConditionClock,type ConditionFact,type ConditionMark} from '../health/condition-clock.js';
import {memberConditionScope} from '../health/member-conditions.js';

interface Mark extends ConditionMark {scope:string;generation?:string}
interface Saved {wait?:Mark;hold?:Mark}
interface Scope {scope:string;generation:string}
const family='deliveryOnset';
const key=(id:string)=>family+':'+id;


export function automaticWait(wait:DeliveryWait):boolean{
  return wait.state==='waiting_native_interaction'||wait.state==='context_changing'&&wait.reason!=='native_context_changed';
}
function waitCause(wait?:DeliveryWait):string|undefined{
  if(wait&&automaticWait(wait))return JSON.stringify([wait.state,wait.reason,wait.native_status,wait.active_flags?.toSorted()]);
}
function holdFact(hold?:CodexDeliveryHold):ConditionFact|undefined{
  if(hold)return{cause:JSON.stringify([hold.code,hold.reason])};
}
function waitFact(wait?:DeliveryWait,prior?:Mark,progress?:number):ConditionFact|undefined{
  const cause=waitCause(wait);
  if(!wait||!cause)return;

  const active=wait.reason==='native_thread_state'&&wait.native_status==='active'&&prior?.cause===cause;
  if(active&&!wait.turn_id&&prior.turn)return{cause,turn:prior.turn,uncertain:true};
  return{cause,turn:wait.turn_id,linkedTurn:active,progress};
}
function scopeOf(store:Store,peer:Peer,member:CooperationMembership,endpoint?:Endpoint):Scope{
  return{scope:roomNoticeScope(member.id,member.membershipId,peer,endpoint?.epoch,store.bindings.current(peer.id)?.epoch??endpoint?.bindingEpoch),
    generation:memberConditionScope(store,peer,member,endpoint)};
}
function scoped(mark:Mark|undefined,scope:Scope){
  if(mark?.scope===scope.scope&&(!mark.generation||mark.generation===scope.generation))return mark;
}
function observe(prior:Mark|undefined,scope:Scope,fact:ConditionFact|undefined,time:ClockSample):Mark|undefined{
  const next=nextCondition(prior,fact,time);
  if(!next||!('since'in next))return;

  return next===prior&&prior.generation?prior:{...next,...scope};
}


export function deliverySince(store:Store,peer:Peer,member:CooperationMembership,endpoint:Endpoint|undefined,
  condition:{wait:DeliveryWait;progress?:number}|{hold:CodexDeliveryHold}):number|undefined{
  const saved=store.setting<Saved>(key(peer.id)),scope=scopeOf(store,peer,member,endpoint);
  const mark=scoped('wait'in condition?saved?.wait:saved?.hold,scope);
  if(!mark)return;
  const fact='wait'in condition?waitFact(condition.wait,mark,condition.progress):holdFact(condition.hold);
  const wall=Date.now(),now=mark.since>wall?Math.max(wall,store.setting<number>('conditionTime')??0):wall;
  return conditionSince(mark,fact,{wall,now});
}

interface Hooks {
  clock?:ConditionClock;
  progress?(peer:Peer,endpoint:Endpoint|undefined,turn:string):number|undefined;
  enabled(id:string):boolean;
  provisional(id:string):boolean;
  wait(peer:Peer,member:CooperationMembership,endpoint?:Endpoint):DeliveryWait|undefined;
  hold(peer:Peer):CodexDeliveryHold|undefined;
}

export class DeliveryOnsets {
  constructor(private readonly store:Store,private readonly hooks:Hooks){}


  changed(id:string,ready?:true):void{
    this.store.faults.sync('delivery_onset:'+id,()=>this.store.withObservation(()=>{
      const peer=this.store.getPeer(id);
      if(peer&&peer.host!=='codex')return;
      const member=peer?.sessionId&&this.store.cooperationFor(id);
      const previous=this.store.setting<Saved>(key(id));
      if(!member||!(ready??this.store.hasReadyDelivery(id,member))||!this.hooks.enabled(id)){
        if(previous)this.store.deleteSetting(key(id));
        return;
      }

      if(this.hooks.provisional(id))return;
      const endpoint=this.store.endpoint(id);
      const scope=scopeOf(this.store,peer,member,endpoint),current=this.hooks.wait(peer,member,endpoint);
      const wall=Date.now(),time=this.hooks.clock?.read()??{wall,now:wall};
      const prior=scoped(previous?.wait,scope);
      const progress=current?.turn_id?this.hooks.progress?.(peer,endpoint,current.turn_id):undefined;
      const wait=observe(prior,scope,waitFact(current,prior,progress),time);
      const hold=observe(scoped(previous?.hold,scope),scope,holdFact(this.hooks.hold(peer)),time);
      if(wait===previous?.wait&&hold===previous?.hold)return;
      if(wait||hold){
        this.store.setSetting(key(id),{wait,hold});
        this.hooks.clock?.save(time.now);
      }
      else this.store.deleteSetting(key(id));
    }));
  }


  patrol():void{
    this.store.faults.sync('delivery_onsets',()=>{
      const ready=new Set(this.store.readyCodexRecipients());
      for(const saved of this.store.settingKeys(family))if(!ready.has(saved.slice(family.length+1)))this.store.deleteSetting(saved);
      for(const id of ready)this.changed(id,true);
    });
  }
}
