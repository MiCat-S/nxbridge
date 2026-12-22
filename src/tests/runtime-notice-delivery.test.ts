import {windowRequest} from './support/takeover-controller.js';
import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import path from 'node:path';
import { mkdirSync,writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { Store } from '../storage/store.js';
import { Broker, type Adapters } from '../broker/coordinator.js';
import {DEFAULT_CONFIG} from '../config/defaults.js';
import {ensureHome} from '../ipc/home.js';
import { processIdentity } from '../process/process.js';
import { peerKeyFile, deliverClaudeInbox } from '../hosts/claude/claude-inbox.js';
import { queueRuntimeNotice, RUNTIME_NOTICE_SUMMARY } from '../broker/health/runtime-notice-delivery.js';
import { claudeObservedPermission } from '../hosts/claude/claude-inbound.js';
import {DeliveryHealth} from '../broker/health/delivery.js';
import {Takeovers} from '../broker/recovery/takeover.js';
import { brokerOutageNotice, brokerOutageState, observeBrokerReachable } from '../broker/broker-outage.js';
import { acknowledgeRuntimeNotice, collectRuntimeNotices } from '../broker/health/runtime-monitor.js';
import type {RuntimeNotice} from '../broker/health/contracts.js';
import {mod,type ModExecution} from '../integration/mod/mod-control.js';
import { FakeAdapter } from './support/fake-adapter.js';
import { MOD_REVISION } from '../mod-revision.js';
import { registration } from './support/registration.js';
import { temporaryDirectory } from './support/temporary.js';
import { listenBroker } from '../ipc/ipc.js';
import { StorageBusyError } from '../storage/storage-errors.js';
import {RoomImages} from '../broker/rooms/images.js';
import {observedClaudeImageEvidence} from '../broker/rooms/image-evidence.js';
import {imageScopeOf} from '../media/read-grant.js';

async function inboxFixture(t:TestContext,revision='0123456789abcdef'){
  const temp=temporaryDirectory(),home=path.join(temp.directory,'bridge'),configHome=path.join(temp.directory,'claude');await ensureHome(home);mkdirSync(path.join(configHome,'sessions'),{recursive:true});
  const store=new Store(path.join(home,'nxbridge.db')),native=await processIdentity(process.pid);
  const address=process.platform==='win32'?'\\\\.\\pipe\\nxbridge-notice-'+randomUUID():path.join(temp.directory,'notice.sock'),payloads:any[]=[];
  const server=net.createServer(socket=>{let buffer='';socket.setEncoding('utf8');socket.on('error',()=>{});socket.on('data',chunk=>{buffer+=chunk;let at;while((at=buffer.indexOf('\n'))>=0){const row=JSON.parse(buffer.slice(0,at));buffer=buffer.slice(at+1);if(row.msgV)payloads.push(row);}});});
  const broker=new Broker(store,DEFAULT_CONFIG,{claude:new FakeAdapter(),codex:new FakeAdapter()} as unknown as Adapters,home);
  await new Promise<void>(resolve=>server.listen(address,resolve));t.after(async()=>{await broker.stop();await new Promise<void>(resolve=>server.close(()=>resolve()));store.close();await temp.cleanup();});
  const input=registration('claude','native-notice',{cwd:temp.directory,endpoint:{mode:'claude-inbox',address,epoch:'notice-endpoint',pid:native.pid,procStart:native.startedAt,configHome,modRevision:revision}});
  const c=store.register(input),x=store.register(registration('codex','partner'));
  store.saveEndpoint({...store.endpoint(c.id)!,modRevision:revision});const pair=store.pair(c.id,x.id),binding=store.bindings.current(c.id)!;
  writeFileSync(path.join(configHome,'sessions',native.pid+'.json'),JSON.stringify({sessionId:c.sessionId,cwd:temp.directory,procStart:native.startedAt}),'utf8');
  if(process.platform==='win32')writeFileSync(peerKeyFile(native.pid,address,configHome),JSON.stringify({peerToken:'a'.repeat(32),procStart:native.startedAt}),'utf8');
  const id=randomUUID(),identity={pid:native.pid,procStart:native.startedAt},lease={key:binding.key,epoch:binding.epoch};
  return{store,broker,input,c,pair,payloads,id,identity,lease,address,revision,home,server};
}

test('inbox 提交前 SQLite 繁忙保留类型和阶段，正文未写入；同步等待也受原投递截止约束',async t=>{
  const {store,c,pair,payloads}=await inboxFixture(t),sender=store.peer(pair.codex),endpoint=store.endpoint(c.id)!,message=store.accept(pair,sender,'不能重复发送的正文','busy-before-submit');
  await assert.rejects(deliverClaudeInbox(c,endpoint,{...message,beforeSubmit:async()=>{throw{code:'ERR_SQLITE_ERROR',errcode:5};}},sender,()=>endpoint.configHome!),error=>error instanceof StorageBusyError&&error.phase==='enqueue'&&!error.uncertain);
  assert.equal(payloads.length,0);
  await assert.rejects(deliverClaudeInbox(c,endpoint,{...message,beforeSubmit:async()=>{Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,3100);return true;}},sender,()=>endpoint.configHome!),{code:'inbox_timeout',uncertain:false});
  assert.equal(payloads.length,0);
});

