import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import fs,{ mkdirSync, unlinkSync, writeFileSync } from 'node:fs';
import {syncBuiltinESMExports} from 'node:module';
import { CodexDaemons, daemonPermission, daemonRegistration, type DaemonDomain } from '../hosts/codex/codex-daemon.js';
import { CodexNativeRpc } from '../hosts/codex/codex-native-rpc.js';
import { authorizeDaemonWake, observeDaemonContext } from '../hosts/codex/daemon-wake.js';
import { turnFamily } from '../broker/recovery/codex-turn-target.js';
import type { RpcMessage } from '../ipc/rpc.js';
import { BridgeError } from '../shared/errors.js';
import { QUIET_MS } from '../shared/status-visibility.js';
import { processIdentity } from '../process/process.js';
import { differentGeneration } from './support/process-generation.js';
import { normalizedHome, windowKey } from '../integration/hooks/session-bindings.js';
import { codexIdentity } from '../integration/mcp/server.js';
import {fixture, lifecycle} from './support/broker-fixture.js';
import { registration } from './support/registration.js';
import { temporary, temporaryAlias } from './support/temporary.js';
import { WAKE_NOTICE, type Actor, type Endpoint } from '../types.js';
import type { CodexThread } from '../hosts/codex/adapter.js';

const thread=(id:string,extra:Partial<CodexThread>={}):CodexThread=>({id,cwd:path.resolve('/project'),source:'cli',status:{type:'idle'},...extra});
const actor=(id:string,sessionId:string,binding:{key:string;epoch:string}):Actor=>({host:'codex',memberId:id,sessionId,callId:'call-'+sessionId,binding});
async function setup(t:Parameters<typeof fixture>[0]){
  const f=fixture(t,{compatibilityWake:'notify'}),native=await processIdentity(process.pid),domain:DaemonDomain={configHome:temporary(t),pid:process.pid,procStart:native.startedAt,address:'unix://daemon-test'};
  mkdirSync(path.join(domain.configHome,'app-server-daemon'));writeFileSync(path.join(domain.configHome,'app-server-daemon','daemon.pid'),JSON.stringify({pid:domain.pid}),'utf8');
  const client=new CodexDaemons(f.store,f.broker.config,domain.configHome,async input=>(f.broker as any).register(input));t.after(()=>client.close());
  return{...f,client,domain};
}

test('共享进程内按原生线程及项目分别登记，线程元数据覆盖 MCP 启动目录',async t=>{
  const f=await setup(t),other=path.resolve('/other');
  await f.client.applySnapshot(f.domain,[thread('a'),thread('b',{cwd:other})]);
  const a=f.store.find('codex','a')!,b=f.store.find('codex','b')!,ba=f.store.bindings.current(a.id)!,bb=f.store.bindings.current(b.id)!;
  assert.notEqual(ba.key,bb.key);assert.equal(ba.threadId,'a');assert.equal(bb.threadId,'b');assert.equal(b.cwd,other);
  assert.equal(f.store.resolve(actor(a.id,'a',ba))!.id,a.id);
  assert.throws(()=>f.store.resolve(actor(b.id,'b',ba)),{code:'stale_context'});
  const raw=codexIdentity({threadId:'b',sessionId:'b','x-codex-turn-metadata':{sandbox_mode:'read-only'}},'/stale-cwd',{...f.domain,appServer:true,managedDaemon:true});
  assert.ok(raw.registration.endpoint.daemon);assert.equal(raw.registration.permission,'prompting');
  assert.notEqual(windowKey(ba),windowKey({...ba,configHome:temporary(t)}));
});

test('共享 daemon 的目录别名复用同一传输，线程登记保留原拼写，后续列表不覆盖登录',async t=>{
  const f=await setup(t),alias=temporaryAlias(t),actual=fs.realpathSync.native(alias),root=thread('alias');
  mkdirSync(path.join(alias,'app-server-daemon'));
  writeFileSync(path.join(alias,'app-server-daemon','daemon.pid'),JSON.stringify({pid:f.domain.pid}));
  const rpc={closed:false,close(){this.closed=true;},request:async()=>({thread:root})};
  const connection={...f.domain,configHome:actual,rpc,at:0,revision:0,threads:[root]};
  (f.client as any).clients.set(normalizedHome(actual),connection);
  await f.client.applySnapshot(connection,[root]);
  const prior=f.store.find('codex',root.id)!,lease=f.store.bindings.current(prior.id)!;
  assert.equal(lease.configHome,actual);
  const input=await f.client.registration(alias,f.domain,root.id,true,true);
  assert.equal(input.endpoint.configHome,alias);
  assert.equal(input.endpoint.configHomeExplicit,true);
  assert.equal(input.endpoint.epoch,daemonRegistration(root,connection).endpoint.epoch);
  const peer=f.store.register(input),binding=f.store.bindings.current(peer.id)!;
  assert.equal(peer.id,prior.id);
  assert.equal(binding.epoch,lease.epoch);
  assert.equal(binding.configHome,alias);
  assert.equal(binding.configHomeExplicit,true);
  assert.equal(windowKey({...binding,configHome:actual}),binding.key);
  assert.equal(f.store.bindings.context(peer.id,binding.epoch)?.configHome,alias);
  await f.client.applySnapshot(connection,[{...root,name:'更新名称'}],connection.revision);
  assert.equal(f.store.endpoint(peer.id)?.configHome,alias);
  assert.equal(f.store.endpoint(peer.id)?.configHomeExplicit,true);
  assert.equal(f.store.bindings.current(peer.id)?.epoch,binding.epoch);
  f.store.register(daemonRegistration(root,connection));
  assert.equal(f.store.endpoint(peer.id)?.configHome,alias,'旧客户端缺少登录证据，不能改写已核验的别名');
});

test('MCP 在 daemon 父链核验时断开，不缓存线程或登记父子窗口',async t=>{
  const f=await setup(t),root=thread('late-root'),child=thread('late-child',{parentThreadId:root.id});
  let connected=true;
  const rpc={closed:false,close(){this.closed=true;},request:async(_method:string,{threadId}:{threadId:string})=>{
    if(threadId===root.id)connected=false;
    return{thread:threadId===child.id?child:root};
  }};
  const connection={...f.domain,rpc,at:0,revision:0,threads:[]};
  (f.broker.daemons as any).clients.set(normalizedHome(f.domain.configHome),connection);
  const input=codexIdentity({threadId:child.id,sessionId:root.id},root.cwd,{...f.domain,appServer:true,managedDaemon:true}).registration;
  input.endpoint.configHome=f.domain.configHome;
  await assert.rejects(f.broker.dispatch('mcp.register',input,{connected:()=>connected}),{code:'disconnected'});
  assert.equal(f.store.find('codex',child.id),undefined);
  assert.equal(f.store.find('codex',root.id),undefined);
  assert.deepEqual(connection.threads,[]);
});

test('隐藏 PostToolUse 在嵌套登记时断线，不能改写端点、借新身份执行或上报故障',async t=>{
  const f=await setup(t),root=thread('hook-root');
  await f.client.applySnapshot(f.domain,[root]);
  const peer=f.store.find('codex',root.id)!,original=f.store.endpoint(peer.id)!;
  const {pid,procStart,configHome}=f.domain;
  t.mock.method((f.broker as any).hookIdentityChecks,'verify',async()=>({pid,procStart,appServer:true,managedDaemon:true}));
  let connected=true;
  const lookup=t.mock.method(f.broker.daemons,'registration',async()=>{
    connected=false;
    return daemonRegistration(root,f.domain);
  });
  const dispatch=t.mock.method(f.broker as any,'dispatchAdmitted');
  const failures=t.mock.method(f.broker as any,'recordHookFailure');
  const input={session_id:root.id,hook_event_name:'PostToolUse',tool_use_id:'tool',turn_id:'turn'};
  await f.broker.dispatch('hook.client.mcp',{input,thread_id:root.id,hook_pid:pid,config_home:configHome,
    started_at:Date.now(),elapsed_ms:0,cwd:root.cwd,mcp_form:true},{connected:()=>connected});
  assert.equal(lookup.mock.callCount(),1);
  assert.deepEqual(dispatch.mock.calls.map((call:{arguments:unknown[]})=>call.arguments[0]),['hook.client.mcp','mcp.register']);
  assert.deepEqual(f.store.endpoint(peer.id),original);
  assert.equal(failures.mock.callCount(),0);
});


async function daemonHooks(t:Parameters<typeof fixture>[0],slowReads:number){
  const f=await setup(t),{broker,store,domain}=f,{pid,procStart,configHome}=domain;
  const root=thread('wsl-resume',{cwd:configHome});
  await f.client.applySnapshot(domain,[root]);
  const peer=store.find('codex',root.id)!;
  t.mock.method((broker as any).hookIdentityChecks,'verify',async()=>({pid,procStart,appServer:true,managedDaemon:true}));
  const failures=t.mock.method(broker as any,'recordHookFailure');
  t.mock.timers.enable({apis:['setTimeout']});
  let now=0;
  const tick=(ms:number)=>{now+=ms;t.mock.timers.tick(ms);};
  const calls:RpcMessage[]=[],reads=()=>calls.filter(call=>call.method==='thread/read');
  const rpc=new CodexNativeRpc(call=>{
    calls.push(call);
    if(call.method==='thread/read'&&reads().length<=slowReads){queueMicrotask(()=>tick(3000));return;}
    const result=call.method==='thread/read'?{thread:root}:call.method==='thread/loaded/list'?{data:[root.id]}:{data:[]};
    queueMicrotask(()=>rpc.receive({id:call.id,result}));
  },()=>{},domain.address,()=>now);

  const connection={...domain,rpc,at:0,revision:0,threads:[root]};
  assert.equal(await broker.daemons['activateConnection'](undefined,connection,await processIdentity(pid)),connection);
  const expireScan=async()=>{
    await assert.rejects(broker.daemons.scan(configHome,domain,true),(error:unknown)=>{
      assert.ok(error instanceof BridgeError);
      assert.notEqual(error.code,'native_thread_wedged');
      assert.equal(lifecycle(broker).codexRecycle.noteHold(store.peer(peer.id),error),false);
      return true;
    });
    await new Promise<void>(resolve=>setImmediate(resolve));
    assert.equal(reads().length,1);
  };
  const hook=(event:string,extra:Record<string,unknown>,mcp=false)=>broker.dispatch(mcp?'hook.client.mcp':'hook.client',{
    input:{session_id:root.id,hook_event_name:event,...extra},hook_pid:pid,config_home:configHome,cwd:root.cwd,
    started_at:Date.now(),elapsed_ms:0,...(mcp?{thread_id:root.id,mcp_form:true}:{})});
  const resume=()=>hook('SessionStart',{source:'resume'});
  const last=()=>store.setting<{peerId:string;event:string;turnId?:string}>('lastHook');
  const check=()=>{
    assert.equal(failures.mock.callCount(),0);
    assert.equal(rpc.closed,false);
    assert.ok(calls.every(call=>['thread/read','thread/loaded/list','thread/turns/list'].includes(call.method!)));
    assert.ok(reads().every(call=>call.params.threadId===root.id&&call.params.includeTurns===false));
  };
  return{...f,root,peer,expireScan,hook,resume,last,check,rpc,reads,tick};
}

