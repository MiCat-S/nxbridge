import test from 'node:test';
import assert from 'node:assert/strict';
import {open} from 'node:fs/promises';
import {writeFileSync} from 'node:fs';
import {DatabaseSync} from 'node:sqlite';
import path from 'node:path';
import {BrokerPerf} from '../broker/health/broker-perf.js';
import {Store} from '../storage/store.js';
import {temporaryDirectory} from './support/temporary.js';
import {rolloutReads} from '../hosts/codex/codex-rollout.js';
import {profileState} from '../hosts/launch-profiles.js';
import {fixture} from './support/broker-fixture.js';
import {registration} from './support/registration.js';

test('协调器只读采样不做状态投影或结算，不回显请求内容、未知方法或成员编号',async t=>{
  const {broker,store,x,c}=fixture(t);
  store.pair(c.id,x.id);
  const actor={host:c.host,sessionId:c.sessionId!,callId:'请求内容不应进入采样'};
  const status=await broker.dispatch('status',{actor,heartbeat:true}) as any;
  assert.equal(status.capabilities?.brokerTraffic,undefined);
  await assert.rejects(broker.dispatch('未登记的方法'+c.id,{}),{code:'unknown_method'});
  const sweep=t.mock.method(broker.questions,'sweep'),pairs=t.mock.method(store,'pairs');
  const snapshot=async()=>await broker.dispatch('perf.snapshot',{}) as any;
  const first=await snapshot();
  for(let i=0;i<10;i++)await broker.dispatch('ping',{});
  const after=await snapshot();
  assert.equal(sweep.mock.callCount(),0);assert.equal(pairs.mock.callCount(),0);
  assert.equal(first.totals.ipc.ping,undefined);
  assert.equal(after.totals.ipc.ping.count,10);
  assert.equal(after.totals.ipc.other.count,1);
  assert.equal(after.totals.ipc['status:heartbeat'].count,1);
  assert.equal(after.totals.ipc['perf.snapshot'],undefined);
  assert.equal(after.totals.store.waitingQuestionsScans,first.totals.store.waitingQuestionsScans);
  assert.equal(after.totals.store.pairsScans,first.totals.store.pairsScans);
  assert.ok(after.totals.store.obsHit>first.totals.store.obsHit);
  assert.ok(after.processCpuUs>=first.processCpuUs);
  assert.deepEqual(after.totals.fs,first.totals.fs);
  assert.doesNotMatch(JSON.stringify(after),new RegExp([actor.callId,c.id,'未登记的方法'].join('|')));
  const summary=(broker.status() as any).capabilities.brokerTraffic.perf;
  assert.equal(summary.ipcCalls,12);
  assert.equal(summary.minutes,undefined);
});

test('按实际返回字节计量，嵌套阶段扣除子阶段，长等待不重复计入同步耗时',async t=>{
  const {broker}=fixture(t);
  const file=path.join(broker.home,'读取样本');
  writeFileSync(file,'样本');
  let now=0;
  t.mock.method(performance,'now',()=>now);
  const perf=new BrokerPerf(),snapshot=()=>perf.snapshot() as any;
  const fd=await open(file,'r');
  try{
    const read=rolloutReads(fd,'codexHistory');
    await perf.measure('patrol','parent:内部编号',async()=>{
      now+=2;
      perf.measure('patrol','child:另一个编号',()=>{now+=3;});
      await read(0,1024);now+=95;
    });
  }finally{await fd.close();}
  const first=snapshot(),{parent,child}=first.totals.patrol;
  assert.equal(parent.syncWallMs,2);assert.equal(child.syncWallMs,3);
  assert.equal(parent.wallMs,100);assert.equal(parent.maxWallMs,100);
  assert.equal(first.minutes[0].readBytesByFamily.codexHistory,Buffer.byteLength('样本'));
  assert.doesNotMatch(JSON.stringify(first),/内部编号|另一个编号|样本/);
  for(let i=1;i<=15;i++){
    now=i*60_000;
    perf.measure('patrol','parent:'+i,()=>{});
  }
  assert.equal(first.totals.patrol.parent.count,1);
  const last=snapshot();
  assert.equal(last.totals.patrol.parent.count,16);
  assert.deepEqual(last.minutes.map((m:{minute:number})=>m.minute),Array.from({length:15},(_,i)=>i+1));
  assert.equal(last.minutes[0].readBytesByFamily.codexHistory,0);
  now=55*60_000;
  assert.deepEqual(snapshot().minutes.map((m:{minute:number})=>m.minute),[55]);
});

