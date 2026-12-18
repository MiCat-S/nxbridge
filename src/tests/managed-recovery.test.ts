import {claimDirectWindow} from './support/takeover-direct.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {QUIET_MS} from '../shared/status-visibility.js';
import { ManagedRecovery, managedRecoveryKey, recoveryUserStep, type ManagedIncident } from '../broker/recovery/managed-recovery.js';
import {BridgeError,RuntimeRecoveryHold} from '../shared/errors.js';
import {fixture, lifecycle} from './support/broker-fixture.js';
import {registration} from './support/registration.js';
import {windowRequest} from './support/takeover-controller.js';
import { Takeovers, recordManagedAdoption, foregroundMatchesTakeover } from '../broker/recovery/takeover.js';
import { writeHosting } from '../broker/recovery/session-hosting.js';
import {deliveryHealthKey,type RuntimeNotice} from '../broker/health/contracts.js';
import { RECYCLE_CLEANUP_USER_STEP, recycleOldUnknownUserStep } from '../broker/stuck-session-text.js';
import { beginNativeLaunch, saveNativeOwnership, nativeOwnership } from '../process/owned-native.js';
import type {ClaudeChildLaunchCause} from '../hosts/claude/claude-child.js';
import type {ClaudeAdapter} from '../hosts/claude/adapter.js';
import type {Endpoint,Peer} from '../types.js';
import {saveManagedRuntime} from '../hosts/managed-runtimes.js';
import {managedMarker} from '../install/installation.js';
import type {CodexRestartOptions} from '../hosts/codex/adapter.js';
import path from 'node:path';
import {MOD_REVISION} from '../mod-revision.js';
import {administrativeTarget} from '../broker/pairing/admin-target.js';

for(const previous of [false,true])test('停止前的文件等待不花恢复额度，真正提交停止前同步保留预约：'+(previous?'已有完成预约':'首次预约'),async t=>{
  let now=Date.now();t.mock.method(Date,'now',()=>now);
  const f=fixture(t),pair=f.store.pair(f.c.id,f.x.id),peer=f.store.updatePeer(f.x.id,{owner:'nxbridge',state:'ready'}),endpoint=f.store.endpoint(peer.id)!;
  saveManagedRuntime(f.broker.home,{id:randomUUID(),owner:managedMarker(f.broker.home),peerId:peer.id,sessionId:peer.sessionId!,kind:'owned',state:'ready',endpoint:endpoint.address,createdAt:now});
  const engine=f.broker.managedRecovery,used=previous?1:0;
  if(previous){const ready=engine.observe(peer,pair,endpoint);engine.claim(ready);engine.settled(ready);}
  const members=lifecycle(f.broker) as unknown as {
    hooks:{restartCodexTransport(peer:Peer,endpoint:Endpoint,options:CodexRestartOptions):Promise<unknown>};
    restartCodexTransport(peer:Peer,endpoint:Endpoint):Promise<void>;
  };
  let submitting=false,pendingCode='history_read_unverified';
  t.mock.method(members.hooks,'restartCodexTransport',async(_peer:Peer,_endpoint:Endpoint,options:CodexRestartOptions)=>{
    await options.beforeStop?.();
    assert.equal(engine.get(peer.id)?.attempts.length,used);
    if(!submitting)throw new RuntimeRecoveryHold(pendingCode,'原记录尚未发布完整');
    options.claimStop?.();
    const saved=f.broker.managedRecovery.get(peer.id)!;
    assert.equal(saved.pairId,pair.id);assert.equal(saved.state,'recovering');assert.equal(saved.attempts.at(-1)?.state,'claimed');
    throw new BridgeError('timeout','隔离停止回执暂未确认');
  });
  for(const code of ['history_read_unverified','restart_profile_pending_tail']){
    pendingCode=code;await members.restartCodexTransport(peer,endpoint);
    const incident=f.broker.managedRecovery.get(peer.id)!;
    assert.equal(incident.attempts.length,used);assert.equal(incident.preconditionCode,code);assert.equal(incident.state,'blocked');now+=31000;
  }
  submitting=true;await members.restartCodexTransport(peer,endpoint);
  const incident=f.broker.managedRecovery.get(peer.id)!;
  assert.equal(incident.state,'unknown');assert.equal(incident.attempts.length,used+1);assert.equal(incident.attempts.at(-1)?.state,'unknown');
  assert.equal(f.store.peer(peer.id).sessionId,peer.sessionId);assert.equal(f.codex.ensured,0);assert.equal(f.codex.created.length,0);
});

for(const kind of ['已领取','迁移','插件更新','前台交还','回执中断','成员变更','预检撤销'] as const)
test('适配器释放后只结清本次启动，仍核验原成员和提交代次：'+kind,async t=>{
  const f=fixture(t),pair=f.store.pair(f.c.id,f.x.id),members=lifecycle(f.broker),engine=f.broker.managedRecovery;
  const peer=f.store.updatePeer(f.c.id,{owner:'nxbridge',state:'offline'}),endpoint=f.store.endpoint(peer.id)!;
  const controls=f.broker.adapters.claude.nativeControls,options:NonNullable<Parameters<typeof members.prepare>[1]>={};
  let worker:string|undefined;
  if(kind==='已领取'||kind==='回执中断'||kind==='预检撤销')options.claimedAttempt=engine.claim(engine.observe(peer,pair,endpoint)).id;
  if(kind==='迁移'){
    const migrations=members.transportMigrations,migration=migrations.observe(peer,pair.id,endpoint,[endpoint.address])!;
    migrations.claim(migration,peer,endpoint,pair.id);migrations.launching(migration);options.migration=migration;
  }
  if(kind==='插件更新')options.modRefresh={guard:()=>{},claim:id=>{worker=id;}};
  f.store.deactivate(peer.id);
  const cause=kind==='前台交还'||kind==='成员变更'?'foreground-handback':undefined;
  let began=false;
  t.mock.method(f.claude,'wake',async(...[,,,beforeLaunch]:Parameters<ClaudeAdapter['wake']>)=>{
    await controls.run({memberId:peer.id,operation:'launch'},async begin=>{
      if(kind==='预检撤销'){assert.equal(controls.tryDrain(),true);controls.rollback();}
      await beforeLaunch!(cause,'worker',()=>{begin();began=true;});
    });
    assert.equal(controls.tryDrain(),false,'进程已登记，原预约仍待结算');
    if(kind==='回执中断')throw new BridgeError('handoff_retry','上游交接中断');
  });
  const discover=f.claude.discover.bind(f.claude);
  t.mock.method(f.claude,'discover',async(sessionId:string)=>{
    const input=(await discover(sessionId))!;
    if(kind==='成员变更')f.store.updatePeer(peer.id,{sessionId:'new-session'});
    return {...input,endpoint:{...input.endpoint,configHome:f.broker.home}};
  });
  const work=members.prepare(peer,options);
  if(kind==='回执中断'||kind==='预检撤销')await assert.rejects(work,{code:'handoff_retry'});
  else if(kind==='成员变更'){
    await assert.rejects(work,{code:'session_changed'});
    assert.equal(f.store.peer(peer.id).sessionId,'new-session');assert.equal(f.store.endpoint(peer.id),undefined);
  }else assert.equal(await work,cause);
  assert.equal(began,kind!=='预检撤销');assert.equal(controls.pending,undefined);
  assert.equal(worker,kind==='插件更新'?'worker':undefined);
  const attempts=engine.get(peer.id)?.attempts??[];
  if(options.claimedAttempt)assert.equal(attempts.at(-1)?.workerLaunchId,began?'worker':undefined);
  assert.deepEqual(attempts.map(a=>[a.id,a.state]),options.claimedAttempt?
    [[options.claimedAttempt,kind==='回执中断'?'unknown':kind==='预检撤销'?'claimed':'ready']]:[]);
  if(kind==='迁移')assert.equal(members.transportMigrations.get(peer.id)?.attempts,1);
});

for(const stage of ['旧版等待原因已丢失','退役清单暂时不可读','清理后的复查暂时失败'] as const)
test('房间重启后复核已提交的停止，只在同一原生事故清理完毕后恢复一次：'+stage,async t=>{
  const stale=stage==='旧版等待原因已丢失',retired=stage==='清理后的复查暂时失败';
  let now=Date.now();t.mock.method(Date,'now',()=>now);
  const f=fixture(t),{store,broker,c,x}=f,members=lifecycle(broker),engine=broker.managedRecovery;
  store.rooms.create([c.id,x.id]);
  const peer=store.updatePeer(c.id,{owner:'nxbridge',state:'offline'}),id=c.id;
  const incident=engine.observe(peer,store.cooperationFor(id)!,store.endpoint(id));
  store.deactivate(id);
  store.setSetting(managedRecoveryKey(id),{...incident,claudeStop:'submitted',...(stale?{}:{state:'blocked',preconditionCode:'claude_native_recovery_waiting'})});
  await members.reconcileMembersAtStartup(member=>store.endpoint(member));
  let checks=0;
  t.mock.method(f.claude,'wake',async(...[,,,beforeLaunch,affinity]:Parameters<ClaudeAdapter['wake']>)=>{
    checks++;
    const submitted=!retired||checks===1;
    assert.equal(affinity?.submittedStopId,submitted?incident.id:undefined);
    if(!stale&&!retired&&checks===1)throw new BridgeError('claude_native_retirement_waiting',stage);
    if(submitted){
      affinity!.retiredStop!('旧事故');
      assert.throws(()=>engine.claim(engine.get(id)!),{code:'recovery_uncertain'});
      affinity!.retiredStop!(incident.id);
    }
    if(retired&&checks===1)throw new BridgeError('claude_native_recovery_waiting',stage);
    await beforeLaunch!();
    assert.equal(engine.get(id)?.attempts.length,1);
  });
  await members.schedulePairedRecovery(id,false);
  if(!stale){
    assert.equal(engine.get(id)?.preconditionCode,'claude_native_recovery_waiting');
    assert.equal(engine.get(id)?.claudeStop,retired?undefined:'submitted');assert.equal(engine.get(id)?.attempts.length,0);
    now+=31000;await members.schedulePairedRecovery(id,false);
  }
  assert.equal(checks,stale?1:2);
  const result=engine.get(id)!;
  assert.equal(result.claudeStop,undefined);assert.equal(result.state,'ready');
  assert.equal(result.attempts.length,1);assert.equal(result.attempts[0]?.state,'ready');
  assert.equal(store.peer(id).sessionId,peer.sessionId);
});