test('WSL 共享 daemon 读取超时后，恢复和后续工具能重新核验未配对的前台会话，保留用户中断',async t=>{
  const f=await daemonHooks(t,1),{store,peer}=f;
  assert.ok(!store.cooperationFor(peer.id));
  store.updatePeer(peer.id,{state:'paused',pauseReason:'interrupted'});
  await f.expireScan();
  await f.resume();
  assert.equal(f.last()?.event,'SessionStart');
  for(const mcp of [false,true]){
    const turn=mcp?'mcp-turn':'command-turn';
    await f.hook('PostToolUse',{tool_name:'exec_command',turn_id:turn,tool_use_id:'tool-'+turn},mcp);
    assert.equal(f.last()?.turnId,turn);
    assert.equal(f.last()?.peerId,peer.id);
  }
  assert.equal(f.reads().length,4);
  assert.equal(store.peer(peer.id).pauseReason,'interrupted');
  f.check();
});

test('中断后前台输入和隐藏工具钩子连续遇到慢读取时安静返回，下一次核验成功仍用原窗口',async t=>{
  const f=await daemonHooks(t,2),{store,peer}=f;
  store.updatePeer(peer.id,{state:'paused',pauseReason:'interrupted'});
  const post=()=>f.hook('PostToolUse',{turn_id:'current',tool_name:'exec_command',tool_use_id:'tool'},true);
  assert.deepEqual(await f.hook('UserPromptSubmit',{prompt:'继续'}),{output:{}});
  assert.deepEqual(await post(),{output:{}});
  assert.deepEqual(await post(),{output:{}});
  assert.equal(f.last(),undefined);
  assert.equal(f.reads().length,2);
  f.tick(30000);
  await post();
  assert.equal(f.last()?.peerId,peer.id);
  assert.equal(f.last()?.turnId,'current');
  assert.equal(store.peer(peer.id).pauseReason,'interrupted');
  f.check();
});

test('共享 daemon 拒绝已经卸载的线程时，命令和隐藏钩子都不能沿用旧绑定',async t=>{
  const f=await daemonHooks(t,0);
  f.root.status={type:'notLoaded'};
  const dispatch=t.mock.method(f.broker as any,'dispatchAdmitted');
  const command=await f.hook('UserPromptSubmit',{prompt:'nxbridge off'}) as {output:{decision?:string}};
  assert.equal(command.output.decision,'block');
  assert.notEqual(f.store.peer(f.peer.id).enabled,false);
  assert.deepEqual(await f.hook('PostToolUse',{turn_id:'old',tool_use_id:'old'},true),{output:{}});
  assert.deepEqual(dispatch.mock.calls.map((call:{arguments:unknown[]})=>call.arguments[0]),['hook.client','mcp.register','hook.client.mcp','mcp.register']);
  assert.equal(f.last(),undefined);
  f.check();
});

test('钩子等待共享连接超时只结束本次登记，迟来的连接仍可核验下一次工具调用',async t=>{
  const f=await daemonHooks(t,0),client=f.broker.daemons;
  const key=normalizedHome(f.domain.configHome),connection=client['clients'].get(key)!;
  let begin!:()=>void,finish!:()=>void;
  const start=new Promise<void>(resolve=>{begin=resolve;}),opening=new Promise<void>(resolve=>{finish=resolve;});
  t.mock.method(client as any,'connectInner',async()=>{begin();await opening;return connection;});
  const post=()=>f.hook('PostToolUse',{turn_id:'fresh',tool_use_id:'tool'},true);
  const first=post();
  await start;
  f.tick(9000);
  finish();
  assert.deepEqual(await first,{output:{}});
  assert.equal(f.last(),undefined);
  assert.equal(f.reads().length,0);
  await post();
  assert.equal(f.last()?.turnId,'fresh');
  assert.equal(f.reads().length,1);
  f.check();
});

test('共享 daemon 读取持续未确认五分钟才提示原窗口，核验成功后清除',async t=>{
  const f=await daemonHooks(t,2),{broker,peer}=f;
  const since=Date.now();
  let now=since;
  t.mock.method(Date,'now',()=>now);
  const delayed=()=>{
    const issues:{code:string;peerId?:string;since?:number;human_message?:string}[]=broker['integrationIssues']([peer.id],true);
    return issues.find(issue=>issue.code==='native_thread_unconfirmed');
  };
  await f.expireScan();
  assert.deepEqual(await f.resume(),{output:{}});
  now+=QUIET_MS-1;f.tick(QUIET_MS-1);
  assert.equal(delayed(),undefined);
  now++;f.tick(1);
  const issue=delayed();
  assert.equal(issue?.peerId,peer.id);
  assert.equal(issue?.since,since);
  const text=issue?.human_message??'';
  assert.ok(text.trim());
  assert.doesNotMatch(text,/这个会话卡住了|自动结束并按原会话恢复|交给搭档决定/);
  assert.equal(f.reads().length,2,'查看状态不应向宿主发包');
  await f.resume();
  assert.equal(f.last()?.event,'SessionStart');
  assert.equal(delayed(),undefined);
  f.check();
});

for(const recovery of ['收到迟到回执','冷却后重新核验'])test('共享 daemon 恢复核验再次超时，旧登记不能取件或控制，'+recovery+'后恢复',async t=>{
  const f=await daemonHooks(t,2),{store,broker,peer,root,rpc}=f;
  const pair=store.pair(f.c.id,peer.id),binding=store.bindings.current(peer.id)!;
  const received=store.accept(pair,f.c,'待确认','first'),response=broker.receive(actor(peer.id,root.id,binding));
  const queued=store.accept(pair,f.c,'待领取','second');
  const post=(mcp:boolean)=>f.hook('PostToolUse',{tool_name:'claude.receive_messages',turn_id:'turn',tool_use_id:'pickup',tool_response:response},mcp);
  await f.expireScan();
  assert.deepEqual(await f.resume(),{output:{}});
  const [first,second]=f.reads();
  assert.ok(first&&second);

  rpc.receive({id:first.id,result:{thread:root}});
  rpc.receive({id:'other',result:{thread:root}});
  rpc.receive({id:second.id,result:{thread:root},error:{code:-1,message:'冲突'}});
  for(const mcp of [false,true])assert.deepEqual(await post(mcp),{output:{}});
  assert.deepEqual(await f.hook('UserPromptSubmit',{prompt:WAKE_NOTICE}),{output:{continue:false}});
  const blocked=await f.hook('UserPromptSubmit',{prompt:'nxbridge off'}) as {output:{decision?:string}};
  assert.equal(blocked.output.decision,'block');
  assert.notEqual(store.peer(peer.id).enabled,false);
  assert.equal(f.last(),undefined);
  assert.equal(f.reads().length,2);
  assert.equal(store.message(received.id).state,'unknown');
  assert.equal(store.message(queued.id).state,'accepted');
  if(recovery==='收到迟到回执')rpc.receive({id:second.id,result:{thread:root}});
  else f.tick(30000);
  await post(true);
  assert.equal(f.reads().length,3);
  assert.equal(f.last()?.event,'PostToolUse');
  assert.equal(store.message(received.id).state,'contextObserved');
  assert.equal(store.message(queued.id).state,'accepted');
  f.check();
});

test('daemon MCP 登记保存实际表单能力，普通登记保留而明确变化立即生效',async t=>{
  const f=await setup(t),root=thread('native-form');
  await f.client.applySnapshot(f.domain,[root]);
  t.mock.method(f.broker.daemons,'registration',async()=>daemonRegistration(root,f.domain));
  const input=codexIdentity({threadId:root.id,sessionId:root.id},root.cwd,{...f.domain,appServer:true,managedDaemon:true}).registration;
  let expected:boolean|undefined;
  for(const capability of [true,undefined,false,undefined]){
    const peer=await f.broker.dispatch('mcp.register',{...input,endpoint:{...input.endpoint,mcpForm:capability}}) as {id:string};
    if(capability!==undefined)expected=capability;
    assert.equal(f.store.endpoint(peer.id)?.mcpForm,expected);
  }
});

test('daemon 消息只在目标线程取件，空闲与忙碌均不提交队列唤醒',async t=>{
  const f=await setup(t);await f.client.applySnapshot(f.domain,[thread('a'),thread('b')]);
  const a=f.store.find('codex','a')!,b=f.store.find('codex','b')!,pair=f.store.pair(f.c.id,a.id),ba=f.store.bindings.current(a.id)!,bb=f.store.bindings.current(b.id)!;
  const message=f.store.accept(pair,f.c,'只送给 a','first');let queued=0;
  t.mock.method(f.broker['wakeSignals'],'signal',async()=>{queued++;return null;});
  for(const state of ['ready','busy'] as const){f.store.updatePeer(a.id,{state});await f.broker.pump();await (f.broker as any).signalEmbeddedWake(f.store.peer(a.id),f.store.endpoint(a.id));}
  assert.equal(queued,0);assert.equal(f.codex.delivered.length,0);assert.equal(f.store.message(message.id).state,'accepted');
  assert.throws(()=>f.broker.receive(actor(b.id,'b',bb)),{code:'unpaired'});
  const received=f.broker.receive(actor(a.id,'a',ba)) as any;assert.equal(received.messages[0].message,'只送给 a');assert.equal(f.store.message(message.id).state,'unknown');
  f.store.updatePeer(a.id,{permission:'prompting'});
  f.store.saveEndpoint({...f.store.endpoint(a.id)!,codexPermission:{sandbox:'read-only'}});
  await f.broker.dispatch('hook',{actor:actor(a.id,'a',ba),session_id:'a',hook_event_name:'PostToolUse',tool_name:'claude.receive_messages',tool_response:received,permission_mode:'bypassPermissions'});
  assert.equal(f.store.message(message.id).state,'contextObserved');assert.equal(f.store.peer(a.id).permission,'unknown','审批变化后旧沙箱失效；仅有 hook 不能推断完整访问');
  const fresh=daemonRegistration(thread('a'),f.domain);Object.assign(fresh.endpoint.daemon!,{approval:'bypass',sandbox:'read-only',autoReview:false});
  await (f.broker as any).register(fresh);assert.equal(f.store.peer(a.id).permission,'prompting','同一时刻的完整原生证据恢复准确类别');
});

