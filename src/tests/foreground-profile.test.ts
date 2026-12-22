import test,{type TestContext} from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {appendFileSync,writeFileSync} from 'node:fs';
import path from 'node:path';
import {Broker,type Adapters} from '../broker/coordinator.js';
import type {PartnerProfileCoordination} from '../broker/profiles/coordination.js';
import {PartnerProfiles} from '../broker/profiles/partner-profile.js';
import {Takeovers} from '../broker/recovery/takeover.js';
import type {PermissionState} from '../broker/recovery/takeover-permission-state.js';
import {CodexAdapter} from '../hosts/codex/adapter.js';
import {saveManagedRuntime} from '../hosts/managed-runtimes.js';
import {managedMarker} from '../install/installation.js';
import {RpcClient,type RpcMessage} from '../ipc/rpc.js';
import {Store} from '../storage/store.js';
import {DEFAULT_CONFIG} from '../config/defaults.js';
import {processIdentity} from '../process/process.js';
import type {ModelProfile,RegisterInput} from '../types.js';
import {FakeAdapter} from './support/fake-adapter.js';
import {registration} from './support/registration.js';
import {temporary} from './support/temporary.js';
import {lifecycle} from './support/broker-fixture.js';
import {claimDirectWindow} from './support/takeover-direct.js';
import {readSessionProfile,resumeSession} from '../hosts/codex/codex-session-profile.js';
import {nativeServiceTier} from '../hosts/codex/codex-service-tier.js';

const row=(type:string,payload:unknown)=>JSON.stringify({type,payload})+'\n';
const coordination=(broker:Broker)=>(broker as unknown as {profileCoordination:PartnerProfileCoordination}).profileCoordination;
const selected={model:'gpt-6.2-sol',effort:'xhigh',serviceTier:'standard'};