test('原生登记晚到时复核同一启动，反复等待不耗尽额度；确认退出后才允许下次启动',async t=>{
  let now=Date.now();t.mock.method(Date,'now',()=>now);
  const f=fixture(t);f.store.pair(f.c.id,f.x.id);f.store.deactivate(f.c.id);
  const peer=f.store.updatePeer(f.c.id,{owner:'nxbridge',state:'offline'}),members=lifecycle(f.broker),engine=f.broker.managedRecovery;
  let spawned=false,published=false,launches=0;
  t.mock.method(f.claude,'wake',async(_peer:Peer,_endpoint:Endpoint|undefined,_signal:AbortSignal|undefined,beforeLaunch?:()=>Promise<void>)=>{
    if(!spawned){await beforeLaunch?.();spawned=true;launches++;}
    if(!published)throw new BridgeError('claude_session_unverified','原生登记还在写入');
  });
  const discover=f.claude.discover.bind(f.claude);
  t.mock.method(f.claude,'discover',async(sessionId:string)=>{
    const registration=await discover(sessionId);return registration&&{...registration,endpoint:{...registration.endpoint,configHome:f.broker.home}};
  });
  for(let check=0;check<4;check++){
    assert.equal(await members.recover(f.store.peer(peer.id)),false);
    const incident=engine.get(peer.id)!;
    assert.equal(incident.state,'unknown');assert.equal(incident.attempts.length,1);assert.equal(incident.attempts[0]?.state,'unknown');
    assert.match(members.recoveryStatus(f.store.peer(peer.id))?.user_step??'',/核对上次启动结果.*不要再次启动/);
    assert.equal(launches,1);now+=121000;
  }
  published=true;assert.equal(await members.recover(f.store.peer(peer.id)),true);
  const verified=engine.get(peer.id)!;
  assert.equal(verified.state,'ready');assert.equal(verified.attempts.length,1);assert.equal(verified.attempts[0]?.state,'ready');assert.equal(launches,1);

  published=false;f.store.deactivate(peer.id);f.store.updatePeer(peer.id,{state:'offline'});now+=1000;
  assert.equal(await members.recover(f.store.peer(peer.id)),false);
  const waiting=engine.get(peer.id)!;
  assert.equal(waiting.state,'blocked');assert.equal(waiting.preconditionCode,'claude_session_unverified');assert.equal(waiting.attempts[0]?.state,'ready');assert.equal(waiting.attempts.length,1);
  published=true;now+=31000;assert.equal(await members.recover(f.store.peer(peer.id)),true);assert.equal(launches,1);

  spawned=false;published=false;f.store.deactivate(peer.id);f.store.updatePeer(peer.id,{state:'offline'});now+=121000;
  assert.equal(await members.recover(f.store.peer(peer.id)),false);
  assert.equal(launches,2);assert.equal(engine.get(peer.id)?.attempts.length,2);assert.equal(engine.get(peer.id)?.attempts[0]?.state,'ready');
  spawned=false;now+=121000;
  assert.equal(await members.recover(f.store.peer(peer.id)),false);
  const replaced=engine.get(peer.id)!;
  assert.equal(launches,3);assert.equal(replaced.state,'unknown');assert.equal(replaced.attempts[1]?.state,'failed');assert.equal(replaced.attempts[2]?.state,'unknown');
});

test('订阅等待展示区分空闲与冷恢复未确认，旧通知不能覆盖当前操作提示',t=>{
  const f=fixture(t),pair=f.store.pair(f.c.id,f.x.id),engine=f.broker.managedRecovery,members=lifecycle(f.broker);
  const peer=f.store.updatePeer(f.x.id,{owner:'nxbridge',state:'offline'}),incident=engine.observe(peer,pair);
  const reason='原来的进程和消息都保留着，请由 Claude 核对恢复记录';
  for(const [evidence,expected] of [[undefined,'owned_subscription_waiting'],['loaded_unleased','owned_subscription_waiting_idle'],['cold_exhausted','owned_cold_resume_unconfirmed']] as const){
    engine.blocked(incident,Object.assign(new RuntimeRecoveryHold('owned_subscription_waiting',reason),{recycleEvidence:evidence}));
    assert.equal(engine.get(peer.id)?.preconditionCode,expected);assert.equal(engine.get(peer.id)?.attempts.length,0);
    const value=engine.get(peer.id)!;
    value.notice={incident_id:value.id,partner:peer.name,happened:'连接待核验',nxbridge_did:reason,user_step:'运行 nxbridge status 查看原因',msgs:{held:0,uncertain:0},wake:false};
    f.store.setSetting(managedRecoveryKey(peer.id),value);
    const status=members.recoveryStatus(peer)!;
    assert.equal(status.precondition,expected);assert.equal(status.user_step,evidence==='cold_exhausted'?reason:undefined);
  }
  engine.blocked(incident,new RuntimeRecoveryHold('takeover_unverified','等待窗口归属核验'));
  assert.equal(members.recoveryStatus(peer)?.user_step,undefined);
  for(const code of ['restart_profile_pending_tail','history_read_unverified','claude_session_unverified']){
    engine.blocked(incident,new RuntimeRecoveryHold(code,'等待原记录完整发布'));
    assert.equal(members.recoveryStatus(peer)?.precondition,code);
    assert.equal(members.recoveryStatus(peer)?.user_step,undefined);
    assert.equal(engine.get(peer.id)?.attempts.length,0);
  }
  for(const code of ['session_busy','runtime_workload_active']){
    engine.blocked(incident,new RuntimeRecoveryHold(code,'等待原会话空闲'));
    assert.equal(members.recoveryStatus(peer)?.user_step,undefined);
  }

  engine.blocked(incident,new BridgeError('precondition_failed','未知的启动条件'));
  assert.equal(members.recoveryStatus(peer)?.user_step,undefined);
});

for(const state of ['busy','ready'] as const)test('存活会话的订阅等待不误报掉线，状态投影一致并保留诊断：'+state,async t=>{
  let now=Date.now();t.mock.method(Date,'now',()=>now);
  const f=fixture(t),pair=f.store.pair(f.c.id,f.x.id),peer=f.store.updatePeer(f.x.id,{owner:'nxbridge',state}),engine=f.broker.managedRecovery,members=lifecycle(f.broker);
  const incident=engine.observe(peer,pair),endpoint=f.store.endpoint(peer.id)!;
  const binding=f.store.bindings.activate({host:'claude',configHome:path.resolve('/recovery-status'),pid:101,procStart:'native'},f.c.id,'c','verified');
  const own={...f.store.endpoint(f.c.id)!,pid:binding.pid,procStart:binding.procStart,modRevision:MOD_REVISION};f.store.saveEndpoint(own);
  const actor={host:'claude' as const,sessionId:'c',callId:'recovery-status',binding:{key:binding.key,epoch:binding.epoch}},receipt={sessionId:'c',native:{pid:binding.pid,procStart:binding.procStart},revision:MOD_REVISION};
  for(const evidence of [undefined,'loaded_unleased']){
    engine.blocked(incident,Object.assign(new RuntimeRecoveryHold('owned_subscription_waiting','订阅待重接'),{recycleEvidence:evidence}));
    const before=engine.get(peer.id)!;
    assert.equal(members.recoveryStatus(peer),undefined);
    const all=f.broker.status() as any,scoped=f.broker.status(actor) as any,fast=await(f.broker as any).modRead(actor,'status',receipt,own.epoch);
    assert.equal(all.peers.find((row:Peer)=>row.id===peer.id).recovery,undefined);
    assert.equal(scoped.partner.recovery,undefined);assert.equal(fast.partner.recovery,undefined);
    assert.equal(scoped.capabilities?.managedRecovery,undefined);
    assert.deepEqual(all.capabilities.managedRecovery,[{peer_id:peer.id,state:'blocked',precondition:before.preconditionCode,attempts:0,since:before.openedAt}]);
    assert.deepEqual(engine.get(peer.id),before);
    assert.equal(members.recoveryStatus({...peer,state:'offline'})?.precondition,before.preconditionCode);
    f.store.saveEndpoint({...endpoint,native:{pid:2147483647,procStart:'dead'}});
    assert.equal(members.recoveryStatus(peer)?.precondition,before.preconditionCode,'原生进程已退出，不能借存活包装进程隐藏故障');
    f.store.deactivate(peer.id);assert.equal(members.recoveryStatus(peer)?.precondition,before.preconditionCode);
    f.store.saveEndpoint(endpoint);
  }
  now+=300000;
  const global=f.broker.status() as any,local=f.broker.status(actor) as any,mod=await(f.broker as any).modRead(actor,'status',receipt,own.epoch);
  for(const view of [global,global.pairs[0],local]){
    const rows=view.problems.filter((row:any)=>row.member_id===peer.id&&row.zh.includes('调用工具时收消息'));
    assert.equal(rows.length,1);assert.equal(rows[0].since,incident.openedAt);
    assert.match(rows[0].zh,/5 分钟/);
  }
  assert.deepEqual(mod.status_bar,local.status_bar);
  assert.match(mod.status_bar.info,/调用工具时收消息/);
  engine.blocked(incident,Object.assign(new RuntimeRecoveryHold('owned_subscription_waiting','冷恢复未确认'),{recycleEvidence:'cold_exhausted'}));
  assert.equal(members.recoveryStatus(peer)?.precondition,'owned_cold_resume_unconfirmed');
  now+=31000;engine.claim(incident);engine.settled(incident,new BridgeError('timeout','停止结果未知'),true);
  assert.equal(members.recoveryStatus(peer)?.state,'unknown');
});

test('过期的恢复快照不能重置新的前置条件或结算新启动',t=>{
  const f=fixture(t),pair=f.store.pair(f.c.id,f.x.id),engine=f.broker.managedRecovery;
  const incident=engine.observe(f.x,pair);
  assert.equal(incident.configHome,'');
  engine.blocked(incident,new BridgeError('workspace_untrusted','旧条件'),{code:'workspace_untrusted',fingerprint:'old'});
  const oldPark=structuredClone(incident);
  engine.blocked(incident,new BridgeError('workspace_untrusted','新条件'),{code:'workspace_untrusted',fingerprint:'new'});
  engine.rearm(oldPark);assert.equal(engine.get(f.x.id)?.launchPark?.fingerprint,'new');
  engine.rearm(incident);engine.claim(incident);
  const first=structuredClone(incident);
  engine.settled(incident);engine.claim(incident);
  engine.settled(first,new Error('延迟到达的旧结果'));
  (lifecycle(f.broker) as any).publishRecovery(first,f.x,'延迟到达的旧恢复通知');
  assert.equal(engine.get(f.x.id)?.state,'recovering');
  assert.equal(engine.get(f.x.id)?.attempts.at(-1)?.id,incident.attempts.at(-1)?.id);
});

