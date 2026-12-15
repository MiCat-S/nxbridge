import type {Endpoint,Peer} from '../types.js';
import type {CooperationMembership} from './room-model.js';

export const directScope=(roomId:string,membershipId:string)=>roomId+':'+membershipId;
export const directMemberScope=(member:CooperationMembership)=>
  member.kind==='room'&&member.membershipId?directScope(member.id,member.membershipId):member.id;

const wakeMember=(room:Pick<CooperationMembership,'id'>&Partial<CooperationMembership>)=>
  room.kind==='room'&&!room.legacyMember?room.membershipId:undefined;


export function codexWakeScope(peer:Peer,endpoint:Endpoint,room:Pick<CooperationMembership,'id'>&Partial<CooperationMembership>):string{
  const member=wakeMember(room);
  return JSON.stringify([room.id,peer.sessionId,endpoint.epoch,endpoint.bindingEpoch,...(member?[member]:[])]);
}


export function reservationMembership(scope:string,direct:boolean){
  let fields:unknown;
  try{fields=JSON.parse(scope);}catch{return;}
  if(!Array.isArray(fields)||typeof fields[0]!=='string')return;
  const [group,,,,membership]=fields;
  if(direct)return{group,matches:(room:CooperationMembership)=>directMemberScope(room)===group};
  return{group,matches:(room:CooperationMembership)=>room.id===group&&membership===wakeMember(room)};
}
