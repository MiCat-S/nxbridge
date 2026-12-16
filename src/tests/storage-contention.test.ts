import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { DatabaseSync } from 'node:sqlite';
import { Store } from '../storage/store.js';
import { statement } from '../storage/sql-statements.js';
import { fixture } from './support/broker-fixture.js';
import { registration } from './support/registration.js';
import { temporaryDirectory, temporary } from './support/temporary.js';
import {DeliveryHealth} from '../broker/health/delivery.js';
import {readHealthSnapshot,updateHealthSnapshot} from '../broker/health/snapshot.js';
import { acknowledgeRuntimeNotice, collectRuntimeNotices } from '../broker/health/runtime-monitor.js';
import { modelError } from '../integration/mcp/model-output.js';
import { storageError, StorageBusyError, retryStorageReceipt, preSubmitError } from '../storage/storage-errors.js';
import { connectBroker, listenBroker } from '../ipc/ipc.js';
import {ensureHome} from '../ipc/home.js';
import { pairChangeKey } from '../broker/pairing/pair-changes.js';

function healthFixture(t:TestContext,legacy=false){
  const temp=temporaryDirectory(),filename=path.join(temp.directory,'nxbridge.db'),store=legacy?Store.openLegacyFixture(filename):new Store(filename),
    x=store.register(registration('codex','storage-root')),c=store.register(registration('claude','storage-partner')),pair=store.pair(c.id,x.id);
  t.after(async()=>{store.close();await temp.cleanup();});return{home:temp.directory,filename,store,x,c,pair};
}
async function holdWriter(t:TestContext,filename:string,duration?:number){
  const child=spawn(process.execPath,['--no-warnings','-e',"const {DatabaseSync}=require('node:sqlite'),db=new DatabaseSync(process.argv[1]);db.exec('PRAGMA busy_timeout=3000; BEGIN IMMEDIATE');const release=()=>{db.exec('ROLLBACK');db.close();process.disconnect();};if(process.argv[2])setTimeout(release,Number(process.argv[2]));else process.once('message',release);process.send('locked');",filename,...(duration===undefined?[]:[String(duration)])],{windowsHide:true,stdio:['ignore','ignore','inherit','ipc']});
  const exited=once(child,'exit');t.after(async()=>{if(child.exitCode===null&&child.signalCode===null){child.kill();await exited;}});assert.equal((await once(child,'message'))[0],'locked');return{exited,release:async()=>{child.send('release');await exited;}};
}

test('跨进程写锁下健康写入与定时事务立即退让，WAL 读取仍可用',async t=>{
  const f=healthFixture(t),{release}=await holdWriter(t,f.filename);
  let work=0;
  const update=()=>updateHealthSnapshot(f.home,'codex','storage-root',undefined,(_health,_value,storage)=>{work++;storage.setSetting('contention-proof',true);});
  try{
    assert.ok(readHealthSnapshot(f.home,'codex','storage-root'));
    assert.equal(f.store.withObservation(()=>f.store.peer(f.x.id).sessionId),'storage-root');
    const began=performance.now();
    assert.throws(update,{code:'storage_busy',phase:'prepare',uncertain:false,sqliteCode:5});
    for(let i=0;i<3;i++)assert.throws(()=>f.store.transaction(()=>{work++;}),error=>modelError(error).code==='storage_busy');
    assert.ok(performance.now()-began<1000,'多次写锁竞争不能逐次阻塞事件循环');
    assert.equal(work,0);
    assert.equal(f.store.setting('contention-proof'),undefined);
  }finally{await release();}
  update();
  assert.equal(work,1);
  assert.equal(f.store.setting('contention-proof'),true);
});

test('同步观察复用原始行，隔离调用方改动，写入后立刻重读成员、绑定和端点',t=>{
  const {store,c,home}=healthFixture(t),db=(store as any).db as DatabaseSync;
  const binding=store.bindings.activate({host:'claude',configHome:home,pid:process.pid,procStart:'test'},c.id,c.sessionId!,'test');
  const endpoint=store.endpoint(c.id)!;
  store.setSetting('observation',{items:[1]});
  const settings=t.mock.method(statement(db,'SELECT value FROM settings WHERE key=?'),'get');
  const read=()=>store.setting<{items:number[]}>('observation')!;
  store.withObservation(()=>{
    read().items.push(2);
    store.withObservation(()=>assert.deepEqual(read().items,[1]));
    assert.equal(settings.mock.callCount(),1);
    store.peer(c.id).name='未保存';
    store.bindings.current(c.id)!.transitioning=true;
    store.activeEndpoints(c.id)[0]!.active=false;
    assert.equal(store.peer(c.id).name,c.name);
    assert.equal(store.bindings.current(c.id)!.transitioning,false);
    assert.deepEqual(store.endpoint(c.id),endpoint);
    store.updatePeer(c.id,{name:'已保存'});
    assert.equal(store.peer(c.id).name,'已保存');
    assert.equal(store.bindings.get(binding.key)!.transitioning,false);
    store.bindings.save({...binding,transitioning:true});
    assert.equal(store.bindings.get(binding.key)!.transitioning,true);
    assert.equal(store.bindings.current(c.id)!.transitioning,true);
    assert.equal(store.activeEndpoints(c.id).length,1);
    store.deactivate(c.id);
    assert.equal(store.endpoint(c.id),undefined);
  });
});

