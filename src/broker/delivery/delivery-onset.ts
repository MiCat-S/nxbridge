import type {CooperationMembership} from '../../shared/room-model.js';
import type {Store} from '../../storage/store.js';
import type {Endpoint,Peer} from '../../types.js';
import type {CodexDeliveryHold} from './codex-delivery-gate.js';
import type {DeliveryWait} from './delivery-guidance.js';
import {roomNoticeScope} from '../health/contracts.js';

interface Mark {scope:string;cause:string;since:number;turn?:string}
interface Saved {wait?:Mark;hold?:Mark}
interface Facts {scope:string;wait?:DeliveryWait;hold?:CodexDeliveryHold}
const family='deliveryOnset';
const key=(id:string)=>family+':'+id;


export function automaticWait(wait:DeliveryWait):boolean{
  return wait.state==='waiting_native_interaction'||wait.state==='context_changing'&&wait.reason!=='native_context_changed';
}
function waitCause(wait?:DeliveryWait):string|undefined{
  if(wait&&automaticWait(wait))return JSON.stringify([wait.state,wait.reason,wait.native_status,wait.active_flags?.toSorted()]);
}
const holdCause=(hold?:CodexDeliveryHold)=>hold&&JSON.stringify([hold.code,hold.reason]);
function matches(mark:Mark|undefined,scope:string,cause:string,turn?:string):mark is Mark{
  return !!mark&&mark.scope===scope&&mark.cause===cause&&(!mark.turn||!turn||mark.turn===turn)&&
    Number.isSafeInteger(mark.since)&&mark.since>=0&&mark.since<Number.MAX_SAFE_INTEGER;
}


function nextDeliveryOnset(previous:Saved|undefined,facts:Facts,now:number):Saved|undefined{
  const {scope}=facts;
  const observe=(prior:Mark|undefined,cause?:string,turn?:string):Mark|undefined=>{
    if(!cause)return;
    if(!matches(prior,scope,cause,turn))return{scope,cause,since:now,...(turn?{turn}:{})};

    return turn&&!prior.turn?{...prior,turn}:prior;
  };
  const wait=observe(previous?.wait,waitCause(facts.wait),facts.wait?.turn_id);
  const hold=observe(previous?.hold,holdCause(facts.hold));
  if(!wait&&!hold)return;
  return wait===previous?.wait&&hold===previous?.hold?previous:{wait,hold};
}
function scopeOf(store:Store,peer:Peer,member:CooperationMembership,endpoint?:Endpoint):string{
  return roomNoticeScope(member.id,member.membershipId,peer,endpoint?.epoch,store.bindings.current(peer.id)?.epoch??endpoint?.bindingEpoch);
}


export function deliverySince(store:Store,peer:Peer,member:CooperationMembership,endpoint:Endpoint|undefined,
  condition:{wait:DeliveryWait}|{hold:CodexDeliveryHold}):number|undefined{
  const cause='wait' in condition?waitCause(condition.wait):holdCause(condition.hold);
  if(!cause)return;
  const saved=store.setting<Saved>(key(peer.id)),scope=scopeOf(store,peer,member,endpoint);
  const mark='wait' in condition?saved?.wait:saved?.hold;
  if(matches(mark,scope,cause,'wait' in condition?condition.wait.turn_id:undefined))return mark.since;
}

interface Hooks {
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
      const next=nextDeliveryOnset(previous,{scope:scopeOf(this.store,peer,member,endpoint),
        wait:this.hooks.wait(peer,member,endpoint),hold:this.hooks.hold(peer)},Date.now());
      if(next===previous)return;
      if(next)this.store.setSetting(key(id),next);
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
