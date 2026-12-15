import type {ManagedIncident} from '../recovery/managed-recovery.js';
import type {AgyRoomCheckpoint} from '../rooms/agy-custody.js';
import type {HealthStorage,RuntimeNotice} from './contracts.js';

interface PermissionChoice {
  id:string;requestMembership?:string|null;subject?:{roomId:string;membershipId:string};
}
interface PermissionState {choice?:PermissionChoice;carry?:PermissionChoice;inFlight?:{choice:PermissionChoice}}
interface GroupFacts {groupId:string;scope:string;notices:{id:string;target:string;scope:string}[]}


export function legacyRoomSubject(storage:HealthStorage,group:string,recipient:string,n:RuntimeNotice):string|undefined{
  const declared=n.subjectSession?.id??n.subjectId;
  const [prefix,first,second]=n.id.split(':');

  const seat=prefix==='member-joined'||prefix==='member-facts'||prefix==='reply-owed'?first:
    prefix==='creation-delivery'||prefix==='agy'?second:undefined;
  if(seat){
    const owner=storage.rooms?.originalMember(seat);
    if(!owner||owner.roomId!==group||owner.leftAt!==null||declared&&declared!==owner.peerId)return;
    return owner.peerId;
  }
  const kind=n.kind??'';
  const recovery=/^room:(?:managed_recovery|codex_recycle_\w+):([^:]+)$/.exec(kind)?.[1];
  const health=/^room:health:([^:]+):/.exec(kind)?.[1];
  const takeover=/^room:legacy_takeover:([^:]+)$/.exec(kind)?.[1];
  const host=prefix==='agy-recovery'?storage.setting<AgyRoomCheckpoint>('agyCustody:'+first)?.host:undefined;
  const subject=recovery??health??takeover??host?.scope.memberId??declared;

  if(!subject)return recipient;
  if(declared&&declared!==subject)return;
  const member=storage.cooperationFor?.(subject),peer=storage.getPeer?.(subject);
  if(member?.id!==group||!peer)return;
  if(host)return host.generation===first&&host.scope.roomId===group&&host.scope.membershipId===member.membershipId&&
    host.sessionId===peer.sessionId?subject:undefined;
  if(recovery){
    const incident=storage.setting<ManagedIncident>('managedRecovery:'+subject);
    if(incident&&incident.id===n.incidentId){
      if(incident.pairId!==group||incident.sessionId!==peer.sessionId)return;
      if(incident.membershipId)return incident.membershipId===member.membershipId?subject:undefined;
    }
  }
  if(health){
    const facts=storage.setting<GroupFacts>('groupHealthFacts:'+subject);
    if(facts?.notices?.some(row=>row.id===n.id&&row.target===recipient&&row.scope===n.scope)){
      const scope=JSON.stringify([group,member.membershipId,peer.sessionId,storage.bindings?.current(subject)?.epoch]);
      return facts.groupId===group&&facts.scope===scope?subject:undefined;
    }
  }
  if(takeover&&n.factKey!==undefined&&n.factKey!==JSON.stringify([subject,peer.sessionId]))return;
  if(prefix==='takeover-permission'){
    const state=storage.setting<PermissionState>('takeoverPermission:'+subject);
    const choice=[state?.choice,state?.carry,state?.inFlight?.choice].find(item=>item?.id===first);
    if(choice?.subject)return choice.subject.roomId===group&&choice.subject.membershipId===member.membershipId?subject:undefined;
    if(choice?.requestMembership)return choice.requestMembership===member.membershipId?subject:undefined;
  }

  return subject===recipient||storage.rooms?.legacyMembershipCurrent(subject,member,undefined,group)?subject:undefined;
}
