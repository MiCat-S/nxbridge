import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {appendFileSync,mkdirSync,realpathSync,symlinkSync,utimesSync,writeFileSync} from 'node:fs';
import path from 'node:path';
import test,{type TestContext} from 'node:test';
import {Broker} from '../broker/coordinator.js';
import {PartnerProfiles} from '../broker/profiles/partner-profile.js';
import {authorizeAgyForegroundResume} from '../broker/recovery/agy-resume.js';
import {settlementDirectory} from '../broker/recovery/takeover-resume.js';
import type {Takeover,Takeovers} from '../broker/recovery/takeover.js';
import {AgyForegroundBindings} from '../broker/rooms/agy-foreground.js';
import {AgyRuntimeRecords,decodeTranscriptRoot} from '../hosts/agy/runtime-record.js';
import {sameWindowProcess,type WindowProcess} from '../hosts/window-evidence.js';
import type {verifiedWindowProcess} from '../hosts/window-identity.js';
import {generationFormat,type probeProcesses} from '../process/process.js';
import {fixture,lifecycle} from './support/broker-fixture.js';
import {registration} from './support/registration.js';
import {historicalMembership} from './support/takeover-membership.js';
import {temporaryAlias} from './support/temporary.js';

function setup(t:TestContext){
  const {store,broker,c,x}=fixture(t,{agyRooms:true,agyBinary:process.execPath});
  const {takeovers}=broker as unknown as {takeovers:Takeovers};
  const home=realpathSync.native(broker.home),configHome=path.join(home,'.gemini','antigravity-cli');
  const sessionId=randomUUID(),id=store.placeholder('agy',home).id;
  store.updatePeer(id,{sessionId,state:'offline'});
  const room=store.rooms.create([c.id,id]),scope={memberId:id,roomId:room.id,membershipId:store.rooms.membership(room.id,id)!.id};
  const file=path.join(configHome,'brain',sessionId,'.system_generated','logs','transcript.jsonl');
  mkdirSync(path.dirname(file),{recursive:true});
  writeFileSync(file,JSON.stringify({type:'USER_INPUT',step_index:0})+'\n','utf8');
  const input=(native:WindowProcess)=>{
    const epoch=randomUUID();
    return registration('agy',sessionId,{cwd:home,contextStart:true,contextReason:'reset',endpoint:{
      mode:'agy-foreground',address:'agy:'+epoch,configHome,epoch,runtimeId:epoch,...native,
      nativeSession:{interactive:true,transcriptPath:file}}});
  };
  const foreground={pid:52101,procStart:'原窗口',generationFormat};
  const peer=store.adopt(id,input(foreground)),endpoint=store.endpoint(id)!,binding=store.bindings.current(id)!;
  const records=new AgyRuntimeRecords(home);
  records.set({...records.foreground(scope,peer,endpoint),recoveryUsed:true});
  const record=records.get(scope)!;
  const lease:Takeover={id:randomUUID(),kind:'child',peerId:id,sessionId,pairId:room.id,cooperationKind:'room',
    membershipId:scope.membershipId,startedAt:Date.now(),foreground,
    agy:{configHome,ready:true,endpointEpoch:endpoint.epoch,bindingEpoch:binding.epoch}};
  store.setSetting('takeover:'+id,lease);


  const windows:(WindowProcess&{state:'alive'|'unknown'|'dead'})[]=[];
  const observed=(row:WindowProcess)=>windows.find(native=>sameWindowProcess(row,native));
  const probe:typeof probeProcesses=async rows=>rows.map(row=>observed(row)?.state??'unknown');
  const verify:typeof verifiedWindowProcess=async(value,host,row)=>
    host==='agy'&&value.sessionId===sessionId&&observed(row)?.state==='alive'?row:undefined;
  const system=takeovers as unknown as {probe:typeof probeProcesses;verify:typeof verifiedWindowProcess};
  t.mock.method(system,'probe',probe);
  t.mock.method(system,'verify',verify);
  const closed=t.mock.method(store.rooms,'recordClosedGeneration'),follow=t.mock.method(broker.profiles,'foregroundReturned');
  const settled=t.mock.method(store.rooms,'recordSettlement');

  const assertNoReturn=(expected?:ReturnType<typeof broker.profiles.intent>)=>{
    assert.equal(closed.mock.callCount(),0);
    assert.equal(settled.mock.callCount(),0);
    assert.equal(store.events().some(e=>e.type==='takeover.returned'||e.type==='partner.profile.foreground_adopted'),false);
    assert.deepEqual(store.setting('partnerProfile:'+id),expected);
  };
  const observeModel=()=>{
    const transcriptRoot=decodeTranscriptRoot(record.transcriptRoot)!,edited={model:'gemini-next'};
    broker.profiles.adoptObserved(peer,edited,Date.now(),false,undefined,transcriptRoot);
    const intent=broker.profiles.intent(peer)!;
    assert.deepEqual(intent.foreground?.change,edited);
    return{transcriptRoot,edited,intent};
  };
  takeovers.agyBound=()=>assert.fail('外窗不能取得托管权');
  let now=Math.ceil(performance.now());
  t.mock.method(performance,'now',()=>now);
  t.mock.timers.enable({apis:['Date'],now:Date.now()});
  const poll=(ms:number)=>{
    now+=ms;t.mock.timers.tick(ms);
    return lifecycle(broker).returnTakeover(id,takeovers.get(id)!.id);
  };
  const observe=async(first=0)=>{
    for(let elapsed=0;elapsed<120_000;elapsed+=15_000)
      assert.equal(await poll(elapsed?15_000:first),false,'连续静默还不到两分钟');
  };
  const declare=async(after=300_000)=>{
    assert.equal(await poll(0),false);
    assert.equal(await poll(after),false);
    const token=takeovers.wait(id)?.token;assert.ok(token);
    await takeovers.confirmClosed(id,token,()=>{});
    assert.equal(takeovers.wait(id)?.reason,'asserted');
    await observe();
  };
  return{store,broker,home,c,x,id,peer,sessionId,room,scope,file,input,lease,takeovers,endpoint,binding,
    records,record,windows,probe,closed,follow,assertNoReturn,observeModel,poll,observe,declare};
}