test('未知启动保留核验门槛且关闭后的事件不能被延迟操作重开',t=>{
  const f=fixture(t),pair=f.store.pair(f.c.id,f.x.id),engine=f.broker.managedRecovery;
  const incident=engine.observe(f.x,pair);
  engine.claim(incident);engine.settled(incident,new BridgeError('timeout','启动回执未知'),true);
  engine.blocked(incident,new BridgeError('workspace_untrusted','刚发现另外一个前置条件'),{code:'workspace_untrusted',fingerprint:'retained'});
  assert.equal(engine.get(f.x.id)?.state,'unknown');
  assert.equal(engine.get(f.x.id)?.launchPark,undefined);
  assert.throws(()=>engine.claim(incident),{code:'recovery_uncertain'});
  f.store.setSetting(managedRecoveryKey(f.x.id),{...incident,state:'closed'});
  engine.absent(incident);engine.settled(incident);engine.blocked(incident,new Error('旧结果'));engine.rearm(incident);
  assert.equal(engine.due(incident),false);
  assert.throws(()=>engine.claim(incident),{code:'incident_changed'});
  assert.equal(engine.get(f.x.id)?.state,'closed');
});

for(const state of ['offline','ready'] as const)test(`无 handle 的原生启动意图超时后只保留人工诊断，不再循环恢复：${state}`,async t=>{
  let now=Date.now();t.mock.method(Date,'now',()=>now);
  const f=fixture(t),pair=f.store.pair(f.c.id,f.x.id),peer=f.store.updatePeer(f.c.id,{owner:'nxbridge',state}),members=lifecycle(f.broker);
  const intent={...await beginNativeLaunch(f.broker.home,peer,f.broker.home),createdAt:now-31000};saveNativeOwnership(intent);
  const persistedIntent=nativeOwnership(f.broker.home,peer.id);
  const incident=f.broker.managedRecovery.observe(peer,pair,f.store.endpoint(peer.id));
  if(state==='ready')f.broker.managedRecovery.claim(incident);
  else f.store.updatePeer(peer.id,{launchFailure:{at:now,code:'claude_start_pending',message:'启动尚未核验'}});
  await Promise.all(members.schedulePairedRecoveries().values());
  const blocked=f.broker.managedRecovery.get(peer.id)!;
  assert.match(f.store.peer(peer.id).launchFailure?.message??'',/不再自动重试.*记录保留/);
  assert.doesNotMatch(f.store.peer(peer.id).launchFailure?.message??'',/nxbridge (?:doctor|pair)/);
  const expected=state==='ready'?'unknown':'blocked';
  assert.equal(blocked.state,expected);assert.equal(blocked.preconditionCode,'claude_release_unresolved');
  assert.equal(blocked.attempts.length,state==='ready'?1:0);if(state==='ready')assert.equal(blocked.attempts[0]?.state,'unknown');
  assert.equal(f.broker.managedRecovery.due(blocked),false);assert.equal(f.store.peer(peer.id).state,'unknown');
  assert.equal(members.recoveryStatus(f.store.peer(peer.id))?.state,expected);
  const step=members.recoveryStatus(f.store.peer(peer.id))?.user_step??'';
  assert.match(step,/要换一个能用的 Claude：先解除配对.*聊天记录保留.*再选一个新的 Claude 搭档/);
  assert.ok(step.endsWith('命令：nxbridge unpair --member '+peer.id));
  assert.doesNotMatch(step,/\bnxbridge (?:status|doctor|pair)\b/);
  const before=JSON.stringify(blocked);now+=3600000;
  f.store.updatePeer(peer.id,{state:'ready'});
  await Promise.all(members.schedulePairedRecoveries().values());
  assert.equal(f.store.peer(peer.id).state,'unknown');
  assert.equal(JSON.stringify(f.broker.managedRecovery.get(peer.id)),before);
  assert.deepEqual(nativeOwnership(f.broker.home,peer.id),persistedIntent);assert.equal(f.claude.created.length,0);assert.equal(f.claude.ensured,0);
});

test('普通托管接续取得新订阅后按原回收尝试结算未知消息一次',async t=>{
  let now=Date.now();t.mock.method(Date,'now',()=>now);
  const f=fixture(t),pair=f.store.pair(f.c.id,f.x.id),recovery=f.broker.managedRecovery;
  f.store.updatePeer(f.x.id,{owner:'nxbridge',state:'offline'});
  const peer=f.store.peer(f.x.id),existing=f.store.endpoint(peer.id)!;
  const fresh={runtimeId:'replacement',endpoint:existing.address,pid:process.pid,procStart:existing.procStart!};
  f.store.saveEndpoint({...existing,runtimeId:fresh.runtimeId});
  const message=f.store.accept(pair,f.c,'无法确认已收到的消息','handback-unknown');f.store.claim(message.id);f.store.transition(message.id,'unknown');
  const incident=recovery.observe(peer,pair,existing),old={...fresh,runtimeId:'old',procStart:'previous-generation'};
  recovery.updateRecycle(incident,undefined,{phase:'handback',step:'handback-step',trigger:'native_thread_wedged',fresh,attempt:{
    id:'attempt',at:now,stopDeadline:now+15000,old,profile:{sourceId:old.runtimeId,sessionId:peer.sessionId!,file:'original',settingsKey:'profile'},
    decision:{revision:'revision',facts:'facts',work:{activeTurnIds:[],progress:'idle',roles:[],unresolved:[]},since:now,noticeId:'notice',autoEligible:true},
    ledger:{held:[],uncertain:[{id:message.id,senderId:f.c.id}]},
  }},()=>recovery.recordRecycle(peer.id,now));
  let attached=false;
  const attach=f.codex.attach.bind(f.codex);
  f.codex.attach=async(...args)=>{const rpc=await attach(...args);attached=true;return rpc;};
  f.codex.hasSubscription=()=>attached;
  Object.assign(f.codex,{recycleHost:()=>({inspectOld:async(proof:typeof fresh)=>{
    assert.deepEqual(proof,fresh);return 'alive';
  }})});
  const members=lifecycle(f.broker);
  assert.equal(recovery.due(recovery.get(peer.id)!),true);
  assert.equal(await members.recover(peer),true);
  assert.equal(attached,true);
  now+=6000;await Promise.all(members.schedulePairedRecoveries().values());
  now+=6000;await Promise.all(members.schedulePairedRecoveries().values());
  assert.equal(recovery.get(peer.id)?.recycle?.phase,'ready');
  const state=f.store.setting<{notices:RuntimeNotice[]}>(deliveryHealthKey(pair.id,f.c.id));
  const results=state?.notices.filter(notice=>notice.kind?.startsWith('codex_recycle_result:'))??[];
  assert.equal(results.length,1);assert.deepEqual(results[0]?.affectedMessageIds,[message.id]);
  assert.equal(f.store.message(message.id).state,'unknown');
  const completed=recovery.get(peer.id)!;
  assert.equal(completed.recycle?.phase==='ready'&&completed.recycle.finalized,true);
  assert.equal(recovery.due(completed),true,'已完成回收不能挡住后来出现的普通故障');
  const next=recovery.observe(f.store.peer(peer.id),pair,f.store.endpoint(peer.id));
  assert.notEqual(next.id,completed.id);assert.equal(next.recycle,undefined);assert.equal(next.state,'pending');
  recovery.blocked(next,new BridgeError('restart_provider_unavailable','后一次故障缺少原供应商'));
  assert.equal(recovery.get(peer.id)?.preconditionCode,'restart_provider_unavailable');
  assert.equal(recovery.get(peer.id)?.attempts.length,0);
  assert.equal(f.store.events(0,1000).filter(event=>event.type==='codex.recycle.ready').length,1);
});

test('后台订阅等待保留托管身份，原生卸载后自动投递原消息',async t=>{
  let now=Date.now();t.mock.method(Date,'now',()=>now);
  const f=fixture(t),endpoint=f.store.endpoint(f.x.id)!;
  f.store.pair(f.c.id,f.x.id);
  f.store.updatePeer(f.x.id,{owner:'nxbridge',state:'offline',model:'gpt-6.1-sol',effort:'max'});
  writeHosting(f.store,f.store.peer(f.x.id),{verified:true});
  f.codex.attachFailure=new RuntimeRecoveryHold('owned_subscription_waiting','等待原线程按原设置接回');
  const actor={host:'claude' as const,sessionId:f.c.sessionId!,callId:'held-through-unload'};
  const sent=await f.broker.dispatch('send',{actor,message:'保持原会话和模型处理这条消息'}) as any;
  assert.equal(sent.delivery_state,'accepted');
  assert.equal(sent.read_confirmed,false);
  assert.equal(sent.hosting.phase,'background');
  assert.equal(sent.selection_id,undefined);
  await f.broker.pump();await f.broker.pump();
  assert.equal(f.store.message(sent.message_id).state,'accepted');assert.equal(f.codex.delivered.length,0);
  assert.equal(f.broker.managedRecovery.get(f.x.id)?.preconditionCode,'owned_subscription_waiting');
  f.codex.attachFailure=undefined;
  f.codex.emit('state',f.x.sessionId,'offline',endpoint.address);
  now+=31000;
  await f.broker.pump();await f.broker.pump();
  assert.equal(f.store.message(sent.message_id).state,'contextObserved');
  assert.equal(f.codex.delivered.filter(message=>message.id===sent.message_id).length,1);
  assert.equal(f.store.peer(f.x.id).sessionId,f.x.sessionId);assert.equal(f.store.peer(f.x.id).model,'gpt-6.1-sol');assert.equal(f.store.peer(f.x.id).effort,'max');
  assert.equal(f.codex.created.length,0);assert.equal(f.codex.ensured,0);
  assert.equal(f.broker.managedRecovery.get(f.x.id)?.attempts.length,0,'重连原线程不消耗新进程启动额度');
});

test('后台原权限仍待核验时保留门禁，旧托管偏好不会触发用户关窗选择',async t=>{
  const f=fixture(t);f.store.pair(f.c.id,f.x.id);
  const peer=f.store.updatePeer(f.x.id,{owner:'nxbridge',state:'offline'});
  writeHosting(f.store,peer,{background:false,verifying:true,verified:false});
  const sent=await f.broker.dispatch('send',{actor:{host:'claude',sessionId:f.c.sessionId!,callId:'verify-owned'},message:'核验后再处理'}) as any;
  assert.equal(sent.delivery_state,'accepted');
  assert.equal(sent.read_confirmed,false);
  assert.equal(sent.hosting.verifying,true);
  assert.equal(sent.hosting.phase,'verifying');
  assert.equal(sent.selection_id,undefined);
  assert.equal(f.store.message(sent.message_id).state,'accepted');
  assert.equal(f.codex.delivered.length,0);
});

