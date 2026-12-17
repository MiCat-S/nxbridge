import type {Store} from '../../storage/store.js';

export interface ClockSample {now:number;wall:number}
export interface ConditionMark {cause:string;since:number;turn?:string}
export type ConditionFact={
  turn?:string;native?:number;progress?:number;

  linkedTurn?:boolean;
}&({cause:string;uncertain?:boolean}|{cause?:undefined;uncertain:true});
export type ConditionSlot=ConditionMark|{cleared:number};

const valid=(value:number|undefined,now:number):value is number=>
  value!==undefined&&Number.isSafeInteger(value)&&value>=0&&value<=now&&value<Number.MAX_SAFE_INTEGER;





export class ConditionClock {
  private confirmed:ClockSample;
  private mono:number;
  private saved?:number;
  constructor(private readonly store:Store,private readonly wall=()=>Date.now(),private readonly monotonic=()=>performance.now()){
    const wallAt=wall(),floor=store.setting<number>('conditionTime');
    this.saved=valid(floor,Number.MAX_SAFE_INTEGER)?floor:undefined;
    this.confirmed={wall:wallAt,now:Math.max(wallAt,this.saved??0)};
    this.mono=Math.floor(monotonic());
  }
  read():ClockSample{
    const wall=this.wall();
    return{wall,now:Math.max(wall,this.confirmed.now)};
  }
  sample():ClockSample{
    const wall=this.wall(),mono=Math.floor(this.monotonic());
    const now=Math.max(wall,this.confirmed.now+Math.max(0,mono-this.mono));
    const rollback=wall<this.confirmed.wall;
    this.mono=mono;
    this.confirmed={wall,now};

    if(rollback)this.save(now);
    return this.confirmed;
  }
  save(now=this.read().now){
    if(this.saved!==undefined&&this.saved>=now)return;
    this.store.setSetting('conditionTime',now);
    this.store.afterCommit('condition_time',()=>{
      this.saved=now;
      if(now>this.confirmed.now){
        this.confirmed={now,wall:this.wall()};
        this.mono=Math.floor(this.monotonic());
      }
    });
  }
}


export function conditionSince(slot:ConditionSlot|undefined,fact:ConditionFact|undefined,time:ClockSample,floor=0):number|undefined{
  if(!fact||fact.uncertain)return;
  const {now,wall}=time;
  const progress=valid(fact.progress,now)?fact.progress:0;
  let lower=Math.max(floor,progress);
  if(slot&&'since'in slot){
    const same=slot.cause===fact.cause&&(slot.turn===fact.turn||fact.linkedTurn&&!slot.turn&&!!fact.turn);
    if(same&&valid(slot.since,now)&&slot.since>=lower)return slot.since;
    if(!same)lower=now;
  }else if(slot)lower=Math.max(lower,slot.cleared);
  if(wall===now&&valid(fact.native,now)&&fact.native>=lower)return fact.native;
}


export function nextCondition(slot:ConditionSlot|undefined,fact:ConditionFact|undefined,time:ClockSample,floor=0):ConditionSlot|undefined{
  if(fact?.uncertain){
    if(slot&&'since'in slot&&conditionSince(slot,{...fact,cause:fact.cause??slot.cause,uncertain:false,native:undefined},time,floor)!==undefined)return slot;
  }else if(fact){
    const since=conditionSince(slot,fact,time,floor)??time.now;
    if(slot&&'since'in slot&&slot.since===since&&slot.cause===fact.cause&&slot.turn===fact.turn)return slot;
    return{cause:fact.cause,since,...(fact.turn?{turn:fact.turn}:{})};
  }
  return slot&&'since'in slot?{cleared:time.now}:slot;
}
