import assert from 'node:assert/strict';
import test,{type TestContext} from 'node:test';
import {inboxWrites} from '../broker/health/mod-inbox.js';
import type {ModOperations} from '../broker/mod-operations.js';
import {WindowRecovery} from '../broker/recovery/window-recovery.js';
import {reloadCommand} from '../integration/mod/mod-reload.js';
import {RoomRuntime} from '../broker/rooms/runtime.js';
import type {DeliveryMessage} from '../hosts/host-contract.js';
import {MOD_RELOAD_STABLE_MS} from '../integration/mod/mod-reload.js';
import {DeliveryError} from '../shared/errors.js';
import type {Store} from '../storage/store.js';
import type {Peer} from '../types.js';
import {fixture} from './support/broker-fixture.js';
import {registration} from './support/registration.js';

function setup(t:TestContext){
  const f=fixture(t),{store,c,broker,claude}=f;
  const ports=broker as unknown as {
    modOperations:ModOperations;
    deliverPair(id:string,messages:ReturnType<Store['pendingFacts']>,ready:Promise<boolean>):Promise<boolean>;
    runtimeHealth:{healthNotice(pairId:string,subject:Peer,id:string,message:string):Promise<string>};
  };
  const ops=ports.modOperations;
  const {key,epoch,pid,procStart}=store.bindings.current(c.id)!;
  const actor={host:'claude',memberId:c.id,sessionId:c.sessionId,binding:{key,epoch},callId:'窗口操作'},native={pid,procStart};
  const compact=()=>ops.compaction({actor,native,phase:'enter',compact_id:'窗口压缩'});

  async function pending(send:()=>Promise<unknown>,during:()=>void,fail=false){
    let start!:()=>void,finish!:()=>void;
    const submitted=new Promise<void>(resolve=>start=resolve),resume=new Promise<void>(resolve=>finish=resolve);
    claude.deliver=async(_peer,_endpoint,message)=>{
      const wire=message as DeliveryMessage;
      if(!await wire.beforeSubmit!(performance.now()+3000))return{state:'expired',evidence:'未通过准入'};
      wire.senderSnapshot?.();
      start();await resume;
      if(fail)throw new DeliveryError('inbox_write','写入回调失败',true);
      return{state:'unknown',evidence:'传输完成'};
    };
    const done=send();
    try{
      await Promise.race([submitted,done.then(()=>assert.fail('未进入写入阶段'))]);
      during();
    }finally{finish();await done;}
  }
  return{...f,ports,ops,actor,native,compact,pending};
}

test('配对正文先收到原生回执时，重载预约仍须等写入结束',async t=>{
  t.mock.timers.enable({apis:['Date'],now:Date.now()});
  const {store,broker,c,x,ops,ports,actor,native,pending}=setup(t);
  const pair=store.pair(c.id,x.id);
  store.saveEndpoint({...store.endpoint(c.id)!,questionSupport:true});
  const beat=()=>broker.pairAnomalies.integration(c,{mod:true,modVersion:'0.0.1',modRevision:'f'.repeat(16)});
  beat();t.mock.timers.tick(MOD_RELOAD_STABLE_MS);beat();
  const offer=ops.status(c,true).integrationAction;
  assert.ok(offer);
  const reserve=()=>ops.reload({actor,native,attempt_id:offer.attemptId,target_revision:offer.targetRevision,
    update:{kind:'reserve',completed_at:Date.now(),lease_protocol:1}});
  const message=store.accept(pair,x,'原文','投递');
  await pending(()=>ports.deliverPair(c.id,store.pendingFacts(c.id),Promise.resolve(true)),()=>{
    store.transition(message.id,'contextObserved');
    assert.equal(store.message(message.id).state,'contextObserved');
    assert.equal(ops.busy(c,true),true);
    assert.equal(reserve().recorded,false);
  });
  assert.equal(store.message(message.id).state,'contextObserved');
  assert.equal(reserve().recorded,true);
});

test('同一 Claude 进程切换会话后，未知原文只在物理写入期间阻挡压缩',async t=>{
  const {store,broker,c,x,ops,ports,pending}=setup(t),pair=store.pair(c.id,x.id);
  const message=store.accept(pair,x,'旧会话原文','投递');
  const active=()=>ops.busy(store.peer(c.id),true);
  await pending(()=>ports.deliverPair(c.id,store.pendingFacts(c.id),Promise.resolve(true)),()=>{
    const fresh=registration('claude','新会话',{contextStart:true,contextReason:'switch'});
    fresh.endpoint.configHome=broker.home;
    assert.equal(store.register(fresh).id,c.id);
    assert.equal(store.message(message.id).state,'unknown');
    assert.equal(active(),true);
  });
  assert.equal(active(),false);
  assert.equal(store.message(message.id).state,'unknown');
});

