import type {DatabaseSync} from 'node:sqlite';
import type {PermissionRecord} from './membership-effects.js';
import {familyRange} from './settings.js';
import {statement} from './sql-statements.js';

interface Scope {roomId?:string;membershipId?:string;memberId?:string}
interface Activation extends Scope {
  kind:string;state:string;source?:{peerId:string;membershipId?:string};originScope?:string;
  ownership?:Scope;submissionTracked?:true;
}
interface Claim {messageId:string;attempts:number;epoch:string}
interface NativeRecord extends Scope {
  host?:{scope?:Scope};route?:Scope&{generation?:string};prompt?:{messageId?:string};
  origin?:{peerId:string;membershipId?:string};caller?:{id:string;membershipId?:string};
  active?:{initialClaims?:Claim[];midturnBatches?:{claims?:Claim[];settled?:boolean}[]};committed?:boolean;
  pairId?:string;attempts?:number;state?:string;receivedSid?:boolean;retired?:boolean;
}
const families=['takeover','detachedArchive','takeoverPermission','roomFormationActivation','transportMigration',
  'agyOpeningReceipt','agyRecreation','agyRoomStatus','agyCustody','agyPromptCommand','agyNativeRequest'];


export function retainNativeMemberships(db:DatabaseSync,cutoff:number):Set<string>{
  db.exec(`CREATE TEMP TABLE IF NOT EXISTS retained_memberships(id TEXT PRIMARY KEY) WITHOUT ROWID;
    DELETE FROM retained_memberships`);
  const peers=new Set<string>();
  const retain=(peerId?:string,membershipId?:string|null,roomId?:string)=>{
    if(typeof peerId!=='string')return;
    peers.add(peerId);
    if(typeof membershipId==='string'){
      statement(db,`INSERT OR IGNORE INTO retained_memberships SELECT id FROM room_members
        WHERE id=? AND peer_id=?`).run(membershipId,peerId);
    }else if(typeof roomId==='string'){
      statement(db,'INSERT OR IGNORE INTO retained_memberships SELECT id FROM room_members WHERE room_id=? AND peer_id=?').run(roomId,peerId);
    }else statement(db,'INSERT OR IGNORE INTO retained_memberships SELECT id FROM room_members WHERE peer_id=?').run(peerId);
  };
  const retainPermission=(id:string,permission:PermissionRecord)=>{
    if(permission.closing)retain(id,permission.closing.subject?.membershipId,permission.closing.subject?.roomId);
    if(permission.inFlight&&!permission.inFlight.choice)retain(id);
    const checking=[permission.inFlight?.choice, ...[permission.choice,permission.carry].filter(choice=>
      choice?.restore?.kind==='checking'||choice?.submitOffset!==undefined)];
    for(const choice of checking)if(choice){
      const origin=choice.requester??choice.restore?.requester;
      retain(id,choice.subject?.membershipId??choice.requestMembership,
        choice.subject?.roomId??choice.requestPair??choice.requestedPairId??origin?.pairId);
      if(origin)retain(origin.id,origin.membershipId,origin.pairId);
    }
  };
  const retainActivation=(id:string,entry:Activation)=>{
    if(entry.ownership)retain(entry.ownership.memberId,entry.ownership.membershipId,entry.ownership.roomId);
    if(entry.kind!=='new')return;

    if(entry.state!=='submitted'&&(entry.submissionTracked||
      !statement(db,"SELECT 1 FROM peers WHERE id=? AND host='agy' AND session_id IS NULL").get(id)))return;
    retain(id,entry.membershipId,entry.roomId);
    if(entry.source)retain(entry.source.peerId,entry.source.membershipId,entry.roomId);
    else if(entry.originScope){
      let source:unknown;
      try{source=JSON.parse(entry.originScope);}catch{return;}
      if(Array.isArray(source))retain(source[0],source[5],entry.roomId);
    }
  };
  const retainCommand=(row:NativeRecord)=>{
    const {route,active}=row;
    if(!route)return;
    const {memberId,membershipId,generation}=route;
    if(typeof memberId!=='string'||typeof membershipId!=='string'||typeof generation!=='string')return;
    retain(memberId,membershipId,route.roomId);
    if(row.origin?.membershipId)retain(row.origin.peerId,row.origin.membershipId,route.roomId);

    const hold=(id:string,attempts?:number)=>{
      if(typeof id!=='string')return;
      statement(db,`INSERT OR IGNORE INTO pending_copies SELECT message_id,membership_id,state
        FROM message_recipients WHERE message_id=? AND membership_id=? AND peer_id=? AND delivery_epoch=?
        AND (? IS NULL OR attempts=?) AND state IN ('sending','unknown','held','runtimeQueued')`)
        .run(id,membershipId,memberId,generation,attempts??null,attempts??null);
    };
    if(row.prompt?.messageId)hold(row.prompt.messageId);
    const claims=(items?:Claim[])=>{
      if(Array.isArray(items))for(const claim of items)
        if(claim?.epoch===generation&&typeof claim.attempts==='number')hold(claim.messageId,claim.attempts);
    };
    claims(active?.initialClaims);
    if(Array.isArray(active?.midturnBatches))for(const batch of active.midturnBatches)if(!batch?.settled)claims(batch?.claims);
  };
  const rows=statement(db,'SELECT key,value,updated_at FROM settings WHERE '+families.map(()=>'(key>=? AND key<?)').join(' OR '))
    .all(...families.flatMap(familyRange));
  for(const row of rows){
    const [family,id,membership]=String(row.key).split(':');
    if(!id)continue;
    let value:NativeRecord&PermissionRecord;
    try{value=JSON.parse(String(row.value));}catch{

      if(family==='agyCustody'||family==='agyPromptCommand'){
        for(const ep of statement(db,'SELECT peer_id FROM endpoints WHERE epoch=?').all(id))retain(String(ep.peer_id));
      }else if(family==='agyNativeRequest'){
        let scope:unknown;
        try{scope=JSON.parse(id);}catch{continue;}
        if(Array.isArray(scope))retain(scope[1],scope[2],scope[0]);
      }else retain(id,family==='detachedArchive'?undefined:membership);
      continue;
    }
    if(!value)continue;
    switch(family){
      case 'takeover':case 'detachedArchive':retain(id,value.membershipId,value.pairId);break;
      case 'takeoverPermission':retainPermission(id,value);break;
      case 'roomFormationActivation':retainActivation(id,value as Activation);break;
      case 'transportMigration':

        if(value.attempts&&(value.state==='restarting'||value.state==='unknown')&&(!value.retired||Number(row.updated_at)>=cutoff))
          retain(id,value.membershipId,value.pairId);
        break;
      case 'agyOpeningReceipt':case 'agyRecreation':
        retain(id,membership);
        if(value.caller?.membershipId)retain(value.caller.id,value.caller.membershipId);
        break;
      case 'agyRoomStatus':if(value.receivedSid)retain(id,value.membershipId,value.roomId);break;
      case 'agyCustody':{
        const scope=value.host?.scope;
        if(scope)retain(scope.memberId,scope.membershipId,scope.roomId);
        break;
      }
      case 'agyPromptCommand':case 'agyNativeRequest':if(!value.committed)retainCommand(value);break;
    }
  }
  return peers;
}


