import test,{type TestContext} from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {setImmediate as yieldToIo} from 'node:timers/promises';
import {writeFileSync,appendFileSync} from 'node:fs';
import {CodexAdapter} from '../hosts/codex/adapter.js';
import {CodexNativeRpc} from '../hosts/codex/codex-native-rpc.js';
import {codexRecycleRuntimeGeneration} from '../hosts/codex/codex-recycle.js';
import {codexRestartPending,prepareRestartProfile} from '../hosts/codex/codex-restart-profile.js';
import {readSessionProfile} from '../hosts/codex/codex-session-profile.js';
import {runtimeFor,saveManagedRuntime} from '../hosts/managed-runtimes.js';
import {managedMarker} from '../install/installation.js';
import {DEFAULT_CONFIG} from '../config/defaults.js';
import {Broker,type Adapters} from '../broker/coordinator.js';
import {Store} from '../storage/store.js';
import {FakeAdapter} from './support/fake-adapter.js';
import {temporary} from './support/temporary.js';
import {registration} from './support/registration.js';
import {lifecycle} from './support/broker-fixture.js';

const row=(type:string,payload:unknown)=>JSON.stringify({type,payload})+'\n';

async function fixture(t:TestContext,kind:'warm'|'cold'|'recycle',event:'before'|'after'|'busy'|'none',named=false,brokered=false){
  const home=temporary(t),store=new Store(':memory:'),adapter=new CodexAdapter(DEFAULT_CONFIG,home);
  const broker=brokered?new Broker(store,DEFAULT_CONFIG,{codex:adapter,claude:new FakeAdapter()} as unknown as Adapters,home):undefined;
  t.after(async()=>{await broker?.stop();adapter.close();store.close();});
  const id='resume-order',file=path.join(home,'history.jsonl');
  const name='preserved_fixture',sandbox=named?{type:'managed',file_system:{type:'restricted',entries:[{path:{type:'special',value:{kind:'root'}},access:'read'}]},network:'restricted'}:{type:'disabled'};
  const settings={cwd:home,runtime_workspace_roots:[home],model:'model-a',model_provider:'fixture',reasoning_effort:'high',service_tier:'priority',
    approval_policy:'never',approvals_reviewer:'user',permission_profile:sandbox,...(named?{active_permission_profile:{id:name}}:{})};
  const applied=()=>row('event_msg',{type:'thread_settings_applied',thread_id:id,thread_settings:settings});
  writeFileSync(file,row('session_meta',{id})+applied(),'utf8');
  const profile=await readSessionProfile(file,id),registered=store.register(registration('codex',id,{cwd:home}));
  if(brokered){const partner=store.register(registration('claude','resume-order-partner'));store.pair(partner.id,registered.id);}
  store.updatePeer(registered.id,{owner:'nxbridge',state:'ready'});
  const peer=store.peer(registered.id),endpoint=store.endpoint(peer.id)!,runtimeId=randomUUID();
  Object.assign(endpoint,{runtimeId,pid:process.pid,procStart:'fixture-native',configHome:home,nativeSession:{transcriptPath:file}});store.saveEndpoint(endpoint);
  const runtime={id:runtimeId,peerId:peer.id,sessionId:id,configHome:home,owner:managedMarker(home),kind:'owned' as const,state:'ready' as const,
    pid:process.pid,procStart:'fixture-native',endpoint:endpoint.address,createdAt:Date.now(),
    ...(kind==='recycle'?{sessionVerification:{sessionId:id,profile,restartSourceId:'original-source'}}:{})};
  saveManagedRuntime(home,runtime);
  const calls:string[]=[],resumes:unknown[]=[];
  const rpc=new CodexNativeRpc(message=>{
    calls.push(message.method!);
    if(message.method==='thread/resume')resumes.push(message.params);
    if(message.method==='thread/settings/update')appendFileSync(file,applied(),'utf8');
    const result=message.method==='thread/loaded/list'?{data:kind==='warm'?[id]:[]}:message.method==='thread/turns/list'?
      {data:[{id:'active-turn',status:event==='busy'?'inProgress':'completed'}]}:message.method==='thread/resume'?
      {thread:{id,path:file,cwd:home,status:{type:'idle'}},cwd:home,runtimeWorkspaceRoots:[home],model:settings.model,modelProvider:settings.model_provider,
        reasoningEffort:'high',serviceTier:'priority',approvalPolicy:'never',approvalsReviewer:'user',
        ...(named?{sandbox:{type:'readOnly',networkAccess:false},activePermissionProfile:{id:name}}:{sandbox:{type:'dangerFullAccess'}})}:{};
    queueMicrotask(()=>{
      if(message.method==='thread/resume'&&event==='before')unload();
      rpc.receive({id:message.id,result});
      if(message.method==='thread/resume'&&event==='after')unload();
      if(message.method==='thread/resume'&&event==='busy')rpc.receive({method:'turn/started',params:{threadId:id}});
    });
  },()=>{},endpoint.address);
  adapter.connect=async()=>rpc;
  (adapter as any).installPool(endpoint.address,rpc,runtime);
  if(!brokered)adapter.bindOwnedRoutes(memberId=>memberId===peer.id?{peer,endpoint}:undefined);
  t.mock.method(adapter as any,'verifyColdResumeRuntime',async()=>{});
  const unload=()=>rpc.receive({method:'thread/unloaded',params:{threadId:id}});
  const fresh=codexRecycleRuntimeGeneration(runtime);
  const source={sourceId:'original-source',sessionId:id,file,settingsKey:'fixture'};
  return {home,id,file,settings,store,adapter,broker,peer,endpoint,rpc,calls,resumes,unload,fresh,source,profile,runtime};
}

