import type { Store } from '../../storage/store.js';
import {DEFAULT_CONFIG} from '../../config/defaults.js';
import {partnerOf,type BridgeConfig,type Message,type Peer} from '../../types.js';
import { cooperationTipText } from './cooperation-tip-text.js';
import {refreshHealth} from '../health/refresh.js';
import {currentMemberEndpoint} from '../rooms/member-facts.js';
import {busySnapshot,dutyKey,roomBusyKey,type BusySnapshot} from '../../storage/room-busy.js';
import type {RoomDelivery,RoomMessage} from '../../shared/room-model.js';

export interface SyncReminder {firedAt:number;dueAt:number}
export interface ContextUsage {tokens:number;at:number;id?:string}
interface Clock {
  scope:string;checkedAt:number;running:boolean;work:number;contact:number;tip?:number;
  count:number;firstTip?:number;firstTipWork?:number;sentAt?:number;
  usage?:ContextUsage;seenBands:number[];pendingBand?:number;compaction?:string;compactedAt?:number;
  baselinePending?:boolean;
}
interface Options {
  config?:()=>BridgeConfig;blocked?:(peer:Peer)=>boolean;
  idle?:(peer:Peer)=>{id:string;messageIds:string[]}|undefined;
  consumeIdle?:(peer:Peer,id:string)=>void;
}
const key=(peer:Peer)=>'cooperation:'+peer.id;
const roomFloor=15*60000;
const root=(peer:Peer)=>!!peer.sessionId&&['root','fork'].includes(peer.kind)&&peer.enabled!==false;

const elapsedWork=(at:number,last:number,now:number)=>now>=last&&now-last<=120000?now-at:last-at;


export function cooperationInterval(minutes:number,effort:Peer['effort']):number{
  return minutes*60000*({medium:2/3,high:5/6,xhigh:1,max:1}[String(effort).toLowerCase()]??.5);
}


export class CooperationTips {

  private sampled=new Map<string,{scope:string;base:number;at:number}>();
  constructor(private store:Store,private options:Options={}){}
  private config():BridgeConfig{return this.options.config?.()??DEFAULT_CONFIG;}
  private scope(peer:Peer):string|undefined{
    const binding=this.store.bindings.current(peer.id),member=this.store.cooperationFor(peer.id);
    if(!root(peer)||binding&&(binding.transitioning||binding.sessionId!==peer.sessionId))return;
    return JSON.stringify([peer.sessionId,binding?.epoch??null,member?.id??null,...(member?.kind==='room'?[member.membershipId]:[])]);
  }
  private eligible(peer:Peer):boolean{
    if(!this.config().syncTipMinutes||peer.state!=='busy'||this.options.blocked?.(peer)||this.store.endpoint(peer.id)?.pendingContext)return false;
    const member=this.store.cooperationFor(peer.id);
    if(member?.kind==='room'){
      if(member.paused||!currentMemberEndpoint(this.store,peer))return false;
      const occupied=this.store.rooms.pendingQuestionMemberships(member.id);
      if(!member.membershipId||occupied.has(member.membershipId))return false;
      return this.store.rooms.members(member.id).some(({id,peerId})=>{
        if(peerId===peer.id||occupied.has(id))return false;
        const other=this.store.peer(peerId);
        return root(other)&&other.state==='ready'&&!!currentMemberEndpoint(this.store,other)&&!this.options.blocked?.(other);
      });
    }
    const pair=this.store.pairFor(peer.id);
    if(!pair)return this.config().implicit!=='never'&&!this.store.setting('cooperationUnpaired:'+peer.id)&&!this.store.hasPairHistory(peer.id)&&!this.store.setting('pairLoss:'+peer.id)&&!this.store.setting('hosting:'+peer.id);
    const other=this.store.peer(partnerOf(pair,peer.id));
    if(pair.paused||!root(other)||other.state!=='ready'||!this.scope(other)||this.options.blocked?.(other)||this.store.endpoint(other.id)?.pendingContext)return false;
    if(this.store.questions(true).some(q=>q.pairId===pair.id))return false;
    return ![peer.id,other.id].some(id=>this.store.deliveryIssueFacts(pair.id,id).length);
  }
  private lastSample(peer:Peer,state:Clock):number{
    const sample=this.sampled.get(peer.id);
    return sample?.scope===state.scope&&sample.base===state.checkedAt?sample.at:state.checkedAt;
  }

