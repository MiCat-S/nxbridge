import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import path from 'node:path';
import test,{type TestContext} from 'node:test';
import {managedRecoveryKey,type ManagedIncident} from '../broker/recovery/managed-recovery.js';
import {CLAUDE_RESUME_FLAG_HOLD} from '../hosts/claude/claude-resume.js';
import {saveNativeOwnership} from '../process/owned-native.js';
import {BridgeError} from '../shared/errors.js';
import {Store} from '../storage/store.js';
import type {Peer} from '../types.js';
import {fixture,lifecycle} from './support/broker-fixture.js';
import {registration} from './support/registration.js';

function roomFixture(t:TestContext){
  let now=Date.now();
  t.mock.method(Date,'now',()=>now);
  t.mock.method(performance,'now',()=>now);
  const {store,broker,c,x,claude}=fixture(t),members=lifecycle(broker),engine=broker.managedRecovery;
  const room=store.rooms.create([c.id,x.id,store.register(registration('codex','另一位成员')).id]);
  const peer=store.updatePeer(c.id,{owner:'nxbridge',state:'offline'}),id=peer.id;
  const incident=engine.observe(peer,store.cooperationFor(id)!,store.endpoint(id));
  store.deactivate(id);
  const advance=(ms:number)=>{now+=ms;};
  const reconnect=()=>store.adopt(id,registration('claude',peer.sessionId!,{state:'ready',
    endpoint:{mode:'claude-inbox',epoch:randomUUID(),address:broker.home,pid:process.pid,procStart:'test',configHome:broker.home}}));
  const patrol=async()=>{assert.equal(await members.schedulePairedRecovery(id,false),true);};
  const selector={actor:{host:x.host,sessionId:x.sessionId!,memberId:x.id,callId:'核对恢复'},target_member_id:id};
  return{store,broker,room,claude,members,engine,id,incident,advance,reconnect,patrol,selector};
}

for(const cause of ['claude_native_recovery_waiting','session_not_found','pending','exhausted'])
test('房间 Claude 自行重新登记并连续可达一分钟后结束原事故 '+cause,async t=>{
  const {store,engine,id,incident,advance,reconnect,patrol,claude}=roomFixture(t);
  if(cause==='exhausted'){
    for(const delay of [0,30000,120000]){
      advance(delay);engine.claim(incident);engine.settled(incident,new Error('本次启动失败'));
    }
    engine.claimRetry(incident,'入口已修复',incident.id);engine.settled(incident,new Error('仍不可达'));
  }else if(cause!=='pending')engine.blocked(incident,new BridgeError(cause,'原会话等待恢复'));
  const current=reconnect();
  let online=false;
  claude.probe=async()=>({state:online?'reachable':'unknown',nativeState:online?'alive':'unknown',checked_at:Date.now(),reasons:[]});
  await patrol();
  assert.equal(engine.get(id)?.state,incident.state);
  online=true;
  for(let n=0;n<6;n++){await patrol();advance(10000);}
  assert.equal(engine.get(id)?.state,'ready');
  await patrol();
  const closed=engine.get(id)!;
  assert.equal(closed.state,'closed');assert.equal(closed.id,incident.id);
  assert.deepEqual(closed.attempts,incident.attempts);
  const later=engine.observe(current,store.cooperationFor(id)!,store.endpoint(id));
  assert.notEqual(later.id,incident.id);assert.notEqual(later.noticeId,incident.noticeId);
  assert.equal(later.openedAt,Date.now());assert.deepEqual(later.attempts,[]);
  assert.equal(claude.woken.length+claude.released.length+claude.created.length,0);
});

for(const hold of ['已认领','启动结果未知','停止已提交','启动参数待处理'])
test('健康端点不能解除未核销的恢复门禁 '+hold,async t=>{
  const {store,engine,id,incident,reconnect,advance,patrol,claude}=roomFixture(t);
  if(hold==='启动参数待处理'){
    engine.blocked(incident,new BridgeError(CLAUDE_RESUME_FLAG_HOLD,'等待修正'),{code:CLAUDE_RESUME_FLAG_HOLD,fingerprint:'原命令'});
  }else if(hold==='停止已提交'){
    engine.blocked(incident,new BridgeError('claude_native_recovery_waiting','原生预约核验中'));
    store.setSetting(managedRecoveryKey(id),{...incident,claudeStop:'submitted'});
  }else{
    engine.claim(incident);
    if(hold==='启动结果未知')engine.settled(incident,new Error('启动结果没有返回'),true);
  }
  const saved=engine.get(id)!;
  reconnect();
  const probe=t.mock.method(claude,'probe');
  for(let n=0;n<=6;n++){store.updatePeer(id,{state:n%2?'busy':'ready'});await patrol();advance(10000);}
  assert.deepEqual(engine.get(id),saved);
  assert.equal(probe.mock.callCount(),0);
  assert.equal(claude.released.length+claude.woken.length,0);
});

