import {randomUUID} from 'node:crypto';
import type {DatabaseSync} from 'node:sqlite';
import type {RoomDelivery,RoomMessage} from '../shared/room-model.js';
import type {RoomReplyDuty} from './rooms.js';
import {deleteSetting,writeSetting} from './settings.js';
import {statement} from './sql-statements.js';

export const roomBusyKey=(peerId:string)=>'roomBusy:'+peerId;
export const dutyKey=(duty:RoomReplyDuty)=>duty.owingMembershipId+':'+duty.messageId+':'+duty.closure;
export interface BusyWait {key:string;author:string;work:number;tip:string}
export interface BusySnapshot {scope:string;waits:BusyWait[]}


export function busySnapshot(previous:BusySnapshot|undefined,scope:string,work:number,duties:RoomReplyDuty[]):BusySnapshot|null{
  if(!duties.length)return null;
  const prior=new Map(previous?.scope===scope?previous.waits.map(wait=>[wait.key,wait]):[]);
  const tip=randomUUID();
  const waits=duties.map(duty=>{
    const key=dutyKey(duty);
    return prior.get(key)??{key,author:duty.waitingMembershipId,work,tip};
  });
  return{scope,waits};
}


export function endAddressedWaits(db:DatabaseSync,message:RoomMessage,copies:readonly RoomDelivery[]):void{
  if(message.via||!copies.some(copy=>copy.addressed))return;
  const key=roomBusyKey(message.senderId),row=statement(db,'SELECT value FROM settings WHERE key=?').get(key);
  if(!row)return;
  const saved=JSON.parse(String(row.value)) as BusySnapshot;
  const addressed=new Set(copies.filter(copy=>copy.addressed).map(copy=>copy.membershipId));
  const waits=saved.waits.filter(wait=>!addressed.has(wait.author));
  if(waits.length===saved.waits.length)return;
  if(waits.length)writeSetting(db,key,{...saved,waits});
  else deleteSetting(db,key);
}
