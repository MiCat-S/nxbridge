import {embeddedSource} from "../../shared/embedded-source.js";
import path from 'node:path';
import {existsSync} from 'node:fs';
import {createRequire} from 'node:module';
import type {DatabaseSync} from 'node:sqlite';
import type {Store} from '../../storage/store.js';
import type {CooperationMembership} from '../../shared/room-model.js';
import {BridgeError} from '../../shared/errors.js';
import {partnerOf,type Actor,type Endpoint,type Host,type Pair,type Peer,type SessionBinding} from '../../types.js';
import {assertClaudeSession,claudeForegroundWindow} from '../../hosts/claude/claude-session.js';
import {claudeAutoHolds} from '../../hosts/claude/claude-auto-mode.js';
import {holdsInbox,reloadRecord,type ReloadSource} from '../../integration/mod/mod-reload-ledger.js';
import {matchesModRefreshMember,matchesModSource,matchModRefreshPermissions,modRefreshPermissions,modLaunchUnsettled,
  modStopUnsettled,MOD_RESUME_IDENTITY_HOLD,type OwnedModRefresh} from '../../integration/mod/owned-mod-refresh.js';
import type {ManagedIncident} from '../recovery/managed-recovery.js';
import type {TransportMigration} from '../recovery/transport-migration.js';
import {modDeliveryHeld} from './mod-inbox.js';
import {detachedModConflict} from '../recovery/mod-detached.js';
import {originalPairWindow,pairLossKey,type PairLoss} from '../pairing/pair-loss.js';
import {pairChangeKey,type PairChange} from '../pairing/pair-changes.js';
import {storageError} from '../../storage/storage-errors.js';
import {selectActiveEndpoint} from '../../storage/effect-scope.js';
import {hookContextMatches,SessionBindings,windowKey} from '../../integration/hooks/session-bindings.js';
import {sameDirectory} from '../../shared/files.js';
import {rolloutPathKey} from '../../hosts/codex/codex-rollout.js';
import { writeSetting } from '../../storage/settings.js';
import {activePairRow,ledgerVersion,pairRoomDispatchSource} from '../../storage/schema-rooms.js';
import {visibleDelivery} from '../../storage/room-past-delivery.js';
import {ROOM_SCHEMA_VERSION} from '../../shared/room-schema-version.js';
import { assertSqliteTransaction, requireSqliteTransaction, rollbackSqlite, statement } from '../../storage/sql-statements.js';
import {expectedReplyRows,deliveryIssueRows} from '../delivery/delivery-facts.js';
import {type DeliveryCounts,emptyDeliveryCounts,type HealthStorage,noticeScope,roomNoticeScope,type RuntimeNotice} from './contracts.js';
import {DeliveryHealth} from './delivery.js';
import {mayHaveBrokerRecovery} from '../broker-outage.js';
export interface HealthSnapshot {pair:Pair;sender:Peer;partner:Peer;senderEndpoint?:Endpoint;endpoint?:Endpoint;scope:string;binding?:Actor['binding'];loss?:PairLoss;change?:PairChange}
interface RoomWindow {roomId:string;membershipId:string;paused:boolean;joinedAt:number}
export interface RoomHealthSnapshot extends RoomWindow {sender:Peer;senderEndpoint:Endpoint;scope:string;binding?:Actor['binding']}
export interface CodexRoomHook {
  startedAt:number;configHome:string;transcript?:string;appServer:boolean;managedDaemon:boolean;appServerListener?:string;
  reachable:boolean;active?:()=>boolean;binding?:Actor['binding'];
}
interface HealthDeliverySnapshot extends HealthSnapshot {counts:DeliveryCounts;dependencySince?:number}
function assertSnapshotSession(value:Pick<HealthSnapshot,'sender'|'senderEndpoint'>){
  if(value.sender.host!=='claude')return;
  const endpoint=value.senderEndpoint,native=endpoint?.native??endpoint;
  if(!native?.pid||!native.procStart)throw new BridgeError('session_changed','Claude 原生窗口身份无法核验，未消费通知。');
  return assertClaudeSession(endpoint!.configHome,value.sender.sessionId!,{pid:native.pid,procStart:native.procStart});
}
function snapshotSender(db:DatabaseSync,host:Host,sessionId:string,native?:{pid:number;procStart:string},hook?:CodexRoomHook):Peer|undefined{
  const rows=db.prepare(                          embeddedSource("sql", `SELECT data FROM peers WHERE host=? AND session_id=?`)).all(host,sessionId).filter(row=>{
    if(!native)return true;
    const peer=JSON.parse(row.data as string) as Peer;
    return db.prepare(                          embeddedSource("sql", `SELECT data FROM endpoints WHERE peer_id=?`)).all(peer.id).some(r=>{const e=JSON.parse(r.data as string) as Endpoint,p=e.native??e;return p.pid===native.pid&&p.procStart===native.procStart;});
  });
  if(rows.length===1)return JSON.parse(rows[0]!.data as string) as Peer;

  if(hook&&native&&host==='codex'&&rows.length>1){
    const matches=rows.map(row=>JSON.parse(row.data as string) as Peer).filter(peer=>snapshotEndpoints(db,peer.id).some(ep=>{
      const process=ep.native??ep;
      return ep.active&&process.pid===native.pid&&process.procStart===native.procStart&&ep.configHome&&sameDirectory(ep.configHome,hook.configHome);
    }));
    if(matches.length===1&&roomMembership(db,matches[0]!.id))return matches[0];
  }
}
function snapshotBinding(db:DatabaseSync,id:string):SessionBinding|undefined{
  const row=statement(db,'SELECT data FROM window_bindings WHERE peer_id=? AND active=1').get(id);
  return row?JSON.parse(row.data as string) as SessionBinding:undefined;
}
function snapshotEndpoints(db:DatabaseSync,id:string):Endpoint[]{
  return statement(db,'SELECT data FROM endpoints WHERE peer_id=? ORDER BY rowid').all(id).map(r=>JSON.parse(r.data as string) as Endpoint);
}
function snapshotRoute(db:DatabaseSync,id:string,foreground:boolean):Endpoint|undefined{
  const endpoints=snapshotEndpoints(db,id),selected=selectActiveEndpoint(endpoints.filter(e=>e.active),foreground);
  return selected===null?undefined:selected??endpoints.at(-1);
}
function snapshot(db:DatabaseSync,sender:Peer,sessionId:string,contextKey?:string,purpose:'monitor'|'receipt'='monitor'):HealthSnapshot|undefined{
  let pairRow=activePairRow(db,sender.id,ledgerVersion(db)===ROOM_SCHEMA_VERSION),loss:PairLoss|undefined;
  const changeRow=db.prepare(                          embeddedSource("sql", `SELECT value FROM settings WHERE key=?`)).get(pairChangeKey(sender.id)),change=changeRow?JSON.parse(changeRow.value as string) as PairChange|null:undefined;
  if(!pairRow){
    if(roomMembership(db,sender.id))return;
    const record=db.prepare(                          embeddedSource("sql", `SELECT value FROM settings WHERE key=?`)).get(pairLossKey(sender.id));loss=record?JSON.parse(record.value as string)??undefined:undefined;
    const previous=loss?.session_id===sender.sessionId?loss:change?.session_id===sender.sessionId?change:undefined;if(!previous)return;
    pairRow=db.prepare(                          embeddedSource("sql", `SELECT * FROM pairs WHERE id=? AND archived=1 AND (claude=? OR codex=?)`)).get(previous.pair_id,sender.id,sender.id);
  }

  if(!pairRow||purpose==='monitor'&&pairRow.paused&&!pairRow.archived||!['root','fork'].includes(sender.kind))return;
  if(contextKey){const key=db.prepare(                          embeddedSource("sql", `SELECT value FROM settings WHERE key=?`)).get('hookContext:'+contextKey);if(!key||JSON.parse(key.value as string)!==sessionId)return;}
  const pair:Pair={id:pairRow.id as string,claude:pairRow.claude as string,codex:pairRow.codex as string,paused:!!pairRow.paused&&!pairRow.archived,archived:!!pairRow.archived,createdAt:Number(pairRow.created_at)};
  const partnerRow=db.prepare(                          embeddedSource("sql", `SELECT data FROM peers WHERE id=?`)).get(partnerOf(pair,sender.id));if(!partnerRow)return;
  const partner=JSON.parse(partnerRow.data as string) as Peer;
  const binding=snapshotBinding(db,sender.id),partnerBinding=snapshotBinding(db,partner.id);
  if(loss&&(loss.binding?.key!==binding?.key||loss.binding?.epoch!==binding?.epoch||partner.id!==loss.partner_id))return;
  const storage=healthStorage(db),member=pair.archived?storage.cooperationFor?.(sender.id):{id:pair.id,kind:'pair'};
  if(loss&&(member||!originalPairWindow(storage,sender,loss)))return;
  const validChange=change&&member?.kind!=='room'&&member?.id===change.activePairId&&originalPairWindow(storage,sender,change)?change:undefined;
  return{pair,sender,partner,senderEndpoint:snapshotRoute(db,sender.id,!!binding),endpoint:snapshotRoute(db,partner.id,!!partnerBinding),
    scope:noticeScope(pair,sender,partner,binding?.epoch,partnerBinding?.epoch),...(binding?{binding:{key:binding.key,epoch:binding.epoch}}:{}),...(loss?{loss}:{}),...(validChange?{change:validChange}:{})};
}
function roomMembership(db:DatabaseSync,senderId:string):RoomWindow|undefined{
  if(!statement(db,"SELECT 1 FROM sqlite_schema WHERE type='table' AND name='room_members'").get())return;
  const row=statement(db,`SELECT m.room_id,m.id,m.joined_at,r.paused FROM room_members m JOIN rooms r ON r.id=m.room_id
    WHERE m.peer_id=? AND m.left_at IS NULL AND r.kind='room' AND r.archived=0`).get(senderId);
  return row?{roomId:row.room_id as string,membershipId:row.id as string,joinedAt:Number(row.joined_at),paused:!!row.paused}:undefined;
}
function roomSnapshot(db:DatabaseSync,sender:Peer,room:RoomWindow,sessionId:string,
  native:{pid:number;procStart:string},expected?:Actor['binding']){
  if(!['root','fork'].includes(sender.kind)||sender.enabled===false)return;
  const binding=snapshotBinding(db,sender.id);
  if(!binding?.active||binding.transitioning||binding.sessionId!==sessionId||binding.pid!==native.pid||binding.procStart!==native.procStart||
      expected&&(binding.key!==expected.key||binding.epoch!==expected.epoch))return;
  const senderEndpoint=snapshotRoute(db,sender.id,true),recorded=senderEndpoint?.native??senderEndpoint;
  if(!senderEndpoint?.active||senderEndpoint.pendingContext||recorded?.pid!==native.pid||recorded.procStart!==native.procStart)return;
  const scope=roomNoticeScope(room.roomId,room.membershipId,sender,senderEndpoint.epoch,binding.epoch);
  const value={...room,sender,senderEndpoint,scope,binding:{key:binding.key,epoch:binding.epoch}};
  const session=assertSnapshotSession(value);
  return {value,session};
}