test('Gemini 声明前另一同会话窗口登记使原令牌失效，退出后才能重新确认',async t=>{
  const {id,windows,input,takeovers,poll}=setup(t);
  await poll(0);await poll(300_000);
  const token=takeovers.wait(id)?.token;assert.ok(token);
  const other={pid:52104,procStart:'同会话外窗',generationFormat,state:'alive' as 'alive'|'dead'};
  windows.push(other);
  await assert.rejects(takeovers.registration(input(other)),{code:'foreground_active'});
  assert.equal(takeovers.wait(id)?.reason,'foreign');
  assert.equal(takeovers.wait(id)?.token,undefined);
  await assert.rejects(takeovers.confirmClosed(id,token,()=>{}),{code:'takeover_confirmation_unavailable'});
  other.state='dead';await poll(15_000);await poll(15_000);
  const next=takeovers.wait(id)?.token;assert.ok(next);assert.notEqual(next,token);
  await takeovers.confirmClosed(id,next,()=>{});
});

test('Gemini 运行时持有的未决操作同时约束关窗提示和已签发的确认',async t=>{
  const {store,c,id,room,scope,record,takeovers,poll}=setup(t);
  await poll(0);await poll(300_000);
  const token=takeovers.wait(id)?.token;assert.ok(token);
  const forbidden=async()=>{
    assert.equal(takeovers.wait(id)?.token,undefined);
    await assert.rejects(takeovers.confirmClosed(id,token,()=>assert.fail('未决操作仍在')),{code:'takeover_confirmation_unavailable'});
  };
  const key='agyPromptCommand:'+record.generation;
  store.setSetting(key,{route:{...scope,generation:record.generation,sessionId:record.sessionId}});
  await forbidden();store.deleteSetting(key);
  const {message}=store.rooms.accept({roomId:room.id,expectedRevision:store.rooms.room(room.id)!.revision,senderId:c.id,
    callId:randomUUID(),body:'仍在核对',addressees:[{peerId:id,replyRequired:false}]});
  const delivery=store.rooms.deliveryFor(message.id,id)!;
  assert.ok(store.rooms.claim(delivery,record.generation));
  assert.ok(store.rooms.transition(delivery,'unknown'));
  await forbidden();await poll(15_000);await forbidden();
  assert.equal(store.rooms.delivery(delivery)?.state,'unknown');
  assert.ok(store.rooms.transition(delivery,'contextObserved'));
  await poll(15_000);
  const next=takeovers.wait(id)?.token;assert.ok(next);assert.notEqual(next,token);
  takeovers.resumeBlocked=()=>true;
  assert.equal(takeovers.wait(id)?.token,undefined);
  await assert.rejects(takeovers.confirmClosed(id,next,()=>{}),{code:'takeover_confirmation_unavailable'});
});