test('写入在投递期限前完成时，观察窗口跨过期限仍按已写出返回，不误报超时',async t=>{
  const {store,c,pair,payloads,server}=await inboxFixture(t),sender=store.peer(pair.codex),endpoint=store.endpoint(c.id)!,message=store.accept(pair,sender,'期限前已经写出的正文','late-window');
  for(const expired of [true,false]){
    let clock=0,deadline=0,writtenAt=0,client:net.Socket|undefined,finishWrite!:()=>void,receivePayload!:()=>void;
    const written=new Promise<void>(resolve=>{finishWrite=resolve;}),received=new Promise<void>(resolve=>{receivePayload=resolve;}),count=payloads.length;
    const onConnection=(socket:net.Socket)=>socket.on('data',()=>{if(payloads.length>count)receivePayload();});
    server.on('connection',onConnection);
    const connect=net.createConnection;
    t.mock.method(net,'createConnection',(...args:any[])=>{
      const socket:net.Socket=Reflect.apply(connect,net,args);
      if(args[0]!==endpoint.address)return socket;
      client=socket;clock=performance.now();

      t.mock.method(performance,'now',()=>clock);t.mock.timers.enable({apis:['setTimeout']});
      const write=socket.write;
      t.mock.method(socket,'write',(...args:any[])=>{
        const callback=args.pop();
        return Reflect.apply(write,socket,[...args,(error:Error|null|undefined)=>{callback(error);writtenAt=clock;finishWrite();}]);
      });
      return socket;
    });
    try{
      const delivery=deliverClaudeInbox(c,endpoint,{...message,beforeSubmit:async limit=>{
        deadline=limit!;
        if(expired)clock=deadline+1;
        else{const advance=deadline-clock-150;clock+=advance;t.mock.timers.tick(advance);}
        return true;
      }},sender,()=>endpoint.configHome!);
      if(expired){
        await assert.rejects(Promise.race([delivery,written.then(()=>{throw Error('提交期限后仍发生写入。');})]),{code:'inbox_timeout',uncertain:false,phase:'enqueue'});
        assert.equal(payloads.length,count);
      }else{
        await Promise.race([Promise.all([written,received]),delivery.then(()=>{throw Error('观察窗口结束前提前返回。');})]);
        assert.ok(writtenAt<deadline);
        clock+=200;t.mock.timers.tick(200);
        const result=await delivery;
        assert.ok(performance.now()>deadline);assert.equal(result.state,'unknown');assert.equal(payloads.length,count+1);
      }
    }finally{client?.destroy();t.mock.timers.reset();t.mock.restoreAll();server.off('connection',onConnection);}
  }
});

test('Windows inbox 接受原生升级后的凭证格式，仍拒绝空凭证和错误代次',{skip:process.platform!=='win32'},async t=>{
  const {store,c,pair,payloads}=await inboxFixture(t),sender=store.peer(pair.codex),endpoint=store.endpoint(c.id)!,message=store.accept(pair,sender,'新版原生凭证','peer-token-upgrade');
  const file=peerKeyFile(endpoint.pid!,endpoint.address,endpoint.configHome!);
  writeFileSync(file,JSON.stringify({peerToken:'native-v2/token:longer-format',procStart:endpoint.procStart}),'utf8');
  await deliverClaudeInbox(c,endpoint,message,sender,()=>endpoint.configHome!);assert.equal(payloads.length,1);
  for(const patch of [{peerToken:'',procStart:endpoint.procStart},{peerToken:12,procStart:endpoint.procStart},{peerToken:'native-v2/token:longer-format',procStart:'other-generation'}]){
    writeFileSync(file,JSON.stringify(patch),'utf8');
    await assert.rejects(deliverClaudeInbox(c,endpoint,message,sender,()=>endpoint.configHome!),{code:'peer_key_mismatch'});
  }
  assert.equal(payloads.length,1);
});

test('broker 完全离线时 Mod 原生 inbox 仍能唤醒一次，消费时领取正文且不重排',async t=>{
  const {store,c,payloads,identity,lease,address,revision,home}=await inboxFixture(t),actor={host:'claude' as const,peerId:c.id,sessionId:c.sessionId!,...identity};
  const since=Date.now()-120001;for(const offset of [0,40000,80000])await brokerOutageNotice(home,actor,{now:since+offset,admit:false},async()=>['alive']);
  const signals=await collectRuntimeNotices(home,'claude',c.sessionId!,identity,undefined,undefined,revision,{admit:false,binding:lease});
  const signal=signals.find(notice=>notice.source==='broker_outage')!;assert.equal(signal.wake,true);
  assert.deepEqual(await queueRuntimeNotice(home,c.sessionId!,identity,lease,address,signal.id,revision),{queued:true});
  assert.ok('drop' in await queueRuntimeNotice(home,c.sessionId!,identity,lease,address,signal.id,revision));assert.equal(payloads.length,1);
  const prepare=()=>collectRuntimeNotices(home,'claude',c.sessionId!,identity,undefined,undefined,revision,{noticeId:signal.id,binding:lease});
  store.setSetting('modReloadRestart:'+c.id,{phase:'stopping',committed:true});
  assert.deepEqual(await prepare(),[]);
  store.setSetting('modReloadRestart:'+c.id,null);
  const prepared=await prepare();
  assert.equal(prepared[0]?.id,signal.id);assert.match(prepared[0]!.message,/No active coordinator lock.*bootstrap once/);assert.equal(brokerOutageState(home)?.claim?.state,'admitted');
  assert.equal((await collectRuntimeNotices(home,'claude',c.sessionId!,identity,undefined,undefined,revision,{noticeId:signal.id,binding:lease})).some(notice=>notice.source==='broker_outage'),false);
});

