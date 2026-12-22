import test,{type TestContext} from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {mkdirSync,renameSync,unlinkSync,writeFileSync,appendFileSync,readFileSync,existsSync,symlinkSync} from 'node:fs';
import {modelTraces} from './support/model-traces.js';
import {AgyAdapter} from '../hosts/agy/adapter.js';
import type {RoomServices} from '../broker/rooms/services.js';
import {CodexHooks} from '../broker/lifecycle/codex-hooks.js';
import {RoomFormation} from '../broker/rooms/formation.js';
import {CodexHookTrust,type HookTrust} from '../hosts/codex/codex-hook-trust.js';
import {captureCodexHookRefresh,publishCodexHookRefresh,codexHookRefreshRecords,CodexHookRefreshReader,completeCodexHookRefresh} from '../hosts/codex/codex-hook-refresh.js';
import {CodexUserHookGenerations} from '../hosts/codex/codex-user-hook-generations.js';
import {managedMarker} from '../install/installation.js';
import {commitCache,recoverSetup} from '../install/setup-journal.js';
import {saveManagedRuntime,runtimeFor} from '../hosts/managed-runtimes.js';
import {codexRuntimeRoute} from '../hosts/codex/codex-lineage.js';
import {codexRestartProfilePath,codexRestartSourceId} from '../hosts/codex/codex-restart-profile.js';
import {BridgeError,DeliveryError} from '../shared/errors.js';
import {CodexNativeWorkError,type CodexNativeWorkBlocker} from '../shared/codex-native-work.js';
import {hookPairIssues,issueTier} from '../broker/pairing/pair-anomalies.js';
import {roomHealthText} from '../broker/health/group-health-text.js';
import {processIdentity} from '../process/process.js';
import {atomicJson,readJson,sameDirectory} from '../shared/files.js';
import {DEFAULT_CONFIG} from '../config/defaults.js';
import type {Endpoint,Peer} from '../types.js';
import {fixture,harness,cache,attachRefreshBroker,activeRefreshEndpoint} from './support/codex-refresh.js';
import {registration} from './support/registration.js';
import {temporary} from './support/temporary.js';
import {rememberOwnedChild,releaseOwnedProcess} from '../process/owned-processes.js';
import {ownedProcessState} from '../process/process-stop.js';
import {hookRefreshIssueMessage} from '../hosts/codex/codex-hook-text.js';

test('插件刷新等 Codex 自己处理完时，只说在等什么、会自动更新，不让用户打开会话',()=>{
  const peerId=randomUUID();
  for(const [refresh_wait,zh,en] of [
    ['queue','还有排队的输入','Input queued'],
    ['children','子代理的结果还在送达或等 Codex 接着处理','Child results still arriving or awaiting their wake'],
    ['held','还有暂缓投递的消息','Delivery on hold'],
    ['unsent','还有消息等 Codex 继续处理','Continuation pending'],
  ] as const){
    for(const [human,reason,resumes] of [[true,zh,'会自动更新插件'],[false,en,'Plugin refresh resumes']] as const){
      const text=hookRefreshIssueMessage({refresh_wait,peerId},human);
      assert.ok(text.startsWith(reason)&&text.includes(resumes),text);
      assert.doesNotMatch(text,/nxbridge open|独立终端|outside Codex/);
    }
  }

  for(const human of [true,false]){
    const text=hookRefreshIssueMessage({refresh_wait:'history_scan',peerId},human);
    assert.match(text,human?/正在分批读取核对，读完后会自动更新插件，不用操作/:/rate-limited batches\. Plugin refresh resumes once done\. No action\./);
    assert.doesNotMatch(text,/nxbridge |卡住|没法确认|stuck|unconfirmed/);
  }

  for(const human of [true,false]){
    const text=hookRefreshIssueMessage({refresh_wait:'child_unverified',peerId},human);
    assert.match(text,human?/先不重启：它继续用旧版插件，消息和结果都还在；会话记录有变化时会再核对，不用操作/:/no restart: it keeps the old plugin; messages and results are kept\. Rechecks when its history changes\. No action\./);
    assert.doesNotMatch(text,/nxbridge |自动更新插件|refresh resumes|accept-unconfirmed/);
  }
});

test('维护只保留活跃地址的重试预算与当前项目的 hook 观察结果',async t=>{
  const f=harness(t),broker=f.broker as unknown as {maintain():void;recordMaintenance?:Promise<void>;
    providerRetries:Map<string,unknown>;codexHooks:{observed:Map<string,string>}};
  const endpoint=f.store.endpoint(f.x.id)!,active=JSON.stringify([path.resolve(f.home),path.resolve(f.home)]);
  const budget={scope:'active'},observed=broker.codexHooks.observed;
  broker.providerRetries.set(endpoint.address,budget);observed.set(active,'required');
  for(let i=0;i<120;i++){
    broker.providerRetries.set('unix://old-'+i,{scope:'departed'});
    observed.set(JSON.stringify([f.home,path.join(f.home,'project-'+i)]),'unknown');
  }
  broker.maintain();await broker.recordMaintenance;
  assert.deepEqual([...broker.providerRetries],[[endpoint.address,budget]]);
  assert.deepEqual([...observed],[[active,'required']]);
});

test('安全点提示只适用于已信任且订阅有效的忙碌后台根会话',async t=>{
  const f=harness(t);f.mark();f.store.updatePeer(f.x.id,{state:'busy'});
  const peer=f.store.peer(f.x.id);
  await f.sweep();
  const generation=f.controller.idleHintGeneration(peer,()=>true);
  assert.ok(generation);
  assert.equal(f.controller.idleHintGeneration(peer,()=>false),undefined);
  assert.equal(f.controller.idleHintGeneration({...peer,kind:'subagent'},()=>true),undefined);
  assert.equal(f.controller.idleHintGeneration({...peer,state:'ready'},()=>true),undefined);
  f.setTrust('required');await f.sweep();
  assert.equal(f.controller.idleHintGeneration(peer,()=>true),undefined);
  assert.equal(f.calls.length,0);
});

test('配对刷新只归因于本次原生唤醒，重载后和重试抖动期间不重复通知',async t=>{
  t.mock.timers.enable({apis:['Date'],now:Date.now()});
  const f=harness(t),broker=f.broker as any,pair=f.store.pairFor(f.x.id)!,endpoint=f.store.endpoint(f.x.id)!;
  const key='codexWake:'+f.x.id,wake={scope:JSON.stringify([pair.id,f.x.sessionId,endpoint.epoch,endpoint.bindingEpoch]),
    anchor:'original',at:Date.now(),attempts:1,turnId:'private-native-turn'};
  f.store.setSetting(key,wake);f.mark();
  Object.assign(f.hooks,{wakeKey:broker.codexHooks.hooks.wakeKey});
  broker.codexHooks=f.controller;
  let code='delivery_unsettled';
  f.hooks.restart=async(_peer,_endpoint,onRequest)=>{
    onRequest(randomUUID());
    throw Object.assign(new BridgeError(code,'停止前核验未完成'),{restartPhase:'before_stop'});
  };
  const notice=()=>{
    broker.runtimeHealth.refreshNoticeConditions(pair,'periodic_pump');
    return f.broker.deliveryHealth.peek(pair.id,f.c.id,false,n=>n.kind?.endsWith(':hooks_refresh_pending')===true)
      .find(n=>n.message.includes('wake turn'));
  };
  await f.sweep();t.mock.timers.tick(300000);assert.equal(notice(),undefined);
  code='wake_turn_unverified';f.progress();await f.sweep();
  broker.codexHooks=f.reload();
  f.hooks.autoRefresh=()=>false;await f.sweep();f.hooks.autoRefresh=()=>true;
  assert.equal(f.controller.runtimeIssues([f.x.id])[0]?.error_code,code);
  for(const stale of [{scope:'previous'},{anchor:'changed'},{at:wake.at+1},{attempts:2},{error:'failed'},{exhausted:true}]){
    f.store.setSetting(key,{...wake,...stale});assert.equal(notice(),undefined);
  }
  f.store.setSetting(key,wake);
  const first=notice()!;
  assert.match(first.message,/codex: Plugin refresh/);assert.doesNotMatch(first.message,/private-native-turn/);
  assert.equal(first.wake,false);
  assert.ok(f.broker.deliveryHealth.prepare(pair.id,f.c.id,first.id,first.scope));
  f.broker.deliveryHealth.outcome(pair.id,f.c.id,first.id,'submitted');
  f.ready(false);f.progress();await f.sweep();assert.equal(notice(),undefined);
  f.ready(true);f.progress();await f.sweep();assert.equal(f.controller.runtimeIssues([f.x.id])[0]?.state,'blocked');
  assert.equal(notice(),undefined);
});

test('失去连接的已退出宿主不再长期保留刷新标记，其他代次仍等待信任',async t=>{
  const f=harness(t);f.setTrust('required');
  f.mark();
  const second=f.add();f.mark();
  f.store.updatePeer(f.x.id,{state:'offline'});
  f.store.deactivate(f.x.id);
  f.store.unpair(f.store.pairFor(f.x.id)!.id);
  await f.sweep();
  const records=codexHookRefreshRecords(f.home);
  assert.equal(records.length,1);
  assert.ok(records[0]!.value.runtimes.some(runtime=>runtime.peerId===second.id));
  const active=runtimeFor(f.home,{peerId:second.id})!.value;
  saveManagedRuntime(f.home,{...active,state:'failed',nativeExited:true});
  await f.sweep();
  assert.equal(codexHookRefreshRecords(f.home).length,0);
  assert.equal(runtimeFor(f.home,{peerId:f.x.id})!.value.state,'ready');
});

test('状态起点来自最早的 Codex 刷新记录，重试和重载保留旧起点',async t=>{
  const f=harness(t);f.ready(false);
  const first=captureCodexHookRefresh(f.home,f.home,randomUUID());
  assert.ok(Number.isFinite(first.createdAt));
  publishCodexHookRefresh(f.home,first);
  publishCodexHookRefresh(f.home,{...first,id:randomUUID(),createdAt:first.createdAt!+5000});
  await f.sweep();
  assert.equal(f.controller.runtimeIssues([f.x.id])[0]?.since,first.createdAt);
  f.advance(120_000);f.progress();f.reload();
  await f.sweep();
  assert.equal(f.controller.runtimeIssues([f.x.id])[0]?.since,first.createdAt);
  const saved=f.store.setting<{entries:[string,{startedAt?:number}][]}>('codexHookRestarts')!;
  for(const [,attempt] of saved.entries)delete attempt.startedAt;
  f.store.setSetting('codexHookRestarts',saved);
  f.advance(120_000);f.progress();f.reload();await f.sweep();
  assert.equal(f.controller.runtimeIssues([f.x.id])[0]?.since,first.createdAt,'旧预约缺少时间仍可从原安装标记恢复');
  f.store.setSetting('codexHookRestarts',{version:1,entries:[]});
  const {createdAt:_since,...legacy}=first;
  publishCodexHookRefresh(f.home,{...legacy,id:randomUUID()});
  f.reload();await f.sweep();
  assert.equal(f.controller.runtimeIssues([f.x.id])[0]?.since,first.createdAt,'后续无时间戳标记不重置已知起点');
});

test('离开配对的后台不安排刷新或显示刷新故障，保留旧进程交由回收状态说明',async t=>{
  const f=harness(t);let reads=0;const read=f.hooks.readiness;f.hooks.readiness=async(...args)=>{reads++;return read(...args);};
  const endpoint=f.store.endpoint(f.x.id)!;f.mark();f.store.unpair(f.store.pairFor(f.x.id)!.id);await f.sweep();
  assert.equal(reads,0);assert.equal(f.calls.length,0);assert.deepEqual(f.controller.runtimeIssues([f.x.id]),[]);assert.equal(f.controller.deliveryHold(f.x.id),undefined);
  assert.equal(runtimeFor(f.home,{id:endpoint.runtimeId})?.value.pid,endpoint.pid);assert.equal(codexHookRefreshRecords(f.home).length,1);
});

test('已经提交停止但结果未知的旧后台即使离开配对仍保留安全提示和投递保护',async t=>{
  const f=harness(t);f.hooks.restart=async(_peer,_endpoint,onRequest)=>{
    const requestId=randomUUID();onRequest(requestId);f.controller.committing(requestId);f.controller.stopping(requestId);
    f.store.unpair(f.store.pairFor(f.x.id)!.id);throw new DeliveryError('timeout','停止结果未确认',true);
  };
  f.mark();await f.sweep();assert.equal(f.controller.runtimeIssues([f.x.id])[0]!.state,'held');assert.equal(f.controller.deliveryHold(f.x.id),'restart_incomplete');
});

test('子代理终端等待不占用投递，普通进度与元数据变化不会重置同一阻塞项退避',async t=>{
  const f=harness(t),blocker:CodexNativeWorkBlocker={kind:'child_terminal',threadId:'child',childName:'检查任务',processId:'opaque-session',itemId:'exec-item',commandName:'unshare',verdict:'unverified'};
  let reads=0,workEpoch=0;Object.assign(f.hooks,{workProgress:()=>workEpoch});
  f.hooks.readiness=async()=>{reads++;return{ready:false,blocker};};f.mark();await f.sweep();
  const issue=f.controller.runtimeIssues([f.x.id],true)[0]!;
  assert.equal(issue.state,'blocked');assert.equal(issue.work_blocker?.process_id,'opaque-session');assert.equal(issue.work_blocker?.verdict,'unverified');
  assert.equal(issue.retry_command,undefined);assert.equal(f.controller.deliveryHold(f.x.id),undefined);assert.equal(f.calls.length,0);
  assert.deepEqual(f.controller.formationRuleHold(f.store.peer(f.x.id)),{code:'rules_refresh_unavailable'});
  for(let index=0;index<15;index++){f.progress();f.advance(100);await f.sweep();}
  assert.equal(reads,1);assert.equal(f.controller.runtimeIssues([f.x.id])[0]!.work_blocker?.first_observed_at,issue.work_blocker?.first_observed_at);
  f.advance(5000);await f.sweep();assert.equal(reads,2);
  workEpoch++;await f.sweep();assert.equal(reads,3);
  f.hooks.readiness=async()=>({ready:true});workEpoch++;await f.sweep();assert.equal(f.calls.length,1);
});

test('维护订阅失败按代次退避，达到上限后保留诊断并等待明确重启',async t=>{
  const f=harness(t),normalRestart=f.hooks.restart;let attempts=0;
  const screens=t.mock.method(f.trust,'screenMaintenance');
  f.hooks.restart=async(_peer,_endpoint,onRequest)=>{
    attempts++;onRequest(randomUUID());f.progress();
    throw Object.assign(new BridgeError('native_prepare_failed','恢复订阅后的隔离预检失败'),{restartPhase:'before_stop',restartMaintenanceResumeSubmitted:true});
  };
  f.mark();await f.sweep();assert.equal(attempts,1);
  for(const cooldown of [5000,10000]){
    const previous:number=attempts;
    f.advance(cooldown-1);f.progress();await f.sweep();assert.equal(attempts,previous,'恢复订阅自身的进度不能绕过退避');
    assert.equal(screens.mock.callCount(),previous,'维护退避期间不重复探测信任目录');
    f.advance(1);f.progress();await f.sweep();assert.equal(attempts,previous+1);
  }
  const issue=f.controller.runtimeIssues([f.x.id])[0]!;
  assert.equal(issue.state,'held');assert.equal(issue.error_code,'hooks_refresh_retry_limit');assert.equal(issue.maintenance_attempts,3);
  assert.match(issue.retry_command!,/nxbridge restart codex --member/);assert.equal(f.controller.deliveryHold(f.x.id),undefined,'准备失败不冒充停止结果不明');
  const saved=f.store.setting<{version:1;entries:[string,{nativeWork?:CodexNativeWorkBlocker}][]}>('codexHookRestarts')!;
  saved.entries[0]![1].nativeWork={kind:'active',threadId:f.x.sessionId!};
  f.store.setSetting('codexHookRestarts',saved);
  f.reload();f.advance(60*60_000);f.progress();await f.sweep();assert.equal(attempts,3,'协调器重建或普通进度不能补充同代次额度');
  assert.equal(screens.mock.callCount(),3,'同代次已耗尽维护额度，跳过自动维护初筛');
  assert.equal(f.controller.formationRuleHold(f.store.peer(f.x.id)).automatic,true,'保留原有的组队决策');
  assert.deepEqual(f.controller.formationRuleHold(f.store.peer(f.x.id),true,undefined,true),{code:'rules_refresh_unavailable'});
  f.store.updatePeer(f.x.id,{state:'paused',pauseReason:'restart_incomplete'});
  const manualFailure=f.controller.runtimeIssues([f.x.id])[0]!;
  assert.equal(manualFailure.error_code,'restart_incomplete');assert.equal(manualFailure.human_message,undefined);
  assert.doesNotMatch(manualFailure.message,/original Codex process keeps running/);
  f.store.updatePeer(f.x.id,{state:'ready',pauseReason:undefined});

  f.hooks.restart=normalRestart;f.controller.completed(f.store.peer(f.x.id));await f.sweep();assert.equal(f.calls.length,1);
});