function archive(f:Awaited<ReturnType<typeof fixture>>,inline:boolean){
  const source={...f.runtime,id:randomUUID(),pid:2147483647,procStart:'1'};
  const profile={...f.profile,live:{model:'model-a',reasoningEffort:'high',serviceTier:'priority'}};
  prepareRestartProfile(f.home,source,profile)();
  if(inline)saveManagedRuntime(f.home,{...f.runtime,sessionVerification:{sessionId:f.id,profile,restartSourceId:source.id}});
  return source.id;
}

const maintenance={purpose:'maintenance' as const,authorize:async()=>()=>{}};
const repair={purpose:'repair' as const,authorize:async()=>()=>{}};

function barrier(){
  let open!:()=>void;
  return {wait:new Promise<void>(resolve=>{open=resolve;}),open};
}

for(const mode of ['cold','maintenance','takeover'] as const)
test('停派前已经开始核验的订阅不能跨暂停代次发送或占用恢复次数：'+mode,async t=>{
  const f=await fixture(t,mode==='cold'?'cold':'warm','none'),entered=barrier(),proceed=barrier();
  const wait=async()=>{entered.open();await proceed.wait;};
  const failed=t.mock.fn();
  f.adapter.on('sessionVerificationFailed',failed);
  const attaching=f.adapter.attach(f.peer,f.endpoint,mode==='cold'?
    {readInterruptedHistory:async()=>{await wait();return undefined;}}:
    {subscribeLoaded:{purpose:mode,authorize:async()=>{await wait();return ()=>{};}}});
  await entered.wait;
  const pause=f.adapter.pauseHandoff();assert.equal(pause.pending(),false);
  if(mode!=='maintenance')pause.resume();
  proceed.open();
  await assert.rejects(attaching,{code:'handoff_retry'});
  pause.resume();
  const runtime=runtimeFor(f.home,{id:f.runtime.id})!.value;
  assert.equal(runtime.coldResumeUnconfirmed,undefined);
  assert.equal(runtime.subscriptionRepair,undefined);
  assert.equal(failed.mock.callCount(),0);
  assert.equal(f.resumes.length,0);
});

test('普通恢复附带迟到回调也不能冒用持久修复预约，停派时不得发送',async t=>{
  const f=await fixture(t,'warm','none');
  (f.adapter as any).ownedRoutes.subscribed({peer:f.peer,endpoint:f.endpoint},f.rpc);
  const pause=f.adapter.pauseHandoff();
  await assert.rejects(f.rpc.request('thread/resume',{threadId:f.id},{mutation:true,onLateSuccess:()=>{}}),
    {code:'handoff_retry',phase:'prepare',uncertain:false});
  assert.equal(pause.pending(),false);
  assert.equal(f.resumes.length,0);
  pause.resume();
});

