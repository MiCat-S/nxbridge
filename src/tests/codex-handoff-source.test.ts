import test,{type TestContext} from 'node:test';
import assert from 'node:assert/strict';
import {once} from 'node:events';
import {randomUUID} from 'node:crypto';
import {mkdirSync,realpathSync,symlinkSync,writeFileSync} from 'node:fs';
import path from 'node:path';
import {setImmediate as yieldToIo} from 'node:timers/promises';
import {WebSocketServer,type WebSocket} from 'ws';
import {DEFAULT_CONFIG} from '../config/defaults.js';
import {CodexAdapter} from '../hosts/codex/adapter.js';
import {CodexDaemons} from '../hosts/codex/codex-daemon.js';
import {CodexDirectDelivery} from '../hosts/codex/codex-direct.js';
import {CodexNativeRpc} from '../hosts/codex/codex-native-rpc.js';
import {CodexWakeSignals} from '../hosts/codex/codex-wake.js';
import {prepareCodexOffers,type HandoffCandidate} from '../hosts/codex/codex-handoff-source.js';
import {handoffSessionFile} from '../hosts/codex/codex-session-profile.js';
import {ownedCodexLease,type CodexOwnedRoutes,type OwnedCodexRoute} from '../hosts/codex/codex-owned-routes.js';
import {saveManagedRuntime} from '../hosts/managed-runtimes.js';
import {managedMarker} from '../install/installation.js';
import {EmbeddedWakeSignals} from '../ipc/embedded-wake.js';
import {RpcClient,type RpcMessage} from '../ipc/rpc.js';
import {fixture} from './support/broker-fixture.js';
import {codexInitializeResult} from './support/registration.js';
import {temporary,temporaryAlias} from './support/temporary.js';

function deferred<T>(){
  let resolve!:(value:T)=>void;
  return {promise:new Promise<T>(done=>{resolve=done;}),resolve};
}

function candidate(id:string,home:string,rpc:RpcClient,lease={}):HandoffCandidate{
  const route:OwnedCodexRoute={
    peer:{id,host:'codex',kind:'root',parentId:null,sessionId:id,owner:'nxbridge',cwd:home,permission:'prompting',name:id,state:'ready',updatedAt:1},
    endpoint:{peerId:id,mode:'app-server',address:rpc.endpoint!,runtimeId:randomUUID(),epoch:'one',active:true,pid:123,procStart:'fixture',configHome:home,seenAt:1},
  };
  return {route,rpc,lease,offer:{id,groupId:rpc.endpoint!,...ownedCodexLease(route)!}};
}