test('维护曾冷恢复也不把后续忙碌或交接拒绝计成新的冷恢复失败',async t=>{
  const f=harness(t);let attempts=0;
  const codes=['cold_failed','session_busy','handoff_retry','delivery_unsettled'];
  f.hooks.restart=async(_peer,_endpoint,onRequest)=>{
    onRequest('cold-fact-'+attempts);const first=attempts===0,code=codes[attempts++]!;
    throw Object.assign(new BridgeError(code,'隔离的停止前拒绝'),{restartPhase:'before_stop',...(first?{restartMaintenanceResumeSubmitted:true}:{})});
  };
  f.mark();await f.sweep();
  for(const cooldown of [5000,10000,20000]){f.advance(cooldown);f.progress();await f.sweep();}
  const issue=f.controller.runtimeIssues([f.x.id])[0]!;
  assert.equal(attempts,4);assert.equal(issue.maintenance_attempts,1);assert.notEqual(issue.error_code,'hooks_refresh_retry_limit');
});

for(const kind of ['busy','queue','process','handoff','delivery'] as const)test('维护订阅之后正常等工作不会耗尽故障额度，空闲后仍可自动更新：'+kind,async t=>{
  const f=harness(t),normalRestart=f.hooks.restart;let attempts=0,workProgress=0;
  Object.assign(f.hooks,{workProgress:()=>workProgress});
  f.hooks.restart=async(_peer,_endpoint,onRequest)=>{
    onRequest('warm-work-'+(++attempts));
    const error=kind==='queue'?new CodexNativeWorkError('delivery_unsettled','原生仍有排队工作',{kind:'queue',threadId:f.x.sessionId!}):
      Object.assign(new BridgeError(kind==='handoff'?'handoff_retry':kind==='delivery'?'delivery_unsettled':kind==='process'?'runtime_workload_active':'session_busy','等现有工作完成'),
        kind==='process'?{restartBlocker:{pid:91231,procStart:'working-generation'}}:{});
    throw Object.assign(error,{restartPhase:'before_stop',restartMaintenanceResumeSubmitted:true});
  };
  f.mark();await f.sweep();
  for(let index=0;index<2;index++){workProgress++;f.advance(10000);f.progress();await f.sweep();}
  assert.equal(attempts,3);assert.equal(f.controller.runtimeIssues([f.x.id])[0]?.maintenance_attempts,undefined);
  assert.notEqual(f.controller.runtimeIssues([f.x.id])[0]?.error_code,'hooks_refresh_retry_limit');
  f.hooks.restart=normalRestart;workProgress++;f.advance(10000);f.progress();await f.sweep();
  assert.equal(f.calls.length,1,'实际工作结束后仍须自动换到新版本');
});

for(const kind of ['probe','terminal','process'] as const)test('维护接续后的未核验故障仍受次数上限约束：'+kind,async t=>{
  const f=harness(t);let attempts=0,workProgress=0;Object.assign(f.hooks,{workProgress:()=>workProgress});
  f.hooks.restart=async(_peer,_endpoint,onRequest)=>{
    onRequest('unverified-'+kind+'-'+(++attempts));
    const error=kind==='process'?Object.assign(new BridgeError('runtime_workload_unverified','无法核验进程'),{restartBlocker:{pid:91231,procStart:'unknown-generation'}}):
      new CodexNativeWorkError(kind==='terminal'?'session_busy':'timeout','无法核验原生工作',kind==='terminal'?
        {kind:'root_terminal',threadId:f.x.sessionId!,verdict:'unverified'}:{kind:'unverified',threadId:f.x.sessionId!});
    throw Object.assign(error,{restartPhase:'before_stop',restartMaintenanceResumeSubmitted:true});
  };
  f.mark();await f.sweep();
  for(const cooldown of [5000,10000]){workProgress++;f.advance(cooldown);f.progress();await f.sweep();}
  assert.equal(attempts,3);assert.equal(f.controller.runtimeIssues([f.x.id])[0]?.error_code,'hooks_refresh_retry_limit');
  f.reload();workProgress++;f.advance(600000);f.progress();await f.sweep();assert.equal(attempts,3);
});

test('未核验故障回复尚未返回时重建协调器，持久失败只记账一次',async t=>{
  const f=harness(t);let attempts=0,entered!:()=>void,rejectPending!:(error:Error)=>void;
  const started=new Promise<void>(resolve=>{entered=resolve;}),pending=new Promise<never>((_resolve,reject)=>{rejectPending=reject;});
  const nativeWorkBlocker:CodexNativeWorkBlocker={kind:'unverified',threadId:f.x.sessionId!};
  const failure=()=>Object.assign(new BridgeError('timeout','维护接续后原生探测超时'),{restartPhase:'before_stop',restartMaintenanceResumeSubmitted:true,nativeWorkBlocker});
  f.hooks.restart=async(_peer,_endpoint,onRequest)=>{
    attempts++;onRequest('cold-retry-'+attempts);
    if(attempts<3)throw failure();entered();return pending;
  };
  f.mark();await f.sweep();f.advance(5000);f.progress();await f.sweep();
  f.advance(10000);f.progress();const running=f.sweep();await started;
  try{
    f.store.event('codex.restart.result',{requestId:'cold-retry-3',error:{code:'timeout',message:'维护接续后原生探测超时',restartPhase:'before_stop',restartMaintenanceResumeSubmitted:true,nativeWorkBlocker}});
    f.reload();await f.controller.refresh();assert.equal(f.controller.runtimeIssues([f.x.id])[0]?.maintenance_attempts,3);
    f.reload();await f.controller.refresh();assert.equal(f.controller.runtimeIssues([f.x.id])[0]?.maintenance_attempts,3);assert.equal(attempts,3);
  }finally{rejectPending(failure());await running;}
});

test('第三次维护若停止结果不明，优先显示真实停止故障而不是额度用尽',async t=>{
  const f=harness(t);let attempts=0;
  f.hooks.restart=async(_peer,_endpoint,onRequest)=>{
    attempts++;onRequest('cold-stop-'+attempts);
    throw Object.assign(new BridgeError(attempts<3?'native_prepare_failed':'restart_incomplete','隔离的维护失败'),
      {restartMaintenanceResumeSubmitted:true,...(attempts<3?{restartPhase:'before_stop'}:{})});
  };
  f.mark();await f.sweep();for(const wait of [5000,10000]){f.advance(wait);f.progress();await f.sweep();}
  const issue=f.controller.runtimeIssues([f.x.id])[0]!;
  assert.equal(issue.state,'held');assert.equal(issue.error_code,'restart_incomplete');assert.equal(issue.maintenance_attempts,2);
  assert.equal(f.controller.deliveryHold(f.x.id),'restart_incomplete');assert.doesNotMatch(issue.message,/original process retained/);
});

test('原生快照之后因新任务中止，不借自身历史变化重新触发停止预检',async t=>{
  const f=harness(t),blocker:CodexNativeWorkBlocker={kind:'child_terminal',threadId:'child',processId:'pending',verdict:'unverified'};
  Object.assign(f.hooks,{workProgress:()=>0});
  let reads=0,writes=0;f.hooks.readiness=async()=>{reads++;return{ready:true};};
  f.hooks.restart=async(_peer,_endpoint,onRequest)=>{
    const requestId=randomUUID();onRequest(requestId);f.controller.committing(requestId);writes++;f.progress();
    throw Object.assign(new CodexNativeWorkError('session_busy','子代理后台终端尚未结束',blocker),{restartPhase:'before_stop'});
  };
  f.mark();await f.sweep();assert.equal(writes,1);assert.equal(f.controller.deliveryHold(f.x.id),undefined);
  for(let index=0;index<10;index++){f.progress();f.advance(100);await f.sweep();}
  assert.equal(reads,1);assert.equal(writes,1);assert.equal(f.controller.runtimeIssues([f.x.id])[0]!.state,'blocked');
});

test('长历史补读独立计时，不沿用旧唤醒的错误、命令和提醒，恢复后重新计时',async t=>{
  t.mock.timers.enable({apis:['Date'],now:Date.now()});
  const f=harness(t);
  let scanning=false;
  Object.assign(f.hooks,{wakeHistory:()=>scanning?'scanning':'unverified'});
  f.hooks.restart=async()=>{throw Object.assign(new BridgeError('wake_turn_unverified','唤醒待确认'),{restartPhase:'before_stop'});};
  const issue=()=>f.controller.runtimeIssues([f.x.id])[0]!;
  f.mark();await f.sweep();
  assert.equal(issue().error_code,'wake_turn_unverified');
  t.mock.timers.tick(600_000);
  const start=Date.now();scanning=true;await f.sweep();
  t.mock.timers.tick(320_000);f.reload();await f.sweep();
  const busy=issue();
  assert.equal(busy.refresh_wait,'history_scan');assert.equal(busy.since,start);
  assert.equal(busy.error_code,undefined);assert.equal(busy.unconfirmed,undefined);
  assert.deepEqual(hookPairIssues([busy],undefined,()=>'g',()=>({at:1,turnId:'old'})).map(row=>row.tier),[1]);
  const finished=Date.now();scanning=false;await f.sweep();
  t.mock.timers.tick(1000);f.reload();await f.sweep();
  assert.equal(issue().since,finished);assert.equal(issue().error_code,'wake_turn_unverified');
});

test('其他安装标记损坏时仍记录历史扫描时间，暂停不被扫描重新计时',async t=>{
  t.mock.timers.enable({apis:['Date'],now:Date.now()});
  const f=harness(t);f.mark();
  const marker=codexHookRefreshRecords(f.home)[0]!.file;
  writeFileSync(path.join(path.dirname(marker),randomUUID()+'.json'),'{损坏');
  let scan=true;Object.assign(f.hooks,{wakeHistory:()=>scan?'scanning':undefined});
  const issue=()=>f.controller.runtimeIssues([f.x.id])[0]!;
  const start=Date.now();await f.sweep();t.mock.timers.tick(30000);
  assert.equal(issue().refresh_wait,'history_scan');assert.equal(issue().since,start);
  f.store.updatePeer(f.x.id,{state:'paused'});
  const paused=Date.now();await f.sweep();t.mock.timers.tick(45000);
  assert.equal(issue().refresh_wait,'paused');assert.equal(issue().since,paused);
  scan=false;await f.sweep();assert.equal(issue().since,paused);
});

test('旧唤醒阻挡插件刷新满五分钟只被动提醒，不重新提交',async t=>{
  const f=harness(t);
  f.hooks.restart=async()=>{throw Object.assign(new BridgeError('wake_turn_unverified','唤醒待确认'),{restartPhase:'before_stop'});};
  f.mark();await f.sweep();
  const issues=f.controller.runtimeIssues([f.x.id]);
  const pending=()=>({turnId:'original-turn',at:1000});

  const scanning=hookPairIssues([{code:'hooks_refresh_pending',message:'m',state:'waiting_idle',refresh_wait:'history_scan',since:1}],undefined,()=>'g');
  assert.deepEqual(scanning.map(row=>[row.kind,row.tier,row.factKey]),[['hooks_refresh_pending',1,'history_scan']]);
  const issue=hookPairIssues(issues,undefined,undefined,pending)[0]!;
  const since=Math.max(issues[0]!.since??0,pending().at);
  assert.equal(issueTier(issue,f.x,since+299999,undefined,{}),1);
  assert.equal(issueTier(issue,f.x,since+300000,undefined,{}),3);
  const text=roomHealthText(f.x,issue,undefined,[])!;
  assert.match(text,/wake turn ended.*may arrive late.*Do not resend/);assert.doesNotMatch(text,/original-turn/);
  assert.equal(hookPairIssues(issues,undefined,undefined,pending)[0]!.factKey,issue.factKey);
  assert.deepEqual(hookPairIssues(issues),[]);
  assert.match(hookRefreshIssueMessage({state:'blocked',error_code:'wake_turn_unverified'},true),/先不重启.*消息都已保存.*请不要重发/);
  assert.equal(f.codex.woken.length,0);
});

for(const kind of ['active','queue'] as const)test('正常轮次和队列只等待空闲，持续多久都不生成故障通知：'+kind,async t=>{
  const f=harness(t);f.hooks.readiness=async()=>({ready:false,blocker:{kind,threadId:'child'}});f.mark();await f.sweep();
  f.advance(10*60_000);await f.sweep();
  const issue=f.controller.runtimeIssues([f.x.id],true)[0]!;
  assert.equal(issue.state,'waiting_idle');assert.equal(issue.retry_command,undefined);assert.doesNotMatch(issue.message,/没法确认|核验不了/);
  assert.equal(hookPairIssues([issue])[0]!.tier,1);assert.equal(hookPairIssues([issue])[0]!.settleMs,undefined);
  assert.equal(f.controller.deliveryHold(f.x.id),undefined);assert.equal(f.calls.length,0);
  const busy=f.store.updatePeer(f.x.id,{state:'busy'});
  assert.deepEqual(f.controller.formationRuleHold(busy),{code:'waiting_rules',automatic:true,restart:true});
});

test('同一托管 Codex 原生忙碌可排队，普通等待空闲状态不能充当原生证据',async t=>{
  const f=harness(t),busy=f.store.updatePeer(f.x.id,{state:'busy'});
  f.mark();await f.sweep();
  assert.equal(f.controller.runtimeIssues([f.x.id])[0]?.state,'waiting_idle');
  assert.deepEqual(f.controller.formationRuleHold(busy),{code:'rules_session_unverified'});
  Object.assign(f.hooks,{nativeActive:()=>true});
  assert.deepEqual(f.controller.formationRuleHold(busy),{code:'waiting_rules',automatic:true,restart:true});
  assert.equal(f.calls.length,0);
  f.store.updatePeer(f.x.id,{state:'ready'});await f.sweep();
  assert.equal(f.calls.length,1);
});

test('可信的当前 Codex 载体可等待自然规则回执，缺失或失去信任时不能使用',async t=>{
  const f=harness(t),peer=f.store.peer(f.x.id),endpoint=f.store.endpoint(peer.id)!;
  await f.sweep();
  assert.deepEqual(f.controller.formationRuleHold(peer),{code:'rules_session_unverified'});
  assert.deepEqual(f.controller.formationRuleHold(peer,false,endpoint),{code:'waiting_rules',automatic:true});
  f.setTrust('required');await f.sweep();
  assert.deepEqual(f.controller.formationRuleHold(peer,false,endpoint),{code:'rules_hook_trust_required'});
  assert.equal(f.calls.length,0);
});