for(const mode of ['warm','cold'] as const)
test('已发出的恢复需先结算，冷恢复的设置等撤销停派后只写一次：'+mode,async t=>{
  const f=await fixture(t,mode,'none'),entered=barrier(),proceed=barrier(),receive=f.rpc.receive.bind(f.rpc);
  t.mock.method(f.rpc,'receive',(message:Parameters<typeof receive>[0])=>{
    if(message.result?.thread){entered.open();void proceed.wait.then(()=>receive(message));return;}
    receive(message);
  });
  const attaching=f.adapter.attach(f.peer,f.endpoint,mode==='warm'?{subscribeLoaded:maintenance}:undefined);
  await entered.wait;
  const pause=f.adapter.pauseHandoff();
  assert.equal(pause.pending(),true);
  proceed.open();await yieldToIo();
  assert.equal(f.calls.includes('thread/settings/update'),false);
  if(mode==='cold')assert.equal(pause.pending(),true);
  pause.resume();await attaching;
  assert.equal(pause.pending(),false);
  assert.equal(f.resumes.length,1);
  assert.equal(f.calls.filter(method=>method==='thread/settings/update').length,mode==='warm'?0:1);
  assert.equal(f.adapter.hasSubscription(f.peer,f.endpoint),true);
  assert.equal(runtimeFor(f.home,{id:f.runtime.id})?.value.coldResumeUnconfirmed,undefined);
});

for(const phase of ['准备','设置','回读'] as const)
test('模型切换交接按实际写入区分待应用和待查证，慢读取不占用全局排空：'+phase,async t=>{
  const f=await fixture(t,'warm','none'),entered=barrier(),proceed=barrier();
  const request=f.rpc.request.bind(f.rpc),receive=f.rpc.receive.bind(f.rpc);
  (f.adapter as any).ownedRoutes.subscribed({peer:f.peer,endpoint:f.endpoint},f.rpc);
  let reads=0;
  t.mock.method(f.rpc,'request',async(method:string,params?:unknown,options?:Parameters<typeof request>[2])=>{
    if(method!=='thread/read')return request(method,params,options);
    reads++;
    if(phase==='准备'&&reads===1||phase==='回读'&&reads===2){entered.open();await proceed.wait;}
    return {thread:{id:f.id,status:{type:'idle'},model:reads===1?'model-a':'model-b'}};
  });
  if(phase==='设置')t.mock.method(f.rpc,'receive',(message:Parameters<typeof receive>[0])=>{
    entered.open();void proceed.wait.then(()=>receive(message));
  });
  const setting=f.adapter.setProfile(f.peer,f.endpoint,{model:'model-b'},()=>{});
  await entered.wait;
  const pause=f.adapter.pauseHandoff();
  assert.equal(pause.pending(),phase==='设置');
  if(phase==='准备')await assert.rejects(setting,{code:'session_busy',phase:'prepare',uncertain:false});
  if(phase==='回读')await assert.rejects(setting,{phase:'enqueue',uncertain:true});
  pause.resume();proceed.open();
  if(phase==='设置')assert.equal((await setting).model,'model-b');
  await yieldToIo();
  assert.equal(pause.pending(),false);
  assert.equal(f.calls.filter(method=>method==='thread/settings/update').length,phase==='准备'?0:1);
});