function codexRoomSnapshot(db:DatabaseSync,sender:Peer,room:RoomWindow,sessionId:string,native:{pid:number;procStart:string},
  contextKey:string|undefined,hook:CodexRoomHook,expected?:Actor['binding']):RoomHealthSnapshot|undefined{
  if(room.paused||sender.owner!=='user'||sender.enabled===false||!['root','fork'].includes(sender.kind)||
    !['ready','busy'].includes(sender.state)||!contextKey||!hookContextMatches(contextKey,sessionId,native)||
    hook.startedAt<room.joinedAt||hook.startedAt>Date.now()||hook.active?.()===false)return;
  const storage=healthStorage(db),id=sender.id;
  if(storage.setting('hookContext:'+contextKey)!==sessionId||hook.startedAt<(storage.setting<{at:number}>('memberHookBoundary:'+id)?.at??0)||
    storage.setting('managedRuntimeConflict:'+id)||storage.setting('managedSessionConflict:'+id)||storage.setting('takeover:'+id))return;
  const hosting=storage.setting<{phase?:string;memberId:string;pairId:string;sessionId:string;membershipId?:string}>('hosting:'+id);
  if(hosting?.phase&&hosting.memberId===id&&hosting.sessionId===sessionId&&hosting.pairId===room.roomId&&
    (hosting.membershipId===undefined||hosting.membershipId===room.membershipId))return;
  const binding=snapshotBinding(db,id),active=snapshotEndpoints(db,id).filter(ep=>ep.active);
  const ep=selectActiveEndpoint(active,!!binding),recorded=ep?.native??ep;
  if(!ep||ep.pendingContext||!ep.configHome||!sameDirectory(ep.configHome,hook.configHome)||recorded?.pid!==native.pid||
    recorded.procStart!==native.procStart||ep.bindingEpoch!==binding?.epoch||
    storage.setting<{epoch:string}>('codexForegroundEnd:'+ep.address+'|'+sessionId)?.epoch===ep.epoch)return;
  if(hook.appServer&&!hook.managedDaemon){

    const file=ep.nativeSession?.transcriptPath;
    if(binding||expected||active.length!==1||ep.mode!=='app-server'||ep.daemon||ep.runtimeId||!ep.native||
      !ep.address||ep.address!==hook.appServerListener||!file||!hook.transcript||!path.isAbsolute(hook.transcript)||
      rolloutPathKey(file)!==rolloutPathKey(hook.transcript))return;
  }else{
    if(!binding?.active||binding.transitioning||binding.sessionId!==sessionId||binding.pid!==native.pid||binding.procStart!==native.procStart||
      binding.key!==windowKey({host:'codex',configHome:hook.configHome,pid:native.pid,procStart:native.procStart,...(ep.daemon?{threadId:sessionId}:{})})||
      expected&&(binding.key!==expected.key||binding.epoch!==expected.epoch)||hook.startedAt<(binding.codexRegistrationAt??0)||
      !storage.bindings.acceptsBoundary(binding,sessionId,hook.startedAt)||!!ep.daemon!==hook.managedDaemon)return;
    if(ep.daemon?binding.threadId!==sessionId||ep.daemon.rootSessionId&&ep.daemon.rootSessionId!==sessionId||
      !ep.daemon.address||ep.daemon.address!==ep.address:binding.threadId||ep.mode!=='embedded')return;
  }
  return{...room,sender,senderEndpoint:ep,scope:roomNoticeScope(room.roomId,room.membershipId,sender,ep.epoch,binding?.epoch),
    ...(binding?{binding:{key:binding.key,epoch:binding.epoch}}:{})};
}