test('相邻观察复用未变行，观察之间的同连接写入和外部提交都立即可见',t=>{
  const {store,filename,c}=healthFixture(t),other=Store.openMaintenance(filename);
  const current=()=>store.withObservation(()=>[store.setting('sample'),store.peer(c.id).name]);
  try{
    assert.deepEqual(current(),[undefined,c.name]);
    store.setSetting('sample',1);
    assert.deepEqual(current(),[1,c.name]);
    other.transaction(()=>{other.setSetting('sample',2);other.updatePeer(c.id,{name:'外部更新'});});
    assert.deepEqual(current(),[2,'外部更新']);
    assert.throws(()=>store.transaction(()=>{store.setSetting('sample',3);current();throw Error('撤销');}),/撤销/);
    assert.deepEqual(current(),[2,'外部更新']);
  }finally{other.close();}
});

test('事务回滚后丢弃临时读值，独立回执和 await 后的读取可见最新提交',async t=>{
  const {store,c,filename}=healthFixture(t),db=(store as any).db as DatabaseSync,key='observation';
  const change=pairChangeKey(c.id),other=Store.openMaintenance(filename);
  try{
    store.withObservation(()=>{
      assert.equal(store.setting(key),undefined);
      assert.throws(()=>store.transaction(()=>{
        store.setSetting(key,1);
        assert.equal(store.setting(key),1);
        assert.throws(()=>store.transaction(()=>{
          db.prepare('UPDATE settings SET value=? WHERE key=?').run('2',key);
          assert.equal(store.setting(key),2);
          throw Error('内层回滚');
        }),/内层回滚/);
        assert.equal(store.setting(key),1);
        throw Error('外层回滚');
      }),/外层回滚/);
      assert.equal(store.setting(key),undefined);
      store.transaction(()=>store.setSetting(key,3));
      assert.equal(store.setting(key),3);
      other.setSetting(key,5);
      store.transaction(()=>assert.equal(store.setting(key),5,'取得写锁后核对其他连接的新提交'));
      assert.equal(store.setting(key),5);
      assert.equal(store.setting(change),undefined);
      other.setSetting(change,{admitted:true});
      assert.deepEqual(store.setting(change),{admitted:true});
    });
    const pending=store.withObservation(async()=>{
      assert.equal(store.setting(key),5);
      await Promise.resolve();
      return store.setting(key);
    });
    other.setSetting(key,4);
    assert.equal(await pending,4);
  }finally{other.close();}
});

test('独立连接同毫秒替换批次和领取通知，巡检重读精确凭据，不覆盖已准入结果',t=>{
  t.mock.timers.enable({apis:['Date'],now:1000000});
  const {store,c,x,pair,filename}=healthFixture(t),other=Store.openMaintenance(filename);
  try{
    const message=store.accept(pair,c,'未确认','foreign-batch');
    store.claim(message.id);store.transition(message.id,'unknown');
    const membershipId=store.rooms.membership(pair.id,x.id)!.id,key='roomBatch:'+message.id;
    const batches=()=>store.codexRoomBatches<{id:string}>(membershipId,true).map(batch=>batch.id);
    const batch=(id:string)=>({[membershipId]:{transport:'codex',id,claims:[{id:message.id}]}});
    store.setSetting(key,batch('old'));assert.deepEqual(batches(),['old']);
    other.setSetting(key,batch('new'));assert.deepEqual(batches(),['new']);
    other.deleteSetting(key);assert.deepEqual(batches(),[]);

    const health=new DeliveryHealth(store),fallback=new DeliveryHealth(other);
    const notice={id:'claim-race',state:'pending',kind:'explicit_recovery',message:'原文',retainUntilReconciled:true} as const;
    health.enqueue(pair.id,c.id,notice);
    const db=(store as unknown as {db:DatabaseSync}).db,exec=db.exec.bind(db);
    let race=true;
    t.mock.method(db,'exec',(sql:string)=>{
      if(race&&sql==='BEGIN IMMEDIATE'){
        race=false;
        assert.equal(fallback.prepare(pair.id,c.id,notice.id)?.message,notice.message);
      }
      exec(sql);
    });
    store.withObservation(()=>health.resolveRetainedWhere(pair.id,c.id,n=>n.id===notice.id));
    assert.equal(race,false);
    assert.equal(health.noticeState(pair.id,c.id,notice.id),'unknown');
    assert.equal(health.get(pair.id,c.id,notice.id),undefined);
  }finally{other.close();}
});

