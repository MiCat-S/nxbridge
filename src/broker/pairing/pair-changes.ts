import { randomUUID } from 'node:crypto';
import type { Store } from '../../storage/store.js';
import { pairMemberIds, partnerOf, type Pair, type Peer } from '../../types.js';
import type {HealthStorage,RuntimeNotice} from '../health/contracts.js';
import type {T3Completion} from './t3-auto-unpair.js';
import {capturePairWindow,originalPairWindow,type PairWindow} from './pair-loss.js';

export interface PairChange extends RuntimeNotice,PairWindow {
  pair_id:string;at:number;
  cancelled_message_ids:string[];uncertain_message_ids:string[];
  activePairId?:string;
}
export const pairChangeKey=(id:string)=>'pairChange:'+id;


export function settleChangedPair(store:Store,pair:Pair,initiator?:string,completion?:T3Completion):{cancelled_message_ids:string[];uncertain_message_ids:string[]}{
  const cancelled=new Map<string,string[]>(),uncertain=new Map<string,string[]>();
  for(const message of store.messagesFor(pair.id)){
    if(!['accepted','held','sending','runtimeQueued','unknown'].includes(message.state))continue;
    const safe=['accepted','held'].includes(message.state)&&message.attempts===0,target=safe?cancelled:uncertain,list=target.get(message.from)??[];list.push(message.id);target.set(message.from,list);
    if(safe)store.transition(message.id,'expired','partner_changed: 搭档已改变，此消息未投递；没有自动转发给新搭档。');
    else if(message.state==='sending')store.transition(message.id,'unknown','partner_changed: 旧搭档可能已收到，必须核对原生历史，不得自动重发。');
  }
  for(const id of pairMemberIds(pair)){
    if(id===initiator)continue;
    const peer=store.peer(id),partner=store.peer(partnerOf(pair,id)),cancelledIds=cancelled.get(id)??[],uncertainIds=uncertain.get(id)??[];
    const label=partner.host+' '+JSON.stringify(partner.name);
    const cause=completion?'nxbridge ended an earlier pairing with '+label+' because '+(completion.peerId===id?'this':'the partner')+' T3 Code thread was '+completion.state+'.':'user changed or ended the pairing with '+label+'. This window is no longer paired with that partner.';
    const notice:PairChange={id:randomUUID(),pair_id:pair.id,...capturePairWindow(store,peer),at:Date.now(),state:'pending',source:'pair_changed',wake:false,cancelled_message_ids:cancelledIds,uncertain_message_ids:uncertainIds,
      message:'nxbridge pairing notice (not partner task): '+cause+' Nothing forwarded or replayed.'+(cancelledIds.length?' Confirmed NOT delivered; sender may resend to its newly selected partner only if task still needed: '+cancelledIds.join(', ')+'.':'')+(uncertainIds.length?' May already be received by old partner; do NOT resend: '+uncertainIds.join(', ')+'.':'')+' Tell user briefly; do not restore this old pairing or pick a replacement yourself.'};
    const current=store.pairFor(id);
    if(current&&current.id!==pair.id)notice.activePairId=current.id;
    store.setSetting(pairChangeKey(id),notice);
  }
  return{cancelled_message_ids:initiator?cancelled.get(initiator)??[]:[...cancelled.values()].flat(),uncertain_message_ids:initiator?uncertain.get(initiator)??[]:[...uncertain.values()].flat()};
}

export function changeNotices(storage:HealthStorage,peer:Peer,options:{admit?:boolean;noticeId?:string}={}):RuntimeNotice[]{
  const value=storage.setting<PairChange>(pairChangeKey(peer.id));
  const membership=storage.cooperationFor?.(peer.id);
  if(!value||membership?.kind==='room'||membership?.id!==value.activePairId||!originalPairWindow(storage,peer,value))return[];
  if(value.admitted||value.state!=='pending'||value.session_id!==peer.sessionId||options.noticeId&&options.noticeId!==value.id||['paused','needsHuman','offline'].includes(peer.state))return[];
  if(options.admit===false)return[{id:value.id,source:'pair_changed',wake:false} as RuntimeNotice];
  storage.setSetting(pairChangeKey(peer.id),{...value,admitted:true,state:'unknown'});return[value];
}