test('daemon 仅被发现不告警回复协议；恢复重置宽限，真实交互后才检查并提示原窗口继续',async t=>{
  const f=await setup(t);t.mock.timers.enable({apis:['Date'],now:1000000});
  await f.client.applySnapshot(f.domain,[thread('old-contract')]);const peer=f.store.find('codex','old-contract')!,pair=f.store.pair(f.c.id,peer.id),binding=f.store.bindings.current(peer.id)!;
  const observe=()=>{f.broker.pairAnomalies.observe(pair,f.store.peer(peer.id));return f.broker.pairAnomalies.issues(peer.id).find(issue=>issue.kind==='contract_inactive');};
  t.mock.timers.tick(300000);assert.equal(observe(),undefined);
  const input={actor:actor(peer.id,peer.sessionId!,binding),session_id:peer.sessionId};
  await f.broker.dispatch('hook',{...input,hook_event_name:'SessionStart',source:'resume'});t.mock.timers.tick(300000);assert.equal(observe(),undefined);
  await f.broker.dispatch('hook',{...input,hook_event_name:'UserPromptSubmit',prompt:'继续原会话'});t.mock.timers.tick(119999);assert.equal(observe(),undefined);
  t.mock.timers.tick(2);const issue=observe();assert.ok(issue);assert.match(issue.message,/existing Codex window/);assert.match(issue.message,/discovery\/resume alone does not/);
  await f.broker.dispatch('hook',{...input,hook_event_name:'SessionStart',source:'resume'});assert.equal(observe(),undefined);
  f.store.adoptReplyContract(peer.id,'mcp');t.mock.timers.tick(300000);assert.equal(observe(),undefined);
});

test('同一线程只合并仍有效的权限证据；审批变化使旧沙箱和审核者失效，完整证据恢复准确类别',async t=>{
  const f=await setup(t),root=thread('permission');
  const observe=async(evidence:Partial<NonNullable<Endpoint['daemon']>>)=>{
    const input=daemonRegistration(root,f.domain);Object.assign(input.endpoint.daemon!,evidence);
    return (f.broker as any).register(input);
  };
  let peer=await observe({approval:'bypass'});assert.equal(peer.permission,'unknown');
  const mcp=codexIdentity({threadId:root.id,'x-codex-turn-metadata':{sandbox_mode:'read-only',auto_review_enabled:false}},root.cwd,{...f.domain,appServer:true,managedDaemon:true}).registration;
  peer=await observe(mcp.endpoint.daemon!);assert.equal(peer.permission,'prompting');
  peer=await observe({approval:'bypass'});assert.equal(peer.permission,'prompting');
  peer=await observe({});assert.equal(peer.permission,'prompting');
  peer=await observe({sandbox:'danger-full-access'});assert.equal(peer.permission,'bypass');
  peer=await observe({approval:'prompting'});assert.equal(peer.permission,'prompting');
  peer=await observe({approval:'bypass',autoReview:true});assert.equal(peer.permission,'unknown');
  peer=await observe({autoReview:false});assert.equal(peer.permission,'unknown','不能将新审核者与审批变化前的旧沙箱拼成完整访问');
  peer=await observe({approval:'bypass',sandbox:'danger-full-access',autoReview:false});assert.equal(peer.permission,'bypass');
  peer=await observe({sandbox:'workspace-write'});assert.equal(peer.permission,'prompting');
  const changed=daemonRegistration(thread('different'),f.domain);assert.equal(daemonPermission(changed.endpoint.daemon!),'unknown');
  const next=await (f.broker as any).register(changed);assert.equal(next.permission,'unknown');
});

test('官方卸载保留原配对及未提交消息；新线程不能自动承接，旧回调失效',async t=>{
  const f=await setup(t);await f.client.applySnapshot(f.domain,[thread('old')]);const old=f.store.find('codex','old')!,binding=f.store.bindings.current(old.id)!,pair=f.store.pair(f.c.id,old.id),message=f.store.accept(pair,f.c,'保留任务','held');
  await f.client.applySnapshot(f.domain,[thread('new')]);
  assert.equal(f.store.pairFor(f.c.id)?.id,pair.id);assert.equal(f.store.message(message.id).state,'accepted');assert.equal(f.store.peer(old.id).state,'offline');
  assert.throws(()=>f.store.resolve(actor(old.id,'old',binding)),{code:'stale_context'});
  assert.ok(!f.store.setting('pairLoss:'+f.c.id));assert.equal(f.store.find('codex','new')!.owner,'user');assert.equal(f.store.pairFor(f.store.find('codex','new')!.id),undefined);
});

test('fork 只在父线程正式结束且后继唯一时继承，活父或多个后继保留用户选择',async t=>{
  const f=await setup(t),parent=thread('parent'),fork=thread('fork',{forkedFromId:'parent'});
  await f.client.applySnapshot(f.domain,[parent,fork]);const root=f.store.find('codex','parent')!,pair=f.store.pair(f.c.id,root.id);
  await f.client.applySnapshot(f.domain,[parent,fork]);assert.equal(f.store.pairFor(root.id)!.id,pair.id);assert.equal(f.store.peer(root.id).sessionId,'parent');
  await f.client.applySnapshot(f.domain,[fork]);assert.equal(f.store.peer(root.id).sessionId,'fork');assert.equal(f.store.pairFor(root.id)!.id,pair.id);assert.equal(f.store.peers().filter(peer=>peer.sessionId==='fork').length,1);
  const c=f.store.register(registration('claude','other-c'));await f.client.applySnapshot(f.domain,[fork,thread('p2')]);const p2=f.store.find('codex','p2')!;f.store.pair(c.id,p2.id);
  await f.client.applySnapshot(f.domain,[fork,thread('f2',{forkedFromId:'p2'}),thread('f3',{forkedFromId:'p2'})]);assert.equal(f.store.pairFor(c.id)?.codex,p2.id);
  const message=f.store.accept(pair,f.c,'父结束后交给后继的任务','after-fork');
  await f.client.applySnapshot(f.domain,[]);assert.equal(f.store.pairFor(root.id)?.id,pair.id);assert.equal(f.store.message(message.id).state,'accepted');
});

test('唯一 fork 继承其当前权限，旧 daemon 谱系不能覆盖原生列表',async t=>{
  const f=await setup(t),parent=thread('parent'),link=thread('link',{source:'exec',forkedFromId:parent.id}),fork=thread('fork',{forkedFromId:link.id});
  const parentInput=daemonRegistration(parent,f.domain),forkInput=daemonRegistration(fork,f.domain);
  Object.assign(parentInput.endpoint.daemon!,{approval:'bypass',sandbox:'danger-full-access'});
  Object.assign(forkInput.endpoint.daemon!,{approval:'prompting',sandbox:'workspace-write',autoReview:true});
  const root=await (f.broker as any).register(parentInput),successor=await (f.broker as any).register(forkInput);
  const pair=f.store.pair(f.c.id,root.id);
  await f.client.applySnapshot({...f.domain,procStart:'old'},[thread(link.id,{forkedFromId:'unrelated'})]);
  await f.client.applySnapshot(f.domain,[link,fork]);
  assert.equal(f.store.pairFor(f.c.id)?.id,pair.id);
  assert.equal(f.store.peer(root.id).sessionId,fork.id);
  assert.equal(f.store.peer(root.id).permission,'prompting');
  assert.deepEqual(f.store.endpoint(root.id)?.codexPermission,{sandbox:'workspace-write',approval:'prompting',autoReview:true});
  assert.equal(f.store.getPeer(successor.id),undefined);
});

test('daemon 重启后唯一后继接续多人房间与原成员资格',async t=>{
  const f=await setup(t),old={...f.domain,procStart:differentGeneration(f.domain.procStart)},parent=thread('room-parent'),fork=thread('room-fork',{forkedFromId:parent.id});
  await f.client.applySnapshot(old,[parent]);
  const peer=f.store.find('codex',parent.id)!,binding=f.store.bindings.current(peer.id)!;
  const room=f.store.rooms.create([f.c.id,peer.id,f.store.placeholder('agy',peer.cwd).id]);
  const membership=f.store.cooperationFor(peer.id)!;
  await (f.client as any).endDead(f.domain.configHome,f.domain);
  assert.equal(f.store.bindings.current(peer.id),undefined);
  await f.client.applySnapshot(f.domain,[fork]);
  assert.equal(f.store.find('codex',fork.id)?.id,peer.id);
  assert.equal(f.store.peer(peer.id).parentId,parent.id);
  assert.equal(f.store.cooperationFor(peer.id)?.id,room.id);
  assert.equal(f.store.cooperationFor(peer.id)?.membershipId,membership.membershipId);
  assert.throws(()=>f.store.resolve(actor(peer.id,parent.id,binding)),{code:'stale_context'});
});

test('daemon 原线程仍加载或有多个后继时，首次发信保留选择',async t=>{
  const f=fixture(t,{implicit:'on-demand'}),native=await processIdentity(process.pid);
  const domain:DaemonDomain={configHome:temporary(t),pid:process.pid,procStart:native.startedAt,address:'unix://daemon-fork-hold'};
  const client=(f.broker as unknown as {daemons:CodexDaemons}).daemons;
  const parent=thread('hold-parent'),first=thread('first-fork',{forkedFromId:parent.id}),second=thread('second-fork',{forkedFromId:parent.id});
  await client.applySnapshot(domain,[parent,first]);
  const root=f.store.find('codex',parent.id)!;f.store.pair(f.c.id,root.id);
  const choose=async(id:string)=>{
    const peer=f.store.find('codex',id)!,binding=f.store.bindings.current(peer.id)!;
    const request={actor:actor(peer.id,id,binding),message:'由用户明确选择搭档'};
    const status=f.broker.status(request.actor) as {window_recovery?:{state:string;proofDeadline?:number}};
    assert.equal(status.window_recovery?.state,'needs_choice');
    assert.equal(status.window_recovery?.proofDeadline,undefined);
    const choice=await f.broker.dispatch('send',request) as {status:string;selection_id:string;allowed_actions:string[]};
    assert.equal(choice.status,'selection_required');
    assert.deepEqual(choice.allowed_actions,['choose','create','cancel']);
    assert.equal(f.store.selections.automaticDraft(request.actor,choice.selection_id,f.broker.config),undefined);
    assert.deepEqual(await f.broker.dispatch('pair.selection.resolve',{actor:request.actor,selection_id:choice.selection_id}),choice);
    assert.deepEqual(await f.broker.dispatch('send',request),choice);
  };
  await choose(first.id);
  await client.applySnapshot(domain,[first,second]);
  await choose(second.id);
  assert.equal(f.claude.created.length,0);assert.equal(f.store.messages().length,0);
});