for(const verdict of ['trusted','unknown'] as const)test(`扩员不等待冷启动信任探测或规则回执：${verdict}`,async t=>{
  const f=harness(t),peer=f.store.updatePeer(f.x.id,{state:'busy'});
  f.mark();Object.assign(f.hooks,{nativeActive:()=>true});await f.sweep();
  let controller=f.controller;
  const binding=f.store.bindings.current(f.c.id),actor={host:'claude' as const,memberId:f.c.id,sessionId:f.c.sessionId!,callId:'cold-formation',
    formationCapability:2 as const,...(binding?{binding:{key:binding.key,epoch:binding.epoch}}:{})};
  const formation=new RoomFormation(f.store,{
    policies:()=>['claude','codex','agy'].map(host=>({host:host as Peer['host'],installed:true,enabled:true,canAttach:false,canCreate:true})),
    observe:async()=>({complete:true,candidates:[]}),supportsRoom:()=>true,rulesAdopted:member=>member.id!==peer.id,
    rulesHold:(member,queued)=>controller.formationRuleHold(member,queued),authorizeNative:()=>assert.fail('自动扩员无需表单'),
    withRosterChange:async(_ids,work)=>work(),reserve:()=>{},acceptDraft:()=>assert.fail('扩员没有草稿'),committed:()=>{},
  });
  const plan=await formation.prepare(actor);
  let entered!:()=>void,finish!:(value:HookTrust)=>void;
  const started=new Promise<void>(resolve=>{entered=resolve;}),probe=new Promise<HookTrust>(resolve=>{finish=resolve;});
  const coldTrust=new CodexHookTrust(async()=>{entered();return probe;});
  controller=new CodexHooks(f.store,{...DEFAULT_CONFIG,codexHome:f.home},f.home,coldTrust,f.hooks);
  const refreshing=controller.refresh();await started;
  try{
    assert.equal((await formation.submit(actor,plan)).status,'committed');
  }finally{finish(verdict);await refreshing;await f.settle();}
  await formation.advance(()=>true);
  assert.equal(formation.inspect(actor,plan.plan_id).status,'committed');
  assert.equal(f.calls.length,0,'忙碌期间不因组队重启 Codex');
});

for(const code of ['profile_unavailable','restart_profile_unverified','history_not_persisted'])test('配置或历史核验失败不借快照自身变化重启循环，同一进展仅重试一次：'+code,async t=>{
  const f=harness(t),normalRestart=f.hooks.restart;let writes=0,workEpoch=0,fail=true;
  Object.assign(f.hooks,{workProgress:()=>workEpoch});
  f.hooks.restart=async(peer,endpoint,onRequest)=>{
    if(!fail)return normalRestart(peer,endpoint,onRequest);
    const requestId=randomUUID();onRequest(requestId);f.controller.committing(requestId);writes++;f.progress();
    const error=code==='history_not_persisted'?new CodexNativeWorkError(code,'快照之后无法核验完整配置',{kind:'unverified',threadId:'child'}):new BridgeError(code,'快照之后无法核验完整配置');
    throw Object.assign(error,{restartPhase:'before_stop'});
  };
  f.mark();await f.sweep();assert.equal(writes,1);
  for(let index=0;index<10;index++){f.progress();f.advance(100);await f.sweep();}
  assert.equal(writes,1);assert.equal(f.controller.deliveryHold(f.x.id),undefined);
  f.advance(5000);await f.sweep();assert.equal(writes,2);
  for(let index=0;index<4;index++){f.progress();f.advance(60000);await f.sweep();}
  assert.equal(writes,2,'只读重查不能把自身落盘变化当作又一次快照的许可');
  const issue=f.controller.runtimeIssues([f.x.id],true)[0]!;assert.equal(issue.state,'blocked');assert.equal(issue.error_code,code);assert.match(issue.message,/快照之后无法核验完整配置/);
  fail=false;workEpoch++;await f.sweep();assert.equal(f.calls.length,1);assert.equal(f.controller.runtimeIssues([f.x.id]).length,0);
});

test('单次阶段预算不足不会留下永久预约，下一次正常只读重查在故障通知稳定期前完成刷新',async t=>{
  const f=harness(t);let reads=0;f.hooks.readiness=async()=>++reads===1?{ready:false,blocker:{kind:'unverified',threadId:'child'},code:'timeout',error:'阶段预算不足'}:{ready:true};
  f.mark();await f.sweep();assert.equal(f.calls.length,0);assert.equal(f.controller.deliveryHold(f.x.id),undefined);
  f.advance(5000);await f.sweep();assert.equal(f.calls.length,1);assert.equal(f.controller.runtimeIssues([f.x.id]).length,0);
});

for(const condition of ['message','question'] as const)test('快照之后被消息或问题挡住，条件解除无需新轮次就重新检查：'+condition,async t=>{
  const f=harness(t),pair=f.store.pair(f.c.id,f.x.id),normalRestart=f.hooks.restart;
  const production=(f.broker as any).codexHooks.hooks;Object.assign(f.hooks,{workProgress:production.workProgress});
  let attempts=0,cleared=false,messageId:string|undefined;
  f.hooks.restart=async(peer,endpoint,onRequest)=>{
    if(cleared)return normalRestart(peer,endpoint,onRequest);
    const requestId=randomUUID();onRequest(requestId);f.controller.committing(requestId);attempts++;f.progress();
    if(attempts===1){
      if(condition==='message'){
        messageId=f.store.accept(pair,f.c,'等待结算的输入','semantic-progress').id;f.store.claim(messageId);f.store.transition(messageId,'runtimeQueued');
      }
      else f.broker.questions.create(pair,f.x,{host:'codex',sessionId:'x',callId:'semantic-question'},
        {questions:[{header:'选择',id:'q',question:'请选择',options:[{label:'甲',description:'甲'},{label:'乙',description:'乙'}]}]});
    }
    throw Object.assign(new BridgeError(condition==='message'?'delivery_unsettled':'question_pending','等待输入结算'),{restartPhase:'before_stop'});
  };
  f.mark();await f.sweep();f.advance(5000);await f.sweep();assert.equal(attempts,2);
  cleared=true;if(messageId)f.store.transition(messageId,'contextObserved');else f.broker.questions.cancelPeer(f.x.id);
  await f.sweep();assert.equal(f.calls.length,1);assert.equal(f.controller.runtimeIssues([f.x.id]).length,0);
});

test('快照之前的根历史等待仍能由落盘进度解除，不等待无关的新轮次',async t=>{
  const f=harness(t),normalRestart=f.hooks.restart;let attempts=0,complete=false;
  f.hooks.restart=async(peer,endpoint,onRequest)=>{
    if(complete)return normalRestart(peer,endpoint,onRequest);
    onRequest(randomUUID());attempts++;throw Object.assign(new BridgeError('history_not_persisted','末轮还没写完'),{restartPhase:'before_stop'});
  };
  f.mark();await f.sweep();f.advance(5000);await f.sweep();assert.equal(attempts,2);
  complete=true;f.progress();await f.sweep();assert.equal(f.calls.length,1);
});

test('没有状态事件的配置或尾部记录修复由长期重查发现，期间不恢复快照循环',async t=>{
  const f=harness(t),normalRestart=f.hooks.restart;let attempts=0,complete=false;
  Object.assign(f.hooks,{workProgress:()=>0});
  f.hooks.restart=async(peer,endpoint,onRequest)=>{
    if(complete)return normalRestart(peer,endpoint,onRequest);
    const requestId=randomUUID();onRequest(requestId);f.controller.committing(requestId);attempts++;f.progress();
    throw Object.assign(new BridgeError('restart_profile_pending_tail','尾部记录还没写完'),{restartPhase:'before_stop'});
  };
  f.mark();await f.sweep();f.advance(5000);await f.sweep();assert.equal(attempts,2);
  complete=true;f.advance(60000);await f.sweep();assert.equal(f.calls.length,0);assert.equal(attempts,2);
  f.advance(10*60_000);await f.sweep();assert.equal(f.calls.length,1);
});

test('一次短暂的只读核验失败不会清掉快照重试上限',async t=>{
  const f=harness(t);let attempts=0;Object.assign(f.hooks,{workProgress:()=>0});
  f.hooks.restart=async(_peer,_endpoint,onRequest)=>{
    const requestId=randomUUID();onRequest(requestId);f.controller.committing(requestId);attempts++;f.progress();
    throw Object.assign(new BridgeError('profile_unavailable','配置尚未完整'),{restartPhase:'before_stop'});
  };
  f.mark();await f.sweep();f.advance(5000);await f.sweep();assert.equal(attempts,2);
  f.hooks.readiness=async()=>({ready:false,blocker:{kind:'unverified',threadId:'child'},code:'timeout',error:'短暂预算不足'});
  f.advance(10000);await f.sweep();f.hooks.readiness=async()=>({ready:true});
  f.advance(20000);await f.sweep();f.advance(40000);await f.sweep();assert.equal(attempts,2);assert.equal(f.controller.deliveryHold(f.x.id),undefined);
});

for(const interrupted of [false,true])test('快照自身短暂进程不断换号并退出不会重置失败退避，后续读取中断 '+interrupted,async t=>{
  const f=harness(t);let attempts=0;Object.assign(f.hooks,{workProgress:(f.broker as any).codexHooks.hooks.workProgress});
  f.hooks.restart=async(_peer,_endpoint,onRequest)=>{
    const requestId=randomUUID();onRequest(requestId);f.controller.committing(requestId);attempts++;f.progress();
    throw Object.assign(new BridgeError('runtime_workload_active','短暂进程仍未退出'),{restartPhase:'before_stop',restartBlocker:{pid:2147483000+attempts,procStart:'synthetic-process'}});
  };
  f.mark();await f.sweep();for(let index=0;index<5;index++){f.advance(100);await f.sweep();}assert.equal(attempts,1);
  f.advance(5000);await f.sweep();assert.equal(attempts,2);
  if(interrupted){
    const ready=f.hooks.readiness;
    f.hooks.readiness=async()=>({ready:false,blocker:{kind:'unverified',threadId:f.x.sessionId!},code:'timeout',error:'临时核验失败'});
    f.advance(10000);await f.sweep();f.hooks.readiness=ready;
  }
  for(const delay of [10000,20000,40000,60000]){f.advance(delay);await f.sweep();}assert.equal(attempts,2);
});

test('停止前等待不显示正在重启，提交停止后才显示且结果不明继续保护消息',async t=>{
  const f=harness(t);let entered!:()=>void,finish!:()=>void,requestId='';
  const started=new Promise<void>(resolve=>entered=resolve),waiting=new Promise<void>(resolve=>finish=resolve);
  f.hooks.restart=async(_peer,_endpoint,onRequest)=>{requestId=randomUUID();onRequest(requestId);entered();await waiting;throw new DeliveryError('timeout','停止结果未确认',true);};
  f.mark();await f.controller.refresh();await started;
  assert.equal(f.controller.runtimeIssues([f.x.id])[0]!.state,'waiting_idle');assert.equal(f.controller.deliveryHold(f.x.id),undefined);
  f.controller.committing(requestId);assert.equal(f.controller.runtimeIssues([f.x.id])[0]!.state,'waiting_idle');assert.equal(f.controller.deliveryHold(f.x.id),'restart_in_progress');
  f.controller.stopping(requestId);assert.equal(f.controller.runtimeIssues([f.x.id])[0]!.state,'restarting');
  finish();await f.settle();assert.equal(f.controller.runtimeIssues([f.x.id])[0]!.state,'held');assert.equal(f.controller.deliveryHold(f.x.id),'restart_incomplete');
});

for(const condition of ['intact','old_broker_alive','generation_changed','profile_unreadable','stop_submitted','pruned_request'] as const)test('停止前预约接班只在原代次完整且未提交停止时解除占用：'+condition,async t=>{
  const f=harness(t),identity=await processIdentity(process.pid),endpoint={...f.store.endpoint(f.x.id)!,pid:identity.pid,procStart:identity.startedAt},requestId=randomUUID();
  f.store.saveEndpoint(endpoint);const runtime=runtimeFor(f.home,{id:endpoint.runtimeId})!.value;saveManagedRuntime(f.home,{...runtime,state:condition==='pruned_request'?'starting':'ready',pid:identity.pid,procStart:condition==='generation_changed'?'different':identity.startedAt});
  f.mark();
  f.store.setSetting('codexHookRestarts',{version:1,entries:[[JSON.stringify(codexRuntimeRoute(endpoint)),{peerId:f.x.id,sessionId:f.x.sessionId,source:codexRuntimeRoute(endpoint),configHome:f.home,progress:'old-format',held:true,submitted:true,requestId,...(condition==='stop_submitted'?{phase:'stopping'}:{})}]]});
  f.store.event('codex.restart.requested',{requestId,hooksRefresh:true,peerId:f.x.id,sessionId:f.x.sessionId,expectedRuntime:codexRuntimeRoute(endpoint),brokerPid:condition==='old_broker_alive'?identity.pid:2147483001,brokerGeneration:condition==='old_broker_alive'?identity.startedAt:'old-broker'});
  if(condition==='profile_unreadable')writeFileSync(codexRestartProfilePath(f.home,f.x.id),'{损坏的停止凭据','utf8');
  f.hooks.readiness=async()=>({ready:false,blocker:{kind:'child_terminal',threadId:'child',processId:'fixture-terminal',verdict:'unverified'}});
  f.reload();await f.sweep();assert.equal(f.calls.length,0);
  if(condition==='pruned_request'){
    assert.equal(f.controller.deliveryHold(f.x.id),'restart_incomplete');
    const db=(f.store as unknown as {db:import('node:sqlite').DatabaseSync}).db;
    db.prepare("DELETE FROM events WHERE type='codex.restart.requested' AND json_extract(data,'$.requestId')=?").run(requestId);
    saveManagedRuntime(f.home,{...runtimeFor(f.home,{id:runtime.id})!.value,state:'ready'});f.reload();await f.sweep();
  }
  if(condition==='intact'||condition==='pruned_request'){
    assert.equal(f.controller.deliveryHold(f.x.id),undefined);assert.equal(f.controller.runtimeIssues([f.x.id])[0]!.state,'blocked');
    assert.equal(f.store.restartRequest(requestId)?.error?.restartPhase,'before_stop');
  }else assert.equal(f.controller.deliveryHold(f.x.id),'restart_incomplete');
  if(condition==='profile_unreadable'){
    const issue=f.controller.runtimeIssues([f.x.id])[0]!;
    assert.equal(issue.refresh_wait,'profile');assert.equal(issue.retry_command,undefined);
    assert.equal(issue.exit_command,'nxbridge unpair --member '+f.x.id);
    assert.match(issue.message,/Cannot read.*on user request, run /);
  }
  assert.equal(f.store.endpoint(f.x.id)?.pid,identity.pid);assert.equal(f.store.peer(f.x.id).sessionId,'x');
});

test('配置目录巡检不等 hook 失败，按目录合并告警并列出用户原会话命令',async t=>{
  const f=fixture(t),controller=(f.broker as any).codexHooks;cache(f.home);
  f.store.updatePeer(f.x.id,{cwd:f.home});f.store.saveEndpoint({...f.store.endpoint(f.x.id)!,configHome:f.home});
  const second=f.store.register(registration('codex','manual-second',{cwd:f.home,endpoint:{mode:'embedded',address:'',epoch:'manual-second',pid:2147483001,procStart:'manual-second',configHome:f.home}}));
  const otherHome=temporary(t);cache(otherHome);f.store.register(registration('codex','other-config',{cwd:otherHome,endpoint:{mode:'embedded',address:'',epoch:'other-config',pid:process.pid,procStart:'test',configHome:otherHome}}));
  const homeAlias=path.join(temporary(t),'config-alias');symlinkSync(f.home,homeAlias,process.platform==='win32'?'junction':'dir');
  f.store.register(registration('codex','manual-config-alias',{cwd:f.home,endpoint:{mode:'embedded',address:'',epoch:'manual-config-alias',pid:2147483002,procStart:'manual-alias',configHome:homeAlias}}));
  let reads=0;t.mock.method((f.broker as any).hookTrust,'read',async(configHome:string)=>{reads++;return sameDirectory(configHome,f.home)?'required':'trusted';});
  await controller.refresh();await(f.broker as any).runtimeHealth.waitForIdle();
  const issues=(f.broker.status() as any).capabilities.integrationIssues.filter((issue:any)=>issue.scope==='config');
  assert.equal(reads,2);assert.equal(issues.length,1);assert.ok(sameDirectory(issues[0].config_home,f.home));
  const commands=issues[0].user_windows.map((window:any)=>window.resume_command) as string[];
  assert.ok(commands.every(command=>command.includes(f.home)&&command.includes('CODEX_HOME')));
  assert.deepEqual(commands.map(command=>command.slice(command.indexOf('codex resume '))).sort(),['codex resume manual-config-alias','codex resume manual-second','codex resume x']);
  assert.equal(f.broker.pairAnomalies.evidence(f.x).hookError,undefined);assert.equal(f.broker.pairAnomalies.evidence(second).hookError,undefined);

  const pair=f.store.pair(f.c.id,f.x.id),endpoint=f.store.endpoint(f.c.id)!,revision='fixture-scope';
  f.store.saveEndpoint({...endpoint,modRevision:revision});
  const binding=f.store.bindings.current(f.c.id)!;
  const actor={host:'claude' as const,memberId:f.c.id,sessionId:'c',callId:'scope',binding:{key:binding.key,epoch:binding.epoch}};
  const read=()=> (f.broker as any).modRead(actor,'status',{
    sessionId:'c',native:{pid:endpoint.pid,procStart:endpoint.procStart},revision,
  },endpoint.epoch);
  const windowSessions=(view:any)=>view.integrationIssues.flatMap((issue:any)=>issue.user_windows??[]).map((row:any)=>row.session_id);
  const legacy=await read();
  assert.ok(windowSessions(legacy).includes('manual-second'),'两人快速状态仍列出同一 Codex 配置目录的其他旧窗口');
  f.broker.enableRooms();
  const g=f.store.register(registration('agy','scope-gemini'));
  f.store.rooms.promotePair(pair.id,g.id,f.store.rooms.room(pair.id)!.revision);
  const room=f.broker.status(actor) as any;
  assert.deepEqual(windowSessions(room),['x'],'房间状态只展开房间里的旧窗口');
  assert.ok(!(await read()).integrationIssues.some((issue:any)=>issue.user_windows?.length));
});