for(const stage of ['原声明前','原声明后','已接回'] as const)test('Gemini '+stage+'的外窗失联，重新确认后从头观察，绝不重复归还',async t=>{
  const {store,broker,peer,id,input,takeovers,windows,poll,observe,declare,assertNoReturn,observeModel,record}=setup(t);
  observeModel();
  if(stage==='原声明前'){await poll(0);await poll(300_000);}
  else await declare();
  if(stage==='已接回')assert.equal(await poll(15_000),true);
  const marker=store.setting('takeoverResumed:'+id),permit=store.setting('agyForegroundResume:'+id);
  const profile=broker.profiles.intent(peer);
  const other:typeof windows[number]={pid:52308,procStart:'另一个窗口',generationFormat,state:'alive'};
  windows.push(other);
  const register=()=>assert.rejects(takeovers.registration(input(other)),{code:'foreground_active'});
  await register();await poll(15_000);
  assert.equal(takeovers.wait(id)?.token,undefined);
  other.state='unknown';await poll(3_584_999);
  assert.equal(takeovers.wait(id)?.token,undefined);
  await poll(1);const first=takeovers.wait(id)?.token;assert.ok(first);
  assert.equal(takeovers.wait(id)?.includeOriginal,stage==='原声明前');
  other.state='alive';
  await assert.rejects(takeovers.confirmClosed(id,first,()=>{}),{code:'takeover_confirmation_unavailable'});
  other.state='unknown';await poll(3_600_000);
  const next=takeovers.wait(id)?.token;assert.ok(next);assert.notEqual(next,first);
  await takeovers.confirmClosed(id,next,()=>{});await observe();
  other.state='alive';await register();other.state='unknown';
  assert.equal(takeovers.get(id)?.foreignConfirmed,undefined);
  assert.equal(await poll(15_000),false);assert.equal(takeovers.wait(id)?.token,undefined);
  await poll(3_600_000);
  const last=takeovers.wait(id)?.token;assert.ok(last);assert.notEqual(last,next);
  await takeovers.confirmClosed(id,last,()=>{});
  await assert.rejects(takeovers.confirmClosed(id,last,()=>{}),{code:'takeover_confirmation_unavailable'});
  await observe();assert.equal(await poll(14_999),false);
  assert.equal(takeovers.get(id)?.foreign?.length,1);
  assert.equal(await poll(1),true);assert.equal(takeovers.get(id),undefined);
  assert.equal(store.events().filter(e=>e.type==='takeover.resumed').length,1);
  if(marker){
    assert.deepEqual(store.setting('takeoverResumed:'+id),marker);
    assert.deepEqual(store.setting('agyForegroundResume:'+id),permit);
  }
  assert.ok(authorizeAgyForegroundResume(store,record));
  assertNoReturn(profile);
});

