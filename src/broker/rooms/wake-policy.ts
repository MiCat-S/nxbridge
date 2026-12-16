import {randomUUID} from 'node:crypto';
import type {Store} from '../../storage/store.js';
import type {RoomPendingActivity} from '../../storage/rooms.js';
import type {CodexDirectDelivery} from '../../hosts/codex/codex-direct.js';
import {isPassiveRoomCopy} from '../../shared/room-model.js';
import type {BridgeConfig,Peer} from '../../types.js';
import {DEFAULT_CONFIG} from '../../config/defaults.js';
import {memberEnabled} from '../member-control.js';
import {currentMemberEndpoint} from './member-facts.js';

export {isPassiveRoomCopy};
export type PassiveWakePolicy=Pick<BridgeConfig,'passiveWakeMinutes'|'passiveWakeMessages'>;
export type PassiveWakeBatch=Parameters<Store['rooms']['passiveWakeBatch']>[1];

const eligible=({delivery}:RoomPendingActivity)=>delivery.eligibility==='ready'&&!['responded','refused','expired'].includes(delivery.state);
const accepted=({delivery}:RoomPendingActivity)=>delivery.state==='accepted'&&delivery.eligibility==='ready';

function immediate(store:Store,{message,delivery}:RoomPendingActivity):boolean{
  if(message.intent==='operator'||message.intent==='close'||message.broadcast||delivery.replyRequired)return true;
  return message.intent!=='progress'||!!message.topicId&&(store.rooms.topics.throughOrder(message.topicId,delivery.membershipId)??0)>=message.order;
}


type Coverage={id:string;membershipId:string;pending:number[];batch:number[]};
type Admission=Coverage&{previous?:Coverage;groups?:{id:string;size:number}[]};
type Group={id:string;orders:number[]};
type Reservation={id:string};
const key=(peerId:string)=>'roomPassiveWake:'+peerId;
type Copy=Pick<RoomPendingActivity['message'],'id'|'order'|'createdAt'>;

function splitGroups(record:Admission):Group[]{
  let offset=0;
  return record.groups!.map(({id,size})=>{
    const orders=record.batch.slice(offset,offset+size);offset+=size;
    return{id,orders};
  });
}

function legacyGroups(record:Admission,host:Peer['host'],outstanding:ReadonlySet<number>):Group[]{


  const previous=record.previous?.membershipId===record.membershipId?record.previous:undefined;
  const prior=new Set([...(previous?.pending??[]),...(previous?.batch??[])]);
  const retained=record.pending.filter(order=>!outstanding.has(order)||host==='codex'&&(!record.batch.length||prior.has(order)));
  const groups:Group[]=[];
  if(previous)groups.push({id:previous.id,orders:retained.filter(order=>prior.has(order))});
  groups.push({id:record.id,orders:retained.filter(order=>!prior.has(order))});

  for(const order of record.batch)groups.push({id:record.id,orders:[order]});
  return groups;
}

function saveGroups(store:Store,peerId:string,membershipId:string,groups:readonly Group[]){
  const last=groups.at(-1);

  store.setSetting(key(peerId),last?{id:last.id,membershipId,pending:[],batch:groups.flatMap(group=>group.orders),
    groups:groups.map(({id,orders})=>({id,size:orders.length}))} satisfies Admission:null);
}

function due(copies:readonly Copy[],policy:PassiveWakePolicy):boolean{
  if(copies.length>=policy.passiveWakeMessages)return true;
  const cutoff=Date.now()-policy.passiveWakeMinutes*60_000;
  return copies.some(copy=>copy.createdAt<=cutoff);
}


function passive(store:Store,peerId:string,membershipId:string,work:readonly RoomPendingActivity[],
  policy:PassiveWakePolicy,batch?:PassiveWakeBatch,mode:'check'|'pickup'|'admit'='check'){
  const pickup=mode==='pickup';
  const peer=store.getPeer(peerId);
  if(!peer||peer.state!=='ready'&&!(pickup&&peer.state==='busy')||!memberEnabled(store,peer))return;
  const pending:Copy[]=[];
  for(const item of work)if(item.delivery.membershipId===membershipId&&accepted(item)&&isPassiveRoomCopy(item))pending.push(item.message);
  const claimed=batch?store.rooms.passiveWakeBatch(membershipId,batch):[];
  const all=claimed.length?[...pending,...claimed]:pending;

  if(!all.length||!due(all,policy))return;
  const endpoint=currentMemberEndpoint(store,peer);
  if(!endpoint||batch&&batch.epoch!==endpoint.epoch)return;
  const saved=!pickup?store.setting<Admission>(key(peerId)):undefined;
  const prior=saved?.membershipId===membershipId?saved:undefined;
  if(!prior)return{claimed,trigger:all,carry:():Group[]=>[]};
  const outstanding=new Set(pending.map(item=>item.order));
  const groups=prior.groups?splitGroups(prior):legacyGroups(prior,peer.host,outstanding);
  const covered=new Set(groups.flatMap(group=>group.orders));

  const missing=groups.flatMap(({orders})=>mode==='admit'||orders.some(order=>outstanding.has(order))?
    orders.filter(order=>!outstanding.has(order)):[]);
  const progress=new Map((missing.length?store.rooms.passiveWakeProgress(membershipId,missing):[]).map(row=>[row.order,row]));

  const progressed=new Set(groups.filter(group=>group.orders.some(order=>progress.get(order)?.observed)));
  for(const {orders} of progressed)for(const order of orders)if(outstanding.has(order))covered.delete(order);
  const trigger=all.filter(item=>!covered.has(item.order));
  if(!trigger.length||!due(trigger,policy))return;

  const carry=():Group[]=>{
    const direct=peer.host==='codex'&&progress.size?store.setting<ReturnType<CodexDirectDelivery['status']>>('codexDirect:'+peerId):undefined;
    const active=new Set([...direct?.attempts??[],...direct?.continuation?.sources??[]].map(source=>source.id));
    return groups.flatMap(group=>{
      const orders=group.orders.filter(order=>{
        if(outstanding.has(order))return covered.has(order);
        const row=progress.get(order);
        return row&&(!progressed.has(group)||active.has(row.id));
      });
      return orders.length?[{id:group.id,orders}]:[];
    });
  };
  return{claimed,trigger,carry};
}