test('账本升级遇到跨进程写锁立即失败，释放后才迁移',async t=>{
  const f=healthFixture(t,true),{release}=await holdWriter(t,f.filename);
  try{
    const began=performance.now();
    assert.throws(()=>Store.openBroker(f.filename),error=>modelError(error).code==='storage_busy');
    assert.ok(performance.now()-began<1000);
    assert.equal((f.store as any).db.prepare('PRAGMA user_version').get().user_version,5);
  }finally{await release();}
  const updated=Store.openBroker(f.filename);
  try{assert.equal(updated.rooms.room(f.pair.id)?.id,f.pair.id);}finally{updated.close();}
});

test('钩子临时占写锁时启动让出事件循环，在首个成员操作前补齐旧账本',async t=>{
  const f=healthFixture(t),key='pairIssues:'+f.x.id;
  f.store.rooms.adoptPair(f.pair.id,f.store.rooms.room(f.pair.id)!.revision);
  f.store.setSetting(key,{stale:true});
  const {release}=await holdWriter(t,f.filename);
  let opened:Store;
  try{opened=Store.openBroker(f.filename);}finally{await release();}
  try{
    let checks=0;
    await opened.prepareMemberships(()=>{checks++;});
    assert.ok(checks>0);
    assert.equal(opened.setting(key),undefined);
  }finally{opened.close();}
});

test('结构已迁移且没有悬空记录时可以在其他进程持写锁期间打开账本',async t=>{
  const f=healthFixture(t),{release}=await holdWriter(t,f.filename);
  try{const reader=new Store(f.filename);try{assert.equal(reader.pairFor(f.x.id)?.id,f.pair.id);}finally{reader.close();}}
  finally{await release();}
});

test('旧版同版本账本补建索引，只进行索引迁移并保留历史',t=>{
  const f=healthFixture(t,true),db=(f.store as any).db as DatabaseSync;
  const saved=f.store.accept(f.pair,f.c,'既有消息','index-upgrade');
  db.exec(`DROP INDEX messages_dispatch; DROP INDEX messages_pair_sender_state;
    DROP INDEX messages_pair_recipient_state; DROP INDEX messages_pair_order;`);
  db.prepare("INSERT INTO settings(key,value,updated_at) VALUES('index-upgrade-fixture','true',0)").run();
  const next=Store.openLegacyFixture(f.filename);
  try{
    assert.equal(next.message(saved.id).body,saved.body);
    assert.equal(db.prepare('PRAGMA user_version').get()?.user_version,5);
    assert.equal(db.prepare("SELECT updated_at FROM settings WHERE key='index-upgrade-fixture'").get()?.updated_at,0);
    const names=db.prepare("SELECT name FROM sqlite_schema WHERE type='index' AND name GLOB 'messages_*'").all().map(row=>row.name);
    for(const name of ['messages_dispatch','messages_pair_sender_state','messages_pair_recipient_state','messages_pair_order','messages_pending'])assert.ok(names.includes(name),name);
  }finally{next.close();}
});