test('Gemini 静默接续只保留原窗口的模型凭据，新后台登记并读回后才能采纳',async t=>{
  const {store,broker,id,peer,scope,sessionId,declare,poll,observeModel,assertNoReturn}=setup(t);
  const {transcriptRoot,edited,intent}=observeModel();
  await declare();
  assertNoReturn(intent);
  assert.equal(await poll(15_000),true);
  assertNoReturn({...intent,foreground:{...intent.foreground!,returned:true}});

  const profiles=new PartnerProfiles(store,broker.home,broker.config,undefined,
    (_peer,requested)=>({available:true,resolved:requested}));
  const generation=randomUUID(),route={...scope,sessionId,generation};
  store.saveEndpoint({peerId:id,mode:'agy-acp',epoch:generation,runtimeId:generation,address:'agy:'+generation,
    pid:null,procStart:null,active:true,seenAt:Date.now()});
  profiles.agyResumed(peer,{route,transcriptRoot});
  assert.equal(profiles.intent(peer)?.foreground?.context,profiles.context(peer));
  assert.deepEqual(profiles.requested(peer),{});
  assert.ok(profiles.readback(peer,edited));
  assert.deepEqual(profiles.requested(peer),edited);
  assert.equal(store.events().filter(e=>e.type==='partner.profile.foreground_adopted').length,1);
});

test('成员资格撤销后等待独立证据，换会话后只移除旧拦截',async t=>{
  const {store,id,room,takeovers,poll,declare,closed,follow,x,broker}=setup(t);
  await declare();store.rooms.leave(room.id,id);
  assert.equal(await poll(15_000),false);
  assert.equal(takeovers.wait(id)?.readiness,'revoked');
  assert.equal((broker.status() as any).problems.some((p:{code:string})=>p.code==='detached_takeover_wait'),false);
  assert.throws(()=>store.rooms.create([x.id,id]),{code:'foreground_active',message:/你 \d\d:\d\d 打开的 .*窗口.*同时写同一个会话.*新的 Gemini 成员/,
    model_message:/opened at .*not confirmed closed.*Auto-clears on proven exit/});
  assert.equal(takeovers.get(id)?.resumeRevoked,true);
  store.updatePeer(id,{sessionId:randomUUID()});
  assert.equal(await poll(15_000),true);assert.equal(takeovers.get(id),undefined);
  assert.equal(store.setting('takeoverResumed:'+id),undefined);
  assert.equal(store.setting('agyForegroundResume:'+id),undefined);
  assert.equal(closed.mock.callCount(),0);assert.equal(follow.mock.callCount(),0);
});

function leaveAndRetry(t:TestContext,{broker,store,c,id,room}:ReturnType<typeof setup>){
  store.rooms.leave(room.id,id);
  broker.enableRooms();
  t.mock.method(broker,'pump',async()=>{});
  t.mock.method(broker as unknown as {requireComposer():void},'requireComposer',()=>{});
  const revision=store.rooms.room(room.id)!.revision,{key,epoch}=store.bindings.current(c.id)!;
  const join=()=>broker.dispatch('room.join',{room_id:room.id,revision,peer_id:id,
    actor:{host:c.host,memberId:c.id,sessionId:c.sessionId,callId:randomUUID(),binding:{key,epoch}}});
  const refused=async()=>{
    const error=await join().then(()=>assert.fail('尚未确认关窗'),(e:Error&{code:string})=>e);
    assert.equal(error.code,'foreground_active');
    assert.match(error.message,/不能重新加入/);
    return error.message;
  };
  const blocked=async()=>assert.doesNotMatch(await refused(),/--lease/);
  const offer=async()=>{
    const message=await refused(),token=message.match(/--lease ([a-f0-9-]+)/)?.[1];
    assert.ok(token,message);
    return{message,token};
  };
  return{join,blocked,offer};
}