async function codex(t:TestContext,room=false){
  const home=temporary(t),store=new Store(':memory:'),adapter=new CodexAdapter(DEFAULT_CONFIG,home);
  const broker=new Broker(store,DEFAULT_CONFIG,{codex:adapter,claude:new FakeAdapter()} as unknown as Adapters,home);
  t.after(async()=>{await broker.stop();store.close();});
  const identity=await processIdentity(process.pid),id=randomUUID(),file=path.join(home,'history.jsonl');
  const target=store.register(registration('codex',id,{cwd:home})),sender=store.register(registration('claude','profile-sender'));
  const membership=room?store.rooms.create([sender.id,target.id]):store.pair(sender.id,target.id);
  store.updatePeer(target.id,{owner:'nxbridge',state:'ready',...selected});
  const endpoint={...store.endpoint(target.id)!,epoch:store.endpoint(target.id)!.address,runtimeId:randomUUID(),configHome:home,pid:identity.pid,procStart:identity.startedAt,nativeSession:{transcriptPath:file}};
  store.deactivate(target.id);
  store.saveEndpoint(endpoint);
  const runtime={id:endpoint.runtimeId,peerId:target.id,sessionId:id,configHome:home,owner:managedMarker(home),kind:'owned' as const,state:'ready' as const,
    pid:identity.pid,procStart:identity.startedAt,endpoint:endpoint.address,createdAt:Date.now()};
  saveManagedRuntime(home,runtime);
  const settings={cwd:home,runtime_workspace_roots:[home],model:selected.model,model_provider:'fixture',reasoning_effort:selected.effort,service_tier:'default',
    approval_policy:'never',approvals_reviewer:'user',permission_profile:{type:'disabled'}};
  writeFileSync(file,row('session_meta',{id})+row('turn_context',settings),'utf8');
  let live:ModelProfile={...selected},readGate:Promise<void>|undefined;
  const calls:string[]=[],rpc=new RpcClient(message=>{
    calls.push(message.method!);const snapshot={...live},gate=readGate;
    void(async()=>{if(gate)await gate;rpc.receive({id:message.id,result:{thread:{id,path:file,cwd:home,status:{type:'idle'},model:snapshot.model,reasoningEffort:snapshot.effort}}});})();
  },()=>{});t.after(()=>rpc.close());
  const internal=adapter as unknown as {clients:Map<string,RpcClient>;ownedRoutes:{subscribed:(route:unknown,rpc:RpcClient)=>void};notify:(endpoint:string,message:RpcMessage,value:typeof runtime)=>void;observing:Set<Promise<unknown>>};
  internal.clients.set(endpoint.address,rpc);internal.ownedRoutes.subscribed({peer:store.peer(target.id),endpoint},rpc);
  broker.profiles.set(store.peer(target.id),selected);broker.profiles.applied(store.peer(target.id),selected);
  t.mock.timers.enable({apis:['Date'],now:Date.now()});t.mock.timers.tick(10);
  const peer=()=>store.peer(target.id),takeovers=(broker as unknown as {takeovers:Takeovers}).takeovers;
  const open=()=>{
    const lease=takeovers.begin(peer(),store.endpoint(target.id));
    claimDirectWindow(store,takeovers,lease,{pid:2147483647,procStart:'1'});return lease;
  };
  const change=(profile:ModelProfile)=>{live={...live,...profile};appendFileSync(file,row('event_msg',{type:'thread_settings_applied',thread_id:id,thread_settings:{...settings,model:live.model,reasoning_effort:live.effort,service_tier:live.serviceTier}}),'utf8');};
  const observe=async()=>{internal.notify(endpoint.address,{method:'turn/started',params:{threadId:id}},runtime);await Promise.all([...internal.observing]);};
  const restart=async()=>{
    const nativeCalls:RpcMessage[]=[],native=new RpcClient(message=>{
      nativeCalls.push(message);
      if(message.method==='thread/settings/update')appendFileSync(file,row('event_msg',{type:'thread_settings_applied',thread_id:id,thread_settings:{...settings,model:live.model,reasoning_effort:live.effort,service_tier:live.serviceTier,approval_policy:message.params.approvalPolicy??settings.approval_policy}}),'utf8');
      queueMicrotask(()=>native.receive({id:message.id,result:{thread:{id,path:file,cwd:home,status:{type:'idle'}},model:live.model,reasoningEffort:live.effort,serviceTier:nativeServiceTier(live.serviceTier!),modelProvider:'fixture',cwd:home,runtimeWorkspaceRoots:[home],approvalPolicy:'never',approvalsReviewer:'user'}}));
    },()=>{});
    try{await resumeSession(native,id,{profile:await readSessionProfile(file,id),cwd:home,beforeResume:()=>{}});}finally{native.close();}
    return nativeCalls.find(message=>message.method==='thread/resume')!.params;
  };
  return{store,broker,adapter,peer,sender,membership,endpoint,takeovers,open,change,observe,restart,calls,gate:(value:Promise<void>|undefined)=>{readGate=value;}};
}

for(const scope of ['pair','room'] as const)for(const field of ['model','effort','all'] as const)
test('已核验前台改动取代原选择并用于后续后台，普通消息继续取件：'+scope+'/'+field,async t=>{
  const f=await codex(t,scope==='room'),lease=f.open();t.mock.timers.tick(10);
  const changed={...(field!=='effort'?{model:'gpt-6.2-astra'}:{}),...(field!=='model'?{effort:'high'}:{}),...(field==='all'?{serviceTier:'fast'}:{})};
  f.change(changed);await f.observe();
  assert.deepEqual(f.broker.profiles.requested(f.peer()),selected);
  assert.equal(f.broker.profiles.view(f.peer()).status,'applied');
  assert.equal(await lifecycle(f.broker).returnTakeover(f.peer().id,lease.id),true);
  await coordination(f.broker).reconcile(f.peer());
  const reloaded=new PartnerProfiles(f.store,f.broker.home,f.broker.config);
  assert.deepEqual(reloaded.requested(f.peer()),{...selected,...changed});assert.equal(reloaded.verificationPending(f.peer()),false);
  assert.equal(reloaded.effectiveModelSource(f.peer()),'explicit');
  assert.deepEqual(f.adapter.modelProfile(f.peer()),{...selected,...changed});
  const resumed=await f.restart();assert.equal(resumed.model,changed.model??selected.model);assert.equal(resumed.config.model_reasoning_effort,changed.effort??selected.effort);
  assert.equal(resumed.serviceTier,nativeServiceTier(changed.serviceTier??selected.serviceTier));assert.equal(resumed.approvalPolicy,'never');assert.equal(resumed.approvalsReviewer,'user');
  if(scope==='pair'){
    const pair=f.store.pairFor(f.peer().id)!,message=f.store.accept(pair,f.sender,'前台修改后仍可读取','foreground-profile');
    const received=f.broker.receive({host:'codex',sessionId:f.peer().sessionId!,callId:'profile-pickup'}) as {messages:{message_id:string}[]};
    assert.deepEqual(received.messages.map(item=>item.message_id),[message.id]);
  }
  assert.ok(f.calls.every(method=>method==='thread/read'),'只读观察不发送模型切换或任务');
});