test('结束 hook 与卸载扫描交叠仍结束当前线程，不重复解析已切换上下文',async t=>{
  const f=await setup(t);await f.client.applySnapshot(f.domain,[thread('ending')]);
  const peer=f.store.find('codex','ending')!,binding=f.store.bindings.current(peer.id)!,pair=f.store.pair(f.c.id,peer.id),message=f.store.accept(pair,f.c,'原线程结束后保留','end-overlap');
  await f.broker.dispatch('hook',{actor:actor(peer.id,peer.sessionId!,binding),session_id:peer.sessionId,hook_event_name:'SessionEnd'});
  assert.equal(f.store.pairFor(peer.id)?.id,pair.id);assert.equal(f.store.message(message.id).state,'accepted');assert.equal(f.store.bindings.current(peer.id)?.transitioning,true);
  await f.client.applySnapshot(f.domain,[]);assert.equal(f.store.endpoint(peer.id),undefined);assert.equal(f.store.peer(peer.id).state,'offline');
  await f.client.applySnapshot(f.domain,[thread('transitioning')]);const next=f.store.find('codex','transitioning')!;
  f.store.endContext({host:'codex',memberId:next.id,sessionId:next.sessionId!,callId:'earlier-end'});
  await f.client.applySnapshot(f.domain,[]);assert.equal(f.store.peer(next.id).state,'offline');assert.equal(f.store.bindings.current(next.id),undefined);
});

test('实际入站不使用发现缓存复活已卸载线程，子线程父链逐级取当前原生证据',async t=>{
  const f=await setup(t),root=thread('current'),child=thread('nested',{parentThreadId:root.id}),calls:string[]=[];
  let loaded=false,endDuringRead=false;
  const rpc={closed:false,close(){this.closed=true;},request:async(_method:string,params:{threadId:string})=>{calls.push(params.threadId);if(endDuringRead&&params.threadId===root.id)await f.client.ended(f.store.find('codex',root.id)!);return{thread:{...(params.threadId===child.id?child:root),status:{type:loaded?'idle':'notLoaded'}}};}};
  (f.client as any).clients.set(normalizedHome(f.domain.configHome),{...f.domain,rpc,at:Date.now(),revision:0,threads:[root,child]});
  await assert.rejects(f.client.registration(f.domain.configHome,f.domain,root.id),{code:'daemon_thread_ended'});assert.deepEqual(calls,[root.id]);
  loaded=true;calls.length=0;
  const input=await f.client.registration(f.domain.configHome,f.domain,child.id);
  assert.deepEqual(calls,[child.id,root.id]);assert.equal(input.kind,'subagent');assert.equal(input.endpoint.daemon?.rootSessionId,root.id);
  endDuringRead=true;
  await assert.rejects(f.client.registration(f.domain.configHome,f.domain,child.id),{code:'daemon_thread_ended'});
  assert.equal(f.store.peer(f.store.find('codex',root.id)!.id).state,'offline');
});

test('无关线程的慢后台扫描不阻塞目标注册，父链仍逐级核验且完整快照照常应用',async t=>{
  const f=await setup(t),root=thread('target-root'),child=thread('target-child',{parentThreadId:root.id});
  const unrelated=Array.from({length:64},(_,index)=>thread('unrelated-'+index)),threads=new Map([...unrelated,root,child].map(value=>[value.id,value])),calls:string[]=[];
  let release!:()=>void,entered!:()=>void;
  const gate=new Promise<void>(resolve=>release=resolve),scanning=new Promise<void>(resolve=>entered=resolve);
  const rpc={closed:false,close(){this.closed=true;},request:async(method:string,params:{threadId:string})=>{
    if(method==='thread/loaded/list')return{data:gateReleased?[...threads.keys()]:unrelated.map(value=>value.id)};
    calls.push(params.threadId);if(params.threadId.startsWith('unrelated-')){entered();await gate;}
    return{thread:threads.get(params.threadId)};
  }};
  let gateReleased=false;
  (f.client as any).clients.set(normalizedHome(f.domain.configHome),{...f.domain,rpc,at:0,revision:0,threads:[]});
  const background=f.client.scan(f.domain.configHome,f.domain);await scanning;
  try{
    const input=await f.client.registration(f.domain.configHome,f.domain,child.id);
    assert.deepEqual(calls,['unrelated-0',child.id,root.id]);assert.equal(input.kind,'subagent');assert.equal(input.endpoint.daemon?.rootSessionId,root.id);
    assert.equal(f.store.find('codex','unrelated-0'),undefined,'入站核验不能提前应用未完成的后台快照');
  }finally{gateReleased=true;release();await background;}
  assert.ok(f.store.bindings.current(f.store.find('codex',root.id)!.id),'旧列表缺少刚核验的目标，不能结束其租约');
  await f.client.scan(f.domain.configHome,f.domain,true);
  assert.ok(unrelated.every(value=>f.store.find('codex',value.id)),'慢读取结束后后台仍应用全部线程');
  assert.ok(f.store.find('codex',root.id));
});

test('打断的完整扫描不能把仍加载的托管会话判为死亡，并列核验返回未知',async t=>{
  const f=await setup(t),held=thread('external-held'),newcomer=thread('newcomer');await f.client.applySnapshot(f.domain,[held]);
  let release!:()=>void,entered!:()=>void,holderEntered!:()=>void;
  const gate=new Promise<void>(resolve=>release=resolve),scanning=new Promise<void>(resolve=>entered=resolve),checking=new Promise<void>(resolve=>holderEntered=resolve);
  const rpc={closed:false,close(){this.closed=true;},request:async(method:string,params:{threadId:string})=>{
    if(method==='thread/loaded/list')return{data:['slow-unrelated']};
    if(params.threadId==='slow-unrelated'){entered();await gate;return{thread:thread(params.threadId)};}
    return{thread:params.threadId===held.id?held:newcomer};
  }};
  (f.client as any).clients.set(normalizedHome(f.domain.configHome),{...f.domain,rpc,at:0,revision:0,threads:[]});
  t.mock.method(f.broker.daemons,'scan',(...args:Parameters<typeof f.client.scan>)=>f.client.scan(...args));const background=f.client.scan(f.domain.configHome,f.domain,true),backgroundRejected=assert.rejects(background,{code:'daemon_snapshot_changed'});await scanning;
  const scan=f.client.scan.bind(f.client);t.mock.method(f.client,'scan',(...args:Parameters<typeof scan>)=>{if(args[2])holderEntered();return scan(...args);});
  const holder=lifecycle(f.broker).nativeSessionState(f.store.find('codex',held.id)!);
  try{await checking;await f.client.registration(f.domain.configHome,f.domain,newcomer.id);}finally{release();await backgroundRejected;}
  assert.equal(await holder,'unknown','被打断的旧列表不能被用作放行第二持有者的死亡证明');
});

test('状态变化不饿死后台扫描，新鲜入站状态覆盖同轮旧读取',async t=>{
  const f=await setup(t),root=thread('active-target'),active=thread(root.id,{status:{type:'active'}});let reads=0,release!:()=>void,entered!:()=>void;
  const gate=new Promise<void>(resolve=>release=resolve),scanning=new Promise<void>(resolve=>entered=resolve);
  const rpc={closed:false,close(){this.closed=true;},request:async(method:string)=>{
    if(method==='thread/loaded/list')return{data:[root.id]};
    if(++reads===1){entered();await gate;return{thread:root};}return{thread:active};
  }};
  const connection={...f.domain,rpc,at:0,revision:0,threads:[root]};(f.client as any).clients.set(normalizedHome(f.domain.configHome),connection);
  const background=f.client.scan(f.domain.configHome,f.domain,true);await scanning;
  try{for(let index=0;index<4;index++)await f.client.registration(f.domain.configHome,f.domain,root.id);assert.equal(connection.revision,0);}finally{release();await background;}
  assert.ok(connection.at>0);assert.equal(connection.threads[0]!.status?.type,'active');assert.equal(f.store.find('codex',root.id)?.state,'busy');
});

test('新鲜扫描加入缓存查询时另取完整列表，不能把刚加载的无 hook 会话判为死亡',async t=>{
  const f=await setup(t),loaded=thread('hookless-loaded'),calls:string[]=[];
  const rpc={closed:false,close(){this.closed=true;},request:async(method:string)=>{calls.push(method);return method==='thread/loaded/list'?{data:[loaded.id]}:{thread:loaded};}};
  const connection={...f.domain,rpc,at:Date.now(),revision:0,threads:[]};(f.client as any).clients.set(normalizedHome(f.domain.configHome),connection);
  const cached=f.client.scan(f.domain.configHome),fresh=f.client.scan(f.domain.configHome,f.domain,true);await cached;
  assert.ok((await fresh)!.threads.some(thread=>thread.id===loaded.id));assert.deepEqual(calls,['thread/loaded/list','thread/read']);
});

test('共享 daemon 单线程写入未确认仍发现其他根线程，完整核验前不结束、继承或复活租约',async t=>{
  const {broker,domain,store,c}=await setup(t),client=broker.daemons;
  const held=thread('held'),live=thread('sibling'),parent=thread('parent'),ended=thread('ended'),disabled=thread('disabled');
  const previous=[held,live,parent,disabled],fork=thread('fork',{forkedFromId:parent.id}),fresh=thread('new-root');
  await client.applySnapshot(domain,[...previous,ended]);
  await client.applySnapshot(domain,previous);
  const owner=store.find('codex',parent.id)!,pair=store.pair(c.id,owner.id),binding=store.bindings.current(owner.id)!;
  const dormant=store.find('codex',ended.id)!;
  store.updatePeer(store.find('codex',disabled.id)!.id,{enabled:false});
  const loaded=[thread(live.id,{status:{type:'active'}}),held,disabled,fork,ended,fresh],calls:RpcMessage[]=[];
  t.mock.timers.enable({apis:['setTimeout']});
  const rpc=new CodexNativeRpc(call=>{
    calls.push(call);
    if(call.method==='turn/start')return;
    const result=call.method==='thread/loaded/list'?{data:loaded.map(value=>value.id)}:
      {thread:loaded.find(value=>value.id===call.params.threadId)};
    queueMicrotask(()=>rpc.receive({id:call.id,result}));
  },()=>{},domain.address);
  const connection={...domain,rpc,at:Date.now(),revision:0,threads:previous};
  client['clients'].set(normalizedHome(domain.configHome),connection);
  rpc.bindSharedDaemon(()=>true);
  const write=assert.rejects(rpc.request('turn/start',{threadId:held.id},{mutation:true,timeout:10}),{code:'timeout',uncertain:true});
  t.mock.timers.tick(10);await write;
  const wait={code:'native_thread_unconfirmed'};
  await assert.rejects(client.scan(domain.configHome,domain,true),wait);
  assert.equal(connection.at,0);
  assert.equal(store.find('codex',live.id)?.state,'busy');
  assert.equal(store.find('codex',fresh.id)?.state,'ready');
  assert.equal(store.find('codex',fork.id),undefined);
  assert.equal(store.bindings.current(dormant.id),undefined);
  assert.deepEqual(store.bindings.current(owner.id),binding);
  const changes=()=>Number((store as any).db.prepare('SELECT total_changes() AS n').get().n),before=changes();
  await assert.rejects(client.scan(domain.configHome,domain),wait);
  assert.equal(changes(),before,'相同的部分观察不能反复登记');
  assert.ok(calls.filter(call=>call.method==='thread/read').every(call=>call.params.includeTurns===false&&
    ![held.id,disabled.id].includes(call.params.threadId)));
  assert.equal(calls.filter(call=>call.method==='turn/start').length,1);
  rpc.receive({id:calls[0]!.id,result:{turn:{id:'late'}}});
  assert.equal(await client.scan(domain.configHome,domain,true),connection);
  assert.ok(connection.at>0);
  assert.equal(store.peer(owner.id).sessionId,fork.id);
  assert.equal(store.pairFor(owner.id)?.id,pair.id);
  assert.ok(store.bindings.current(dormant.id));
});