function deliverySnapshot(db:DatabaseSync,value:HealthSnapshot):HealthDeliverySnapshot{
  const counts=emptyDeliveryCounts(),rooms=ledgerVersion(db)===ROOM_SCHEMA_VERSION;
  const sql=rooms?'SELECT d.state,count(*) AS count'+pairRoomDispatchSource+
    " WHERE d.room_id=? AND m.sender_id=? AND d.state IN ('accepted','sending','runtimeQueued','held','unknown') AND "+visibleDelivery+" GROUP BY d.state":
    'SELECT state,count(*) AS count FROM messages WHERE pair_id=? AND sender=? GROUP BY state';
  for(const r of statement(db,sql).all(value.pair.id,value.sender.id))if(Object.hasOwn(counts,r.state as string))counts[r.state as keyof DeliveryCounts]=Number(r.count);
  const dependencyTimes=[...deliveryIssueRows(db,value.pair.id,value.partner.id,rooms).filter(row=>['accepted','sending','runtimeQueued','held','unknown'].includes(row.state as string)).map(row=>Number(row.created_at)),...expectedReplyRows(db,value.pair.id,value.partner.id,0,undefined,3,rooms).map(row=>Number(row.updated_at))];
  return{...value,counts,...(dependencyTimes.length?{dependencySince:Math.min(...dependencyTimes)}:{})};
}
function openHealthDatabase(home:string,readOnly:boolean):DatabaseSync|undefined{
  const filename=path.join(home,'nxbridge.db');if(!existsSync(filename))return;
  const {DatabaseSync}=createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite');
  try{return new DatabaseSync(filename,{readOnly,timeout:0});}
  catch(error){throw storageError(error,'health.open','prepare');}
}
function beginHealthWrite(db:DatabaseSync,operation:string):void{
  try{db.exec(                          embeddedSource("sql", `BEGIN IMMEDIATE`));}
  catch(error){throw storageError(error,operation,'prepare');}
}
function readSnapshot<T>(home:string,read:(db:DatabaseSync)=>T):T|undefined{
  const db=openHealthDatabase(home,true);if(!db)return;
  try{
    db.exec(                          embeddedSource("sql", `BEGIN`));
    const value=read(db);
    db.exec(                          embeddedSource("sql", `COMMIT`));
    return value;
  }catch(error){throw storageError(error,'health.read');}finally{rollbackSqlite(db);db.close();}
}
export function readHealthSnapshot(home:string,host:Host,sessionId:string,contextKey?:string,native?:{pid:number;procStart:string}):HealthSnapshot|undefined{
  return readSnapshot(home,db=>{
    const sender=snapshotSender(db,host,sessionId,native),value=sender&&snapshot(db,sender,sessionId,contextKey);
    return value;
  });
}
export function readMonitorSnapshot(home:string,host:Host,sessionId:string,native:{pid:number;procStart:string},
  contextKey?:string,binding?:Actor['binding'],store?:Store,hook?:CodexRoomHook):HealthSnapshot|RoomHealthSnapshot|undefined{
  const read=(db:DatabaseSync)=>{
    const sender=snapshotSender(db,host,sessionId,native,hook);if(!sender)return;
    const room=host==='claude'||hook?roomMembership(db,sender.id):undefined;
    if(!room)return snapshot(db,sender,sessionId,contextKey);
    if(host==='claude')return roomSnapshot(db,sender,room,sessionId,native,binding)?.value;
    if(host==='codex'&&hook&&(!hook.reachable||mayHaveBrokerRecovery(home)))
      return codexRoomSnapshot(db,sender,room,sessionId,native,contextKey,hook,hook.binding);
  };
  return store?store.readSnapshot(read):readSnapshot(home,read);
}
interface SnapshotStorage extends HealthStorage {
  bindings:SessionBindings;
  pairFor(id:string):Pair|undefined;
  noticesHeld():boolean;
}



