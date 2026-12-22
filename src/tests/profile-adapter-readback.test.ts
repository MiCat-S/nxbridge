import assert from 'node:assert/strict';
import type {ChildProcess} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {EventEmitter} from 'node:events';
import {appendFileSync,renameSync,writeFileSync} from 'node:fs';
import path from 'node:path';
import {PassThrough} from 'node:stream';
import test, {type TestContext} from 'node:test';
import {DEFAULT_CONFIG} from '../config/defaults.js';
import {AgyAdapter} from '../hosts/agy/adapter.js';
import type {Runtime} from '../hosts/agy/adapter-runtime.js';
import {scopeKey} from '../hosts/agy/runtime-record.js';
import {agyFrame,AgyStdio} from '../hosts/agy/stdio.js';
import {CodexAdapter} from '../hosts/codex/adapter.js';
import {CodexNativeRpc} from '../hosts/codex/codex-native-rpc.js';
import type {CodexOwnedRoutes} from '../hosts/codex/codex-owned-routes.js';
import type {CodexTierCheckpoint} from '../hosts/host-contract.js';
import {saveManagedRuntime,type ManagedRuntime} from '../hosts/managed-runtimes.js';
import {managedMarker} from '../install/installation.js';
import type {RpcMessage} from '../ipc/rpc.js';
import {readBytesByFamily} from '../shared/workload.js';
import type {Endpoint,Peer} from '../types.js';
import {temporary} from './support/temporary.js';

function member(host:'codex'|'agy',cwd:string):Peer{
  return{id:'member',sessionId:'session',host,cwd,name:host,kind:'root',parentId:null,
    owner:'nxbridge',state:'ready',permission:'prompting',updatedAt:1};
}

function codex(t:TestContext,respond:(rpc:CodexNativeRpc,request:RpcMessage,calls:readonly string[],peer:Peer)=>void,address='test://profile'){
  const home=temporary(t),peer=member('codex',home),adapter=new CodexAdapter(DEFAULT_CONFIG,home);
  t.after(()=>adapter.close());
  const endpoint:Endpoint={peerId:peer.id,active:true,mode:'app-server',address,epoch:'ep',
    runtimeId:randomUUID(),pid:process.pid,procStart:'fixture',seenAt:1,deliveryRevision:'first'};
  const runtime:ManagedRuntime={id:endpoint.runtimeId!,kind:'owned',owner:managedMarker(home),peerId:peer.id,
    sessionId:peer.sessionId!,state:'ready',endpoint:endpoint.address,pid:endpoint.pid!,procStart:endpoint.procStart!,createdAt:1};
  saveManagedRuntime(home,runtime);
  const calls:string[]=[];
  const owner=adapter as unknown as {installPool(address:string,rpc:CodexNativeRpc,runtime:ManagedRuntime):void;ownedRoutes:CodexOwnedRoutes};
  const connect=()=>{
    const rpc=new CodexNativeRpc(request=>{
      calls.push(request.method!);respond(rpc,request,calls,peer);
    },()=>{},endpoint.address);
    owner.installPool(endpoint.address,rpc,runtime);
    owner.ownedRoutes.subscribed({peer,endpoint},rpc);
    return rpc;
  };
  let rpc=connect();
  return{home,peer,adapter,endpoint,runtime,calls,get rpc(){return rpc;},
    reconnect:()=>{rpc=connect();},renew:()=>owner.ownedRoutes.subscribed({peer,endpoint},rpc)};
}