test('宿主返回同名错误不能当作本地排队等待继续登记',async t=>{
  const {client,store,domain}=await setup(t),root=thread('candidate');
  const rpc=new CodexNativeRpc(call=>{
    if(call.method==='thread/loaded/list')rpc.receive({id:call.id,result:{data:[root.id,'invalid']}});
    else if(call.params.threadId===root.id)rpc.receive({id:call.id,result:{thread:root}});
    else rpc.receive({id:call.id,error:{code:'native_thread_unconfirmed',message:'宿主拒绝读取'}});
  },()=>{},domain.address);
  rpc.bindSharedDaemon(()=>true);
  client['clients'].set(normalizedHome(domain.configHome),{...domain,rpc,at:0,revision:0,threads:[]});
  await assert.rejects(client.scan(domain.configHome,domain,true),{message:'宿主拒绝读取'});
  assert.equal(store.find('codex',root.id),undefined);
});

test('旧连接快照不能借用新连接相同的修订号，过时代次不连累并列有效调用',async t=>{
  const f=await setup(t),root=thread('generation-target'),rpc={closed:false,close(){this.closed=true;},request:async()=>({thread:root})};
  const old={...f.domain,rpc,at:Date.now(),revision:0,threads:[]},current={...old};(f.client as any).clients.set(normalizedHome(f.domain.configHome),current);
  await f.client.applySnapshot(old,[thread('stale-snapshot')],0);assert.equal(f.store.find('codex','stale-snapshot'),undefined);
  await assert.rejects(f.client.registration(f.domain.configHome,{...f.domain,procStart:f.domain.procStart+'-stale'},root.id),{code:'daemon_identity_changed'});
  assert.equal(rpc.closed,false,'过时调用者不能替换或关闭已核验的共享连接');assert.equal((f.client as any).clients.get(normalizedHome(f.domain.configHome)),current);
  const [stale,valid]=await Promise.allSettled([f.client.registration(f.domain.configHome,{...f.domain,pid:f.domain.pid+1},root.id),f.client.registration(f.domain.configHome,f.domain,root.id)]);
  assert.equal(stale.status,'rejected');assert.equal((stale as PromiseRejectedResult).reason.code,'daemon_identity_changed');assert.equal(valid.status,'fulfilled');

  let scans=0;
  t.mock.method(rpc,'request',async(method:string)=>{
    if(method==='thread/loaded/list'){scans++;return {data:[root.id]};}
    return {thread:root};
  });
  const expired=f.client.scan(f.domain.configHome,{...f.domain,procStart:'expired'},true);
  const verified=f.client.scan(f.domain.configHome,f.domain,true);
  await assert.rejects(expired,{code:'daemon_identity_changed'});
  assert.equal(await verified,current);
  assert.equal(scans,1);
});

for(const defect of ['cursor','identity','deadline'] as const)test(`不完整的 daemon 列表不能结束当前的租约：${defect}`,async t=>{
  const f=await setup(t),root=thread('live-lease');await f.client.applySnapshot(f.domain,[root]);
  const peer=f.store.find('codex',root.id)!,binding=f.store.bindings.current(peer.id);
  let clock=0,calls=0;
  t.mock.method(performance,'now',()=>clock);
  const rpc={closed:false,close(){this.closed=true;},request:async(method:string)=>{
    calls++;
    if(method==='thread/read')return {thread:thread('unrelated')};
    if(defect==='deadline')clock+=30_001;
    return {data:[],nextCursor:'next',...(defect==='identity'?{data:['listed'],nextCursor:null}:{})};
  }};
  const connection={...f.domain,rpc,at:0,revision:0,threads:[root]};
  (f.client as any).clients.set(normalizedHome(f.domain.configHome),connection);
  await assert.rejects(f.client.scan(f.domain.configHome,f.domain,true),{code:'daemon_snapshot_incomplete'});
  assert.equal(calls,defect==='deadline'?1:2);
  assert.deepEqual(f.store.bindings.current(peer.id),binding);
  assert.equal(connection.at,0);
});

test('持续连接扫描复用已核验原生代次，断线或调用代次变化仍重新核验',async t=>{
  const f=await setup(t),root=thread('connected'),calls:string[]=[];
  mkdirSync(path.join(f.domain.configHome,'app-server-daemon'),{recursive:true});
  writeFileSync(path.join(f.domain.configHome,'app-server-daemon','daemon.pid'),JSON.stringify({pid:f.domain.pid}),'utf8');
  const rpc={closed:false,close(){this.closed=true;},request:async(method:string)=>{calls.push(method);return method==='thread/loaded/list'?{data:[root.id]}:{thread:root};}};
  const connection={...f.domain,rpc,at:0,revision:0,threads:[]};
  (f.client as any).clients.set(normalizedHome(f.domain.configHome),connection);
  for(let index=0;index<2;index++)assert.equal(await f.client.scan(f.domain.configHome,f.domain,true),connection);
  assert.deepEqual(calls,['thread/loaded/list','thread/read','thread/loaded/list','thread/read']);

  await assert.rejects(f.client.scan(f.domain.configHome,{...f.domain,procStart:f.domain.procStart+'0'},true),{code:'daemon_identity_changed'});
  rpc.closed=true;

  await assert.rejects(f.client.scan(f.domain.configHome,f.domain,true),error=>['daemon_identity_changed',...(process.platform==='win32'?['process_identity_unknown']:[])].includes((error as {code:string}).code));
});

test('PID 文件缺失或形状损坏不能关闭已核验的活连接及线程租约',async t=>{
  const f=await setup(t),root=thread('pid-publication');await f.client.applySnapshot(f.domain,[root]);
  const peer=f.store.find('codex',root.id)!,binding=f.store.bindings.current(peer.id),pidFile=path.join(f.domain.configHome,'app-server-daemon','daemon.pid');
  const rpc={closed:false,close(){this.closed=true;},request:async()=>assert.fail('PID 尚未核验时不得读取原生线程')};
  const connection={...f.domain,rpc,at:0,revision:0,threads:[root]};
  (f.client as any).clients.set(normalizedHome(f.domain.configHome),connection);
  for(const content of ['{}','null','{"pid":0}']){
    writeFileSync(pidFile,content,'utf8');
    await assert.rejects(f.client.scan(f.domain.configHome,f.domain,true),{code:'daemon_pid_unverified'});
    assert.equal(rpc.closed,false);assert.deepEqual(f.store.bindings.current(peer.id),binding);
  }
  unlinkSync(pidFile);
  await assert.rejects(f.client.scan(f.domain.configHome,f.domain,true),{code:'daemon_pid_unverified'});
  assert.equal(rpc.closed,false);assert.equal((f.client as any).clients.get(normalizedHome(f.domain.configHome)),connection);
  assert.deepEqual(f.store.bindings.current(peer.id),binding);
});

test('PID 原地重写只在解析失败后短暂重读，完成后沿用原物理连接',async t=>{
  const f=await setup(t),root=thread('pid-rewrite'),pidFile=path.join(f.domain.configHome,'app-server-daemon','daemon.pid'),calls:string[]=[];
  const rpc={closed:false,close(){this.closed=true;},request:async(method:string)=>{calls.push(method);return method==='thread/loaded/list'?{data:[root.id]}:{thread:root};}};
  const connection={...f.domain,rpc,at:0,revision:0,threads:[]};
  (f.client as any).clients.set(normalizedHome(f.domain.configHome),connection);
  writeFileSync(pidFile,'{"pid":','utf8');
  const publishing=setTimeout(()=>writeFileSync(pidFile,JSON.stringify({pid:f.domain.pid}),'utf8'),10);t.after(()=>clearTimeout(publishing));
  assert.equal(await f.client.scan(f.domain.configHome,f.domain,true),connection);
  assert.equal(rpc.closed,false);assert.deepEqual(calls,['thread/loaded/list','thread/read']);
});

test('新连接等待核验期间 PID、代次变化或断连不替换旧路由，稳定后才提交交接',async t=>{
  const f=await setup(t),native=await processIdentity(f.domain.pid),key=normalizedHome(f.domain.configHome),file=path.join(key,'app-server-daemon','daemon.pid');
  const clients=(f.client as any).clients as Map<string,unknown>;
  const next=()=>({...f.domain,configHome:key,address:'unix://provisional',rpc:{closed:false,close(){this.closed=true;}},at:0,revision:0,threads:[]});
  let candidate=next(),change:'pid'|'transport'|undefined,changed=false;
  const oldRpc={closed:false,close(){assert.equal(clients.get(key),candidate,'先发布已核验的新路由，旧连接回调不能看到半次交接');this.closed=true;}};
  const previous={...f.domain,configHome:key,rpc:oldRpc,at:0,revision:0,threads:[]};clients.set(key,previous);
  const original=fs.readFileSync;
  t.mock.method(fs,'readFileSync',function(...args:unknown[]){
    const result=Reflect.apply(original,fs,args);
    if(change&&!changed&&typeof args[0]==='string'&&normalizedHome(args[0])===normalizedHome(file)){
      changed=true;
      if(change==='pid')writeFileSync(file,JSON.stringify({pid:f.domain.pid+1}),'utf8');
      else candidate.rpc.close();
    }
    return result;
  });
  syncBuiltinESMExports();t.after(()=>{t.mock.restoreAll();syncBuiltinESMExports();});
  for(const defect of ['pid','generation','transport'] as const){
    writeFileSync(file,JSON.stringify({pid:f.domain.pid}),'utf8');candidate=next();change=defect==='generation'?undefined:defect;changed=false;
    const captured=defect==='generation'?{...native,startedAt:native.startedAt+'-previous'}:native;candidate.procStart=captured.startedAt;
    await assert.rejects((f.client as any).activateConnection(previous,candidate,captured),{code:'daemon_identity_changed'});
    assert.equal(changed,defect!=='generation');assert.equal(clients.get(key),previous);assert.equal(oldRpc.closed,false);assert.equal(candidate.rpc.closed,true);
  }
  writeFileSync(file,JSON.stringify({pid:f.domain.pid}),'utf8');change=undefined;candidate=next();
  assert.equal(await (f.client as any).activateConnection(previous,candidate,native),candidate);
  assert.equal(oldRpc.closed,true);assert.equal(candidate.rpc.closed,false);
  f.client.close();candidate=next();
  assert.equal(await (f.client as any).activateConnection(undefined,candidate,native),undefined);
  assert.equal(candidate.rpc.closed,true);assert.equal(clients.size,0);
});

