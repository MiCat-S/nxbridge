import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import fs,{mkdirSync} from 'node:fs';
import {syncBuiltinESMExports} from 'node:module';
import path from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {saveClaudeBackground} from '../hosts/claude/claude-capability.js';
import {saveManagedRuntime} from '../hosts/managed-runtimes.js';
import {managedMarker} from '../install/installation.js';
import {modelStatus} from '../integration/mcp/model-output.js';
import {atomicJson} from '../shared/files.js';
import type {Actor,Peer} from '../types.js';
import type {Store} from '../storage/store.js';
import {fixture} from './support/broker-fixture.js';
import {registration} from './support/registration.js';

function actor(store:Store,peer:Peer):Actor{
  const binding=store.bindings.current(peer.id);
  return{memberId:peer.id,host:peer.host,sessionId:peer.sessionId!,callId:randomUUID(),...(binding?{binding:{key:binding.key,epoch:binding.epoch}}:{})};
}

test('成员仅查范围内的重复后台，其他成员占用同一地址仍会撤销保留依据',t=>{
  const {broker,store,x,c}=fixture(t),{home}=broker;
  store.pair(c.id,x.id);store.updatePeer(x.id,{owner:'nxbridge'});
  const outside=store.register(registration('codex','outside')),endpoint=store.endpoint(x.id)!;
  const keeper={id:randomUUID(),peerId:x.id,sessionId:x.sessionId!,kind:'owned' as const,state:'ready' as const,
    owner:managedMarker(home),endpoint:endpoint.address,pid:1234,procStart:'当前代次',createdAt:1};
  const extra={...keeper,id:randomUUID(),endpoint:'unix://other',pid:1235};
  store.saveEndpoint({...endpoint,runtimeId:keeper.id,pid:keeper.pid,procStart:keeper.procStart});
  saveManagedRuntime(home,keeper);
  for(const pid of [1236,1237])saveManagedRuntime(home,{...keeper,id:randomUUID(),peerId:outside.id,sessionId:outside.sessionId!,endpoint:'unix://outside'+pid,pid});
  const endpoints=t.mock.method(store,'endpoints');
  const read=()=> (broker.status(actor(store,c),{heartbeat:true}) as {
    runtime_duplicates?:{member_id:string;retained_runtime_id:string|null;others:{runtime_id:string}[]}[];
  }).runtime_duplicates;
  assert.equal(read(),undefined);
  saveManagedRuntime(home,extra);
  const duplicate=read()!;
  assert.deepEqual(duplicate.map(row=>row.member_id),[x.id]);
  assert.equal(duplicate[0]!.retained_runtime_id,keeper.id);
  assert.deepEqual(duplicate[0]!.others.map(row=>row.runtime_id),[extra.id]);
  saveManagedRuntime(home,{...keeper,id:randomUUID(),peerId:outside.id,sessionId:outside.sessionId!,pid:1238});
  assert.equal(read()![0]!.retained_runtime_id,null);
  saveManagedRuntime(home,{...extra,state:'failed',nativeExited:true});
  assert.equal(read(),undefined);
  assert.ok(endpoints.mock.calls.every(call=>[c.id,x.id].includes(call.arguments[0]!)),'不能为成员状态扫描全表或房间外的端点');
});

