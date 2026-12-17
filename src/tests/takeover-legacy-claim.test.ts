import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdirSync} from 'node:fs';
import path from 'node:path';
import test,{type TestContext} from 'node:test';
import {Takeovers,type Takeover} from '../broker/recovery/takeover.js';
import {activeTakeoverMember,followTakeover} from '../broker/recovery/takeover-custody.js';
import {claudeChild,claudeChildFile,claudeChildGeneration,type ClaudeChildRecord} from '../hosts/claude/claude-child.js';
import type {processAncestors} from '../process/process.js';
import {atomicJson} from '../shared/files.js';
import {fixture} from './support/broker-fixture.js';
import {registration} from './support/registration.js';
import {historicalMembership} from './support/takeover-membership.js';

function legacy(t:TestContext){
  const {broker,store,c,x}=fixture(t),{home}=broker,{takeovers}=broker as unknown as {takeovers:Takeovers};
  const id=c.id,pair=store.pair(id,x.id),peer=store.updatePeer(id,{owner:'nxbridge'}),sessionId=peer.sessionId!;
  const backend=store.endpoint(id)!,handoffId=randomUUID(),key='takeover:'+id;
  const file=claudeChildFile(home,id),record:ClaudeChildRecord={version:1,peerId:id,sessionId,configHome:home,cwd:home,
    phase:'handoff',handoffId,address:'原后台地址',launchId:randomUUID(),updatedAt:1,hasSession:true};
  mkdirSync(path.dirname(file),{recursive:true});atomicJson(file,record);
  const procStart=process.platform==='darwin'?'Mon Jan 1 00:00:00 2024':'12345';
  const controller={pid:51001,procStart},wrapper={pid:51002,procStart},native={pid:51003,procStart};
  const lease=takeovers.beginClaude(peer,handoffId,controller,claudeChildGeneration(record));
  store.deactivate(id);takeovers.readyClaude(lease);
  const wait={since:Date.now()-400_000,reason:'legacy' as const,token:randomUUID(),assertAfterMs:300_000};
  store.setSetting(key,{...takeovers.get(id)!,wait});
  const input=registration('claude',sessionId,{endpoint:{...native,configHome:home,mode:'claude-inbox',epoch:randomUUID(),address:'旧窗口'}});
  const target={peer_id:id,session_id:sessionId,handoff_id:handoffId,lease_id:lease.id,foreground:wrapper};
  const chain=[{pid:native.pid,startedAt:procStart,parentPid:wrapper.pid,name:'claude'},
    {pid:wrapper.pid,startedAt:procStart,parentPid:controller.pid,name:'入口'},
    {pid:controller.pid,startedAt:procStart,parentPid:1,name:'控制器'}];
  const lookup=t.mock.method(takeovers as unknown as {ancestors:typeof processAncestors},'ancestors',
    async(pid:number)=>chain.slice(pid===native.pid?0:1));
  const permissions=t.mock.method(takeovers.permissions!,'foregroundMayHaveOpened');
  return{broker,store,id,pair,x,home,backend,key,takeovers,wait,wrapper,native,input,target,lookup,chain,record,permissions,
    read:()=>claudeChild(home,id),held:()=>takeovers.get(id)!,claim:()=>broker.dispatch('open.claim',target)};
}

test('旧入口晚于原生登记，原资格仍有效时完成交接并保留两个代次',async t=>{
  const f=legacy(t);
  assert.equal((await f.takeovers.registration(f.input))?.id,f.id);
  await f.claim();
  assert.equal(f.held().passive,undefined);assert.deepEqual(f.held().window?.entry,f.wrapper);
  assert.equal(f.held().claude?.foreground?.pid,f.native.pid);
  assert.equal(f.read()?.phase,'user');
});

