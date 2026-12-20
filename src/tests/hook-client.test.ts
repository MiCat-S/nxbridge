import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { readOnlyNodeFixture, temporary, temporaryDirectory } from './support/temporary.js';
import { FakeAdapter } from './support/fake-adapter.js';
import { registration } from './support/registration.js';
import { Store } from '../storage/store.js';
import { Broker } from '../broker/coordinator.js';
import { brokerCall, listenBroker } from '../ipc/ipc.js';
import {ensureHome} from '../ipc/home.js';
import {PACKAGE_ROOT} from '../shared/package-location.js';
import {sameDirectory} from '../shared/files.js';
import {BridgeError,DeliveryError,RuntimeRecoveryHold} from '../shared/errors.js';
import {hook} from '../integration/hooks/hook-control.js';
import {DEFAULT_CONFIG} from '../config/defaults.js';
import {WAKE_NOTICE} from '../types.js';
import { writeMemberControls } from '../broker/member-control.js';
import {WindowsIdentitySession,WindowsIdentityTimeout} from '../process/windows/windows-identity-session.js';
import {withWindowsIdentityHome} from '../process/windows/windows-hook-identity.js';
import {HookIdentityChecks,unverifiedHookOutput} from '../broker/health/hook-identity.js';
import {QUIET_MS} from '../shared/status-visibility.js';

test('命令式 hook 在恢复等待时停止处理，不能借旧身份执行命令、取通知或确认回执',async t=>{
  const home=temporary(t),runtime={pid:123,procStart:'start',appServer:true,managedDaemon:true};
  const invoke=async(event:string,failure:unknown,at:string,extra:Record<string,unknown>={})=>{
    const input={session_id:'held',hook_event_name:event,...extra},calls:string[]=[];
    const output=await hook('codex',input,()=>assert.fail('不能确认旧通知'),{home,configHome:home,runtime,
      call:async<T>(method:string)=>{calls.push(method);if(method===at)throw failure;return{} as T;}});
    assert.deepEqual(calls,at==='mcp.register'?[at]:[event==='PreToolUse'?'context.lookup':'mcp.register','hook']);
    assert.ok(!('context_key'in input));
    return output;
  };
  const wire=Object.assign(new DeliveryError('native_thread_wedged','等待核验'),{phase:'prepare'});
  assert.deepEqual(await invoke('PostToolUse',wire,'mcp.register'),{});
  for(const code of ['daemon_identity_changed','unverified_parent','daemon_pid_unverified','timeout'])
    assert.deepEqual(await invoke('PostToolUse',new DeliveryError(code,'本次登记未能核验'),'mcp.register'),{});
  await assert.rejects(invoke('PostToolUse',new DeliveryError('timeout','写入结果未知',true),'mcp.register'),{uncertain:true});
  assert.deepEqual(await invoke('UserPromptSubmit',wire,'mcp.register',{prompt:WAKE_NOTICE}),{continue:false});
  const command=await invoke('UserPromptSubmit',wire,'mcp.register',{prompt:'nxbridge off'});
  assert.equal((command as {decision?:string}).decision,'block');
  const local=new RuntimeRecoveryHold('owned_subscription_waiting','等待核验');
  assert.deepEqual(await invoke('PostToolUse',Object.assign(new DeliveryError(local.code,local.message),
    {phase:'prepare',operation:'hook_recovery_hold'}),'hook'),{});
  const denied=await invoke('PreToolUse',local,'hook',{tool_input:{message:'nxref:msg:test'}});
  assert.equal((denied as {hookSpecificOutput:{permissionDecision:string}}).hookSpecificOutput.permissionDecision,'deny');
  const uncertain=Object.assign(new DeliveryError(wire.code,wire.message,true),{phase:'prepare'});
  await assert.rejects(invoke('PostToolUse',uncertain,'mcp.register'),{uncertain:true});
  await assert.rejects(invoke('PostToolUse',new DeliveryError('internal','真实错误'),'mcp.register'),{code:'internal'});
});