function snapshotNoticesHeld(db:DatabaseSync,store:SnapshotStorage,{sender:peer,senderEndpoint:ep}:Pick<HealthSnapshot,'sender'|'senderEndpoint'>):boolean{
  if(peer.host!=='claude')return false;
  const id=peer.id;
  if(modDeliveryHeld(store,id)||claudeAutoHolds(store,peer)||detachedModConflict(store,id,peer.sessionId))return true;
  const refresh=store.setting<OwnedModRefresh>('modReloadRestart:'+id);
  if(refresh?.committed&&(modStopUnsettled(refresh)||modLaunchUnsettled(refresh)))return true;
  if(peer.owner==='nxbridge'){
    if(refresh?.sessionId===peer.sessionId&&refresh.code===MOD_RESUME_IDENTITY_HOLD)return true;
    if(refresh?.committed&&refresh.phase!=='ready'&&matchesModRefreshMember(refresh,peer,store.cooperationFor?.(id))){
      if(refresh.phase!=='failed')return true;
      if(!matchesModSource(refresh.source,ep)&&!(ep?.active&&ep.modRevision&&refresh.servingPriorMod&&
        matchesModSource(refresh.servingPriorMod,ep)&&matchModRefreshPermissions(refresh.permissions,modRefreshPermissions(ep))==='same'))return true;
    }
    const recovery=store.setting<ManagedIncident>('managedRecovery:'+id);
    if(recovery?.state==='recovering'&&recovery.sessionId===peer.sessionId)return true;
    const migration=store.setting<TransportMigration>('transportMigration:'+id);
    if(migration?.state==='restarting'&&migration.sessionId===peer.sessionId)return true;
  }

  if(!ep?.pid||!ep.procStart)return false;
  const same=(source?:Pick<ReloadSource,'pid'|'procStart'>)=>!!source&&source.pid===ep.pid&&source.procStart===ep.procStart;
  const keys=statement(db,`SELECT key FROM settings WHERE (key>='modCompact:' AND key<'modCompact;')
    OR (key>='modReload:' AND key<'modReload;' AND CASE WHEN json_valid(value) THEN
      json_extract(value,'$.progress.kind')='reserved' OR json_extract(value,'$.command') IS NOT NULL END)
    OR (key>='modReloadRestart:' AND key<'modReloadRestart;' AND CASE WHEN json_valid(value) THEN
      json_extract(value,'$.committed')=1 AND json_extract(value,'$.phase')<>'ready' END)`).all();
  for(const row of keys){
    const key=String(row.key),owner=key.slice(key.indexOf(':')+1);
    if(owner===id)continue;
    if(key.startsWith('modCompact:')){
      if(same(store.setting<{source:ReloadSource}>(key)?.source))return true;
    }else if(key.startsWith('modReload:')){
      const prior=reloadRecord(store,owner,Date.now());
      if(holdsInbox(prior)&&same(prior?.command?.source??(prior?.progress?.kind==='reserved'?prior.progress.source:undefined)))return true;
    }else{
      const prior=store.setting<OwnedModRefresh>(key);
      if(prior&&(modStopUnsettled(prior)&&same(prior.source)||modLaunchUnsettled(prior)&&same(prior.replacement)))return true;
    }
  }
  return false;
}
function healthStorage(db:DatabaseSync,value?:HealthDeliverySnapshot):SnapshotStorage{
  const getPeer=(id:string)=>{const row=statement(db,'SELECT data FROM peers WHERE id=?').get(id);return row?JSON.parse(row.data as string) as Peer:undefined;};
  const rooms=ledgerVersion(db)===ROOM_SCHEMA_VERSION;
  return{transaction:fn=>fn(),getPeer,bindings:new SessionBindings(db,rooms),
    noticesHeld(){return !!value&&snapshotNoticesHeld(db,this,value);},
    activeEndpoints:id=>snapshotEndpoints(db,id).filter(e=>e.active),
    pairFor:id=>value&&!value.pair.archived&&(value.pair.claude===id||value.pair.codex===id)?value.pair:undefined,
    cooperationFor:id=>{
      if(!rooms)return value&&!value.pair.archived&&(value.pair.claude===id||value.pair.codex===id)
        ?{kind:'pair',id:value.pair.id,paused:value.pair.paused,membershipId:null}:undefined;
      const row=statement(db,`SELECT r.id,r.kind,r.paused,m.id AS membershipId FROM room_members m JOIN rooms r ON r.id=m.room_id
        WHERE m.peer_id=? AND m.left_at IS NULL AND r.archived=0`).get(id);
      if(row)return{id:String(row.id),kind:row.kind as CooperationMembership['kind'],paused:!!row.paused,membershipId:String(row.membershipId)};
    },
    ...(value?{deliveryDependencySince:(pairId:string,recipient:string)=>pairId===value.pair.id&&recipient===value.partner.id?value.dependencySince:undefined}:{}),
    setting:<V>(key:string)=>{const r=statement(db,'SELECT value FROM settings WHERE key=?').get(key);return r?JSON.parse(r.value as string) as V:undefined;},
    setSetting:(key,value)=>writeSetting(db,key,value),event:(type,data)=>{statement(db,'INSERT INTO events(created_at,type,data) VALUES(?,?,?)').run(Date.now(),type,JSON.stringify(data));}};
}