for(const early of [true,false])test('旧启动器失去资格后只保留入口和原生代次，登记顺序为'+(early?'先原生':'先入口'),async t=>{
  const f=legacy(t),{store,id,takeovers,input,wait,wrapper,native,pair,backend}=f;
  if(early)assert.equal((await takeovers.registration(input))?.id,id);
  store.unpair(pair.id);
  historicalMembership(store,id,()=>store.rooms.create([id,f.x.id]));
  const next={pid:51004,procStart:'后继窗口'};
  const binding=store.bindings.activate({host:'claude',configHome:f.home,...next},id,input.sessionId,'后继');
  store.deactivate(id);store.saveEndpoint({...backend,...next,bindingEpoch:binding.epoch,epoch:randomUUID()});
  const peer=store.updatePeer(id,{model:'后继选择',state:'ready'}),active=store.activeEndpoints(id);
  await assert.rejects(f.claim(),{code:'session_changed'});
  if(!early)await assert.rejects(takeovers.registration(input),{code:'session_changed'});
  const held=f.held();
  assert.equal(held.passive,true);
  const {token,...timing}=wait;
  assert.deepEqual(held.wait,timing);
  await assert.rejects(takeovers.confirmClosed(id,token,()=>assert.fail('离房前的令牌不能复用')),
    {code:'takeover_confirmation_unavailable'});
  assert.deepEqual(held.window?.entry,wrapper);
  assert.ok(held.window?.natives.some(row=>row.pid===native.pid&&row.procStart===native.procStart));
  assert.equal(held.window?.mode,'opaque');assert.equal(held.foreground,undefined);assert.equal(held.verifiedNative,undefined);
  assert.deepEqual(f.read(),f.record);assert.equal(f.permissions.mock.callCount(),0);
  assert.deepEqual(store.peer(id),peer);assert.deepEqual(store.activeEndpoints(id),active);
  assert.deepEqual(store.bindings.current(id),binding);
});

test('旧回执须来自原控制器，进程核验期间换租约不能写回旧交接',async t=>{
  const f=legacy(t),before=f.held();
  f.lookup.mock.mockImplementationOnce(async()=>f.chain.slice(1,2));
  await assert.rejects(f.claim(),{code:'process_identity_unknown'});
  assert.deepEqual(f.held(),before);
  const replacement={...before,id:randomUUID()};
  f.lookup.mock.mockImplementationOnce(async()=>{f.store.setSetting(f.key,replacement);return f.chain.slice(1);});
  await assert.rejects(f.claim(),{code:'session_changed'});
  assert.deepEqual(f.held(),replacement);assert.deepEqual(f.read(),f.record);
  assert.equal(f.permissions.mock.callCount(),0);
});

test('旧回执在核验期间被停用，重启和恢复启用不能把历史证据当作授权',async t=>{
  const f=legacy(t),{store,id}=f;
  f.lookup.mock.mockImplementationOnce(async()=>{store.updatePeer(id,{enabled:false});return f.chain.slice(1);});
  await assert.rejects(f.claim(),{code:'session_changed'});
  const peer=store.updatePeer(id,{enabled:true}),restart=new Takeovers(store),held=restart.get(id)!;
  assert.deepEqual(held.window?.entry,f.wrapper);assert.deepEqual(held.wait,f.wait);
  assert.equal(activeTakeoverMember(store,held,peer),false);assert.equal(followTakeover(store,held,peer),false);
  assert.throws(()=>restart.claim(id,held.id,f.wrapper),{code:'session_changed'});
  assert.deepEqual(restart.get(id),held);assert.deepEqual(f.read(),f.record);
});

test('已声明的租约拒绝迟到的旧入口与新放行请求，不能绕过租约直接交接',async t=>{
  const f=legacy(t),before=f.held(),asserted:Takeover={...before,assertedAt:Date.now()};
  f.store.setSetting(f.key,asserted);
  await assert.rejects(f.claim(),{code:'session_changed'});
  assert.throws(()=>f.takeovers.claim(f.id,asserted.id,f.wrapper),{code:'session_changed'});
  await assert.rejects(f.takeovers.admit(before,{foreground:f.wrapper},()=>assert.fail('声明后不能请求放行')),{code:'session_changed'});
  f.store.updatePeer(f.id,{owner:'user'});
  await assert.rejects(f.broker.dispatch('open.claim',{...f.target,lease_id:undefined}),{code:'takeover_required'});
  assert.deepEqual(f.held(),asserted);assert.deepEqual(f.read(),f.record);assert.equal(f.permissions.mock.callCount(),0);
});