test('健康提醒提交后解除配对，写入失败回调返回前不能压缩',async t=>{
  const {store,broker,c,x,ports,compact,pending}=setup(t),pair=store.pair(c.id,x.id);
  broker.deliveryHealth.enqueue(pair.id,c.id,{id:'提醒',kind:'explicit_recovery',factKey:'故障',tier:4,wake:true,state:'pending',message:'处理故障'});
  await pending(()=>ports.runtimeHealth.healthNotice(pair.id,x,'提醒','处理故障'),()=>{
    store.unpair(pair.id);
    assert.equal(store.cooperationFor(c.id),undefined);
    assert.deepEqual(compact(),{granted:false});
  },true);
  assert.deepEqual(compact(),{granted:true});
});

test('房间正文写出后成员离开，旧资格转为未知也不能提前压缩',async t=>{
  const {store,broker,claude,c,x,compact,pending}=setup(t),room=store.rooms.create([x.id,c.id]);
  const runtime=new RoomRuntime(store,claude,{allowed:()=>true,recover:async()=>{},body:m=>m.body,
    codexDirectCapable:()=>true,codexTransport:()=>broker.adapters.codex,wakeCodex:async()=>false,wake:()=>{}});
  const copy=store.rooms.accept({roomId:room.id,expectedRevision:room.revision,senderId:x.id,callId:'房间投递',
    body:'原文',addressees:[{peerId:c.id,replyRequired:false}]}).deliveries[0]!;
  const delivery=runtime as unknown as {deliver(peer:Peer,wakes:boolean,membershipId:string):Promise<void>};
  await pending(()=>delivery.deliver(c,true,copy.membershipId),()=>{
    store.rooms.leave(room.id,c.id);
    assert.equal(store.rooms.delivery(copy)?.state,'unknown');
    assert.deepEqual(compact(),{granted:false});
  });
  assert.deepEqual(compact(),{granted:true});
});

test('同一进程换成员仍等待并行写入，旧回调不能释放后续写入或阻塞其他进程',t=>{
  const {store,c,ops}=setup(t),endpoint=store.endpoint(c.id)!,writes=inboxWrites(store);
  const alias=store.register(registration('claude','同一进程'));
  const other=registration('claude','新进程');
  other.endpoint.procStart='另一代次';
  const next=store.register(other),before=ops.revision(c.id);
  const first=writes.submit(endpoint),second=writes.submit(endpoint);
  first();first();
  assert.equal(ops.busy(alias,true),true);
  assert.equal(ops.busy(next,true),false);
  second();
  assert.equal(ops.busy(alias,true),false);
  assert.notEqual(ops.revision(c.id),before,'预检期间短暂发生的写入必须可见');
});