for(const operation of ['turn/started','observe','observeActive','inspectThread','attach'] as const)
test('Codex 原连接重订后只接受本次订阅的线程观察，'+operation,async t=>{
  const {adapter,peer,endpoint,runtime,calls,rpc,renew}=codex(t,(rpc,request,calls,peer)=>{
    const stale=calls.length===1;
    const thread={id:peer.sessionId,cwd:peer.cwd,model:stale?'old':'current',reasoningEffort:'high',
      status:{type:stale&&operation==='attach'?'notLoaded':'idle'}};
    rpc.receive({id:request.id,result:{thread}});
    if(stale)renew();
  },'unix://profile');

  if(operation!=='turn/started')adapter.bindOwnedRoutes(()=>({peer,endpoint}));
  const profiles:string[]=[],registered:string[]=[];
  adapter.on('profile',(_id,value)=>profiles.push(value.model));
  adapter.on('register',value=>registered.push(value.model));
  const read=async()=>{
    switch(operation){
      case 'turn/started':
        rpc.receive({method:operation,params:{threadId:peer.sessionId,turn:{id:'turn-'+calls.length}}});
        await Promise.all((adapter as unknown as {observing:Set<Promise<unknown>>}).observing);
        return;
      case 'observe':return adapter.observe(peer,endpoint);
      case 'observeActive':return adapter.observeActive(peer,endpoint);
      case 'inspectThread':return (await adapter.inspectThread(runtime,peer.sessionId!))?.model;
      case 'attach':await adapter.attach({...peer,state:'unknown'},endpoint);return;
    }
  };
  if(operation==='attach')await assert.rejects(read(),{code:'owned_subscription_waiting'});
  else assert.equal(await read(),undefined);
  assert.deepEqual(profiles,[]);assert.deepEqual(registered,[]);
  assert.ok(adapter.hasSubscription(peer,endpoint),'迟到的未加载状态不能撤销新订阅');
  assert.equal(await read(),operation==='inspectThread'?'current':undefined);
  assert.deepEqual(profiles,operation==='turn/started'?['current']:[]);
  assert.deepEqual(registered,operation==='inspectThread'?[]:['current']);
  assert.deepEqual(calls,['thread/read','thread/read']);
});

test('Codex 原连接重订后立即撤销命令 hook 的旧线程证明',async t=>{
  const {adapter,peer,endpoint,home,rpc,renew}=codex(t,(connection,request)=>{
    connection.receive({id:request.id,result:{thread:{id:peer.sessionId,path:file,status:{type:'active'}}}});
  });
  const file=path.join(home,'session.jsonl');
  writeFileSync(file,JSON.stringify({type:'session_meta',payload:{id:peer.sessionId}})+'\n','utf8');
  (adapter as unknown as {observedConfigHomes:WeakMap<CodexNativeRpc,string>}).observedConfigHomes.set(rpc,home);
  const verified=await adapter.verifyHookThread(endpoint.address,peer.sessionId!,home,file,{pid:process.pid,procStart:'fixture'},performance.now()+1500);
  assert.ok(verified);assert.equal(verified(),true);
  renew();
  assert.equal(verified(),false);
});

test('Codex 线程发现只合并同一订阅的读取，旧回执不占用新订阅的读取机会',async t=>{
  t.mock.timers.enable({apis:['Date'],now:Date.now()});
  const replies:((model:string)=>void)[]=[],registered:string[]=[];
  const {adapter,peer,endpoint,renew}=codex(t,(rpc,request,_calls,peer)=>{
    replies.push(model=>rpc.receive({id:request.id,result:{thread:{id:peer.sessionId,cwd:peer.cwd,status:{type:'idle'},model}}}));
  });
  adapter.bindOwnedRoutes(()=>({peer,endpoint}));
  adapter.on('register',value=>registered.push(value.model));
  const discover=()=>(adapter as unknown as {discoverThread(address:string,id:string):Promise<void>})
    .discoverThread(endpoint.address,peer.sessionId!);
  const stale=discover();
  renew();
  const current=discover();
  assert.equal(discover(),current);
  assert.equal(replies.length,2);
  replies[1]!('current');await current;
  replies[0]!('old');await stale;
  await discover();
  assert.equal(replies.length,2);
  renew();
  const next=discover();
  assert.equal(replies.length,3);
  replies[2]!('next');await next;
  assert.deepEqual(registered,['current','next']);
});

for(const [label,write,change] of [
  ['只读回执后紧随卸载',false,'unload'],
  ['提交后的读回紧随卸载',true,'unload'],
  ['提交后只返回未加载的历史线程',true,'history'],
  ['只读回执时原连接重新订阅',false,'renew'],
  ['已提交后读回时原连接重新订阅',true,'renew'],
] as const)test('Codex 无档位的模型核验不能采用旧订阅的读数，'+label,async t=>{
  const {adapter,peer,endpoint,calls,renew}=codex(t,(rpc,request,calls,peer)=>{
    const finalRead=request.method==='thread/read'&&(!write||calls.includes('thread/settings/update'));
    const thread={id:peer.sessionId,model:finalRead?'chosen':'old',status:{type:finalRead&&change==='history'?'notLoaded':'idle'}};

    rpc.receive({id:request.id,result:request.method==='thread/read'?{thread}:{}});
    if(finalRead&&change==='unload')rpc.receive({method:'thread/unloaded',params:{threadId:peer.sessionId}});
    if(finalRead&&change==='renew')renew();
  });
  if(write)await assert.rejects(adapter.setProfile(peer,endpoint,{model:'chosen'},()=>{}),{uncertain:true});
  else await assert.rejects(adapter.readProfile(peer,endpoint,()=>{}),{code:'owned_subscription_waiting'});
  assert.deepEqual(calls,write?['thread/read','thread/settings/update','thread/read']:['thread/read']);
});