test('原生子线程保留父链与根租约，不成为独立候选',async t=>{
  const f=await setup(t),root=thread('root');await f.client.applySnapshot(f.domain,[root]);
  const child=f.store.register(daemonRegistration(thread('child',{source:{subAgent:{spawn:{parentThreadId:'root'}}},parentThreadId:'root'}),f.domain,'root')),parent=f.store.find('codex','root')!;
  assert.equal(child.kind,'subagent');assert.equal(child.rootPeerId,parent.id);assert.equal(child.rootBinding?.epoch,f.store.bindings.current(parent.id)!.epoch);
  assert.ok(!f.store.candidates('codex',root.cwd).some(peer=>peer.id===child.id));
  assert.equal((f.broker as any).actor({...actor(child.id,'child',child.rootBinding!),via:'child'}).id,parent.id);
  await f.client.applySnapshot(f.domain,[]);assert.throws(()=>(f.broker as any).actor({...actor(child.id,'child',child.rootBinding!),via:'child'}),{code:'stale_context'});
});

async function turnFixture(t:Parameters<typeof setup>[0],child:boolean){
  const {store,client,domain,c}=await setup(t),main=thread('main',{status:{type:'active'}});
  const native=child?thread('child',{parentThreadId:main.id,status:{type:'active'}}):main;
  const root=store.register(daemonRegistration(main,domain)),peer=child?store.register(daemonRegistration(native,domain,main.id)):root;
  const pair=store.pair(c.id,root.id);
  const target={root,rootEndpoint:store.endpoint(root.id)!,peer,endpoint:store.endpoint(peer.id)!,lineage:child?[native.id,main.id]:[main.id]};
  return{store,client,pair,target,native,...bindTurnConnection(client,domain,child?[main,native]:[main],native)};
}

function bindTurnConnection(client:CodexDaemons,domain:DaemonDomain,threads:CodexThread[],native:CodexThread){
  const calls:RpcMessage[]=[];
  const rpc=new CodexNativeRpc(call=>{
    calls.push(call);
    if(call.method==='turn/interrupt')native.status={type:'idle'};
    const result=call.method==='thread/loaded/list'?{data:threads.map(value=>value.id)}:
      call.method==='thread/read'?{thread:threads.find(value=>value.id===call.params.threadId)}:
      call.method==='thread/turns/list'?{data:[{id:'old',status:native.status?.type==='active'?'inProgress':'interrupted'}]}:
      call.method==='turn/start'?{turn:{id:'next'}}:{};
    rpc.receive({id:call.id,result});
  },()=>{},domain.address);
  const key=normalizedHome(domain.configHome),connection={...domain,rpc,at:0,revision:0,threads};
  rpc.bindSharedDaemon(()=>client['clients'].get(key)===connection);
  client['clients'].set(key,connection);
  return{calls,key,connection};
}

test('首轮重试未触发 hook 或 MCP，例行扫描仍能为已授权窗口定位子代理，且不增加原生查询',async t=>{
  const {store,client,pair,target,calls,native,key,connection}=await turnFixture(t,false);
  const loaded=connection.threads,retry=thread('retry',{source:{subAgent:{spawn:{parentThreadId:native.id}}},status:{type:'active'}});
  loaded.unshift(retry);
  const scan=()=>client.scan(key,connection,true);
  await scan();
  assert.equal(store.find('codex',retry.id),undefined,'未授权时不补登记');
  authorizeDaemonWake(store,pair,'selection');
  const root=store.updatePeer(target.root.id,{permission:'bypass'});
  store.saveEndpoint({...target.rootEndpoint,codexPermission:{approval:'bypass',sandbox:'danger-full-access'}});
  calls.length=0;
  await scan();
  assert.deepEqual(calls.map(call=>call.method),['thread/loaded/list','thread/read','thread/read']);
  assert.ok(calls.slice(1).every(call=>call.params.includeTurns===false));
  const child=store.find('codex',retry.id)!,endpoint=store.endpoint(child.id)!,binding=store.bindings.current(root.id)!;
  assert.equal(child.state,'busy');assert.equal(child.permission,'unknown');
  assert.equal(child.rootPeerId,root.id);assert.deepEqual(child.rootBinding,{key:binding.key,epoch:binding.epoch});
  assert.equal(endpoint.daemon?.rootSessionId,native.id);assert.equal(endpoint.codexPermission?.approval,undefined);
  assert.ok(store.codexPatrolRoutes('daemon').endpoints.some(route=>route.active&&route.peerId===child.id));
  const identified={root,rootEndpoint:store.endpoint(root.id)!,peer:child,endpoint,lineage:[retry.id,native.id]};
  assert.equal((await client.withTurnControl(identified,control=>control.read())).id,retry.id);
  const changes=()=>Number(store['db'].prepare('SELECT total_changes() AS n').get()!.n),before=changes();
  await scan();assert.equal(changes(),before,'同一快照不反复登记');
  loaded[0]={...retry,status:{type:'idle'}};
  await scan();assert.equal(store.peer(child.id).state,'ready');
  loaded.shift();
  await client.applySnapshot(connection,[native],connection.revision,false);
  assert.ok(store.endpoint(child.id)?.active,'部分观察没有看到子线程不能结束其线路');
  await scan();assert.equal(store.peer(child.id).state,'offline');assert.equal(store.endpoint(child.id),undefined);
});

for(const restarted of [false,true])test('主子线程完整卸载后在'+(restarted?'新代次':'同代次')+'共享 daemon 重现，重新授权只恢复原父链的子线程',async t=>{
  const {store,client,domain,c,broker}=await setup(t),previous=restarted?{...domain,procStart:differentGeneration(domain.procStart),address:'unix://prior'}:domain;
  const main=thread('main'),child=thread('child',{parentThreadId:main.id,status:{type:'active'}});
  await client.applySnapshot(previous,[main]);
  const root=store.find('codex',main.id)!,pair=store.pair(c.id,root.id);
  authorizeDaemonWake(store,pair,'selection');
  await client.applySnapshot(previous,[main,child]);
  const [stale]=turnFamily(store,root,child.id);
  assert.ok(stale);
  const message=store.accept(pair,c,'原窗口待处理的消息','pending');
  store.updatePeer(stale.peer.id,{permission:'bypass'});
  store.saveEndpoint({...stale.endpoint,codexPermission:{approval:'bypass',sandbox:'danger-full-access'},
    nativeHealth:{state:'running',turnId:'stale',lastProgressAt:1,lastEventAt:1,tools:[]}});
  const run='codexTurnRun:'+stale.peer.id;
  store.setSetting(run,{phase:'backoff',scope:stale.scope});
  for(const address of new Set([domain.address,previous.address]))for(const threadId of [child.id,main.id])
    broker.health.observe(address,{method:'turn/started',params:{threadId,turn:{id:'stale'}}});
  await client.applySnapshot(previous,[]);
  assert.equal(store.bindings.current(root.id),undefined);
  assert.equal(store.peer(stale.peer.id).state,'offline');
  assert.equal(store.endpoint(stale.peer.id),undefined);

  store.deleteSetting('daemonWakeConsent:'+pair.id);
  const other=thread('other',{cwd:path.resolve('/other')});
  await client.applySnapshot(domain,[main,other,child]);
  const binding=store.bindings.current(root.id)!;
  assert.notEqual(binding.epoch,stale.rootEndpoint.bindingEpoch);
  assert.equal(turnFamily(store,root,child.id).length,0,'未重新授权时不能恢复');
  const unrelated=store.find('codex',other.id)!,partner=store.register(registration('claude','other-c'));
  authorizeDaemonWake(store,store.pair(partner.id,unrelated.id),'selection');
  authorizeDaemonWake(store,pair,'selection');
  await client.applySnapshot(domain,[main,other,child],undefined,false);
  assert.equal(store.endpoint(stale.peer.id),undefined,'不完整快照不能更换租约');
  await client.applySnapshot(domain,[main,other,{...child,parentThreadId:other.id}]);
  assert.ok(!store.peersForSession('codex',child.id).some(peer=>store.endpoint(peer.id)),'改挂到另一已授权窗口的同名子线程不能重建线路');

  const {calls,connection}=bindTurnConnection(client,domain,[main,other,child],child);
  await client.applySnapshot(connection,connection.threads,connection.revision);
  const current=turnFamily(store,root,child.id);
  assert.equal(current.length,1);
  const fresh=current[0]!;
  assert.equal(fresh.peer.id,stale.peer.id);
  assert.equal(store.peersForSession('codex',child.id).length,1);
  assert.equal(fresh.membership.membershipId,stale.membership.membershipId);
  assert.equal(store.message(message.id).state,'accepted');
  assert.equal(fresh.peer.permission,'unknown');
  assert.equal(fresh.endpoint.codexPermission?.approval,undefined);
  assert.equal(fresh.endpoint.nativeHealth,undefined);
  assert.equal(store.setting(run),undefined);
  for(const address of new Set([domain.address,previous.address])){
    assert.equal(broker.health.get(address,child.id),undefined);
    assert.equal(broker.health.get(address,main.id)?.turnId,'stale');
  }
  assert.deepEqual(fresh.peer.rootBinding,{key:binding.key,epoch:binding.epoch});
  assert.throws(()=>store.resolve({...actor(stale.peer.id,child.id,stale.peer.rootBinding!),via:'child'}),{code:'stale_context'});
  await assert.rejects(client.withTurnControl(stale,control=>control.read()),{code:'session_changed'});
  assert.equal(calls.length,0,'旧租约不能发起原生请求');
  await client.withTurnControl(fresh,async control=>{
    const active=await control.read();
    assert.equal(active.id,child.id);
    await control.interrupt(active.turns!.at(-1).id,()=>{},()=>{});
  });
  assert.deepEqual(calls.filter(call=>call.method==='turn/interrupt').map(call=>call.params),[{threadId:child.id,turnId:'old'}]);
});