for(const choice of ['无选择','空默认','较新明确选择'] as const)test('实际归还按原生回读保存没有旧意图的修改，并保留较新明确选择：'+choice,async t=>{
  const f=await codex(t);
  if(choice==='空默认')f.broker.profiles.set(f.peer(),{},true);else if(choice==='无选择')f.broker.profiles.clear(f.peer());
  t.mock.timers.tick(10);const lease=f.open();t.mock.timers.tick(10);
  f.change({model:'gpt-6.2-astra',effort:'high',serviceTier:'fast'});
  if(choice==='较新明确选择'){t.mock.timers.tick(10);f.broker.profiles.set(f.peer(),{model:'newer-choice',effort:'medium'});}
  assert.equal(await lifecycle(f.broker).returnTakeover(f.peer().id,lease.id),true);
  const expected=choice==='较新明确选择'?{...selected,model:'newer-choice',effort:'medium'}:{model:'gpt-6.2-astra',effort:'high',serviceTier:'fast'};
  assert.deepEqual(f.broker.profiles.requested(f.peer()),expected);
  assert.deepEqual(f.adapter.modelProfile(f.peer()),expected);
  assert.equal(f.peer().sessionId,lease.sessionId);assert.equal(f.peer().owner,'nxbridge');
});

for(const sameMillisecond of [false,true])test('较早发出的原生读取不能撤销较新的显式设置：'+(sameMillisecond?'同一毫秒':'稍晚选择'),async t=>{
  const f=await codex(t);f.open();let release:()=>void=()=>{};
  f.gate(new Promise<void>(resolve=>{release=resolve;}));f.change({model:'foreground-older'});
  const observing=f.observe();if(!sameMillisecond)t.mock.timers.tick(10);f.broker.profiles.set(f.peer(),{model:'explicit-newer'});
  release();await observing;
  assert.equal(f.broker.profiles.requested(f.peer()).model,'explicit-newer');assert.equal(f.broker.profiles.intent(f.peer())?.status,'pending');
});

test('同一毫秒未排序的前台变更，由下一次明确较新的原生观察和原窗口归还共同确认',async t=>{
  const f=await codex(t),lease=f.open();f.broker.profiles.set(f.peer(),{model:'queued-model'});
  f.change({effort:'high'});await f.observe();
  assert.equal(f.broker.profiles.requested(f.peer()).effort,'xhigh');
  t.mock.timers.tick(10);await f.observe();
  assert.equal(f.broker.profiles.requested(f.peer()).effort,'xhigh');
  assert.equal(await lifecycle(f.broker).returnTakeover(f.peer().id,lease.id),true);
  assert.deepEqual(f.broker.profiles.requested(f.peer()),{...selected,model:'queued-model',effort:'high'});
});

test('明确选择之后只改前台强度时，保留尚待生效的模型选择',async t=>{
  const f=await codex(t),lease=f.open();f.broker.profiles.set(f.peer(),{model:'queued-model'});t.mock.timers.tick(10);
  f.change({effort:'high'});await f.observe();
  assert.equal(f.broker.profiles.requested(f.peer()).effort,'xhigh');
  assert.equal(await lifecycle(f.broker).returnTakeover(f.peer().id,lease.id),true);
  assert.deepEqual(f.broker.profiles.requested(f.peer()),{...selected,model:'queued-model',effort:'high'});
  assert.equal(f.broker.profiles.intent(f.peer())?.status,'pending');
});

