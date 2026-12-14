import assert from 'node:assert/strict';
import type {DatabaseSync} from 'node:sqlite';
import test,{type TestContext} from 'node:test';
import {Store} from '../storage/store.js';
import {statement} from '../storage/sql-statements.js';
import {registration} from './support/registration.js';
import {DeliveryHealth} from '../broker/health/delivery.js';
import {IdleNotices} from '../broker/health/idle-notices.js';
import {GroupHealthNotices} from '../broker/health/group-health-notices.js';
import {PairAnomalies} from '../broker/pairing/pair-anomalies.js';
import {claimRoomBatch,observeRoomBatch,type BatchReceipt} from '../broker/rooms/runtime.js';
import {MOD_REVISION} from '../mod-revision.js';
import {emptyDeliveryCounts} from '../broker/health/contracts.js';

function setup(t:TestContext){
  const store=Store.openBroker(':memory:');
  t.after(()=>store.close());
  const c=store.register(registration('claude','c')),x=store.register(registration('codex','x')),pair=store.pair(c.id,x.id);
  const db=(store as unknown as {db:DatabaseSync}).db;
  return{store,c,x,pair,db};
}

test('巡检按当前状态取成员，改行、回滚和坏记录不会污染下一次忙碌或暂停观察',t=>{
  const {store,c,x,db}=setup(t);
  const past=store.placeholder('codex',c.cwd);
  store.updatePeer(past.id,{state:'offline'});
  store.updatePeer(c.id,{state:'busy'});store.updatePeer(x.id,{state:'paused'});
  const ids=(state:'paused'|'busy')=>store.patrolPeers(state).map(peer=>peer.id);
  assert.deepEqual(ids('paused'),[x.id]);assert.deepEqual(ids('busy'),[c.id]);
  assert.throws(()=>store.transaction(()=>{
    store.updatePeer(c.id,{state:'offline'});
    assert.deepEqual(ids('busy'),[]);
    throw Error('回滚');
  }),/回滚/);
  const damage=db.prepare("UPDATE peers SET data='{' WHERE id=?");
  damage.run(past.id);
  assert.deepEqual(ids('busy'),[c.id]);assert.deepEqual(ids('paused'),[x.id]);
  assert.ok(store.faults.status().some(row=>row.stage==='record:peer:'+past.id));
  store.updatePeer(x.id,{state:'ready'});
  assert.deepEqual(ids('paused'),[]);
});

test('同步观察在零写入事务中复用行，直接 SQL、保存点回滚和成员变化立即失效',t=>{
  const {store,c,x,pair,db}=setup(t);
  assert.equal(db.prepare('PRAGMA auto_vacuum').get()?.auto_vacuum,2);
  store.setSetting('sample',{nested:[{v:1}]});
  const read=()=>store.setting<{nested:{v:number}[]}>('sample')!.nested[0]!;
  const settings=t.mock.method(statement(db,'SELECT value FROM settings WHERE key=?'),'get');
  const all=t.mock.method(statement(db,'SELECT id,data FROM peers ORDER BY rowid'),'all');
  const update=db.prepare("UPDATE settings SET value=json_set(value,'$.nested[0].v',?) WHERE key='sample'");
  store.withObservation(()=>{
    read().v=0;store.peers()[0]!.name='未保存';
    store.transaction(()=>{
      assert.equal(read().v,1);
      assert.equal(store.peers()[0]!.name,c.name);
      db.exec("UPDATE settings SET value='false' WHERE key='absent'");
    });
    assert.equal(read().v,1);
    assert.equal(store.peers()[0]!.name,c.name);
    assert.equal(settings.mock.callCount(),1);assert.equal(all.mock.callCount(),1);
    update.run(2);
    assert.equal(read().v,2);
    store.setSetting('key\0tail',1);assert.equal(store.setting('key\0tail'),1);
    store.setSetting('key\0tail',2);assert.equal(store.setting('key\0tail'),2);
    store.transaction(()=>{
      assert.throws(()=>store.transaction(()=>{update.run(3);assert.equal(read().v,3);throw Error('回滚');}),/回滚/);
      assert.equal(read().v,2);
    });
    store.pairs()[0]!.paused=true;
    assert.deepEqual(store.pairFor(x.id),pair);
    assert.equal(store.cooperationFor(c.id)?.paused,false);
    store.setPaused(true,pair.id);
    assert.equal(store.pairs()[0]!.paused,true);
    assert.equal(store.pairFor(x.id)?.paused,true);
    assert.equal(store.cooperationFor(c.id)?.paused,true);
  });
});