test('接班在启动前预留物理地址，迟到握手、子线程及账号核验不能抢占，完成的组立即复用',async t=>{
  const home=temporary(t),adapter=new CodexAdapter(DEFAULT_CONFIG,home);
  const controller=new AbortController(),resolving=deferred<void>(),settle=deferred<void>(),resumed=deferred<void>();
  const stale=deferred<void>(),entered=deferred<void>(),busy=deferred<void>();
  const [slow,fast]=['slow','fast'].map(id=>{
    const rpc=new CodexNativeRpc(()=>{},()=>{},'ws://127.0.0.1:'+(id==='slow'?1:2));
    const row=candidate(id,home,rpc);
    row.offer.profile={sessionId:id,verified:true,complete:true,offset:1,meta:{},settings:{}};
    return row;
  }) as [HandoffCandidate,HandoffCandidate];
  t.after(()=>{controller.abort();stale.resolve();settle.resolve();busy.resolve();adapter.close();slow.rpc.close();fast.rpc.close();});
  const custody={
    offers:[slow.offer,fast.offer],signal:controller.signal,verify:async()=>true,
    resolve:async(ids:readonly string[])=>{if(ids.includes('fast')){resolving.resolve();await settle.promise;}},
  };
  const internal=adapter as any;
  t.mock.method(internal,'prepareConnectionProof',async()=>{entered.resolve();await stale.promise;});
  t.mock.method(internal,'openHandoffGroup',async([offer]:HandoffCandidate['offer'][])=>{
    const row=offer!.id==='fast'?fast:slow;
    return {
      validate:()=>assert.equal(internal.clients.has(row.offer.address),false),
      acquire:async()=>{if(row===slow)await busy.promise;},
      promote:()=>{
        internal.installPool(row.offer.address,row.rpc);
        internal.ownedRoutes.subscribed(row.route,row.rpc);
      },
      close:async()=>row.rpc.close(),
    };
  });
  const previous=assert.rejects(adapter.connect(fast.offer.address),{code:'handoff_retry'});
  await entered.promise;
  adapter.reserveHandoff(custody);
  await assert.rejects(adapter.connect(fast.offer.address,'unused'),{code:'handoff_retry'});
  assert.equal(internal.tokens.has(fast.offer.address),false);
  const acquiring=adapter.acquireHandoff(custody,undefined,ids=>{if(ids.includes('fast'))resumed.resolve();});
  await resolving.promise;
  const {peer,endpoint}=fast.route;
  await assert.rejects(adapter.observe({...peer,kind:'subagent',id:'child',sessionId:'child'},endpoint),{code:'handoff_retry'});
  await assert.rejects(adapter.connect(slow.offer.address),{code:'handoff_retry'});
  assert.equal(adapter.rpcMetrics().connections,0);
  settle.resolve();await resumed.promise;
  stale.resolve();await previous;
  assert.equal(await adapter.connect(fast.offer.address),fast.rpc);
  assert.equal(adapter.hasSubscription(peer,endpoint),true);
  assert.equal(adapter.claimingHandoff(slow.offer.address),true);
  controller.abort();
  assert.equal(adapter.claimingHandoff(slow.offer.address),false);
  assert.deepEqual(await acquiring,{promoted:['fast'],transferred:1,held:1});
  busy.resolve();await yieldToIo();
  assert.equal(slow.rpc.closed,true);assert.equal(fast.rpc.closed,false);
});

test('同地址冲突组分别结清，最后一组结束前仍禁止普通连接',async t=>{
  const home=temporary(t),adapter=new CodexAdapter(DEFAULT_CONFIG,home);
  const rpc=new RpcClient(()=>{},()=>{},'ws://127.0.0.1:1'),first=deferred<void>(),last=deferred<void>();
  t.after(()=>{last.resolve();adapter.close();rpc.close();});
  const a=candidate('a',home,rpc).offer,b={...candidate('b',home,rpc).offer,groupId:'other'};
  const acquiring=adapter.acquireHandoff({
    offers:[a,b],signal:new AbortController().signal,verify:async()=>assert.fail('不能认领冲突的连接'),
    resolve:async(ids,outcome)=>{assert.equal(outcome,'held');if(ids.includes(b.id))await last.promise;},
  },undefined,members=>{if(members.includes(a.memberId))first.resolve();});
  await first.promise;
  await assert.rejects(adapter.connect(a.address),{code:'handoff_retry'});
  last.resolve();
  assert.deepEqual(await acquiring,{promoted:[],transferred:0,held:2});
  assert.equal(adapter.claimingHandoff(a.address),false);
});

test('启动中止或关闭时清除预留，旧认领迟到结束不能撤销新预留',t=>{
  const home=temporary(t),adapter=new CodexAdapter(DEFAULT_CONFIG,home);
  const rpc=new RpcClient(()=>{},()=>{},'ws://127.0.0.1:1'),offer=candidate('a',home,rpc).offer;
  t.after(()=>{adapter.close();rpc.close();});
  const old=new AbortController(),previous={offers:[offer],signal:old.signal,verify:async()=>true,resolve:async()=>{}};
  const next={...previous,signal:new AbortController().signal};
  adapter.reserveHandoff(previous);
  adapter.releaseHandoff(previous);
  assert.equal(adapter.claimingHandoff(offer.address),false);
  adapter.reserveHandoff(next);
  old.abort();adapter.releaseHandoff(previous);
  assert.equal(adapter.claimingHandoff(offer.address),true);
  adapter.close();
  assert.equal(adapter.claimingHandoff(offer.address),false);
});