test('普通或历史端点遥测不成为用户前台选择',async t=>{
  const f=await codex(t);f.open();
  f.adapter.emit('profile',f.peer().sessionId,{model:'unverified'},f.endpoint.address);
  f.adapter.emit('profile',f.peer().sessionId,{model:'stale-route'},'unix://old-profile-endpoint',{startedAt:Date.now()});
  assert.deepEqual(f.broker.profiles.requested(f.peer()),selected);
});

test('入口身份暂时无法核实时不采纳前台遥测，确认退出后按原后台回读',async t=>{
  const f=await codex(t),lease=f.open(),id=f.peer().id;
  const probe=t.mock.method(f.takeovers as any,'probe',async(rows:{pid:number}[])=>rows.map(row=>row.pid===f.endpoint.pid?'alive':'unknown'));
  assert.equal(await lifecycle(f.broker).returnTakeover(id,lease.id,'ended'),false);
  probe.mock.restore();
  assert.equal(f.takeovers.get(id)?.verifiedNative,undefined);
  t.mock.timers.tick(10);f.change({model:'foreground-next'});await f.observe();
  assert.equal(f.peer().model,'foreground-next');
  assert.deepEqual(f.broker.profiles.requested(f.peer()),selected);
  assert.equal(await lifecycle(f.broker).returnTakeover(id,lease.id),true);
  assert.equal(f.broker.profiles.requested(f.peer()).model,'foreground-next');
});

for(const edge of ['运行时编号','进程代次'] as const)test('接管中后台地址和连接编号复用，不能把新后台遥测算作前台选择：'+edge,async t=>{
  const f=await codex(t);f.open();t.mock.timers.tick(10);
  f.store.saveEndpoint({...f.endpoint,...(edge==='运行时编号'?{runtimeId:randomUUID()}:{procStart:'later-generation'})});
  f.adapter.emit('profile',f.peer().sessionId,{model:'replacement-model'},f.endpoint.address,{startedAt:Date.now()});
  assert.equal(f.peer().model,'replacement-model');
  assert.deepEqual(f.broker.profiles.requested(f.peer()),selected);
});

test('关窗回读与后台换代交错，旧读数不能覆盖同地址新运行时的选择',async t=>{
  const f=await codex(t),lease=f.open(),read=f.adapter.readProfile.bind(f.adapter);
  t.mock.timers.tick(10);f.change({model:'previous-runtime'});
  const replacement=randomUUID();
  t.mock.method(f.adapter,'readProfile',async(...args:Parameters<typeof read>)=>{
    const result=await read(...args);
    f.store.saveEndpoint({...f.endpoint,runtimeId:replacement});
    return result;
  });
  assert.equal(await lifecycle(f.broker).returnTakeover(f.peer().id,lease.id),true);
  assert.equal(f.store.endpoint(f.peer().id)?.runtimeId,replacement);
  assert.deepEqual(f.broker.profiles.requested(f.peer()),selected);
});

test('接管期间原权限写入仍未核实，归还不触发模型回读或改写用户选择',async t=>{
  const f=await codex(t),id=f.peer().id,sessionId=f.peer().sessionId!,key='takeoverPermission:'+id;
  const before={sessionId,file:f.endpoint.nativeSession.transcriptPath,cwd:f.broker.home,roots:[f.broker.home],offset:20,
    policy:{approval:'never',reviewer:'user',sandbox:{type:'disabled'},active:null}};
  const original={...before,offset:10,policy:{...before.policy,approval:'on-request'}};
  f.store.setSetting(key,{sessionId,inFlight:{choice:{id:randomUUID(),state:'restoring',original,final:before},
    intent:{before,at:Date.now()}}} satisfies PermissionState);
  const lease=f.open();t.mock.timers.tick(10);f.change({model:'not-attributed'});
  assert.equal(await lifecycle(f.broker).returnTakeover(id,lease.id),true);
  assert.equal(f.store.setting<PermissionState>(key)?.inFlight?.openedDuringCheck,true);
  assert.deepEqual(f.calls,[]);assert.deepEqual(f.broker.profiles.requested(f.peer()),selected);
});