export function roomNeedsTurn(store:Store,activity:RoomPendingActivity,work:readonly RoomPendingActivity[],
  policy:PassiveWakePolicy=DEFAULT_CONFIG,batch?:PassiveWakeBatch):boolean{
  if(!eligible(activity))return false;
  if(!isPassiveRoomCopy(activity))return immediate(store,activity);
  const {membershipId,peerId}=activity.delivery;
  const plan=batch&&passive(store,peerId,membershipId,work,policy,batch);
  return !!plan&&plan.claimed.some(item=>item.id===activity.message.id)&&plan.trigger.some(item=>item.id===activity.message.id);
}

function select(store:Store,work:readonly RoomPendingActivity[],policy:PassiveWakePolicy,pickup:boolean):RoomPendingActivity[]{
  if(!work.length)return[];
  const {peerId,membershipId}=work[0]!.delivery;
  const plan=passive(store,peerId,membershipId,work,policy,undefined,pickup?'pickup':'check');
  const trigger=plan&&new Set(plan.trigger.map(item=>item.order));
  return work.filter(item=>accepted(item)&&(isPassiveRoomCopy(item)?trigger?.has(item.message.order):immediate(store,item)));
}


export function roomWakeWork(store:Store,work:readonly RoomPendingActivity[],policy:PassiveWakePolicy=DEFAULT_CONFIG){
  return select(store,work,policy,false);
}


export function payloadWakeWork(work:readonly RoomPendingActivity[],copies:readonly RoomPendingActivity[]){
  if(work.some(item=>!isPassiveRoomCopy(item)))return work;
  const selected=new Set(copies.map(item=>item.message.id));
  return work.filter(item=>selected.has(item.message.id));
}


export function roomPickupWork(store:Store,work:readonly RoomPendingActivity[],policy:PassiveWakePolicy=DEFAULT_CONFIG){
  return select(store,work,policy,true);
}

export class RoomPassiveWake {

  private readonly reservations=new WeakSet<Reservation>();
  constructor(private store:Store){}
  eligible(work:readonly RoomPendingActivity[],policy?:PassiveWakePolicy){return roomWakeWork(this.store,work,policy);}


  admit(peer:Peer,ids:readonly string[],policy:PassiveWakePolicy=DEFAULT_CONFIG,
    batch?:PassiveWakeBatch|readonly PassiveWakeBatch[]):Reservation|undefined{
    return this.store.transaction(()=>{
      const current=this.store.getPeer(peer.id),room=this.store.cooperationFor(peer.id);
      if(!current||current.sessionId!==peer.sessionId||room?.kind!=='room'||room.paused||!room.membershipId)return;
      const pending=this.store.rooms.pendingGroupActivity(peer.id),selected=new Set(ids),orders=new Set<number>();
      let admitted:ReturnType<typeof passive>;

      for(const source of batch&&!('claims' in batch)?batch:[batch]){
        const plan=passive(this.store,peer.id,room.membershipId,pending,policy,source,'admit');
        if(!plan)continue;

        const submitted=source&&!source.injecting?new Set(plan.claimed.map(item=>item.id)):selected.size?selected:undefined;
        const chosen=submitted?plan.trigger.filter(item=>submitted.has(item.id)):plan.trigger;
        if(!chosen.length||selected.size&&!chosen.some(item=>selected.has(item.id)))continue;
        admitted??=plan;
        for(const item of chosen)orders.add(item.order);
      }
      if(!admitted)return;
      const grant={id:randomUUID()};
      saveGroups(this.store,peer.id,room.membershipId,[...admitted.carry(),{id:grant.id,orders:[...orders]}]);
      this.reservations.add(grant);
      return grant;
    });
  }
  sent(grant:Reservation):void{this.reservations.delete(grant);}
  unsent(peer:Peer,grant:Reservation):void{
    if(!this.reservations.delete(grant))return;
    this.releaseUnsent(peer.id,grant.id);
  }

  releaseUnsent(peerId:string,id:string):void{
    this.store.transaction(()=>{
      const record=this.store.setting<Admission>(key(peerId));
      if(!record?.groups||record.membershipId!==this.store.cooperationFor(peerId)?.membershipId)return;
      const groups=splitGroups(record).filter(group=>group.id!==id);
      if(groups.length!==record.groups.length)saveGroups(this.store,peerId,record.membershipId,groups);
    });
  }
}