for(const reason of ['shared','interactive','idle','changed','unconfirmed','exhausted'] as const)
test('订阅接回不向不符合条件的会话发送请求：'+reason,async t=>{
  const f=await fixture(t,'warm',reason==='idle'?'none':'busy');
  const {runtime,adapter,peer,endpoint}=f;
  if(reason==='interactive')endpoint.nativeSession={...endpoint.nativeSession,interactive:true};
  const pending=reason==='unconfirmed'||reason==='exhausted';
  const broker=await (adapter as any).currentBrokerIdentity();
  saveManagedRuntime(f.home,{...runtime,dedicated:reason!=='shared',subscriptionRepair:pending?{
    sessionId:f.id,pid:runtime.pid,procStart:runtime.procStart,attempts:reason==='exhausted'?3:1,turnId:'active-turn',
    submittedAt:Date.now()-60000,requestId:randomUUID(),broker,outcome:reason==='exhausted'?'closed':'pending',
  }:undefined});
  const request=f.rpc.request.bind(f.rpc);
  let checks=0;
  if(reason==='changed')t.mock.method(f.rpc,'request',async(method:string,params?:unknown,options?:Parameters<typeof request>[2])=>{
    if(method==='thread/turns/list'&&++checks===2)return {data:[{id:'active-turn',status:'completed'}]};
    return request(method,params,options);
  });
  await assert.rejects(adapter.attach(peer,endpoint,{subscribeLoaded:repair}),{code:'owned_subscription_waiting'});
  assert.equal(f.resumes.length,0);
  assert.equal(adapter.hasSubscription(peer,endpoint),false);
});

for(const response of ['rejected','unknown','unload','stale','malformed','policy','binding'] as const)
test('订阅超时后按原请求结算，重新核验后才能接回：'+response,async t=>{
  const f=await fixture(t,'warm','busy');
  const {home,runtime,adapter,peer,endpoint,rpc}=f;
  saveManagedRuntime(home,{...runtime,dedicated:true});
  const request=rpc.request.bind(rpc),receive=rpc.receive.bind(rpc);
  let delayed:Parameters<typeof receive>[0]|undefined;
  t.mock.method(rpc,'receive',(frame:Parameters<typeof receive>[0])=>{
    if(frame.result?.thread&&!delayed){delayed=frame;return;}
    receive(frame);
  });
  t.mock.method(rpc,'request',(method:string,params?:unknown,options?:Parameters<typeof request>[2])=>
    request(method,params,method==='thread/resume'&&!delayed?{...options,timeout:5}:options));
  const attach=()=>adapter.attach(peer,endpoint,{subscribeLoaded:repair});
  const current=()=>runtimeFor(home,{id:runtime.id})!.value;
  await assert.rejects(attach(),{code:'owned_subscription_waiting',recycleEvidence:'busy_unleased',uncertain:true});
  assert.ok(delayed);
  assert.equal(rpc.canCloseRepair(f.id),true);
  const concurrent=rpc.request('thread/loaded/list');
  assert.equal(rpc.canCloseRepair(f.id),false);
  await concurrent;
  assert.equal(current().subscriptionRepair?.outcome,'pending');
  if(response==='rejected'||response==='unknown'){
    receive({id:delayed.id,error:{code:response==='unknown'?123456:-32602,message:'fixture'}});
  }else{
    if(response==='unload')f.unload();
    if(response==='policy')delayed.result.approvalPolicy='on-request';
    receive(response==='malformed'?{id:delayed.id,result:{}}:delayed);
    if(response==='stale')f.unload();
    if(response==='binding')endpoint.bindingEpoch=randomUUID();
  }
  assert.equal(rpc.canCloseRepair(f.id),false);
  await assert.rejects(attach(),{code:response==='malformed'?'session_changed':response==='policy'?'policy_verification_failed':'owned_subscription_waiting'});
  assert.equal(f.resumes.length,1);
  assert.equal(adapter.hasSubscription(peer,endpoint),false);
  const confirmed=current();
  const outcome=response==='rejected'?'rejected':['unknown','malformed','policy'].includes(response)?'uncertain':'superseded';
  assert.equal(confirmed.subscriptionRepair?.outcome,outcome);
  confirmed.subscriptionRepair!.submittedAt-=60000;
  saveManagedRuntime(home,confirmed);
  await attach();
  assert.equal(f.resumes.length,2);
  assert.ok(adapter.hasSubscription(peer,endpoint));
  assert.equal(current().subscriptionRepair,undefined);
});