test('缓存内容真正改变才标记原代次，安装恢复重放不追加后来创建的后台',async t=>{
  const f=harness(t),source=path.join(f.home,'marketplace','plugins','codex'),target=path.join(f.home,'plugins','cache','nxbridge-local','nxbridge','local');
  for(const root of [source,target]){mkdirSync(path.join(root,'.codex-plugin'),{recursive:true});atomicJson(path.join(root,'.codex-plugin','plugin.json'),{name:'nxbridge'});atomicJson(path.join(root,'runtime.json'),{home:f.home});}
  writeFileSync(path.join(source,'guide.md'),'新版完整指南','utf8');writeFileSync(path.join(target,'guide.md'),'旧版指南','utf8');
  const original=f.store.endpoint(f.x.id)!.runtimeId;
  await assert.rejects(commitCache(f.home,'codex',f.home,source,target,step=>{if(step==='cache:codex:hook-refresh')throw Error('记录发布后中断');}),/记录发布后中断/);
  const recorded=codexHookRefreshRecords(f.home);assert.equal(recorded.length,1);assert.deepEqual(recorded[0]!.value.runtimes.map(runtime=>runtime.id),[original]);
  f.add();await recoverSetup(f.home);assert.deepEqual(codexHookRefreshRecords(f.home),recorded);assert.equal(existsSync(path.join(f.home,'setup-pending.json')),false);
  await commitCache(f.home,'codex',f.home,source,target);assert.deepEqual(codexHookRefreshRecords(f.home),recorded);
});

test('用户窗口记录损坏仅报告诊断，不阻止已有后台的安全自动刷新',async t=>{
  const f=harness(t),file=new CodexUserHookGenerations(f.home).ledgerPath;
  writeFileSync(file,'损坏的用户窗口测试账本','utf8');
  f.mark();await f.sweep();
  assert.equal(f.calls.length,1);
  const issue=f.controller.configIssues().find(value=>'reason'in value&&value.reason==='user_records_invalid');
  assert.ok(issue);assert.equal(issue.tier,1);assert.equal(issue.file,file);
  assert.equal(readFileSync(file,'utf8'),'损坏的用户窗口测试账本');
});

test('信任前不重启，忙碌与原生后台任务结束后才按原会话刷新，标记不会循环',async t=>{
  const f=harness(t);f.mark();f.setTrust('required');await f.sweep();assert.equal(f.calls.length,0);
  assert.deepEqual(f.controller.runtimeIssues([f.x.id]),[]);
  assert.ok(f.controller.configIssues([f.x.id]).some(item=>item.code==='hooks_trust_required'));
  f.setTrust('trusted');f.store.updatePeer(f.x.id,{state:'busy'});await f.sweep();assert.equal(f.calls.length,0);
  f.store.updatePeer(f.x.id,{state:'ready'});f.ready(false);await f.sweep();assert.equal(f.calls.length,0);
  f.ready(true);await f.sweep();assert.equal(f.calls.length,1);assert.equal(f.calls[0]!.peerId,f.x.id);assert.equal(codexHookRefreshRecords(f.home).length,0);
  await f.sweep();assert.equal(f.calls.length,1);
});

for(const change of ['leave','rejoin'] as const)test('原生空闲核验期间离开或重入不继承旧成员的自动刷新：'+change,async t=>{
  const f=harness(t),room=f.store.cooperationFor(f.x.id)!;
  await activeRefreshEndpoint(f);
  f.store.rooms.join(room.id,f.store.placeholder('agy',f.home).id);
  const membership=f.store.cooperationFor(f.x.id)!,readiness=f.hooks.readiness;
  f.mark();f.store.updatePeer(f.x.id,{state:'offline'});
  f.hooks.readiness=async()=>{
    f.store.rooms.leave(room.id,f.x.id);
    if(change==='rejoin')f.store.rooms.join(room.id,f.x.id);
    return{ready:true};
  };
  await f.sweep();assert.equal(f.calls.length,0);
  if(change==='rejoin'){
    assert.notEqual(f.store.cooperationFor(f.x.id)?.membershipId,membership.membershipId);
    f.hooks.readiness=readiness;await f.sweep();assert.equal(f.calls.length,1);
  }else assert.equal(f.store.cooperationFor(f.x.id),undefined);
});

for(const group of [false,true])test('正常卸载的离线后台在当前协作中继续核验空闲，离开后不刷新：'+group,async t=>{
  const f=harness(t);
  if(group){
    const room=f.store.cooperationFor(f.x.id)!;
    f.store.rooms.join(room.id,f.store.placeholder('agy',f.home).id);
    assert.equal(f.store.pairFor(f.x.id),undefined);
  }
  await activeRefreshEndpoint(f);f.mark();f.store.updatePeer(f.x.id,{state:'offline'});f.ready(false);
  await f.sweep();assert.equal(f.calls.length,0);
  assert.equal(f.controller.runtimeIssues([f.x.id])[0]?.state,'waiting_idle');
  f.ready(true);f.progress();await f.sweep();assert.equal(f.calls.length,1);
  f.mark();f.store.updatePeer(f.x.id,{state:'offline'});
  const room=f.store.cooperationFor(f.x.id)!;
  if(group)f.store.rooms.leave(room.id,f.x.id);
  else f.store.unpair(room.id);
  await f.sweep();
  assert.equal(f.calls.length,1);assert.deepEqual(f.controller.runtimeIssues([f.x.id]),[]);
});

test('重启等待本轮消息泵结束并串行处理多个后台，不等待自己',async t=>{
  const f=harness(t),second=f.add();f.mark();
  let finishPump!:()=>void;f.setPump(new Promise<void>(resolve=>{finishPump=resolve;}));
  let release!:()=>void,active=0,peak=0;
  f.hooks.restart=async(peer,endpoint,onRequest)=>{
    active++;peak=Math.max(peak,active);f.calls.push({peerId:peer.id,endpoint});onRequest(randomUUID());
    if(peer.id===f.x.id)await new Promise<void>(resolve=>{release=resolve;});
    f.replace(peer,endpoint);f.controller.completed(peer);active--;return{restarted:true};
  };
  await f.controller.refresh();await Promise.resolve();assert.equal(f.calls.length,0);
  finishPump();await new Promise(resolve=>setImmediate(resolve));assert.ok(release);assert.equal(f.calls.length,1);
  release();await f.settle();assert.deepEqual(f.calls.map(call=>call.peerId),[f.x.id,second.id]);assert.equal(peak,1);
});

test('停止前拒绝只在实际历史或信任进展后重试，失效信任不能通过最终门禁',async t=>{
  const f=harness(t);f.mark();const succeed=f.hooks.restart;
  f.hooks.restart=async(peer,endpoint,onRequest)=>{
    f.calls.push({peerId:peer.id,endpoint});onRequest(randomUUID());throw Object.assign(new BridgeError('history_not_persisted','末轮还没写完'),{restartPhase:'before_stop'});
  };
  await f.sweep();await f.sweep();assert.equal(f.calls.length,1);
  f.hooks.restart=succeed;f.progress();await f.sweep();assert.equal(f.calls.length,2);
  const next=f.store.peer(f.x.id);f.mark();t.mock.method(f.controller,'schedule',()=>{});await f.controller.refresh();f.controller.guard(next,f.store.endpoint(next.id)!);
  f.setTrust('required');assert.doesNotThrow(()=>f.controller.guard(next,f.store.endpoint(next.id)!));
});

for(const ending of ['completed','rolled_back','failed','interrupted'])test('房间轮询保留旧子结果唤醒，历史确认结束后可自动刷新：'+ending,async t=>{
  const f=harness(t),pair=f.store.cooperationFor(f.x.id)!;
  f.store.rooms.join(pair.id,f.store.placeholder('agy',f.home).id);
  assert.equal(f.store.cooperationFor(f.x.id)?.kind,'room');
  assert.equal(f.store.pairFor(f.x.id),undefined,'覆盖没有旧配对兼容对象的真实房间');
  Object.assign(f.broker.adapters,{agy:new AgyAdapter(f.home,{},async()=>{throw new Error('此夹具不启动原生后台。');})});
  f.broker.installRoomSupport({MEMBER_RULES_REVISION:'mr:wake-fixture',composeMemberRules:()=> 'current neutral rules',familySection:()=>''});
  const production=(f.broker as any).codexHooks.hooks;
  Object.assign(f.hooks,{progress:production.progress,workProgress:production.workProgress,risk:production.risk});
  (f.broker as any).codexHooks=f.controller;

  const identity=await processIdentity(process.pid),endpoint={...f.store.endpoint(f.x.id)!,pid:identity.pid,procStart:identity.startedAt,address:'ws://127.0.0.1:54321'};
  f.store.saveEndpoint(endpoint);
  saveManagedRuntime(f.home,{...runtimeFor(f.home,{id:endpoint.runtimeId})!.value,pid:identity.pid,procStart:identity.startedAt,endpoint:endpoint.address,authenticatedLoopback:true});
  const file=path.join(f.home,'completed-child-wake.jsonl'),turnId='ended-child-wake';
  const at=Date.now()-2000,row=(payload:unknown,offset:number)=>JSON.stringify({timestamp:new Date(at+offset).toISOString(),type:'event_msg',payload})+'\n';
  writeFileSync(file,JSON.stringify({type:'session_meta',payload:{id:f.x.sessionId}})+'\n'+row({type:'task_started',turn_id:turnId},0),'utf8');
  f.store.setSetting('codexTranscript:'+f.x.id,{sessionId:f.x.sessionId,file});
  const key='codexWake:'+f.x.id,scope=JSON.stringify([pair.id,f.x.sessionId,endpoint.epoch,endpoint.bindingEpoch]);
  f.store.setSetting(key,{scope,anchor:randomUUID(),attempts:1,at,turnId});
  const summary=ending==='completed'||ending==='rolled_back';
  if(summary)f.broker.deliveryHealth.enqueue(pair.id,f.x.id,{id:'old-restart-summary',kind:'bridge_restart',state:'pending',message:'协调器已重启，旧消息已经检查'});
  let attempts=0,stops=0;
  f.hooks.restart=async(peer,current,onRequest)=>{
    attempts++;const requestId=randomUUID();onRequest(requestId);
    return f.broker.dispatch('codex.restart',{peer_id:peer.id,session_id:peer.sessionId,request_id:requestId,
      hooks_refresh:true,preserve_pause:true,expected_runtime:codexRuntimeRoute(current)}) as Promise<any>;
  };
  (f.codex as any).restart=async(peer:Peer,current:Endpoint,guard:(stage?:'prepare')=>void,options:any)=>{
    guard('prepare');await options.beforeStop();await options.beforeCommit();
    await options.verifyDelivery({id:peer.sessionId,path:file,turns:[]});guard();
    await options.beforeStop();guard();options.claimStop();options.onStopSubmitted();stops++;
    const replacement=f.replace(peer,current);
    return{oldPid:current.pid,pid:replacement.pid,resumed:{model:'gpt-6.1-sol',reasoningEffort:'xhigh'}};
  };
  (f.broker as unknown as {roomServices:RoomServices}).roomServices.runtime.poll({only:f.x.id});
  assert.equal(f.store.setting<{turnId:string}>(key)?.turnId,turnId);
  f.mark();await f.sweep();
  assert.equal(attempts,1);assert.equal(stops,0,'只有空闲状态、没有精确结束证据时不能清除预约');
  assert.equal(f.store.setting<any>(key)?.completed,undefined);
  const terminal=ending==='interrupted'?{type:'turn_aborted',turn_id:turnId}:
    {type:'task_complete',turn_id:turnId,status:ending==='failed'?'failed':'completed'};
  appendFileSync(file,row(terminal,1000),'utf8');
  if(ending==='rolled_back')appendFileSync(file,row({type:'thread_rolled_back',num_turns:1},1500),'utf8');
  await f.broker.pump();
  if(!summary)f.advance(610000);
  await f.sweep();
  assert.equal(stops,1,'历史补证推进实际状态后自动刷新，不需要手动重试或改账本');
  assert.equal(f.store.peer(f.x.id).sessionId,f.x.sessionId);
  assert.notEqual(f.store.endpoint(f.x.id)?.epoch,endpoint.epoch);
  assert.equal(f.store.setting<any>(key)?.completed,true);
  if(summary)assert.equal(f.broker.deliveryHealth.noticeState(pair.id,f.x.id,'old-restart-summary'),'pending','信息提示保留，不伪造投递');
  assert.equal(f.store.events().filter(event=>event.type==='wake.completed').length,1);
});

test('旧运行时已删除而替代会话未核验时，跨协调器重建仍暂停投递与后续重启',async t=>{
  const f=harness(t),second=f.add();f.mark();const succeed=f.hooks.restart;let requestId='';
  f.hooks.restart=async(peer,endpoint,onRequest)=>{
    f.calls.push({peerId:peer.id,endpoint});requestId=randomUUID();onRequest(requestId);f.store.event('codex.restart.requested',{requestId});f.controller.requested(requestId);f.requests.add(requestId);f.replace(peer,endpoint);
    throw new DeliveryError('timeout','停止后结果不明',true);
  };
  await f.sweep();assert.equal(f.calls.length,1);assert.equal(f.controller.deliveryHold(f.x.id),'restart_incomplete');
  f.reload();await f.sweep();assert.equal(f.calls.length,1);assert.equal(f.controller.deliveryHold(f.x.id),'restart_incomplete');
  const held=f.controller.runtimeIssues([f.x.id])[0]!;assert.equal(held.state,'held');assert.equal(held.retry_command,'nxbridge restart codex --member '+f.x.id);assert.equal(held.request_id,requestId);
  assert.equal(codexHookRefreshRecords(f.home).length,1);assert.ok(readJson<any>(path.join(f.home,'codex-hook-refresh',codexHookRefreshRecords(f.home)[0]!.value.id+'.json')));
  f.requests.delete(requestId);f.hooks.restart=succeed;await f.sweep();assert.deepEqual(f.calls.map(call=>call.peerId),[f.x.id,second.id]);assert.equal(f.controller.deliveryHold(f.x.id),'restart_incomplete');
  f.controller.completed(f.store.peer(f.x.id));await f.sweep();assert.equal(f.controller.deliveryHold(f.x.id),undefined);
});