test('原生入站逐级重验父链，提交前撤销授权、暂停或存在重复登记都不能接管旧子线程',async t=>{
  const {store,client,domain,c}=await setup(t),old={...domain,procStart:differentGeneration(domain.procStart)};
  const root=thread('root'),middle=thread('middle',{parentThreadId:root.id});
  const child=thread('leaf',{parentThreadId:middle.id,status:{type:'active'}});
  await client.applySnapshot(old,[root]);
  const main=store.find('codex',root.id)!,pair=store.pair(c.id,main.id);
  authorizeDaemonWake(store,pair,'selection');
  await client.applySnapshot(old,[child,middle,root]);
  const prior=store.find('codex',child.id)!,parent=store.find('codex',middle.id)!;
  await client['endDead'](domain.configHome,domain);
  assert.equal(store.peer(prior.id).state,'offline');
  assert.equal(store.endpoint(parent.id),undefined);
  await client.applySnapshot(domain,[root]);
  authorizeDaemonWake(store,pair,'selection');
  const {calls}=bindTurnConnection(client,domain,[root,middle,child],child);
  const input=await client.registration(domain.configHome,domain,child.id);
  assert.deepEqual(calls.map(call=>call.params.threadId),[child.id,middle.id,root.id]);
  assert.deepEqual(input.expectedBinding,store.peer(parent.id).rootBinding);
  assert.notEqual(input.expectedBinding?.epoch,prior.rootBinding?.epoch);
  store.deleteSetting('daemonWakeConsent:'+pair.id);
  assert.throws(()=>store.register(input),{code:'stale_context'});
  authorizeDaemonWake(store,pair,'selection');
  store.updatePeer(prior.id,{state:'paused',pauseReason:'interrupted'});
  assert.throws(()=>store.register(input),{code:'stale_context'});
  assert.equal(store.endpoint(prior.id),undefined);
  store.updatePeer(prior.id,{state:'offline'});
  assert.throws(()=>store.register(input),{code:'stale_context'},'离线不能解除用户中断');
  store.updatePeer(prior.id,{state:'ready'});
  store.updatePeer(prior.id,{state:'offline'});
  const duplicate=store.register(registration('codex','duplicate'));
  store.updatePeer(duplicate.id,{sessionId:child.id});
  assert.throws(()=>store.register(input),{code:'ambiguous_context'});
  await client.applySnapshot(domain,[root,middle,child]);
  assert.ok(store.faults.status().some(value=>value.stage==='daemon_thread:'+child.id&&value.error.includes('多个登记')));
  assert.deepEqual(store.peer(prior.id).rootBinding,prior.rootBinding);
  store.updatePeer(duplicate.id,{sessionId:'duplicate'});
  assert.equal(store.register(input).id,prior.id);
  assert.deepEqual(turnFamily(store,main,child.id)[0]?.lineage,[child.id,middle.id,root.id]);
});

test('仅主线程正式卸载时撤销仍加载的子线路，重新出现的主线程可继续接管原分支',async t=>{
  const {store,client,domain,c}=await setup(t),root=thread('root'),child=thread('child',{parentThreadId:root.id,status:{type:'active'}});
  await client.applySnapshot(domain,[root]);
  const main=store.find('codex',root.id)!,pair=store.pair(c.id,main.id);
  authorizeDaemonWake(store,pair,'selection');
  await client.applySnapshot(domain,[root,child]);
  const prior=store.find('codex',child.id)!;
  await client.applySnapshot(domain,[child],undefined,false);
  assert.ok(store.endpoint(prior.id));
  await client.applySnapshot(domain,[child]);
  assert.equal(store.endpoint(prior.id),undefined);
  await client.applySnapshot(domain,[root,child]);
  assert.equal(turnFamily(store,main,child.id)[0]?.peer.id,prior.id);
});

test('共享 daemon 只补齐活动分支必需的父链，缺失、循环、临时或跨窗口的链不产生登记',async t=>{
  const {store,client,pair,target,native,connection}=await turnFixture(t,false);
  const branch=(id:string,parentThreadId:string)=>thread(id,{parentThreadId,status:{type:'active'}});
  const middle=thread('middle',{parentThreadId:native.id}),leaf=branch('leaf',middle.id);
  const other=thread('other',{cwd:path.resolve('/other')}),known=store.register(daemonRegistration(branch('known',native.id),connection,native.id));
  const unrelated=[
    thread('idle',{parentThreadId:native.id}),branch('orphan','missing'),branch('loop1','loop2'),branch('loop2','loop1'),
    {...branch('temporary',native.id),ephemeral:true},branch('below-temporary','temporary'),branch('foreign',other.id),
    thread('changed',{parentThreadId:native.id}),
  ];
  authorizeDaemonWake(store,pair,'selection');
  await client.applySnapshot(connection,[leaf,...unrelated,branch('known','changed'),middle,native,other],connection.revision);
  const child=store.find('codex',leaf.id)!;
  assert.equal(child.parentId,middle.id);assert.equal(child.rootPeerId,target.root.id);
  assert.deepEqual(store.find('codex',middle.id)?.rootBinding,child.rootBinding);
  assert.equal(store.peer(known.id).parentId,native.id);
  for(const value of unrelated)assert.equal(store.find('codex',value.id),undefined,value.id);
  observeDaemonContext(store,{...target.root,sessionId:'another'},target.rootEndpoint);
  const next=branch('next',native.id);
  await client.applySnapshot(connection,[next,native],connection.revision,false);
  assert.equal(store.find('codex',next.id),undefined,'切到另一对话后，原窗口的子线程不能沿用旧授权');
  client.nativeInteraction(target.root);
  await client.applySnapshot(connection,[next,native],connection.revision,false);
  assert.equal(store.find('codex',next.id)?.rootPeerId,target.root.id,'无关线程读取受阻不妨碍已核实的分支');
});

for(const child of [false,true])test('共享 daemon 只对授权窗口的'+(child?'子线程':'主线程')+'中断并发送恢复提示，无需接回或订阅',async t=>{
  const {store,client,pair,target,calls,native}=await turnFixture(t,child);
  await assert.rejects(client.withTurnControl(target,control=>control.read()),{code:'session_changed'});
  assert.equal(calls.length,0);
  authorizeDaemonWake(store,pair,'selection');
  assert.equal(await client.wakeReady(target.root,target.rootEndpoint),false,'普通唤醒仍需空闲');
  const origin={turnTrigger:'notice',clientUserMessageId:'notice-id'},events:string[]=[];
  client.turnOrigin=async(peer,cause,source)=>{assert.equal(peer.id,target.peer.id);assert.equal(cause,'notice');assert.equal(source,'recovery');return origin;};
  await client.withTurnControl(target,async control=>{
    const active=await control.read();
    await control.interrupt(active.turns!.at(-1).id,()=>events.push('核验中断'),()=>events.push('记录中断'));
  });
  const next=await client.withTurnControl(target,async control=>{
    assert.equal((await control.read()).turns!.at(-1).status,'interrupted');
    return control.start('继续处理',()=>events.push('核验恢复'),()=>events.push('记录恢复'));
  });
  assert.equal(next,'next');
  assert.deepEqual(events,['核验中断','记录中断','核验恢复','记录恢复']);
  assert.deepEqual(calls.filter(call=>call.method?.startsWith('turn/')).map(call=>call.params),[
    {threadId:native.id,turnId:'old'},{threadId:native.id,input:[{type:'text',text:'继续处理',text_elements:[]}],...origin},
  ]);
  assert.ok(calls.every(call=>call.method==='thread/loaded/list'||call.params.threadId===native.id&&
    ['thread/read','thread/turns/list','turn/interrupt','turn/start'].includes(call.method!)));
});

for(const reconnect of [false,true])test('共享 daemon 中断后首次核对失败，历史补证'+(reconnect?'不跨越同址重连':'允许原线程继续且保留后续用户中断'),async t=>{
  const {store,broker,domain,c}=await setup(t);
  t.mock.timers.enable({apis:['Date'],now:Date.now()});
  const file=path.join(domain.configHome,'retry.jsonl'),native=thread('retry',{path:file,status:{type:'active'}});
  const root=store.register(daemonRegistration(native,domain)),pair=store.pair(c.id,root.id);
  authorizeDaemonWake(store,pair,'selection');
  const writes:string[]=[];
  let failRead=false;
  const rpc=new CodexNativeRpc(call=>{
    const {id,method}=call;
    if(method==='thread/read'&&failRead){
      failRead=false;rpc.receive({id,error:{code:-32000,message:'暂时读不到线程'}});return;
    }
    if(method==='turn/interrupt'){writes.push(method);native.status={type:'idle'};failRead=true;}
    if(method==='turn/start')writes.push(method);
    const result=method==='thread/read'?{thread:native}:
      method==='thread/turns/list'?{data:[{id:'old',status:native.status?.type==='active'?'inProgress':'interrupted'}]}:
      method==='thread/items/list'?{data:[]}:method==='turn/start'?{turn:{id:'next'}}:{};
    rpc.receive({id,result});
  },()=>{},domain.address);
  const clients=broker.daemons['clients'],key=normalizedHome(domain.configHome),connection={...domain,rpc,at:0,revision:0,threads:[native]};
  rpc.bindSharedDaemon(()=>clients.get(key)===connection);
  clients.set(key,connection);
  const line=(type:string,payload:object)=>JSON.stringify({timestamp:new Date().toISOString(),type,payload})+'\n';
  const refresh=()=>broker['runtimeHealth'].refreshCodexPermission(store.peer(root.id),file);
  const start=(turn_id:string)=>{
    t.mock.timers.tick(1000);assert.ok(broker.foregroundHealth.observe(store.peer(root.id),'start',turn_id));
    fs.appendFileSync(file,line('event_msg',{type:'task_started',turn_id}),'utf8');
  };
  const abort=async(turn_id:string)=>{
    t.mock.timers.tick(1000);fs.appendFileSync(file,line('event_msg',{type:'turn_aborted',turn_id}),'utf8');
    await refresh();
  };
  writeFileSync(file,line('session_meta',{id:native.id})+line('turn_context',{approval_policy:'on-request',approvals_reviewer:'user',sandbox_policy:{type:'workspace_write'}}),'utf8');
  start('old');await refresh();
  const result=await broker.dispatch('codex.recover',{peer_id:root.id,turn_id:'old',request_id:'recover'}) as {state:string};
  assert.equal(result.state,'pending');assert.equal(failRead,false);
  const canceled=t.mock.method(broker.questions,'cancelPeer');
  if(reconnect){
    const endpoint=store.endpoint(root.id)!;
    store.deactivate(root.id);store.saveEndpoint(endpoint);
    assert.notEqual(store.endpoint(root.id)?.deliveryRevision,endpoint.deliveryRevision);
  }
  await abort('old');
  const health=broker.foregroundHealth.get(root)!;
  assert.equal(health.completion,'interrupted');assert.equal(health.deliveryTurn,undefined);
  assert.equal(store.peer(root.id).state,reconnect?'paused':'ready');
  assert.equal(canceled.mock.callCount(),reconnect?1:0);
  await broker['turnRecovery'].patrol();
  assert.deepEqual(writes,reconnect?['turn/interrupt']:['turn/interrupt','turn/start']);
  if(!reconnect){
    const sibling=store.register(daemonRegistration(thread('fork',{forkedFromId:native.id}),domain));
    assert.ok(broker.foregroundHealth.observe(sibling,'start','old'));
    assert.equal(broker.foregroundHealth.reconcile(sibling,{id:'old',at:Date.now(),state:'paused'}),'paused','同一进程的分叉不能借用主线程的恢复');
    start('next');await abort('next');
    assert.equal(store.peer(root.id).pauseReason,'interrupted');assert.equal(canceled.mock.callCount(),1);
  }
});

