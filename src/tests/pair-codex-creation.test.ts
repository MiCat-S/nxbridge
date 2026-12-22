import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdirSync} from 'node:fs';
import path from 'node:path';
import test, {type TestContext} from 'node:test';
import {CodexAdapter} from '../hosts/codex/adapter.js';
import {runtimeFor,saveManagedRuntime} from '../hosts/managed-runtimes.js';
import {managedMarker} from '../install/installation.js';
import type {RpcClient} from '../ipc/rpc.js';
import {forgetOwnedProcess} from '../process/owned-processes.js';
import {DeliveryError} from '../shared/errors.js';
import {atomicJson} from '../shared/files.js';
import {fixture,lifecycle} from './support/broker-fixture.js';
import {completedContainer} from './unknown-container-fixture.js';

test('明确选择创建 Codex 后提交断连，巡检等原代次退出后向原成员投递一次原稿',async t=>{
  const {broker,store,c,codex}=fixture(t,{implicit:'on-demand',compatibilityWake:'strict'});
  const home=broker.home,native=new CodexAdapter(broker.config,home),runtimeId=randomUUID(),pid=2147483647;
  t.after(()=>native.close());
  let now=Date.now(),exited=false;
  t.mock.method(Date,'now',()=>now);

  const signals=t.mock.method(process,'kill',(id:number)=>{
    if(id===pid)throw Object.assign(Error('模拟宿主进程'),{code:exited?'ESRCH':'EIO'});
    return true;
  });
  t.mock.method(native as unknown as {creationBoot():Promise<undefined>},'creationBoot',async()=>undefined);
  const starts:string[]=[];
  native.ensureEndpoint=async(_cwd,peerId,_source,_session,_home,guard)=>{
    await guard?.(()=>{});
    if(starts.length)return 'unix://recovered-codex';
    const endpoint='ws://127.0.0.1:45550';
    saveManagedRuntime(home,{id:runtimeId,owner:managedMarker(home),kind:'owned',state:'ready',peerId,endpoint,
      dedicated:true,authenticatedLoopback:true,pid,procStart:'1',createdAt:now});
    return endpoint;
  };
  native.connect=async endpoint=>({request:async(method:string)=>{
    if(method==='thread/loaded/list')return {data:[]};
    if(method!=='thread/start')return {};
    starts.push(endpoint);
    if(starts.length===1)throw new DeliveryError('disconnected','线程创建已提交，未收到线程编号',true);
    return {thread:{id:'recovered',cwd:c.cwd,status:{type:'idle'}},approvalPolicy:'on-request',approvalsReviewer:'auto_review',sandbox:{type:'workspaceWrite'}};
  }}) as RpcClient;
  t.mock.method(codex,'create',native.create.bind(native));
  const releases=t.mock.method(codex,'releaseRuntime',native.releaseRuntime.bind(native));

  const actor={host:'claude',sessionId:c.sessionId!,callId:'明确新建'},message='保留并只投递一次的原稿';
  const selection=await broker.dispatch('send',{actor,message}) as {status:string;selection_id:string};
  assert.equal(selection.status,'selection_required');
  const saved=await broker.dispatch('pair.selection.commit',{actor,selection_id:selection.selection_id,action:'create'}) as {message_id:string;status:string};
  const pair=store.pairFor(c.id)!,id=pair.codex,original=runtimeFor(home,{id:runtimeId})!.value;
  assert.equal(saved.status,'launch_precondition');
  assert.ok(original.unregisteredCreation?.attempt);
  assert.equal(original.peerId,id);
  assert.equal(original.sessionId,undefined);
  assert.equal(store.peer(id).sessionId,null);
  assert.equal(store.peer(id).launchFailure?.code,'disconnected');

  const patrol=async()=>{await broker.pump();await lifecycle(broker).recoveryWork(id);};
  await patrol();
  assert.equal(starts.length,1);
  assert.equal(store.message(saved.message_id).attempts,0);
  assert.equal(codex.delivered.length,0);
  assert.deepEqual(runtimeFor(home,{id:runtimeId})?.value.unregisteredCreation,original.unregisteredCreation);

  exited=true;now+=600_000;
  await patrol();await patrol();
  assert.deepEqual(starts,[original.endpoint,'unix://recovered-codex']);
  assert.ok(releases.mock.calls.every(call=>call.arguments[3]?.exitedOnly));
  assert.ok(signals.mock.calls.every(call=>call.arguments[1]===0));
  assert.equal(runtimeFor(home,{id:runtimeId}),undefined);
  assert.equal(store.pairFor(c.id)?.id,pair.id);
  assert.equal(store.peer(id).sessionId,'recovered');
  assert.equal(store.peer(id).launchFailure,undefined);
  assert.equal(store.messages().length,1);
  assert.equal(store.message(saved.message_id).state,'contextObserved');
  assert.deepEqual(codex.delivered.map(({id,to,body})=>({id,to,body})),[{id:saved.message_id,to:id,body:message}]);
});