test('停派前并发核验档案，卡住的身份和未写完的尾行都不阻止独立成员交接',async t=>{
  const home=temporary(t),sessions=path.join(home,'sessions');
  mkdirSync(sessions);
  const line=(type:string,payload:object)=>JSON.stringify({type,payload})+'\n';
  const rows=['waiting','complete','incomplete','ambiguous'].map(id=>candidate(id,home,new CodexNativeRpc(()=>{},()=>{},'unix://'+id)));
  const write=(id:string,name=id)=>writeFileSync(path.join(sessions,name+'.jsonl'),line('session_meta',{id,cwd:home})+
    line('turn_context',{cwd:home,model:'fixture',model_provider:'fixture',runtime_workspace_roots:[home],approval_policy:'on-request',
      approvals_reviewer:'user',permission_profile:{type:'disabled'}})+(id==='incomplete'?'{"type":"event_msg"':''),'utf8');
  for(const {offer} of rows)write(offer.sessionId);
  write('ambiguous','rollout-duplicate-ambiguous');
  const slow=deferred<string>(),timing:string[]=[];
  const result=await prepareCodexOffers(rows,new AbortController().signal,
    async row=>row.offer.id==='waiting'?slow.promise:home,stage=>timing.push(stage),750);
  assert.deepEqual(result.map(row=>row.offer.id),['complete','incomplete','ambiguous']);
  assert.equal(result[0]!.offer.profile?.settings.model,'fixture');
  assert.equal(result[1]!.offer.profile,undefined);
  assert.equal(result[1]!.offer.profileFailureCode,'handoff_profile_timeout');
  assert.equal(result[2]!.offer.profileFailureCode,'session_ambiguous');
  const before=[...timing];
  slow.resolve(home);await yieldToIo();
  assert.deepEqual(timing,before);
  assert.equal(result.length,3);
});

test('交接按已核实的原生路径读档，缺失时查找归档，越界和错误身份不能授权',async t=>{
  const home=temporaryAlias(t),sessions=path.join(home,'sessions'),archive=path.join(home,'archived_sessions');
  mkdirSync(sessions);mkdirSync(archive);
  const write=(file:string,id:string)=>writeFileSync(file,[
    {type:'session_meta',payload:{id,cwd:home}},
    {type:'turn_context',payload:{cwd:home,model:'pinned',model_provider:'fixture',runtime_workspace_roots:[home],
      approval_policy:'on-request',approvals_reviewer:'user',permission_profile:{type:'disabled'}}},
  ].map(row=>JSON.stringify(row)+'\n').join(''));
  const rows=['pinned','moved','foreign','other','wrong','linked','traversal'].map(id=>{
    const rpc=new CodexNativeRpc(()=>{},()=>{},'unix://'+id),row=candidate(id,home,rpc);
    t.after(()=>rpc.close());
    row.route.endpoint.nativeSession={transcriptPath:path.join(sessions,id+'.jsonl')};
    return row;
  });
  write(path.join(sessions,'pinned.jsonl'),'pinned');

  write(path.join(archive,'rollout-copy-pinned.jsonl'),'pinned');
  write(path.join(archive,'rollout-2026-moved.jsonl'),'moved');
  write(path.join(sessions,'wrong.jsonl'),'other');
  rows[2]!.route.endpoint.nativeSession!.transcriptPath=path.join(home,'foreign.jsonl');
  write(path.join(home,'foreign.jsonl'),'foreign');
  rows[3]!.route.endpoint.nativeSession!.transcriptPath=path.join(sessions,'pinned.jsonl');
  const external=temporary(t);
  write(path.join(external,'rollout-date-linked.jsonl'),'linked');
  symlinkSync(external,path.join(sessions,'link'),process.platform==='win32'?'junction':'dir');
  rows[5]!.route.endpoint.nativeSession!.transcriptPath=path.join(sessions,'link','rollout-date-linked.jsonl');
  rows[6]!.route.endpoint.nativeSession!.transcriptPath=sessions+'/child/../traversal.jsonl';
  write(path.join(sessions,'traversal.jsonl'),'traversal');
  const offers=(await prepareCodexOffers(rows,new AbortController().signal,async()=>home)).map(row=>row.offer);
  assert.deepEqual(offers.map(row=>row.profile?.settings.model),['pinned','pinned',undefined,undefined,undefined,undefined,undefined]);
  for(const i of [2,3,5,6])assert.equal(offers[i]!.profileFailureCode,'handoff_native_unverified');
  const alias=path.join(temporary(t),'home');
  symlinkSync(home,alias,process.platform==='win32'?'junction':'dir');
  const canonical=await prepareCodexOffers([rows[0]!],new AbortController().signal,async()=>alias);
  assert.equal(canonical[0]!.offer.profile?.settings.model,'pinned');
});