for(const gate of ['人工审批','会话冲突','解除配对'] as const)test(`${gate}按权限保留或结束已提交的停止尝试`,async t=>{
  let now=Date.now();t.mock.method(Date,'now',()=>now);
  const f=fixture(t),pair=f.store.pair(f.c.id,f.x.id),recovery=f.broker.managedRecovery;
  f.store.updatePeer(f.x.id,{owner:'nxbridge',state:gate==='人工审批'?'needsHuman':'ready'});
  const peer=f.store.peer(f.x.id),endpoint=f.store.endpoint(peer.id)!;
  const incident=recovery.observe(peer,pair,endpoint),old={runtimeId:'isolated-old',endpoint:endpoint.address,pid:1729,procStart:'isolated-start'};
  recovery.updateRecycle(incident,undefined,{phase:'stop_requested',signal:'possibly_submitted',step:'original-step',trigger:'native_thread_wedged',attempt:{
    id:'original-attempt',old,at:now,stopDeadline:now+15000,ledger:{held:[],uncertain:[]},
    profile:{sourceId:old.runtimeId,sessionId:peer.sessionId!,file:'original-rollout',settingsKey:'original-settings'},
    decision:{revision:'original-revision',facts:'original-facts',work:{activeTurnIds:[],progress:'idle',roles:[],unresolved:[]},since:now,noticeId:'original-notice',autoEligible:true},
  }},()=>recovery.recordRecycle(peer.id,now));
  let inspected=0,observed='unknown';
  Object.assign(f.codex,{inspectRecycleOld:async(proof:typeof old)=>{assert.deepEqual(proof,old);inspected++;return observed;}});
  const members=lifecycle(f.broker);
  if(gate==='会话冲突')f.store.setSetting('managedSessionConflict:'+peer.id,true);
  if(gate==='解除配对')f.store.unpair(pair.id);
  else if(gate==='人工审批')await assert.rejects(f.broker.dispatch('open',{host:'codex',...await windowRequest()}),{code:'restart_in_progress'});
  now+=10000;
  await Promise.all(members.schedulePairedRecoveries().values());
  assert.equal(members.codexRecycle.fenced(peer.id),true);
  assert.equal(recovery.get(peer.id)?.recycle?.step,'original-step');
  observed='alive';now+=5000;
  await Promise.all(members.schedulePairedRecoveries().values());
  const current=recovery.get(peer.id);
  assert.equal(current?.state,gate==='人工审批'?'recovering':'closed');
  assert.equal(current?.recycle?.phase,'stop_requested');
  assert.equal(inspected,gate==='人工审批'?0:2);
  assert.equal(!!current?.detached,gate!=='人工审批');
  assert.equal(recovery.lastRecycle(peer.id),now-15000);
  if(gate==='人工审批'){
    await assert.rejects(f.broker.dispatch('open',{host:'codex',...await windowRequest()}),{code:'restart_in_progress'});
  }
  assert.equal(f.codex.ensured,0);
});

test('回收阻塞的恢复状态与通知使用同一处理步骤',t=>{
  const {store,broker,c,x}=fixture(t),pair=store.pair(c.id,x.id),recovery=broker.managedRecovery;
  const incident=recovery.observe(x,pair,store.endpoint(x.id));
  const {pid,procStart}=incident.proof;
  for(const [code,step] of [['codex_recycle_old_holder',RECYCLE_CLEANUP_USER_STEP],['codex_recycle_old_unknown',recycleOldUnknownUserStep(pid,procStart)]] as const){
    const current=recovery.get(x.id)!;
    recovery.updateRecycle(incident,current.recycle,{phase:'held',step:code,trigger:'native_thread_wedged',code,reason:'等待核验证据。'});
    assert.equal(lifecycle(broker).recoveryStatus(x)?.user_step,step);
  }
});

test('恢复步骤直接对用户说当前这一步，只写用到的目录、入口和会话',t=>{
  const f=fixture(t),pair=f.store.pair(f.c.id,f.x.id),recovery=new ManagedRecovery(f.store);
  const families:[string[],RegExp][]=[
    [['workspace_untrusted'],/打开一次.*接受目录信任提示/],
    [['trust_required'],/^新开一个使用配置目录 .+的 Codex 窗口，在 \/hooks 里信任 nxbridge（已经开着的窗口里信任可能无效）$/],
    [['bootstrap_policy_unsupported'],/更新.*nxbridge setup --codex-command/],
    [['launch_proxy_unavailable'],/本机代理/],
    [['launch_profile_missing'],/重新安装或更新.*会自动重试.*config set hosts\./],
    [['launch_command_missing','launch_command_invalid'],/改正.*\.command.*config get/],
    [['launch_probe_unavailable'],/暂时没能核验.*会自动重试.*命令加 --version.*显示版本号/],
    [['launch_provenance_missing'],/指定原安装渠道.*会话 ID/],
    [['launch_image_ambiguous'],/等 Claude 桌面端更新完成.*config set/],
    [['profile_version_unsupported','dedicated_mode_unsupported'],/更新到支持这个会话的版本.*重新打开会话/],
    [['cwd_mismatch'],/改回原来的.*有意迁移.*重新打开会话/],
    [['session_not_found','session_ambiguous','session_invalid','resume_not_found','rollout_not_found'],/找回会话.*历史记录.*换一个新成员/],
    [['invalid_config'],/修复.*配置文件/],
    [['owned_profile_unverified','restart_profile_unverified','restart_profile_changed'],/原来的设置核对不了.*消息已保留.*运行 nxbridge unpair --member [0-9a-f-]+ 解除这个配对/],
    [['restart_provider_unavailable','restart_provider_conflict','restart_config_unavailable','restart_config_probe_unavailable'],/改好配置或 Codex 入口后.*自动按原会话恢复.*不打算改的话，运行 nxbridge unpair --member [0-9a-f-]+ 解除这个配对/],
    [['foreground_active','claude_foreground_active'],/回到正在接手这个会话的窗口/],
    [['claude_background_unavailable'],/启动命令无法控制后台.*正常打开/],
    [['claude_bypass_consent_required'],/确认无人审批模式.*claude --dangerously-skip-permissions/],
    [['claude_bypass_disabled'],/disableBypassPermissionsMode.*管理员/],
    [['claude_inbound_restricted'],/crossSessionInbound.*管理员/],
    [['claude_policy_unverified'],/已经启动.*自动核对.*派活.*消息先存着/],
  ];
  for(const host of ['claude','codex'] as const){
    const peer={...(host==='claude'?f.c:f.x),cwd:`Q:/原工程/${host} workspace`},
      incident=recovery.observe(peer,pair,undefined,{configHome:`Q:/原配置/${host} home`,executable:`Q:/原入口/${host} wrapper.cmd`});
    incident.state='blocked';incident.nextAt=Date.now()+30000;
    for(const [codes,expected] of families)for(const code of codes){
      incident.preconditionCode=code;const step=recoveryUserStep(f.store,peer,incident)!;
      assert.match(step,expected,host+':'+code);assert.doesNotMatch(step,/请用户|AI/,host+':'+code);

      if(code==='workspace_untrusted')for(const part of [peer.cwd,incident.configHome,incident.proof.executable!,peer.host])assert.ok(step.includes(part),host+':'+code);
      if(['launch_profile_missing','profile_version_unsupported'].includes(code))assert.ok(step.includes(incident.proof.executable!));
      if(code==='profile_version_unsupported'||code==='launch_provenance_missing')assert.ok(step.includes(incident.sessionId));
      if(['session_not_found','invalid_config'].includes(code))assert.ok(step.includes(incident.configHome),host+':'+code);
      if(/^(?:session_|resume_|rollout_)/.test(code))assert.doesNotMatch(step,/--resume|\bresume\s+\S|--last/);
    }
    incident.preconditionCode='original_home_changed';
    const step=recoveryUserStep(f.store,peer,incident)!;
    assert.ok(step.includes(incident.configHome));
    if(host==='claude'){
      assert.match(step,/检查 Claude.*启动命令.*沿用配置目录/);
      assert.match(recoveryUserStep(f.store,peer,incident,false)!,/launch command.*original configuration directory/);
    }else assert.match(step,/改回原来的.*有意迁移.*重新打开会话/);
  }
  const winCheck=recovery.observe(f.x,pair,{...f.store.endpoint(f.x.id)!,pid:43210});
  winCheck.state='blocked';winCheck.nextAt=Date.now()+30000;winCheck.preconditionCode='codex_socket_idle_unverified';winCheck.proof.pid=43210;winCheck.proof.procStart='43210000';
  const pidStep=recoveryUserStep(f.store,f.x,winCheck)!;
  assert.match(pidStep,/nxbridge 会继续核对.*确认后自动接着原会话.*确认之前先不要另开这个会话/);
  assert.doesNotMatch(pidStep,/43210|43210000|nxbridge doctor|taskkill|kill\s/);
  winCheck.launchPark={version:1,code:'fixture',fingerprint:'fixture'} as ManagedIncident['launchPark'];
  const parkedStep=recoveryUserStep(f.store,f.x,winCheck)!;
  assert.doesNotMatch(parkedStep,/会继续核对|确认后自动接着/);
  assert.match(parkedStep,/暂时不会自动接着恢复.*要结束等待/);
  assert.match(parkedStep,/nxbridge unpair/);
  delete winCheck.launchPark;
  winCheck.proof.procStart=undefined;
  const noGenerationStep=recoveryUserStep(f.store,f.x,winCheck)!;
  assert.doesNotMatch(noGenerationStep,/43210|nxbridge doctor|taskkill|kill\s/);
  assert.match(noGenerationStep,/还没能确认原来的后台 Codex 已经空闲/);
  winCheck.preconditionCode='owner_unverified';
  const ownerStep=recoveryUserStep(f.store,f.x,winCheck)!;
  assert.match(ownerStep,/PID 43210.*可能是共用的后台或你自己的窗口.*不会结束它；消息都还在/);assert.doesNotMatch(ownerStep,/doctor/);
  winCheck.preconditionCode='codex_recycle_launch_unknown';

  const resumeStep=recoveryUserStep(f.store,f.x,winCheck)!;
  assert.match(resumeStep,/^在你能看到并输入的终端窗口里运行 .*codex --cd '[^']+' resume \S+ 打开原会话接手/);assert.ok(resumeStep.includes(f.x.cwd),resumeStep);assert.doesNotMatch(resumeStep,/doctor/);
});

