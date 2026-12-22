import assert from 'node:assert/strict';
import test from 'node:test';
import {randomUUID} from 'node:crypto';
import {appendFileSync,writeFileSync} from 'node:fs';
import path from 'node:path';
import {DEFAULT_CONFIG} from '../config/defaults.js';
import {CodexAdapter} from '../hosts/codex/adapter.js';
import {backendCodexClient} from '../hosts/codex/codex-client-identity.js';
import {CodexNativeRpc} from '../hosts/codex/codex-native-rpc.js';
import {canOrderPermission,drainPermissionQueue,permissionRejection,permissionWriter,permissionWriterExited} from '../hosts/codex/codex-permission-order.js';
import {readTakeoverPolicy} from '../hosts/codex/codex-takeover-permission.js';
import {saveManagedRuntime,type ManagedRuntime} from '../hosts/managed-runtimes.js';
import type {TakeoverRestoreIntent} from '../hosts/takeover-permission.js';
import {managedMarker} from '../install/installation.js';
import type {RpcMessage} from '../ipc/rpc.js';
import {BridgeError,DeliveryError} from '../shared/errors.js';
import {Store} from '../storage/store.js';
import {registration} from './support/registration.js';
import {temporary} from './support/temporary.js';

const disabled='turn settings updates require the step_model_switching feature';
async function connection(version:string,respond:(message:RpcMessage)=>RpcMessage){
  const rpc=new CodexNativeRpc(request=>{
    if(request.id===undefined)return;
    const response=request.method==='initialize'?{result:{userAgent:'codex-tui/'+version+' (test)'}}:respond(request);
    queueMicrotask(()=>rpc.receive({id:request.id,...response}));
  },()=>{},'test://permission-order');
  await backendCodexClient(async()=>rpc);
  return rpc;
}

for(const version of ['0.166.0','0.177.3','0.177.4'])test('顺序探针不带设置，只有目标不在或精确的功能拒绝才能确认队列顺序 '+version,async t=>{
  const requests:RpcMessage[]=[];
  let reply:RpcMessage={result:{status:'targetUnavailable'}};
  const rpc=await connection(version,request=>{requests.push(request);return reply;});
  t.after(()=>rpc.close());
  const permit={},guards:string[]=[];
  rpc.threadGuard=(method,id)=>{guards.push(method+' '+id);return permit;};
  const probe=()=>drainPermissionQueue(rpc,'thread',()=>{});
  await probe();
  reply={error:{code:-32600,message:disabled}};await probe();
  for(const invalid of [{result:{status:'applied'}},{error:{code:-32600,message:disabled+'.'}},
    {error:{code:-32600,message:disabled,data:{uncertain:true}}},{error:{code:-32602,message:disabled}}]){
    reply=invalid;await assert.rejects(probe(),BridgeError);
  }
  assert.equal(requests.length,6);assert.equal(guards.length,requests.length);
  assert.ok(guards.every(call=>call==='turn/settings/update thread'));
  for(const {method,params} of requests){
    assert.equal(method,'turn/settings/update');assert.deepEqual(Object.keys(params).sort(),['threadId','turnId']);
    assert.equal(params.threadId,'thread');assert.match(params.turnId,/^nxbridge-order-/);
  }
  reply={result:{status:'targetUnavailable'}};
  let checks=0;
  await assert.rejects(drainPermissionQueue(rpc,'thread',()=>{if(++checks>1)throw new BridgeError('session_changed','原生代次已换');}),
    {code:'session_changed'});
});

test('未核实的握手版本不发送顺序探针',async t=>{
  let requests=0;
  for(const version of ['0.166.0-preview','0.177.3-dev','0.177.4-preview','0.177.4+local','0.177.5']){
    const rpc=await connection(version,()=>{requests++;return{result:{status:'targetUnavailable'}};});
    t.after(()=>rpc.close());
    await assert.rejects(drainPermissionQueue(rpc,'thread',()=>{}),{code:'permission_order_unsupported'},version);
  }
  assert.equal(requests,0);
});