test('升级后没有接管凭据的旧偏离记录保留明确选择，普通回读只能更新实际值',async t=>{
  const f=await codex(t);f.change({model:'gpt-6.2-astra',effort:'high',serviceTier:'fast'});
  f.broker.profiles.observed(f.store.updatePeer(f.peer().id,{model:'gpt-6.2-astra',effort:'high'}),{model:'gpt-6.2-astra',effort:'high'});
  f.store.setSetting('partnerProfile:'+f.peer().id,{...f.broker.profiles.intent(f.peer())!,status:'failed',blocked:true,error:{code:'profile_verification_failed',message:'升级前的模型差异记录'}});
  assert.equal(f.broker.profiles.view(f.peer()).status,'applied');assert.equal(f.broker.profiles.view(f.peer()).verification_pending,false);
  await coordination(f.broker).reconcile(f.peer());
  assert.deepEqual(f.broker.profiles.requested(f.peer()),selected);
  assert.equal(f.broker.profiles.intent(f.peer())?.warnings?.length,1);
  assert.equal(f.broker.profiles.view(f.peer()).status,'applied');assert.equal(f.broker.profiles.verificationPending(f.peer()),false);
});

for(const stale of [false,true])test('Claude 前台登记只采用本次已确认的原生模型和强度：'+(stale?'旧观测':'当前观测'),async t=>{
  const home=temporary(t),identity=await processIdentity(process.pid),store=new Store(':memory:');
  const broker=new Broker(store,{...DEFAULT_CONFIG,claudeHome:home,codexHome:home},{codex:new FakeAdapter(),claude:new FakeAdapter()} as unknown as Adapters,home);
  t.after(async()=>{await broker.stop();store.close();});
  const c=store.register(registration('claude',randomUUID(),{endpoint:{mode:'claude-inbox',address:'test-inbox',epoch:'current-window',pid:identity.pid,procStart:identity.startedAt,configHome:home}}));
  const x=store.register(registration('codex','claude-profile-partner')),f={store,broker,c};store.pair(c.id,x.id);
  const old={model:'claude-opus-old',effort:'high'};f.store.updatePeer(f.c.id,{owner:'nxbridge',state:'ready',...old});
  const endpoint=f.store.endpoint(f.c.id)!;
  f.broker.profiles.set(f.store.peer(f.c.id),old);f.broker.profiles.applied(f.store.peer(f.c.id),old);
  t.mock.timers.enable({apis:['Date'],now:Date.now()});t.mock.timers.tick(10);
  const takeovers=new Takeovers(f.store),lease=takeovers.begin(f.store.peer(f.c.id),endpoint);
  claimDirectWindow(f.store,takeovers,lease,{pid:identity.pid,procStart:identity.startedAt});
  t.mock.timers.tick(10);
  const nativeProfile={model:'claude-opus-next',effective:{model:'claude-opus-next',effort:'medium'},runtimeEffort:'medium',observedAt:stale?lease.startedAt-1:Date.now()};
  const input:RegisterInput=registration('claude',f.c.sessionId!,{cwd:f.c.cwd,endpoint:{...endpoint,nativeProfile}});
  const registered=await f.broker.dispatch('register',input) as {id:string;owner:string};
  assert.equal(registered.id,f.c.id);assert.equal(registered.owner,'nxbridge');
  assert.deepEqual(f.store.endpoint(f.c.id)?.nativeProfile,nativeProfile);
  assert.deepEqual(f.broker.profiles.requested(f.store.peer(f.c.id)),old);
  assert.equal(!!f.broker.profiles.intent(f.store.peer(f.c.id))?.foreground?.change,!stale);
  assert.deepEqual(f.broker.profiles.view(f.store.peer(f.c.id)).effective,old);
  assert.deepEqual(f.broker.profiles.intent(f.store.peer(f.c.id))?.foreground?.change,stale?undefined:nativeProfile.effective);
});