test('临时窗口归并在同一事务迁移原生命令和通知期限，回滚不更改巡检索引',t=>{
  t.mock.timers.enable({apis:['Date'],now:Date.now()});
  const {store,broker,c,x,ops,actor,native}=setup(t);
  const target=store.placeholder('claude',c.cwd);
  store.pair(target.id,x.id);
  const input=registration('claude',c.sessionId!);
  input.endpoint.configHome=broker.home;
  store.saveEndpoint({...store.endpoint(c.id)!,questionSupport:true});
  const beat=()=>broker.pairAnomalies.integration(c,{mod:true,modVersion:'0.0.1',modRevision:'f'.repeat(16)});
  beat();t.mock.timers.tick(MOD_RELOAD_STABLE_MS);beat();
  const action=ops.status(c,true).integrationAction!;
  const data={actor,native,attempt_id:action.attemptId,target_revision:action.targetRevision};
  const completed_at=Date.now();
  const lease_id=ops.reload({...data,update:{kind:'reserve',completed_at,lease_protocol:1}}).leaseId;
  assert.ok(lease_id);
  ops.reload({...data,update:{kind:'invoke',completed_at,lease_id}});
  const before=ops.revision(c.id),command=reloadCommand(store,c.id);
  const until=Date.now()+2000;
  store.setSetting('modMarkerUntil:'+c.id,until);
  store.setSetting('modMarkerUntil:'+target.id,until-1);
  const revision=ops.revision(target.id);
  const merge=()=>store.adopt(target.id,input,c.id);
  assert.throws(()=>store.transaction(()=>{merge();throw Error('模拟登记失败');}),/模拟登记失败/);
  assert.deepEqual(reloadCommand(store,c.id),command);
  assert.equal(ops.revision(target.id),revision);
  assert.equal(ops.status(c,false).integrationReloadCommand?.leaseId,lease_id);
  const next=merge();
  assert.notEqual(ops.revision(c.id),before);
  assert.equal(store.getPeer(c.id),undefined);
  assert.deepEqual(reloadCommand(store,target.id),command);
  assert.equal(store.setting('modMarkerUntil:'+target.id),until);
  assert.equal(ops.status(next,false).integrationReloadCommand?.leaseId,lease_id);
  assert.ok(ops.blocksDelivery(next));
  assert.throws(()=>ops.reload({...data,native:{...native,procStart:'其他进程'},update:{kind:'returned',completed_at,lease_id}}),{code:'stale_context'});
  assert.ok(ops.reload({...data,update:{kind:'returned',completed_at,lease_id}}).recorded);
  assert.equal(ops.blocksDelivery(next),false);
  assert.ok(ops.busy(next,true));
  t.mock.timers.tick(2000);
  assert.equal(ops.busy(next,true),false);
  assert.ok(ops.busy(next));
});

for(const expires of [false,true])test('两窗口同时压缩，'+(expires?'过期后停止巡检，原生再次登记仍可接续':'原操作结束后巡检自动完成合并'),async t=>{
  t.mock.timers.enable({apis:['Date'],now:Date.now()});
  const {store,broker,c,x,ops,actor,native,compact}=setup(t);
  const input=registration('claude',c.sessionId!);
  input.endpoint.configHome=broker.home;
  const old=registration('claude',c.sessionId!);
  Object.assign(old.endpoint,{pid:90102,procStart:'old',address:'old',epoch:'old',configHome:broker.home});
  const original=store.register(old);
  assert.notEqual(original.id,c.id);
  store.pair(original.id,x.id);
  const {key,epoch,pid,procStart}=store.bindings.current(original.id)!;
  const originalRequest={actor:{...actor,memberId:original.id,binding:{key,epoch}},native:{pid,procStart},compact_id:'原窗口压缩'};
  assert.ok(ops.compaction({...originalRequest,phase:'enter'}).granted);
  assert.ok(compact().granted);
  assert.throws(()=>store.adopt(original.id,input,c.id),{code:'peer_releasing'});
  assert.equal(ops.status(original,false).integrationCompact?.compactId,'原窗口压缩');
  assert.equal(ops.status(c,false).integrationCompact?.compactId,'窗口压缩');
  const recovery=new WindowRecovery(store,async records=>records.map(r=>r.pid===native.pid?'alive':'dead'));
  assert.equal((await recovery.register(input)).id,c.id);
  const waiting=()=>store.setting<Record<string,{deadline:number;nextAt:number}>>('windowRecoveryPending')?.[c.id];
  const deadline=Date.now()+300000;
  assert.equal(waiting()?.deadline,deadline);
  t.mock.timers.tick(120000);await recovery.retry(()=>{});
  assert.equal(waiting()?.deadline,deadline);
  if(expires){
    const nextAt=waiting()?.nextAt;
    t.mock.timers.tick(180000);await recovery.retry(()=>{});
    assert.equal(waiting()?.nextAt,nextAt);
    assert.equal(recovery.status(c.id)?.state,'needs_choice');
  }
  ops.compaction({...originalRequest,phase:'finish'});
  t.mock.timers.tick(5000);await recovery.retry(()=>{});
  if(expires){
    assert.equal(waiting()?.deadline,deadline);
    assert.equal((await recovery.register(input)).id,original.id);
  }
  assert.equal(waiting(),undefined);
  assert.equal(store.getPeer(c.id),undefined);
  assert.equal(ops.status(store.peer(original.id),false).integrationCompact?.compactId,'窗口压缩');
  assert.ok(ops.compaction({actor,native,phase:'finish',compact_id:'窗口压缩'}).recorded);
  assert.equal(ops.busy(store.peer(original.id),true),false);
});
