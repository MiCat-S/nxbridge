import test,{type TestContext} from 'node:test';
import assert from 'node:assert/strict';
import {mkdirSync,realpathSync,writeFileSync} from 'node:fs';
import path from 'node:path';
import {Client} from '@modelcontextprotocol/sdk/client/index.js';
import {InMemoryTransport} from '@modelcontextprotocol/sdk/inMemory.js';
import {ElicitRequestSchema} from '@modelcontextprotocol/sdk/types.js';
import {AgyForeground,AgyForegroundBindings} from '../broker/rooms/agy-foreground.js';
import {RoomFormation} from '../broker/rooms/formation.js';
import {AGY_TYPED_PROOF} from '../broker/rooms/agy-typed-formation.js';
import {Takeovers} from '../broker/recovery/takeover.js';
import {AgyRuntimeRecords} from '../hosts/agy/runtime-record.js';
import {AgyAdapter} from '../hosts/agy/adapter.js';
import {observedMemberFacts} from '../broker/rooms/member-facts.js';
import {currentUserMembership,observedUserOrigin} from '../broker/rooms/native-user.js';
import {agyProcessMode,type AgyProcessReader} from '../hosts/agy/foreground-process.js';
import {agyLaunch} from '../hosts/agy/launch.js';
import {preferredAgyImage} from '../hosts/agy/native-installation.js';
import {runAgyHook} from '../integration/hooks/agy-hook.js';
import {serveMcp} from '../integration/mcp/server.js';
import {BrokerSession} from '../ipc/ipc.js';
import {RpcClient} from '../ipc/rpc.js';
import {processIdentity,type ProcessIdentity} from '../process/process.js';
import {windowsTool} from '../shared/windows-tools.js';
import {Store} from '../storage/store.js';
import type {BridgeConfig} from '../types.js';
import {temporary} from './support/temporary.js';
import {fixture as brokerFixture} from './support/broker-fixture.js';
import {supportsAgyPromptTermination} from '../broker/rooms/agy-typed-prompts.js';
import {assertRegisteredToolSchemas} from './support/tool-schemas.js';
import {registration} from './support/registration.js';

const windows=process.platform==='win32';
const env={NXBRIDGE_AGY_GLOBAL_PLUGIN:'1'};
const denied={code:'agy_mcp_unverified'};


async function fixture(t:TestContext,shared?:Store){
  const home=temporary(t),store=shared??new Store(':memory:'),configHome=path.join(home,'.gemini','antigravity-cli');
  if(!shared)t.after(()=>store.close());
  const executable=path.join(home,windows?'agy.exe':'agy');
  writeFileSync(executable,'',{mode:0o755});
  const config={agyBinary:executable} as BridgeConfig;
  const host={image:executable,pid:process.pid+1,parentPid:0,startedAt:'host',name:'agy'};
  const shell={image:windows?windowsTool('cmd.exe'):'/bin/sh',pid:902,parentPid:host.pid,startedAt:'shell',name:windows?'cmd.exe':'sh'};
  const bridge={...await processIdentity(process.pid),image:process.execPath,parentPid:host.pid};
  const args={host:[executable],shell:windows?['cmd','/c','node','./bridge.cjs','agy-hook']:['sh','-c','node ./bridge.cjs agy-hook'],
    hook:['node','./bridge.cjs','agy-hook'],mcp:['node','./bridge.cjs','mcp','--host','agy']};
  const hookPid=901;
  const reader:AgyProcessReader={
    ancestors:async pid=>{
      const startedAt=windows?String(BigInt(Date.now()+11644473600000)*10000n):
        process.platform==='darwin'?new Date().toUTCString().slice(0,-4):'999999999999';
      return pid===hookPid?[{...bridge,pid,parentPid:shell.pid,startedAt},shell,host]:[bridge,host];
    },
    argv:async(row:ProcessIdentity)=>row.pid===host.pid?args.host:row.pid===shell.pid?args.shell:row.pid===hookPid?args.hook:args.mcp,
  };
  let holder:'alive'|'dead'|'unknown'='alive';
  const bindings=new AgyForegroundBindings(store,config,home,new Takeovers(store),()=>undefined,async()=>{},async()=>[holder]);
  const broker=()=>new AgyForeground(store,config,(input,deadline,_root,image)=>bindings.register(input,deadline,image),configHome,reader);
  const foreground=broker();
  const session=(id:string)=>{
    const artifacts=path.join(configHome,'brain',id),logs=path.join(artifacts,'.system_generated','logs');
    mkdirSync(logs,{recursive:true});
    const transcript=path.join(logs,'transcript.jsonl');
    writeFileSync(transcript,'');
    const hook={hook_pid:hookPid,conversation_id:id,cwd:home,transcript_path:transcript};
    const event=(event:string,extra:object={})=>({...hook,event,started_at:Date.now(),...extra});
    const pre=(initial_num_steps=17)=>event('PreInvocation',{invocation_num:1,initial_num_steps});
    const call={bridge_pid:bridge.pid,bridge_proc_start:bridge.startedAt,conversation_id:id,root_conversation_id:id,
      artifacts_dir:artifacts,progress_token:'trajectory:17',tool_name:'status',form_supported:true};
    const meta={'antigravity.google/conversation_id':id,'antigravity.google/root_conversation_id':id,
      'antigravity.google/artifacts_dir':artifacts,progressToken:call.progress_token};
    return{event,pre,call,meta,transcript};
  };
  return{store,home,host,args,session,reader,foreground,broker,bindings,config,
    previous:(state:typeof holder)=>{holder=state;}};
}