export function pruneMemberships(db:DatabaseSync,cutoff:number,maxArchived:number):void{
  const settlements=familyRange('membershipSettled');
  statement(db,'DELETE FROM settings WHERE key>=? AND key<? AND updated_at<?').run(...settlements,cutoff);
  statement(db,`INSERT OR IGNORE INTO retained_memberships
    SELECT substr(key,?) FROM settings WHERE key>=? AND key<?`).run('membershipSettled:'.length+1,...settlements);
  db.exec(`CREATE TEMP TABLE IF NOT EXISTS expired_rooms(id TEXT PRIMARY KEY) WITHOUT ROWID;
    DELETE FROM expired_rooms`);
  statement(db,`INSERT INTO expired_rooms SELECT r.id FROM rooms r WHERE archived=1
    AND (COALESCE(archived_at,created_at)<? OR r.id NOT IN (SELECT id FROM rooms WHERE archived=1
      ORDER BY COALESCE(archived_at,created_at) DESC,rowid DESC LIMIT ?))
    AND NOT EXISTS (SELECT 1 FROM room_messages WHERE room_id=r.id)
    AND NOT EXISTS (SELECT 1 FROM questions WHERE pair_id=r.id)
    AND NOT EXISTS (SELECT 1 FROM room_members m JOIN retained_memberships h ON h.id=m.id WHERE m.room_id=r.id)`)
    .run(cutoff,maxArchived);
  statement(db,`INSERT OR IGNORE INTO settings(key,value,updated_at)
    SELECT 'formerMember:'||peer_id,'true',? FROM room_members WHERE room_id IN (SELECT id FROM expired_rooms)`).run(Date.now());
  statement(db,'DELETE FROM rooms WHERE id IN (SELECT id FROM expired_rooms)').run();

  const expired=statement(db,`DELETE FROM room_members WHERE left_at<?
    AND room_id IN (SELECT id FROM rooms WHERE kind='room' AND archived=0)
    AND NOT EXISTS (SELECT 1 FROM settings WHERE key='roomLeftHosts:'||room_members.room_id
      AND CASE WHEN json_valid(value) THEN json_type(value)<>'object' ELSE 1 END)
    AND id NOT IN (SELECT id FROM retained_memberships
      UNION ALL SELECT sender_membership_id FROM room_messages
      UNION ALL SELECT membership_id FROM message_recipients
      UNION ALL SELECT from_membership_id FROM questions WHERE from_membership_id IS NOT NULL
      UNION ALL SELECT to_membership_id FROM questions WHERE to_membership_id IS NOT NULL
      UNION ALL SELECT recipient_membership_id FROM context_notices WHERE recipient_membership_id IS NOT NULL)
    RETURNING room_id,peer_id`).all(cutoff);
  for(const row of expired){

    const peerId=String(row.peer_id);
    statement(db,"INSERT OR IGNORE INTO settings(key,value,updated_at) VALUES('formerMember:'||?,'true',?)").run(peerId,Date.now());
    statement(db,`INSERT INTO settings(key,value,updated_at)
      SELECT 'roomLeftHosts:'||?,json_object(host,json('true')),? FROM peers WHERE id=?
      ON CONFLICT(key) DO UPDATE SET value=json_patch(settings.value,excluded.value),updated_at=excluded.updated_at`)
      .run(String(row.room_id),Date.now(),peerId);
  }
}