test('交接接受单独迁移的历史根，核对逻辑和真实路径，缺失时只采纳唯一历史',async t=>{
  const home=temporaryAlias(t),active=temporaryAlias(t),archived=temporaryAlias(t),alias=path.join(temporary(t),'home');
  const link=(target:string,file:string)=>symlinkSync(target,file,process.platform==='win32'?'junction':'dir');
  link(home,alias);link(active,path.join(home,'sessions'));link(archived,path.join(home,'archived_sessions'));
  const find=(id:string,pinned?:string)=>handoffSessionFile(alias,id,new AbortController().signal,pinned);
  const current=path.join(active,'session.jsonl'),moved=path.join(archived,'rollout-date-moved.jsonl');
  writeFileSync(current,'');writeFileSync(moved,'');
  for(const pinned of [current,realpathSync.native(current),path.join(alias,'sessions','session.jsonl'),path.join(home,'sessions','session.jsonl'),undefined])
    assert.equal(await find('session',pinned),realpathSync.native(current));
  for(const pinned of [moved,path.join(alias,'archived_sessions',path.basename(moved)),path.join(active,'moved.jsonl')])
    assert.equal(await find('moved',pinned),realpathSync.native(moved));
  link(archived,path.join(active,'escape'));
  await assert.rejects(find('moved',path.join(active,'escape',path.basename(moved))),{code:'handoff_native_unverified'});
  await assert.rejects(find('moved',path.join(home,'sessions','escape',path.basename(moved))),{code:'handoff_native_unverified'});
  await assert.rejects(find('moved',path.join(temporary(t),'absent',path.basename(moved))),{code:'handoff_native_unverified'});
  writeFileSync(path.join(active,'rollout-other-moved.jsonl'),'');
  await assert.rejects(find('moved',path.join(active,'moved.jsonl')),{code:'session_ambiguous'});
  assert.equal(await find('moved',moved),realpathSync.native(moved));
});

test('取消档案准备立即返回，不会等待或采纳迟到的身份核验',async t=>{
  const home=temporary(t),row=candidate('old',home,new CodexNativeRpc(()=>{},()=>{},'unix://old'));
  const slow=deferred<string>(),controller=new AbortController(),timing:string[]=[];
  const preparing=prepareCodexOffers([row],controller.signal,()=>slow.promise,stage=>timing.push(stage));
  controller.abort();
  assert.deepEqual(await preparing,[]);
  slow.resolve(home);await yieldToIo();assert.deepEqual(timing,[]);
});

test('封存保留原连接和卸载证据，清除在途及被动回执，不执行后续授权或写入',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  const sent:RpcMessage[]=[],observed:string[]=[];
  const rpc=new CodexNativeRpc(message=>sent.push(message),()=>observed.push('closed'),'unix://sealed');
  t.after(()=>rpc.close());
  const timedOut=assert.rejects(rpc.request('config/read',{},{timeout:1,onLateSuccess:()=>observed.push('late')}),{code:'timeout'});
  t.mock.timers.tick(1);await timedOut;
  const waiting=assert.rejects(rpc.request('thread/read',{threadId:'id'},{onResponse:()=>observed.push('read')}),{code:'handoff_sealed',uncertain:false});
  const writing=assert.rejects(rpc.request('turn/start',{threadId:'id'},{mutation:true,onResponse:()=>observed.push('write')}),{code:'handoff_sealed',uncertain:true});
  rpc.seal();await Promise.all([waiting,writing]);
  for(const {id} of sent)rpc.receive({id,result:{}});
  const guard=()=>observed.push('authorized');
  await assert.rejects(rpc.request('thread/inject_items',{threadId:'id'},{beforeSend:guard}),{code:'handoff_sealed',uncertain:false});
  await assert.rejects(rpc.resumeForHandoff({threadId:'id'},{timeout:1,beforeSend:guard}),{code:'handoff_sealed'});
  assert.throws(()=>rpc.notify('initialized'),{code:'handoff_sealed'});
  assert.throws(()=>rpc.respond('approval',{}),{code:'handoff_sealed'});
  rpc.on('notification',message=>observed.push(message.method));
  rpc.receive({method:'thread/unloaded',params:{threadId:'id'}});
  t.mock.timers.tick(30000);
  assert.equal(rpc.closed,false);assert.equal(sent.length,3);assert.deepEqual(observed,['thread/unloaded']);
});

