import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdirSync,renameSync,symlinkSync,unlinkSync,writeFileSync} from 'node:fs';
import path from 'node:path';
import test,{type TestContext} from 'node:test';
import {agyHistoryCandidate,verifyAgyHistoryMissing} from '../broker/rooms/agy-history.js';
import {HistoryAvailability} from '../broker/recovery/unavailable-history.js';
import {DeliveryHealth} from '../broker/health/delivery.js';
import {providerPauseFact} from '../broker/health/provider-pause.js';
import {projectStatus} from '../broker/health/status-projection.js';
import {agyStatusText} from '../integration/room-copy.js';
import {agyStatusKey} from '../broker/rooms/agy-receipt.js';
import type {AgyRoomPorts,StoredAgyRoomStatus} from '../broker/rooms/agy-runtime.js';
import {pinAgyTranscriptRoot} from '../hosts/agy/hook-bundle.js';
import {AgyRuntimeRecords,encodeTranscriptRoot,type AgyRuntimeRecord} from '../hosts/agy/runtime-record.js';
import {processIdentity} from '../process/process.js';
import type {BridgeError} from '../shared/errors.js';
import {Store} from '../storage/store.js';
import {fixture,restartFixture,until} from './support/agy-field.js';
import {fixture as brokerFixture} from './support/broker-fixture.js';
import {registration} from './support/registration.js';
import {temporary} from './support/temporary.js';

function nativeStores(home:string){
  const root=path.join(home,'.gemini','antigravity-cli');
  const brain=path.join(root,'brain'),conversations=path.join(root,'conversations');
  mkdirSync(brain,{recursive:true});
  mkdirSync(conversations,{recursive:true});
  return{root,brain,conversations};
}

function legacy(t:TestContext,broker?:ReturnType<typeof brokerFixture>){
  const home=broker?.broker.home??temporary(t),dirs=nativeStores(home),store=broker?.store??new Store(':memory:');
  if(!broker)t.after(()=>store.close());
  const sid=randomUUID(),generation=randomUUID(),sender=store.register(registration('codex','sender',{cwd:home}));
  const peer=store.updatePeer(store.placeholder('agy',home).id,{sessionId:sid,state:'offline'});
  const room=store.rooms.create([sender.id,peer.id]);
  const scope={memberId:peer.id,roomId:room.id,membershipId:store.rooms.membership(room.id,peer.id)!.id};
  const records=new AgyRuntimeRecords(home),record:AgyRuntimeRecord={version:1,scope,generation,sessionId:sid,
    ownerMode:'acp',phase:'closed',cwd:home,executable:process.execPath,process:{pid:2_000_000_000,startedAt:'1'},
    transcriptRoot:encodeTranscriptRoot(pinAgyTranscriptRoot(dirs.root))};
  records.set(record);
  store.saveEndpoint({peerId:peer.id,epoch:generation,runtimeId:generation,pid:record.process!.pid,procStart:record.process!.startedAt,
    address:'agy:'+generation,mode:'agy-acp',active:false,seenAt:Date.now()});
  const code='agy_open_unverified',status:StoredAgyRoomStatus={memberId:peer.id,membershipId:scope.membershipId,state:'offline',code,
    turnFailure:{phase:'open',code,partial:false,at:Date.now()}};
  store.setSetting(agyStatusKey(peer.id),status);
  const key=agyHistoryCandidate(store,peer)!;
  assert.ok(key);
  const check=()=>verifyAgyHistoryMissing(store,home,peer,key);
  return{...dirs,home,store,peer,sid,records,record,scope,status,key,check};
}