test('前台 Gemini 可使用另一份已发现的安装，未登记的同名程序和钩子自报不能改变选择',async t=>{
  const {host,config,home,foreground,session}=await fixture(t);
  const other=path.join(home,'另一个安装'),untrusted=path.join(home,'任意同名程序');
  for(const dir of [other,untrusted]){
    mkdirSync(dir);
    writeFileSync(path.join(dir,path.basename(host.image)),'',{mode:0o755});
  }
  delete config.agyBinary;
  config.agyEnv={PATH:[other,home].join(path.delimiter)};
  const local={HOME:home,USERPROFILE:home},first=agyLaunch(config);
  assert.equal(first.executable,realpathSync.native(path.join(other,path.basename(host.image))));
  const original=host.image,request=session('installed').event('SessionStart',{image:first.executable});
  host.image=path.join(untrusted,path.basename(original));
  await assert.rejects(foreground.hook(request),denied);
  assert.equal(preferredAgyImage(home,local),undefined);
  host.image=original;
  assert.ok(await foreground.hook(request));
  const preferred=preferredAgyImage(home,local);
  assert.equal(preferred,realpathSync.native(original));
  assert.equal(agyLaunch(config,home,preferred).executable,preferred);
});

test('Gemini 只在入房后持久化前台归属，原代次退出前不能抢占，禁用后不能恢复',async t=>{
  const {store,home,host,session,foreground,bindings,previous}=await fixture(t);
  const a=session('native'),start=()=>foreground.hook(a.event('SessionStart'));
  const first=await start();
  assert.ok(first);
  const {peer}=first,records=new AgyRuntimeRecords(home);
  bindings.record(peer,first.transcriptRoot);
  const room=store.rooms.create([peer.id,store.register(registration('codex','other')).id]);
  const scope={roomId:room.id,memberId:peer.id,membershipId:store.rooms.membership(room.id,peer.id)!.id};
  assert.equal(records.get(scope),undefined);
  bindings.record(peer);
  assert.equal(records.get(scope)?.ownerMode,'foreground');
  assert.equal(records.get(scope)?.executable,realpathSync.native(host.image));
  host.startedAt='reused';
  for(const state of ['alive','unknown'] as const){
    previous(state);
    await assert.rejects(start(),{code:'foreground_active'});
    assert.equal(store.endpoint(peer.id)?.epoch,first.endpoint.epoch);
  }
  previous('dead');
  const prior=store.bindings.current(peer.id)!;
  store.bindings.save({...prior,active:false});
  store.deactivate(peer.id);
  store.updatePeer(peer.id,{state:'offline'});
  const next=await start();
  assert.ok(next);
  assert.equal(next.peer.id,peer.id);
  assert.notEqual(next.actor.binding?.epoch,first.actor.binding?.epoch);
  bindings.record(next.peer,next.transcriptRoot);
  assert.equal(records.get(scope)?.process?.startedAt,'reused');
  store.updatePeer(peer.id,{enabled:false});
  await assert.rejects(start(),{code:'member_disabled'});
  await assert.rejects(foreground.hook(session('new').event('SessionStart')),{code:'member_disabled'});
});