function tierSession(t:TestContext,dropAck=false){
  const route={name:'tier.jsonl'},current={model:'chosen',effort:'high'};
  const f=codex(t,(rpc,request,_calls,peer)=>{
    if(dropAck&&request.method==='thread/settings/update'){rpc.disconnected('设置已发出，回执前断连');return;}
    const thread={id:peer.sessionId,path:path.join(peer.cwd,route.name),status:{type:'idle'},
      model:current.model,reasoningEffort:current.effort};
    rpc.receive({id:request.id,result:request.method==='thread/read'?{thread}:{}});
  });
  Object.assign(f.peer,current,{serviceTier:null});
  f.adapter.modelProfile=()=>({serviceTier:'fast'});
  const file=()=>path.join(f.home,route.name);
  const header=(id=f.peer.sessionId)=>JSON.stringify({type:'session_meta',payload:{id}})+'\n';
  const line=(tier:string)=>JSON.stringify({type:'event_msg',payload:{type:'thread_settings_applied',thread_id:f.peer.sessionId,
    thread_settings:{model:current.model,reasoning_effort:current.effort,service_tier:tier,permission_profile:{type:'disabled'},
      approval_policy:'never',approvals_reviewer:'user'}}})+'\n';

  const tail=JSON.stringify({type:'response_item',payload:{type:'message',role:'assistant',content:['旧'.repeat(256)]}})+'\n';
  const initial=header()+line('default')+tail;
  writeFileSync(file(),initial,'utf8');
  const set=async()=>{
    let checkpoint:CodexTierCheckpoint|undefined;
    const result=f.adapter.setProfile(f.peer,f.endpoint,{serviceTier:'fast'},()=>{},{beforeSubmit:value=>{checkpoint=value;}});
    if(dropAck){await assert.rejects(result,{uncertain:true});f.reconnect();}
    else assert.equal((await result).serviceTier,null);
    assert.ok(checkpoint,'写出前必须保存本次设置的历史边界');
    return JSON.parse(JSON.stringify(checkpoint)) as CodexTierCheckpoint;
  };
  const publish=()=>appendFileSync(file(),line('priority'),'utf8');
  return{...f,set,publish,route,file,initial,line,header};
}

test('Codex 两次显式查询交错时，已失效的查询不消费晚到的档位',async t=>{
  const {adapter,peer,endpoint,calls,set,publish}=tierSession(t),checkpoint=await set();
  publish();
  const count=calls.length;
  let current=true;
  const previous=adapter.publishedTier(peer,endpoint,true,{checkpoint,current:()=>current});
  current=false;
  const latest=adapter.publishedTier(peer,endpoint,true,{checkpoint,current:()=>true});
  assert.deepEqual(await Promise.all([previous,latest]),[undefined,'fast']);
  assert.equal(calls.length,count,'补读档位不发送原生请求');
});

for(const change of ['查询失效','同连接重订'] as const)
test('Codex 自动补读期间'+change+'，旧回执不耗掉当前机会',async t=>{
  const {adapter,peer,endpoint,set,publish,renew}=tierSession(t),checkpoint=await set();
  publish();
  let current=true;
  const pending=adapter.publishedTier(peer,endpoint,false,{checkpoint,current:()=>current});
  if(change==='查询失效')current=false;else renew();
  assert.equal(await pending,undefined);
  assert.equal(await adapter.publishedTier(peer,endpoint,false,{checkpoint,current:()=>true}),'fast');
});

for(const change of ['投递代次改变','同连接重订'] as const)
test('Codex 未发布时自动补读只有一次，'+change+'后可再读一次',async t=>{
  const {adapter,peer,endpoint,set,publish,renew}=tierSession(t),checkpoint=await set();
  const check=(route:Endpoint)=>adapter.publishedTier(peer,route,false,{checkpoint,current:()=>true});
  assert.equal(await check(endpoint),undefined);
  publish();
  assert.equal(await check(endpoint),undefined);
  if(change==='同连接重订')renew();
  assert.equal(await check(change==='投递代次改变'?{...endpoint,deliveryRevision:'next'}:endpoint),'fast');
});