test('保存点丢弃局部通知，已提交的通知故障不覆盖写入结果，SQLite 自行回滚保留触发错误',t=>{
  const f=healthFixture(t),sql=(f.store as any).db as DatabaseSync;
  const effects:string[]=[];
  f.store.onCooperationChange=()=>effects.push('合作状态');
  f.store.onPeerReady=peer=>effects.push('就绪:'+peer.id);
  f.store.updatePeer(f.x.id,{state:'busy'});effects.length=0;
  f.store.transaction(()=>{
    assert.throws(()=>f.store.transaction(()=>{f.store.updatePeer(f.x.id,{state:'ready'});throw Error('内层回滚');}),/内层回滚/);
    f.store.afterCommit('observer_failure',()=>{throw Error('通知诊断');});
    f.store.updatePeer(f.x.id,{state:'ready'});
    assert.deepEqual(effects,[]);
  });
  assert.deepEqual(effects,['合作状态','就绪:'+f.x.id]);assert.equal(f.store.peer(f.x.id).state,'ready');
  assert.ok(f.store.faults.status().some(row=>row.stage==='after_commit:observer_failure'));
  sql.exec("CREATE TRIGGER fixture_rollback BEFORE INSERT ON settings WHEN NEW.key='rollback-proof' BEGIN SELECT RAISE(ROLLBACK,'原始约束错误'); END");
  effects.length=0;
  assert.throws(()=>f.store.transaction(()=>{f.store.updatePeer(f.x.id,{state:'busy'});f.store.transaction(()=>f.store.setSetting('rollback-proof',true));}),/原始约束错误/);
  assert.deepEqual(effects,[]);assert.equal(f.store.peer(f.x.id).state,'ready');
  for(const nested of [true,false])assert.throws(()=>f.store.transaction(()=>{
    f.store.setSetting('rollback-before',true);
    assert.equal(f.store.setting('rollback-before'),true);
    const abort=()=>f.store.setSetting('rollback-proof',true);

    assert.throws(()=>nested?f.store.transaction(abort):abort(),/原始约束错误/);
    assert.throws(()=>f.store.setting('rollback-before'),{code:'storage_transaction_rolled_back'});
    assert.throws(()=>f.store.setSetting('rollback-after',true),{code:'storage_transaction_rolled_back'});
    assert.throws(()=>f.store.selections.invalidate(f.x.id),{code:'storage_transaction_rolled_back'});
  }),{code:'storage_transaction_rolled_back'});
  assert.equal(f.store.setting('rollback-before'),undefined);assert.equal(f.store.setting('rollback-after'),undefined);
  assert.throws(()=>updateHealthSnapshot(f.home,'codex','storage-root',undefined,(_health,_value,view)=>{
    view.setSetting('rollback-before',true);
    assert.throws(()=>view.setSetting('rollback-proof',true),/原始约束错误/);
    assert.throws(()=>view.event('rollback-after',{}),{code:'storage_transaction_rolled_back'});
  }),{code:'storage_transaction_rolled_back'});
  assert.equal(f.store.setting('rollback-before'),undefined);assert.ok(!f.store.events().some(row=>row.type==='rollback-after'));
  f.store.transaction(()=>f.store.setSetting('after-rollback',true));assert.equal(f.store.setting('after-rollback'),true);
});

test('长期写锁有界退出，数字 busy 类型穿过 IPC 后仍只允许明确提交前重试',async t=>{
  const f=healthFixture(t),{release}=await holdWriter(t,f.filename);

  let busy:unknown;const began=performance.now();try{updateHealthSnapshot(f.home,'codex','storage-root',undefined,()=>true);}catch(error){busy=error;}finally{await release();}
  assert.ok(busy instanceof StorageBusyError);assert.ok(performance.now()-began<1000);assert.equal(modelError(busy).uncertain,false);assert.equal(modelError(busy).phase,'prepare');
  const home=temporary(t);await ensureHome(home);
  const server=await listenBroker(home,async()=>{throw storageError(busy,'monitor-prepare','prepare');}),rpc=await connectBroker(home);
  try{await assert.rejects(rpc.request('health.monitor'),error=>{const detail=modelError(error);assert.equal(detail.code,'storage_busy');assert.equal(detail.phase,'prepare');assert.equal(detail.uncertain,false);assert.equal(detail.sqliteCode,5);return true;});}finally{rpc.close();await server.close();}
  assert.equal(modelError({errcode:5}).code,'storage_busy');assert.equal(modelError({errcode:262}).code,'storage_busy');assert.notEqual(modelError(new Error('database locked text only')).code,'storage_busy');
  const unknown=Object.assign(new StorageBusyError('post-submit','enqueue'),{uncertain:true});assert.equal(modelError(unknown).uncertain,true);
  const remote={code:'storage_busy',uncertain:true};assert.equal(modelError(preSubmitError(remote,'outer','prepare')).uncertain,true);assert.equal(modelError(preSubmitError(remote,'outer','prepare')).phase,undefined);
  assert.equal(modelError(preSubmitError(new StorageBusyError('inner','enqueue'),'outer','prepare')).phase,'enqueue');
});