test('心跳重读后台能力、插件和冻结配置，模型结果与完整状态的公开投影一致',async t=>{
  const {broker,store,x,c}=fixture(t,{partnerProfiles:{codex:{source:'frozen'}},profileWarnings:['配置提示']}),{home}=broker;
  store.pair(c.id,x.id);
  const directory=path.join(home,'plugins','cache','nxbridge-local','nxbridge','v1'),plugin=path.join(directory,'.claude-plugin','plugin.json');
  mkdirSync(path.dirname(plugin),{recursive:true});
  const setup=path.join(home,'setup-state.json'),frozen=path.join(home,'frozen-profiles.json');
  atomicJson(setup,{cacheDirectories:[{host:'claude',directory}],cacheInventory:[{directory,nativeVersion:'v1',observedAt:'某次安装'}]});
  atomicJson(path.join(directory,'runtime.json'),{home});
  const update=(version:string,available:boolean)=>{
    atomicJson(plugin,{name:'nxbridge',version});
    atomicJson(frozen,{version:1,profiles:{codex:{model:version,at:1}}});
    saveClaudeBackground(home,broker.config,{available,checkedAt:Date.now()});
  };
  const reads=t.mock.method(fs,'readFileSync');syncBuiltinESMExports();
  t.after(()=>{reads.mock.restore();syncBuiltinESMExports();});
  const count=(file:string)=>reads.mock.calls.filter(call=>call.arguments[0]===file).length;
  for(const [version,available] of [['v1',true],['v2',false]] as const){
    update(version,available);reads.mock.resetCalls();
    const full=await broker.dispatch('status',{actor:actor(store,c),heartbeat:true}) as {
      pluginCaches:{cacheVersion:string;nativeInventoryLag:boolean}[];claudeBackground:{available:boolean};
      frozen_profiles:{codex:{model:string}};profile_warnings:string[];
    };
    assert.equal(full.pluginCaches[0]!.cacheVersion,version);
    assert.equal(full.pluginCaches[0]!.nativeInventoryLag,version!=='v1');
    assert.equal(full.claudeBackground.available,available);
    assert.equal(full.frozen_profiles.codex.model,version);
    assert.ok(full.profile_warnings.includes('配置提示'));
    assert.equal(count(plugin),1,'缓存名称、版本应在同一次读取中取得');
    const expected=modelStatus(broker.status(actor(store,c)));
    reads.mock.resetCalls();
    assert.deepEqual(await broker.dispatch('status',{actor:actor(store,c),model_view:true}),expected);
    assert.equal(count(plugin)+count(frozen),0,'模型结果不含插件版本或冻结配置');
    assert.equal(count(setup),1,'升级提示仍需核对安装状态');
  }
});

test('房间状态在同次请求中共用只读日志连接，下一次看到新轮次和新名册',async t=>{
  const {broker,store,x,c}=fixture(t),{home}=broker,y=store.register(registration('codex','y'));
  broker.enableRooms();
  const room=store.rooms.create([c.id,x.id,y.id]);
  const db=new DatabaseSync(path.join(home,'logs_2.sqlite'));
  db.exec('CREATE TABLE logs(id INTEGER PRIMARY KEY,thread_id TEXT,target TEXT,ts INTEGER,ts_nanos INTEGER,process_uuid TEXT,feedback_log_body TEXT)');
  db.close();
  const closes=t.mock.method(DatabaseSync.prototype,'close');
  const start=(peer:Peer,id:string)=>{
    const endpoint={...store.endpoint(peer.id)!,configHome:home};
    store.saveEndpoint(endpoint);
    broker.health.observe(endpoint.address,{method:'turn/started',params:{threadId:peer.sessionId,turn:{id}}});
  };
  const read=()=>broker.dispatch('room.status',{actor:actor(store,c)}) as Promise<{members:{member_id:string;health?:{turnId:string}}[]}>;
  start(x,'x1');start(y,'y1');
  const first=await read();
  assert.deepEqual(first.members.flatMap(row=>row.health?[row.health.turnId]:[]).sort(),['x1','y1']);
  assert.equal(closes.mock.callCount(),1);
  store.rooms.leave(room.id,y.id);start(x,'x2');
  const second=await read();
  assert.equal(second.members.some(row=>row.member_id===y.id),false);
  assert.equal(second.members.find(row=>row.member_id===x.id)!.health?.turnId,'x2');
  assert.equal(closes.mock.callCount(),2);
  assert.deepEqual(await broker.dispatch('status',{actor:actor(store,c),model_view:true}),modelStatus(broker.status(actor(store,c))));
});