test('后一次失败清除已经过时的前置原因及文件等待，不沿用旧退出分类',t=>{
  const f=fixture(t),pair=f.store.pair(f.c.id,f.x.id),recovery=new ManagedRecovery(f.store),incident=recovery.observe(f.x,pair);
  recovery.blocked(incident,new BridgeError('restart_profile_changed','旧设置不符'),{code:'restart_profile_changed',fingerprint:'old'});
  recovery.settled(incident,new BridgeError('connection_failed','后一次连接失败'));
  const current=recovery.get(f.x.id)!;
  assert.equal(current.state,'pending');assert.equal(current.preconditionCode,undefined);assert.equal(current.precondition,undefined);
  assert.equal(current.launchPark,undefined);assert.match(current.error!,/后一次连接失败/);
});

test('未知启动结果覆盖陈旧前置失败，非阻塞状态清除用户步骤且不虚构路径',t=>{
  const f=fixture(t),pair=f.store.pair(f.c.id,f.x.id),incident=new ManagedRecovery(f.store).observe(f.x,pair);
  incident.state='blocked';incident.preconditionCode='bootstrap_required';
  assert.equal(recoveryUserStep(f.store,f.x,incident),'Claude 会先试着运行一次；不行的话，在普通 PowerShell 里运行 nxbridge bootstrap');
  assert.equal(recoveryUserStep(f.store,f.c,incident),'在普通 PowerShell 里运行 nxbridge bootstrap');
  incident.state='unknown';
  const unknown=recoveryUserStep(f.store,f.x,incident)!;assert.match(unknown,/正在核对上次启动结果.*不要再次启动或恢复会话/);
  const model=recoveryUserStep(f.store,f.x,incident,false)!;
  assert.match(model,/Launch outcome unverified.*Do not start or resume/);
  assert.doesNotMatch(unknown+model,/bootstrap|nxbridge status/);
  incident.state='blocked';incident.preconditionCode='codex_recycle_partner_unreachable';
  assert.equal(recoveryUserStep(f.store,f.x,incident),undefined,'缺少回收证据不能让用户用普通轮次恢复预览代替');
  for(const state of ['pending','recovering','ready','closed'] as const){incident.state=state;assert.equal(recoveryUserStep(f.store,f.x,incident),undefined);}
  incident.state='exhausted';assert.match(recoveryUserStep(f.store,f.x,incident)!,/能看到并输入的终端窗口里运行 nxbridge open codex --member .*（切到前台）/);
  incident.state='blocked';incident.preconditionCode='launch_profile_missing';incident.configHome='';delete incident.proof.executable;
  const missing=recoveryUserStep(f.store,f.x,incident)!;assert.match(missing,/原来的 codex 启动方式/);assert.doesNotMatch(missing,/undefined|~\//);
});

test('旧配对未知恢复的退出命令走原解除入口，结算两种消息',async t=>{
  const f=fixture(t),pair=f.store.pair(f.c.id,f.x.id),engine=f.broker.managedRecovery;
  t.mock.method(f.broker,'pump',async()=>{});
  const incident=engine.observe(f.x,pair),unsent=f.store.accept(pair,f.c,'还未发送','exit-unsent'),
    sending=f.store.accept(pair,f.c,'发送结果未知','exit-sending');
  assert.equal(f.store.claim(sending.id),true);
  engine.claim(incident);engine.settled(incident,new BridgeError('timeout','隔离恢复结果未知'),true);
  const step=lifecycle(f.broker).recoveryStatus(f.x)?.user_step??'';
  const command=step.match(/nxbridge unpair --member [0-9a-f-]+/)?.[0];
  assert.ok(command);assert.doesNotMatch(step,/room leave/);
  const [,verb,...args]=command.split(' ');
  const result=await f.broker.dispatch(verb!,await administrativeTarget(args));
  assert.deepEqual(result,{unpaired:true,cancelled_message_ids:[unsent.id],uncertain_message_ids:[sending.id]});
  assert.equal(f.store.pairFor(f.x.id),undefined);
  assert.equal(f.store.message(unsent.id).state,'expired');
  assert.equal(f.store.message(sending.id).state,'unknown');
  assert.equal(f.store.peer(f.x.id).sessionId,f.x.sessionId);
});

test('确定的启动前置失败跨重启和时钟变化保持暂停，只在输入变化后重新准入',t=>{
  const f=fixture(t),pair=f.store.pair(f.c.id,f.x.id);let now=1000000,mono=0;
  let recovery=new ManagedRecovery(f.store,()=>now,()=>mono),incident=recovery.observe(f.x,pair,f.store.endpoint(f.x.id));
  recovery.blocked(incident,new BridgeError('profile_version_unsupported','原入口版本较旧'),{code:'profile_version_unsupported',fingerprint:'original-input'});
  assert.equal(incident.attempts.length,0);assert.equal(incident.nextAt,Number.MAX_SAFE_INTEGER);assert.equal(recovery.due(incident),false);
  now-=300000;mono+=3600000;recovery=new ManagedRecovery(f.store,()=>now,()=>mono);incident=recovery.observe(f.x,pair,f.store.endpoint(f.x.id));
  assert.equal(incident.nextAt,Number.MAX_SAFE_INTEGER);assert.equal(recovery.due(incident),false);
  recovery.rearm(incident);assert.equal(recovery.due(incident),true);assert.equal(recovery.get(f.x.id)?.launchPark,undefined);
});

test('恢复额度在启动前消费，按 30/120 秒退避，三次加一次跨实例保留',t=>{
  const f=fixture(t),pair=f.store.pair(f.c.id,f.x.id);let now=1000000,mono=0;
  let recovery=new ManagedRecovery(f.store,()=>now,()=>mono),incident=recovery.observe(f.x,pair,f.store.endpoint(f.x.id));
  for(let index=0;index<3;index++){
    assert.equal(recovery.due(incident),true);recovery.claim(incident);assert.equal(recovery.get(f.x.id)!.attempts.length,index+1);
    recovery.settled(incident,new BridgeError('connection_reset','隔离的瞬时失败'));
    if(index<2){const wait=index===0?30000:120000;assert.equal(incident.nextAt,now+wait);now+=wait;}
  }
  assert.equal(recovery.due(incident),false);now+=120000;
  recovery=new ManagedRecovery(f.store,()=>now,()=>mono);incident=recovery.observe(f.x,pair,f.store.endpoint(f.x.id));
  assert.throws(()=>recovery.claim(incident),{code:'recovery_exhausted'});
  recovery.claim(incident,'用户报告本地代理已恢复');recovery.settled(incident);assert.equal(recovery.get(f.x.id)!.attempts.length,4);
  assert.throws(()=>recovery.claim(incident,'重复请求'),{code:'recovery_exhausted'});
  recovery.ready(f.x.id,true);for(let tick=0;tick<12;tick++){mono+=5000;now+=5000;recovery.ready(f.x.id,true);}assert.equal(recovery.get(f.x.id)!.state,'closed');
});

test('搭档重试在认领时先用自动额度，再用唯一额外额度并保留原因',t=>{
  const f=fixture(t),pair=f.store.pair(f.c.id,f.x.id);let now=1000000;
  const recovery=new ManagedRecovery(f.store,()=>now),incident=recovery.observe(f.x,pair,f.store.endpoint(f.x.id));
  assert.throws(()=>recovery.claim(incident,'仍须等待自动尝试'),{code:'recovery_not_exhausted'});
  for(let index=0;index<3;index++){
    const reason='搭档已核对原会话，重试 '+index,attempt=recovery.claimRetry(incident,reason);
    assert.equal(attempt.extra,false);assert.equal(attempt.reason,reason);assert.equal(attempt.user,undefined);
    assert.throws(()=>recovery.claimRetry(incident,'并发请求'),{code:'recovery_uncertain'});
    recovery.settled(incident,new BridgeError('connection_reset','隔离的启动失败'));
    assert.ok(incident.nextAt>now);
    if(index<2)assert.throws(()=>recovery.claimRetry(incident,'等待自动退避'),{code:'recovery_backoff'});
    now=incident.nextAt;
  }
  assert.throws(()=>recovery.claimRetry(incident,'未携带当前编号'),{code:'invalid_arguments'});
  const extra=recovery.claimRetry(incident,'自动额度已用完，申请唯一额外尝试',incident.id);
  assert.equal(extra.extra,true);recovery.settled(incident,new BridgeError('connection_reset','最后一次失败'));
  const persisted=new ManagedRecovery(f.store,()=>now).observe(f.x,pair,f.store.endpoint(f.x.id));
  assert.equal(persisted.attempts.length,4);
  assert.deepEqual(persisted.attempts.map(attempt=>attempt.extra),[false,false,false,true]);
  assert.throws(()=>recovery.claimRetry(persisted,'重复额外请求'),{code:'recovery_exhausted'});
});

test('搭档重试保留前置等待、跨重启未知结果和并发认领围栏',t=>{
  const f=fixture(t),pair=f.store.pair(f.c.id,f.x.id);let now=1000000;
  let recovery=new ManagedRecovery(f.store,()=>now),incident=recovery.observe(f.x,pair,f.store.endpoint(f.x.id));
  recovery.blocked(incident,new BridgeError('workspace_untrusted','工程尚未信任'));
  assert.throws(()=>recovery.claimRetry(incident,'不能绕过前置等待'),{code:'recovery_backoff'});
  assert.equal(recovery.get(f.x.id)?.attempts.length,0);
  now=incident.nextAt;recovery.claimRetry(incident,'信任核验完成');
  recovery=new ManagedRecovery(f.store,()=>now);incident=recovery.observe(f.x,pair,f.store.endpoint(f.x.id));
  assert.equal(incident.state,'unknown');
  assert.throws(()=>recovery.claimRetry(incident,'未知结果不能重放'),{code:'recovery_uncertain'});
  recovery.absent(incident);
  const stale=structuredClone(incident);
  recovery.claimRetry(incident,'适配器已确认旧启动退出');
  recovery.settled(incident,new BridgeError('connection_reset','第二次失败'));
  assert.throws(()=>recovery.claimRetry(stale,'过期的并发请求'),{code:'incident_changed'});
  assert.equal(recovery.get(f.x.id)?.attempts.length,2);
});

test('旧故障的历史复核期限跨升级保留，不影响显式打开或下一次中断',t=>{
  const f=fixture(t),pair=f.store.pair(f.c.id,f.x.id),endpoint=f.store.endpoint(f.x.id);
  let now=1_000_000,engine=new ManagedRecovery(f.store,()=>now),incident=engine.observe(f.x,pair,endpoint);
  engine.claim(incident);engine.settled(incident,new Error('上次启动失败'));now=incident.nextAt;
  const missing=new BridgeError('session_not_found','没有找到原会话');
  engine.blocked(incident,missing);
  const id=incident.id,attempts=structuredClone(incident.attempts);
  const restart=()=>{engine=new ManagedRecovery(f.store,()=>now);incident=engine.observe(f.x,pair,endpoint);};

  now+=20000;restart();assert.equal(incident.nextAt,now+10000);
  now=incident.nextAt;engine.blocked(incident,missing);const due=now+600000;assert.equal(incident.nextAt,due);
  now+=30000;restart();assert.equal(incident.nextAt,due);assert.equal(engine.due(incident),false);
  now+=30000;assert.equal(engine.due(incident),false);assert.equal(engine.get(f.x.id)?.nextAt,due);
  assert.equal(incident.id,id);assert.deepEqual(incident.attempts,attempts);
  assert.throws(()=>engine.claimRetry(incident,'仍在等待'),{code:'recovery_backoff'});
  const authorization=engine.authorize(f.x.id,'用户主动打开');assert.ok(authorization);
  assert.equal(engine.claim(incident,undefined,authorization).user,true);
  engine.settled(incident);engine.exited(incident);engine.blocked(incident,missing);
  assert.equal(incident.nextAt,now+30000);
});

test('前置条件不花启动额度；启动结果丢失在重启后只允许核对',t=>{
  const f=fixture(t),pair=f.store.pair(f.c.id,f.x.id);let now=1000000;
  let recovery=new ManagedRecovery(f.store,()=>now),incident=recovery.observe(f.x,pair,f.store.endpoint(f.x.id));
  recovery.blocked(incident,new BridgeError('workspace_untrusted','工程未信任'));assert.equal(incident.attempts.length,0);assert.equal(recovery.due(incident),false);
  now+=30000;assert.equal(recovery.due(incident),true);recovery.claim(incident);
  recovery=new ManagedRecovery(f.store,()=>now);incident=recovery.observe(f.x,pair,f.store.endpoint(f.x.id));
  assert.equal(incident.state,'unknown');assert.equal(incident.attempts[0]!.state,'unknown');assert.throws(()=>recovery.claim(incident),{code:'recovery_uncertain'});
  assert.equal(f.store.setting<any>(managedRecoveryKey(f.x.id)).proof.endpoint,f.store.endpoint(f.x.id)!.address);
});

for(const trigger of ['自动恢复','搭档重试'] as const)test('六次每小时上限跨稳定关闭保留，向后跳时不会返还已用额度：'+trigger,t=>{
  const f=fixture(t),pair=f.store.pair(f.c.id,f.x.id);let now=1000000,mono=0;
  const recovery=new ManagedRecovery(f.store,()=>now,()=>mono);
  const claim=(incident:ManagedIncident)=>trigger==='自动恢复'?recovery.claim(incident):recovery.claimRetry(incident,'搭档已核对原会话');
  for(let index=0;index<6;index++){
    const incident=recovery.observe(f.x,pair,f.store.endpoint(f.x.id));claim(incident);recovery.settled(incident);recovery.ready(f.x.id,true);for(let tick=0;tick<12;tick++){now+=5000;mono+=5000;recovery.ready(f.x.id,true);}
    assert.equal(recovery.get(f.x.id)!.state,'closed');
  }
  const authorization=recovery.authorize(f.x.id,'稳定关闭后的独立终端打开'),closed=recovery.get(f.x.id)!;assert.ok(authorization);
  assert.equal(closed.state,'closed');
  now-=300000;const incident=recovery.observe(f.x,pair,f.store.endpoint(f.x.id));assert.throws(()=>claim(incident),{code:'recovery_rate_limited'});
  const exhausted=new ManagedRecovery(f.store,()=>now).get(f.x.id)!;
  assert.equal(exhausted.state,'exhausted');assert.match(exhausted.error!,/一小时内已启动六次/);assert.ok(exhausted.nextAt>now);
  assert.notEqual(incident.id,closed.id);
  assert.equal(recovery.claim(incident,undefined,authorization).user,true);
});

for(const limit of ['recovery_exhausted','recovery_backoff','recovery_rate_limited'] as const)
test(`外部打开触发已核验的 Claude 交回，随后真正崩溃仍受限制：${limit}`,async t=>{
  const f=fixture(t),pair=f.store.pair(f.c.id,f.x.id),peer=f.store.updatePeer(f.c.id,{owner:'nxbridge',state:'offline'});
  const recovery=f.broker.managedRecovery,members=lifecycle(f.broker),incident=recovery.observe(peer,pair,f.store.endpoint(peer.id));
  if(limit==='recovery_rate_limited'){
    for(let launch=0;launch<6;launch++){
      recovery.claim(incident,undefined,recovery.authorize(peer.id,`manual-${launch}`));recovery.settled(incident);
    }

    f.store.setSetting(managedRecoveryKey(peer.id),{...incident,userAuthorization:{id:'legacy-open',unused:true}});
  }else{
    for(let launch=0;launch<(limit==='recovery_exhausted'?3:1);launch++){
      recovery.claim(incident);recovery.settled(incident,limit==='recovery_backoff'?new Error('原生崩溃'):undefined);
    }
    if(limit==='recovery_exhausted')assert.throws(()=>recovery.claim(incident),{code:limit});
  }
  const before=recovery.get(peer.id)!,authorization=recovery.authorize(peer.id,'foreground-open');assert.ok(authorization);
  let cause:ClaudeChildLaunchCause|undefined='foreground-handback';
  t.mock.method(f.claude,'wake',async(current:Peer,_endpoint?:Endpoint,_signal?:AbortSignal,beforeLaunch?:(cause?:ClaudeChildLaunchCause)=>Promise<void>)=>{
    await beforeLaunch?.(cause);f.claude.woken.push(current);
  });
  const discover=f.claude.discover.bind(f.claude);
  t.mock.method(f.claude,'discover',async(sessionId:string)=>{
    const input=(await discover(sessionId))!;return {...input,endpoint:{...input.endpoint,configHome:f.broker.home}};
  });
  assert.equal(await members.prepare(peer,{authorization}),'foreground-handback');
  assert.deepEqual(recovery.get(peer.id),before,'交回不改变恢复额度、退避或授权状态');
  assert.equal(f.claude.woken.length,1);

  cause=undefined;
  const crashed=f.store.updatePeer(peer.id,{state:'offline'});
  await assert.rejects(members.prepare(crashed),{code:limit});
  assert.equal(f.claude.woken.length,1);
  assert.deepEqual(recovery.get(peer.id)?.attempts,before.attempts);

  const explicit=recovery.authorize(peer.id,'crash-open');assert.ok(explicit);
  await members.prepare(crashed,{authorization:explicit});
  assert.equal(f.claude.woken.length,2);
  assert.equal(recovery.get(peer.id)?.attempts.at(-1)?.user,true);
  assert.deepEqual(recovery.get(peer.id)?.userAuthorization,{id:'crash-open',unused:false});
  if(limit!=='recovery_backoff')await assert.rejects(members.prepare(crashed,{authorization:explicit}),{code:limit});
});

test('三次冷恢复后再次掉线，延后第四次并持久显示后台重试',async t=>{
  t.mock.timers.enable({apis:['Date'],now:Date.now()});
  const f=fixture(t),pair=f.store.pair(f.c.id,f.x.id),recovery=new ManagedRecovery(f.store),incident=recovery.observe(f.c,pair,f.store.endpoint(f.c.id));
  for(let index=0;index<3;index++){recovery.claim(incident);recovery.settled(incident);}
  assert.throws(()=>recovery.claim(incident),{code:'recovery_exhausted'});
  const exhausted=new ManagedRecovery(f.store).get(f.c.id)!;
  assert.equal(exhausted.state,'exhausted');assert.equal(exhausted.attempts.length,3);assert.equal(recovery.due(exhausted),false);
  f.store.updatePeer(f.c.id,{owner:'nxbridge',state:'offline',launchFailure:{at:Date.now(),code:'recovery_exhausted',message:exhausted.error!}});
  const status=await f.broker.dispatch('status',{}) as {peers:{id:string;recovery?:{state:string;error:string;user_step?:string;action?:string;incident_id:string}}[]};
  const view=status.peers.find(peer=>peer.id===f.c.id)?.recovery;
  assert.ok(view);assert.equal(view.state,'exhausted');assert.match(view.error,/自动恢复已尝试三次/);
  assert.equal(view.user_step,undefined);assert.equal(view.action,'retry');assert.equal(view.incident_id,incident.id);
  const {formatGlobalStatus}=await import('../integration/mcp/presentation.js');
  assert.doesNotMatch(formatGlobalStatus(status),/暂时没能恢复|启动失败|nxbridge open/);
  t.mock.timers.tick(QUIET_MS);
  const text=formatGlobalStatus(f.broker.status());
  assert.match(text,/后台 Claude 暂时没能恢复/);assert.match(text,/稍后也会自动重试/);assert.doesNotMatch(text,/启动失败|nxbridge open/);
  f.store.updatePeer(f.x.id,{state:'offline'});
  assert.match(recoveryUserStep(f.store,f.c,exhausted)!,/能看到并输入的终端窗口里运行 nxbridge open claude --member .*（切到前台）/);
});

for(const host of ['claude','codex'] as const)test(host+' 旧故障转低频恢复，保留额外请求、未知结果和每小时限额',t=>{
  const f=fixture(t),pair=f.store.pair(f.c.id,f.x.id),peer=host==='claude'?f.c:f.x;
  let now=1000000,engine=new ManagedRecovery(f.store,()=>now);
  const first=engine.observe(peer,pair,f.store.endpoint(peer.id));
  for(let i=0;i<3;i++){
    engine.claim(first);engine.settled(first,new Error('暂时不可用'));
    if(i<2)now=first.nextAt;
  }
  assert.equal(first.nextAt-now,600000);

  f.store.setSetting(managedRecoveryKey(peer.id),{...first,nextAt:now+120000});
  now+=120000;engine=new ManagedRecovery(f.store,()=>now);
  const incident=engine.observe(peer,pair,f.store.endpoint(peer.id));
  assert.equal(engine.due(incident),false);
  engine.claimRetry(incident,'额外尝试',incident.id);engine.settled(incident,new Error('仍未就绪'));
  now=incident.nextAt-1;assert.equal(engine.due(incident),false);
  now++;assert.equal(engine.due(incident),true);
  engine.claim(incident);engine.settled(incident,new BridgeError('timeout','原生结果未知'),true);
  now+=600000;assert.throws(()=>engine.claim(incident),{code:'recovery_uncertain'});
  engine.absent(incident);engine.claim(incident);engine.settled(incident,new Error('稍后重试'));
  assert.equal(incident.attempts.length,4);
  assert.throws(()=>engine.claimRetry(incident,'重复申请',incident.id),{code:'recovery_exhausted'});
  now=incident.nextAt;assert.throws(()=>engine.claim(incident),{code:'recovery_rate_limited'});
  now=incident.nextAt;assert.equal(engine.due(incident),true);
  engine.claim(incident);engine.settled(incident);assert.equal(incident.state,'ready');
  assert.equal(incident.id,first.id);
});

test('接管归还不改托管归属，远程前台状态不明时后台死亡也不解除接管',async t=>{
  const f=fixture(t);f.store.pair(f.c.id,f.x.id);const peer=f.store.updatePeer(f.x.id,{owner:'nxbridge'}),endpoint=f.store.endpoint(peer.id)!;
  let client:'alive'|'dead'|'unknown'='alive',server:'alive'|'dead'='alive';
  const leases=new Takeovers(f.store,async rows=>rows.map(row=>row.procStart==='foreground'?client:server)),lease=leases.begin(peer,endpoint);
  claimDirectWindow(f.store,leases,lease,{pid:123,procStart:'foreground'});
  assert.equal(await leases.returned(peer.id,lease.id),false);assert.equal(f.store.peer(peer.id).owner,'nxbridge');
  server='dead';client='unknown';
  assert.equal(await leases.returned(peer.id,lease.id,'ended'),false);
  server='alive';client='dead';
  assert.equal(await leases.returned(peer.id,lease.id),true);assert.equal(leases.get(peer.id),undefined);
  const second=leases.begin(peer,endpoint);assert.equal(await leases.returned(peer.id,lease.id),false);assert.equal(leases.get(peer.id)!.id,second.id);
});

test('未知启动按退避只核对，适配器证明退出后继续；额外额度不受上次失败退避阻拦',t=>{
  const f=fixture(t),pair=f.store.pair(f.c.id,f.x.id);let now=1000000;
  const recovery=new ManagedRecovery(f.store,()=>now),incident=recovery.observe(f.x,pair,f.store.endpoint(f.x.id));
  recovery.claim(incident);recovery.settled(incident,new BridgeError('timeout','原生结果未知'),true);
  assert.equal(recovery.due(incident),false);now=incident.nextAt;assert.equal(recovery.due(incident),true);
  assert.throws(()=>recovery.claim(incident),{code:'recovery_uncertain'});recovery.absent(incident);
  recovery.claim(incident);recovery.settled(incident,new Error('第二次失败'));now=incident.nextAt;
  recovery.claim(incident);recovery.settled(incident,new Error('第三次失败'));
  assert.ok(incident.nextAt>now);recovery.claim(incident,'代理已恢复');assert.equal(incident.attempts.at(-1)!.extra,true);
});

test('放行前只接受同代控制器的未启动回执，旧租约不能归还新接管',async t=>{
  const f=fixture(t);f.store.pair(f.c.id,f.x.id);const peer=f.store.updatePeer(f.x.id,{owner:'nxbridge'});
  const {controller}=await windowRequest(),leases=new Takeovers(f.store,async rows=>rows.map(()=>'alive'));
  const open=()=>leases.begin(peer,f.store.endpoint(peer.id),undefined,controller,undefined,undefined,undefined,true);
  const lease=open(),report={controller,outcome:'not_started' as const};
  for(const outcome of [undefined,'ended','not_started',{...report,controller:{...controller,procStart:'上一代'}}] as const)
    assert.equal(await leases.returned(peer.id,lease.id,outcome),false);
  assert.equal(await leases.returned(peer.id,lease.id,report),true);
  const fresh=open();assert.equal(await leases.returned(peer.id,lease.id,report),false);assert.equal(leases.get(peer.id)!.id,fresh.id);
});

test('旧版 CLI 登记前退出时观察退避，原生进程仅能阻止归还，后台卸载不能证明窗口退出',async t=>{
  const f=fixture(t);f.store.pair(f.c.id,f.x.id);const peer=f.store.updatePeer(f.x.id,{owner:'nxbridge'});
  let observations=0,matches:({pid:number;procStart:string}|undefined)[]|undefined,client:'alive'|'dead'='alive';
  const leases=new Takeovers(f.store,async rows=>rows.map(row=>row.procStart==='dead-controller'?'dead':client),async()=>{observations++;return matches;}),lease=leases.begin(peer,f.store.endpoint(peer.id),undefined,{pid:process.pid,procStart:'dead-controller'});
  lease.startedAt-=10000;f.store.setSetting('takeover:'+peer.id,lease);
  assert.equal(await leases.returned(peer.id,lease.id),false);assert.equal(observations,1);
  assert.equal(await leases.returned(peer.id,lease.id),false);assert.equal(observations,1);
  let current=leases.get(peer.id)!;current.nextObservation=0;f.store.setSetting('takeover:'+peer.id,current);matches=[{pid:123,procStart:'observed'}];
  assert.equal(await leases.returned(peer.id,lease.id),false);assert.deepEqual(leases.get(peer.id)!.window!.natives,matches);
  assert.equal(leases.get(peer.id)!.verifiedNative,undefined);
  client='dead';matches=[];current=leases.get(peer.id)!;current.nextObservation=0;f.store.setSetting('takeover:'+peer.id,current);
  assert.equal(await leases.returned(peer.id,lease.id,'ended'),false,'登记集合为空不能证明控制器交出的终端已退出');
  assert.equal(leases.get(peer.id)?.id,lease.id);assert.equal(f.store.peer(peer.id).owner,'nxbridge');
});

test('同一故障更新结构化唤醒并在最终准入记录，普通故障告警被取代',t=>{
  const f=fixture(t),pair=f.store.pair(f.c.id,f.x.id),peer=f.store.updatePeer(f.x.id,{owner:'nxbridge'}),engine=f.broker.managedRecovery;
  const incident=(lifecycle(f.broker) as any).recoveryIncident(peer);
  (lifecycle(f.broker) as any).publishRecovery(incident,peer,'首次核对失败');
  let notice=f.broker.deliveryHealth.get(pair.id,f.c.id,incident.noticeId)!;assert.equal(notice.wake,false);assert.equal(f.broker.deliveryHealth.peek(pair.id,f.c.id).length,0);
  for(let index=0;index<3;index++){incident.nextAt=0;f.store.setSetting(managedRecoveryKey(peer.id),incident);engine.claim(incident);engine.settled(incident,new Error('瞬时失败'));}
  (lifecycle(f.broker) as any).publishRecovery(incident,peer,'自动额度用尽');
  notice=f.broker.deliveryHealth.peek(pair.id,f.c.id)[0]!;assert.equal(notice.wake,true);assert.equal(notice.recovery!.wake,true);
  assert.ok(f.broker.deliveryHealth.prepare(pair.id,f.c.id,notice.id,notice.scope,false,true));assert.equal(engine.get(peer.id)!.wakeAdmitted,true);
  const latest=engine.get(peer.id)!;(lifecycle(f.broker) as any).publishRecovery(latest,peer,'重复观察');assert.equal(f.broker.deliveryHealth.peek(pair.id,f.c.id).length,0);
  const rows=f.store.setting<any>(deliveryHealthKey(pair.id,f.c.id)).notices;assert.equal(rows.filter((value:any)=>value.source==='managed_recovery').length,1);
});

test('旧恢复通知迟到准入不覆盖同一事件的新通知代次',t=>{
  const f=fixture(t),pair=f.store.pair(f.c.id,f.x.id),peer=f.store.updatePeer(f.x.id,{owner:'nxbridge'}),engine=f.broker.managedRecovery;
  const incident=(lifecycle(f.broker) as any).recoveryIncident(peer) as ManagedIncident;
  engine.claim(incident);engine.settled(incident);
  incident.notice!.interrupted={turn_id:'旧轮次',tools:[],children:[],effects:'原工具效果需要核对'};
  f.store.setSetting(managedRecoveryKey(peer.id),incident);
  (lifecycle(f.broker) as any).publishRecovery(incident,peer,'原会话已恢复');
  const old=f.broker.deliveryHealth.get(pair.id,f.c.id,incident.noticeId)!;

  incident.noticeId=randomUUID();f.store.setSetting(managedRecoveryKey(peer.id),incident);
  assert.ok(f.broker.deliveryHealth.prepare(pair.id,f.c.id,old.id,old.scope,false,true));
  const current=engine.get(peer.id)!;
  assert.equal(current.noticeId,incident.noticeId);assert.equal(current.noticeAdmitted,undefined);assert.equal(current.wakeAdmitted,undefined);
});

test('仅发给 Claude 的 bootstrap 阻塞可被动取件，状态更新清除旧级别与动作且不消耗额度',t=>{
  const f=fixture(t),pair=f.store.pair(f.c.id,f.x.id),peer=f.store.updatePeer(f.x.id,{owner:'nxbridge'}),engine=f.broker.managedRecovery,
    incident=(lifecycle(f.broker) as any).recoveryIncident(peer) as ManagedIncident;
  const pending=f.store.accept(pair,f.c,'故障期间保留的消息','bootstrap-held');
  engine.blocked(incident,new BridgeError('bootstrap_required','独立启动尚未核验'));
  const interrupted={turn_id:'original-turn',tools:['原工具'],children:['原子代理'],effects:'prior tool effects require history inspection; nothing replayed'};
  incident.notice!.interrupted=interrupted;const happened=incident.notice!.happened;
  const publish=(did:string)=>{
    f.store.setSetting(managedRecoveryKey(peer.id),incident);
    (lifecycle(f.broker) as any).publishRecovery(incident,peer,did);
  },
    rows=()=>f.store.setting<{notices:RuntimeNotice[]}>(deliveryHealthKey(pair.id,f.c.id))!.notices,
    current=()=>rows().find(row=>row.id===incident.noticeId)!;
  publish('等待独立启动');
  let notice=f.broker.deliveryHealth.peek(pair.id,f.c.id)[0]!;
  assert.equal(notice.tier,3);assert.equal(notice.wake,false);assert.equal(notice.recovery!.wake,false);
  assert.match(notice.recovery!.ai_action!,/attempt nxbridge bootstrap once.*verifies independent launch before handover.*originating window.*ordinary PowerShell outside Claude\/Codex.*do not resend/);
  assert.equal(f.broker.deliveryHealth.prepare(pair.id,f.c.id,notice.id,notice.scope,false,true),undefined);
  assert.equal(engine.get(peer.id)!.noticeAdmitted,undefined);
  for(const [state,code] of [['blocked','workspace_untrusted'],['unknown','bootstrap_required'],['pending','bootstrap_required'],['ready','bootstrap_required']] as const){
    incident.state=state;incident.preconditionCode=code;publish('状态已更新');
    assert.equal(current().tier,undefined);assert.equal(f.broker.deliveryHealth.get(pair.id,f.c.id,incident.noticeId)!.tier,1);
    assert.equal(current().recovery!.ai_action,undefined);assert.equal(f.broker.deliveryHealth.peek(pair.id,f.c.id).length,0);
    if(state==='pending'||state==='ready')assert.equal(Object.hasOwn(current().recovery!,'user_step'),false);
    if(state==='unknown')assert.match(current().recovery!.user_step!,/正在核对上次启动结果.*不要再次启动或恢复会话 x/);
    assert.deepEqual(current().recovery!.interrupted,interrupted);assert.equal(current().recovery!.happened,happened);
  }
  incident.state='blocked';publish('仍待独立启动');notice=f.broker.deliveryHealth.peek(pair.id,f.c.id)[0]!;
  assert.equal(notice.tier,3);assert.ok(f.broker.deliveryHealth.prepare(pair.id,f.c.id,notice.id,notice.scope));
  const admitted=engine.get(peer.id)!;assert.equal(admitted.noticeAdmitted,true);assert.notEqual(admitted.wakeAdmitted,true);assert.equal(admitted.attempts.length,0);
  (lifecycle(f.broker) as any).publishRecovery(admitted,peer,'重复观察');assert.equal(f.broker.deliveryHealth.peek(pair.id,f.c.id).length,0);
  assert.equal(rows().length,1);assert.equal(f.store.messages().length,1);assert.equal(f.store.message(pending.id).state,'accepted');
  admitted.nextAt=0;f.store.setSetting(managedRecoveryKey(peer.id),admitted);engine.claim(admitted);engine.settled(admitted);
  (lifecycle(f.broker) as any).publishRecovery(admitted,peer,'原会话恢复完成');
  assert.equal(admitted.notice!.user_step,undefined);assert.match(admitted.notice!.ai_action!,/inspect original history, partial work and unresolved effects/);
  assert.equal(admitted.notice!.wake,true);assert.deepEqual(admitted.notice!.interrupted,interrupted);assert.equal(admitted.attempts.length,1);
  const action=f.broker.deliveryHealth.get(pair.id,f.c.id,admitted.noticeId+':action')!;
  const afterCooldown=Date.now()+60001;t.mock.method(Date,'now',()=>afterCooldown);
  assert.ok(f.broker.deliveryHealth.prepare(pair.id,f.c.id,action.id,action.scope,false,true));
  assert.equal(engine.get(peer.id)?.wakeAdmitted,true);
});

test('发给 Codex 的 bootstrap 阻塞保留诊断，不提高级别或提供 Claude 执行动作',t=>{
  const f=fixture(t),pair=f.store.pair(f.c.id,f.x.id),peer=f.store.updatePeer(f.c.id,{owner:'nxbridge'}),incident=(lifecycle(f.broker) as any).recoveryIncident(peer) as ManagedIncident;
  f.broker.managedRecovery.blocked(incident,new BridgeError('bootstrap_required','独立启动尚未核验'));
  (lifecycle(f.broker) as any).publishRecovery(incident,peer,'等待用户处理');
  const notice=f.broker.deliveryHealth.get(pair.id,f.x.id,incident.noticeId)!;
  assert.equal(notice.tier,1);assert.equal(notice.wake,false);assert.equal(notice.recovery!.ai_action,undefined);assert.ok(notice.recovery!.user_step);
  assert.equal(f.broker.deliveryHealth.peek(pair.id,f.x.id).length,0);assert.equal(incident.attempts.length,0);
});

test('托管仅重连不打开退出事件；已结束子代理不导致空闲恢复唤醒',async t=>{
  const f=fixture(t);f.store.pair(f.c.id,f.x.id);const peer=f.store.updatePeer(f.x.id,{owner:'nxbridge',state:'offline'});
  assert.equal(await lifecycle(f.broker).recover(peer),true);assert.equal(f.broker.managedRecovery.get(peer.id),undefined);
});

test('同一托管 Claude 连续冷恢复的两次启动都保留在原故障中',async t=>{
  const f=fixture(t),members=lifecycle(f.broker),recovery=f.broker.managedRecovery;
  f.store.pair(f.c.id,f.x.id);
  t.mock.method(f.claude,'discover',async(sessionId:string)=>registration('claude',sessionId,{
    state:'ready',endpoint:{...f.store.endpoints(f.c.id)[0]!,configHome:f.broker.home},
  }));
  const restore=async()=>{
    f.store.deactivate(f.c.id);
    const peer=f.store.updatePeer(f.c.id,{owner:'nxbridge',state:'offline'});
    assert.equal(await members.recover(peer),true);
    return recovery.get(peer.id)!;
  };
  const first=await restore(),second=await restore();
  assert.equal(second.id,first.id);assert.equal(second.sessionId,first.sessionId);
  assert.equal(second.attempts.length,2);assert.deepEqual(second.attempts[0],first.attempts[0]);
  assert.equal(second.attempts[1]?.state,'ready');assert.equal(f.claude.woken.length,2);
  assert.match(second.notice!.nxbridge_did,/restored same session/);
});

test('恢复通知与状态都统计故障成员的入站消息，出站不确定消息独立保留',t=>{
  const f=fixture(t),pair=f.store.pair(f.c.id,f.x.id),peer=f.store.updatePeer(f.x.id,{owner:'nxbridge'});
  f.store.accept(pair,f.c,'入站一','incoming-one');f.store.accept(pair,f.c,'入站二','incoming-two');
  const uncertain=f.store.accept(pair,f.x,'出站未知','outgoing-unknown');f.store.claim(uncertain.id);f.store.transition(uncertain.id,'unknown');
  const incident=(lifecycle(f.broker) as any).recoveryIncident(peer);(lifecycle(f.broker) as any).publishRecovery(incident,peer,'只读核对失败');
  assert.deepEqual(f.broker.deliveryHealth.get(pair.id,f.c.id,incident.noticeId)!.recovery!.msgs,{held:2,uncertain:0});
  const status=lifecycle(f.broker).recoveryStatus(peer);assert.ok(status);assert.equal(status.held,2);assert.equal(status.uncertain,0);
});

test('休眠跨过稳定窗口仍需重新观察；时钟倒退只压缩等待，不退还额度',t=>{
  const f=fixture(t),pair=f.store.pair(f.c.id,f.x.id);let now=1000000,mono=0;
  const recovery=new ManagedRecovery(f.store,()=>now,()=>mono),incident=recovery.observe(f.x,pair,f.store.endpoint(f.x.id));recovery.claim(incident);recovery.settled(incident);recovery.ready(f.x.id,true);
  now+=3600000;mono+=3600000;recovery.ready(f.x.id,true);assert.equal(recovery.get(f.x.id)!.state,'ready');
  for(let tick=0;tick<12;tick++){now+=5000;mono+=5000;recovery.ready(f.x.id,true);}assert.equal(recovery.get(f.x.id)!.state,'closed');
});

test('原托管会话在前台接续后，确认退出才归还后台，保留原会话、配对和消息',async t=>{
  const f=fixture(t),pair=f.store.pair(f.c.id,f.x.id),original=f.store.endpoint(f.x.id)!,pending=f.store.accept(pair,f.c,'原消息','custody');
  const peer=f.store.updatePeer(f.x.id,{owner:'user'}),input={host:'codex' as const,sessionId:peer.sessionId!,cwd:peer.cwd,name:peer.name,kind:'root' as const,permission:'prompting' as const,endpoint:{...original,mode:'embedded' as const,address:'',pid:123,procStart:'user-window',configHome:'/isolated/custody'}};
  f.store.saveEndpoint({...input.endpoint,peerId:peer.id,active:true,epoch:'user',seenAt:Date.now()});recordManagedAdoption(f.store,peer,input,original);
  let state:'alive'|'dead'='alive';const takeovers=(f.broker as any).takeovers as Takeovers;
  t.mock.method(takeovers as any,'probe',async()=>[state,state]);t.mock.method(takeovers as any,'alive',()=>false);const lease=takeovers.get(peer.id)!;
  assert.equal(lease.endpoint?.epoch,'user');assert.equal(lease.adopted?.endpoint?.epoch,original.epoch);
  const submitted=f.store.accept(pair,f.c,'只由前台接续','前台消息'),copy=f.store.rooms.deliveryFor(submitted.id,peer.id)!;
  assert.ok(f.store.rooms.claim(copy,'user'));f.store.transition(copy.messageId,'unknown');
  assert.equal(f.store.pairPendingCount(pair.id),2);
  assert.equal(await lifecycle(f.broker).returnTakeover(peer.id,lease.id),false);assert.equal(f.store.peer(peer.id).owner,'user');state='dead';
  assert.equal(await lifecycle(f.broker).returnTakeover(peer.id,lease.id),true);assert.equal(f.store.peer(peer.id).owner,'nxbridge');assert.equal(f.store.peer(peer.id).sessionId,peer.sessionId);assert.equal(f.store.pairFor(peer.id)!.id,pair.id);assert.equal(f.store.message(pending.id).state,'accepted');assert.equal(f.store.peer(peer.id).state,'offline');
  assert.equal(f.store.pairPendingCount(pair.id),1);assert.equal(f.store.message(copy.messageId).state,'unknown');
});

test('远程接管支持 resume --last 和选择器；活窗口仍需核验前台代次',async t=>{
  const f=fixture(t);f.store.pair(f.c.id,f.x.id);let probes=0;
  const peer=f.store.updatePeer(f.x.id,{owner:'nxbridge'});
  const leases=new Takeovers(f.store,async rows=>{probes++;return rows.map(row=>row.procStart==='foreground'?'alive':'dead');},undefined,undefined,()=>true),lease=leases.begin(peer,f.store.endpoint(peer.id));
  for(const args of [['codex','--remote',lease.endpoint!.address,'resume','--last'],['codex','--remote='+lease.endpoint!.address,'resume']])assert.equal(foregroundMatchesTakeover(lease,'codex',args),true);
  assert.equal(foregroundMatchesTakeover(lease,'codex',['codex','--remote','another','resume','--last']),false);
  assert.equal(foregroundMatchesTakeover(lease,'codex',['codex','resume',lease.sessionId]),false);
  leases.claim(f.x.id,lease.id,{pid:123,procStart:'foreground'});
  for(let tick=0;tick<3;tick++)assert.equal(await leases.returned(f.x.id,lease.id),false);
  assert.equal(probes,3);
});
