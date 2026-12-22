import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import test,{type TestContext} from 'node:test';
import {DEFAULT_CONFIG} from '../config/defaults.js';
import {CodexAdapter,type CodexThread} from '../hosts/codex/adapter.js';
import {CodexNativeRpc} from '../hosts/codex/codex-native-rpc.js';
import {saveManagedRuntime,type ManagedRuntime} from '../hosts/managed-runtimes.js';
import {managedMarker} from '../install/installation.js';
import type {RpcMessage} from '../ipc/rpc.js';
import {Store} from '../storage/store.js';
import type {RegisterInput} from '../types.js';
import {registration} from './support/registration.js';
import {temporary} from './support/temporary.js';

const child=(id:string,parentThreadId='root',type='active'):CodexThread=>({id,cwd:process.cwd(),parentThreadId,status:{type}});

function fixture(t:TestContext,owned:boolean,reply:(request:RpcMessage)=>unknown){
  const home=temporary(t),store=new Store(':memory:'),adapter=new CodexAdapter(DEFAULT_CONFIG,home);
  const {id}=store.register(registration('codex','root')),root=store.updatePeer(id,{owner:owned?'nxbridge':'user'});
  const route=store.endpoint(id)!;
  const runtime:ManagedRuntime|undefined=owned?{id:randomUUID(),peerId:id,sessionId:'root',owner:managedMarker(home),kind:'owned',
    state:'ready',dedicated:true,configHome:home,endpoint:route.address,pid:route.pid!,procStart:route.procStart!,createdAt:Date.now()}:undefined;
  if(runtime)saveManagedRuntime(home,runtime);
  store.saveEndpoint(runtime?{...route,runtimeId:runtime.id}:{...route,pid:null,procStart:null,native:{pid:route.pid!,procStart:route.procStart!}});
  const endpoint=store.endpoint(id)!,requests:RpcMessage[]=[],registrations:RegisterInput[]=[];
  const rpc=new CodexNativeRpc(request=>{
    requests.push(request);
    const result=reply(request);
    queueMicrotask(()=>rpc.receive({id:request.id,result}));
  },()=>{},route.address);
  t.after(()=>{adapter.close();rpc.close();store.close();});
  adapter['installPool'](route.address,rpc,runtime);
  if(owned){
    adapter.bindOwnedRoutes(()=>({peer:root,endpoint}),()=>root.sessionId!);
    adapter['ownedRoutes'].subscribed({peer:root,endpoint},rpc);
  }else adapter.observeUserEndpoint(root,endpoint);
  adapter.on('register',(input:RegisterInput,memberId?:string)=>{
    assert.equal(memberId,undefined);
    registrations.push(input);
  });
  const discover=(known?:ReadonlySet<string>)=>adapter.discoverTurnChildren(root,endpoint,known);
  const target={peer:root,endpoint,root,rootEndpoint:endpoint,lineage:['root']};
  return{adapter,store,root,endpoint,rpc,home,runtime,requests,registrations,discover,target};
}