test('Codex 命令钩子提交后用剩余预算接收正文，到期结果未知且不重放',async t=>{
  const home=temporary(t);await ensureHome(home);
  const runtime={pid:process.pid,procStart:'test',appServer:true,managedDaemon:false};
  const calls:string[]=[];
  let now=performance.now();
  const server=await listenBroker(home,async(method,params)=>{
    if(method==='ping')return{};
    assert.equal(method,'hook');
    const event=(params as {hook_event_name:string}).hook_event_name;
    calls.push(event);

    now+=2500;t.mock.timers.tick(2500);
    return{hookSpecificOutput:{hookEventName:event,additionalContext:'完整正文'}};
  });
  t.after(server.close);
  t.mock.method(performance,'now',()=>now);
  t.mock.timers.enable({apis:['setTimeout']});
  const invoke=(event:string,left:number)=>hook('codex',{hook_event_name:event,session_id:'slow'},()=>{},{
    home,configHome:home,runtime,deadline:performance.now()+left,
    call:(method,params,options)=>brokerCall(method,params,{...options,home}),
  });
  for(const event of ['SessionStart','UserPromptSubmit'])
    assert.deepEqual(await invoke(event,6000),{hookSpecificOutput:{hookEventName:event,additionalContext:'完整正文'}});
  await assert.rejects(invoke('Stop',1500),{code:'timeout',uncertain:true});
  assert.deepEqual(calls,['SessionStart','UserPromptSubmit','Stop']);
});

test('异步作用域外停止协调器仍由服务统一关闭身份助手',async t=>{
  const temp=temporaryDirectory(),home=temp.directory,store=new Store(':memory:');
  const session=new WindowsIdentitySession(home),close=t.mock.method(session,'close');
  t.after(async()=>{session.close();store.close();await temp.cleanup();});
  const broker=await withWindowsIdentityHome(home,async()=>new Broker(store,{...DEFAULT_CONFIG,implicit:'never'},
    {codex:new FakeAdapter(),claude:new FakeAdapter(),agy:new FakeAdapter()} as any,home),session);
  await broker.stop();
  assert.equal(close.mock.callCount(),0);
});

test('hook 身份只在原预算内重查一次，超时不沿用旧身份，身份冲突不重试',async()=>{
  const checks=new HookIdentityChecks(),scope={host:'codex' as const,sessionId:'one',configHome:process.cwd()};
  const budgets:number[]=[],read=async(timeout:number)=>{budgets.push(timeout);if(budgets.length===1)throw new WindowsIdentityTimeout();return 'verified';};
  assert.equal(await checks.verify(scope,performance.now()+1500,undefined,read),'verified');
  assert.equal(budgets.length,2);assert.ok(budgets[1]!<budgets[0]!);
  let attempts=0;
  const conflict=new BridgeError('process_identity_unknown','进程代次改变');
  await assert.rejects(checks.verify(scope,performance.now()+5000,undefined,async()=>{attempts++;throw conflict;}),conflict);
  assert.equal(attempts,1);
  const timeout=async()=>{attempts++;throw new WindowsIdentityTimeout();};
  assert.equal(await checks.verify(scope,performance.now()+5000,undefined,timeout),undefined);assert.equal(attempts,3);
  assert.equal(await checks.verify(scope,performance.now()+200,undefined,timeout),undefined);assert.equal(attempts,4);
  assert.equal(await checks.verify(scope,performance.now()+5000,()=>false,timeout),undefined);assert.equal(attempts,4);
});