test('共享 daemon 准备恢复提示时连接、权限或前台上下文改变均不写入',async t=>{
  const {store,client,pair,target,calls,native,key,connection}=await turnFixture(t,true);
  authorizeDaemonWake(store,pair,'selection');
  client['clients'].delete(key);
  await assert.rejects(client.withTurnControl(target,control=>control.read()),{code:'daemon_wake_unavailable'});
  client['clients'].set(key,connection);
  native.status={type:'idle'};
  const {root,rootEndpoint,peer}=target;
  let prepared=0,writes=0;
  const blocked=async(change:()=>void)=>{
    client.turnOrigin=async()=>{prepared++;change();return undefined;};
    await assert.rejects(client.withTurnControl(target,async control=>{
      await control.read();
      return control.start('继续处理',()=>{},()=>writes++);
    }),{code:'session_changed',uncertain:false});
  };
  await blocked(()=>client['clients'].set(key,{...connection}));
  client['clients'].set(key,connection);
  await blocked(()=>store.saveEndpoint({...rootEndpoint,codexPermission:{sandbox:'read-only'}}));
  store.saveEndpoint(rootEndpoint);
  await blocked(()=>observeDaemonContext(store,{...root,sessionId:'another'},rootEndpoint));
  client.nativeInteraction(root);
  await blocked(()=>store.updatePeer(peer.id,{rootBinding:{...peer.rootBinding!,epoch:'other'}}));
  assert.equal(prepared,4);
  assert.equal(writes,0);
  assert.ok(!calls.some(call=>call.method?.startsWith('turn/')));
});

test('正式结束的同一线程跨 daemon 代次恢复原成员历史，旧租约和权限不复用',async t=>{
  const f=await setup(t),root=thread('resume');await f.client.applySnapshot({...f.domain,procStart:differentGeneration(f.domain.procStart)},[root]);
  const peer=f.store.find('codex',root.id)!,binding=f.store.bindings.current(peer.id)!;f.store.pair(f.c.id,peer.id);
  await f.client.applySnapshot(f.domain,[]);
  await f.client.applySnapshot(f.domain,[root]);
  const restored=f.store.find('codex',root.id)!;assert.equal(restored.id,peer.id);assert.equal(restored.permission,'unknown');
  assert.notEqual(f.store.bindings.current(peer.id)!.epoch,binding.epoch);assert.ok(!f.store.setting('pairLoss:'+peer.id));
  assert.ok(f.store.pairFor(peer.id));assert.throws(()=>f.store.resolve(actor(peer.id,root.id,binding)),{code:'stale_context'});
});

test('未标记的历史 daemon 代次有差异时保留租约',async t=>{
  const f=await setup(t),root=thread('legacy-daemon'),input=daemonRegistration(root,{...f.domain,procStart:differentGeneration(f.domain.procStart)});
  delete input.endpoint.generationFormat;
  const peer=f.store.register(input),binding=f.store.bindings.current(peer.id);
  assert.ok(binding);
  await (f.client as any).endDead(f.domain.configHome,f.domain);
  assert.deepEqual(f.store.bindings.current(peer.id),binding);
});

test('daemon 已死且端点先被停用仍结束持久租约；同一线程新代次保留配对与未提交任务',async t=>{
  const f=await setup(t),root=thread('continuity'),old={...f.domain,procStart:differentGeneration(f.domain.procStart)};
  await f.client.applySnapshot(old,[root]);const peer=f.store.find('codex',root.id)!,pair=f.store.pair(f.c.id,peer.id),message=f.store.accept(pair,f.c,'原线程未提交的任务','keep');
  f.store.deactivate(peer.id);await (f.client as any).endDead(f.domain.configHome,f.domain);
  assert.equal(f.store.bindings.current(peer.id),undefined);assert.equal(f.store.pairFor(peer.id)?.id,pair.id);assert.equal(f.store.message(message.id).state,'accepted');
  await f.client.applySnapshot(f.domain,[root]);assert.equal(f.store.find('codex',root.id)!.id,peer.id);assert.equal(f.store.pairFor(peer.id)?.id,pair.id);assert.equal(f.store.message(message.id).state,'accepted');
});

test('旧代次结束只关闭原租约，较新的共享连接和线程保持可用',async t=>{
  const f=await setup(t),root=thread('old-thread'),active=thread('active-thread'),old={...f.domain,procStart:differentGeneration(f.domain.procStart)};
  await f.client.applySnapshot(old,[root]);
  await f.client.applySnapshot(f.domain,[active]);
  const peer=f.store.find('codex',root.id)!,current=f.store.find('codex',active.id)!;
  const rpc={closed:false,close(){this.closed=true;},request:async()=>({thread:active})};
  const connection={...f.domain,rpc,at:Date.now(),revision:0,threads:[active]};
  (f.client as any).clients.set(normalizedHome(f.domain.configHome),connection);
  await f.client.ended(peer);
  assert.equal(f.store.bindings.current(peer.id),undefined);
  assert.equal(f.store.peer(peer.id).state,'offline');
  assert.equal(connection.revision,0);
  assert.ok(connection.at);
  assert.equal((await f.client.registration(f.domain.configHome,f.domain,active.id)).sessionId,active.id);
  assert.ok(f.store.bindings.current(current.id));
});

test('旧代次死亡探测迟到时不写入新租约的连续性记录',async t=>{
  const f=await setup(t),root=thread('moving-thread'),old={...f.domain,procStart:differentGeneration(f.domain.procStart)};
  await f.client.applySnapshot(old,[root]);
  const peer=f.store.find('codex',root.id)!;
  f.store.pair(f.c.id,peer.id);
  const checking=(f.client as any).endDead(f.domain.configHome,f.domain);
  f.store.adopt(peer.id,daemonRegistration(root,f.domain));
  const current=f.store.bindings.current(peer.id);
  await checking;
  assert.ok(current);
  assert.deepEqual(f.store.bindings.current(peer.id),current);
  assert.equal(f.store.setting('daemonContinuity:'+peer.id),undefined);
});

test('维护期间同名线程结束又启动，旧父链核验仍失败且两次读取都释放跟踪',async t=>{
  const f=await setup(t),root=thread('restarted'),child=thread('child',{parentThreadId:root.id});
  await f.client.applySnapshot(f.domain,[root]);
  const peer=f.store.find('codex',root.id)!,home=normalizedHome(f.domain.configHome);
  const state=f.client as unknown as {clients:Map<string,unknown>;registrations:Set<unknown>;endedThreads:Map<string,unknown>};
  let restart=true;
  const rpc={closed:false,close(){this.closed=true;},request:async(_method:string,{threadId}:{threadId:string})=>{
    if(threadId===root.id&&restart){
      restart=false;
      await f.client.ended(peer);
      f.client.prune(new Map(),[]);
      assert.equal(state.endedThreads.size,1);
      const next=await f.client.registration(home,f.domain,root.id,true);
      assert.equal(next.sessionId,root.id);
      assert.equal(state.endedThreads.size,0);
    }
    return{thread:threadId===child.id?child:root};
  }};
  state.clients.set(home,{...f.domain,rpc,at:0,revision:0,threads:[root]});
  await assert.rejects(f.client.registration(home,f.domain,child.id),{code:'daemon_thread_ended'});
  assert.equal(restart,false);assert.equal(state.registrations.size,0);
});

test('未变化 daemon 快照不写数据库；其他线程结束不误拒当前入站，结束墓碑阻止旧列表复活',async t=>{
  const f=await setup(t),a=thread('stable'),b=thread('ended');await f.client.applySnapshot(f.domain,[a,b]);
  let endOther=false;const rpc={closed:false,close(){this.closed=true;},request:async(_method:string,params:{threadId:string})=>{if(endOther&&params.threadId===a.id){endOther=false;await f.client.ended(f.store.find('codex',b.id)!);}return{thread:params.threadId===a.id?a:b};}};
  const connection={...f.domain,rpc,at:Date.now(),revision:0,threads:[a,b]};(f.client as any).clients.set(normalizedHome(f.domain.configHome),connection);
  const changes=()=>Number((f.store as any).db.prepare('SELECT total_changes() AS n').get().n),before=changes();
  for(let i=0;i<3;i++)await f.client.applySnapshot(connection,[a,b],connection.revision);
  assert.equal(changes(),before);
  endOther=true;assert.equal((await f.client.registration(f.domain.configHome,f.domain,a.id)).sessionId,a.id);
  f.client.prune(new Map(),f.store.endpoints());
  await f.client.applySnapshot(connection,[a,b],connection.revision);assert.equal(f.store.find('codex',b.id)?.state,'offline');assert.equal(f.store.bindings.current(f.store.find('codex',b.id)!.id),undefined);
  const ended=(f.client as unknown as {endedThreads:Map<string,unknown>}).endedThreads;
  assert.equal(ended.size,1);
  connection.procStart=differentGeneration(f.domain.procStart);
  f.client.prune(new Map(),[]);
  assert.equal(ended.size,0);
});

test('同一线程 ID 在独立 daemon home 中不能合并；历史和临时子线程不进入候选',async t=>{
  const f=await setup(t),root=thread('same');await f.client.applySnapshot(f.domain,[root,thread('ephemeral',{ephemeral:true}),thread('child',{parentThreadId:root.id}),thread('history',{source:'exec'})]);
  const first=f.store.find('codex',root.id)!,other={...f.domain,configHome:temporary(t)};
  await f.client.applySnapshot(other,[root]);const peers=f.store.peers().filter(peer=>peer.sessionId===root.id);
  assert.equal(peers.length,2);assert.notEqual(f.store.bindings.current(first.id)!.key,f.store.bindings.current(peers.find(peer=>peer.id!==first.id)!.id)!.key);
  assert.deepEqual(f.store.candidates('codex',root.cwd).filter(peer=>peer.sessionId!=='x').map(peer=>peer.sessionId),['same','same']);
});