for(const loaded of [false,true])test('启动接回已加载的原会话，已卸载则等实际来信才恢复 '+loaded,async t=>{
  const f=await fixture(t,loaded?'warm':'cold',loaded?'busy':'none',false,true);
  const broker=f.broker!,route=broker as any,member=lifecycle(broker),id=f.peer.id;
  const failed=t.mock.fn(),host=new FakeAdapter();
  f.adapter.on('sessionVerificationFailed',failed);

  Object.assign(f.adapter,{probe:host.probe.bind(host),injectionState:host.injectionState.bind(host),
    inject:host.inject.bind(host),continueInjected:host.continueInjected.bind(host)});
  saveManagedRuntime(f.home,{...f.runtime,dedicated:true});
  if(loaded)f.store.updatePeer(id,{state:'busy'});
  await route.restoreOwnedCodexRoutes(undefined,'startup');
  assert.ok(f.calls.includes('thread/loaded/list'));
  assert.equal(f.adapter.hasSubscription(f.store.peer(id),f.store.endpoint(id)!),loaded);
  assert.equal(f.resumes.length,Number(loaded));assert.equal(f.calls.includes('thread/settings/update'),false);
  assert.equal(failed.mock.callCount(),0);assert.equal(member.retryPending(id),false);
  if(loaded)return;
  await member.schedulePairedRecovery(id,false);
  await route.checkCodexIdentities();await route.runtimeHealth.waitForIdle();
  assert.equal(f.resumes.length,0);
  const pair=f.store.pairFor(id)!,sender=f.store.peer(pair.claude);
  route.scheduling=true;
  const {message_id}=route.acceptMessage(sender,pair,{actor:{host:'claude',sessionId:sender.sessionId,callId:'arrival'},message:'来信唤醒'},true);
  await route.runtimeHealth.waitForIdle();
  assert.equal(f.resumes.length,1);assert.equal(failed.mock.callCount(),0);
  assert.equal(f.store.message(message_id).state,'contextObserved');assert.equal(host.delivered.length,1);
});

for(const state of ['仍在运行','已卸载','已换代'] as const)test('启动订阅核验暂时失败，无新信也按原路由的退避复查：'+state,async t=>{
  const loaded=state!=='已卸载';
  const f=await fixture(t,loaded?'warm':'cold',loaded?'busy':'none',false,true);
  const route=f.broker as any,member=lifecycle(f.broker!),id=f.peer.id;
  saveManagedRuntime(f.home,{...f.runtime,dedicated:true});
  const request=f.rpc.request.bind(f.rpc);let probes=0;
  t.mock.method(f.rpc,'request',(method:string,params?:unknown,options?:Parameters<typeof request>[2])=>{
    if(method==='thread/loaded/list'&&++probes===1)return Promise.reject(Error('首次探测超时'));
    return request(method,params,options);
  });
  await route.restoreOwnedCodexRoutes(undefined,'startup');
  assert.equal(member.retryPending(id),true);
  const pending=()=>route.status().capabilities.startupRoutes.find((row:any)=>row.memberId===id&&row.phase==='subscription_pending');
  assert.equal(pending()?.quiet,true);
  await route.restoreOwnedCodexRoutes();
  assert.equal(probes,1);assert.equal(f.resumes.length,0);
  if(state==='已换代'){
    f.store.saveEndpoint({...f.endpoint,procStart:'next-native'});
    saveManagedRuntime(f.home,{...f.runtime,dedicated:true,procStart:'next-native'});
    assert.equal(pending(),undefined,'状态查询立即排除旧代次，无需等待巡检');
  }
  member.clearRetryDelay(id);
  await route.restoreOwnedCodexRoutes();
  assert.equal(probes>1,state!=='已换代');
  assert.equal(f.adapter.hasSubscription(f.store.peer(id),f.store.endpoint(id)!),state==='仍在运行');
  assert.equal(pending(),undefined);
  const settled=probes;
  await route.restoreOwnedCodexRoutes();
  assert.equal(probes,settled);assert.equal(f.resumes.length,Number(state==='仍在运行'));
  assert.equal(f.calls.some(method=>method.startsWith('turn/')||method==='thread/settings/update'),false);
});