test('专用连接按父链补登记活跃和状态不明的子代理，只为它们保留空闲祖先',async t=>{
  const threads:CodexThread[]=[
    {id:'grandchild',cwd:process.cwd(),source:{subAgent:{thread_spawn:{parent_thread_id:'parent'}}},status:{type:'active'}},
    child('parent','root','idle'),{...child('unknown'),status:undefined},child('idle','root','idle'),
    child('known'),child('cycleA','cycleB'),child('cycleB','cycleA'),child('orphan','missing'),
    child('foreign','other-root'),{id:'other-root',cwd:process.cwd(),forkedFromId:'root'},
    {...child('temporary'),ephemeral:true},child('nested','temporary'),child('gone','root','notLoaded'),
  ];
  const {discover,requests,registrations,runtime}=fixture(t,true,({method,params})=>{
    if(method==='thread/loaded/list')return params.cursor?{data:threads.map(row=>row.id)}:{data:['root'],nextCursor:'next'};
    return params.ancestorThreadId?{data:threads.slice(0,1)}:{data:[...threads.slice(1),child('history-only')]};
  });
  const found=await discover(new Set(['known']));
  assert.deepEqual(found,new Set(['grandchild','unknown','known']));
  assert.deepEqual(registrations.map(r=>[r.sessionId,r.parentId,r.state]),[
    ['parent','root','ready'],['grandchild','parent','busy'],['unknown','root','unknown'],
  ]);
  for(const r of registrations){
    assert.equal(r.kind,'subagent');
    assert.equal(r.endpoint.runtimeId,runtime!.id);
    assert.equal(r.endpoint.procStart,runtime!.procStart);
  }
  assert.deepEqual(requests.map(r=>r.method),['thread/loaded/list','thread/loaded/list','thread/list','thread/list']);
  assert.equal(requests[2]!.params.ancestorThreadId,'root');
  assert.ok(requests.slice(2).every(r=>r.params.useStateDbOnly));
});

test('未订阅的非 daemon 用户窗口只借用已有连接，根路由更换或断开后不再访问',async t=>{
  const {adapter,store,root,endpoint,discover,requests,registrations,rpc}=fixture(t,false,({method})=>
    ({data:method==='thread/loaded/list'?['root','child','parent']:[child('child','parent'),child('parent','root','idle')]}));
  const connect=t.mock.method(adapter,'connect',async()=>rpc);
  assert.deepEqual(await discover(),new Set(['child']));
  assert.equal(adapter.hasSubscription(root,endpoint),false);
  assert.deepEqual(registrations.map(r=>r.sessionId),['parent','child']);
  for(const input of registrations){
    const peer=store.register(input),route=store.endpoint(peer.id)!;
    assert.equal(peer.rootPeerId,root.id);
    assert.deepEqual(route.native,endpoint.native);
    assert.equal(route.pid,null);
    assert.equal(route.procStart,null);
  }
  adapter.observeUserEndpoint(root,{...endpoint,deliveryRevision:'new'});
  assert.equal((await discover()).size,0);
  rpc.close();
  assert.equal((await discover()).size,0);
  assert.deepEqual(requests.map(r=>r.method),['thread/loaded/list','thread/list']);
  assert.equal(connect.mock.callCount(),0);
});

test('用户窗口缺少原生身份、物理连接更换或目录把另一根列作子代理时均不传递进程代次',async t=>{
  const {adapter,root,endpoint,rpc,discover,requests,registrations}=fixture(t,false,({method})=>
    ({data:method==='thread/loaded/list'?['root','other','child']:[child('child','other'),child('other')]}));
  adapter.observeUserEndpoint({...root,id:'second',sessionId:'other'},{...endpoint,peerId:'second'});
  assert.equal((await discover()).size,0);
  const missing={...endpoint,native:undefined};
  adapter.observeUserEndpoint(root,missing);
  assert.equal((await adapter.discoverTurnChildren(root,missing)).size,0);
  adapter.observeUserEndpoint(root,{...endpoint,native:{...endpoint.native!,procStart:'changed'}});
  assert.equal((await discover()).size,0);
  adapter.observeUserEndpoint(root,endpoint);
  const replacement=new CodexNativeRpc(()=>assert.fail('不能沿用旧连接的窗口身份'),()=>{},endpoint.address);
  adapter['installPool'](endpoint.address,replacement);
  rpc.close();
  assert.equal((await discover()).size,0);
  assert.deepEqual(requests.map(r=>r.method),['thread/loaded/list','thread/list']);
  assert.deepEqual(registrations,[]);
});