async function nativeConnection(t:TestContext,adapter:CodexAdapter,home:string,id:string){
  const server=new WebSocketServer({host:'127.0.0.1',port:0});
  t.after(async()=>{for(const socket of server.clients)socket.terminate();await new Promise<void>(resolve=>server.close(()=>resolve()));});
  await once(server,'listening');
  const address='ws://127.0.0.1:'+(server.address() as {port:number}).port;
  let native!:WebSocket;
  const held=deferred<void>(),requests:string[]=[];
  server.on('connection',socket=>socket.on('message',raw=>{
    const message=JSON.parse(raw.toString());
    if(message.method==='initialize'&&message.params.clientInfo.name==='codex-tui')native=socket;
    requests.push(message.method??'answer');
    if(message.id===undefined)return;
    if(message.method==='thread/read'){held.resolve();return;}
    socket.send(JSON.stringify({id:message.id,result:message.method==='initialize'?codexInitializeResult:{data:[]}}));
  }));
  const rpc=await adapter.connect(address),row=candidate(id,home,rpc);
  const {ownedRoutes,handoffPrepared}=adapter as unknown as {ownedRoutes:CodexOwnedRoutes;handoffPrepared:HandoffCandidate[]};
  const {route,offer}=row;
  saveManagedRuntime(home,{id:offer.runtimeId,owner:managedMarker(home),kind:'owned',state:'ready',endpoint:address,
    peerId:id,sessionId:id,pid:offer.pid,procStart:offer.procStart,dedicated:true,authenticatedLoopback:true,configHome:home,createdAt:Date.now()});
  ownedRoutes.subscribed(route,rpc);row.lease=ownedRoutes.leaseIdentity(route,rpc)!;
  offer.profile={sessionId:id,verified:true,complete:true,offset:10,meta:{},settings:{}};
  handoffPrepared.push(row);
  const send=(method:string,n:number,extra?:object,approval?:boolean)=>native.send(JSON.stringify({
    method,params:{threadId:id,n,...extra},...(approval?{id:'approval'}:{})}));
  return {rpc,route,requests,send,held:held.promise,renew:()=>ownedRoutes.subscribed(route,rpc)};
}

test('同一连接超过条数上限时施加背压，撤销后逐帧回放，另一连接仍然响应',async t=>{
  const home=temporary(t),adapter=new CodexAdapter(DEFAULT_CONFIG,home);
  t.after(()=>adapter.close());
  const a=await nativeConnection(t,adapter,home,'a'),b=await nativeConnection(t,adapter,home,'b');
  const observed:number[]=[],overflow=deferred<void>();
  a.rpc.on('notification',message=>{if(message.params.n===1023)overflow.resolve();});
  adapter.on('native',({message})=>observed.push(message.params.n));
  const pause=adapter.pauseHandoff();
  for(let n=0;n<1024;n++)a.send('fixture/frame',n);
  await overflow.promise;
  a.send('item/commandExecution/requestApproval',1024,{},true);a.send('turn/completed',1025);
  let answered=false;
  const response=a.rpc.request('config/read').then(()=>{answered=true;});
  await b.rpc.request('config/read');
  assert.equal(answered,false);assert.equal(pause.pending(),false);assert.deepEqual(observed,[]);
  pause.resume();pause.resume();await response;
  assert.deepEqual(observed,Array.from({length:1026},(_,i)=>i));
  assert.equal(a.requests.includes('answer'),false);assert.equal(await adapter.connect(a.rpc.endpoint!),a.rpc);
});

