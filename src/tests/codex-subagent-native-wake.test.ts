import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { DEFAULT_CONFIG } from '../config/defaults.js';
import { CodexAdapter, type CodexThread } from '../hosts/codex/adapter.js';
import type { RpcClient, RpcRequestOptions } from '../ipc/rpc.js';
import { BridgeError, DeliveryError } from '../shared/errors.js';
import { HEALTH_WAKE_NOTICE, type Endpoint, type Peer } from '../types.js';
import { temporary } from './support/temporary.js';

function fixture(t:TestContext){
  const home=temporary(t),adapter=new CodexAdapter(DEFAULT_CONFIG,home),address='unix://'+path.join(home,'native.sock');
  t.after(()=>adapter.close());
  const peer:Peer={id:'peer',host:'codex',kind:'root',owner:'nxbridge',sessionId:'parent',cwd:home,name:'测试',parentId:null,permission:'prompting',state:'ready',updatedAt:0};
  const endpoint:Endpoint={peerId:peer.id,address,epoch:'epoch',mode:'app-server',pid:process.pid,procStart:'测试原生代次',runtimeId:'native-generation',seenAt:0,active:true};
  const thread:CodexThread={id:peer.sessionId!,cwd:home,status:{type:'idle'}},calls:string[]=[];
  const rpc={closed:false,close(){this.closed=true;},request:async(method:string,params:unknown,options:RpcRequestOptions={}):Promise<unknown>=>{
    options.beforeSend?.();
    options.writeAhead?.();
    calls.push(method);
    if(method==='thread/read'){
      assert.deepEqual(params,{threadId:peer.sessionId,includeTurns:false});
      return{thread};
    }
    assert.equal(method,'turn/start');
    assert.deepEqual(params,{threadId:peer.sessionId,input:[{type:'text',text:HEALTH_WAKE_NOTICE}]});
    assert.equal(options.mutation,true);
    return{turn:{id:'实际接收唤醒的轮次'}};
  }};
  (adapter as any).clients.set(address,rpc);
  (adapter as any).attached.add(address+'|'+peer.sessionId);
  (adapter as any).ownedRoutes.subscribed({peer,endpoint},rpc);
  t.mock.method(adapter,'connect',async()=>rpc as unknown as RpcClient);
  return{adapter,endpoint,peer,thread,calls,rpc,wake:(guard:()=>Promise<boolean>=async()=>true,signal?:AbortSignal)=>adapter.wakeSubagents(peer,endpoint,signal,guard)};
}

test('仅已加载空闲父线程收到完成信号并返回原生轮次',async t=>{
  const f=fixture(t);t.mock.method(f.adapter as any,'completionNative',async(endpoint:Endpoint)=>assert.equal(endpoint,f.endpoint));
  assert.equal(await f.wake(async()=>{assert.deepEqual(f.calls,['thread/read']);return true;}),'实际接收唤醒的轮次');
  assert.deepEqual(f.calls,['thread/read','turn/start']);
  assert.equal(f.adapter.hasSubscription(f.peer,f.endpoint),true);
});

test('唤醒握手的身份拒绝标明尚未提交，保留上游已报告的不确定结果',async t=>{
  const f=fixture(t);
  t.mock.method(f.adapter as any,'completionNative',async()=>{});
  const rejected=async()=>{throw new BridgeError('codex_identity_conflict','连接身份冲突');};
  t.mock.method(f.adapter,'connect',rejected);
  t.mock.method(f.adapter as any,'attachThread',rejected);
  const expected={code:'codex_identity_conflict',uncertain:false,phase:'prepare'};
  await assert.rejects(f.wake(),expected);
  await assert.rejects(f.adapter.wake(f.peer,f.endpoint),expected);
  t.mock.method(f.adapter,'connect',async()=>{throw new DeliveryError('codex_identity_changed','结果未知',true);});
  await assert.rejects(f.wake(),{code:'codex_identity_changed',uncertain:true});
  assert.deepEqual(f.calls,[]);
});

test('托管父线程缺少当前订阅时不读取或授权唤醒，旧路由没有 runtimeId 也不能例外',async t=>{
  const f=fixture(t);delete f.endpoint.runtimeId;
  t.mock.method(f.adapter as any,'completionNative',async()=>assert.fail('没有订阅时先保留唤醒，不进入原生准备'));
  assert.equal(f.endpoint.runtimeId,undefined);
  assert.equal(await f.wake(async()=>assert.fail('不能消耗唤醒授权')),undefined);
  assert.deepEqual(f.calls,[]);
});

for(const change of ['取消订阅','更换连接'] as const)test('授权期间'+change+'会撤销完成唤醒许可',async t=>{
  const f=fixture(t);t.mock.method(f.adapter as any,'completionNative',async()=>{});
  assert.equal(await f.wake(async()=>{
    if(change==='取消订阅')(f.adapter as any).ownedRoutes.revoke(f.endpoint.address,f.peer.sessionId);
    else (f.adapter as any).clients.set(f.endpoint.address,{...f.rpc});
    return true;
  }),undefined);
  assert.deepEqual(f.calls,['thread/read']);
});