test('脱离合作关系后凭原订阅核对原线程，不恢复写许可或补发设置',async t=>{
  const home=temporary(t),store=new Store(':memory:'),adapter=new CodexAdapter(DEFAULT_CONFIG,home);
  t.after(()=>{adapter.close();store.close();});
  const id='original',peer=store.updatePeer(store.register(registration('codex',id)).id,{owner:'nxbridge',state:'ready'});
  const endpoint={...store.endpoint(peer.id)!,runtimeId:randomUUID(),pid:process.pid,procStart:'generation'};
  const runtime:ManagedRuntime={kind:'owned',owner:managedMarker(home),id:endpoint.runtimeId,peerId:peer.id,sessionId:id,
    dedicated:true,state:'ready',endpoint:endpoint.address,pid:endpoint.pid,procStart:endpoint.procStart,createdAt:1};
  saveManagedRuntime(home,runtime);
  const file=path.join(home,'history.jsonl'),requests:RpcMessage[]=[];
  const event=(type:string,payload:unknown)=>JSON.stringify({type,payload})+'\n';
  const applied=(policy:string)=>event('event_msg',{type:'thread_settings_applied',thread_id:id,thread_settings:{
    approval_policy:policy,approvals_reviewer:'user',cwd:home,runtime_workspace_roots:[home],permission_profile:{type:'disabled'},
  }});
  writeFileSync(file,event('session_meta',{id})+applied('never'),'utf8');
  const {evidence:before}=await readTakeoverPolicy(file,id);
  const rpc=await connection('0.177.4',request=>{
    requests.push(request);
    return{result:request.method==='thread/read'?{thread:{id,path:file,status:{type:'idle'}}}:{status:'targetUnavailable'}};
  });
  const internals=adapter as any;
  internals.installPool(endpoint.address,rpc,runtime);internals.ownedRoutes.subscribed({peer,endpoint},rpc);
  const intent={at:Date.now(),before,writer:permissionWriter(runtime,internals.takeoverConnection(rpc))};

  adapter.bindOwnedRoutes(()=>undefined,()=> 'another-session');
  const target={...peer,owner:'user' as const};
  const probe=(readOnly=true,request=intent)=>adapter.probeTakeoverPermission(target,endpoint,before,()=>{},
    ()=>assert.fail('只读期间不能提交任何设置'),readOnly,request,undefined,true);
  assert.equal(adapter.takeoverProbeGeneration(target,endpoint),undefined);
  assert.ok(adapter.takeoverProbeGeneration(target,endpoint,intent));
  assert.equal(adapter.takeoverProbeGeneration(target,{...endpoint,epoch:'next'},intent),undefined);
  await assert.rejects(probe(false),{code:'session_changed'});
  await assert.rejects(probe(true,{...intent,writer:{...intent.writer,pid:process.pid+1}}),{code:'policy_unverified'});
  assert.equal(requests.length,0);
  await assert.rejects(probe(),{code:'policy_unverified'});
  appendFileSync(file,applied('on-request'),'utf8');
  assert.equal((await probe()).policy.approval,'on-request');
  assert.deepEqual(requests.map(request=>request.method),Array(2).fill(['thread/read','turn/settings/update','thread/read']).flat());
  await assert.rejects(rpc.request('thread/settings/update',{threadId:id,model:'forbidden'}),{code:'owned_subscription_waiting'});
  internals.ownedRoutes.revoke(endpoint.address,id,rpc);
  await assert.rejects(probe(),{code:'owned_subscription_waiting'});
  assert.equal(requests.length,6);
});

test('旧版意图需独占证明，写入者身份或连接换代不能靠新探针补齐',async()=>{
  const runtime:ManagedRuntime={kind:'owned',owner:'nxbridge',id:'native',endpoint:'test',state:'ready',createdAt:1,
    pid:2024,procStart:'generation'};
  const intent:TakeoverRestoreIntent={at:1,before:{sessionId:'thread',cwd:process.cwd(),roots:[],file:'session',offset:2,
    policy:{approval:'never',reviewer:'user',sandbox:{type:'managed'},active:null}}};
  assert.equal(canOrderPermission(intent,runtime,'initial',false),false);
  assert.equal(canOrderPermission(intent,runtime,'initial',true),true);
  intent.writer=permissionWriter(runtime,'initial');
  assert.equal(canOrderPermission(intent,runtime,'initial',false),true);
  assert.equal(canOrderPermission(intent,runtime,'reconnected',true),false);
  intent.enqueued=true;
  for(const change of [{id:'other'},{pid:2025},{procStart:'later'}])
    assert.equal(canOrderPermission(intent,{...runtime,...change},'initial',true),false);
  intent.writer.scope=undefined;
  assert.equal(canOrderPermission(intent,runtime,'reconnected',true),false);
  assert.equal(await permissionWriterExited(intent),false);
});

test('即时和迟到的设置错误都不能把传输不确定性转为明确拒绝',()=>{
  for(const [code,uncertain,rejection] of [[-32001,false,'-32001'],[-32001,true,undefined],['disconnected',false,undefined]] as const){
    assert.equal(permissionRejection(new DeliveryError(String(code),'设置请求',uncertain)),rejection);
    assert.equal(permissionRejection({code,message:'设置请求',data:{uncertain}}),rejection);
  }
});

test('设置超时后只接受原连接原订阅的一次迟到入队回执',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  for(const replaced of [false,true]){
    const changes:RpcMessage[]=[];
    const rpc=new CodexNativeRpc(request=>{
      if(request.method==='thread/settings/update'){changes.push(request);return;}
      queueMicrotask(()=>rpc.receive({id:request.id,result:{data:request.method==='thread/loaded/list'?['thread']:[]}}));
    },()=>{},'test://permission-late');
    t.after(()=>rpc.close());
    let permit={},received=0;
    rpc.threadGuard=()=>permit;
    const timeout=assert.rejects(rpc.request('thread/settings/update',{threadId:'thread'},
      {timeout:1,mutation:true,onLateSuccess:()=>{received++;}}),{code:'timeout',uncertain:true});
    t.mock.timers.tick(1);await timeout;
    if(replaced)permit={};
    for(let i=0;i<2;i++)rpc.receive({id:changes[0]!.id,result:{}});
    assert.equal(received,replaced?0:1);assert.equal(changes.length,1);
  }
});