test('大名单跨观察保留近期设置，超限只淘汰旧行，修改和回滚仍立即可见',t=>{
  const {store,db}=setup(t);
  const select=t.mock.method(statement(db,'SELECT value FROM settings WHERE key=?'),'get');
  const recent='entry:8192';
  store.setSetting(recent,'原值');
  store.withObservation(()=>{for(let i=0;i<=8192;i++)store.setting('entry:'+i);});
  select.mock.resetCalls();
  store.withObservation(()=>{
    assert.equal(store.setting(recent),'原值');
    assert.equal(store.setting('entry:1'),undefined);
    assert.equal(select.mock.callCount(),0);
    assert.equal(store.setting('entry:0'),undefined);
    assert.equal(select.mock.callCount(),1);
  });
  assert.throws(()=>store.transaction(()=>{
    store.setSetting(recent,'临时值');assert.equal(store.setting(recent),'临时值');
    throw Error('回滚');
  }),/回滚/);
  assert.equal(store.withObservation(()=>store.setting(recent)),'原值');
});

test('批次反查覆盖已结算锚点后的未知副本，回滚、晚到和重复回执都保留整批凭据',t=>{
  const {store,c,x,pair,db}=setup(t),membershipId=store.rooms.membership(pair.id,x.id)!.id;
  const target={membershipId,transport:'codex' as const,sessionId:x.sessionId!,epoch:'current'};
  const ids=['first','second'].map(id=>store.accept(pair,c,id,id).id),anchor=ids[0]!,token={anchor,id:'receipt'};
  const pending=()=>store.codexRoomBatches<BatchReceipt>(membershipId,true).map(batch=>batch.id);
  const prepare=db.prepare.bind(db);
  let plan='';
  t.mock.method(db,'prepare',(sql:string)=>{
    if(sql.includes('JOIN batch_claims'))plan=prepare('EXPLAIN QUERY PLAN '+sql)
      .all(membershipId,membershipId,target.transport).map(row=>row.detail).join('\n');
    return prepare(sql);
  });
  db.prepare('INSERT INTO settings(key,value) VALUES(?,?)').run('roomBatch:broken','{');
  assert.deepEqual(pending(),[]);
  store.setSetting('roomBatch:other',{bad:'invalid',other:{claims:['invalid']},extra:{claims:'invalid'}});
  store.deleteSetting('roomBatch:broken');store.deleteSetting('roomBatch:other');
  assert.match(plan,/SEARCH d USING (?:COVERING )?INDEX room_receipt_pending/);
  assert.match(plan,/SEARCH b USING (?:COVERING )?INDEX claim_batch/);
  assert.match(plan,/SEARCH s USING .*\(key=\?\)/);
  claimRoomBatch(store,target,ids.map(id=>store.rooms.deliveryFor(id,x.id)!),token);
  store.transition(anchor,'contextObserved');
  store.transition(ids[1]!,'unknown');
  assert.deepEqual(pending(),[token.id]);
  assert.throws(()=>store.transaction(()=>{
    store.deleteSetting('roomBatch:'+anchor);
    assert.deepEqual(pending(),[]);
    throw Error('回滚');
  }),/回滚/);
  assert.deepEqual(pending(),[token.id]);
  assert.equal(store.message(ids[1]!).state,'unknown');
  assert.equal(observeRoomBatch(store,target,token,ids,'晚到回执'),true);
  assert.deepEqual(pending(),[]);
  assert.equal(observeRoomBatch(store,target,token,ids,'重复回执'),true);
  assert.equal(store.codexRoomBatches<BatchReceipt>(membershipId)[0]?.id,token.id);
  assert.equal(store.message(ids[1]!).attempts,1);
});