async function offlineRoomInbox(t:TestContext){
  const f=await inboxFixture(t,MOD_REVISION),{store,c,pair,identity,lease,address,revision,home}=f;
  f.broker.enableRooms();
  store.rooms.adoptPair(pair.id,store.rooms.room(pair.id)!.revision);
  t.mock.timers.enable({apis:['Date'],now:Date.now()});
  const monitor=async(noticeId?:string)=>(await collectRuntimeNotices(home,'claude',c.sessionId!,identity,undefined,undefined,revision,
    {binding:lease,admit:noticeId!==undefined,noticeId})).find(notice=>notice.source==='broker_outage');
  const queue=(id:string)=>queueRuntimeNotice(home,c.sessionId!,identity,lease,address,id,revision);
  const ack=(id:string,state:'submitted'|'denied',stage?:'reserved'|'enqueued')=>
    acknowledgeRuntimeNotice(home,'claude',c.sessionId!,identity,id,state,undefined,undefined,undefined,lease,undefined,stage);
  const inbound=(policy:'hold'|'refuse'|'default',permission:'unknown'|'prompting'|'bypass'='prompting')=>{
    const observedAt=Date.now();
    store.saveEndpoint({...store.endpoint(c.id)!,nativeInbound:{policy,permission,observedAt},nativePermission:{permission,observedAt}});
  };
  inbound('default');

  for(const elapsed of [0,40000,40000]){t.mock.timers.tick(elapsed);assert.equal(await monitor(),undefined);}
  t.mock.timers.tick(40001);
  return{...f,monitor,queue,ack,inbound};
}

test('配对升房后 Claude 断线唤醒沿用同一尝试，原生标记只入队一次，取件才提交正文',async t=>{
  const {monitor,queue,ack,payloads,home,store,pair,inbound}=await offlineRoomInbox(t);
  const signal=await monitor();assert.ok(signal?.wake);
  assert.equal(signal.message,undefined);assert.equal((await monitor())?.id,signal.id);
  assert.equal(await monitor(signal.id),undefined,'没有标记不得直接领取正文');
  const pending=queue(signal.id);
  inbound('default','bypass');
  assert.deepEqual(await pending,{queued:true});
  assert.ok(!('queued' in await queue(signal.id)));assert.equal(payloads.length,1);
  const marker=payloads[0];
  assert.match(marker.message.content,/from-mode="bypass"/);
  assert.equal(marker.msg_id,signal.id);assert.equal(marker.uuid,signal.id);
  assert.match(marker.message.content,/from-name="nxbridge runtime monitor \(nxbridge:claude\)"/);
  assert.ok(marker.message.content.includes('notice_id='+signal.id+']\n'+RUNTIME_NOTICE_SUMMARY+'\n'));
  assert.doesNotMatch(marker.message.content,/bootstrap|recovery task/);
  assert.equal(brokerOutageState(home)?.claim?.state,'enqueued');
  const body=await monitor(signal.id);assert.equal(body?.id,signal.id);assert.equal(body?.wake,true);
  assert.match(body!.message,/bootstrap once/);
  await ack(signal.id,'submitted');
  assert.equal(brokerOutageState(home)?.claim?.state,'admitted');
  assert.equal(await monitor(signal.id),undefined);assert.equal(await monitor(),undefined);
  assert.equal(store.rooms.history(pair.id).length,0);
});

test('房间断线票已记为入队时主库提交繁忙，退回原票且不写入 Claude 收件箱',async t=>{
  const {monitor,queue,store,home,server}=await offlineRoomInbox(t);
  const signal=await monitor();assert.ok(signal?.wake);
  const main=store.readSnapshot(db=>db.location()),exec=DatabaseSync.prototype.exec;
  const received=new Promise<number>(resolve=>server.once('connection',socket=>socket.once('close',()=>resolve(socket.bytesRead))));
  let blocked=false;

  const commit=t.mock.method(DatabaseSync.prototype,'exec',function(this:DatabaseSync,sql:string){
    if(!blocked&&sql==='COMMIT'&&this.location()===main&&brokerOutageState(home)?.claim?.state==='enqueued'){
      blocked=true;
      throw Object.assign(new Error('模拟主库提交繁忙'),{code:'ERR_SQLITE_ERROR',errcode:5});
    }
    return exec.call(this,sql);
  });
  try{
    await assert.rejects(queue(signal.id),error=>error instanceof StorageBusyError&&error.sqliteCode===5&&
      error.phase==='enqueue'&&error.uncertain===false);
  }finally{commit.mock.restore();}
  assert.equal(blocked,true);
  const ledger=brokerOutageState(home);assert.ok(ledger);
  assert.equal(ledger.claim,undefined);
  assert.equal(await received,0);
});