test('离房后只有真实加入被拒才能确认旧窗口，核对静默后重入不带走 Gemini 许可',async t=>{
  const f=setup(t),{broker,store,c,id,lease,takeovers,closed,follow,poll,observe,declare,records,scope,record,room}=f;
  await declare();
  const {join,blocked,offer}=leaveAndRetry(t,f);
  await poll(299_999);
  assert.equal(takeovers.wait(id)?.token,undefined);
  await blocked();
  await poll(1);
  const {token}=await offer();
  assert.equal(store.cooperationFor(id),undefined);
  assert.equal(takeovers.wait(id)?.token,undefined);
  const result=await broker.dispatch('open.confirm-closed',{peer_id:id,lease_token:token}) as Awaited<ReturnType<Takeovers['confirmClosed']>>;
  assert.ok(result.detached?.notify);
  const status=()=>broker.dispatch('open.confirmation-status',{peer_id:id,receipt:result.detached!.receipt});
  await assert.rejects(takeovers.confirmClosed(id,token,()=>{}),{code:'takeover_confirmation_unavailable'});
  await observe();
  await assert.rejects(join(),{code:'foreground_active'});
  assert.deepEqual(await status(),{status:'observing'});
  assert.equal(await poll(15_000),false);
  assert.deepEqual(await status(),{status:'ready'});
  const notices=()=> (broker as unknown as {roomNotices(peer:typeof c):{kind?:string}[]}).roomNotices(c)
    .filter(n=>n.kind==='room:detached_join');
  assert.equal(notices().length,1);
  assert.equal(store.cooperationFor(id),undefined);
  assert.throws(()=>store.rooms.join(room.id,id),{code:'foreground_active'});
  await join();
  assert.equal(notices().length,0);
  assert.notEqual(store.cooperationFor(id)?.membershipId,scope.membershipId);
  assert.equal(takeovers.get(id),undefined);
  assert.equal(store.setting('agyForegroundResume:'+id),undefined);
  assert.equal(store.setting('takeoverResumed:'+id),undefined);
  assert.equal(store.bindings.current(id),undefined);
  assert.equal(store.endpoint(id),undefined);
  assert.equal(lifecycle(broker).retirementHeld(id),true);
  assert.ok(store.setting('detachedArchive:'+id+':'+lease.id));
  assert.equal(closed.mock.callCount(),0);assert.equal(follow.mock.callCount(),0);
  assert.deepEqual(records.get(scope),record);
});

test('Gemini 离房时仍在发送的投递须等原代次回执，不能凭当前席位已空确认关窗',async t=>{
  const f=setup(t),{store,c,id,room,record,scope,takeovers,closed,poll,declare}=f;
  await declare();
  const {message}=store.rooms.accept({roomId:room.id,expectedRevision:room.revision,senderId:c.id,
    callId:randomUUID(),body:'离房前发送',addressees:[{peerId:id,replyRequired:false}]});
  const delivery=store.rooms.deliveryFor(message.id,id)!;
  assert.ok(store.rooms.claim(delivery,record.generation));
  const expected=store.rooms.delivery(delivery)!;
  assert.equal(expected.state,'sending');
  const {blocked,offer}=leaveAndRetry(t,f);
  const pending=store.rooms.delivery(delivery)!;
  assert.equal(pending.state,'unknown');
  await poll(3_600_000);
  assert.equal(store.restartUnsettled(id),undefined);
  assert.notEqual(store.rooms.unsettledSince(scope.membershipId),undefined);
  await blocked();
  assert.equal(takeovers.get(id)?.detached?.offer,undefined);
  assert.deepEqual(store.rooms.delivery(delivery),pending);
  assert.equal(store.setting('roomPastDelivery:'+message.id),undefined);
  assert.equal(closed.mock.callCount(),0);
  assert.equal(store.setting('agyForegroundResume:'+id),undefined);
  assert.ok(store.rooms.transition(delivery,'contextObserved',{expected}));
  await offer();
});