test('配对查询按方向取已读水位，保留未决事实且不混入多人房间消息',t=>{
  const {store,c,x,pair}=setup(t);
  const send=(call:string,from=c)=>store.accept(pair,from,call,call,undefined,undefined,'explicit',true);
  const old=send('old'),queued=send('queued'),seen=send('seen'),recent=send('recent');
  store.transition(old.id,'unknown');store.transition(queued.id,'runtimeQueued');
  store.transition(seen.id,'contextObserved');store.transition(recent.id,'unknown');
  store.transition(send('reverse',x).id,'contextObserved');
  assert.deepEqual(store.deliveryIssueFacts(pair.id,x.id).map(row=>row.id),[queued.id,recent.id]);
  assert.deepEqual(store.expectedReplyFacts(pair.id,x.id).map(row=>row.id),[seen.id]);
  assert.equal(store.lastMessageFacts(pair.id,c.id)?.id,recent.id);
  assert.equal(store.pairPendingCount(pair.id),3);
  assert.equal(store.deliveryAdmissionCounts(pair.id,c.id).unknown,2);
  const members=['a','b','d'].map(id=>store.register(registration('codex',id)).id);
  const room=store.rooms.create(members);
  store.rooms.accept({roomId:room.id,expectedRevision:room.revision,senderId:members[0]!,body:'群发',callId:'group',
    addressees:[{peerId:members[1]!,replyRequired:false}]});
  assert.equal(store.pairFor(members[0]!),undefined);
  assert.equal(store.lastMessageFacts(room.id,members[0]!),undefined);
  assert.equal(store.pairPendingCount(room.id),0);
  assert.equal(store.hasQueuedMessages(room.id,members[1]!),false);
  assert.deepEqual(store.pairs(),[pair]);
});

test('稳定的配对和健康提醒巡检不申请写锁，条件变化后仍原子更新通知',t=>{
  t.mock.timers.enable({apis:['Date'],now:1000000});
  const {store,c,x,pair,db}=setup(t),health=new DeliveryHealth(store);
  const anomalies=new PairAnomalies(store,health,'1'),idle=new IdleNotices(store,health),group=new GroupHealthNotices(store,health);
  const notice={id:'notice',state:'pending' as const,kind:'explicit_recovery',message:'待处理'};
  const refresh=()=>{
    anomalies.observe(pair,c);
    idle.observe(pair,x,5);
    group.refresh({id:pair.id,kind:'pair',subject:c,issues:[],peers:()=>[]});
    health.enqueue(pair.id,c.id,notice);
    health.updatePending(pair.id,c.id,notice.id,notice.message);
    health.promoteIdleNotices(pair.id,c.id);
    health.observe(pair,c,x,emptyDeliveryCounts(),{state:'reachable',checked_at:1000000,reasons:[]});
    health.notes(pair.id,c.id,x.id);
  };
  refresh();
  const exec=t.mock.method(db,'exec',db.exec.bind(db));
  for(let i=0;i<3;i++)store.withObservation(refresh);
  assert.equal(exec.mock.calls.some(call=>/^BEGIN IMMEDIATE/i.test(call.arguments[0])),false);
  health.updatePending(pair.id,c.id,notice.id,'已变化');
  assert.equal(health.get(pair.id,c.id,notice.id)?.message,'已变化');
  assert.equal(exec.mock.calls.filter(call=>/^BEGIN IMMEDIATE/i.test(call.arguments[0])).length,1);
});

test('Mod 重复心跳合并写入，回滚不改变最近成功时间，切换修订号立即落盘',t=>{
  t.mock.timers.enable({apis:['Date'],now:1000000});
  const {store,c}=setup(t),anomalies=new PairAnomalies(store,new DeliveryHealth(store),'0.1.2');
  const report=(revision:string)=>anomalies.integration(c,{mod:true,modVersion:'0.1.2',modRevision:revision});
  const persisted=()=>store.setting<{modSeenAt:number;modRevision:string}>('integration:'+c.id)!;
  report('old');
  t.mock.timers.tick(5000);report('old');
  assert.equal(anomalies.evidence(c).modSeenAt,1005000);
  assert.equal(persisted().modSeenAt,1000000);
  t.mock.timers.tick(5000);
  assert.throws(()=>store.transaction(()=>{report('old');throw Error('回滚');}),/回滚/);
  assert.equal(anomalies.evidence(c).modSeenAt,1005000);
  report(MOD_REVISION);assert.equal(persisted().modRevision,MOD_REVISION);
  t.mock.timers.tick(30000);report(MOD_REVISION);
  assert.equal(persisted().modSeenAt,Date.now());
});