test('房间 Claude 明确未送达的回执仅退回同一尝试、同一阶段且尚未领取正文的票',async t=>{
  const {monitor,queue,ack,home}=await offlineRoomInbox(t);
  const first=await monitor();assert.ok(first?.wake);
  await ack(first.id,'denied');
  await ack(first.id,'denied','enqueued');
  assert.equal(brokerOutageState(home)?.claim?.state,'reserved');
  await ack(first.id,'denied','reserved');
  assert.equal(brokerOutageState(home)?.claim,undefined);

  t.mock.timers.tick(60001);
  const next=await monitor();assert.ok(next?.wake);assert.notEqual(next.id,first.id);
  assert.deepEqual(await queue(next.id),{queued:true});
  await ack(first.id,'denied','enqueued');
  await ack(next.id,'denied');
  await ack(next.id,'denied','reserved');
  assert.equal((await monitor(next.id))?.id,next.id,'旧票、缺少阶段和迟到的预约回执都不能撤销已入队标记');
  await ack(next.id,'denied','enqueued');
  assert.equal(brokerOutageState(home)?.claim?.state,'admitted');
});

test('房间 Claude 断线领取逐次核对入站策略、房间暂停和原端点代次',async t=>{
  const {monitor,queue,ack,inbound,store,c,pair,payloads,home}=await offlineRoomInbox(t);
  for(const policy of ['hold','refuse','default'] as const){
    inbound(policy,policy==='default'?'unknown':'prompting');
    assert.notEqual((await monitor())?.wake,true,policy);assert.equal(brokerOutageState(home)?.claim,undefined);
  }
  inbound('default');
  const first=await monitor();assert.ok(first?.wake);
  const writing=queue(first.id);
  inbound('hold');
  assert.ok(!('queued' in await writing));assert.equal(payloads.length,0);
  inbound('default');t.mock.timers.tick(60001);
  const signal=await monitor();assert.ok(signal?.wake);assert.notEqual(signal.id,first.id);
  assert.deepEqual(await queue(signal.id),{queued:true});
  store.rooms.setPaused(pair.id,true);
  assert.equal(await monitor(signal.id),undefined);assert.equal(brokerOutageState(home)?.claim?.state,'enqueued');
  store.rooms.setPaused(pair.id,false);
  const prior=store.endpoint(c.id)!;
  store.deactivate(c.id,prior.epoch);store.saveEndpoint({...prior,epoch:randomUUID()});
  assert.equal(await monitor(signal.id),undefined);
  await ack(signal.id,'denied','enqueued');
  assert.equal(brokerOutageState(home)?.claim?.state,'enqueued','新端点不能消费或退回原票');
  t.mock.timers.tick(120001);
  const renewed=await monitor();assert.ok(renewed?.wake);assert.notEqual(renewed.id,signal.id);
  assert.equal(payloads.length,1);
});

test('离线房间 Mod 在监测、入队和取件时核对根绑定及本次入站设置',async t=>{
  const {home,input,c,identity:{pid,procStart},lease,address,revision,payloads}=await offlineRoomInbox(t);
  const record={sessionId:c.sessionId!,cwd:input.cwd,procStart};
  const execution:ModExecution={home,configHome:input.endpoint.configHome!,
    identity:{record,pid,native:{pid,parentPid:process.ppid,name:'claude',startedAt:procStart}},
    request:async()=>assert.fail('离线通知不得通过登记启动协调器')};
  const observedAt=Date.now(),context={sessionId:record.sessionId,inbox:address,binding:lease,contextStart:false,
    mod_revision:revision,nativePermission:{mode:'default',observedAt},nativeInbound:{policy:'default',observedAt}};
  const {credential}=await mod({...context,operation:'control-open'},execution) as {credential:unknown};
  assert.ok(credential);
  const monitor=async(extra:object={},id?:string)=>(await mod({...context,...(id?
    {operation:'monitor-prepare',notice_id:id}:{operation:'monitor',read_credential:credential}),...extra},execution) as {notices:RuntimeNotice[]}).notices;
  const enqueue=(id:string,extra:object={})=>mod({...context,operation:'monitor-enqueue',notice_id:id,...extra},execution);

  const blocked=[{binding:undefined},{binding:{...lease,epoch:'旧绑定'}},{nativePermission:{mode:'unknown',observedAt}},
    {nativePermission:{mode:'unknown',observedAt:observedAt+1},nativeDecision:{bash:'allow',observedAt}},
    ...['hold','refuse','unknown'].map(policy=>({nativeInbound:{policy,observedAt}}))];
  await assert.rejects(monitor({agentId:'child'}),{code:'subagent_denied'});
  for(const extra of blocked)assert.deepEqual(await monitor(extra),[],JSON.stringify(extra));
  assert.deepEqual(await monitor({read_credential:undefined,nativeInbound:{policy:'hold',observedAt}}),[]);
  assert.equal(brokerOutageState(home)?.claim,undefined);

  const [first]=await monitor();assert.ok(first?.wake);
  await assert.rejects(enqueue(first.id,{via:'child'}),{code:'subagent_denied'});
  await enqueue(first.id,{nativeInbound:{policy:'refuse',observedAt}});
  assert.equal(payloads.length,0);
  t.mock.timers.tick(60001);
  const [signal]=await monitor();assert.ok(signal?.wake);
  assert.deepEqual(await enqueue(signal.id),{queued:true});
  const deny={...context,operation:'monitor-ack',notice_id:signal.id,state:'denied'};
  await mod(deny,execution);
  await mod({...deny,outage_stage:'reserved'},execution);
  await mod({...deny,outage_stage:'enqueued',state:'unknown'},execution);
  assert.equal(brokerOutageState(home)?.claim?.state,'enqueued');
  await assert.rejects(monitor({agentId:'child'},signal.id),{code:'subagent_denied'});
  for(const extra of blocked)assert.deepEqual(await monitor(extra,signal.id),[],JSON.stringify(extra));
  const [body]=await monitor({},signal.id);
  assert.equal(body?.id,signal.id);assert.match(body!.message,/bootstrap once/);
  assert.equal(payloads.length,1);
});