test('Gemini 仅核验中或确认缺失时抑制打开失败，发现同名痕迹后恢复提醒并继续复核',async t=>{
  const {store,home,peer,conversations,sid,scope,status}=legacy(t);
  const history=new HistoryAvailability(store,{home,holder:async()=>assert.fail('Gemini 应根据自己的持有者记录核验'),
    enabled:()=>true,authorized:()=>false,blocked:()=>false});
  const sender=store.cooperationMembers(scope.roomId).find(id=>id!==peer.id)!;
  store.updatePeer(sender,{owner:'nxbridge'});
  const health=new DeliveryHealth(store,undefined,id=>!!history.view(store.peer(id)));
  const wake=()=>health.canWake(sender,{subjectId:peer.id,source:'pair_anomaly',kind:'room:health:'+peer.id+':turn_failed',tier:4,wake:true});
  assert.equal(history.view(peer)?.state,'checking');
  assert.equal(history.held(peer.id),true);
  assert.equal(wake(),false);
  await history.review(peer);
  assert.equal(history.view(peer)?.state,'missing');
  assert.equal(wake(),false);
  const trace=path.join(conversations,sid+'.db-wal');
  writeFileSync(trace,'');
  const review=await history.review(peer,undefined,true);
  assert.equal(review?.current,undefined,'同名旁文件不能授权恢复');
  assert.equal(history.view(peer),undefined);
  assert.equal(history.held(peer.id),false);
  assert.equal(wake(),true);
  assert.deepEqual(store.setting(agyStatusKey(peer.id)),status);
  assert.equal(store.peer(peer.id).sessionId,sid);
  unlinkSync(trace);
  t.mock.timers.enable({apis:['Date'],now:Date.now()+600_000});
  await history.review(peer);
  assert.equal(history.view(peer)?.state,'missing');
});

test('Gemini 未找回原会话时不能接管或转交，显式打开会先核对刚放回的记录',async t=>{
  const f=brokerFixture(t,{agyRooms:true}),{broker,store}=f;
  const {peer,status,scope,conversations,sid}=legacy(t,f);
  const saved={...status,providerReview:{sessionId:sid,turnId:'原轮次',boundary:null}};
  store.setSetting(agyStatusKey(peer.id),saved);
  const target={host:'agy',peer_id:peer.id,agy_gate:true,window_gate:true};
  const candidates=async()=>(await broker.dispatch('open.candidates',{host:'agy',cwd:peer.cwd,include_all:true}) as
    {candidates:{member_id:string}[]}).candidates.map(row=>row.member_id);
  assert.deepEqual(await candidates(),[]);
  for(const method of ['open','hosting.release']){
    await assert.rejects(broker.dispatch(method,target),(error:BridgeError)=>{
      assert.equal(error.code,'history_unavailable');
      assert.ok(error.message.includes('nxbridge room leave --room '+scope.roomId+' --member '+peer.id));
      return true;
    });
    assert.equal(store.rawSetting('takeover:'+peer.id),undefined);
    assert.deepEqual(store.setting(agyStatusKey(peer.id)),saved);
    assert.equal(broker.deletedSessions.availability.view(peer)?.state,'missing');
  }
  assert.deepEqual(await candidates(),[]);
  writeFileSync(path.join(conversations,sid+'.db'),'');

  await assert.rejects(broker.dispatch('open',target),{code:'process_identity_unknown'});
  assert.deepEqual(await candidates(),[peer.id]);
});