test('Gemini 前台只允许指定宿主和原生钩子链，打印模式不提供交互界面',async t=>{
  const {host,args,session,foreground,store}=await fixture(t);
  const a=session('native');
  for(const flags of [['acp'],['--remote-agent=cloud'],['plugin','list']]){
    args.host=['agy',...flags];
    await assert.rejects(foreground.hook(a.event('SessionStart')),denied);
  }
  for(const flag of ['-p','--print','--prompt=工作'])assert.equal(agyProcessMode(['agy',flag]),'headless');
  assert.equal(agyProcessMode(['agy','--prompt-interactive','acp']),'interactive');
  assert.equal(agyProcessMode(['agy','--project','acp','--print','--remote-agent']),'headless');
  args.host=['agy','-p','工作'];
  args.hook.splice(1,0,'-e');
  await assert.rejects(foreground.hook(a.event('SessionStart')),denied);
  args.hook.splice(1,1);
  args.shell.push('extra');
  await assert.rejects(foreground.hook(a.event('SessionStart')),denied);
  args.shell.pop();
  const real=host.image;
  host.image=process.execPath;
  await assert.rejects(foreground.hook(a.event('SessionStart')),denied);
  host.image=real;
  const opened=await foreground.hook(a.event('SessionStart'));
  assert.ok(opened);
  assert.equal(observedMemberFacts(store,opened.peer).user_window,'unknown');
  assert.equal(opened.endpoint.nativeSession?.interactive,false);
  assert.equal(opened.endpoint.roomCapability,undefined);
  assert.deepEqual(store.candidateWindows('agy',opened.peer.cwd),[]);
  const room=store.rooms.create([opened.peer.id,store.register(registration('codex','other')).id]);
  assert.equal(observedUserOrigin(store,opened.peer.id,room.id),undefined);
});

test('Gemini 同窗口切换会话保留成员，拒绝旧代次、跨窗口、子代理和重复工具',async t=>{
  const {foreground,store,session,host,broker}=await fixture(t);
  const a=session('native'),b=session('second');
  await assert.rejects(foreground.hook(a.event('SessionStart',{transcript_path:b.transcript})),denied);
  await assert.rejects(foreground.hook(a.event('PreInvocation',{invocation_num:2})),denied);
  const first=await foreground.hook(a.event('SessionStart'));
  assert.ok(first);
  assert.equal(first.peer.owner,'user');
  assert.equal(observedMemberFacts(store,first.peer).user_window,'here');
  assert.equal((await foreground.hook(a.event('PreInvocation',{invocation_num:0})))?.endpoint.epoch,first.endpoint.epoch);
  await assert.rejects(foreground.mcp(a.call),denied);
  await foreground.hook(a.pre());
  await assert.rejects(foreground.mcp({...a.call,root_conversation_id:'parent'}),{code:'subagent_denied'});
  await assert.rejects(foreground.mcp({...a.call,progress_token:'trajectory:-1'}),{name:'ZodError'});
  for(const override of [{artifacts_dir:b.call.artifacts_dir},{progress_token:'trajectory:16'},{bridge_proc_start:'other'}])
    await assert.rejects(foreground.mcp({...a.call,...override}),denied);
  host.startedAt='reused';
  await assert.rejects(foreground.mcp(a.call),denied);
  host.startedAt='host';
  const verified=await foreground.mcp(a.call);
  assert.equal(verified.actor.binding?.epoch,first.endpoint.bindingEpoch);
  assert.equal(verified.actor.callId,'trajectory:17');
  assert.equal(store.endpoint(first.peer.id)?.mcpForm,false);
  await assert.rejects(foreground.mcp({...a.call,tool_name:'config'}),denied);
  await foreground.mcp({...a.call,progress_token:'trajectory:19'});
  await foreground.mcp({...a.call,progress_token:'trajectory:18'});
  await foreground.hook(a.pre());
  await assert.rejects(foreground.mcp(a.call),denied);
  await foreground.hook(a.pre(20));
  const next=await foreground.hook(b.event('PreInvocation',{invocation_num:0}));
  assert.ok(next);
  assert.equal(next.peer.id,first.peer.id);
  assert.notEqual(next.actor.binding?.epoch,first.actor.binding?.epoch);
  assert.equal(next.endpoint.nativeSession?.userSurface,undefined);
  await assert.rejects(foreground.hook(a.event('Stop')),denied);
  await assert.rejects(foreground.mcp({...a.call,progress_token:'trajectory:19'}),denied);
  const restarted=broker();
  await assert.rejects(restarted.mcp(b.call),{...denied,model_message:/Retry on your next step\. Nothing was sent/});
  await restarted.hook(b.pre());
  assert.equal((await restarted.mcp(b.call)).actor.memberId,first.peer.id);
  const resumed=await restarted.hook(a.event('PreInvocation',{invocation_num:0,initial_num_steps:17}));
  assert.notEqual(resumed?.actor.binding?.epoch,first.actor.binding?.epoch);
  await assert.rejects(restarted.mcp({...a.call,progress_token:'trajectory:19'}),denied);
});