test('启动时来信在冷恢复提交前已被领取，不提交、不占用额度、不登记核验失败',async t=>{
  const f=await fixture(t,'cold','none',false,true),broker=f.broker!,id=f.peer.id;
  const pair=f.store.pairFor(id)!,message=f.store.accept(pair,f.store.peer(pair.claude),'已由其他入口领取','claimed');
  const failed=t.mock.fn(),request=f.rpc.request.bind(f.rpc);
  f.adapter.on('sessionVerificationFailed',failed);
  t.mock.method(f.rpc,'request',(method:string,params?:unknown,options?:Parameters<typeof request>[2])=>{
    if(method==='thread/resume'){
      assert.ok(f.store.claim(message.id));f.store.transition(message.id,'unknown');
    }
    return request(method,params,options);
  });
  await (broker as any).restoreOwnedCodexRoutes(undefined,'startup');
  assert.equal(f.store.message(message.id).state,'unknown');
  assert.equal(f.resumes.length,0);assert.equal(failed.mock.callCount(),0);
  assert.equal(lifecycle(broker).retryPending(id),false);
  const current=runtimeFor(f.home,{id:f.runtime.id})!.value;
  assert.equal(current.coldResumeUnconfirmed,undefined);assert.equal(current.sessionVerification,undefined);
});

test('原生轮次在运行时自动接回独占订阅，不等待空闲或发起新轮次',async t=>{
  const f=await fixture(t,'warm','busy',false,true);
  saveManagedRuntime(f.home,{...f.runtime,dedicated:true});
  f.store.updatePeer(f.peer.id,{state:'busy'});
  const coordinator=lifecycle(f.broker!);
  await Promise.all([coordinator.schedulePairedRecovery(f.peer.id,true),coordinator.schedulePairedRecovery(f.peer.id,false)]);
  assert.equal(f.resumes.length,1);
  assert.ok(f.adapter.hasSubscription(f.store.peer(f.peer.id),f.store.endpoint(f.peer.id)!));
  assert.equal(runtimeFor(f.home,{id:f.runtime.id})!.value.subscriptionRepair,undefined);
  assert.equal(f.calls.some(method=>method.startsWith('turn/')||method==='thread/settings/update'),false);
  assert.equal(f.store.peer(f.peer.id).state,'busy');
});

for(const kind of ['warm','cold'] as const)test('维护接续只在实际恢复提交时记账：'+kind,async t=>{
  const f=await fixture(t,kind,'none',true);let submitted=0;
  await f.adapter.attach(f.peer,f.endpoint,{deadline:performance.now()+5000,onResumeSubmitted:()=>{submitted++;},
    ...(kind==='warm'?{subscribeLoaded:{purpose:'maintenance' as const,authorize:async()=>()=>{}}}:{})});
  assert.equal(submitted,1);assert.equal(f.resumes.length,1);assert.equal(f.adapter.hasSubscription(f.peer,f.endpoint),true);
  await f.adapter.attach(f.peer,f.endpoint,{onResumeSubmitted:()=>{submitted++;}});
  assert.equal(submitted,1,'复用既有订阅不能冒充新的恢复提交');
});

test('维护接续不能使用另一会话留下的设置，也不产生接管专属故障',async t=>{
  const f=await fixture(t,'warm','none');let submitted=0,failed=0;
  saveManagedRuntime((f.adapter as any).home,{...f.runtime,sessionVerification:{sessionId:'another-session',profile:f.profile}});
  f.adapter.on('sessionVerificationFailed',()=>{failed++;});
  await assert.rejects(f.adapter.attach(f.peer,f.endpoint,{onResumeSubmitted:()=>{submitted++;},
    subscribeLoaded:{purpose:'maintenance',authorize:async()=>()=>{}}}),{code:'owned_subscription_waiting'});
  assert.equal(submitted,0);assert.equal(f.resumes.length,0);assert.equal(failed,0);
});