test('目标已变为用户窗口的确定拒绝不会阻塞其他后台，也不暂停该窗口投递',async t=>{
  const f=harness(t),second=f.add();f.mark();const succeed=f.hooks.restart;
  f.hooks.restart=async(peer,endpoint,onRequest)=>{
    if(peer.id!==f.x.id)return succeed(peer,endpoint,onRequest);
    f.calls.push({peerId:peer.id,endpoint});f.store.updatePeer(peer.id,{owner:'user'});return{restarted:false};
  };
  await f.sweep();assert.deepEqual(f.calls.map(call=>call.peerId),[f.x.id,second.id]);assert.equal(f.controller.deliveryHold(f.x.id),undefined);
});

test('入口字节单独改变时记录旧代次，安装完成后直接用已有信任刷新',async t=>{
  const f=harness(t);let reads=0;t.mock.method(f.trust as any,'read',async()=>{reads++;return'trusted';});
  await f.trust.check(f.home,f.home);
  const state:{managedFiles:{file:string;content:string}[];pendingSetup?:unknown}={managedFiles:[],pendingSetup:{stage:'入口准备中'}};
  const {commitActivation}=await import('../install/setup-journal.js');
  await commitActivation(f.home,state,[{file:path.join(f.home,'bin','code-only.cjs'),content:'// '+managedMarker(f.home)+'\n'}],{owner:managedMarker(f.home),buildId:'new-entry-only',roots:[]},undefined,[f.home]);
  await f.sweep();assert.equal(f.calls.length,0);assert.equal(f.trust.current(f.home,f.home),'trusted');
  assert.throws(()=>f.controller.guard(f.store.peer(f.x.id),f.store.endpoint(f.x.id)!),{code:'setup_pending'});
  delete state.pendingSetup;atomicJson(path.join(f.home,'setup-state.json'),state);await f.sweep();
  assert.equal(f.calls.length,1);assert.equal(reads,1);assert.equal(codexHookRefreshRecords(f.home).length,0);
});

test('确定未重启的回执在协调器重建后释放预约，结果不明仍暂停直接取件',async t=>{
  const f=harness(t);f.mark();let requestId='';
  f.hooks.restart=async(peer,endpoint,onRequest)=>{f.calls.push({peerId:peer.id,endpoint});requestId=randomUUID();onRequest(requestId);f.store.event('codex.restart.requested',{requestId});f.controller.requested(requestId);return{text:'等待原请求核验'};};
  await f.sweep();assert.equal(f.controller.deliveryHold(f.x.id),'restart_incomplete');
  const pair=f.store.pair(f.c.id,f.x.id),message=f.store.accept(pair,f.c,'仍需保留的正文','held-pickup');
  (f.broker as any).codexHooks=f.reload();
  const received=f.broker.receive({host:'codex',sessionId:'x',callId:'held-pickup'}) as any;
  assert.deepEqual(received.messages,[]);assert.equal(received.reason,'restart_incomplete');assert.equal(f.store.message(message.id).state,'accepted');
  assert.equal((f.broker as any).subagentContextAllowed(f.store.peer(f.x.id),false),false);
  f.store.event('codex.restart.result',{requestId,response:{restarted:false}});f.store.updatePeer(f.x.id,{owner:'user'});
  await f.sweep();assert.equal(f.controller.deliveryHold(f.x.id),undefined);assert.equal(f.calls.length,1);
});

test('自动刷新跳过用户窗口、子代理、前台、daemon 与未知原生代次',async t=>{
  for(const kind of ['user','subagent','foreground','daemon','unknown'] as const){
    const f=harness(t);f.mark();
    if(kind==='user')f.store.updatePeer(f.x.id,{owner:'user'});
    if(kind==='subagent')f.store.savePeer({...f.store.peer(f.x.id),kind:'subagent'});
    if(kind==='foreground')f.store.saveEndpoint({...f.store.endpoint(f.x.id)!,mode:'embedded'});
    if(kind==='daemon')f.store.saveEndpoint({...f.store.endpoint(f.x.id)!,daemon:{address:'unix://shared'}});
    if(kind==='unknown')f.store.saveEndpoint({...f.store.endpoint(f.x.id)!,pid:null,procStart:null});
    await f.sweep();assert.equal(f.calls.length,0,kind);
  }
});

test('单个后台的只读核验失败不阻塞其他后台，读取恢复后继续原代次',async t=>{
  const f=harness(t),second=f.add();f.mark();const ready=f.hooks.readiness;let unavailable=true;
  f.hooks.readiness=async(peer,endpoint)=>{if(peer.id===f.x.id&&unavailable)throw new DeliveryError('disconnected','原连接暂时不可读');return ready(peer,endpoint);};
  await f.sweep();assert.deepEqual(f.calls.map(call=>call.peerId),[second.id]);assert.match(f.controller.runtimeIssues([f.x.id])[0]!.error!,/暂时不可读/);
  unavailable=false;f.progress();await f.sweep();assert.deepEqual(f.calls.map(call=>call.peerId),[second.id,f.x.id]);
});

test('旧版误记为阻塞的已删除助手只触发一次完整重查，核验仍拒绝时保留等待',{skip:process.platform!=='linux'},async t=>{
  const f=harness(t);f.mark();
  const owner=await processIdentity(process.pid);
  f.hooks.restart=async(peer,endpoint,onRequest)=>{
    f.calls.push({peerId:peer.id,endpoint});onRequest(randomUUID());
    throw Object.assign(new BridgeError('runtime_workload_active','核验未通过'),{restartPhase:'before_stop',
      restartBlocker:{pid:owner.pid,procStart:owner.startedAt,image:'codex-code-mode-host (deleted)'}});
  };
  await f.sweep();
  const prior=f.store.setting<{entries:[string,{blocker:{image:string}}][]}>('codexHookRestarts')!;
  prior.entries[0]![1].blocker.image='codex-code-mode-host (deleted)';
  f.store.setSetting('codexHookRestarts',prior);
  f.store.updatePeer(f.x.id,{state:'busy'});f.reload();await f.sweep();
  const issue=f.controller.runtimeIssues([f.x.id])[0]!;
  assert.equal(issue.state,'waiting_idle');
  assert.equal(issue.retry_command,undefined);
  assert.equal(issue.blocker,undefined);
  assert.equal(f.calls.length,1);
  f.store.updatePeer(f.x.id,{state:'ready'});
  for(let i=0;i<2;i++){f.advance(60000);f.reload();await f.sweep();}
  assert.equal(f.calls.length,2);
});

async function runningBlocker(t:TestContext,home:string){
  const child=spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{windowsHide:true,stdio:'ignore'}),closed=once(child,'close');
  const owner=await rememberOwnedChild(home,child,'host-control');assert.ok(owner);
  const stop=async()=>{await releaseOwnedProcess(owner);await closed;};
  t.after(stop);
  return{identity:owner.identity,stop};
}

test('活进程阻塞结论只在同一份工作证据内复用，新进展或精确代次退出后重新核验',async t=>{
  for(const change of ['progress','exit']){
    const f=harness(t);f.mark();
    const owner=await runningBlocker(t,f.home);
    const succeed=f.hooks.restart;
    f.hooks.restart=async(peer,endpoint,onRequest)=>{f.calls.push({peerId:peer.id,endpoint});onRequest(randomUUID());throw Object.assign(new BridgeError('runtime_workload_active','后台 Git 还没有结束'),{restartPhase:'before_stop',restartBlocker:{pid:owner.identity.pid,procStart:owner.identity.startedAt}});};
    await f.sweep();f.advance(60000);f.reload();await f.sweep();assert.equal(f.calls.length,1);
    if(change==='exit')await owner.stop();else f.progress();
    f.hooks.restart=succeed;await f.sweep();assert.equal(f.calls.length,2);
    if(change==='progress')assert.equal(await ownedProcessState(owner.identity),'alive');
  }
});

test('接回后遇到两代存活工作进程，逐个等到退出再自动刷新同一会话',async t=>{
  const f=harness(t),first=await runningBlocker(t,f.home),second=await runningBlocker(t,f.home);
  const original=f.store.endpoint(f.x.id)!,restart=f.hooks.restart;
  let attempts=0;
  f.hooks.restart=async(peer,endpoint,onRequest)=>{
    assert.equal(peer.sessionId,f.x.sessionId);
    assert.equal(endpoint.runtimeId,original.runtimeId);
    if(++attempts===4)return restart(peer,endpoint,onRequest);
    onRequest(randomUUID());
    const phase={restartPhase:'before_stop',restartMaintenanceResumeSubmitted:true};
    if(attempts===1)throw Object.assign(new BridgeError('history_not_persisted','接回后尚未落盘'),phase);
    const {pid,startedAt:procStart}=(attempts===2?first:second).identity;
    throw Object.assign(new BridgeError('runtime_workload_active','工作进程仍在运行'),phase,{restartBlocker:{pid,procStart}});
  };
  f.mark();await f.sweep();f.advance(5000);await f.sweep();
  for(const [index,owner] of [first,second].entries()){
    f.advance(60000);await f.sweep();
    assert.equal(attempts,index+2);
    const issue=f.controller.runtimeIssues([f.x.id])[0]!;
    assert.equal(issue.blocker?.pid,owner.identity.pid);
    assert.equal(issue.maintenance_attempts,1,'正常等待不计入维护失败');
    await owner.stop();await f.sweep();
  }
  assert.equal(attempts,4);assert.equal(f.calls.length,1);
  assert.notEqual(f.store.endpoint(f.x.id)!.runtimeId,original.runtimeId);
  assert.equal(f.controller.runtimeIssues([f.x.id]).length,0);
});

test('旧版进程等待缺少工作进度时先保留阻塞，下一次重建仍能识别真正的工作变化',async t=>{
  const f=harness(t),owner=await processIdentity(process.pid),restart=f.hooks.restart;
  const reads=t.mock.method(f.hooks,'readiness');let work=0;
  Object.assign(f.hooks,{workProgress:()=>work});
  f.hooks.restart=async(_peer,_endpoint,onRequest)=>{
    onRequest(randomUUID());
    throw Object.assign(new BridgeError('runtime_workload_active','进程尚未退出'),{restartPhase:'before_stop',
      restartBlocker:{pid:owner.pid,procStart:owner.startedAt}});
  };
  f.mark();await f.sweep();
  const prior=f.store.setting<{entries:[string,{workProgress?:string}][]}>('codexHookRestarts')!;
  delete prior.entries[0]![1].workProgress;
  f.store.setSetting('codexHookRestarts',prior);f.hooks.restart=restart;
  f.progress();f.reload();await f.sweep();
  f.advance(610000);f.progress();await f.sweep();
  assert.equal(reads.mock.callCount(),1);assert.equal(f.calls.length,0);
  work++;f.reload();await f.sweep();assert.equal(f.calls.length,1);
});

test('暂停后台丢失和恢复同一轮观察不解除进程等待，新一轮工作才重新核验',async t=>{
  const f=harness(t),id=f.x.id,endpoint=await activeRefreshEndpoint(f),pair=f.store.pairFor(id)!;
  f.store.rooms.adoptPair(pair.id,f.store.rooms.room(pair.id)!.revision);
  f.store.rooms.setPaused(pair.id,true);f.store.updatePeer(id,{state:'paused',pauseReason:'interrupted'});
  const broker=f.broker as any,production=broker.codexHooks.hooks;
  Object.assign(f.hooks,{progress:production.progress,workProgress:production.workProgress});
  const reads=t.mock.method(f.hooks,'readiness');
  f.hooks.restart=async(_peer,_route,onRequest)=>{
    onRequest(randomUUID());
    throw Object.assign(new BridgeError('runtime_workload_active','原进程仍在运行'),{restartPhase:'before_stop',
      restartBlocker:{pid:endpoint.pid,procStart:endpoint.procStart}});
  };
  const turn=(turnId:string)=>{
    for(const method of ['turn/started','turn/completed'])f.broker.health.observe(endpoint.address,{
      method,params:{threadId:f.x.sessionId,turn:{id:turnId,status:method==='turn/started'?'inProgress':'completed'}}});
  };
  turn('first');f.mark();await f.sweep();
  f.broker.health.forget(endpoint.address);f.reload();await f.sweep();
  assert.equal(reads.mock.callCount(),1,'重建丢失空闲轮次的内存快照');
  turn('first');await f.sweep();assert.equal(reads.mock.callCount(),1,'恢复相同的已完成轮次');
  const history=t.mock.method(broker.codexWake.history,'state',()=>'closed');
  const checking=t.mock.method(broker.subagentCompletions,'refreshWait',()=>'children');
  await f.sweep();history.mock.restore();checking.mock.restore();await f.sweep();
  assert.equal(reads.mock.callCount(),1,'临时历史和子任务检查不能改变工作范围');
  turn('next');await f.sweep();assert.equal(reads.mock.callCount(),2);
  f.broker.health.forget(endpoint.address);f.reload();await f.sweep();assert.equal(reads.mock.callCount(),2);
  f.broker.pairAnomalies.integration(f.store.peer(id),{turn:true,turnId:'last'});
  await f.sweep();assert.equal(reads.mock.callCount(),3,'新轮次的持久开始证据也能解除等待');
});

test('根会话断连和同一副本重试不解除进程等待，副本结清后重新核验',async t=>{
  const f=harness(t),id=f.x.id,endpoint=await activeRefreshEndpoint(f),production=(f.broker as any).codexHooks.hooks;
  Object.assign(f.hooks,{progress:production.progress,workProgress:production.workProgress});
  const reads=t.mock.method(f.hooks,'readiness');
  f.hooks.restart=async(_peer,_route,onRequest)=>{
    onRequest(randomUUID());
    throw Object.assign(new BridgeError('runtime_workload_active','原进程仍在运行'),{restartPhase:'before_stop',
      restartBlocker:{pid:endpoint.pid,procStart:endpoint.procStart}});
  };
  const copy=f.store.accept(f.store.pairFor(id)!,f.c,'仍在投递的输入','process-wait');
  const claim=f.store.claimPair(copy.id);
  assert.ok(claim);
  f.mark();await f.sweep();assert.equal(reads.mock.callCount(),1);
  f.store.updatePeer(id,{state:'offline'});f.reload();await f.sweep();
  assert.equal(reads.mock.callCount(),1,'失去订阅不是新的工作');
  f.store.updatePeer(id,{state:'ready'});
  assert.ok(f.store.settlePairAttempt(copy.id,claim,'accepted'));
  await f.sweep();assert.equal(reads.mock.callCount(),1);
  assert.ok(f.store.claim(copy.id));
  f.store.transition(copy.id,'runtimeQueued');await f.sweep();
  assert.equal(reads.mock.callCount(),1,'同一副本重新提交不改变待办');
  f.store.transition(copy.id,'contextObserved');await f.sweep();
  assert.equal(reads.mock.callCount(),2);
});

test('启动握手只丢失子端点时保留进程等待，同代子代理的新一轮才重新核验',async t=>{
  const f=harness(t),endpoint=await activeRefreshEndpoint(f),broker=f.broker as any,production=broker.codexHooks.hooks;
  f.store.updatePeer(f.x.id,{state:'paused',pauseReason:'interrupted'});
  const input=registration('codex','child',{kind:'subagent',parentId:f.x.sessionId!,state:'ready',endpoint});
  const child=f.store.register(input);
  Object.assign(f.hooks,{progress:production.progress,workProgress:production.workProgress});
  const reads=t.mock.method(f.hooks,'readiness');
  f.hooks.restart=async(_peer,_route,onRequest)=>{
    onRequest(randomUUID());
    throw Object.assign(new BridgeError('runtime_workload_active','原进程仍在运行'),{restartPhase:'before_stop',
      restartBlocker:{pid:endpoint.pid,procStart:endpoint.procStart}});
  };
  f.mark();await f.sweep();assert.equal(reads.mock.callCount(),1);

  t.mock.method(broker,'armSchedulers',()=>{});
  f.codex.observe=async()=>{};
  f.codex.connect=async()=>{throw new BridgeError('timeout','握手超时');};
  await f.broker.start();await new Promise<void>(resolve=>setImmediate(resolve));
  assert.equal(f.store.endpoint(child.id),undefined);assert.equal(f.store.peer(child.id).state,'offline');
  assert.deepEqual(codexRuntimeRoute(f.store.endpoint(f.x.id)!),codexRuntimeRoute(endpoint));
  const history=t.mock.method(f.store,'endpoints');
  production.workProgress(f.store.peer(f.x.id),endpoint,{});
  assert.ok(history.mock.calls.every(call=>call.arguments[0]),'进程等待只读取当前运行时的候选端点');
  history.mock.restore();
  f.reload();await f.sweep();assert.equal(reads.mock.callCount(),1,'失去子端点观察不能重启预检');
  assert.equal(f.store.register(input).id,child.id);assert.ok(f.store.endpoint(child.id));
  f.store.register(registration('codex','other',{kind:'subagent',parentId:f.x.sessionId!,state:'offline',
    endpoint:{...endpoint,runtimeId:'previous-runtime'}}));
  f.store.register(registration('codex','unrelated',{kind:'subagent',parentId:'other-root',state:'offline',endpoint}));
  await f.sweep();assert.equal(reads.mock.callCount(),1,'同代重连、旧代端点和其他父链都不是当前会话的新工作');
  f.broker.pairAnomalies.integration(f.store.peer(child.id),{turn:true,turnId:'new-child-turn'});
  await f.sweep();assert.equal(reads.mock.callCount(),2);
});

