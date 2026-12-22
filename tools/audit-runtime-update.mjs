
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {readFileSync,writeFileSync} from 'node:fs';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
import {parseArgs} from 'node:util';
import {parse} from 'smol-toml';
import {bridgeHome,codexHome} from '../dist/shared/local-paths.js';
import {loadConfig} from '../dist/config/load.js';
import {ROOM_SCHEMA_VERSION} from '../dist/shared/room-schema-version.js';
import {ledgerVersion} from '../dist/storage/schema-rooms.js';
import {prepareRetainedMessages} from '../dist/storage/retention.js';
import {readJson,sameDirectory} from '../dist/shared/files.js';
import {cacheBelongsTo,installedCacheDirectories} from '../dist/install/installation.js';
import {activeRuntime,fileHashes,pendingBrokerRuntime,verifyPublish} from '../dist/install/runtime-install.js';
import {comparePluginFiles,parseExpectedChanges,recordedCodexCache} from './expected-plugin-changes.mjs';

const terminal=new Set(['runtimeQueued','contextObserved','responded','refused','expired']);
function readGroups(db,protectedIds){

  return {
    rooms:db.prepare("SELECT id FROM rooms WHERE kind='room' AND archived=0 ORDER BY id").all(),
    members:db.prepare(`SELECT m.id,m.room_id AS roomId,m.peer_id AS peerId FROM room_members m
      JOIN rooms r ON r.id=m.room_id WHERE r.kind='room' AND r.archived=0 AND m.left_at IS NULL ORDER BY m.id`).all(),
    messages:db.prepare(`SELECT m.id,m.room_id AS roomId,m.sender_membership_id AS senderMembershipId,
      COALESCE(m.original_reply_to,m.in_reply_to) AS parentId FROM room_messages m
      JOIN rooms r ON r.id=m.room_id WHERE r.kind='room' ORDER BY m.id`).all()
      .map(row=>({...row,protected:protectedIds.has(row.id)})),
    copies:db.prepare(`SELECT d.message_id AS messageId,d.membership_id AS membershipId,d.peer_id AS peerId,d.state,d.eligibility
      FROM message_recipients d JOIN rooms r ON r.id=d.room_id WHERE r.kind='room' ORDER BY d.message_id,d.membership_id`).all(),
  };
}
export function readAuditState(home){
  const db=new DatabaseSync(path.join(home,'nxbridge.db'),{readOnly:true});
  try{
    const policy=loadConfig(home).retention;
    db.exec('PRAGMA temp_store=MEMORY; BEGIN');
    const rooms=ledgerVersion(db)===ROOM_SCHEMA_VERSION;

    prepareRetainedMessages(db,rooms,Date.now()-policy.historyMaxAgeMs,{...policy,maxMessages:0},true);
    const protectedIds=new Set(db.prepare('SELECT id FROM retained_messages').all().map(row=>row.id));
    return{
      pairs:db.prepare('SELECT id,claude,codex FROM pairs WHERE archived=0 ORDER BY id').all(),
      messages:db.prepare('SELECT id,state FROM messages ORDER BY id').all().map(row=>({...row,protected:protectedIds.has(row.id)})),
      ...(rooms?{groups:readGroups(db,protectedIds)}:{}),
    };
  }finally{db.close();}
}
function auditCache(home){
  const cache=recordedCodexCache(home,{cacheBelongsTo,readJson,sameDirectory});
  if(cache)return cache;

  const nativeHome=loadConfig(home).codexHome??codexHome();
  const [directory,...others]=installedCacheDirectories(nativeHome,'codex');
  assert.ok(directory&&!others.length&&cacheBelongsTo(directory,'codex',home),'无法确认本次安装唯一的 Codex 插件缓存');
  return {nativeHome,directory};
}
function snapshot(home){
  const {nativeHome,directory}=auditCache(home);
  const files=fileHashes(directory);assert.ok(Object.keys(files).length,'无法读取已安装的 Codex 插件文件');

  return JSON.parse(JSON.stringify({owner:'nxbridge-update-audit-v1',at:new Date().toISOString(),home,buildId:activeRuntime(home)?.buildId??null,bundle:{directory,files},hookTrust:parse(readFileSync(path.join(nativeHome,'config.toml'),'utf8')).hooks?.state??null,state:readAuditState(home)}));
}
function auditPluginFiles(before,after,changes){
  const expected=parseExpectedChanges(changes);
  if(!expected.size){
    assert.deepEqual(after.bundle.files,before.bundle.files,'运行时更新不能改变插件文件字节');
    return [];
  }
  const runtime=pendingBrokerRuntime(after.home,after.buildId);
  assert.ok(runtime,'--expected-change 需要能核验归属、入口且与更新后快照一致的活动运行时');
  const manifest=verifyPublish(path.dirname(runtime.entry));
  assert.equal(manifest.buildId,after.buildId,'活动运行时的发布清单与更新后快照不符');
  return comparePluginFiles(before.bundle.files,after.bundle.files,expected,manifest,'运行时更新不能改变未获准的插件文件字节');
}
function verifyGroups(before,after){

  if(before===undefined)return {groupAuditAvailable:false};
  assert.ok(after,'更新后无法核对原有多人房间');
  const rooms=new Set(after.rooms.map(row=>row.id)),members=new Map(after.members.map(row=>[row.id,row]));
  for(const room of before.rooms)assert.ok(rooms.has(room.id),'活动房间丢失 '+room.id);
  for(const member of before.members){
    const current=members.get(member.id);
    assert.ok(current?.roomId===member.roomId&&current.peerId===member.peerId,'活动房间成员资格丢失或改变 '+member.id);
  }
  const messages=new Map(after.messages.map(row=>[row.id,row])),removedUnprotectedGroupMessageIds=[];
  for(const message of before.messages){
    const current=messages.get(message.id);
    if(!current){
      assert.ok(!message.protected,'受保护的房间消息丢失 '+message.id);
      removedUnprotectedGroupMessageIds.push(message.id);
      continue;
    }
    assert.ok(current.roomId===message.roomId&&current.senderMembershipId===message.senderMembershipId&&
      current.parentId===message.parentId,'房间消息归属、发件资格或回复关联改变 '+message.id);
  }

  const key=row=>JSON.stringify([row.messageId,row.membershipId]);
  const copies=new Map(after.copies.map(row=>[key(row),row.peerId]));
  for(const copy of before.copies)if(messages.has(copy.messageId))
    assert.equal(copies.get(key(copy)),copy.peerId,'房间收件副本丢失或收件人改变 '+key(copy));
  return {groupAuditAvailable:true,groupRoomsBefore:before.rooms.length,groupRoomsAfter:after.rooms.length,
    groupMembersBefore:before.members.length,groupMembersAfter:after.members.length,
    groupMessagesBefore:before.messages.length,groupMessagesAfter:after.messages.length,
    groupCopiesBefore:before.copies.length,groupCopiesAfter:after.copies.length,removedUnprotectedGroupMessageIds};
}
export function verifyUpdateAudit(before,after,changes){
  assert.equal(before.owner,'nxbridge-update-audit-v1','更新前快照格式不符');
  assert.equal(after.owner,before.owner);
  assert.ok(sameDirectory(before.home,after.home),'两份快照必须属于同一个安装目录');
  assert.ok(sameDirectory(before.bundle.directory,after.bundle.directory),'插件缓存目录发生变化');
  const expectedChanges=auditPluginFiles(before,after,changes);
  assert.deepEqual(after.hookTrust,before.hookTrust,'运行时更新不能改变原生 hooks 信任');
  for(const pair of before.state.pairs)assert.deepEqual(after.state.pairs.find(row=>row.id===pair.id),pair,'原配对必须保留');
  const ids=new Set(after.state.messages.map(row=>row.id)),missing=before.state.messages.filter(row=>!ids.has(row.id));
  assert.deepEqual(missing.filter(row=>row.protected||!terminal.has(row.state)),[],'待处理消息及受保护的回复祖先必须保留');
  const groups=verifyGroups(before.state.groups,after.state.groups);
  return{beforeAt:before.at,afterAt:after.at,beforeBuildId:before.buildId,buildId:after.buildId,
    bundleUnchanged:!expectedChanges.length,...(expectedChanges.length?{expectedChanges}:{}),
    ...groups,
    hookTrustStateUnchanged:true,originalPairsPreserved:true,protectedMessagesPreserved:true,pairsBefore:before.state.pairs.length,pairsAfter:after.state.pairs.length,messagesBefore:before.state.messages.length,messagesAfter:after.state.messages.length,removedUnprotectedTerminalIds:missing.map(row=>row.id)};
}
const save=(file,value,exclusive=false)=>writeFileSync(file,JSON.stringify(value,null,2)+'\n',{encoding:'utf8',...(exclusive?{flag:'wx'}:{})});
async function main(){
  const {positionals,values}=parseArgs({allowPositionals:true,options:{'expected-change':{type:'string',multiple:true}}});
  const [mode,file]=positionals,changes=values['expected-change'];
  if(!['snapshot','verify'].includes(mode)||!file||positionals.length!==2||mode==='snapshot'&&changes)
    throw Error('用法：node tools/audit-runtime-update.mjs snapshot <更新前快照.json> | verify <更新前快照.json> [--expected-change <skills/相对路径.md>=<sha256>]...；先 npm run build。');
  const after=snapshot(bridgeHome());
  if(mode==='snapshot'){
    save(file,after,true);
    const {messages,groups}=after.state;
    console.log(JSON.stringify({snapshot:path.resolve(file),buildId:after.buildId,messages:messages.length,
      groupAuditAvailable:!!groups,groupMessages:groups?.messages.length,groupCopies:groups?.copies.length}));
    return;
  }
  const before=JSON.parse(readFileSync(file,'utf8')),afterFile=file+'.after.json',reportFile=file+'.report.json';

  save(afterFile,after);
  try{const result=verifyUpdateAudit(before,after,changes);save(reportFile,result);console.log(JSON.stringify({...result,afterFile,reportFile}));}
  catch(error){save(reportFile,{beforeFile:path.resolve(file),afterFile:path.resolve(afterFile),error:error.message});throw error;}
}
if(process.argv[1]&&import.meta.url===pathToFileURL(path.resolve(process.argv[1])).href)main().catch(error=>{console.error(error.message);process.exitCode=1;});