test('跨分钟返回或失败的调用只更新发起时段，等待期间另一调用独立计时',async t=>{
  let now=0;
  t.mock.method(performance,'now',()=>now);
  const perf=new BrokerPerf();
  const pending=perf.measure('ipc','question.wait',async()=>{now+=3;await Promise.resolve();});
  now=60_001;
  assert.throws(()=>perf.measure('patrol','turn_health:成员',()=>{now+=5;throw Error('失败');}),/失败/);
  const before=perf.snapshot() as any;
  await pending;
  const after=perf.snapshot() as any;
  assert.equal(before.minutes[0].ipc['question.wait'].wallMs,0);
  assert.equal(after.minutes[0].ipc['question.wait'].wallMs,60_006);
  assert.equal(after.minutes[0].ipc['question.wait'].syncWallMs,3);
  assert.equal(after.minutes[1].patrol.turn_health.syncWallMs,5);
  assert.equal(after.minutes[1].ipc['question.wait'],undefined);
});

test('配对首选和问题队列在回滚及另一连接提交后一起刷新',t=>{
  const temporary=temporaryDirectory(),file=path.join(temporary.directory,'账本.db'),store=Store.openBroker(file);
  const db=new DatabaseSync(file);
  t.after(async()=>{db.close();store.close();await temporary.cleanup();});
  const c=store.register(registration('claude','c')),x=store.register(registration('codex','x'));
  const pair=store.pair(c.id,x.id);
  const read=()=>store.withObservation(()=>[store.pairedUserSessions(),store.hasWaitingQuestions()]);
  db.prepare("INSERT INTO questions(id,pair_id,actor_key,status,expires_at,data) VALUES('q',?,'a','pending',1,?)")
    .run(pair.id,JSON.stringify({id:'q',pairId:pair.id,actorKey:'a',status:'pending',from:c.id,to:x.id}));
  const original=[{claude:'c',codex:'x'},true];
  assert.deepEqual(read(),original);
  assert.throws(()=>store.transaction(()=>{
    store.updatePeer(c.id,{owner:'nxbridge'});
    store.saveQuestion({...store.question('q'),status:'cancelled'});
    assert.deepEqual(read(),[{codex:'x'},false]);
    throw Error('回滚');
  }),/回滚/);
  assert.deepEqual(read(),original);
  db.prepare("UPDATE peers SET data=json_set(data,'$.owner','nxbridge') WHERE id=?").run(x.id);
  db.exec("DELETE FROM questions WHERE id='q'");
  assert.deepEqual(read(),[{claude:'c'},false]);
});

test('首次请求和配对、归属变更后立即刷新首选来源，问题在到期后首个普通请求结算',async t=>{
  const {broker,store,x,c}=fixture(t);
  const read=async()=>{await broker.dispatch('ping',{});return profileState(broker.home).preferred;};
  assert.deepEqual(await read(),{});
  const pair=store.pair(c.id,x.id);
  assert.deepEqual(await read(),{claude:'c',codex:'x'});
  const question=broker.questions.create(pair,x,{host:'codex',sessionId:'x',callId:'过期'},
    {questions:[{id:'choice',header:'格式',question:'选择格式'}]});
  const id=String(question.request_id);
  store.saveQuestion({...store.question(id),expiresAt:Date.now()-1});
  await broker.dispatch('perf.snapshot',{});
  assert.equal(store.question(id).status,'pending');
  await read();
  assert.equal(store.question(id).status,'timed_out');
  store.updatePeer(x.id,{owner:'nxbridge'});
  assert.deepEqual(await read(),{claude:'c'});
  const another=store.pair(store.register(registration('claude','c2')).id,store.register(registration('codex','x2')).id);
  assert.deepEqual(await read(),{});
  store.unpair(another.id);
  assert.deepEqual(await read(),{claude:'c'});
  store.unpair(pair.id);
  assert.deepEqual(await read(),{});
});