  roomWaits(peer:Peer,keepOpen=false,now=Date.now()){
    const waiting=peer.state==='busy'?this.store.setting<BusySnapshot>(roomBusyKey(peer.id)):undefined;
    if(!waiting&&!keepOpen)return[];
    const clock=waiting&&this.store.setting<Clock>(key(peer));
    const due=new Map<string,string>();
    if(waiting&&clock?.running&&clock.scope===waiting.scope&&clock.scope===this.scope(peer)){
      const interval=Math.max(roomFloor,cooperationInterval(this.config().syncTipMinutes,peer.effort));
      const cutoff=clock.work+elapsedWork(clock.checkedAt,this.lastSample(peer,clock),now)-interval;
      for(const wait of waiting.waits)if(wait.work<=cutoff)due.set(wait.key,wait.tip);
      if(due.size&&!this.eligible(peer))due.clear();
    }
    if(!due.size&&!keepOpen)return[];
    return this.store.rooms.replyDuties({owingMemberId:peer.id}).map(duty=>{
      const key=dutyKey(duty);
      return{key,duty,tip:due.get(key)};
    });
  }
  private withClock<T>(peer:Peer,visit:(current:Peer,state:Clock,save:(extra?:()=>void)=>void)=>T):T|undefined{
    const now=Date.now();
    return refreshHealth(this.store,apply=>{
      const current=this.store.peer(peer.id),scope=this.scope(current),previous=this.store.setting<Clock>(key(peer));
      if(!scope&&!previous?.running)return;
      const running=!!scope&&this.eligible(current),base=previous?.checkedAt;
      let state:Clock,checkpoint=false;
      if(scope&&previous?.scope!==scope){

        const sameConversation=previous&&JSON.parse(previous.scope)[0]===current.sessionId;
        state={scope,checkedAt:now,running,work:0,contact:0,count:0,
          seenBands:sameConversation?previous!.seenBands:[],...(sameConversation?{pendingBand:previous!.pendingBand,compaction:previous!.compaction,compactedAt:previous!.compactedAt,baselinePending:previous!.baselinePending}:{})};
        checkpoint=true;
      }else{
        state=previous!;
        if(state.running||running){
          const last=this.lastSample(peer,state);
          if(state.running&&this.config().syncTipMinutes)state.work+=elapsedWork(state.checkedAt,last,now);
          checkpoint=running!==state.running||now<last||now-state.checkedAt>=30000;
          state.checkedAt=now;state.running=running;
        }
      }

      let saved=false;
      const save=(extra?:()=>void)=>{
        saved=true;
        apply(()=>{this.store.setSetting(key(peer),state);extra?.();});
      };
      const result=scope?visit(current,state,save):undefined;
      if(!saved&&checkpoint)save();
      if(!saved&&running&&base!==undefined&&base!==now){
        const pulse={scope:state.scope,base,at:now};
        this.store.afterCommit('cooperation_sample',()=>{
          this.sampled.set(peer.id,pulse);
          if(this.sampled.size>256)this.sampled.delete(this.sampled.keys().next().value!);
        });
      }
      return result;
    });
  }
  observe(peer:Peer):void{this.withClock(peer,()=>{});}
  restarted():void{
    this.sampled.clear();
    refreshHealth(this.store,apply=>{
      for(const peer of this.store.peers()){
        const state=this.store.setting<Clock>(key(peer));if(!state?.running)continue;
        state.checkedAt=Date.now();state.running=false;apply(()=>this.store.setSetting(key(peer),state));
      }
    });
  }
  changed(peer:Peer,affected?:Set<string>):void{

    this.observe(peer);
    const member=this.store.cooperationFor(peer.id);
    if(member?.kind==='room'){
      if(affected?.has(member.id))return;
      affected?.add(member.id);
      for(const id of this.store.cooperationMembers(member.id)){
        if(id===peer.id)continue;
        const other=this.store.peer(id);
        if(other.state==='busy')this.observe(other);
      }
      return;
    }
    const pair=this.store.pairFor(peer.id);
    if(pair)this.observe(this.store.peer(partnerOf(pair,peer.id)));
  }