export function updateHealthSnapshot<T>(home:string,host:Host,sessionId:string,contextKey:string|undefined,work:(health:DeliveryHealth,value:HealthDeliverySnapshot,storage:SnapshotStorage)=>T,native?:{pid:number;procStart:string},purpose:'monitor'|'receipt'='monitor'):T|undefined{
  const db=openHealthDatabase(home,false);if(!db)return;
  try{
    beginHealthWrite(db,'health.update');requireSqliteTransaction(db,true);
    const sender=snapshotSender(db,host,sessionId,native),current=sender&&snapshot(db,sender,sessionId,contextKey,purpose);
    if(!current)return;
    const session=assertSnapshotSession(current),value=deliverySnapshot(db,current),storage=healthStorage(db,value),health=new DeliveryHealth(storage);

    if(session)health.bindForegroundWindow(id=>!!storage.setting('takeover:'+id)||claudeForegroundWindow(current.sender,current.senderEndpoint!,session));
    const result=work(health,value,storage);assertSqliteTransaction(db);db.exec(                          embeddedSource("sql", `COMMIT`));return result;
  }catch(error){throw storageError(error,'health.update');}finally{rollbackSqlite(db);db.close();}
}


export function withRoomOutageWindow<T>(home:string,prior:RoomHealthSnapshot,native:{pid:number;procStart:string},
  work:(current:RoomHealthSnapshot,storage:SnapshotStorage,held:boolean)=>T,contextKey?:string,hook?:CodexRoomHook,store?:Store):T|undefined{
  const run=(db:DatabaseSync)=>{
    const {host,sessionId,id}=prior.sender;
    const sender=snapshotSender(db,host,sessionId!,native,hook);
    const room=sender?.id===id&&sender.owner==='user'&&roomMembership(db,id);
    if(!room||room.paused||!sender)return;
    const current=host==='claude'?roomSnapshot(db,sender,room,sessionId!,native,prior.binding)?.value:
      hook&&codexRoomSnapshot(db,sender,room,sessionId!,native,contextKey,hook,prior.binding);
    if(!current||current.scope!==prior.scope||current.senderEndpoint.deliveryRevision!==prior.senderEndpoint.deliveryRevision||
      current.senderEndpoint.bindingEpoch!==current.binding?.epoch)return;
    const storage=healthStorage(db);
    return work(current,storage,snapshotNoticesHeld(db,storage,current));
  };
  if(store)return store.transaction(()=>store.readSnapshot(run));
  const db=openHealthDatabase(home,false);if(!db)return;
  try{
    beginHealthWrite(db,'health.room_outage');requireSqliteTransaction(db,true);
    const result=run(db);
    assertSqliteTransaction(db);db.exec(                          embeddedSource("sql", `COMMIT`));return result;
  }catch(error){throw storageError(error,'health.room_outage');}finally{rollbackSqlite(db);db.close();}
}