for(const inline of [false,true])for(const changed of ['目录','模型供应商'] as const)
test('加载中的维护接续在提交前拒绝与重启档案不符的'+changed+'，运行时已有核验记录：'+inline,async t=>{
  const f=await fixture(t,'warm','none');archive(f,inline);
  if(changed==='目录')(f.adapter as any).observedConfigHomes.set(f.rpc,temporary(t));
  else appendFileSync(f.file,row('event_msg',{type:'thread_settings_applied',thread_id:f.id,thread_settings:{...f.settings,model_provider:'other-provider'}}),'utf8');
  let submitted=0;
  await assert.rejects(f.adapter.attach(f.peer,f.endpoint,{subscribeLoaded:maintenance,onResumeSubmitted:()=>{submitted++;}}),
    {code:changed==='目录'?'original_home_changed':'restart_profile_changed'});
  assert.deepEqual(f.calls,['thread/loaded/list']);assert.equal(submitted,0);
  assert.equal(f.adapter.hasSubscription(f.peer,f.endpoint),false);
  assert.equal(codexRestartPending(f.home,f.peer.id,f.id),true);
});

test('维护订阅采用最新落盘的模型，保留原重启档案中的供应商',async t=>{
  const f=await fixture(t,'warm','none');archive(f,false);
  f.settings.model='model-b';
  appendFileSync(f.file,row('event_msg',{type:'thread_settings_applied',thread_id:f.id,thread_settings:f.settings}),'utf8');
  await f.adapter.attach(f.peer,f.endpoint,{subscribeLoaded:maintenance});
  const request=f.resumes[0] as {model:string;modelProvider:string};
  assert.equal(request.model,'model-b');assert.equal(request.modelProvider,'fixture');
  assert.equal(f.adapter.hasSubscription(f.peer,f.endpoint),true);
});

test('维护订阅的回执与并发落盘一致时仍须匹配原重启档案中的供应商',async t=>{
  const f=await fixture(t,'warm','none'),source=archive(f,false);
  await assert.rejects(f.adapter.attach(f.peer,f.endpoint,{subscribeLoaded:maintenance,onResumeSubmitted:()=>{
    f.settings.model_provider='other-provider';
    appendFileSync(f.file,row('event_msg',{type:'thread_settings_applied',thread_id:f.id,thread_settings:f.settings}),'utf8');
  }}),{code:'policy_verification_failed'});
  assert.deepEqual(f.calls,['thread/loaded/list','thread/resume']);
  assert.equal((f.resumes[0] as {model:string}).model,'model-a');
  assert.equal(f.adapter.hasSubscription(f.peer,f.endpoint),false);
  assert.equal(codexRestartPending(f.home,f.peer.id,f.id),true);
  assert.equal(runtimeFor(f.home,{id:f.runtime.id})?.value.sessionVerification?.restartSourceId,source);
});

for(const event of ['none','after'] as const)test('已加载线程的重启档案由协调器按同代次订阅结清：'+event,async t=>{
  const f=await fixture(t,'warm',event,false,true),source=archive(f,event==='after');
  const hasArchive=()=>codexRestartPending(f.home,f.peer.id,f.id);
  const marker=()=>runtimeFor(f.home,{id:f.runtime.id})?.value.sessionVerification?.restartSourceId;
  const hasSubscription=()=>f.adapter.hasSubscription(f.store.peer(f.peer.id),f.store.endpoint(f.peer.id)!);
  let verified=0;
  f.adapter.prependListener('sessionVerified',()=>{
    verified++;
    assert.equal(hasSubscription(),true);
    assert.equal(hasArchive(),true);assert.equal(marker(),source);
  });
  await f.adapter.attach(f.peer,f.endpoint,{subscribeLoaded:maintenance,onResumeSubmitted:()=>assert.equal(marker(),source)});
  const subscribed=event==='none';
  assert.equal(verified,subscribed?1:0);assert.equal(hasSubscription(),subscribed);
  assert.equal(hasArchive(),!subscribed);assert.equal(marker(),subscribed?undefined:source);
  assert.deepEqual(f.calls,['thread/loaded/list','thread/resume']);
});