for(const until of ['rollback','sealed','retry','target'] as const)test('过期的 hooks 检查不能写入失败记录或启动会话 '+until,async t=>{
  const f=harness(t),next=f.add(),read=f.hooks.readiness;
  let epoch=1,paused=false,held=false;
  Object.assign(f.hooks,{epoch:()=>epoch,paused:()=>paused,blocked:(id:string)=>id===f.x.id&&held});
  f.hooks.readiness=async(peer,endpoint)=>{
    if(peer.id!==f.x.id)return read(peer,endpoint);
    if(until==='target')held=true;
    if(until==='rollback'||until==='sealed')epoch+=2;
    if(until==='sealed')paused=true;
    throw new BridgeError(until==='retry'?'handoff_retry':'timeout','迟到的检查');
  };
  f.mark();await f.sweep();
  assert.ok(!f.calls.some(value=>value.peerId===f.x.id));
  assert.ok(!f.store.events().some(row=>row.type==='codex.hooks.readiness_held'));
  assert.doesNotMatch(JSON.stringify(f.store.setting('codexHookRestarts')??{}),/hooks_readiness_unavailable|handoff_retry/);
  if(until==='target')assert.ok(f.calls.some(value=>value.peerId===next.id));
  held=paused=false;f.hooks.readiness=read;await f.sweep();
  assert.ok(f.calls.some(value=>value.peerId===f.x.id));
});

test('临时接管已经交还，接管前读取的空闲结果仍须丢弃，其他成员独立刷新',async t=>{
  const f=harness(t),other=f.add(),read=f.hooks.readiness,controls=f.broker.adapters.codex.nativeControls;
  Object.assign(f.hooks,{observeTarget:(id:string)=>controls.observe(id)});
  f.hooks.readiness=async(peer,endpoint)=>{
    const result=await read(peer,endpoint);
    if(peer.id===f.x.id)controls.claimed(peer.id);
    return result;
  };
  f.mark();await f.sweep();assert.deepEqual(f.calls.map(value=>value.peerId),[other.id]);
  f.hooks.readiness=read;await f.sweep();assert.equal(f.calls[1]?.peerId,f.x.id);
});

for(const phase of ['预检','已预约','提交中','已停止'] as const)test('交接撤销自动刷新时按原代次持久化预算和停止证明：'+phase,async t=>{
  const f=harness(t),other=f.add(),id=f.x.id,request=randomUUID();
  let epoch=0,starts=0;
  Object.assign(f.hooks,{epoch:()=>epoch});
  f.hooks.readiness=async peer=>({ready:peer.id===id});
  f.hooks.restart=async(_peer,_endpoint,onRequest)=>{
    if(++starts===1){
      onRequest(randomUUID());
      throw Object.assign(new BridgeError('native_prepare_failed','原维护失败'),{restartPhase:'before_stop',restartMaintenanceResumeSubmitted:true});
    }
    if(phase==='预检'){

      f.controller.completed(other);epoch++;
    }else{
      onRequest(request);f.controller.requested(request);
      if(phase!=='已预约')f.controller.committing(request);
      if(phase==='已停止')f.controller.stopping(request);
    }
    throw Object.assign(new BridgeError('handoff_retry','交接'),{restartPhase:'before_stop'});
  };
  const saved=()=>f.store.setting<{entries:[string,{peerId:string;maintenanceResumeFailures:number;requestId:string;held:boolean}][]}>('codexHookRestarts')!.entries.find(([,entry])=>entry.peerId===id)![1];
  f.mark();await f.sweep();const before=saved();
  f.advance(60000);f.progress();await f.sweep();assert.equal(starts,2);
  if(phase==='已停止'){
    assert.equal(saved().requestId,request);assert.equal(saved().held,true);
  }else assert.deepEqual(saved(),before);
  assert.equal(saved().maintenanceResumeFailures,1);
  f.reload();assert.equal(f.controller.deliveryHold(id),phase==='已停止'?'restart_incomplete':undefined);
});

for(const phase of ['committing','stopping'])test('重载交接前的拒绝保留维护预算和已经提交的停止证明，'+phase,async t=>{
  const f=harness(t),requestId=randomUUID(),source=codexRuntimeRoute(f.store.endpoint(f.x.id)!);
  const prior={peerId:f.x.id,sessionId:f.x.sessionId,source,configHome:f.home,progress:'before',
    maintenanceResumeFailures:2,held:true,submitted:true,requestId,phase};
  f.mark();f.store.setSetting('codexHookRestarts',{version:1,entries:[[JSON.stringify(source),prior]]});
  f.store.event('codex.restart.result',{requestId,error:{code:'handoff_retry',message:'交接',restartPhase:'before_stop'}});
  f.hooks.autoRefresh=()=>false;f.reload();await f.sweep();
  const actual=f.store.setting<{entries:[string,typeof prior][]}>('codexHookRestarts')!.entries[0]![1];
  assert.equal(actual.maintenanceResumeFailures,2);assert.equal(actual.held,phase==='stopping');
  assert.equal(actual.requestId,phase==='stopping'?requestId:undefined);
});

test('收到自动重启请求前交接并回滚，原检查不能使用新代次的权限',async t=>{
  const f=harness(t);let epoch=0;
  Object.assign(f.hooks,{epoch:()=>epoch});
  f.hooks.restart=async(_peer,_endpoint,onRequest)=>{
    const id=randomUUID();onRequest(id);
    f.controller.checkRequest(id);epoch+=2;
    f.controller.checkRequest(id);assert.fail('不能提交旧代次的停止请求');
  };
  f.mark();await f.sweep();
  assert.equal(f.controller.deliveryHold(f.x.id),undefined);
  assert.ok(!f.store.events().some(row=>row.type==='codex.hooks.refresh_held'));
});


test('自动停止前遇到协调器交接，仍在原会话存活时拒绝，不把交接留到停止后处理',async t=>{
  const f=harness(t);f.mark();attachRefreshBroker(f);
  let stopSubmitted=false,checked=false;
  (f.codex as any).restart=async(_peer:Peer,_endpoint:Endpoint,guard:()=>void,options:any)=>{
    assert.equal(typeof options.beforeStop,'function');await options.beforeCommit();checked=true;(f.broker as any).handoff='draining';
    await options.beforeStop();guard();options.onStopSubmitted();stopSubmitted=true;throw Error('不得执行到这里');
  };
  const endpoint=f.store.endpoint(f.x.id)!;
  f.hooks.paused=()=>(f.broker as any).producersPaused;
  await f.sweep();assert.ok(checked);
  const result=f.store.events().find(row=>row.type==='codex.restart.result');
  assert.match(JSON.stringify(result),/handoff_retry/);assert.match(JSON.stringify(result),/before_stop/);
  assert.equal(stopSubmitted,false);assert.equal(runtimeFor(f.home,{id:endpoint.runtimeId})!.value.pid,endpoint.pid);
});

test('未发出的预约在重建时释放，已登记但被事件保留策略清掉的请求仍保持暂停',async t=>{
  for(const submitted of [false,true]){
    const f=harness(t);f.mark();f.hooks.restart=async(peer,endpoint,onRequest)=>{
      f.calls.push({peerId:peer.id,endpoint});const requestId=randomUUID();onRequest(requestId);
      if(submitted)f.controller.requested(requestId);
      return{text:'等待核验'};
    };
    await f.sweep();f.hooks.autoRefresh=()=>false;f.reload();
    assert.equal(f.controller.deliveryHold(f.x.id),submitted?'restart_incomplete':undefined);
  }
});

test('旧进程已停止后才开始交接，仍完成已经承诺的同会话恢复',async t=>{
  const f=harness(t);f.mark();attachRefreshBroker(f);
  let launched=false;
  (f.codex as any).restart=async(_peer:Peer,_endpoint:Endpoint,_guard:()=>void,options:any)=>{
    await options.beforeCommit();await options.beforeStop();options.claimStop();options.onStopSubmitted();(f.broker as any).handoff='draining';
    await options.beforeLaunch();launched=true;
    return{oldPid:123,pid:456,endpoint:'replacement',resumed:{model:'原模型',reasoningEffort:'low'},notes:[]};
  };
  const peer=f.store.peer(f.x.id),endpoint=f.store.endpoint(f.x.id)!;
  await assert.rejects(f.broker.dispatch('codex.restart',{peer_id:peer.id,session_id:peer.sessionId,expected_runtime:codexRuntimeRoute(endpoint),preserve_pause:true,hooks_refresh:true}),{code:'handoff_retry'});
  await f.sweep();assert.equal(launched,true);
  const result=f.store.events().find(row=>row.type==='codex.restart.result');
  assert.match(JSON.stringify(result),/"restarted":true/);assert.equal(f.store.peer(peer.id).sessionId,peer.sessionId);
});

test('独立后台不可用时只给 bootstrap，不运行原生就绪检查；恢复能力后继续',async t=>{
  const f=harness(t);f.mark();let reads=0;const ready=f.hooks.readiness;
  f.hooks.readiness=async(...args)=>{reads++;return ready(...args);};f.hooks.autoRefresh=()=>false;
  await f.sweep();assert.equal(f.calls.length,0);assert.equal(reads,0);
  const issue=f.controller.runtimeIssues([f.x.id])[0]!;assert.equal(issue.state,'bootstrap_required');assert.equal(issue.retry_command,'nxbridge bootstrap');
  f.hooks.autoRefresh=()=>true;await f.sweep();assert.equal(f.calls.length,1);
});

test('停止前拒绝会按有界退避重新核验，巡检之间不重复原生 RPC，新进展可立即重试',async t=>{
  const f=harness(t);f.mark();let reads=0,restarts=0,readFailure=false;const ready=f.hooks.readiness;
  f.hooks.readiness=async(...args)=>{reads++;if(readFailure)throw Error('瞬时只读核验失败');return ready(...args);};
  f.hooks.restart=async(_peer,_endpoint,onRequest)=>{restarts++;onRequest(randomUUID());throw Object.assign(new BridgeError('native_work_unverified','无法核验原生工作'),{restartPhase:'before_stop'});};
  await f.sweep();await f.sweep();await f.sweep();assert.equal(reads,1);assert.equal(restarts,1);assert.equal(f.controller.runtimeIssues([f.x.id])[0]!.state,'blocked');
  f.advance(4999);await f.sweep();assert.equal(reads,1);f.advance(1);await f.sweep();assert.equal(reads,2);assert.equal(restarts,2);
  for(const delay of [10000,20000,40000,60000]){
    f.advance(delay);await f.sweep();assert.equal(restarts,2);
    const readsBefore:number=reads;await f.sweep();assert.equal(reads,readsBefore);
  }
  readFailure=true;f.advance(60000);await f.sweep();readFailure=false;f.advance(60000);await f.sweep();assert.equal(restarts,2);
  f.reload();await f.sweep();assert.equal(restarts,2);f.progress();await f.sweep();assert.equal(restarts,3);
});

test('停止前拒绝保留真实原因，只给人工路径能够绕过的自动核验提供重试命令',async t=>{
  for(const code of ['delivery_unsettled','history_read_unverified','question_pending','subagent_active','session_busy','native_work_unverified','runtime_workload_active','runtime_workload_unverified','hooks_readiness_unavailable']){
    const f=harness(t);f.mark();
    f.hooks.restart=async(_peer,_endpoint,onRequest)=>{onRequest(randomUUID());throw Object.assign(new BridgeError(code,'拒绝原因：'+code),{restartPhase:'before_stop'});};
    await f.sweep();
    const issue=f.controller.runtimeIssues([f.x.id],true)[0]!;
    assert.equal(issue.state,'blocked');assert.equal(issue.error_code,code);assert.match(issue.error!,new RegExp(code));
    assert.match(issue.message,code==='history_read_unverified'?/会话记录暂时核对不了/:code==='delivery_unsettled'?/确认后会自动切换，新消息仍会送达，可能稍晚/:new RegExp(code));
    const manual=['runtime_workload_active','runtime_workload_unverified','hooks_readiness_unavailable'].includes(code);
    assert.equal(issue.retry_command,manual?'nxbridge restart codex --member '+f.x.id:undefined);
    if(!manual)assert.doesNotMatch(issue.message,/nxbridge restart codex/);
    assert.equal(f.controller.deliveryHold(f.x.id),undefined);
  }
});

test('仍有安装标记的离线路由只等待重连，不要求接管且不提前消费活后台标记',async t=>{
  const f=harness(t),original=await activeRefreshEndpoint(f);f.mark();
  f.hooks.endpoint=peer=>(f.broker as any).runtimeEndpoint(peer.id);
  f.store.deactivate(f.x.id,original.epoch);f.store.updatePeer(f.x.id,{state:'offline'});
  await f.sweep();
  const issue=f.controller.runtimeIssues([f.x.id],true)[0]!;
  assert.equal(issue.state,'waiting_idle');assert.equal(issue.retry_command,undefined);assert.doesNotMatch(issue.message,/nxbridge open|nxbridge restart/);
  assert.equal(f.calls.length,0);assert.equal(codexHookRefreshRecords(f.home).length,1);
  f.store.saveEndpoint({...original,active:true});f.store.updatePeer(f.x.id,{state:'ready'});
  await f.sweep();assert.equal(f.calls.length,1);assert.equal(codexHookRefreshRecords(f.home).length,0);
});

test('重启未完成且没有活动路由时保留接管恢复命令，不给必然缺少端点的重启命令',async t=>{
  const f=harness(t);f.mark();
  f.hooks.restart=async(_peer,_endpoint,onRequest)=>{onRequest(randomUUID());throw new BridgeError('restart_incomplete','原会话仍待核验');};
  await f.sweep();f.hooks.endpoint=()=>undefined;
  const issue=f.controller.runtimeIssues([f.x.id])[0]!;
  assert.equal(issue.state,'held');assert.equal(issue.retry_command,'nxbridge open codex --member '+f.x.id);
  assert.equal(f.controller.deliveryHold(f.x.id),'restart_incomplete');
});