  roomContact(event:RoomMessage|RoomDelivery):void{
    const incoming='peerId' in event;
    if(incoming&&(!event.addressed||event.state!=='contextObserved'||event.eligibility!=='ready'))return;
    const id=incoming?event.peerId:event.senderId,member=this.store.cooperationFor(id);
    if(member?.kind!=='room'||member.id!==event.roomId||member.membershipId!==(incoming?event.membershipId:event.senderMembershipId))return;
    const peer=this.store.peer(id);
    if(incoming&&event.epoch&&event.epoch!==currentMemberEndpoint(this.store,peer)?.epoch&&event.epoch!==this.store.bindings.current(id)?.epoch)return;
    this.withClock(peer,(_current,state,save)=>{
      this.contacted(state,incoming?undefined:event.createdAt);
      save();
    });
  }
  private contacted(state:Clock,sentAt?:number):void{
    state.contact=state.work;
    if(sentAt!==undefined){state.count=0;delete state.firstTip;delete state.firstTipWork;state.sentAt=sentAt;delete state.pendingBand;}
  }
  contact(peer:Peer,message:Message,incoming:boolean):void{
    this.withClock(peer,(_current,state,save)=>{
      const pair=this.store.pairFor(peer.id);
      if(!pair||message.pairId!==pair.id)return;
      const receiptKey='syncTip:message:'+message.id,receipt=this.store.setting<string|{incoming?:string;outgoing?:string}>(receiptKey);
      const previous=typeof receipt==='string'?{incoming:receipt}:receipt??{},direction=incoming?'incoming':'outgoing';
      if(previous[direction]===state.scope)return;

      if(!incoming&&message.createdAt<(state.sentAt??0))return;
      this.contacted(state,incoming?undefined:message.createdAt);
      save(()=>this.store.setSetting(receiptKey,{...previous,[direction]:state.scope}));
    });
  }
  usage(peer:Peer,usage:ContextUsage):void{
    if(!Number.isSafeInteger(usage.tokens)||usage.tokens<0||!Number.isFinite(usage.at))return;
    this.withClock(peer,(_current,state,save)=>{
      if(usage.at<(this.store.bindings.current(peer.id)?.activatedAt??0)||usage.at<(state.compactedAt??0)||state.usage&&state.usage.at>usage.at)return;
      const bands=this.config().contextTipTokens??DEFAULT_CONFIG.contextTipTokens;
      const unseen=bands.filter(band=>usage.tokens>=band&&!state.seenBands.includes(band));
      if(!unseen.length&&!state.baselinePending&&state.usage?.at===usage.at&&state.usage.tokens===usage.tokens&&state.usage.id===usage.id)return;
      state.usage=usage;
      for(const band of unseen){state.seenBands.push(band);if(!state.baselinePending)state.pendingBand=Math.max(state.pendingBand??0,band);}
      delete state.baselinePending;
      save();
    });
  }