test('房间 Claude 明确拒绝后仅被动附加，协调器稳定恢复后按原窗口取一次恢复说明',async t=>{
  const {monitor,queue,ack,payloads,home,broker,c,lease,identity,revision}=await offlineRoomInbox(t);
  const signal=await monitor();assert.ok(signal?.wake);
  assert.deepEqual(await queue(signal.id),{queued:true});await ack(signal.id,'denied','enqueued');
  const passive=await monitor();assert.ok(passive);assert.equal(passive.wake,false);assert.notEqual(passive.id,signal.id);
  const body=await monitor(passive.id);
  assert.equal(body?.wake,false);assert.equal(body?.id,passive.id);assert.equal(body?.claimedBy,undefined);
  assert.equal(await monitor(passive.id),undefined);assert.equal(brokerOutageState(home)?.claim,undefined);
  const server=await listenBroker(home,(method,params)=>broker.dispatch(method,params));
  try{
    for(const elapsed of [0,40000,40000]){
      t.mock.timers.tick(elapsed);observeBrokerReachable(home);
      assert.equal(await monitor(),undefined);
    }
    t.mock.timers.tick(40001);observeBrokerReachable(home);
    const quick=async()=>{
      const actor={host:'claude',memberId:c.id,sessionId:c.sessionId,callId:'room-recovery',binding:lease};
      const result=await (broker as any).modRead(actor,'monitor',{sessionId:c.sessionId,native:identity,revision},'notice-endpoint');
      return result.notices.find((n:RuntimeNotice)=>n.source==='broker_outage');
    };
    const signalOnly=await quick();
    assert.equal(signalOnly?.wake,false);assert.equal(signalOnly.message,undefined);
    const recovery=await monitor();assert.ok(recovery);assert.equal(recovery.epoch,signal.epoch);
    assert.equal(signalOnly.id,recovery.id);
    assert.equal(recovery.tier,3);assert.equal(recovery.wake,false);
    assert.equal((await monitor(recovery.id))?.phase,'recovery');
    assert.equal(await quick(),undefined);
    assert.equal(await monitor(recovery.id),undefined);assert.equal(payloads.length,1);
  }finally{await server.close();}
});

test('领取账本损坏不会丢弃正常协调器已经提供的通知',async t=>{
  const f=await inboxFixture(t),server=await listenBroker(f.home,(method,params)=>f.broker.dispatch(method,params));
  try{
    writeFileSync(path.join(f.home,'run','broker-outage.db'),'invalid sqlite','utf8');
    new DeliveryHealth(f.store).enqueue(f.pair.id,f.c.id,{id:f.id,message:'正常通知继续提供',state:'pending',kind:'explicit_recovery'});
    const notices=await collectRuntimeNotices(f.home,'claude',f.c.sessionId!,f.identity,undefined,undefined,f.revision,{binding:f.lease});
    assert.ok(notices.some(value=>value.id===f.id&&value.message==='正常通知继续提供'));
  }finally{await server.close();}
});

test('独立监测的标记写入和压缩共用持久门禁，拒绝时保留未领取提醒',async t=>{
  const {store,broker,c,pair,payloads,id,identity,lease,address,revision,home}=await inboxFixture(t);
  const health=new DeliveryHealth(store);
  health.enqueue(pair.id,c.id,{id,message:'等待收件箱',state:'pending',kind:'explicit_recovery'});
  const enqueue=()=>queueRuntimeNotice(home,c.sessionId!,identity,lease,address,id,revision,'prompting');
  const actor={host:'claude',sessionId:c.sessionId,binding:lease,callId:id};
  const compact=(phase:string)=>broker.dispatch('mod.compact',{actor,native:identity,phase,compact_id:'monitor'});
  assert.deepEqual(await compact('enter'),{granted:true});
  assert.deepEqual(await enqueue(),{deferred:true});
  assert.equal(payloads.length,0);assert.equal(health.get(pair.id,c.id,id)?.state,'pending');
  await compact('finish');
  store.setSetting('modReloadRestart:'+c.id,{phase:'stopping',committed:true});
  assert.deepEqual(await enqueue(),{deferred:true});
  assert.equal(payloads.length,0);assert.equal(health.get(pair.id,c.id,id)?.state,'pending');
  store.setSetting('modReloadRestart:'+c.id,null);
  assert.deepEqual(await enqueue(),{queued:true});
  assert.equal(payloads.length,1);
  assert.deepEqual(await compact('enter'),{granted:false});
});