for(const kind of ['warm','cold'] as const)for(const event of ['before','after','busy'] as const)
test('恢复回执只覆盖更早的失效，后到卸载和忙碌仍有效：'+kind+'/'+event,async t=>{
  const f=await fixture(t,kind,event),options=kind==='warm'?{subscribeLoaded:{purpose:'takeover' as const,authorize:async()=>()=>{}}}:undefined;
  if(kind==='cold'&&event==='after'){
    await assert.rejects(f.adapter.attach(f.peer,f.endpoint,options),{code:'owned_subscription_waiting'});
  }else await f.adapter.attach(f.peer,f.endpoint,options);
  assert.equal(f.adapter.hasSubscription(f.peer,f.endpoint),event!=='after');
  assert.equal(f.calls.filter(method=>method==='thread/resume').length,1);
  if(event==='busy')assert.equal((f.adapter as any).nativeStates.get(f.endpoint.address+'|'+f.peer.sessionId).state,'busy');
});

for(const kind of ['warm','cold'] as const)test('原生接管和冷恢复首帧使用落盘的原命名权限及精确定义：'+kind,async t=>{
  const f=await fixture(t,kind,'none',true);
  await f.adapter.attach(f.peer,f.endpoint,kind==='warm'?{subscribeLoaded:{purpose:'takeover',authorize:async()=>()=>{}}}:undefined);
  assert.equal(f.adapter.hasSubscription(f.peer,f.endpoint),true);
  assert.equal(f.resumes.length,1);
  const args=f.resumes[0] as {permissions:string;config:Record<string,unknown>;sandbox?:string};
  assert.equal(args.permissions,'preserved_fixture');assert.equal(args.sandbox,undefined);
  assert.deepEqual(args.config['permissions.preserved_fixture'],{filesystem:{':root':'read'},network:{enabled:false}});
});

for(const event of ['before','after','busy'] as const)test('回收替代后台的原始回执不能清掉后到状态：'+event,async t=>{
  const f=await fixture(t,'recycle',event),ports=f.adapter.recycleHost(f.peer,f.endpoint);
  let submissions=0;
  const options={guard:()=>{},markSubmitted:()=>{submissions++;},resumeSubmitted:false};
  if(event==='after'){
    await assert.rejects(ports.verify(f.fresh,f.source,options),{code:'runtime_changed'});
    await assert.rejects(ports.verify(f.fresh,f.source,{...options,resumeSubmitted:true}),{code:'runtime_changed'});
    assert.equal(submissions,1);assert.equal(f.calls.filter(method=>method==='thread/resume').length,1);
  }else{
    await ports.verify(f.fresh,f.source,options);
    const admitted=ports.admission(f.fresh);assert.equal(admitted.input.state,event==='busy'?'busy':'ready');
    ports.subscribe({peer:f.peer,endpoint:f.endpoint},admitted);
    assert.equal(f.adapter.hasSubscription(f.peer,f.endpoint),true);
    assert.equal((f.adapter as any).nativeStates.get(f.endpoint.address+'|'+f.peer.sessionId).state,event==='busy'?'busy':'ready');
    f.unload();assert.equal(f.adapter.hasSubscription(f.peer,f.endpoint),false);
  }
});

for(const event of ['before','after'] as const)test('精确重启恢复也按自己的回执结算失效，后到卸载仍中止：'+event,async t=>{
  const f=await fixture(t,'cold',event);let responseRevision=0;
  const restored=(f.adapter as any).restoreRestartTarget(f.rpc,f.peer.sessionId,f.profile,f.runtime,f.peer,()=>{responseRevision=(f.adapter as any).nativeStateRevision;});
  if(event==='after')await assert.rejects(restored,{code:'owned_subscription_waiting'});
  else{
    await restored;
    assert.ok(responseRevision>(f.adapter as any).nativeStates.get(f.endpoint.address+'|'+f.peer.sessionId).revision);
    assert.equal((f.adapter as any).invalidated.has(f.endpoint.address+'|'+f.peer.sessionId),false);
  }
});

test('回收核验完成后至接入前卸载时，准入不能复活订阅',async t=>{
  const f=await fixture(t,'recycle','none'),ports=f.adapter.recycleHost(f.peer,f.endpoint);
  await ports.verify(f.fresh,f.source,{guard:()=>{},markSubmitted:()=>{},resumeSubmitted:false});
  f.unload();
  assert.throws(()=>ports.admission(f.fresh),{code:'codex_recycle_verify_unknown'});
  assert.equal(f.adapter.hasSubscription(f.peer,f.endpoint),false);
});
