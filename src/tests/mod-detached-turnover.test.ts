import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import test,{type TestContext} from 'node:test';
import {DetachedModControl,detachedModConflict} from '../broker/recovery/mod-detached.js';
import type {OwnedModRefresh} from '../integration/mod/owned-mod-refresh.js';
import type {Endpoint} from '../types.js';
import {fixture,lifecycle} from './support/broker-fixture.js';
import {registration} from './support/registration.js';

function setup(t:TestContext){
  const {store,broker,c}=fixture(t),id=c.id,sessionId=c.sessionId!,ep=store.endpoint(id)!;
  const refresh:OwnedModRefresh={sessionId,roomId:randomUUID(),membershipId:null,scope:'原请求',targetRevision:'新版',
    committed:true,detached:true,phase:'launching',launchPendingSince:1,at:1,
    source:{epoch:ep.epoch,pid:ep.pid!,procStart:ep.procStart!,bindingEpoch:ep.bindingEpoch}};
  const watch={kind:'launch',refresh,releasedAt:2,stamp:JSON.stringify(['会话','原记录'])};
  return{store,broker,id,ep,sessionId,refresh,watch,key:'modDetached:'+id};
}

test('同一窗口重登记仍能核对短回合，换绑或更换原生代次不能沿用',async t=>{
  const {store,broker,id,ep,sessionId,watch,key}=setup(t);
  store.onClaudeActivity=undefined;
  const write=()=>{
    store.setSetting(key,{watches:[watch]});
    store.updatePeer(id,{state:'busy'});store.updatePeer(id,{state:'ready'});
  };
  const patrol=(writer:Endpoint)=>new DetachedModControl({
    store,home:broker.home,enabled:()=>true,paused:()=>false,wake:()=>{},background:()=>{},stop:async()=>assert.fail(),
  },async()=>({foreground:'idle',writer,live:'unknown',current:()=>true,
    transcript:{file:'会话',stamp:'短回合写入',configHome:broker.home,modifiedAt:2}})).patrol(store.peer(id));
  write();
  const renewed=store.register(registration('claude',sessionId,{endpoint:{...ep,epoch:randomUUID(),address:'新地址',runtimeId:randomUUID()}}));
  assert.equal(renewed.id,id);
  const current=store.endpoint(id)!;
  assert.ok(current.bindingEpoch);assert.equal(current.bindingEpoch,ep.bindingEpoch);
  assert.notEqual(current.epoch,ep.epoch);
  assert.equal(await patrol(current),false);
  assert.equal(store.setting<{turn?:string}>(key)?.turn,undefined);
  for(const changed of [{bindingEpoch:randomUUID()},{procStart:'另一代'},{native:{pid:ep.pid!+1,procStart:ep.procStart!}}]){
    write();
    assert.equal(await patrol({...current,...changed}),true);
  }
});

test('活动在原事务撤销手动预检，回滚不生效，换主和切走也不能留下旧凭据',t=>{
  const {store,id,ep,sessionId,refresh,key}=setup(t);
  const prior={target:'原进程',attempts:3,retryAt:100,reviewAt:300100};
  const ledger={pending:{action:'原动作',stop:{...prior,manual:{handle:'abcde123'}}},watches:[]};
  store.setSetting('modReloadRestart:'+id,refresh);
  store.setSetting(key,ledger);
  const stop=()=>store.setting<typeof ledger>(key)!.pending.stop;
  const jobs:unknown[]=[];
  store.onClaudeActivity=()=>jobs.push(stop());
  const running={...ep,nativeHealth:{turnId:'一轮',state:'running' as const,lastEventAt:1,lastProgressAt:1,tools:[]}};
  assert.throws(()=>store.transaction(()=>{
    store.saveEndpoint(running);assert.deepEqual(stop(),prior);throw Error('回滚');
  }),/回滚/);
  assert.deepEqual(stop(),ledger.pending.stop);assert.deepEqual(jobs,[]);
  store.transaction(()=>{store.saveEndpoint(running);assert.deepEqual(stop(),prior);assert.deepEqual(jobs,[]);});
  assert.deepEqual(jobs,[prior]);
  store.setSetting(key,ledger);store.updatePeer(id,{owner:'nxbridge'});
  assert.deepEqual(stop(),prior);
  store.setSetting(key,ledger);jobs.length=0;
  store.updatePeer(id,{sessionId:randomUUID()});assert.deepEqual(stop(),prior);
  store.updatePeer(id,{state:'busy'});store.saveEndpoint(ep);
  assert.deepEqual(jobs,[]);assert.equal(store.setting<{turn?:string}>(key)?.turn,undefined);
  store.updatePeer(id,{sessionId});assert.deepEqual(stop(),prior);
});

test('切换会话后不为旧监视写账或排任务，维护仍保留证据，切回恢复巡检与冲突',t=>{
  const {store,broker,id,ep,sessionId,watch,key}=setup(t),life=lifecycle(broker);
  const activity=t.mock.method(life.detachedMod,'activity',()=>{});
  t.mock.method(life,'schedulePairedRecovery',async()=>true);
  store.setSetting(key,{watches:[{...watch,conflictAt:2,unaccounted:true}]});
  const before=store.rawSetting(key),other=randomUUID();
  const writes=t.mock.method(store,'setSetting');
  store.transaction(()=>{
    life.detachedMod.registration(id,sessionId);
    store.updatePeer(id,{sessionId:other});
  });
  store.updatePeer(id,{state:'busy'});
  store.saveEndpoint({...ep,nativeHealth:{turnId:'新会话',state:'running',lastEventAt:2,lastProgressAt:2,tools:[]}});
  life.detachedMod.registration(id,other);
  life.detachedMod.registration(id,sessionId);
  assert.equal(detachedModConflict(store,id),false);
  assert.ok(store.ownedModRefreshMembers().includes(id));
  assert.equal(life.schedulePairedRecoveries().has(id),false);
  assert.equal(activity.mock.callCount(),0);
  assert.ok(!writes.mock.calls.some(call=>call.arguments[0]===key));
  assert.equal(store.rawSetting(key),before);
  store.updatePeer(id,{sessionId});
  assert.ok(detachedModConflict(store,id));assert.ok(life.schedulePairedRecoveries().has(id));
  assert.ok(activity.mock.callCount()>0);
});