test('连续身份故障五分钟后仅在对应会话提示，恢复或长时间未再发生后清除',async t=>{
  const checks=new HookIdentityChecks(),scope={host:'claude' as const,sessionId:'one',configHome:process.cwd()};
  let now=Date.now();t.mock.method(Date,'now',()=>now);
  const miss=()=>checks.verify(scope,performance.now()+200,undefined,async()=>{throw new BridgeError('claude_identity_missing','未登记');});
  await miss();now+=QUIET_MS-1;await miss();assert.equal(checks.issue(scope,'p'),undefined);
  now++;await miss();assert.equal(checks.issue(scope,'p')?.since,now-QUIET_MS);
  assert.equal(checks.issue({...scope,sessionId:'other'},'p'),undefined);
  await checks.verify(scope,performance.now()+1000,undefined,async()=>true);
  assert.equal(checks.issue(scope,'p'),undefined);
  await miss();now+=QUIET_MS;await miss();assert.equal(checks.issue(scope,'p'),undefined);
  now+=QUIET_MS;assert.equal(checks.hasFailures,false);assert.equal(checks.issue(scope,'p'),undefined);
});

test('未核验的普通 hook 不取件，控制码、唤醒和需要凭据的工具仍被拦截',()=>{
  const submit=(prompt:string)=>unverifiedHookOutput('codex','UserPromptSubmit',{prompt});
  assert.deepEqual(submit('普通输入'),{});
  for(const prompt of ['nxbridge room','nxbridge pair 1234','nxbridge config confirm abc','nxbridge off','nxbridge on gemini'])assert.equal(submit(prompt).decision,'block');
  assert.deepEqual(submit(WAKE_NOTICE),{continue:false});
  assert.equal(unverifiedHookOutput('codex','PreToolUse',{tool_input:{message:'nxref:msg:test'}}).hookSpecificOutput?.permissionDecision,'deny');
});