for(const slow of ['原窗口','后来窗口'] as const)
test('Gemini 离房后即使原窗口已声明，仍按'+slow+'的一小时期限确认全部窗口',async t=>{
  const f=setup(t),{store,id,lease,takeovers,windows,input,poll,declare}=f;
  if(slow==='原窗口'){

    lease.window={protocol:'gated',mode:'direct',entry:lease.foreground,natives:[lease.foreground!],
      scope:{domain:'linux',machine:'a'.repeat(64),bootId:randomUUID()}};
    store.setSetting('takeover:'+id,lease);
  }
  await declare(slow==='原窗口'?3_600_000:300_000);
  const {blocked,offer}=leaveAndRetry(t,f);
  const other:typeof windows[number]={pid:52309,procStart:'离房后外窗',generationFormat,state:'alive'};
  windows.push(other);
  await assert.rejects(takeovers.registration(input(other)),{code:'foreground_active'});
  other.state='unknown';
  const current=takeovers.get(id)!;
  assert.ok(current.assertedAt);
  assert.equal(current.foreign?.length,1);
  if(slow==='原窗口'){

    store.setSetting('takeover:'+id,{...current,foreign:current.foreign!.map(p=>({...p,scope:undefined,localBroker:randomUUID()}))});
  }
  await poll(300_000);await blocked();
  await poll(3_299_999);await blocked();
  await poll(1);
  const {message}=await offer();
  assert.match(message,/打开的 .*窗口.*和后来打开的 1 个窗口/);
  assert.equal(takeovers.wait(id)?.token,undefined);
});

test('离房后同一版本的文件时间超前，只从首次观测计时，时钟追上和再次拒绝都不换令牌',async t=>{
  const f=setup(t),{file,poll,declare,id,takeovers}=f;
  await declare();
  const {blocked,offer}=leaveAndRetry(t,f);
  await poll(30_000);
  const stamp=new Date(Date.now()+180_000);
  utimesSync(file,stamp,stamp);
  await blocked();
  await poll(180_001);await blocked();
  await poll(119_998);await blocked();
  await poll(1);
  const {token}=await offer();
  assert.equal((await offer()).token,token);
  assert.ok((await takeovers.confirmClosed(id,token,()=>{})).detached);
});

test('离房后的重试通知尚未送达就重启，新活动用一条失败通知替换旧提示',async t=>{
  const f=setup(t),{store,broker,takeovers,id,c,declare,observe,poll}=f;
  await declare();
  const {offer}=leaveAndRetry(t,f);
  await poll(300_000);
  const {token}=await offer();
  assert.ok((await takeovers.confirmClosed(id,token,()=>{})).detached?.notify);
  await observe();await poll(15_000);
  const notices=(owner:Broker)=>(owner as unknown as {roomNotices(peer:typeof c):{kind?:string;message:string}[]})
    .roomNotices(c).filter(row=>row.kind==='room:detached_join').map(row=>row.message);
  assert.match(notices(broker).join(''),/Retry only/);
  await broker.stop(false,null);
  const next=new Broker(store,broker.config,broker.adapters,broker.home);
  try{
    t.mock.method(next,'pump',async()=>{});
    next.enableRooms();
    const fresh=(next as unknown as {takeovers:Takeovers}).takeovers;
    assert.deepEqual(notices(next),[]);
    await fresh.detached.observe(fresh.get(id)!,async()=>'active');
    const failure=notices(next);
    assert.equal(failure.length,1);
    assert.match(failure[0]!,/Window activity detected/);
    assert.doesNotMatch(failure[0]!,/Retry only/);
  }finally{await next.stop(false,null);}
});

test('Gemini 离房后的确认期限从原会话 WAL 最近写入计算，声明后再写入撤销观察',async t=>{
  const f=setup(t),{lease,sessionId,id,takeovers,poll,declare}=f;
  await declare();
  const {blocked,offer}=leaveAndRetry(t,f),left=Date.now();
  await poll(30_000);
  const wal=path.join(lease.agy!.configHome,'conversations',sessionId+'.db-wal');
  mkdirSync(path.dirname(wal),{recursive:true});
  writeFileSync(wal,'写入');
  const written=new Date(Math.floor(Date.now()/1000)*1000);
  utimesSync(wal,written,written);
  await poll(270_000);await blocked();
  await poll(written.getTime()-left-1);await blocked();
  await poll(1);
  const {token}=await offer();
  const result=await takeovers.confirmClosed(id,token,()=>{});
  assert.ok(result.detached);
  await poll(0);
  appendFileSync(wal,'继续写入');
  await poll(15_000);
  assert.equal(takeovers.get(id)?.detached?.observation,undefined);
  await assert.rejects(takeovers.confirmClosed(id,token,()=>{}),{code:'takeover_confirmation_unavailable'});
  await blocked();
});