test('Gemini 更改启动设置后只显示核对原设置的步骤，独立的额度提醒仍然生效',async t=>{
  const f=brokerFixture(t,{agyRooms:true}),history=f.broker.deletedSessions.availability;
  const {store,peer,scope,status,conversations,sid}=legacy(t,f),code='agy_session_not_found_after_reconfig';
  const failure={code,phase:'open' as const,partial:false,at:Date.now()};
  const pause={kind:'unconfirmed' as const,observedAt:failure.at,attempts:1,configFingerprint:'previous'};
  const changed={...status,state:'held' as const,code,turnFailure:failure};
  store.setSetting(agyStatusKey(peer.id),changed);
  const health=new DeliveryHealth(store,undefined,id=>!!history.view(store.peer(id)));
  const alert={subjectId:peer.id,source:'pair_anomaly',kind:'room:health:'+peer.id+':provider_pause',tier:4,wake:true} as const;
  const sender=store.cooperationMembers(scope.roomId).find(id=>id!==peer.id)!;
  const wake=(kind:'unconfirmed'|'quota')=>health.canWake(sender,{...alert,factKey:providerPauseFact(peer,{kind,observedAt:failure.at})});
  store.updatePeer(sender,{owner:'nxbridge'});
  const agy={...changed,since:failure.at,providerPause:pause};
  const problems=(state:'checking'|'missing'|'unknown',active:boolean)=>projectStatus({room:{kind:'room',id:scope.roomId,paused:false},
    members:[{member_id:peer.id,address:'Gemini',name:'Gemini',host:'agy',state:'unknown',enabled:true,
      history:{state,active,since:failure.at}},{member_id:sender,address:'Claude',name:'Claude',host:'claude',state:'ready',enabled:true}],
    agy:{...agy,status_text:agyStatusText({...agy,now:failure.at})},
    blockedWakes:[{subjectId:peer.id,recipientId:sender,failed:true,reason:'policy'}]},failure.at+600_000)
    .problems.filter(row=>row.member_id===peer.id&&!row.quiet);
  assert.deepEqual(problems('checking',false).map(row=>row.code),['history_check']);
  for(const state of ['missing','unknown'] as const){
    if(state==='unknown')writeFileSync(path.join(conversations,sid+'.db'),'');
    await history.review(peer,undefined,true);
    assert.equal(history.view(peer)?.state,state);
    assert.equal(wake('unconfirmed'),false);
    assert.equal(wake('quota'),true);
    assert.deepEqual(problems(state,false),[],'空闲时不会长期误报正在自动核验');
    const rows=problems(state,true);
    assert.deepEqual(rows.map(row=>row.code),['history_reconfigured']);
    assert.match(rows[0]!.zh,/恢复原来的账号.*nxbridge on agy/);
  }
});

test('Gemini 旧版恢复失败必须核实整个原库，目录不可读、已迁走或任何同会话痕迹都不算缺失',async t=>{
  const f=legacy(t);
  assert.equal(await f.check(),true);
  for(const suffix of ['.db','.db-shm','.db-wal','.pb','.future']){
    const file=path.join(f.conversations,f.sid+suffix);
    writeFileSync(file,'');
    assert.equal(await f.check(),false,suffix);
    unlinkSync(file);
  }
  const session=path.join(f.brain,f.sid);
  mkdirSync(session);
  assert.equal(await f.check(),false,'保留会话目录，不能因普通版日志不在而判定丢失');
  renameSync(session,path.join(f.brain,randomUUID()));
  assert.equal(await f.check(),true);
  renameSync(f.conversations,path.join(f.root,'moved'));
  assert.equal(await f.check(),false);
  symlinkSync(f.brain,f.conversations,process.platform==='win32'?'junction':'dir');
  assert.equal(await f.check(),false);
  assert.deepEqual(f.records.get(f.scope),f.record);
  assert.deepEqual(f.store.setting(agyStatusKey(f.peer.id)),f.status);
});

test('Gemini 未核实原进程退出、持有者隔离、前台或换代都使旧的缺失证据失效',async t=>{
  const f=legacy(t),{records,record,scope,store,peer}=f;
  for(const change of [
    {phase:'opening'},{ownerMode:'foreground'},{startFence:{generation:randomUUID()}},{closeUnverified:true},
    {sessionId:randomUUID()},{generation:randomUUID()},{transcriptRoot:{...record.transcriptRoot!,ino:'0'}},
  ] satisfies Partial<AgyRuntimeRecord>[]){
    records.set({...record,...change});
    assert.equal(await f.check(),false);
  }
  records.set(record);
  const current=await processIdentity(process.pid);
  const endpoint=store.endpoints(peer.id)[0]!;
  store.saveEndpoint({...endpoint,pid:current.pid,procStart:current.startedAt});
  records.set({...record,process:current});
  assert.equal(await verifyAgyHistoryMissing(store,f.home,peer,agyHistoryCandidate(store,peer)!),false);
  records.set(record);
  store.saveEndpoint(endpoint);
  assert.equal(await f.check(),true);
  const late=f.check();
  records.set({...record,startFence:{generation:randomUUID()}});
  assert.equal(await late,false);
  assert.ok(records.get(scope)?.startFence);
  records.set(record);
  store.setSetting('agyCustody:'+record.generation,{host:{scope}});
  assert.equal(await f.check(),false);
  store.deleteSetting('agyCustody:'+record.generation);
  store.setSetting('takeover:'+peer.id,{sessionId:f.sid});
  assert.equal(agyHistoryCandidate(store,peer),undefined);
  store.deleteSetting('takeover:'+peer.id);
  const later=f.check();
  store.updatePeer(peer.id,{sessionId:randomUUID()});
  assert.equal(await later,false);
});