test('原设置恢复不了或启动结果未知时只提供退出命令，过期故障不影响当前重试',async t=>{
  const f=harness(t);f.mark();
  f.hooks.restart=async(_peer,_endpoint,onRequest)=>{onRequest(randomUUID());throw new BridgeError('restart_incomplete','原会话仍待核验');};
  await f.sweep();
  for(const [state,preconditionCode] of [['unknown','restart_incomplete'],['blocked','restart_profile_changed'],['blocked','restart_profile_unverified'],['blocked','profile_verification_failed'],['blocked','original_home_changed'],['blocked','restart_provider_unavailable'],['blocked','restart_config_probe_unavailable'],['blocked','profile_version_unsupported'],['blocked','launch_profile_missing']] as const){
    f.store.setSetting('managedRecovery:'+f.x.id,{state,preconditionCode,sessionId:f.x.sessionId,pairId:f.store.pairFor(f.x.id)!.id});
    const issue=f.controller.runtimeIssues([f.x.id],true)[0]!;
    assert.equal(issue.retry_command,undefined);assert.equal(issue.exit_command,'nxbridge unpair --member '+f.x.id);
    assert.match(issue.message,/还没发出的消息会作废/);assert.equal(f.controller.deliveryHold(f.x.id),'restart_incomplete');
  }
  f.store.setSetting('managedRecovery:'+f.x.id,{state:'unknown',sessionId:'old-session',pairId:f.store.pairFor(f.x.id)!.id});
  const current=f.controller.runtimeIssues([f.x.id])[0]!;
  assert.equal(current.exit_command,undefined);assert.equal(current.retry_command,'nxbridge restart codex --member '+f.x.id);
  f.store.setSetting('managedRecovery:'+f.x.id,{state:'pending',preconditionCode:'runtime_launch_unconfirmed',sessionId:f.x.sessionId,pairId:f.store.pairFor(f.x.id)!.id});
  assert.equal(f.controller.runtimeIssues([f.x.id])[0]!.exit_command,undefined);
  const runtime=runtimeFor(f.home,{peerId:f.x.id})!.value;
  saveManagedRuntime(f.home,{...runtime,coldResumeUnconfirmed:{sessionId:f.x.sessionId!,pid:runtime.pid!,procStart:runtime.procStart!,attempts:2,transportClosed:true}});
  f.hooks.endpoint=()=>undefined;
  assert.equal(f.controller.runtimeIssues([f.x.id])[0]!.exit_command,'nxbridge unpair --member '+f.x.id);
});

test('旧配对原位升级后按房间退出，保留两种提示且离房后不再指示退出',async t=>{
  const f=harness(t),pair=f.store.pairFor(f.x.id)!;
  f.mark();f.hooks.restart=async(_peer,_endpoint,onRequest)=>{
    const id=randomUUID();onRequest(id);f.controller.requested(id);f.controller.committing(id);f.controller.stopping(id);
    throw new BridgeError('restart_incomplete','原会话仍待核验');
  };
  await f.sweep();
  f.store.setSetting('managedRecovery:'+f.x.id,{state:'unknown',sessionId:f.x.sessionId,pairId:pair.id});
  assert.equal(f.controller.runtimeIssues([f.x.id])[0]!.exit_scope,'pair');
  const two=f.store.rooms.adoptPair(pair.id,f.store.rooms.room(pair.id)!.revision);
  const issue=f.reload().runtimeIssues([f.x.id])[0]!;
  assert.equal(issue.exit_scope,'room');assert.equal(issue.retry_command,undefined);
  assert.equal(issue.exit_command,`nxbridge room leave --room ${two.id} --member ${f.x.id}`);
  assert.match(issue.message,/To stop waiting, on user request, run nxbridge room leave.*other members and session history stay.*in-flight sends marked unknown.*unverified processes stay/);
  assert.doesNotMatch(issue.message,/\p{Script=Han}/u);
  assert.match(hookRefreshIssueMessage(issue,true),/不想等的话，运行 nxbridge room leave.*房间、其他成员和原会话历史都保留.*正在投递的标成待核对.*确认不了的会保留/);
  f.store.rooms.leave(two.id,f.x.id,two.revision);
  const detached=f.controller.runtimeIssues([f.x.id])[0]!;
  assert.equal(detached.exit_command,undefined);assert.equal(detached.retry_command,undefined);
  assert.equal(f.controller.deliveryHold(f.x.id),'restart_incomplete');
});

test('离线回退按最近登记时间选端点，旧代次的字典序不覆盖新路由，活动端点仍优先',t=>{
  const f=fixture(t),original=f.store.endpoint(f.x.id)!;
  for(const endpoint of f.store.endpoints(f.x.id))f.store.saveEndpoint({...endpoint,active:false,seenAt:0});
  const older={...original,active:false,epoch:'zzz-older',seenAt:1},newer={...original,active:false,epoch:'aaa-newer',seenAt:2};
  f.store.saveEndpoint(older);f.store.saveEndpoint(newer);
  assert.equal((f.broker as any).runtimeEndpoint(f.x.id).epoch,newer.epoch);
  f.store.saveEndpoint({...older,active:true});
  assert.equal((f.broker as any).runtimeEndpoint(f.x.id).epoch,older.epoch);
});

test('损坏的预约在数据库中原样保留，只隔离确有未结算请求的会话，完整原生证明可持久解除',async t=>{
  const f=harness(t),healthy=f.add(),before={version:99,entries:[]},requestId=randomUUID(),endpoint=f.store.endpoint(f.x.id)!;
  f.store.event('codex.restart.requested',{requestId,peerId:f.x.id,sessionId:f.x.sessionId,expectedRuntime:codexRuntimeRoute(endpoint),hooksRefresh:true});f.store.setSetting('codexHookRestarts',before);
  const db=(f.store as any).db;
  db.prepare("UPDATE settings SET updated_at=0 WHERE key='codexHookRestarts'").run();
  const controller=f.reload(),issue=controller.configIssues().find(issue=>issue.code==='hooks_refresh_unavailable');assert.ok(issue&&'file'in issue);
  const archiveKey='archive_key'in issue?issue.archive_key:undefined;assert.ok(archiveKey);assert.deepEqual(JSON.parse(f.store.rawSetting(archiveKey)!),before);
  assert.ok(db.prepare('SELECT updated_at FROM settings WHERE key=?').get(archiveKey).updated_at>0);
  const later=Date.now()+120000;
  f.store.maintain({historyMaxAgeMs:60000},later);assert.deepEqual(JSON.parse(f.store.rawSetting(archiveKey)!),before);
  assert.equal(controller.deliveryHold(f.x.id),'restart_incomplete');assert.equal(controller.deliveryHold(healthy.id),undefined);assert.equal(controller.runtimeIssues([f.x.id])[0]!.quarantined,true);
  controller.verified(f.store.peer(f.x.id),endpoint.runtimeId!);assert.equal(controller.deliveryHold(f.x.id),undefined);
  assert.equal(f.reload().deliveryHold(f.x.id),undefined);assert.deepEqual(JSON.parse(f.store.rawSetting(archiveKey)!),before);
  f.store.maintain({historyMaxAgeMs:60000},later);assert.equal(f.store.rawSetting(archiveKey),undefined);
  f.store.setSetting('codexHookRestarts',before);assert.equal(f.reload().deliveryHold(f.x.id),undefined);
});

test('没有停止证据的未知版本预约不暂停任何正常后台，部分可读的 held 条目仍受保护',t=>{
  const f=harness(t),healthy=f.add(),endpoint=f.store.endpoint(f.x.id)!;
  f.store.setSetting('codexHookRestarts',{version:99,entries:[]});assert.equal(f.reload().deliveryHold(f.x.id),undefined);assert.equal(f.controller.deliveryHold(healthy.id),undefined);
  f.store.setSetting('codexHookRestarts',{version:99,entries:[['partial',{peerId:f.x.id,sessionId:f.x.sessionId,source:codexRuntimeRoute(endpoint),configHome:f.home,progress:'unknown',held:true,submitted:true,requestId:randomUUID()}],['damaged',null]]});
  assert.equal(f.reload().deliveryHold(f.x.id),'restart_incomplete');assert.equal(f.controller.deliveryHold(healthy.id),undefined);
});

test('隔离证据不包括人工请求或已有同会话成功重启的旧 hooks 请求',t=>{
  const f=harness(t),before={version:99,entries:[]};
  f.store.event('codex.restart.requested',{requestId:randomUUID(),peerId:f.x.id,sessionId:f.x.sessionId,hooksRefresh:false});
  f.store.setSetting('codexHookRestarts',before);assert.equal(f.reload().deliveryHold(f.x.id),undefined);
  f.store.event('codex.restart.requested',{requestId:randomUUID(),peerId:f.x.id,sessionId:f.x.sessionId,hooksRefresh:true});
  f.store.event('codex.restarted',{peerId:f.x.id,sessionId:f.x.sessionId});
  f.store.setSetting('codexHookRestarts',before);assert.equal(f.reload().deliveryHold(f.x.id),undefined);
});

test('坏预约原文含 NUL 仍完整保留，归档与替换任一步失败都回滚，恢复后可继续隔离',t=>{
  const f=harness(t),db=(f.store as unknown as {db:import('node:sqlite').DatabaseSync}).db;
  const raw='  {损坏的预约\u0000尾部证据}\n',key='codexHookRestarts',requestId=randomUUID(),save=f.store.setSetting.bind(f.store);
  try{
    f.store.event('codex.restart.requested',{requestId,peerId:f.x.id,sessionId:f.x.sessionId,hooksRefresh:true});
    f.store.setSetting(key,{});db.prepare('UPDATE settings SET value=? WHERE key=?').run(raw,key);
    f.store.setSetting=(name,value)=>{if(name===key)throw Error('模拟替换写入失败');save(name,value);};
    const failed=f.reload().configIssues().find(issue=>issue.code==='hooks_refresh_unavailable');assert.ok(failed&&'error'in failed);
    assert.equal(Buffer.from(db.prepare('SELECT CAST(value AS BLOB) AS bytes FROM settings WHERE key=?').get(key)!.bytes as Uint8Array).toString('utf8'),raw);
    assert.equal(db.prepare('SELECT count(*) AS total FROM settings WHERE key LIKE ?').get(key+'.invalid:%')!.total,0);
    f.store.setSetting=save;
    const recovered=f.reload().configIssues().find(issue=>issue.code==='hooks_refresh_unavailable'),archiveKey=recovered&&'archive_key'in recovered?recovered.archive_key:undefined;assert.ok(archiveKey);
    assert.equal(Buffer.from(db.prepare('SELECT CAST(value AS BLOB) AS bytes FROM settings WHERE key=?').get(archiveKey)!.bytes as Uint8Array).toString('utf8'),raw);
    assert.equal(f.controller.deliveryHold(f.x.id),'restart_incomplete');assert.equal(f.store.setting<{version:number}>(key)!.version,1);
  }finally{f.store.setSetting=save;}
});

test('已安装入口与服务代次分开核验，新服务仍消费旧构建留下的刷新标记',async t=>{
  const f=harness(t);f.mark();
  mkdirSync(path.join(f.home,'bin'),{recursive:true});atomicJson(path.join(f.home,'bin','runtime.json'),{owner:managedMarker(f.home),buildId:'只更新文档的后续构建'});
  f.hooks.servingBuildId=()=>'插件更新构建';await f.sweep();assert.equal(f.calls.length,0);
  const issue=f.controller.runtimeIssues([f.x.id])[0]!;assert.equal(issue.state,'service_outdated');assert.equal(issue.retry_command,'nxbridge update');
  assert.throws(()=>f.controller.guard(f.store.peer(f.x.id),f.store.endpoint(f.x.id)!),{code:'service_outdated'});
  f.hooks.servingBuildId=()=>'只更新文档的后续构建';await f.sweep();assert.equal(f.calls.length,1);assert.equal(codexHookRefreshRecords(f.home).length,0);
});

test('同会话核验解除本次刷新占用并保留原有暂停，设置未匹配时仍显示操作提示',async t=>{
  for(const pausedBefore of [false,true]){
    const f=harness(t);if(pausedBefore)f.store.updatePeer(f.x.id,{state:'paused',pauseReason:'interrupted'});f.mark();
    f.hooks.restart=async(peer,endpoint,onRequest)=>{
      const requestId=randomUUID();onRequest(requestId);f.store.event('codex.restart.requested',{requestId,peerId:peer.id,sessionId:peer.sessionId});f.controller.requested(requestId);
      f.replace(peer,endpoint);f.store.updatePeer(peer.id,{state:'paused',pauseReason:pausedBefore?'interrupted':'restart_incomplete'});throw new BridgeError('restart_incomplete','替代线程还没完成设置核验');
    };
    await f.sweep();const peer=f.store.peer(f.x.id),runtimeId=f.store.endpoint(peer.id)!.runtimeId!;
    f.controller.verified(peer,runtimeId,false);assert.equal(f.controller.deliveryHold(peer.id),'restart_incomplete');
    const held=f.controller.runtimeIssues([peer.id])[0]!;assert.ok(held.retry_command);assert.match(held.retry_command,/nxbridge restart codex --member/);
    f.controller.verified(peer,runtimeId,true);
    assert.equal(f.controller.deliveryHold(peer.id),undefined);
    assert.equal(f.store.peer(peer.id).state,pausedBefore?'paused':'ready');
    if(pausedBefore){assert.equal(f.store.peer(peer.id).pauseReason,'interrupted');f.store.updatePeer(peer.id,{state:'ready'});assert.equal(f.controller.deliveryHold(peer.id),undefined);}
  }
});

test('刷新记录复用仅限未变的文件，替换、损坏、修复及删除立即可见',t=>{
  const f=harness(t),reader=new CodexHookRefreshReader(),errors:string[]=[];
  const read=()=>reader.records(f.home,file=>errors.push(file));
  f.mark();
  const {file,value}=read()[0]!;
  assert.deepEqual(read()[0]?.value,value);
  const changed={...value,configHome:value.configHome+'2'};
  atomicJson(file,changed);
  assert.deepEqual(read()[0]?.value,changed);
  writeFileSync(file,'{}','utf8');
  assert.deepEqual(read(),[]);assert.deepEqual(errors,[file]);
  atomicJson(file,value);
  const repaired=read()[0]!;
  assert.deepEqual(repaired.value,value);
  f.mark();assert.equal(read().length,2);
  completeCodexHookRefresh(repaired);
  assert.equal(read().length,1);assert.notEqual(read()[0]?.file,file);
});

test('损坏的安装标记不抛出整个巡检或删除诊断文件，其他协调器功能继续可用',async t=>{
  const f=harness(t);f.mark();const file=codexHookRefreshRecords(f.home)[0]!.file;writeFileSync(file,'{ 损坏的记录','utf8');
  await f.sweep();assert.equal(f.calls.length,0);assert.equal(readFileSync(file,'utf8'),'{ 损坏的记录');
  assert.ok(f.controller.configIssues().some(issue=>issue.code==='hooks_refresh_unavailable'&&'reason'in issue&&issue.reason==='records_invalid'));
  assert.deepEqual(f.controller.configIssues([f.c.id],true,true),[]);
  assert.deepEqual(f.controller.configNoticeIssues(f.c.id),[]);
  const diagnostic=f.controller.configIssues([f.x.id]).find(item=>item.code==='hooks_refresh_unavailable')!;
  assert.ok('human_message'in diagnostic&&/[\u4e00-\u9fff]/.test(diagnostic.human_message)&&diagnostic.message===diagnostic.model_message);
  assert.equal(f.controller.deliveryHold(f.x.id),undefined);assert.doesNotThrow(()=>f.broker.status());
});

test('没有插件刷新时，损坏的重启档案仍按当前配对或房间提示用户，暂停期间保留原消息',t=>{
  const f=harness(t),id=f.x.id,pair=f.store.pairFor(id)!,file=codexRestartProfilePath(f.home,id);
  writeFileSync(file,'{"private":"未完成的设置','utf8');
  assert.throws(()=>codexRestartSourceId(f.home,id,f.x.sessionId!),{
    code:'restart_profile_unverified',message:/^(?!.*(?:doctor|未完成的设置|codex-restart-)).*设置文件无法读取/,
    model_message:/Cannot read the saved pre-restart settings/,
  });
  const check=(command:string)=>{
    const status=f.broker.status() as any;
    const hold=status.peers.find((peer:Peer)=>peer.id===id).hosting.delivery_hold;
    assert.equal(hold.code,'restart_profile_unverified');
    assert.ok(hold.status.includes(command)&&hold.model.includes(command));
    assert.match(hold.status,/设置文件无法读取.*权限.*原会话和消息/);
    assert.match(hold.model,/Cannot read.*on user request, run /);
    assert.doesNotMatch(hold.status+hold.model,/doctor|codex-restart-|未完成的设置|restart codex/);
    const rows=status.problems.filter((row:{member_id?:string;zh:string})=>row.member_id===id&&row.zh.includes('重启'));
    assert.deepEqual(rows,[{member_id:id,code:'restart_profile_unverified',owner:'user',zh:hold.status,en:hold.model}]);
  };
  check('nxbridge unpair --member '+id);
  const message=f.store.accept(pair,f.c,'暂停投递','damaged-profile');
  const received=f.broker.receive({host:'codex',sessionId:'x',callId:'damaged-profile'});
  assert.deepEqual(received,{messages:[],status:'held',reason:'restart_profile_unverified'});
  f.store.updatePeer(id,{state:'paused',pauseReason:'restart_incomplete'});
  f.broker.enableRooms();
  const room=f.store.rooms.adoptPair(pair.id,f.store.rooms.room(pair.id)!.revision);
  check(`nxbridge room leave --room ${room.id} --member ${id}`);
  assert.equal(f.store.rooms.deliveryFor(message.id,id)?.state,'accepted');
  assert.equal(f.store.peer(id).pauseReason,'restart_incomplete');
  assert.equal(readFileSync(file,'utf8'),'{"private":"未完成的设置');
});