test('用户窗口仍按原生加载状态核验，托管订阅门禁不改用户窗口行为',async t=>{
  const f=fixture(t);f.peer.owner='user';(f.adapter as any).attached.clear();
  t.mock.method(f.adapter as any,'completionNative',async()=>{});
  assert.equal(await f.wake(),'实际接收唤醒的轮次');
  assert.deepEqual(f.calls,['thread/read','turn/start']);
});

for(const path of ['父线程唤醒','子线程观察'])test(path+'的未加载错误只能结算原读取之后没有重新启动的线程',async t=>{
  const {adapter,endpoint,peer,rpc,wake}=fixture(t);
  t.mock.method(adapter as any,'completionNative',async()=>{});
  const states:string[]=[];
  adapter.on('state',(_id,state)=>states.push(state));
  const child={...peer,kind:'subagent' as const,owner:'user' as const,sessionId:'child',parentId:peer.sessionId};
  const id=path==='子线程观察'?child.sessionId:peer.sessionId!;
  const check=()=>path==='子线程观察'?adapter.observe(child,endpoint):wake();
  let started=true;
  rpc.request=async method=>{
    assert.equal(method,'thread/read');
    if(started)adapter['notify'](endpoint.address,{method:'thread/started',params:{thread:{id,cwd:peer.cwd,status:{type:'idle'}}}});
    throw new BridgeError('-32600','thread not loaded: '+id);
  };
  await check();assert.deepEqual(states,[]);
  started=false;
  await check();assert.deepEqual(states,['offline']);
});

test('活跃、卸载、等待审批或输入的父线程不进入提交守卫',async t=>{
  const f=fixture(t);t.mock.method(f.adapter as any,'completionNative',async()=>{});
  for(const status of [{type:'active'},{type:'notLoaded'},{type:'idle',activeFlags:['waitingForApproval']},{type:'idle',activeFlags:['waitingForUserInput']}]){
    f.thread.status=status;
    assert.equal(await f.wake(async()=>assert.fail('忙碌或卸载的线程不应接受授权')),undefined);
  }
  assert.deepEqual(f.calls,['thread/read','thread/read','thread/read','thread/read']);
});

test('原生代次不匹配、授权拒绝和授权期间的新原生状态阻止提交',async t=>{
  const f=fixture(t);
  await assert.rejects(f.wake(),{code:'wake_route_unverified',uncertain:false});
  assert.deepEqual(f.calls,[]);
  t.mock.method(f.adapter as any,'completionNative',async()=>{});
  assert.equal(await f.wake(async()=>false),undefined);
  assert.equal(await f.wake(async()=>{
    (f.adapter as any).notify(f.endpoint.address,{method:'thread/status/changed',params:{threadId:f.peer.sessionId,status:{type:'active',activeFlags:['waitingForApproval']}}});
    return true;
  }),undefined);
  const controller=new AbortController();
  assert.equal(await f.wake(async()=>{controller.abort();return true;},controller.signal),undefined);
  assert.ok(f.calls.every(method=>method==='thread/read'),'状态事件可能补读元数据，但不能提交任何唤醒');
});

test('原生提交后撤销等待或缺少轮次回执保留结果不确定',async t=>{
  const f=fixture(t);t.mock.method(f.adapter as any,'completionNative',async()=>{});
  const normal=f.rpc.request,controller=new AbortController();
  f.rpc.request=async(method,params,options)=>{
    const response=await normal(method,params,options);
    if(method==='turn/start'){controller.abort();return{};}
    return response;
  };
  await assert.rejects(f.wake(undefined,controller.signal),error=>error instanceof DeliveryError&&error.uncertain);
  await assert.rejects(f.wake(),{code:'wake_result_unknown',uncertain:true});
  assert.deepEqual(f.calls,['thread/read','turn/start','thread/read','turn/start']);
});

test('队列的最后空闲复核只用已有连接，断连、审批或新的原生进展都拒绝',async t=>{
  const f=fixture(t);
  (f.adapter as any).clients.clear();
  assert.equal(await f.adapter.queueWakeReady(f.peer,f.endpoint),false);assert.deepEqual(f.calls,[]);
  (f.adapter as any).clients.set(f.endpoint.address,f.rpc);
  assert.equal(await f.adapter.queueWakeReady(f.peer,f.endpoint),true);
  f.thread.status={type:'active',activeFlags:['waitingForApproval']};
  assert.equal(await f.adapter.queueWakeReady(f.peer,f.endpoint),false);
  f.thread.status={type:'idle'};
  const normal=f.rpc.request;
  f.rpc.request=async(method,params,options)=>{
    const result=await normal(method,params,options);
    (f.adapter as any).notify(f.endpoint.address,{method:'thread/status/changed',params:{threadId:f.peer.sessionId,status:{type:'active'}}});
    return result;
  };
  assert.equal(await f.adapter.queueWakeReady(f.peer,f.endpoint),false);
  f.rpc.closed=true;assert.equal(await f.adapter.queueWakeReady(f.peer,f.endpoint),false);
  assert.ok(f.calls.every(method=>method==='thread/read'));
});