test('未知发送类别仍提交原生 inbox，连接后刷新证据且换上下文不借用旧类别',async t=>{
  const {store,c,pair,payloads}=await inboxFixture(t),sender=store.peer(pair.codex),endpoint=store.endpoint(c.id)!;
  const message=store.accept(pair,sender,'原生未知类别任务','unknown-class');store.updatePeer(sender.id,{permission:'unknown'});
  await deliverClaudeInbox(c,endpoint,message,{...sender,permission:'unknown'},()=>endpoint.configHome!);
  assert.equal(payloads.length,1);assert.doesNotMatch(payloads[0].message.content,/from-mode=/);
  await deliverClaudeInbox(c,endpoint,{...message,beforeSubmit:async()=>{store.updatePeer(sender.id,{permission:'prompting'});return true;},senderSnapshot:()=>store.peer(sender.id)},{...sender,permission:'unknown'},()=>endpoint.configHome!);
  assert.match(payloads[1].message.content,/from-mode="prompting"/);
  await deliverClaudeInbox(c,endpoint,{...message,senderSnapshot:()=>({...sender,sessionId:'changed',permission:'bypass'})},{...sender,permission:'unknown'},()=>endpoint.configHome!);
  assert.doesNotMatch(payloads[2].message.content,/from-mode=/);
});