test('损坏的重启记录只隔离所属后台，修复后恢复刷新，状态查询不写事件',async t=>{
  const f=harness(t),other=f.add(),file=codexRestartProfilePath(f.home,f.x.id);
  f.mark();writeFileSync(file,'{损坏的记录','utf8');
  await f.sweep();assert.deepEqual(f.calls.map(call=>call.peerId),[other.id]);
  const count=f.store.events().length;
  const issue=f.controller.runtimeIssues([f.x.id],true)[0]!;
  assert.equal(issue.error_code,'restart_profile_unverified');assert.match(issue.message,/设置文件无法读取.*权限.*原会话和消息.*nxbridge unpair --member/);
  assert.doesNotMatch(issue.message,/doctor|codex-restart-|restart codex/);
  assert.equal(issue.retry_command,undefined);
  assert.equal(f.store.events().length,count);
  assert.equal(readFileSync(file,'utf8'),'{损坏的记录');
  writeFileSync(file,'null','utf8');await f.sweep();assert.equal(f.calls.length,1);
  unlinkSync(file);await f.sweep();assert.equal(f.calls[1]?.peerId,f.x.id);
});

test('当前房间的离线代次已退出，删除仅属于原代次的标记',async t=>{
  const f=harness(t);f.mark();f.store.updatePeer(f.x.id,{state:'offline'});
  await f.sweep();assert.equal(f.calls.length,0);assert.equal(codexHookRefreshRecords(f.home).length,0);
});

test('每个后台分别读取刷新状态，单个目标的损坏不影响其他成员',async t=>{
  const f=harness(t),other=f.add();f.mark();f.ready(false);await f.sweep();
  const read=f.hooks.endpoint;f.hooks.endpoint=peer=>{if(peer.id===f.x.id)throw Error('原生记录损坏');return read(peer);};
  const count=f.store.events().length,issues=f.controller.runtimeIssues([f.x.id,other.id],true);
  assert.deepEqual(issues.map(issue=>issue.refresh_wait),['fault','checking']);
  assert.equal(f.store.events().length,count);
});

test('信任不明时区分禁用、缓存缺失、原生超时和未知原因',async t=>{
  const f=harness(t);f.mark();f.setTrust('unknown');await f.sweep();
  const row=()=>f.controller.runtimeIssues([f.x.id],true)[0]!;
  assert.match(row().message,/doctor/);
  f.setTrust('trusted');
  assert.equal(row().refresh_wait,'trust_pending');
  assert.doesNotMatch(row().message,/doctor/);
  assert.equal(f.trust.current(f.home,f.home),'unknown');
  const pending=f.trust.check(f.home,f.home);
  assert.match(row().message,/正在核对插件权限.*自动更新/);
  await pending;
  f.setTrust('required');
  assert.equal(row().refresh_wait,'trust_pending');
  await f.sweep();assert.equal(row(),undefined);
  assert.ok(f.controller.configIssues([f.x.id]).some(item=>item.code==='hooks_trust_required'));
  f.setTrust('unknown');
  writeFileSync(path.join(f.home,'config.toml'),'[plugins."nxbridge@nxbridge-local"]\nenabled=false','utf8');
  await f.sweep();assert.match(row().message,/插件页启用/);
  t.mock.method(f.trust as any,'read',async()=>{throw new DeliveryError('timeout','超时',false);});
  f.setTrust('unknown');await f.sweep();assert.match(row().message,/超时.*自动复查/);
  renameSync(path.join(f.home,'plugins'),path.join(f.home,'previous-plugins'));assert.match(row().message,/nxbridge update/);
});

interface RefreshFrame {phase:string;gate:string;strikes:number;late:boolean;changed:boolean}
for(const [name,frames] of modelTraces<RefreshFrame>('refreshScheduler'))test('Quint 插件自动刷新 '+name,async t=>{
  const f=harness(t),id=f.x.id;
  let epoch=0,blocked=false,fault=false,queued=false,request='',stops=0;
  let read:(()=>void)|undefined,finish:((result:Error|boolean)=>void)|undefined;
  const flush=()=>new Promise<void>(resolve=>setImmediate(resolve));
  const owner=await processIdentity(process.pid);
  const endpoint={...f.store.endpoint(id)!,pid:owner.pid,procStart:owner.startedAt};
  f.store.saveEndpoint(endpoint);saveManagedRuntime(f.home,{...runtimeFor(f.home,{id:endpoint.runtimeId})!.value,pid:owner.pid,procStart:owner.startedAt});
  const oldProgress=f.hooks.progress;
  f.hooks.progress=peer=>{if(fault&&peer.id===id)throw Error('独立记录故障');return oldProgress(peer);};
  Object.assign(f.hooks,{epoch:()=>epoch,blocked:()=>blocked});
  const processCase=frames.some(frame=>frame.event.endsWith('Process'));
  const child=frames.some(frame=>frame.event==='exit')?await runningBlocker(t,f.home):undefined;
  let nativeProgress=0,readStarted:(()=>void)|undefined;
  if(processCase){

    const pair=f.store.pairFor(id)!;
    f.store.rooms.adoptPair(pair.id,f.store.rooms.room(pair.id)!.revision);
    f.store.rooms.setPaused(pair.id,true);f.store.updatePeer(id,{state:'paused',pauseReason:'interrupted'});
    const production=(f.broker as any).codexHooks.hooks;
    Object.assign(f.codex,{hookRestartProgress:()=>nativeProgress});
    Object.assign(f.hooks,{progress:production.progress,workProgress:production.workProgress});
    if(frames.some(frame=>frame.event==='genericProcess'))Reflect.deleteProperty(f.hooks,'workProgress');
  }
  f.hooks.readiness=async peer=>{
    if(peer.id!==id)return{ready:true};
    if(queued)return{ready:false,blocker:{kind:'queue',threadId:peer.sessionId!}};
    await new Promise<void>(resolve=>{read=resolve;readStarted?.();});return{ready:true};
  };
  const normal=f.hooks.restart;
  f.hooks.restart=async(peer,route,onRequest)=>{
    if(peer.id!==id)return normal(peer,route,onRequest);
    request=randomUUID();onRequest(request);
    f.store.event('codex.restart.requested',{requestId:request,hooksRefresh:true,peerId:id,sessionId:peer.sessionId,
      expectedRuntime:codexRuntimeRoute(route),brokerPid:2147483001,brokerGeneration:'old-broker'});
    f.controller.requested(request);
    const result=await new Promise<boolean|Error>(resolve=>finish=resolve);
    if(result instanceof Error)throw result;
    if(result){f.replace(peer,route);f.controller.completed(peer);}
    return{restarted:result};
  };
  const release=async(result:Error|boolean)=>{
    const complete=finish;finish=undefined;assert.ok(complete);complete(result);await flush();
  };
  const enter=async()=>{
    const complete=read;read=undefined;assert.ok(complete);complete();await flush();
  };
  const issue=()=>f.controller.runtimeIssues([id],true)[0];
  const old=()=>new DeliveryError('timeout','结果不明',true);
  f.mark();
  try{
    for(const {event,state} of frames){
      switch(event){
        case'init':break;
        case'oldHeld':{
          request=randomUUID();f.requests.add(request);
          f.store.setSetting('codexHookRestarts',{version:1,entries:[[JSON.stringify(codexRuntimeRoute(endpoint)),{
            peerId:id,sessionId:f.x.sessionId,source:codexRuntimeRoute(endpoint),configHome:f.home,progress:'old',held:true,
            submitted:true,phase:'committing',requestId:request,maintenanceResumeFailures:2,maintenanceResumeFailureRequestId:randomUUID()}]]});
          f.reload();break;
        }
        case'oldBudget':{
          f.store.setSetting('codexHookRestarts',{version:1,entries:[[JSON.stringify(codexRuntimeRoute(endpoint)),{
            peerId:id,sessionId:f.x.sessionId,source:codexRuntimeRoute(endpoint),configHome:f.home,progress:'old',held:false,
            maintenanceResumeFailures:3,maintenanceResumeFailureRequestId:randomUUID()}]]});
          break;
        }
        case'legacyUpgrade':{
          const original=f.hooks.endpoint;
          if(state.phase==='uncertain')f.hooks.endpoint=()=>undefined;
          f.reload();f.hooks.autoRefresh=()=>false;await f.sweep();f.hooks.autoRefresh=()=>true;f.hooks.endpoint=original;
          assert.equal(issue()?.maintenance_attempts??0,state.strikes);
          break;
        }
        case'fault':fault=true;break;
        case'otherPeer':{
          const other=f.add();f.mark();await f.controller.refresh();await flush();
          assert.equal(f.calls[0]?.peerId,other.id);break;
        }
        case'busy':f.store.updatePeer(id,{state:'busy'});break;
        case'queue':queued=true;break;
        case'unknown':f.setTrust('unknown');break;
        case'ready':
          blocked=false;fault=false;queued=false;
          if(!processCase){f.store.updatePeer(id,{state:'ready'});f.setTrust('trusted');await f.trust.check(f.home,f.home);}
          break;
        case'tick':
          await f.controller.refresh();await flush();
          assert.equal(issue()?.refresh_wait,state.gate);
          if(queued){assert.match(issue()!.message,/还有排队的输入/);assert.doesNotMatch(issue()!.message,/nxbridge open/);}
          break;
        case'patrol':case'edge':{
          if(!processCase){f.advance(60_000);f.progress();}
          const started=new Promise<void>(resolve=>readStarted=resolve);
          if(event==='edge'&&issue())f.controller.nativeEdge(endpoint.address);else await f.controller.refresh();

          await Promise.race([started,f.settle()]);
          assert.equal(!!read,state.phase==='reading',event);break;
        }
        case'progressOnly':nativeProgress++;break;
        case'work':f.store.updatePeer(id,{model:'changed-model'});break;
        case'config':
          f.setTrust('trusted');await f.trust.check(f.home,f.home);
          if(finish)assert.throws(()=>f.controller.checkRequest(request),{code:'handoff_retry'});
          break;
        case'exit':await child!.stop();break;
        case'liveProcess':case'unknownProcess':case'recordedProcess':case'genericProcess':{
          const identity=child?.identity??owner;
          const restartBlocker={pid:identity.pid,procStart:event==='unknownProcess'?'unknown-generation':identity.startedAt};
          const error={code:'runtime_workload_active',message:'停止前发现其他工作',restartPhase:'before_stop',restartMaintenanceResumeSubmitted:true,restartBlocker};
          if(event==='recordedProcess'){
            if(finish){epoch++;await release(old());f.reload();}
            f.requests.delete(request);
            f.store.event('codex.restart.result',{requestId:request,error});
            f.hooks.autoRefresh=()=>false;await f.sweep();f.hooks.autoRefresh=()=>true;
          }else await release(Object.assign(new BridgeError(error.code,error.message),error));
          const row=issue();
          assert.equal(f.controller.deliveryHold(id),undefined);
          assert.equal(row?.maintenance_attempts??0,state.strikes);
          assert.equal(row?.blocker?.pid,identity.pid);
          assert.equal(row?.retry_command,undefined);
          assert.doesNotMatch(row!.message,/nxbridge restart/);
          break;
        }
        case'read':await enter();assert.ok(finish);break;
        case'commit':
          if(state.phase==='committing'){
            f.controller.checkRequest(request);f.controller.committing(request);
            assert.equal(f.controller.deliveryHold(id),'restart_in_progress');
          }else{
            assert.throws(()=>f.controller.checkRequest(request),{code:'handoff_retry'});
            await release(Object.assign(new BridgeError('handoff_retry','权限已变化'),{restartPhase:'before_stop'}));
          }
          break;
        case'stop':
          if(state.phase==='stopped'){
            f.controller.checkRequest(request);f.controller.stopping(request);stops++;
            assert.equal(issue()?.state,'restarting');
          }else assert.equal(stops,0);
          break;
        case'lost':await release(old());break;
        case'handoff':epoch++;blocked=true;break;
        case'oldCallback':if(read)await enter();assert.equal(finish,undefined);break;
        case'fail':case'unsubmitted':
          if(event==='unsubmitted'&&f.requests.delete(request)){
            const original=f.hooks.endpoint;
            f.hooks.endpoint=()=>undefined;
            f.store.event('codex.restart.result',{requestId:request,error:{code:'native_prepare_failed',message:'未提交停止',
              restartPhase:'before_stop',restartMaintenanceResumeSubmitted:true}});
            await f.sweep();f.hooks.endpoint=original;
            assert.equal(issue()?.maintenance_attempts,state.strikes);break;
          }
          await release(Object.assign(new BridgeError('native_prepare_failed','维护核验未通过'),{restartPhase:'before_stop',restartMaintenanceResumeSubmitted:true}));
          if(processCase)f.advance(5000);
          assert.equal(issue()?.maintenance_attempts,state.strikes);break;
        case'reboot':
          if(finish){epoch++;f.requests.add(request);await release(old());}
          if(processCase)Object.assign(f.broker,{runtime:{generation:randomUUID()}});
          f.reload();break;
        case'intact':
          f.requests.delete(request);
          f.ready(false);f.hooks.autoRefresh=()=>false;await f.controller.refresh();f.hooks.autoRefresh=()=>true;
          assert.equal(f.controller.deliveryHold(id),undefined);break;
        case'mark':f.mark();break;
        case'build':
          mkdirSync(path.join(f.home,'bin'),{recursive:true});
          atomicJson(path.join(f.home,'bin','runtime.json'),{owner:managedMarker(f.home),buildId:'next'});
          f.hooks.servingBuildId=()=>'next';break;
        case'clean':
          for(const record of codexHookRefreshRecords(f.home))completeCodexHookRefresh(record);
          if(finish)await release(false);
          await f.controller.refresh();await flush();
          if(state.phase==='done')assert.equal(f.store.setting<any>('codexHookRestarts')?.entries.length??0,0);
          break;
        case'verified':
          if(finish)await release(true);
          else f.controller.verified(f.store.peer(id),randomUUID());
          assert.equal(f.controller.deliveryHold(id),undefined);break;
        default:assert.fail(event);
      }
      if(state.phase==='uncertain'||state.phase==='stopped'&&!finish)assert.equal(f.controller.deliveryHold(id),'restart_incomplete',event);
    }
    if(processCase){
      assert.equal(f.store.peer(id).pauseReason,'interrupted');assert.equal(f.store.cooperationFor(id)?.paused,true);
    }
    assert.equal(stops,Number(frames.some(frame=>frame.state.phase==='stopped')));
  }finally{
    epoch++;
    read?.();await flush();finish?.(old());await flush();
  }
});

test('一台后台的原生读取悬挂，另一台仍能更新，排队变化也能重新触发核验',async t=>{
  const f=harness(t),other=f.add(),route=f.store.endpoint(f.x.id)!;
  let queued=true,resume!:()=>void;
  f.hooks.readiness=async peer=>{
    if(peer.id===f.x.id&&queued){
      await new Promise<void>(resolve=>resume=resolve);
      return{ready:false,blocker:{kind:'queue',threadId:peer.sessionId!}};
    }
    return{ready:true};
  };
  f.mark();await f.controller.refresh();await new Promise(resolve=>setImmediate(resolve));
  try{assert.deepEqual(f.calls.map(call=>call.peerId),[other.id]);}
  finally{queued=false;f.controller.nativeEdge(route.address);resume();}
  await f.settle();assert.deepEqual(f.calls.map(call=>call.peerId),[other.id,f.x.id]);
});