function pendingPair(t:TestContext){
  const {broker,store,c,codex}=fixture(t,{compatibilityWake:'strict'}),manager=lifecycle(broker);
  const {id}=store.placeholder('codex',c.cwd),pair=store.pair(c.id,id),message=store.accept(pair,c,'创建中断前的原稿','原调用');
  const patrol=()=>manager.schedulePairedRecovery(id,store.pendingCount(id)>0);
  const heldUntil=()=>{
    let due=0;
    assert.equal(manager.queuedRecoveryDue(id,at=>{due=at;}),false);
    assert.ok(due>Date.now()&&due<=Date.now()+600_000);
    assert.equal(store.peer(id).sessionId,null);
    assert.equal(store.message(message.id).state,'accepted');
    assert.equal(store.message(message.id).attempts,0);
    assert.equal(codex.created.length,0);
    assert.equal(codex.released.length,0);
    assert.equal(codex.runtimeReleased,false);
    return due;
  };
  return{broker,store,c,codex,id,message,patrol,heldUntil};
}

test('配对创建提交前权限收紧，下一轮巡检按新权限创建并只投递一次原稿',async t=>{
  const {broker,store,c,codex,id,message,patrol}=pendingPair(t);
  store.updatePeer(c.id,{permission:'bypass'});
  const create=codex.create.bind(codex);
  const attempts=t.mock.method(codex,'create',async(...args:Parameters<typeof codex.create>)=>{
    if(args[3]==='bypass')store.updatePeer(c.id,{permission:'prompting'});
    return create(...args);
  });
  await patrol();
  assert.equal(codex.created.length,0);
  assert.equal(store.peer(id).launchFailure,undefined);
  assert.equal(store.message(message.id).state,'accepted');
  assert.ok(lifecycle(broker).queuedRecoveryDue(id));
  await patrol();
  assert.deepEqual(attempts.mock.calls.map(call=>call.arguments[3]),['bypass','prompting']);
  assert.deepEqual(codex.created.map(peer=>peer.id),[id]);
  await broker.pump();await broker.pump();
  assert.deepEqual(codex.delivered.map(({id,to,body})=>[id,to,body]),[[message.id,id,message.body]]);
});

test('隐式创建丢失运行时账本，巡检退避后凭绑定代次的退出回执只创建和投递一次',async t=>{
  const {broker,store,c,codex,id,message,patrol,heldUntil}=pendingPair(t);
  const key='implicitPartner:'+c.id,creationRuntimeId=randomUUID(),reservation={peerId:id,sessionId:c.sessionId,creationPending:true,creationRuntimeId};
  store.setSetting(key,reservation);
  let now=Date.now();
  t.mock.method(Date,'now',()=>now);
  await patrol();
  const due=heldUntil();
  const receipt=await completedContainer(broker.home,id,creationRuntimeId);
  try{
    now=due-1;
    await patrol();
    assert.equal(heldUntil(),due);
    assert.deepEqual(store.setting(key),reservation);
    now=due;
    await Promise.all([patrol(),patrol()]);
    assert.deepEqual(codex.created.map(peer=>peer.id),[id]);
    assert.equal(store.setting(key),undefined);
  }finally{forgetOwnedProcess(receipt);}
  await broker.pump();await broker.pump();
  assert.equal(codex.released.length,0);
  assert.equal(codex.runtimeReleased,false);
  assert.equal(codex.created.length,1);
  assert.equal(store.message(message.id).state,'contextObserved');
  assert.deepEqual(codex.delivered.map(({id,to,body})=>[id,to,body]),[[message.id,id,message.body]]);
});