test('重试错误只显示解析别名后的已知根目录，不泄露文件名或越界链接',t=>{
  const {lease,home}=setup(t),alias=temporaryAlias(t),root=realpathSync.native(alias);
  const report=(file:string,known=alias)=>settlementDirectory({path:file},known,lease);
  assert.equal(report(path.join(root,'secret.db')),root);
  assert.equal(report(alias,root),root);
  const nested=path.join(alias,'nested');
  mkdirSync(nested);
  assert.equal(report(nested,root),root);
  assert.equal(report(path.join(nested,'secret.db')),undefined);
  const outside=path.join(alias,'outside');
  symlinkSync(home,outside,process.platform==='win32'?'junction':'dir');
  assert.equal(report(outside),undefined);
});

test('关窗声明后重试失败，重新观察期间保留次数与经核实的目录',async t=>{
  const {store,id,home,takeovers,observe,declare,poll}=setup(t);
  await declare();
  const event=store.event.bind(store);
  const failure=t.mock.method(store,'event',(...args:Parameters<typeof store.event>)=>{
    if(args[0]==='takeover.resumed')throw Object.assign(Error('无权访问'),{code:'EACCES',path:path.join(home,'secret.db')});
    return event(...args);
  });
  for(let i=1;i<=3;i++){
    await assert.rejects(poll(15_000),{code:'EACCES'});await observe();
    const wait=takeovers.wait(id)!;
    assert.equal(wait.failures,i);assert.equal(wait.cause,'access');assert.equal(wait.directory,home);
  }
  failure.mock.restore();
  store.updatePeer(id,{enabled:false});
  assert.equal(takeovers.wait(id)?.readiness,'paused');
  assert.equal(await poll(15_000),false);
  store.updatePeer(id,{enabled:true});
  const wait=takeovers.wait(id)!;
  assert.equal(wait.failures,undefined);assert.equal(wait.cause,undefined);assert.equal(wait.directory,undefined);
  await observe();assert.equal(await poll(15_000),true);
});

test('Gemini 未知投递须等原回执，原生记录最后一轮又写入后重新静默两分钟才接续',async t=>{
  const {store,c,id,peer,room,scope,file,lease,takeovers,records,record,assertNoReturn,poll,observe,declare}=setup(t);
  await declare();
  const {message}=store.rooms.accept({roomId:room.id,expectedRevision:room.revision,senderId:c.id,
    callId:randomUUID(),body:'旧提示已提交',addressees:[{peerId:id,replyRequired:true}]});
  const delivery=store.rooms.deliveryFor(message.id,id)!;
  assert.ok(store.rooms.claim(delivery,record.generation));
  assert.ok(store.rooms.transition(delivery,'unknown'));
  assert.equal(await poll(15_000),false);
  assert.equal(store.rooms.delivery(delivery)?.state,'unknown');
  assert.equal(store.setting('roomPastDelivery:'+message.id),undefined);
  assert.ok(store.rooms.transition(delivery,'contextObserved'));
  await observe(15_000);
  appendFileSync(file,JSON.stringify({type:'USER_INPUT',step_index:1})+'\n','utf8');
  assert.equal(await poll(15_000),false);
  assert.equal(takeovers.get(id)?.id,lease.id);
  await observe(15_000);
  assert.equal(await poll(15_000),true);
  assert.equal(takeovers.get(id),undefined);
  assert.equal(store.bindings.current(id),undefined);
  assert.equal(store.endpoint(id),undefined);
  assert.equal(store.peer(id).state,'offline');
  assert.equal(store.peer(id).owner,'nxbridge');
  assert.equal(store.peer(id).permission,peer.permission);
  assertNoReturn();
  assert.deepEqual(records.get(scope),record);
  assert.equal(store.rooms.delivery(delivery)?.state,'contextObserved');
  assert.equal(store.setting('roomPastDelivery:'+message.id),undefined);
  assert.equal(store.setting<{leaseId:string}>('takeoverResumed:'+id)?.leaseId,lease.id);
  const guard=authorizeAgyForegroundResume(store,record);assert.ok(guard);guard();
});