for(const mode of ['模型读回','显式补读'] as const)
test('Codex 设置回执丢失后，重连'+mode+'只接受写出后的档位，即使此前模型和强度相同',async t=>{
  const {adapter,peer,endpoint,set,publish,calls}=tierSession(t,true);
  const checkpoint=await set();
  const read=()=>adapter.readProfile(peer,endpoint,()=>{},checkpoint);
  assert.deepEqual(await read(),{model:'chosen',effort:'high',serviceTier:null});
  const tier=()=>adapter.publishedTier(peer,endpoint,true,{checkpoint,current:()=>true});
  if(mode==='显式补读')assert.equal(await tier(),undefined);
  publish();
  assert.equal(mode==='模型读回'?(await read()).serviceTier:await tier(),'fast');
  assert.equal(calls.filter(method=>method==='thread/settings/update').length,1);
});

test('Codex 补齐写出前的半行不算新记录，缺少写出边界也不能从普通观察继承档位',async t=>{
  const {adapter,peer,endpoint,file,line,set,publish}=tierSession(t);
  appendFileSync(file(),line('default').trimEnd(),'utf8');
  const checkpoint=await set();
  appendFileSync(file(),'\n','utf8');
  assert.equal((await adapter.readProfile(peer,endpoint,()=>{},checkpoint)).serviceTier,null);
  publish();
  assert.equal((await adapter.readProfile(peer,endpoint,()=>{},null)).serviceTier,null);
  assert.equal(await adapter.publishedTier(peer,endpoint,true,{checkpoint:null,current:()=>true}),undefined);
  assert.equal(await adapter.publishedTier(peer,endpoint,false,{checkpoint,current:()=>true}),'fast');
});

test('Codex 长会话重连后只读头和尾，不为确认已发布的设置遍历正文',async t=>{
  const {adapter,peer,endpoint,file,set,publish}=tierSession(t,true);
  appendFileSync(file(),JSON.stringify({type:'response_item',payload:{type:'message',text:'x'.repeat(1024*1024)}})+'\n','utf8');
  const before=readBytesByFamily.codexSessionProfile,checkpoint=await set();
  publish();
  assert.equal((await adapter.readProfile(peer,endpoint,()=>{},checkpoint)).serviceTier,'fast');
  assert.ok(readBytesByFamily.codexSessionProfile-before<256*1024);
});

for(const change of ['同名文件替换','同文件改名','会话头改变','文件截短','原位改写后重新增长'] as const)
test('Codex 写出后'+change+'，回读和显式补读都不采纳文件中的档位',async t=>{
  const {adapter,peer,endpoint,set,publish,file,route,initial,line,header}=tierSession(t,true);
  const checkpoint=await set(),before=file();
  if(change==='同名文件替换'){
    renameSync(before,before+'.old');writeFileSync(before,initial,'utf8');
  }else if(change==='同文件改名'){
    route.name='new.jsonl';renameSync(before,file());
  }else if(change==='会话头改变')writeFileSync(before,header('foreign')+initial.slice(header().length),'utf8');
  else if(change==='文件截短')writeFileSync(before,header()+line('default'),'utf8');
  else writeFileSync(before,initial.replaceAll('旧','新'),'utf8');
  publish();
  assert.equal((await adapter.readProfile(peer,endpoint,()=>{},checkpoint)).serviceTier,null);
  assert.equal(await adapter.publishedTier(peer,endpoint,true,{checkpoint,current:()=>true}),undefined);
});

const model=(currentValue='a',id='model')=>({type:'select',category:'model',id,currentValue,
  options:[{value:'a',name:'Model A'},{value:'b',name:'Model B'}]});
const effort=(currentValue='low')=>({type:'select',category:'thought_level',id:'effort',currentValue,
  options:[{value:'low',name:'Low'},{value:'high',name:'High'}]});