test('大帧积压的物理连接单独待核验，另一端的观察卡住不影响交接，撤销句柄不能解封',async t=>{
  const home=temporary(t),adapter=new CodexAdapter(DEFAULT_CONFIG,home);
  t.after(()=>adapter.close());
  const a=await nativeConnection(t,adapter,home,'a'),b=await nativeConnection(t,adapter,home,'b');
  b.send('turn/started',-1,{turn:{id:'active'}});await b.held;
  const observed:string[]=[];adapter.on('native',({message})=>observed.push(message.method));
  const pause=adapter.pauseHandoff(),atLimit=once(a.rpc,'notification');
  a.send('fixture/pressure',1,{data:'x'.repeat(4*1024*1024)});await atLimit;
  a.send('thread/unloaded',2);
  await b.rpc.request('config/read');assert.equal(pause.pending(),false);
  const parked=adapter.parkHandoff([a.route,b.route]);
  t.after(parked.close);pause.resume();
  assert.equal(parked.offers.length,2);
  assert.equal(parked.offers[0]!.profile,undefined);
  assert.equal(parked.offers[0]!.profileFailureCode,'handoff_observations_busy');
  assert.equal(parked.offers[1]!.profile?.sessionId,'b');
  assert.equal(parked.live('b'),true);assert.equal(a.rpc.closed,false);
  if(parked.live('a'))await once(a.rpc,'notification');
  assert.equal(parked.live('a'),false);assert.deepEqual(observed,[]);
  await assert.rejects(adapter.connect(b.rpc.endpoint!),{code:'handoff_sealed'});
  parked.release('a');assert.equal(a.rpc.closed,true);assert.equal(b.rpc.closed,false);
  parked.release('b');assert.equal(b.rpc.closed,true);
});

test('停派前预取的档案不可跨订阅复用，已移出交接范围的成员也不出让',async t=>{
  const home=temporary(t),adapter=new CodexAdapter(DEFAULT_CONFIG,home);
  t.after(()=>adapter.close());
  const a=await nativeConnection(t,adapter,home,'a'),b=await nativeConnection(t,adapter,home,'b');
  a.renew();adapter.pauseHandoff();
  const parked=adapter.parkHandoff([a.route]);t.after(parked.close);
  assert.equal(parked.offers.length,0);
  assert.equal(a.rpc.closed,true);assert.equal(b.rpc.closed,true);
});

for(const phase of ['注入','续跑'])test('交接撤回尚未发送的'+phase+'，迟到的订阅回执不能再授权，恢复后正文只有一份',async t=>{
  const f=fixture(t),pair=f.store.pair(f.c.id,f.x.id),endpoint=f.store.endpoint(f.x.id)!;
  const message=f.store.accept(pair,f.c,'交接中来信','handoff-delivery');
  const adapter=new CodexAdapter(DEFAULT_CONFIG,temporary(t)),entered=deferred<void>(),late=deferred<RpcClient>();
  const wire:string[]=[];
  const rpc=new RpcClient(({id,method,params})=>{
    wire.push(method!);
    if(method==='thread/inject_items'){
      const item=params.items[1];
      void f.codex.inject(f.x,endpoint,item.call_id,item.output).then(()=>rpc.receive({id,result:{}}));
    }else rpc.receive({id,result:{turn:{id:'only-turn'}}});
  },()=>{});
  t.after(()=>{adapter.close();rpc.close();});
  t.mock.method(adapter as any,'attachThread',async()=>{entered.resolve();return late.promise;});
  const direct=new CodexDirectDelivery(f.store,{
    inject:phase==='注入'?adapter.inject.bind(adapter):f.codex.inject.bind(f.codex),
    continueInjected:phase==='续跑'?adapter.continueInjected.bind(adapter):f.codex.continueInjected.bind(f.codex),
    injectionState:f.codex.injectionState.bind(f.codex),
  });
  const run=()=>direct.deliver(f.x,endpoint,f.store.pending(f.x.id),async m=>JSON.stringify({messages:[{message_id:m.id,message:m.body}]}),
    ()=>true,receipt=>f.store.transition(receipt.messageId,'contextObserved'));
  const delivering=run();await entered.promise;
  const pause=adapter.pauseHandoff();await delivering;
  assert.equal(pause.pending(),false);
  assert.deepEqual(direct.status(f.x.id)?.attempts,[]);
  assert.equal(f.store.message(message.id).state,phase==='注入'?'accepted':'contextObserved');
  if(phase==='续跑')assert.equal(direct.status(f.x.id)?.continuation?.attempts,0);
  pause.resume();late.resolve(rpc);await yieldToIo();
  assert.deepEqual(wire,[]);
  direct.nativeReady(f.x,endpoint,pair.id);await run();
  assert.equal(f.store.message(message.id).state,'contextObserved');
  assert.equal(direct.status(f.x.id)?.continuation,undefined);
  assert.equal(f.codex.injected.length,1);
  assert.deepEqual(wire,[phase==='注入'?'thread/inject_items':'turn/start']);
});