test('原生通知显示简短说明，保留真实权限和会话围栏，不提前附入故障正文或准入',async t=>{
  const {store,c,pair,payloads,id,identity,lease,address,revision,home}=await inboxFixture(t);
  new DeliveryHealth(store).enqueue(pair.id,c.id,{id,message:'不得在排队时写入的故障正文',state:'pending',kind:'explicit_recovery'});
  for(const mode of ['default','acceptEdits','dontAsk','auto'])assert.equal(claudeObservedPermission(mode),'prompting');
  assert.equal(claudeObservedPermission('plan'),'bypass');
  assert.equal(claudeObservedPermission('bypassPermissions'),'bypass');assert.equal(claudeObservedPermission(),'unknown');assert.equal(claudeObservedPermission('future-mode'),'unknown');
  assert.deepEqual(await queueRuntimeNotice(home,c.sessionId!,identity,lease,address,id,revision,'prompting'),{queued:true});assert.equal(payloads.length,1);
  const payload=payloads[0];assert.match(payload.message.content,/system_notice source=runtime_monitor notice_id=/);assert.doesNotMatch(payload.message.content,/notice pickup|不得在排队时|from="/);assert.match(payload.message.content,/nxbridge runtime monitor.*from-mode="prompting"/);assert.equal(payload.from,undefined);
  assert.ok(payload.message.content.includes('\n'+RUNTIME_NOTICE_SUMMARY+'\n'),'原生界面必须有可见说明，不能只显示标题');
  for(const change of [{sessionId:'other'},{identity:{...identity,procStart:'wrong'}},{lease:{...lease,epoch:'stale'}},{address:address+'-other'},{revision:'fedcba9876543210'}]){
    await assert.rejects(queueRuntimeNotice(home,change.sessionId??c.sessionId!,change.identity??identity,change.lease??lease,change.address??address,id,change.revision??revision,'prompting'),{code:'session_changed'});
  }
  assert.deepEqual(await queueRuntimeNotice(home,c.sessionId!,identity,lease,address,id,revision,'unknown'),{queued:true});assert.doesNotMatch(payloads.at(-1).message.content,/from-mode=/);
  assert.equal(payloads.length,2);assert.equal(store.messages().length,0);assert.equal(store.setting('healthNoticeAdmission:'+c.id),undefined);
  assert.equal(new DeliveryHealth(store).get(pair.id,c.id,id)?.state,'pending');
});

test('重载后的空闲通知沿用同代次实际权限，明确未知或进程换代时不沿用',async t=>{
  const {store,broker,input,c,pair,payloads,id,identity,address,revision,home}=await inboxFixture(t);
  new DeliveryHealth(store).enqueue(pair.id,c.id,{id,message:'权限验收',state:'pending',kind:'explicit_recovery'});
  const enqueue=(permission?:'prompting'|'bypass'|'unknown')=>{const binding=store.bindings.current(c.id)!;return queueRuntimeNotice(home,c.sessionId!,identity,{key:binding.key,epoch:binding.epoch},address,id,revision,permission);};

  assert.equal(store.peer(c.id).permission,'prompting');
  assert.deepEqual(await enqueue(),{queued:true});assert.doesNotMatch(payloads.at(-1).message.content,/from-mode=/);
  const observed={permission:'bypass' as const,observedAt:Date.now()};
  await broker.dispatch('register',{...input,permission:'bypass',endpoint:{...input.endpoint,nativePermission:observed,nativeInbound:{policy:'default',observedAt:Date.now()}}});

  await broker.dispatch('register',{...input,permission:undefined,endpoint:{...input.endpoint,nativeInbound:{policy:'default',observedAt:Date.now()}}});
  assert.deepEqual(store.endpoint(c.id)!.nativePermission,observed);
  assert.equal(store.endpoint(c.id)!.nativeInbound?.permission,'bypass');
  assert.deepEqual(await enqueue(),{queued:true});assert.match(payloads.at(-1).message.content,/from-mode="bypass"/);
  assert.deepEqual(await enqueue('unknown'),{queued:true});assert.doesNotMatch(payloads.at(-1).message.content,/from-mode=/);
  await broker.dispatch('register',{...input,endpoint:{...input.endpoint,nativePermission:{permission:'unknown',observedAt:Date.now()}}});
  assert.deepEqual(await enqueue(),{queued:true});assert.doesNotMatch(payloads.at(-1).message.content,/from-mode=/);
  assert.equal(payloads.length,4);

  store.adopt(c.id,{...input,endpoint:{...input.endpoint,procStart:'previous-generation',nativePermission:observed}});
  store.adopt(c.id,{...input,permission:undefined});
  assert.equal(store.endpoint(c.id)!.nativePermission,undefined);
  assert.equal(store.endpoint(c.id)!.nativeInbound,undefined);
  assert.deepEqual(await enqueue(),{drop:'condition resolved before delivery'},'旧绑定的通知不能发给重新接续的成员');
  assert.equal(payloads.length,4);
  new DeliveryHealth(store).enqueue(pair.id,c.id,{id,message:'接续后再次核验权限',state:'pending',kind:'explicit_recovery'});
  assert.deepEqual(await enqueue(),{queued:true});assert.doesNotMatch(payloads.at(-1).message.content,/from-mode=/);
  assert.equal(payloads.length,5);
});

test('升级前的端点权限观察只在同代次重载时保留，不从普通成员状态猜测',async t=>{
  const {store,broker,input,c,pair,payloads,id,identity,lease,address,revision,home}=await inboxFixture(t);
  new DeliveryHealth(store).enqueue(pair.id,c.id,{id,message:'权限验收',state:'pending',kind:'explicit_recovery'});
  store.saveEndpoint({...store.endpoint(c.id)!,nativeInbound:{policy:'default',permission:'prompting',observedAt:Date.now()}});
  store.updatePeer(c.id,{permission:'bypass'});
  await broker.dispatch('register',{...input,permission:undefined,endpoint:{...input.endpoint,nativeInbound:{policy:'default',observedAt:Date.now()}}});
  assert.deepEqual(await queueRuntimeNotice(home,c.sessionId!,identity,lease,address,id,revision),{queued:true});
  assert.match(payloads[0].message.content,/from-mode="prompting"/);
});

test('通知在连接前或实际写入前已撤销时不唤醒宿主，不登记准入或普通消息',async t=>{
  const f=await inboxFixture(t),health=new DeliveryHealth(f.store),enqueue=(id:string)=>queueRuntimeNotice(f.home,f.c.sessionId!,f.identity,f.lease,f.address,id,f.revision,'prompting');
  assert.deepEqual(await enqueue('missing'),{drop:'condition resolved before delivery'});
  for(const late of [false,true]){
    const id=randomUUID();health.enqueue(f.pair.id,f.c.id,{id,message:'已恢复故障',state:'pending',kind:'explicit_recovery'});
    if(!late)health.cancel(f.pair.id,f.c.id,id);
    const writing=enqueue(id);
    if(late)health.cancel(f.pair.id,f.c.id,id);
    assert.deepEqual(await writing,{drop:'condition resolved before delivery'});
  }
  assert.equal(f.payloads.length,0);assert.equal(f.store.messages().length,0);assert.equal(f.store.setting('healthNoticeAdmission:'+f.c.id),undefined);
});

test('空闲限定提醒在原生写入前遇到忙碌会暂缓，恢复空闲后沿用原编号且不提前准入',async t=>{
  const {store,c,pair,payloads,id,identity,lease,address,revision,home}=await inboxFixture(t),health=new DeliveryHealth(store);
  health.enqueue(pair.id,c.id,{id,message:'只在空闲边界领取的完成事实',state:'pending',source:'background_completed',tier:4,readyOnly:true});
  store.updatePeer(c.id,{state:'busy'});
  assert.deepEqual(await queueRuntimeNotice(home,c.sessionId!,identity,lease,address,id,revision),{deferred:true});
  assert.equal(payloads.length,0);assert.equal(health.get(pair.id,c.id,id)?.state,'pending');assert.equal(store.setting('healthNoticeAdmission:'+c.id),undefined);
  store.updatePeer(c.id,{state:'ready'});
  assert.deepEqual(await queueRuntimeNotice(home,c.sessionId!,identity,lease,address,id,revision),{queued:true});
  assert.equal(payloads.length,1);assert.ok(payloads[0].message.content.includes(id));assert.ok(!payloads[0].message.content.includes('只在空闲边界领取的完成事实'));
  assert.equal(store.setting('healthNoticeAdmission:'+c.id),undefined,'标记入队不能消耗正文准入和转达次数');
});

test('原生队列拒绝信息类通知，正文保留给正常取件',async t=>{
  const f=await inboxFixture(t),health=new DeliveryHealth(f.store);health.enqueue(f.pair.id,f.c.id,{id:f.id,message:'仅供告知的事实',state:'pending',kind:'runtime'});
  assert.deepEqual(await queueRuntimeNotice(f.home,f.c.sessionId!,f.identity,f.lease,f.address,f.id,f.revision,'prompting'),{drop:'condition resolved before delivery'});
  assert.equal(f.payloads.length,0);assert.equal(health.get(f.pair.id,f.c.id,f.id)?.state,'pending');
});

test('托管 Claude 的交互式 PTY 只有在本代原生后台明确无人接入时才按后台处理',async t=>{
  const {store,broker,c,identity}=await inboxFixture(t),endpoint=store.endpoint(c.id)!;
  const file=path.join(endpoint.configHome!,'sessions',identity.pid+'.json');
  const publish=(fields:object)=>writeFileSync(file,JSON.stringify({...identity,sessionId:c.sessionId,kind:'bg',unwatched:true,...fields}),'utf8');
  const managed={...endpoint,managedSessionId:c.sessionId!,nativeSession:{interactive:true,userSurface:'composer' as const}};
  const window=()=>broker.roomMemberFacts(store.peer(c.id)).user_window;
  store.saveEndpoint(managed);publish({});
  assert.equal(window(),'here','用户自己的窗口不因 PTY 登记改变归属');
  store.updatePeer(c.id,{owner:'nxbridge'});
  assert.equal(window(),'background');
  for(const fields of [{kind:'interactive'},{unwatched:undefined},{unwatched:'true'},{pid:identity.pid+1},{sessionId:'other'},{procStart:'other'}]){
    publish(fields);assert.equal(window(),'here',JSON.stringify(fields));
  }
  writeFileSync(file,'{','utf8');assert.equal(window(),'here');
  publish({});
  for(const userSurface of ['desktop','vscode'] as const){
    store.saveEndpoint({...managed,nativeSession:{interactive:true,userSurface}});assert.equal(window(),'here');
  }
  store.saveEndpoint({...managed,managedSessionId:undefined});assert.equal(window(),'here');
  store.saveEndpoint({...managed,nativeSession:{interactive:true}});assert.equal(window(),'background');
});

test('Claude 后台在监测后被附加或开始接管时，合并的行动提醒不写入原生队列，脱离后恢复',async t=>{
  const {store,broker,c,pair,id,identity,lease,address,revision,home,payloads}=await inboxFixture(t);
  const peer=store.updatePeer(c.id,{owner:'nxbridge'}),endpoint=store.endpoint(c.id)!;
  store.saveEndpoint({...endpoint,managedSessionId:c.sessionId!,nativeSession:{interactive:true,userSurface:'composer'}});
  const publish=(unwatched?:boolean)=>writeFileSync(path.join(endpoint.configHome!,'sessions',identity.pid+'.json'),
    JSON.stringify({...identity,sessionId:c.sessionId,kind:'bg',unwatched}),'utf8');
  const health=broker.deliveryHealth,peek=()=>health.peek(pair.id,c.id)[0]!;
  health.enqueue(pair.id,c.id,{id,source:'pair_anomaly',tier:3,state:'pending',message:'待告知'});
  health.enqueue(pair.id,c.id,{id:'action',source:'pair_anomaly',tier:4,state:'pending',message:'待处理'});
  const enqueue=()=>queueRuntimeNotice(home,c.sessionId!,identity,lease,address,id,revision,'prompting');
  publish(true);assert.equal(peek().tier,4);assert.deepEqual(peek().wakeComponentIds,['action']);
  const writing=enqueue();publish();
  assert.deepEqual(await writing,{drop:'condition resolved before delivery'});
  assert.equal(peek().tier,3);assert.equal(peek().wake,false);
  assert.equal(health.prepare(pair.id,c.id,id,undefined,false,true),undefined);
  publish(true);
  const {controller}=await windowRequest(),takeovers=new Takeovers(store),opening=takeovers.begin(peer,store.endpoint(c.id),undefined,controller,undefined,undefined,undefined,true);
  assert.equal(peek().wake,false);assert.deepEqual(await enqueue(),{drop:'condition resolved before delivery'});
  assert.equal(payloads.length,0);assert.equal(store.setting('healthNoticeAdmission:'+c.id),undefined);
  assert.ok(await takeovers.returned(peer.id,opening.id,{controller,outcome:'not_started'}));
  assert.deepEqual(await enqueue(),{queued:true});assert.equal(payloads.length,1);
  const batch=health.prepare(pair.id,c.id,id,undefined,false,true);
  assert.deepEqual(batch?.componentIds,[id,'action']);assert.equal(batch?.wake,true);
});

test('图片输入被拒后纯文本通知仍能送达原编号',async t=>{
  const f=await inboxFixture(t),health=new DeliveryHealth(f.store);
  health.enqueue(f.pair.id,f.c.id,{id:f.id,message:'待领取的原生提醒',state:'pending',kind:'explicit_recovery'});
  const endpoint={...f.store.endpoint(f.c.id)!,imageReceiver:{model:'claude-sonnet-4-6',provider_mode:'anthropic' as const,base_url:null}};
  f.store.saveEndpoint(endpoint);
  const evidence=observedClaudeImageEvidence(f.c,endpoint,'mcp')!;
  assert.equal(new RoomImages(f.home,f.store).recordNativeRejection(f.c,JSON.stringify(imageScopeOf(evidence)),{status:415}),true);
  const enqueue=()=>queueRuntimeNotice(f.home,f.c.sessionId!,f.identity,f.lease,f.address,f.id,f.revision,'prompting');
  assert.deepEqual(await enqueue(),{queued:true});
  assert.equal(f.payloads.length,1);
  assert.ok(f.payloads[0].message.content.includes(f.id));
});