function gemini(t:TestContext,reply:(configId:string)=>unknown[]){
  const home=temporary(t),peer=member('agy',home),generation='acp';
  const scope={roomId:'room',membershipId:'seat',memberId:peer.id};
  const endpoint:Endpoint={peerId:peer.id,active:true,mode:'agy-acp',address:'agy:'+generation,
    epoch:generation,runtimeId:generation,pid:null,procStart:null,seenAt:1};
  const stdin=new PassThrough(),stdout=new PassThrough(),writes:[string,string][]=[];
  const child=Object.assign(new EventEmitter(),{stdin,stdout}) as unknown as ChildProcess;
  const wire=new AgyStdio(child,async()=>{});
  const adapter=new AgyAdapter(home,{},async()=>assert.fail('夹具不启动原生宿主'));
  const runtime:Runtime={
    record:{version:1,scope,generation,cwd:home,executable:process.execPath,sessionId:peer.sessionId!,ownerMode:'acp',phase:'ready'},
    wire,transcriptRoot:{rawRoot:home,realRoot:home},contextPreferences:{settingsFile:home,override:undefined},
    state:'ready',native:new Map(),options:[],enabled:true,closing:false,configuring:false,cancelling:false,
    promptSent:false,opening:false,activeRoute:true,replaying:false,idleProof:true,backgroundTools:new Map(),completedTools:new Set(),
  };
  const owner=adapter as unknown as {runtimes:Map<string,Runtime>;bindWire(runtime:Runtime):void};
  owner.runtimes.set(scopeKey(scope),runtime);owner.bindWire(runtime);
  t.after(()=>{wire.onDisconnect=undefined;adapter.close();stdin.destroy();stdout.destroy();});
  stdin.on('data',frame=>{
    const {id,method,params}=JSON.parse(frame.toString());
    assert.equal(method,'session/set_config_option');
    writes.push([params.configId,params.value]);
    stdout.write(agyFrame({id,result:{configOptions:reply(params.configId)}}));
  });
  const update=(configOptions:readonly unknown[])=>stdout.write(agyFrame({method:'session/update',params:{sessionId:peer.sessionId,
    update:{sessionUpdate:'config_option_update',configOptions}}}));
  update([model(),effort()]);
  return{adapter,peer,endpoint,update,writes};
}

for(const [label,replacement] of [
  ['无法识别的新类型',[{...model(),type:'future-select'}]],
  ['只解析到部分同名选项',[{...model(),options:[...model().options,{name:'Model B',futureValue:'c'}]}]],
] as const)test('Gemini 替换目录后不能按旧标签或不完整标签写入，'+label,async t=>{
  const {adapter,peer,endpoint,update,writes}=gemini(t,()=>[model('b'),effort()]);
  const change=()=>adapter.setProfile(peer,endpoint,{model:'Model B'},()=>{});
  assert.equal(adapter.readProfile(peer,endpoint)?.model,'a');
  update(replacement);
  await assert.rejects(change(),{code:'agy_profile_unverified'});
  assert.deepEqual(writes,[]);
  update([model(),effort()]);
  assert.equal((await change()).model,'b');
  assert.deepEqual(writes,[['model','b']]);
});

test('Gemini 同一目录的两个模型读数冲突，不能拿首项确认未决请求',t=>{
  const {adapter,peer,endpoint,update}=gemini(t,()=>assert.fail('回读不应提交设置'));
  update([model('b'),model('a','other'),effort()]);
  assert.equal(adapter.readProfile(peer,endpoint)?.model,undefined);
  update([model('a'),effort()]);
  assert.equal(adapter.readProfile(peer,endpoint)?.model,'a');
});

test('Gemini 修改强度后的回执缺少模型时保持未核实',async t=>{
  const {adapter,peer,endpoint,writes}=gemini(t,id=>id==='model'?[model('b'),effort()]:[effort('high')]);
  await assert.rejects(adapter.setProfile(peer,endpoint,{model:'Model B',effort:'High'},()=>{}),
    {code:'agy_profile_unverified',uncertain:true});
  assert.deepEqual(writes,[['model','b'],['effort','high']]);
});

test('Gemini 切换模型后同名强度指向新值，不能改写预检时选定的原生值',async t=>{
  const replacement={...effort(),options:[{value:'low',name:'Low'},{value:'different',name:'High'}]};
  const {adapter,peer,endpoint,writes}=gemini(t,()=>[model('b'),replacement]);
  await assert.rejects(adapter.setProfile(peer,endpoint,{model:'Model B',effort:'High'},()=>{}),
    {code:'agy_profile_unsupported',effectiveProfile:{model:'b',effort:'low'}});
  assert.deepEqual(writes,[['model','b']]);
});