test('轻量客户端复用登记、通知、控制与失败保护，旧协调器回退且未知结果不重放',{timeout:60000},async t=>{
  const temp=temporaryDirectory(),root=temp.directory,home=path.join(root,'bridge'),configHome=path.join(root,'client-codex'),binary=path.join(root,process.platform==='win32'?'codex.exe':'codex');
  await ensureHome(home);readOnlyNodeFixture(binary);
  const store=new Store(':memory:'),broker=new Broker(store,{...DEFAULT_CONFIG,implicit:'never'},{codex:new FakeAdapter(),claude:new FakeAdapter(),agy:new FakeAdapter()} as any,home);
  let legacy=false,uncertain=false;const calls:string[]=[];
  const server=await listenBroker(home,async(method,params)=>{calls.push(method);if(method==='hook.client'&&legacy)throw new BridgeError('unknown_method','旧协调器');if(method==='hook.client'&&uncertain)throw new BridgeError('timeout','已提交的结果未知');return broker.dispatch(method,params);});

  const entry=path.join(PACKAGE_ROOT,'publish/hook-entry.mjs'),script=`process.title='codex';const{spawn}=require('node:child_process');process.on('message',p=>{
    const began=performance.now(),entry=${JSON.stringify(entry)},shell=p.test_shell===true;
    const executable=shell?process.env.ComSpec:process.execPath,args=shell?['/d','/s','/c','""'+process.execPath+'" "'+entry+'" hook --host codex"']:[entry,'hook','--host','codex'];
    const child=spawn(executable,args,{cwd:${JSON.stringify(root)},env:process.env,windowsHide:true,windowsVerbatimArguments:shell,stdio:['pipe','pipe','pipe']});
    let out='',err='';child.stdout.on('data',d=>out+=d);child.stderr.on('data',d=>err+=d);child.on('close',code=>process.send({code,out,err,wallMs:performance.now()-began}));child.stdin.end(JSON.stringify(p));
  });process.send('ready');`;
  const native=spawn(binary,['-e',script],{env:{...process.env,NXBRIDGE_HOME:home,CODEX_HOME:configHome,NXBRIDGE_HOOK_STARTED_AT:''},windowsHide:true,stdio:['ignore','ignore','ignore','ipc']}),ended=once(native,'exit');
  t.after(async()=>{if(native.exitCode===null&&native.signalCode===null)native.kill();await ended;await server.close();await broker.stop();store.close();await temp.cleanup();});await once(native,'message');
  const invoke=async(event:string,extra:any={})=>{calls.length=0;const done=once(native,'message');native.send({hook_event_name:event,session_id:'thin-root',transcript_path:path.join(root,'thin-root.jsonl'),cwd:root,tool_name:'exec_command',...extra});const value=(await done)[0];assert.equal(value.code,0,value.err);return{...value,result:JSON.parse(value.out),calls:[...calls]};};
  const start=await invoke('SessionStart',{source:'startup'});assert.match(start.result.hookSpecificOutput.additionalContext,/standing developer instructions/);assert.deepEqual(start.calls,['hook.client']);
  const peer=store.find('codex','thin-root');assert.ok(peer,'主会话登记失败：'+JSON.stringify({stderr:start.err,systemMessage:start.result.systemMessage,calls:start.calls}));
  const binding=store.bindings.current(peer.id)!;assert.ok(sameDirectory(binding.configHome,configHome));assert.equal(binding.pid,native.pid);
  const partner=store.register(registration('claude','thin-partner',{cwd:root})),pair=store.pair(partner.id,peer.id);store.accept(pair,partner,'待取的性能验收消息','thin-message');
  if(process.platform==='win32'){
    const helper=(broker as any).hookIdentity,read=t.mock.method(helper,'read',async()=>{throw new WindowsIdentityTimeout();});
    const input={hook_event_name:'PostToolUse',session_id:peer.sessionId,turn_id:'turn',tool_use_id:'call'};
    const missed=await broker.dispatch('hook.client.mcp',{input,thread_id:peer.sessionId,hook_pid:process.pid,started_at:Date.now(),elapsed_ms:0,config_home:configHome,cwd:root});
    assert.deepEqual(missed,{output:{}});assert.equal(read.mock.callCount(),2);
    assert.equal(store.messagesFor(pair.id)[0]!.state,'accepted','未核验身份不得领取或确认消息');
    read.mock.restore();
  }
  const post=await invoke('PostToolUse');assert.match(post.result.hookSpecificOutput.additionalContext,/receive_messages/);assert.deepEqual(post.calls,['hook.client']);
  if(process.platform==='win32'){const shell=await invoke('PostToolUse',{test_shell:true});assert.match(shell.result.hookSpecificOutput.additionalContext,/receive_messages/);assert.deepEqual(shell.calls,['hook.client']);}
  const control=await invoke('UserPromptSubmit',{prompt:'nxbridge status'});assert.equal(control.result.decision,'block');
  const denied=await invoke('PreToolUse',{tool_name:'collaboration.spawn_agent',tool_input:{message:'任务 nxref:msg:missing'}});assert.equal(denied.result.hookSpecificOutput.permissionDecision,'deny');
  legacy=true;const old=await invoke('PostToolUse');assert.match(old.result.hookSpecificOutput.additionalContext,/receive_messages/);assert.deepEqual(old.calls,['hook.client','mcp.register','hook']);legacy=false;
  store.endContext({host:'codex',sessionId:peer.sessionId!,callId:'before-compact',binding:{key:binding.key,epoch:binding.epoch}},'switch');
  const compact=await invoke('SessionStart',{source:'compact'});assert.match(compact.result.hookSpecificOutput.additionalContext,/standing developer instructions/);
  assert.equal(store.bindings.current(peer.id)?.transitionReason,undefined,'同一会话压缩后继续运行，旧切换原因应作废');assert.equal(store.bindings.current(peer.id)?.epoch,binding.epoch);
  uncertain=true;const unknown=await invoke('UserPromptSubmit',{prompt:WAKE_NOTICE});assert.equal(unknown.result.continue,false);assert.deepEqual(unknown.calls,['hook.client']);assert.match(unknown.err,/结果未知/);uncertain=false;
  const stop=await invoke('Stop');assert.equal(stop.result.systemMessage,undefined);
  const recovery=(broker as any).windowRecovery,register=recovery.register;
  recovery.register=async()=>{throw Object.assign(new BridgeError('context_changed','窗口已切换 token=private-test-key'),{operation:'registration_race'});};
  try{
    const stale=await invoke('PostToolUse');assert.equal(stale.err,'');assert.deepEqual(stale.result,{});
    assert.equal((await invoke('UserPromptSubmit',{prompt:WAKE_NOTICE})).result.continue,false);
    assert.equal((await invoke('UserPromptSubmit',{prompt:'nxbridge off'})).result.decision,'block');
    const failures=store.events().filter(event=>event.type==='hook.broker.failed'&&(event.data as any).code==='context_changed');
    assert.equal(failures.length,1);
    const fact=failures[0]!.data as any;assert.equal(fact.peerId,undefined);assert.match(fact.detail,/窗口已切换/);assert.doesNotMatch(fact.detail,/private-test-key/);
    recovery.register=async()=>{throw new BridgeError('stale_context','旧会话无法接续');};
    assert.match((await invoke('PostToolUse')).err,/旧会话无法接续/);
  }finally{recovery.register=register;}
  const hook=(broker as any).hook;(broker as any).hook=async(p:any)=>{await hook.call(broker,p);throw new BridgeError('starting','执行后出现的同名错误');};
  const afterMutation=await invoke('Interrupt');assert.deepEqual(afterMutation.calls,['hook.client']);assert.match(afterMutation.err,/执行后出现/);(broker as any).hook=hook;
  const recorded=store.events().filter(event=>event.type==='hook.broker.failed'&&(event.data as any).detail==='执行后出现的同名错误');
  assert.equal(recorded.length,1);assert.equal((recorded[0]!.data as any).peerId,peer.id);assert.equal((recorded[0]!.data as any).code,'starting');
  const interrupt=await invoke('Interrupt');assert.ok(interrupt.wallMs<3000,JSON.stringify(interrupt));assert.equal(store.peer(peer.id).state,'paused');
  const end=await invoke('SessionEnd');assert.ok(end.wallMs<3000,JSON.stringify(end));assert.equal(store.bindings.current(peer.id)?.transitioning,true);
  await invoke('SessionStart',{source:'resume'});store.updatePeer(peer.id,{enabled:false});writeMemberControls(home,store);
  const disabled=await invoke('SessionStart',{source:'resume'});assert.deepEqual(disabled.result,{});assert.deepEqual(disabled.calls,[]);
  const agy=store.register(registration('agy','thin-agy',{cwd:root}));
  store.updatePeer(agy.id,{owner:'nxbridge',enabled:false});
  store.rooms.promotePair(pair.id,agy.id,store.rooms.room(pair.id)!.revision);writeMemberControls(home,store);
  const enableAgy=await invoke('UserPromptSubmit',{prompt:'nxbridge on agy'});
  assert.equal(enableAgy.result.decision,'block');assert.deepEqual(enableAgy.calls,['hook.client']);
  assert.equal(store.peer(agy.id).enabled,true);assert.equal(store.peer(peer.id).enabled,false);
  for(const action of ['off','on']){
    const gemini=await invoke('UserPromptSubmit',{prompt:'nxbridge '+action+' gemini'});
    assert.equal(gemini.result.decision,'block');assert.deepEqual(gemini.calls,['hook.client']);
    assert.equal(store.peer(agy.id).enabled,action==='on');assert.equal(store.peer(peer.id).enabled,false);
  }
  uncertain=true;const unknownAgy=await invoke('UserPromptSubmit',{prompt:'nxbridge on agy'});uncertain=false;
  assert.equal(unknownAgy.result.decision,'block');assert.deepEqual(unknownAgy.calls,['hook.client']);
  assert.match(unknownAgy.result.reason,/结果尚未确认/);
  const source=readFileSync(entry,'utf8');assert.doesNotMatch(source,/from["']\.\/vendor-/);assert.ok(Buffer.byteLength(source)<48*1024,'短入口及模型错误指引保持在 48 KiB 内');
  t.diagnostic(JSON.stringify({postMs:post.wallMs,interruptMs:interrupt.wallMs,endMs:end.wallMs,entryBytes:Buffer.byteLength(source)}));
});