test('Gemini 提问只关联本轮最新的明确用户输入，结束、续轮和切换不沿用',async t=>{
  const {foreground,store,session,broker}=await fixture(t),a=session('root'),b=session('other');
  const input={type:'USER_INPUT',source:'USER_EXPLICIT',status:'DONE',step_index:4,content:'选择成员'};
  const first=()=>a.event('PreInvocation',{invocation_num:0,initial_num_steps:5});
  writeFileSync(a.transcript,JSON.stringify(input)+'\n');
  const opened=await foreground.hook(first());
  assert.ok(opened);
  const room=store.rooms.create([opened.peer.id,store.register(registration('codex','companion')).id]);
  const origin=observedUserOrigin(store,opened.peer.id,room.id);
  assert.ok(origin);
  assert.equal(opened.actor.turnId,'user:4');
  assert.deepEqual(opened.explicitInput,{step:4,text:'选择成员',markers:[]});
  foreground.observedTasks(opened.peer,'step:3',['old']);
  foreground.observedTasks(opened.peer,'step:6',['current']);
  assert.deepEqual(foreground.currentTasks(opened.peer,opened.actor),['current']);
  await foreground.hook(a.pre());
  assert.equal((await foreground.mcp(a.call)).actor.turnId,opened.actor.turnId);
  await foreground.hook(a.event('Stop'));
  await assert.rejects(foreground.mcp({...a.call,progress_token:'trajectory:18'}),denied);
  assert.deepEqual(foreground.currentTasks(opened.peer,opened.actor),[]);
  assert.equal((await foreground.hook(first()))?.actor.turnId,undefined);
  const restarted=broker();
  assert.equal((await restarted.hook(first()))?.explicitInput,undefined);
  const system={...input,type:'SYSTEM_MESSAGE',step_index:5,source:'SYSTEM'};
  writeFileSync(a.transcript,JSON.stringify(input)+'\n'+JSON.stringify(system)+'\n');
  assert.equal((await restarted.hook(a.event('PreInvocation',{invocation_num:0,initial_num_steps:6})))?.actor.turnId,undefined);
  await restarted.hook(a.pre(18));
  assert.equal((await restarted.mcp({...a.call,progress_token:'trajectory:18'})).actor.turnId,undefined);
  await restarted.hook(b.event('SessionStart'));
  assert.equal(currentUserMembership(store,origin,room.id),undefined);
});