test('同批通知的后续领取失败时整体回滚，重试仍能领取原正文',async t=>{
  const {broker,store,c,x}=fixture(t),pair=store.pair(c.id,x.id),health=new DeliveryHealth(store),id='atomic-admission';health.enqueue(pair.id,c.id,{id,message:'必须保留的通知正文',state:'pending',kind:'explicit_recovery'});
  store.contextNotices=()=>[{id:'rotation',peerId:x.id,oldSessionId:'old',sessionId:x.sessionId!,oldEpoch:'old',epoch:'new',reason:'reset',at:Date.now(),unanswered:[],uncertain:[]}];
  let recoveries=0;(broker as any).runtimeHealth.outageRecovery=()=>{recoveries++;return undefined;};
  let fail=true;store.admitContextNotice=()=>{if(fail)throw{errcode:5,code:'ERR_SQLITE_ERROR'};return true;};
  const params={actor:{host:'claude',sessionId:c.sessionId,callId:'atomic-monitor'}};
  await assert.rejects(broker.dispatch('health.monitor',params),error=>{const detail=modelError(error);assert.equal(detail.code,'storage_busy');assert.equal(detail.phase,'prepare');assert.equal(detail.uncertain,false);return true;});
  assert.equal(health.get(pair.id,c.id,id)?.message,'必须保留的通知正文');
  assert.equal(recoveries,0,'SQL 回滚前不能提交独立故障账本');
  fail=false;const result=await broker.dispatch('health.monitor',params) as any;assert.ok(result.notices.some((notice:any)=>notice.id===id));assert.equal(health.get(pair.id,c.id,id),undefined);
});

test('hook 剩余预算不足时不领取，已提交的领取 RPC 超时不转为本地再次领取',async t=>{
  const f=healthFixture(t);await ensureHome(f.home);let calls=0;const server=await listenBroker(f.home,async()=>{calls++;return new Promise(()=>{});});
  try{
    f.store.setSetting(pairChangeKey(f.x.id),{id:'short-budget-change',pair_id:f.pair.id,session_id:f.x.sessionId,state:'pending',source:'pair_changed',message:'配对变更',at:Date.now(),cancelled_message_ids:[],uncertain_message_ids:[]});
    assert.deepEqual(await collectRuntimeNotices(f.home,'codex','storage-root',{pid:process.pid,procStart:'test'},undefined,undefined,undefined,{deadline:performance.now()+100}),[]);assert.equal(calls,0);
    assert.notEqual(f.store.setting<any>(pairChangeKey(f.x.id)).admitted,true);f.store.setSetting(pairChangeKey(f.x.id),null);
    const began=performance.now();await assert.rejects(collectRuntimeNotices(f.home,'codex','storage-root',{pid:process.pid,procStart:'test'},undefined,undefined,undefined,{deadline:performance.now()+6000}),{code:'timeout',uncertain:true});assert.ok(performance.now()-began<5000);
  }finally{await server.close();}
});

test('只重试幂等回执，锁释放后标记提交；其他错误不重试',async t=>{
  const f=healthFixture(t),native={pid:process.pid,procStart:'test'},id='ack-after-busy',health=new DeliveryHealth(f.store);
  health.enqueue(f.pair.id,f.x.id,{id,message:'回执测试',state:'pending',kind:'explicit_recovery'});
  const prepared=health.prepare(f.pair.id,f.x.id,id);
  assert.ok(prepared?.attemptId);
  await holdWriter(t,f.filename,1350);
  const began=performance.now(),ack=acknowledgeRuntimeNotice(f.home,'codex','storage-root',native,id,'submitted',undefined,undefined,3000,undefined,prepared.attemptId);
  await new Promise<void>(resolve=>setImmediate(resolve));
  assert.ok(performance.now()-began<1000,'回执等待写锁时事件循环仍可运行');
  await ack;
  assert.equal(new DeliveryHealth(f.store).peek(f.pair.id,f.x.id).some(notice=>notice.id===id),false);assert.equal(f.store.messages().length,0);
  assert.equal(health.noticeState(f.pair.id,f.x.id,id),'submitted');
  let calls=0;await assert.rejects(retryStorageReceipt(()=>{calls++;throw new Error('非锁错误');}),/非锁错误/);assert.equal(calls,1);
  calls=0;
  await assert.rejects(retryStorageReceipt(()=>updateHealthSnapshot(f.home,'codex','storage-root',undefined,()=>{
    calls++;throw {errcode:5};
  })),{code:'storage_busy'});
  assert.equal(calls,1,'进入事务后不能重放回执工作');
});

test('例行 checkpoint 在旧读快照存在时立即返回并保留该读者',t=>{
  const f=healthFixture(t),reader=new DatabaseSync(f.filename,{readOnly:true});
  try{reader.exec('BEGIN');reader.prepare('SELECT * FROM settings').all();f.store.setSetting('checkpoint-proof',true);const began=performance.now();f.store.checkpoint();assert.ok(performance.now()-began<1000);assert.ok(reader.prepare('SELECT count(*) AS n FROM peers').get());}finally{reader.exec('ROLLBACK');reader.close();}
});