test('专用连接上较新的开轮事件优先于目录空闲状态，主订阅撤销后停止发现',async t=>{
  let started:()=>void;
  const {adapter,endpoint,rpc,discover,registrations,requests}=fixture(t,true,({method})=>{
    if(method==='thread/loaded/list')return{data:['root','child']};
    started();return{data:[child('child','root','idle')]};
  });
  started=()=>rpc.receive({method:'turn/started',params:{threadId:'child',turn:{id:'new-turn'}}});
  assert.deepEqual(await discover(),new Set(['child']));
  assert.equal(registrations[0]?.state,'busy');
  adapter['ownedRoutes'].revoke(endpoint.address,'root',rpc);
  assert.equal((await discover()).size,0);
  assert.deepEqual(requests.map(r=>r.method),['thread/loaded/list','thread/list']);
});

for(const loss of ['主订阅替换','后台换代','交接后重开','停用','子代理卸载'] as const)
  test('目录读取期间发生'+loss+'时丢弃旧结果',async t=>{
    let invalidate:()=>void;
    const {adapter,root,endpoint,rpc,home,runtime,discover,registrations}=fixture(t,true,({method})=>{
      if(method==='thread/loaded/list')return{data:['root','child']};
      invalidate();return{data:[child('child')]};
    });
    invalidate=()=>{
      if(loss==='主订阅替换')adapter['ownedRoutes'].subscribed({peer:root,endpoint},rpc);
      if(loss==='后台换代')saveManagedRuntime(home,{...runtime!,procStart:'next'});
      if(loss==='交接后重开')adapter.pauseHandoff().resume();
      if(loss==='停用')adapter.setEnabled(root,endpoint,false);
      if(loss==='子代理卸载')rpc.receive({method:'thread/unloaded',params:{threadId:'child'}});
    };
    assert.equal((await discover()).size,0);
    assert.deepEqual(registrations,[]);
  });

test('根线程未加载或加载清单无法完整分页时，不读取目录或补登记',async t=>{
  let pages=0;
  const {discover,requests,registrations}=fixture(t,false,()=>++pages===1?{data:['child']}:
    {data:['root','child'],nextCursor:String(pages)});
  assert.equal((await discover()).size,0);
  await assert.rejects(discover(),{code:'restart_verification_failed'});
  assert.equal(pages,11);
  assert.ok(requests.every(r=>r.method==='thread/loaded/list'));
  assert.deepEqual(registrations,[]);
});

function turnReply({method,params}:RpcMessage){
  switch(method){
    case 'thread/loaded/list':return{data:['root','parent','child']};
    case 'thread/list':return{data:[child('parent','root','idle'),child('child','parent')]};
    case 'thread/read':
    case 'thread/resume':return{thread:params.threadId==='root'?
      {id:'root',cwd:process.cwd(),status:{type:'active'}}:child('child','parent','idle')};
    case 'thread/turns/list':return{data:[{id:'previous',status:params.threadId==='root'?'inProgress':'interrupted'}]};
    case 'turn/interrupt':return{};
    case 'turn/start':return{turn:{id:'next'}};
    default:assert.fail('意外的原生请求 '+method);
  }
}

async function childTarget({discover,registrations,store,target}:ReturnType<typeof fixture>){
  assert.deepEqual(await discover(),new Set(['child']));
  store.register(registrations[0]!);
  const peer=store.register(registrations[1]!);
  return{...target,peer,endpoint:store.endpoint(peer.id)!,lineage:['child','parent','root']};
}

for(const owned of [false,true])test((owned?'专用后台':'未订阅用户窗口')+'可以中断主轮并续跑没有独立订阅的多级子代理',async t=>{
  const context=fixture(t,owned,turnReply),{adapter,root,endpoint,target,requests}=context;
  const nested=await childTarget(context);
  assert.equal(adapter.hasSubscription(root,endpoint),owned);
  assert.equal(adapter.hasSubscription(nested.peer,nested.endpoint),false);
  await adapter.withTurnControl(target,async control=>{
    await control.read();
    await control.interrupt('previous',()=>{},()=>{});
  });
  const started=await adapter.withTurnControl(nested,async control=>{
    await control.read();
    if(!owned)adapter.observeUserEndpoint(root,{...endpoint,seenAt:endpoint.seenAt+1});
    return control.start('继续',()=>{},()=>{});
  });
  assert.equal(started,'next');
  assert.deepEqual(requests.filter(r=>r.method?.startsWith('turn/')).map(r=>[r.method,r.params.threadId]),
    [['turn/interrupt','root'],['turn/start','child']]);
  assert.ok(requests.every(r=>r.method!=='thread/resume'));
});