test('Gemini 仅有错误码、回执不明、非打开阶段和其他资格的拒绝都不能成为原会话证据',t=>{
  const {store,peer,status}=legacy(t),failure=status.turnFailure!;
  for(const value of [
    {...status,turnFailure:undefined},
    {...status,turnFailure:{...failure,resumeRejection:null}},
    {...status,turnFailure:{...failure,phase:'turn'}},
    {...status,turnFailure:{...failure,resumeRejection:{sessionId:randomUUID(),generation:randomUUID()}}},
    {...status,membershipId:randomUUID()},
    {...status,rearmRequest:{sessionId:peer.sessionId}},
  ] satisfies StoredAgyRoomStatus[]){
    store.setSetting(agyStatusKey(peer.id),value);
    assert.equal(agyHistoryCandidate(store,peer),undefined);
  }
});

test('Gemini 明确拒绝后按原资格暂停自动唤醒，消息留队，找回原记录后只恢复原 SID',async t=>{
  const f=fixture(t,'ok',true),{conversations}=nativeStores(f.home);
  const first=await f.start(),id=f.target.id;
  const original=f.store.peer(id),sid=original.sessionId!;
  const copy=f.store.rooms.deliveryFor(first.id,id);
  f.setMode('missing-session');
  const {runtime}=await restartFixture(t,f);
  const {ports,jobs}=runtime as unknown as {ports:AgyRoomPorts;jobs:Map<string,Promise<void>>};
  t.mock.method(ports,'wake',()=>{});
  const status=()=>runtime.status(f.room.id)!;
  runtime.poll();
  await until(()=>status().turnFailure?.code==='agy_open_unverified'&&!jobs.has(f.room.id));
  const peer=f.store.peer(id),stored=f.store.setting<StoredAgyRoomStatus>(agyStatusKey(id))!;
  assert.equal(stored.turnFailure?.resumeRejection?.sessionId,sid);
  assert.doesNotMatch(JSON.stringify([status(),f.store.events()]),/resumeRejection|transcriptRoot/);
  const key=agyHistoryCandidate(f.store,peer)!;
  assert.ok(key);
  const check=()=>verifyAgyHistoryMissing(f.store,f.home,peer,key);
  let missing=await check();
  assert.equal(missing,true);
  ports.historyMissing=current=>missing&&agyHistoryCandidate(f.store,current)===key;
  const prior=f.messages();
  f.due();
  runtime.poll();
  assert.equal(jobs.has(f.room.id),false);
  const pending=f.send();
  runtime.poll();
  assert.equal(jobs.has(f.room.id),false);
  assert.deepEqual(f.messages(),prior);
  assert.equal(f.store.rooms.deliveryFor(pending.id,id)?.state,'accepted');
  assert.equal(f.store.rooms.deliveryFor(pending.id,id)?.attempts,0);
  assert.equal(f.store.peer(id).permission,original.permission);
  writeFileSync(path.join(conversations,sid+'.db'),'');
  missing=await check();
  assert.equal(missing,false);
  f.setMode('ok');
  runtime.poll();
  await jobs.get(f.room.id);
  assert.equal(f.store.rooms.deliveryFor(pending.id,id)?.state,'contextObserved');
  assert.deepEqual(f.store.rooms.deliveryFor(first.id,id),copy);
  assert.equal(f.store.peer(id).sessionId,sid);
  assert.equal(agyHistoryCandidate(f.store,f.store.peer(id)),undefined);
  assert.equal(f.messages().filter(row=>row.method==='session/new').length,1);
  const attempts=f.messages().filter(row=>row.method==='session/resume');
  assert.equal(attempts.length,2);
  assert.ok(attempts.every(row=>row.params.sessionId===sid));
});