for(const change of ['提示仍未提交','原进程代次改变','持有者已切换会话','离房后重入'] as const)
test('Gemini 静默期满时'+change+'，不能签发原窗口接续许可',async t=>{
  const {store,x,id,sessionId,room,scope,lease,takeovers,endpoint,binding,records,record,closed,poll,declare}=setup(t);
  await declare();
  if(change==='提示仍未提交'){
    const route={...scope,generation:record.generation,sessionId};
    store.setSetting('agyPromptCommand:'+route.generation,{route});
  }else if(change==='原进程代次改变'){
    records.set({...record,process:{...record.process!,startedAt:'后继代次'}});
  }else if(change==='持有者已切换会话'){
    records.set({...record,sessionId:randomUUID()});
  }else{
    store.rooms.leave(room.id,id);
    historicalMembership(store,id,()=>store.rooms.create([x.id,id]));
  }
  assert.equal(await poll(15_000),false);
  assert.equal(takeovers.get(id)?.id,lease.id);
  assert.equal(store.setting('agyForegroundResume:'+id),undefined);
  assert.equal(store.setting('takeoverResumed:'+id),undefined);
  assert.deepEqual(store.bindings.current(id),binding);
  assert.deepEqual(store.endpoint(id),endpoint);
  assert.equal(closed.mock.callCount(),0);
});

for(const order of ['先登记','后登记'] as const)
test('Gemini 接续后'+order+'的外窗先退出，核实另一窗口也退出才恢复原许可',async t=>{
  const {store,broker,home,id,input,takeovers,records,record,windows,probe,assertNoReturn,poll,declare}=setup(t);
  await declare();
  assert.equal(await poll(15_000),true);
  const permit=store.setting('agyForegroundResume:'+id),marker=store.setting('takeoverResumed:'+id);
  const guard=authorizeAgyForegroundResume(store,record);assert.ok(guard);guard();
  const image=path.join(home,process.platform==='win32'?'agy.exe':'agy');
  writeFileSync(image,'',{mode:0o755});
  const bindings=new AgyForegroundBindings(store,{...broker.config,agyBinary:image},home,takeovers,()=>undefined,async()=>{},probe);
  const register=async(pid:number)=>{
    const native={pid,procStart:'外窗'+pid,generationFormat};
    const row:typeof windows[number]={...native,state:'alive'};
    windows.push(row);
    await assert.rejects(bindings.register(input(native),undefined,image),{code:'foreground_active'});
    assert.equal(takeovers.wait(id)?.reason,'foreign');
    assert.deepEqual(store.setting('agyForegroundResume:'+id),permit);
    assert.throws(guard,{code:'session_changed'});
    return row;
  };
  const first=await register(52102),second=await register(52103);
  assert.equal(await poll(15_000),false);
  const [exited,remaining]=order==='先登记'?[first,second] as const:[second,first] as const;
  exited.state='dead';remaining.state='unknown';
  assert.equal(await poll(300_000),false);
  assert.equal(takeovers.wait(id)?.token,undefined);
  assert.throws(guard,{code:'session_changed'});
  remaining.state='dead';
  assert.equal(await poll(15_000),true);
  assert.equal(takeovers.get(id),undefined);
  assert.deepEqual(store.setting('agyForegroundResume:'+id),permit);
  assert.deepEqual(store.setting('takeoverResumed:'+id),marker);
  assert.deepEqual(records.get(record.scope),record);
  assertNoReturn();
  guard();
});