for(const cause of ['其他代次的回执','删除会话的替代预约','旧版运行时的已提交线程'] as const)
test(`没有启动失败记录时，${cause}不能授权重复创建，待发队列按期复查`,async t=>{
  const {broker,store,c,id,patrol,heldUntil}=pendingPair(t),home=broker.home;
  const receipt=await completedContainer(home,id);
  try{
    if(cause==='其他代次的回执')store.setSetting('implicitPartner:'+c.id,{peerId:id,sessionId:c.sessionId,creationPending:true,creationRuntimeId:randomUUID()});
    else if(cause==='删除会话的替代预约')store.setSetting('deletedReplacement:'+c.id,{memberId:id,sessionId:c.sessionId,lossId:randomUUID(),state:'uncertain',creationPending:true,nextAt:0});
    else{
      mkdirSync(path.join(home,'run'),{recursive:true});
      atomicJson(path.join(home,'run','codex-runtime.json'),{peerId:id,endpoint:'unix://legacy',sessionId:'已提交',createdAt:Date.now()});
    }
    let now=Date.now();
    t.mock.method(Date,'now',()=>now);
    await patrol();
    now=heldUntil();
    assert.equal(store.peer(id).launchFailure?.code,'creation_evidence_missing');
    await patrol();
    heldUntil();
  }finally{forgetOwnedProcess(receipt);}
});

for(const changed of [false,true])test('写入原生提交标记前中断，'+(changed?'换掉替代预约后旧核验不能结算':'已绑定的同代退出允许恢复'),async t=>{
  const {broker,store,c,codex,id,patrol,heldUntil}=pendingPair(t),home=broker.home,runtimeId=randomUUID();
  const key='deletedReplacement:'+c.id,claim={memberId:id,sessionId:c.sessionId,lossId:randomUUID(),state:'uncertain',creationPending:true};
  store.setSetting(key,claim);
  store.setSetting('implicitPartner:'+c.id,{peerId:id,sessionId:c.sessionId,creationPending:true,creationRuntimeId:runtimeId});
  store.updatePeer(id,{state:'offline',launchFailure:{code:'disconnected',message:'上次失败',at:Date.now(),unsubmittedPairId:randomUUID()}});
  saveManagedRuntime(home,{id:runtimeId,peerId:id,kind:'owned',owner:managedMarker(home),endpoint:'unix://pending',
    dedicated:true,state:'failed',launchSettled:true,createdAt:Date.now()});
  const native=new CodexAdapter(broker.config,home);
  t.after(()=>native.close());
  const release:CodexAdapter['releaseRuntime']=async(...args)=>{
    assert.equal(args[3]?.exitedOnly,true);
    if(changed)store.setSetting(key,{...claim,lossId:randomUUID()});
    return native.releaseRuntime(...args);
  };
  const calls=t.mock.method(codex,'releaseRuntime',release);
  assert.ok(lifecycle(broker).queuedRecoveryDue(id));
  await patrol();
  assert.equal(calls.mock.callCount(),1);
  assert.equal(!!runtimeFor(home,{id:runtimeId}),changed);
  if(changed){heldUntil();assert.equal(broker.deletedSessions.pendingCreation(id),true);}
  else assert.deepEqual(codex.created.map(peer=>peer.id),[id]);
});
