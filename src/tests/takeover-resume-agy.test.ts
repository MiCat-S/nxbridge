import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {appendFileSync,mkdirSync,realpathSync,symlinkSync,writeFileSync} from 'node:fs';
import path from 'node:path';
import test,{type TestContext} from 'node:test';
import {authorizeAgyForegroundResume} from '../broker/recovery/agy-resume.js';
import {settlementDirectory} from '../broker/recovery/takeover-resume.js';
import type {Takeover,Takeovers} from '../broker/recovery/takeover.js';
import {AgyForegroundBindings} from '../broker/rooms/agy-foreground.js';
import {AgyRuntimeRecords} from '../hosts/agy/runtime-record.js';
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
  const declare=async()=>{
    assert.equal(await poll(0),false);
    assert.equal(await poll(300_000),false);
    const token=takeovers.wait(id)?.token;assert.ok(token);
    await takeovers.confirmClosed(id,token,()=>{});
    assert.equal(takeovers.wait(id)?.reason,'asserted');
    await observe();
  };
  return{store,broker,home,c,x,id,peer,sessionId,room,scope,file,input,lease,takeovers,endpoint,binding,
    records,record,windows,probe,closed,follow,poll,observe,declare};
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
  const {store,id,input,takeovers,windows,poll,observe,declare,closed,follow,record}=setup(t);
  if(stage==='原声明前'){await poll(0);await poll(300_000);}
  else await declare();
  if(stage==='已接回')assert.equal(await poll(15_000),true);
  const marker=store.setting('takeoverResumed:'+id),permit=store.setting('agyForegroundResume:'+id);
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
  assert.equal(closed.mock.callCount(),0);assert.equal(follow.mock.callCount(),0);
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
  const {store,c,id,peer,room,scope,file,lease,takeovers,records,record,closed,follow,poll,observe,declare}=setup(t);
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
  assert.equal(closed.mock.callCount(),0);
  assert.equal(follow.mock.callCount(),0);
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
  const {store,broker,home,id,input,takeovers,records,record,windows,probe,closed,follow,poll,declare}=setup(t);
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
  assert.equal(closed.mock.callCount(),0);
  assert.equal(follow.mock.callCount(),0);
  guard();
});