test('仅有实际用户根订阅时仍可控制该根，其他已知窗口不触发全局目录回退',async t=>{
  const {adapter,root,endpoint,target,rpc,discover,requests}=fixture(t,false,request=>
    request.method==='thread/loaded/list'?{data:['root','other','parent','child']}:turnReply(request));
  adapter.removeAllListeners('register');
  adapter['userSenders'].delete(rpc);
  await adapter.observeActive(root,endpoint);
  assert.equal(adapter.hasSubscription(root,endpoint),true);
  adapter.observeUserEndpoint({...root,id:'sibling',sessionId:'other'},{...endpoint,peerId:'sibling'});
  assert.deepEqual(await discover(),new Set(['child']));
  assert.equal(requests.filter(r=>r.method==='thread/list').length,1);
  await adapter.withTurnControl(target,async control=>{
    await control.read();
    await control.interrupt('previous',()=>{},()=>{});
  });
  assert.equal(requests.at(-1)?.method,'turn/interrupt');
});

const held={code:'owned_subscription_waiting',uncertain:false};

test('同址连接不能继承排队中的操作，缺少本连接的根代次时也不能读取旧目标',async t=>{
  const context=fixture(t,false,turnReply),{adapter,root,endpoint,target,rpc}=context;
  const nested=await childTarget(context);
  const queued=adapter.withTurnControl(target,control=>control.read());
  const replacement=new CodexNativeRpc(()=>assert.fail('不得访问同址替代连接'),()=>{},endpoint.address);
  adapter['installPool'](endpoint.address,replacement);
  adapter.observeUserEndpoint(root,endpoint);
  await assert.rejects(queued,held);
  rpc.close();
  adapter['userSenders'].delete(replacement);
  await assert.rejects(adapter.withTurnControl(nested,control=>control.read()),held);
  adapter.observeUserEndpoint(root,{...endpoint,native:undefined});
  await assert.rejects(adapter.withTurnControl(target,control=>control.read()),held);
  adapter.observeUserEndpoint(root,{...endpoint,native:{...endpoint.native!,procStart:'next'}});
  await assert.rejects(adapter.withTurnControl(nested,control=>control.read()),held);
});

for(const loss of ['用户根换代','主线路更换','祖先卸载','祖先确认为其他用户窗口','专用主订阅撤销'] as const)
  test('读取子代理后发生'+loss+'时不提交续跑',async t=>{
    const context=fixture(t,loss==='专用主订阅撤销',turnReply),{adapter,root,endpoint,rpc,requests}=context;
    const nested=await childTarget(context);
    await assert.rejects(adapter.withTurnControl(nested,async control=>{
      await control.read();
      if(loss==='用户根换代')adapter.observeUserEndpoint(root,{...endpoint,native:{...endpoint.native!,procStart:'next'}});
      if(loss==='主线路更换')adapter.observeUserEndpoint(root,{...endpoint,deliveryRevision:'next'});
      if(loss==='祖先卸载')rpc.receive({method:'thread/unloaded',params:{threadId:'parent'}});
      if(loss==='祖先确认为其他用户窗口')adapter.observeUserEndpoint({...root,id:'other',sessionId:'parent'},{...endpoint,peerId:'other'});
      if(loss==='专用主订阅撤销')adapter['ownedRoutes'].revoke(endpoint.address,'root',rpc);
      await control.start('继续',()=>{},()=>assert.fail('不能进入提交阶段'));
    }),held);
    assert.equal(requests.at(-1)?.method,'thread/turns/list');
  });