  contextKey(peer:Peer):string{return JSON.stringify([peer.sessionId??null,this.store.setting<Clock>(key(peer))?.compaction??null]);}
  compacted(peer:Peer,id:string,at=Date.now()):void{
    this.withClock(peer,(_current,state,save)=>{
      if(state.compaction===id||at<(this.store.bindings.current(peer.id)?.activatedAt??0)||at<(state.compactedAt??0))return;
      const fresh=state.usage&&state.usage.at>at?state.usage:undefined;
      state.compactedAt=at;
      state.compaction=id;
      delete state.usage;delete state.pendingBand;
      state.baselinePending=true;state.seenBands=[];
      save(()=>{
        if(fresh)this.usage(peer,fresh);
        this.store.event('communication.contextReset',{peerId:peer.id,at});
      });
    });
  }
  tip(peer:Peer,minutes:number):string|undefined{
    return this.withClock(peer,(current,state,save)=>{
      if(!minutes||!state.running)return;
      const room=this.store.cooperationFor(peer.id)?.kind==='room',floor=room?roomFloor:0;
      const interval=Math.max(floor,cooperationInterval(minutes,current.effort)),elapsed=state.work-state.contact,cooldown=Math.max(floor,minutes*30000);
      const sinceTip=state.tip===undefined?Infinity:state.work-state.tip;
      const silence=elapsed>=interval&&sinceTip>=interval&&state.count<3;
      const band=state.pendingBand,context=band!==undefined&&state.usage&&state.usage.tokens>=band&&(this.config().contextTipTokens??DEFAULT_CONFIG.contextTipTokens).includes(band)?{tokens:state.usage.tokens,threshold:band}:undefined;
      if((!silence&&!context)||elapsed<cooldown||sinceTip<cooldown)return;
      const pair=room?undefined:this.store.pairFor(peer.id),other=pair?this.store.peer(partnerOf(pair,peer.id)):undefined,unpaired=!room&&!pair;
      const owed=pair?this.store.seenSinceLastSendFacts(pair.id,peer.id,this.store.bindings.current(peer.id)?.activatedAt??pair.createdAt).map(m=>m.id):[];
      const idle=pair?this.options.idle?.(current):undefined;
      if(silence){state.count++;if(state.firstTip===undefined){state.firstTip=Date.now();state.firstTipWork=state.work;}}
      state.tip=state.work;if(context)delete state.pendingBand;
      save(()=>{
        if(room&&silence){
          const key=roomBusyKey(peer.id),prior=this.store.setting<BusySnapshot>(key);
          const duties=this.store.rooms.replyDuties({owingMemberId:peer.id});
          if(prior||duties.length)this.store.setSetting(key,busySnapshot(prior,state.scope,state.work,duties));
        }
        if(idle)this.options.consumeIdle?.(current,idle.id);
        this.store.event('communication.syncTip',{peerId:peer.id,minutes:interval/60000,effort:current.effort??'unknown',ordinal:silence?state.count:undefined,contextBand:context?.threshold,unpaired,coalescedIdle:idle?.id});
      });
      return cooperationTipText({unpaired,elapsedMinutes:Math.floor(elapsed/60000),intervalMinutes:interval/60000,effort:current.effort,
        ...(other?{partnerIdleMinutes:Math.floor((Date.now()-(other.stateSince??Date.now()))/60000)}:{}),
        ...(silence?{silence:{ordinal:state.count as 1|2|3}}:{}),...(context?{context}:{}),...(owed.length?{owedMessageIds:owed}:{}),...(idle?{idleMessageIds:idle.messageIds}:{})});
    });
  }
  reminder(peer:Peer,minutes:number):SyncReminder|undefined{
    return this.withClock(peer,(current,state)=>{
      if(!minutes||!state.running||state.firstTip===undefined||state.firstTipWork===undefined)return;
      const floor=this.store.cooperationFor(peer.id)?.kind==='room'?roomFloor:0;
      const remaining=Math.max(state.firstTipWork,state.contact)+Math.max(floor,cooperationInterval(minutes,current.effort))-state.work;
      return{firedAt:state.firstTip,dueAt:Date.now()+Math.max(0,remaining)};
    });
  }
}