test('交接时已发出的注入不退回，断线后保留原预约待查证',async t=>{
  const f=fixture(t),pair=f.store.pair(f.c.id,f.x.id),endpoint=f.store.endpoint(f.x.id)!;
  const message=f.store.accept(pair,f.c,'正文已发出','handoff-sent'),adapter=new CodexAdapter(DEFAULT_CONFIG,temporary(t));
  const rpc=new RpcClient(()=>{adapter.pauseHandoff();queueMicrotask(()=>rpc.disconnected());},()=>{});
  t.after(()=>{adapter.close();rpc.close();});
  t.mock.method(adapter as any,'attachThread',async()=>rpc);
  const direct=new CodexDirectDelivery(f.store,{inject:adapter.inject.bind(adapter),continueInjected:adapter.continueInjected.bind(adapter),
    injectionState:f.codex.injectionState.bind(f.codex)});
  await direct.deliver(f.x,endpoint,[message],async()=>message.body,()=>true,()=>{});
  assert.equal(f.store.message(message.id).state,'unknown');
  assert.deepEqual(direct.status(f.x.id)?.attempts.map(attempt=>attempt.id),[message.id]);
});

test('撤回仍在等待授权的唤醒及其后排队的入队操作，不占用两份唤醒预算',async t=>{
  const f=fixture(t),endpoint=f.store.endpoint(f.x.id)!,home=temporary(t);
  const adapter=new CodexAdapter(DEFAULT_CONFIG,home),entered=deferred<void>(),late=deferred<void>();
  const wake=new CodexWakeSignals(f.store),embedded=new EmbeddedWakeSignals(f.store,()=>({items:[]}));
  let writes=0,preparations=0;
  const rpc=new RpcClient(()=>{writes++;},()=>{});
  t.after(()=>{adapter.close();rpc.close();});
  t.mock.method(adapter as any,'attachThread',async()=>rpc);
  const active=wake.signal(f.x.id,'scope','new',async accepted=>{
    await adapter.wake(f.x,endpoint,undefined,async()=>{entered.resolve();await late.promise;return true;},undefined,accepted);
  });
  await entered.promise;
  const queued=embedded.signal(f.x.id,'scope',home,f.x.sessionId!,()=>adapter.queueWake(f.x,endpoint,()=>{preparations++;},()=>{writes++;}));
  const pause=adapter.pauseHandoff();await Promise.all([active,queued]);
  assert.equal(wake.status(f.x.id),undefined);
  assert.equal(embedded.ready(f.x.id,'scope'),true);
  pause.resume();late.resolve();await yieldToIo();
  assert.equal(writes,0);assert.equal(preparations,0);
});

test('共享 daemon 的旧恢复句柄不能越过下次停派或封存，迟到的目标核验不能发送',async t=>{
  const f=fixture(t),endpoint=f.store.endpoint(f.x.id)!,late=deferred<RpcClient>();
  const daemon=new CodexDaemons(f.store,DEFAULT_CONFIG,temporary(t),async()=>assert.fail());
  let writes=0;
  const rpc=new RpcClient(()=>{writes++;},()=>{});
  t.after(()=>{daemon.close();rpc.close();});
  t.mock.method(daemon as any,'mutationTarget',async()=>late.promise);
  const inject=()=>daemon.inject(f.x,endpoint,'call','fixture'),cancelled={code:'handoff_retry',uncertain:false};
  const preparing=inject(),old=daemon.pauseHandoff();
  await assert.rejects(preparing,cancelled);old();
  const current=daemon.pauseHandoff();old();
  await assert.rejects(inject(),cancelled);
  daemon.close();current();await assert.rejects(inject(),cancelled);
  late.resolve(rpc);await yieldToIo();assert.equal(writes,0);
});