test('同一路由再启动一次后，一分钟从本次接回开始计算',async t=>{
  const {engine,id,incident,reconnect,advance,patrol}=roomFixture(t);
  reconnect();engine.settled(incident);
  for(let n=0;n<6;n++){await patrol();advance(10000);}
  engine.claim(incident);engine.settled(incident);
  await patrol();
  assert.equal(engine.get(id)?.state,'ready');
  for(let n=0;n<6;n++){advance(10000);await patrol();}
  assert.equal(engine.get(id)?.state,'closed');
});

test('房间上报离线打断稳定期，即使下一次巡检沿用原端点',async t=>{
  const {store,engine,id,incident,reconnect,advance,patrol}=roomFixture(t);
  reconnect();engine.settled(incident);
  for(let n=0;n<6;n++){await patrol();advance(9000);}
  store.updatePeer(id,{state:'offline'});await patrol();
  store.updatePeer(id,{state:'ready'});advance(1000);await patrol();
  advance(5000);await patrol();
  assert.equal(engine.get(id)?.state,'ready');
});

for(const kind of ['pair','room'])
test('协调器停止期间丢弃迟到的健康回执 '+kind,async t=>{
  const {store,broker,c,x,claude}=fixture(t),members=lifecycle(broker),engine=broker.managedRecovery;
  if(kind==='pair')store.pair(c.id,x.id);
  else store.rooms.create([c.id,x.id]);
  const peer=store.updatePeer(c.id,{owner:'nxbridge',state:'ready'});
  engine.observe(peer,store.cooperationFor(peer.id)!,store.endpoint(peer.id));
  const incident=engine.get(peer.id)!;
  let stopping:ReturnType<typeof broker.stop>|undefined;
  claude.probe=async()=>{
    stopping=broker.stop();
    return{state:'reachable',nativeState:'alive',checked_at:Date.now(),reasons:[]};
  };
  await members.schedulePairedRecovery(peer.id,false);
  assert.ok(stopping);await stopping;
  assert.deepEqual(engine.get(peer.id),incident);
  assert.equal(claude.woken.length+claude.released.length,0);
});

test('同一房间重入保留未知启动与原生预约编号，用当前成员资格重新报告',async t=>{
  const {engine,store,broker,id,room,incident,patrol,claude,members,selector}=roomFixture(t);
  const intent={version:1 as const,id:randomUUID(),home:broker.home,peerId:id,phase:'intent' as const,
    configHome:broker.home,sessionId:incident.sessionId,createdAt:Date.now()-31000};
  engine.claim(incident);saveNativeOwnership(intent);
  await patrol();
  const original=engine.get(id)!;
  assert.equal(original.state,'unknown');assert.equal(original.nativeIntentId,intent.id);
  store.rooms.leave(room.id,id);
  assert.equal(engine.get(id)?.detached,true);
  const joined=store.rooms.join(room.id,id);
  store.updatePeer(id,{state:'ready'});
  await patrol();
  const current=engine.get(id)!;
  assert.notEqual(current.id,original.id);assert.notEqual(current.noticeId,original.noticeId);
  assert.equal(current.membershipId,joined.id);assert.equal(current.detached,undefined);
  assert.equal(current.nativeIntentId,intent.id);assert.deepEqual(current.attempts,original.attempts);
  assert.equal(current.state,'unknown');assert.equal(current.preconditionCode,'claude_release_unresolved');
  assert.equal(store.peer(id).state,'unknown');assert.equal(members.recoveryStatus(store.peer(id))?.incident_id,current.id);
  engine.absent(current);engine.settled(current);
  assert.deepEqual(engine.get(id),current);
  assert.equal(current.state,'unknown');assert.equal(current.attempts.at(-1)?.state,'unknown');
  await assert.rejects(broker.dispatch('partner.recover',{...selector,incident_id:original.id}),{code:'incident_changed'});
  const result=await broker.dispatch('partner.recover',selector) as {incident:{id:string}};
  assert.equal(result.incident.id,current.id);
  assert.throws(()=>engine.claim(current),{code:'recovery_uncertain'});
  assert.equal(claude.released.length+claude.woken.length,0);
});

for(const submitted of [false,true])
test('离房撤销停止表单，仅保留已提交的停止凭证 '+submitted,async t=>{
  const {engine,store,id,room,incident,members,selector}=roomFixture(t);
  engine.blocked(incident,new BridgeError('claude_native_recovery_waiting','等待原预约'));
  const caller=selector.actor.memberId;
  store.setSetting(managedRecoveryKey(id),{...incident,claudeStop:submitted?'submitted':'asked',
    claudeStopExpiresAt:Date.now()+300000,claudeStopRequest:{requestId:randomUUID(),callerId:caller,scope:'原房间',
      revision:'原证据',origin:{peerId:caller,sessionId:selector.actor.sessionId,endpointEpoch:store.endpoint(caller)!.epoch}}});
  store.rooms.leave(room.id,id);
  const detached=engine.get(id)!;
  assert.equal(detached.detached,true);assert.equal(detached.state,submitted?'blocked':'closed');
  assert.equal(detached.claudeStop,submitted?'submitted':undefined);
  assert.equal(detached.claudeStopRequest,undefined);assert.equal(detached.claudeStopExpiresAt,undefined);
  await members.reconcileMembersAtStartup(peer=>store.endpoint(peer));
  assert.deepEqual(engine.get(id),detached);
  if(submitted){
    engine.retiredClaudeStop(id,incident.id);
    assert.equal(engine.get(id)?.state,'closed');
  }
});