test('Gemini 全局插件在 ACP 静默，在前台经钩子关联步骤且只开放成员工具',async t=>{
  const {home,reader,foreground,args,session}=await fixture(t),a=session('root');
  const connection=new BrokerSession(home),rpc=new RpcClient(()=>{},()=>{});
  const calls:string[]=[];
  const plan={status:'pending',plan_id:'plan',version:1,slots:[{host:'codex',slot_id:'target',mode:'choose',
    candidates:[{key:'chosen',kind:'attach',facts:{name:'已开窗口'}}]}]};
  t.mock.method(connection,'connect',async()=>{calls.push('connect');return rpc;});
  t.mock.method(connection,'request',async(method:string,params:any)=>{
    calls.push(method);
    if(method==='agy.foreground.mcp')return foreground.mcp(params);
    if(method==='ping')return{capabilities:{room:true,formation:1}};
    if(method==='room.formation.prepare')return plan;
    if(method==='agy.foreground.formation'){
      assert.deepEqual(Object.keys(params).sort(),['actor','plan_id','version']);
      return{status:'typed_pending'};
    }
    return{};
  });
  const connect=async(env:NodeJS.ProcessEnv,form=false)=>{
    const [clientTransport,transport]=InMemoryTransport.createLinkedPair();
    const server=await serveMcp('agy',{connection,transport,agyPlugin:{env,reader}});
    const client=new Client({name:'fixture',version:'1'},{capabilities:form?{elicitation:{form:{}}}:{}});
    if(form)client.setRequestHandler(ElicitRequestSchema,()=>({action:'accept',content:{target:'chosen'}}));
    t.after(async()=>{await client.close();await server.close();rpc.close();});
    await client.connect(clientTransport);
    return client;
  };
  const inline={...env,NXBRIDGE_AGY_ACP_INLINE:'1'};
  const ancestry=t.mock.method(reader,'ancestors');
  args.host=['agy','acp','--add-dir',home];
  const empty=await connect(inline);
  assert.deepEqual((await empty.listTools()).tools,[]);
  const raw={hookEventName:'SessionStart',cwd:home,conversationId:'root',transcriptPath:a.transcript};
  const options={env,pid:901,reader,call:async(method:string,params:unknown)=>{
    calls.push(method);await foreground.hook(params);
    return{inject_text:'正文',continue_reason:'待取消息'};
  }};
  assert.equal(await runAgyHook(JSON.stringify(raw),{...options,env:inline}),'{}');
  assert.equal(ancestry.mock.callCount(),0);
  ancestry.mock.restore();
  assert.equal(calls.length,0);
  args.host=['agy','--conversation','root'];
  const client=await connect(env),tools=(await client.listTools()).tools;
  assert.deepEqual(tools.map(tool=>tool.name).sort(),['answer_question','ask','checkpoint','choose_partner','config','partner_profile',
    'read_messages','receive_messages','recover_partner','resolve_native_request','send_message','set_enabled','status']);
  assertRegisteredToolSchemas(tools,'Gemini 前台',true);
  assert.doesNotMatch(JSON.stringify(tools),/"type":\[/);
  const hook=(extra:object)=>runAgyHook(JSON.stringify({...raw,...extra}),{...options,startedAt:Date.now()});
  assert.deepEqual(JSON.parse(await hook({})),{injectSteps:[{systemMessage:{systemMessage:'正文'}}]});
  const invoke=(name:string,step:number)=>client.callTool({name,arguments:{},_meta:{...a.meta,progressToken:'trajectory:'+step}});
  assert.equal(client.getServerVersion()?.name,'nxbridge_window');
  assert.equal((await invoke('status',17)).isError,true);
  await hook({hookEventName:'PreInvocation',invocationNum:0,initialNumSteps:17});
  assert.notEqual((await invoke('status',17)).isError,true);
  const result=await invoke('choose_partner',18);
  assert.notEqual(result.isError,true);
  assert.match(JSON.stringify(result),/typed_pending/);
  assert.doesNotMatch(JSON.stringify(result),/room form --member/);
  assert.equal((await invoke('select_partner',19)).isError,true);
  assert.equal(calls.some(method=>method.startsWith('pair.')),false);
  assert.equal(calls.includes('room.formation.commit'),false);
  const interactive=await connect(env,true);
  const accepted=await interactive.callTool({name:'choose_partner',arguments:{},_meta:{...a.meta,progressToken:'trajectory:20'}});
  assert.match(JSON.stringify(accepted),/typed_pending/);
  assert.equal(calls.filter(method=>method==='agy.foreground.formation').length,2);
  assert.equal(calls.some(method=>['room.formation.form','room.formation.commit'].includes(method)),false);
  assert.deepEqual(JSON.parse(await hook({hookEventName:'Stop',terminationReason:'NO_TOOL_CALL'})),{decision:'continue',reason:'待取消息'});
});

test('Gemini 同时发送确认和终止须有本平台交互窗口的版本实测，不能从 ACP 或新版推断',()=>{
  const verified=new Set(['1.5.28','1.5.29','1.5.29-rc','未知'].map(version=>process.platform+':'+version));
  assert.equal(supportsAgyPromptTermination('1.5.29',verified),true);
  for(const version of ['1.5.28','1.5.29-rc','未知','agy version 1.5.30','2.0.0'])
    assert.equal(supportsAgyPromptTermination(version,verified),false);
});

async function typedFixture(t:TestContext,version='1.5.29'){
  const {store,broker,x}=brokerFixture(t,{agyRooms:true});
  const {foreground,session}=await fixture(t,store),a=session('typed');
  broker.adapters.agy=new AgyAdapter(broker.home,{},async()=>{throw Error('夹具不启动真实模型');});
  broker.installRoomSupport();
  const ports=broker as any;
  ports.agyForeground=foreground;
  t.mock.method(ports.agyPrompts,'inspect',async()=>({state:'available',version,executable:'agy'}));
  const hook=(step:number,invocation_num=0)=>broker.dispatch('agy.foreground.hook',
    a.event('PreInvocation',{invocation_num,initial_num_steps:step+1})) as Promise<any>;
  const user=(step_index:number,content:string,marker?:string)=>{
    const rows=marker?[{type:'SYSTEM_MESSAGE',source:'SYSTEM_SDK',status:'DONE',step_index:step_index-1,content:marker}]:[];
    rows.push({type:'USER_INPUT',source:'USER_EXPLICIT',status:'DONE',step_index,content});
    writeFileSync(a.transcript,rows.map(row=>JSON.stringify(row)).join('\n')+'\n');
    return hook(step_index);
  };
  const start=await foreground.hook(a.event('SessionStart'));
  assert.ok(start);
  store.rooms.create([start.peer.id,x.id]);
  await user(1,'继续');
  const traffic=(broker.status() as any).capabilities.brokerTraffic;
  assert.deepEqual(traffic.members,[{peerId:start.peer.id,counts:{hook:1}}]);
  const ask=async(step:number,extra:object[]=[])=>{
    const {actor}=await foreground.mcp({...a.call,progress_token:'trajectory:'+step,tool_name:'ask'});
    const receipt=await broker.dispatch('question.user',{actor,version:1,form_supported:false,questions:[
      {id:'pick',header:'选择',question:'[链接](https://example.org)',options:[{label:'甲'},{label:'乙'}]},...extra]}) as any;
    assert.equal(receipt.status,'awaiting_user');
    assert.equal(receipt.inline_form,undefined);
    const saved=()=>store.question(receipt.request_id);
    return{saved,actor};
  };
  return{user,ask,hook,broker,ports,session,foreground,store,start,a};
}

test('Gemini 房间只接受当次明确输入补额，同一步重放、续轮和启动事件不补额',async t=>{
  const {broker,store,start,hook,user,a}=await typedFixture(t),budget=broker.turnEnds.roomBudget;
  const room=store.cooperationFor(start.peer.id)!.id,first=budget.humanInputAt(room);
  assert.ok(first);
  await hook(1);await hook(2,1);
  await broker.dispatch('agy.foreground.hook',a.event('SessionStart'));
  assert.equal(budget.humanInputAt(room),first);
  await user(3,'新的任务');
  assert.ok(budget.humanInputAt(room)!>first);
});

test('Gemini 组队经主窗口排队、用户输入核验和真实租约提交，重复调用不重新展示',async t=>{
  const {user,hook,broker,ports,foreground,store,start,a}=await typedFixture(t);
  const formation=new RoomFormation(store,{
    policies:()=>[{host:'claude',installed:true,enabled:true,canAttach:false,canCreate:true,canAutoCreate:false}],
    observe:async()=>({complete:true,candidates:[]}),supportsRoom:()=>true,rulesAdopted:()=>true,
    authorizeNative:(_actor,proof)=>assert.equal(proof,AGY_TYPED_PROOF),
    withRosterChange:async(_ids,work)=>work(),reserve:()=>{},acceptDraft:()=>assert.fail(),committed:()=>{},
  });
  ports.agyPrompts.formation=formation;
  const identity=await foreground.mcp({...a.call,progress_token:'trajectory:2',tool_name:'choose_partner'});
  const actor={...identity.actor,formationCapability:2 as const};
  const {plan_id,version}=await formation.prepare(actor,{mode:'grow'});
  const request={actor,plan_id,version};
  const open=()=>broker.dispatch('agy.foreground.formation',request);
  await assert.rejects(broker.dispatch('agy.foreground.formation',{...request,selections:{claude:'1'}}));
  assert.deepEqual(await open(),{status:'typed_pending'});
  const {typed}=await hook(1,1);
  assert.match(typed.markdown,/选择要加入房间的会话/);
  await open();
  assert.equal((await hook(1,2)).typed,undefined);
  assert.equal((await user(4,'1')).typed,undefined);
  assert.equal(formation.inspect(actor,plan_id).status,'pending');
  const prefix=/nxbridge [a-z]{4} /.exec(typed.markdown)![0];
  const queueKey='agyTypedPrompts:'+start.peer.id;
  store.setSetting(queueKey,{...store.setting<object>(queueKey),terminate:true});
  await formation.refresh(actor,{plan_id,version});
  const refreshed=await user(5,prefix+'1');
  assert.ok(!refreshed.typed.terminate);
  assert.match(refreshed.typed.marker,/Already handled/);
  assert.match(refreshed.typed.markdown,/之前的选项已过期/);
  assert.equal(formation.inspect(actor,plan_id).status,'pending');
  const updated=/nxbridge [a-z]{4} /.exec(refreshed.typed.markdown)![0];
  assert.notEqual(updated,prefix);
  const reply=await user(7,updated+'1');
  assert.ok(!reply.typed.terminate);
  assert.match(reply.typed.marker,/Already handled/);
  assert.match(reply.typed.markdown,/开始组队/);
  assert.equal(formation.inspect(actor,plan_id).status,'committed');
  assert.equal(store.rooms.members(store.rooms.roomFor(start.peer.id)!.id).length,3);
});

test('Gemini 打字答题须有展示回执，普通对话和重放不能提交，提交后通知原提问窗口',async t=>{
  const {ask,user,hook,broker,foreground,a}=await typedFixture(t);
  const {saved,actor}=await ask(2);
  const {typed}=await hook(1,1);
  assert.match(typed.markdown,/回复选项编号/);
  assert.ok(!typed.markdown.includes('[链接]('));
  assert.equal((await hook(1,2)).typed,undefined);
  await assert.rejects(broker.dispatch('question.user.submit',{actor,request_id:saved().id,lease:saved().formLease,
    action:'accept',content:{pick:'甲'}}),{code:'obsolete_form'});
  const result=await user(5,'2',typed.marker);
  assert.ok(!result.typed.terminate);
  assert.match(result.typed.marker,/receive_messages/);
  assert.deepEqual(saved().answers,{pick:{answers:['乙']}});
  const pickup=await foreground.mcp({...a.call,progress_token:'trajectory:6',tool_name:'receive_messages'});
  const received=await broker.dispatch('receive',{...pickup.actor,result_format:'mcp'}) as any;
  const notice=received.notices?.find((item:{notice_id:string})=>item.notice_id==='question-result:'+saved().id);
  assert.ok(notice);
  const message=JSON.parse(notice.message);
  assert.equal(message.questions[0].question,saved().items[0]!.question);
  assert.deepEqual(message.answers,saved().answers);
  assert.equal((await hook(5)).typed,undefined);
});

test('Gemini 重提只在下一次本人输入展示，并保留原提问时间',async t=>{
  const {ask,user,hook,store,broker,foreground,a}=await typedFixture(t);
  const old=(await ask(2)).saved();
  store.saveQuestion({...old,expiresAt:Date.now()-1});
  await user(4,'继续');
  assert.ok(store.question(old.id).returnedAt);
  const {actor}=await foreground.mcp({...a.call,progress_token:'trajectory:5',tool_name:'ask'});
  const next=await broker.dispatch('question.user',{actor,version:2,replaces_request_id:old.id,form_supported:false,
    questions:[{id:'pick',header:'选择',question:'现在选哪一个？',options:[{label:'甲'},{label:'乙'}]}]}) as any;
  assert.equal((await hook(4,1)).typed,undefined);
  assert.equal((await hook(4,2)).typed,undefined);
  const {typed}=await user(7,'继续');
  assert.match(typed.markdown,/问过你/);
  assert.match(typed.markdown,/现在选哪一个/);
  await user(9,'2',typed.marker);
  assert.deepEqual(store.question(next.request_id).answers,{pick:{answers:['乙']}});
});

test('Gemini 取消问题后同轮可收取结果，下一题可直接回复编号',async t=>{
  const {ask,user,hook}=await typedFixture(t);
  const first=await ask(2);
  const cancelled=await user(4,'取消',(await hook(1,1)).typed.marker);
  assert.ok(!cancelled.typed.terminate);
  assert.match(cancelled.typed.marker,/receive_messages/);
  assert.equal(first.saved().status,'cancelled');
  const next=await ask(5);
  const {typed}=await hook(4,1);
  assert.match(typed.markdown,/回复选项编号/);
  await user(7,'1',typed.marker);
  assert.deepEqual(next.saved().answers,{pick:{answers:['甲']}});
});

test('Gemini 多题和自填按代码回答，旧版本不停轮，用户轮次缺失时不猜测裸编号',async t=>{
  const {ask,user,hook}=await typedFixture(t,'1.5.28');
  const {saved}=await ask(2,[{id:'free',header:'说明',question:'说明原因',isOther:true,options:[{label:'甲'},{label:'乙'}]}]);
  const {typed}=await hook(1,1);
  const prefix=/nxbridge [a-z]{4} /.exec(typed.markdown)![0];
  assert.equal((await user(6,'2，1')).typed,undefined);
  assert.equal((await user(7,'先继续讨论')).typed,undefined);
  assert.match((await user(8,prefix+'2')).typed.markdown,/没能识别/);
  assert.equal(saved().status,'awaiting_user');
  const reply=await user(9,prefix+'2；自填内容');
  assert.ok(!reply.typed.terminate);
  assert.match(reply.typed.marker,/receive_messages/);
  assert.deepEqual(saved().answers,{pick:{answers:['乙']},free:{answers:['自填内容']}});
});

test('Gemini 并发题目逐项结算，取消不影响同批其他问题，换窗口后原代码无效',async t=>{
  const {ask,user,hook,session,foreground}=await typedFixture(t);
  const first=await ask(2),second=await ask(3);
  const {typed}=await hook(1,1);
  const codes=[...typed.markdown.matchAll(/请回复：(nxbridge [a-z]{4} )你的答案/g)].map(match=>match[1]!);
  assert.equal(codes.length,2);
  assert.equal((await user(6,'取消',typed.marker)).typed,undefined);
  assert.match((await user(7,codes[0]+'取消')).typed.markdown,/已取消/);
  assert.equal(first.saved().status,'cancelled');
  assert.equal(second.saved().status,'awaiting_user');
  await foreground.hook(session('another').event('SessionStart'));
  assert.equal((await user(8,codes[1]+'2')).typed,undefined);
  assert.equal(second.saved().answers,undefined);
});