export function acknowledgeRoomHealthNotice(home:string,sessionId:string,native:{pid:number;procStart:string},binding:NonNullable<Actor['binding']>,
  id:string,state:RuntimeNotice['state'],error?:string,attemptId?:string):boolean{
  const db=openHealthDatabase(home,false);if(!db)return false;
  try{
    beginHealthWrite(db,'health.room_ack');requireSqliteTransaction(db,true);
    const sender=snapshotSender(db,'claude',sessionId,native),room=sender&&roomMembership(db,sender.id);
    const snapshot=sender&&room&&roomSnapshot(db,sender,room,sessionId,native,binding);
    if(!snapshot)return false;
    const {value:current,session}=snapshot,storage=healthStorage(db),health=new DeliveryHealth(storage);
    if(session)health.bindForegroundWindow(id=>!!storage.setting('takeover:'+id)||claudeForegroundWindow(current.sender,current.senderEndpoint,session));
    const rotation=!attemptId&&state==='submitted'&&!!statement(db,`UPDATE context_notices SET acknowledged=1
      WHERE id=? AND pair_id=? AND recipient_membership_id=? AND acknowledged=2`).run(id,current.roomId,current.membershipId).changes;
    const result=rotation||health.acknowledgePassiveRoomNotice(current.roomId,current.sender.id,current.scope,id,state,error,attemptId);
    assertSqliteTransaction(db);db.exec(                          embeddedSource("sql", `COMMIT`));return result;
  }catch(error){throw storageError(error,'health.room_ack');}finally{rollbackSqlite(db);db.close();}
}

export function acknowledgeContextSnapshot(home:string,host:Host,sessionId:string,native:{pid:number;procStart:string},id:string,contextKey?:string):void{
  const db=openHealthDatabase(home,false);if(!db)return;
  try{
    beginHealthWrite(db,'health.ack');const sender=snapshotSender(db,host,sessionId,native),value=sender&&snapshot(db,sender,sessionId,contextKey);
    const recorded=value?.senderEndpoint?.native??value?.senderEndpoint;
    if(value&&recorded?.pid===native.pid&&recorded.procStart===native.procStart){assertSnapshotSession(value);db.prepare(                          embeddedSource("sql", `UPDATE context_notices SET acknowledged=1 WHERE id=? AND recipient=? AND pair_id=?`)).run(id,value.sender.id,value.pair.id);}
    db.exec(                          embeddedSource("sql", `COMMIT`));
  }catch(error){throw storageError(error,'health.ack');}finally{rollbackSqlite(db);db.close();}
}