test('配对升房后原成员编号不变，旧事故不得发布通知或返回给新房间',async t=>{
  const {store,broker,c,x}=fixture(t),engine=broker.managedRecovery;
  const pair=store.pair(c.id,x.id),peer=store.updatePeer(c.id,{owner:'nxbridge'});
  const incident=engine.observe(peer,pair,store.endpoint(c.id));
  engine.claim(incident);engine.settled(incident,new Error('原配对的启动结果未知'),true);
  store.rooms.adoptPair(pair.id,store.rooms.room(pair.id)!.revision);
  assert.equal(store.cooperationFor(c.id)?.membershipId,incident.membershipId);
  const selector={actor:{host:x.host,sessionId:x.sessionId!,callId:'旧资格'},target_member_id:c.id,incident_id:incident.id,action:'result'};
  const members=lifecycle(broker) as unknown as {publishRecovery(incident:ManagedIncident,peer:Peer,did:string):void};
  for(const stale of [engine.get(c.id)!,incident]){
    store.setSetting(managedRecoveryKey(c.id),stale);
    members.publishRecovery(stale,peer,'原配对的迟到结果');
    assert.equal(engine.get(c.id)?.notice,undefined);
    await assert.rejects(broker.dispatch('partner.recover',selector),{code:'incident_changed'});
  }
});

test('旧房间的恢复预览不能在异步核验后读到重入成员的新事故',async t=>{
  const {store,room,id,engine,incident,broker,selector}=roomFixture(t);
  const request=broker.dispatch('partner.recover',selector);
  store.rooms.leave(room.id,id);store.rooms.join(room.id,id);
  const next=engine.observe(store.peer(id),store.cooperationFor(id)!);
  assert.notEqual(next.id,incident.id);
  await assert.rejects(request,{code:'incident_changed'});
});

test('升级清理离房时已关闭的旧问题，不能从旧回执恢复停止授权',async t=>{
  const {store,broker,c,x}=fixture(t,{},undefined,false,'disk');
  const room=store.rooms.create([c.id,x.id]),peer=store.updatePeer(c.id,{owner:'nxbridge'});
  const old=broker.managedRecovery.observe(peer,store.cooperationFor(c.id)!,store.endpoint(c.id));
  store.rooms.leave(room.id,c.id);
  const key=managedRecoveryKey(c.id),detached=broker.managedRecovery.get(c.id)!;
  store.setSetting(key,{...detached,claudeStop:'asked',claudeStopExpiresAt:Date.now()+300000});
  const handle='abc00001',native={pid:123,startedAt:'123'},id=randomUUID(),sessionId=old.sessionId,configHome=broker.home;
  saveNativeOwnership({version:1,id,home:broker.home,configHome,peerId:c.id,phase:'bound',createdAt:Date.now(),sessionId,handle,native,
    recoveryStop:{incidentId:old.id,target:{launchId:id,sessionId,handle,configHome,native,supervisor:{pid:456,startedAt:'456'}}}});
  const reopened=new Store(path.join(broker.home,'nxbridge.db'));
  try{assert.deepEqual(reopened.setting(key),detached);}finally{reopened.close();}
  await lifecycle(broker).reconcileMembersAtStartup(id=>store.endpoint(id));
  assert.deepEqual(broker.managedRecovery.get(c.id),detached);
});

test('已提交的 Claude 停止和 Codex 回收不能移交给另一会话或配置目录',t=>{
  const {store,broker,c,x}=fixture(t),engine=broker.managedRecovery,pair=store.pair(c.id,x.id);
  for(const peer of [c,x]){
    const old=engine.observe(peer,pair,store.endpoint(peer.id));
    if(peer.host==='claude')store.setSetting(managedRecoveryKey(c.id),{...old,claudeStop:'submitted'});
    else engine.updateRecycle(old,undefined,{phase:'preflight',step:'原回收',trigger:'native_thread_wedged',basis:{
      old:{runtimeId:'原后台',endpoint:'原地址',pid:1,procStart:'旧代次'},
      profile:{sourceId:'原后台',sessionId:peer.sessionId!,file:'原历史',settingsKey:'原配置'},
      decision:{revision:'原证据',facts:'原事实',work:{activeTurnIds:[],progress:'idle',roles:[],unresolved:[]},since:0,noticeId:'原通知',autoEligible:true}}});
    const before=engine.get(peer.id)!;
    assert.throws(()=>engine.observe({...peer,sessionId:'另一会话'},pair,store.endpoint(peer.id)),{code:'recovery_uncertain'});
    assert.throws(()=>engine.observe(peer,pair,undefined,{configHome:broker.home+'/another'}),{code:'recovery_uncertain'});
    assert.deepEqual(engine.get(peer.id),before);
  }
});
