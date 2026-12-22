import {embeddedSource} from "../shared/embedded-source.js";
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {appendFileSync,existsSync,readFileSync,writeFileSync} from 'node:fs';
import path from 'node:path';
import test,{type TestContext} from 'node:test';
import {setTimeout as delay} from 'node:timers/promises';
import {Takeovers} from '../broker/recovery/takeover.js';
import {AgyRoomCustody} from '../broker/rooms/agy-custody.js';
import {AgyRoomRuntime} from '../broker/rooms/agy-runtime.js';
import {claimRoomBatch} from '../broker/rooms/batch-receipt.js';
import {NativeRoomUser} from '../broker/rooms/native-user.js';
import {DEFAULT_CONFIG} from '../config/defaults.js';
import {AgyAdapter} from '../hosts/agy/adapter.js';
import {agyHolderBroker,discoverAgyHolder} from '../hosts/agy/holder-process.js';
import {AgyHolderWire,connectAgyHolder} from '../hosts/agy/holder-wire.js';
import {AgyRuntimeRecords} from '../hosts/agy/runtime-record.js';
import {acquireBrokerOwner} from '../ipc/broker-owner.js';
import {ensureHome} from '../ipc/home.js';
import {processIdentity} from '../process/process.js';
import {closedClaimWaitMs} from '../storage/room-past-delivery.js';
import {Store} from '../storage/store.js';
import {registration} from './support/registration.js';
import {temporarySocketDirectory} from './support/temporary.js';
import {requireIndependentWindows} from './support/windows-job.js';

const native=                                 embeddedSource("javascript", `
import {appendFileSync,statSync} from 'node:fs';
import {createInterface} from 'node:readline';
const [,,log,gate,mode]=process.argv,sessionId='isolated-room';
const send=value=>process.stdout.write(JSON.stringify({jsonrpc:'2.0',...value})+'\\n');
const profile=currentValue=>mode.startsWith('profile')?{configOptions:[{id:'model',type:'select',category:'model',currentValue,
  options:[{value:'a',name:'A'},{value:'b',name:'B'}]}]}:{};

function onFinish(reply){
  const prior=statSync(gate).size;
  const wait=setInterval(()=>{
    if(statSync(gate).size<=prior)return;
    clearInterval(wait);
    reply();
  },20);
}
createInterface({input:process.stdin}).on('line',line=>{
  const {id,method,result,params}=JSON.parse(line);
  if(method==='initialize')send({id,result:{protocolVersion:1,agentCapabilities:{loadSession:true,sessionCapabilities:{close:{}}}}});
  if(method==='session/new'||method==='session/load')send({id,result:{sessionId,...profile('a')}});
  if(method==='session/set_config_option'&&mode==='profile')send({id,result:profile(params.value)});
  if(method==='session/set_config_option'&&mode==='profile-late'){
    onFinish(()=>send({id,result:profile(params.value)}));
  }
  if(method==='session/prompt'){
    if(mode==='approval')send({id:'ask',method:'session/request_permission',params:{sessionId,toolCall:{title:'模拟确认'},
      options:[{optionId:'once',name:'仅本次允许',kind:'allow_once'}]}});
    onFinish(()=>{
      send({method:'session/update',params:{sessionId,update:{sessionUpdate:'agent_message_chunk',content:{type:'text',text:'完成'}}}});
      send({id,result:mode==='held'?{}:{stopReason:'end_turn'}});
    });
  }
  if(method==='session/close')send({id,result:{}});
  appendFileSync(log,(method??result?.outcome?.optionId??'cancelled')+'\\n');
});
`);

async function until(predicate:()=>boolean|Promise<boolean>){
  const deadline=performance.now()+10000;
  while(!await predicate()){
    if(performance.now()>deadline)assert.fail('未等到模拟原生会话的预期状态');
    await delay(20);
  }
}

async function fixture(t:TestContext,mode='normal'){
  const temp=await temporarySocketDirectory(),home=temp.directory;
  await ensureHome(home);
  const owner=await acquireBrokerOwner(home);
  owner.update('serving');
  const script=path.join(home,'模拟原生.mjs'),gate=path.join(home,'结束轮次'),log=path.join(home,'方法');
  writeFileSync(script,native,'utf8');writeFileSync(gate,'','utf8');
  const methods=()=>existsSync(log)?readFileSync(log,'utf8').trim().split('\n'):[];
  const store=new Store(':memory:');
  const config={...DEFAULT_CONFIG,agyBinary:process.execPath,agyCommand:[process.execPath,script,log,gate,mode]};
  const caller=registration('claude','sender',{cwd:home});
  caller.endpoint.configHome=home;
  const sender=store.register(caller),peer=store.placeholder('agy',home);
  const room=store.rooms.create([sender.id,peer.id]);
  const binding=store.bindings.current(sender.id)!;
  const actor={host:'claude' as const,sessionId:sender.sessionId!,callId:'test',binding:{key:binding.key,epoch:binding.epoch}};
  const origin={peerId:sender.id,sessionId:actor.sessionId,bindingEpoch:binding.epoch,
    endpointEpoch:store.endpoint(sender.id)!.epoch,membershipId:store.rooms.membership(room.id,sender.id)!.id};

  const send=()=>store.rooms.accept({roomId:room.id,expectedRevision:store.rooms.room(room.id)!.revision,senderId:sender.id,callId:randomUUID(),
    body:'等待完成的房间任务',addressees:[{peerId:peer.id,replyRequired:false}]}).message.id;
  const membershipId=store.rooms.membership(room.id,peer.id)!.id;
  const copy=(messageId:string)=>store.rooms.delivery({messageId,membershipId})!;
  const completed:string[]=[],held:string[]=[];
  const start=()=>{
    const custody=new AgyRoomCustody(store),adapter=new AgyAdapter(home);
    const requests:string[]=[];
    const user=new NativeRoomUser(store,(_origin,id)=>requests.push(id));
    const open=adapter.openOwned.bind(adapter);
    t.mock.method(adapter,'openOwned',(input:Parameters<typeof open>[0])=>open({...input,
      env:{...process.env,HOME:home,USERPROFILE:home,NXBRIDGE_HOME:home,AGY_DATA_DIR:path.join(home,'native')}}));
    const runtime=new AgyRoomRuntime(store,config,adapter,{
      custody,home,nativeUser:user,authorizeOrigin:()=>origin,wake:()=>{},wakeWork:work=>work,
      render:async(_opened,batch)=>({content:batch.map(item=>({type:'text',text:item.message.body})),count:batch.length}),
      completed:route=>{completed.push(route.generation);},deliveryHeld:message=>{held.push(message.id);},
    });
    adapter.bindRoomEvents(runtime.events);
    return{runtime,custody,adapter,requests,user};
  };
  let active=start();
  const replace=()=>{
    active.runtime.detachHolders();
    active.user.close();
    active=start();
    store.recover(active.runtime.recoverableClaims());
    return active;
  };
  t.after(async()=>{
    try{await active.runtime.stop();}finally{active.user.close();active.adapter.close();store.close();owner.release();await temp.cleanup();}
  });
  const first=send();
  active.runtime.rememberOrigin(store.rooms.message(first)!,actor);
  active.runtime.poll();
  await until(()=>methods().includes('session/prompt')&&!!active.runtime.activeDelivery(peer.id));
  const {generation,sessionId}=active.runtime.activeDelivery(peer.id)!;
  const pickup=()=>{
    const id=send(),token={id:randomUUID(),anchor:id};
    store.transaction(()=>active.runtime.pickup(store.peer(peer.id),token,2,agyPromptId=>
      claimRoomBatch(store,{membershipId,sessionId,epoch:generation,transport:'agy',agyKind:'pickup',agyPromptId,agyStep:2},[copy(id)],token)));
    return id;
  };
  return{...active,store,room,peer,sender,actor,first,copy,send,generation,pickup,methods,replace,completed,held,
    finish:()=>appendFileSync(gate,'结束\n','utf8')};
}

test('接管运行中的提示和轮中取件，只保留同代同批的原始认领，未证实的取件不再投递',{timeout:45000},async t=>{
  if(!await requireIndependentWindows(t))return;
  const f=await fixture(t),pickup=f.pickup(),other=f.send();
  assert.ok(f.store.rooms.claim(f.copy(other),f.generation));
  assert.ok(f.runtime.handoffReady());
  const next=f.replace();
  assert.equal(f.copy(f.first).state,'sending');
  assert.equal(f.copy(pickup).state,'sending');
  assert.equal(f.copy(other).state,'unknown');
  next.runtime.recoverHolders();
  await until(()=>!!next.runtime.activeDelivery(f.peer.id));
  assert.deepEqual(next.runtime.activeDelivery(f.peer.id)?.midturnOffered.map(item=>item.messageId),[pickup]);
  f.finish();
  await until(()=>f.completed.length===1);
  assert.equal(f.copy(f.first).state,'contextObserved');
  assert.equal(f.copy(pickup).state,'unknown');
  assert.deepEqual(f.held,[pickup]);
  assert.equal(next.custody.command(f.generation)?.committed,true);
  f.store.rooms.archive(f.room.id);
  await until(()=>{next.runtime.poll();return !next.custody.has(f.generation);});
  assert.deepEqual(f.methods(),['initialize','session/new','session/prompt']);
});

test('交接提示按原代退出证明、旧检查点和会话记录冲突分别给出下一步',async t=>{
  const temp=await temporarySocketDirectory(),home=temp.directory;
  await ensureHome(home);
  const owner=await acquireBrokerOwner(home),store=new Store(':memory:'),adapter=new AgyAdapter(home);
  t.after(async()=>{adapter.close();store.close();owner.release();await temp.cleanup();});
  owner.update('serving');
  const sessionId='original',generation=randomUUID(),records=new AgyRuntimeRecords(home);
  const sender=store.register(registration('claude','origin',{cwd:home}));
  const peer=store.updatePeer(store.placeholder('agy',home).id,{sessionId,state:'ready'});
  const room=store.rooms.create([sender.id,peer.id]);
  const scope={roomId:room.id,memberId:peer.id,membershipId:store.rooms.membership(room.id,peer.id)!.id};

  const {pid,startedAt,generationFormat}=await processIdentity(process.pid),identity={pid,startedAt,generationFormat};
  const custody=new AgyRoomCustody(store),runtime=new AgyRoomRuntime(store,DEFAULT_CONFIG,adapter,{
    custody,wake:()=>{},wakeWork:work=>work,render:async()=>assert.fail('未核验不得投递'),
  });
  adapter.bindRoomEvents(runtime.events);
  const failed=t.mock.method(store.faults,'failed');
  let now=Date.now();
  t.mock.method(Date,'now',()=>now);
  custody.begin(scope,{token:'test',launchKey:'test'});
  for(const mode of ['已登记','旧检查点','已换代']){
    records.set({scope,sessionId,generation:mode==='已换代'?randomUUID():generation,version:1,ownerMode:'acp',
      phase:'active',process:identity,cwd:home,executable:process.execPath});
    custody.save({scope,sessionId,generation,holder:mode==='旧检查点'?undefined:identity,ack:0,requests:[],options:[]});
    custody.disconnected(generation,now-310_000);
    const count=failed.mock.callCount();
    runtime.recoverHolders();
    await until(()=>failed.mock.callCount()>count);
    const [status]=runtime.recoveryStatus();
    assert.equal(status?.quiet,false);
    if(mode==='已登记'){
      assert.match(status!.reason,/无法确认 Gemini 的旧进程已结束.*电脑下次重启后 nxbridge 会自动核验并恢复它/);
      assert.match(status!.status_text.en,/next reboot/);
    }else{
      assert.doesNotMatch(status!.reason+status!.status_text.en,/重启|reboot/);
      if(mode==='旧检查点')assert.match(status!.reason,/旧进程已结束.*继续核对，确认后自动恢复/);
      else{
        assert.match(status!.reason,/无法核实 Gemini 的会话记录/);
        assert.ok(status!.reason.includes(`nxbridge room leave --room ${room.id} --member ${peer.id}`));
      }
    }
    now+=5001;
  }
  store.updatePeer(peer.id,{sessionId:'successor'});
  const [replaced]=runtime.recoveryStatus();
  assert.match(replaced!.reason,/原会话的记录已保留/);
  assert.doesNotMatch(replaced!.reason+replaced!.status_text.en,/room leave|自动恢复|重启|reboot/);
});

test('交接中归档，原代只补历史，不唤醒、不重发、不关闭原生会话',{timeout:45000},async t=>{
  if(!await requireIndependentWindows(t))return;
  const f=await fixture(t),pickup=f.pickup();
  f.store.rooms.archive(f.room.id);
  f.custody.disconnected(f.generation,Date.now()-310_000);
  const next=f.replace();
  assert.equal(f.copy(f.first).state,'unknown');
  next.runtime.recoverHolders();
  const [retiring]=next.runtime.recoveryStatus();
  assert.equal(retiring?.memberId,f.peer.id);
  assert.equal(retiring?.quiet,false);
  assert.equal(retiring!.reason,'正在等「Gemini」这一轮结束，其他成员不受影响。');
  assert.doesNotMatch(retiring!.status_text.en,/reboot/);
  assert.deepEqual(next.runtime.recoveryStatus([f.sender.id]),[]);
  f.finish();
  await until(()=>{next.runtime.poll();return !next.custody.has(f.generation);});
  assert.deepEqual(next.runtime.recoveryStatus(),[]);
  assert.equal(f.copy(f.first).state,'contextObserved');
  assert.equal(f.copy(pickup).state,'unknown');
  assert.deepEqual(f.held,[]);
  assert.deepEqual(f.completed,[]);
  assert.deepEqual(f.methods(),['initialize','session/new','session/prompt']);
});

test('协调器连续重启沿用首次失联期限，过期只保留补证机会',{timeout:45000},async t=>{
  if(!await requireIndependentWindows(t))return;
  const f=await fixture(t);
  const lostAt=Date.now()-closedClaimWaitMs-1;
  f.custody.disconnected(f.generation,lostAt);
  const first=f.replace();
  assert.equal(f.copy(f.first).state,'unknown');
  assert.equal(first.custody.read(f.generation)?.disconnectedAt,lostAt);
  const next=f.replace();
  next.runtime.recoverHolders();
  assert.equal(next.custody.command(f.generation)?.expired,true);
  await until(()=>!!next.runtime.activeDelivery(f.peer.id));
  f.finish();
  await until(()=>f.copy(f.first).state==='contextObserved');
  assert.equal(f.copy(f.first).attempts,1);
  assert.equal(f.methods().filter(method=>method==='session/prompt').length,1);
});

test('升级后先恢复缺少终态的原轮次，旧构建不会反复尝试空闲退役',{timeout:45000},async t=>{
  if(!await requireIndependentWindows(t))return;
  const f=await fixture(t,'held');
  f.finish();
  await until(()=>f.copy(f.first).state==='unknown'&&f.custody.read(f.generation)?.host.recoveryPending==='terminal');
  const next=f.replace();
  t.mock.method(next.adapter,'needsReplacement',({generation}:{generation:string})=>generation===f.generation);
  const retire=t.mock.method(next.adapter,'retireOwned');
  await until(()=>{next.runtime.poll();return f.methods().includes('session/load');});
  assert.equal(retire.mock.callCount(),0);
  assert.equal(f.copy(f.first).attempts,1);
  assert.deepEqual(f.methods().slice(0,6),['initialize','session/new','session/prompt','session/close','initialize','session/load']);
});

for(const change of ['leave','replace'])test('已结算但没有结束原因的旧代不会占住房间 '+change,{timeout:45000},async t=>{
  if(!await requireIndependentWindows(t))return;
  const f=await fixture(t,'held');f.finish();
  await until(()=>f.copy(f.first).state==='unknown'&&f.custody.read(f.generation)?.host.recoveryPending==='terminal');
  const next=f.replace();
  if(change==='leave')f.store.rooms.leave(f.room.id,f.peer.id);
  else f.store.updatePeer(f.peer.id,{sessionId:'replaced'});
  await until(()=>{next.runtime.poll();return !next.custody.has(f.generation);});
  assert.equal(f.copy(f.first).state,'unknown');
  assert.equal(f.methods().filter(method=>method==='session/prompt').length,1);
});

test('主动关闭先结清原轮次和取件，未能确认的原文各通知一次',{timeout:45000},async t=>{
  if(!await requireIndependentWindows(t))return;
  const f=await fixture(t),pickup=f.pickup();
  const {route}=f.custody.command(f.generation)!;
  await f.adapter.disconnectOwned(route);
  assert.equal(f.custody.has(f.generation),false);
  assert.equal(f.copy(f.first).state,'unknown');
  assert.equal(f.copy(pickup).state,'unknown');
  assert.deepEqual(f.held.sort(),[f.first,pickup].sort());
  assert.deepEqual(f.completed,[]);
  assert.deepEqual(f.methods(),['initialize','session/new','session/prompt']);
});


async function finishDetached(f:Awaited<ReturnType<typeof fixture>>,next:ReturnType<typeof f.replace>){
  const {route,commandId}=next.custody.command(f.generation)!,home=next.adapter.home;
  const descriptor=await discoverAgyHolder(home,route,f.generation);
  assert.ok(descriptor);
  const observer=await connectAgyHolder({...descriptor,broker:agyHolderBroker(home),access:'evidence'});
  try{
    f.finish();
    await until(async()=>(await observer.query(commandId)).state==='terminal');
  }finally{observer.detach();}
}

test('旧回执已落库但还未确认时不领取新任务，解除失联后才开始下一轮',{timeout:45000},async t=>{
  if(!await requireIndependentWindows(t))return;
  const f=await fixture(t),next=f.replace(),second=f.send();
  const {commandId}=next.custody.command(f.generation)!;
  await finishDetached(f,next);
  let release!:()=>void;
  const gate=new Promise<void>(resolve=>{release=resolve;});
  const confirm=AgyHolderWire.prototype.confirm;
  t.mock.method(AgyHolderWire.prototype,'confirm',async function(this:AgyHolderWire,seq:number){
    if(seq===this.snapshot.issued)await gate;
    await confirm.call(this,seq);
  });
  next.runtime.recoverHolders();
  try{
    await until(()=>f.completed.length===1&&next.runtime.status(f.room.id)?.state==='ready');
    assert.ok(next.custody.read(f.generation)?.disconnectedAt);
    assert.equal(next.runtime.profileReady(f.peer.id),false);
    next.runtime.poll();
    await delay(0);
    assert.equal(f.copy(second).state,'accepted');
    assert.equal(next.custody.command(f.generation)?.commandId,commandId);
  }finally{release();}
  await until(()=>{next.runtime.poll();return f.methods().filter(method=>method==='session/prompt').length===2;});
  assert.equal(next.custody.read(f.generation)?.disconnectedAt,undefined);
  f.finish();
  await until(()=>f.completed.length===2);
  assert.equal(f.copy(second).state,'contextObserved');
  assert.deepEqual(f.held,[]);
});

test('持有端设置占号后仅本次写入可复核空闲，不放行其他设置或重连',{timeout:45000},async t=>{
  if(!await requireIndependentWindows(t))return;
  const f=await fixture(t,'profile'),{adapter,runtime,generation}=f;
  f.finish();
  await until(()=>f.completed.length===1&&runtime.profileReady(f.peer.id));
  const {route}=f.custody.command(generation)!,peer=f.store.peer(f.peer.id);
  const endpoint={peerId:peer.id,active:true,mode:'agy-acp' as const,address:'agy:'+generation,
    epoch:generation,runtimeId:generation,pid:null,procStart:null,seenAt:Date.now()};
  let checks=0;
  const owner=():void=>{
    checks++;
    assert.equal(runtime.profileReady(peer.id,owner),true);
    assert.equal(runtime.profileReady(peer.id,()=>{}),false);
    assert.equal(adapter.reconnectReady(route),false);
    assert.equal(adapter.rearmReady(route),false);
  };
  const change=adapter.setProfile(peer,endpoint,{model:'b'},owner);
  await assert.rejects(adapter.setProfile(peer,endpoint,{model:'a'},()=>{}),{code:'agy_profile_busy'});
  assert.equal((await change).model,'b');assert.ok(checks>0);
  assert.equal(runtime.profileReady(peer.id),true);
  await until(()=>f.methods().includes('session/set_config_option'));
  assert.equal(f.methods().filter(method=>method==='session/set_config_option').length,1);
});

test('接管前的 Gemini 设置只供当前连接读回，接管后每次设置只发布一次', {timeout:45000},async t=>{
  if(!await requireIndependentWindows(t))return;
  const f=await fixture(t,'profile-late'),{generation}=f;
  f.finish();
  await until(()=>f.completed.length===1&&f.runtime.profileReady(f.peer.id));
  const peer=f.store.peer(f.peer.id),endpoint={peerId:peer.id,active:true,mode:'agy-acp' as const,address:'agy:'+generation,
    epoch:generation,runtimeId:generation,pid:null,procStart:null,seenAt:Date.now()};
  assert.equal(peer.model,'a');
  const stale=assert.rejects(f.adapter.setProfile(peer,endpoint,{model:'b'},()=>{}),{uncertain:true});
  await until(()=>f.methods().includes('session/set_config_option'));
  const next=f.replace();
  f.finish();await stale;
  await until(()=>{
    next.runtime.recoverHolders();
    return next.runtime.profileReady(peer.id)&&next.adapter.readProfile(peer,endpoint)?.model==='b';
  });
  assert.equal(f.store.peer(peer.id).model,'a');
  const observe=next.runtime.events.profileObserved!;
  let reports=0;
  next.runtime.events.profileObserved=(route,value)=>{reports++;observe(route,value);};
  const change=next.adapter.setProfile(peer,endpoint,{model:'a'},()=>{});
  await until(()=>f.methods().filter(method=>method==='session/set_config_option').length===2);
  f.finish();assert.equal((await change).model,'a');
  await until(()=>next.custody.read(generation)?.host.options.some(option=>option.current==='a')===true);
  assert.equal(reports,1);
});

test('关闭占号前失联，新协调器在暂停期间核实原持有端未受理，恢复后只发送新消息',{timeout:45000},async t=>{
  if(!await requireIndependentWindows(t))return;
  const f=await fixture(t),{store,generation,adapter:{home}}=f;
  f.finish();
  await until(()=>f.completed.length===1&&!f.custody.read(generation)?.host.prompt);
  const {route}=f.custody.command(generation)!,peer=store.peer(f.peer.id);
  const record=new AgyRuntimeRecords(home).get(route)!;
  const owner=new Takeovers(store),lease=owner.begin(peer,undefined,undefined,undefined,undefined,undefined,{configHome:home,gated:true},true);
  await assert.rejects(f.runtime.closeForTakeover(route,true,submission=>{
    if(!submission)return;
    owner.stoppingAgy(lease,{...route,...submission,ownerMode:record.ownerMode,process:record.process});
    f.adapter.detachOwned(route);
  }),{code:'agy_holder_detached'});
  const stop=owner.get(peer.id)!.agy!.stopping!,command=stop.command!;
  assert.ok(command);
  store.rooms.setPaused(f.room.id,true);
  const {runtime,custody,adapter}=f.replace();
  const restart=new Takeovers(store,undefined,undefined,undefined,undefined,undefined,home);
  restart.agyState=scope=>adapter.previousProcessState(scope);
  restart.agyStopNotReceived=route=>adapter.stopNotReceived(route);
  assert.equal(await restart.returned(peer.id,lease.id),false);
  runtime.poll();
  await until(()=>custody.read(generation)?.disconnectedAt===undefined);
  runtime.poll();
  assert.equal(await adapter.stopNotReceived({...stop,command:{...command,id:command.id+1}}),false);
  assert.equal(await adapter.stopNotReceived({...stop,command:{...command,lease:command.lease+1}}),false);
  assert.equal(await adapter.stopNotReceived({...stop,command:{...command,holder:{...command.holder,startedAt:'其他代次'}}}),false);
  assert.equal(await adapter.stopNotReceived({...stop,process:{...record.process!,startedAt:'其他代次'}}),false);
  assert.equal(await restart.returned(peer.id,lease.id),true);
  assert.ok(!restart.get(peer.id));
  assert.deepEqual(f.methods(),['initialize','session/new','session/prompt']);
  store.rooms.setPaused(f.room.id,false);
  const second=f.send();
  await until(()=>{runtime.poll();return f.methods().filter(method=>method==='session/prompt').length===2;});
  assert.equal(await adapter.stopNotReceived(stop),false);
  assert.equal(f.completed.length,1);
  f.finish();
  await until(()=>f.completed.length===2);
  assert.equal(f.copy(f.first).state,'contextObserved');
  assert.equal(f.copy(second).state,'contextObserved');
  assert.deepEqual(f.methods(),['initialize','session/new','session/prompt','session/prompt']);
});

test('主动接管要等未发出的预约结清，关闭请求不能先占原来的编号',{timeout:45000},async t=>{
  if(!await requireIndependentWindows(t))return;
  const f=await fixture(t);
  f.finish();
  await until(()=>f.completed.length===1&&!f.custody.read(f.generation)?.host.prompt);
  const {route,commandId}=f.custody.command(f.generation)!;
  f.custody.reserve({route,commandId:commandId+1,noticeId:'待提交'});
  const next=f.replace();
  let release!:()=>void,queries=0;
  const gate=new Promise<void>(resolve=>{release=resolve;});
  const query=AgyHolderWire.prototype.query;
  t.mock.method(AgyHolderWire.prototype,'query',async function(this:AgyHolderWire,id:number){
    const proof=await query.call(this,id);
    if(id===commandId+1&&++queries===2)await gate;
    return proof;
  });
  const request=t.mock.method(AgyHolderWire.prototype,'request');
  next.runtime.recoverHolders();
  await until(()=>queries===2);
  const closing=next.runtime.closeForTakeover(route,true,()=>{});
  try{
    await delay(0);
    assert.equal(request.mock.callCount(),0);
    assert.ok(!next.custody.command(f.generation)?.committed);
  }finally{release();}
  await closing;
  assert.equal(next.custody.has(f.generation),false);
  assert.deepEqual(f.methods(),['initialize','session/new','session/prompt','session/close']);
});

test('接管后回执入库失败，原失联期限一直保留到重放成功，不立刻循环重接',{timeout:45000},async t=>{
  if(!await requireIndependentWindows(t))return;
  const f=await fixture(t),next=f.replace();
  const since=next.custody.read(f.generation)!.disconnectedAt;
  assert.ok(since);
  const reconnect=t.mock.method(next.adapter,'reattachOwned');
  const fail=t.mock.method(next.custody,'commit',()=>{throw new Error('模拟结算失败');});
  await finishDetached(f,next);
  next.runtime.recoverHolders();
  await until(()=>fail.mock.callCount()>0&&!next.runtime.activeDelivery(f.peer.id));
  const [retry]=next.runtime.recoveryStatus();
  assert.match(retry!.reason,/暂时无法核对 Gemini 的处理结果/);
  assert.doesNotMatch(retry!.reason+retry!.status_text.en,/重启|reboot|模拟结算失败/);
  fail.mock.restore();
  for(let i=0;i<5;i++)next.runtime.recoverHolders();
  assert.equal(reconnect.mock.callCount(),1);
  assert.equal(next.custody.read(f.generation)?.disconnectedAt,since);
  assert.equal(f.copy(f.first).state,'sending');
  await until(()=>{next.runtime.recoverHolders();return f.completed.length===1&&next.custody.read(f.generation)?.disconnectedAt===undefined;});
  assert.deepEqual(next.runtime.recoveryStatus(),[]);
  assert.equal(f.copy(f.first).state,'contextObserved');
  assert.equal(f.copy(f.first).attempts,1);
  assert.deepEqual(f.methods(),['initialize','session/new','session/prompt']);
});

test('原生审批在换代后沿用原窗口已领取的表单，只向原轮次提交一次决定',{timeout:45000},async t=>{
  if(!await requireIndependentWindows(t))return;
  const f=await fixture(t,'approval');
  await until(()=>f.requests.length===1);
  const id=f.requests[0]!,{lease}=f.user.claim(f.actor,id);
  const next=f.replace();

  await next.runtime.reconnectApproval(f.sender.id,id,lease);
  assert.deepEqual(next.requests,[id]);
  assert.equal(next.runtime.status(f.room.id)?.state,'waiting_user');
  assert.throws(()=>next.user.claim(f.actor,id),{code:'native_request_claimed'});
  next.user.answer(f.actor,{request_id:id,lease,action:'accept',content:{option:'once'}});
  await until(()=>f.methods().includes('once'));
  f.finish();
  await until(()=>f.completed.length===1);
  assert.equal(f.copy(f.first).state,'contextObserved');
  assert.deepEqual(f.methods(),['initialize','session/new','session/prompt','once']);
});

for(const pause of ['暂停房间','停用提问成员'])test(pause+'时原窗口提交的决定跨交接保留，恢复后只提交原审批一次', {timeout:45000},async t=>{
  if(!await requireIndependentWindows(t))return;
  const f=await fixture(t,'approval');
  await until(()=>f.requests.length===1);
  const id=f.requests[0]!,{lease}=f.user.claim(f.actor,id);
  const suspend=(value:boolean)=>pause==='暂停房间'?f.store.rooms.setPaused(f.room.id,value):
    f.store.savePeer({...f.store.peer(f.peer.id),enabled:!value});
  suspend(true);
  assert.equal(f.user.hasRequest(id),false);
  const input={request_id:id,lease,action:'accept' as const,content:{option:'once'}};
  assert.throws(()=>f.runtime.saveSuspendedApproval(f.sender.id,{...f.actor,via:'child'},input,'mod'),{code:'native_request_expired'});
  const result=f.runtime.saveSuspendedApproval(f.sender.id,f.actor,input,'mod');
  assert.equal(result?.saved,true);
  assert.match(result!.user_text,/已保存你的选择.*恢复后会自动提交/);
  const next=f.replace();
  assert.deepEqual(f.methods(),['initialize','session/new','session/prompt']);
  suspend(false);
  await until(()=>{next.runtime.poll();return f.methods().includes('once');});
  assert.deepEqual(next.requests,[]);
  f.finish();
  await until(()=>f.completed.length===1);
  assert.deepEqual(f.methods(),['initialize','session/new','session/prompt','once']);
});

for(const mode of ['暂停','交接'])test(mode+'时关窗只释放原租约，恢复后可以立即领取而不撤销审批', {timeout:45000},async t=>{
  if(!await requireIndependentWindows(t))return;
  const f=await fixture(t,'approval');
  await until(()=>f.requests.length===1);
  const id=f.requests[0]!,{lease}=f.user.claim(f.actor,id);
  const successor=mode==='交接'?f.replace():undefined;
  if(!successor)f.store.rooms.setPaused(f.room.id,true);
  const release=(value:string)=>(successor??f).runtime.releaseSuspendedApproval(f.sender.id,f.actor,id,value);
  assert.throws(()=>release(randomUUID()),{code:'native_request_expired'});
  assert.deepEqual(release(lease),{pending:true});
  const next=successor??f.replace();
  f.store.rooms.setPaused(f.room.id,false);
  await until(()=>{next.runtime.poll();return next.user.hasRequest(id);});
  const fresh=next.user.claim(f.actor,id);
  assert.notEqual(fresh.lease,lease);
  assert.throws(()=>next.user.release(f.actor,id,lease),{code:'native_request_expired'});
  next.user.answer(f.actor,{request_id:id,lease:fresh.lease,action:'accept',content:{option:'once'}});
  await until(()=>f.methods().includes('once'));
  assert.deepEqual(f.methods(),['initialize','session/new','session/prompt','once']);
  f.finish();
  await until(()=>f.completed.length===1);
});

for(const mode of ['巡检','只读状态'])test(mode+'期间暂停只保留原租约，恢复后仍能用原表单回答，不替用户取消', {timeout:45000},async t=>{
  if(!await requireIndependentWindows(t))return;
  const f=await fixture(t,'approval');
  await until(()=>f.requests.length===1);
  const id=f.requests[0]!,{lease}=f.user.claim(f.actor,id);
  f.store.rooms.setPaused(f.room.id,true);
  if(mode==='只读状态')assert.deepEqual(f.user.status(f.sender.id),[]);
  else{
    f.runtime.poll();
    await until(()=>{f.runtime.poll();return f.custody.read(f.generation)?.disconnectedAt===undefined;});
  }
  assert.equal(f.user.hasRequest(id),false);
  assert.deepEqual(f.methods(),['initialize','session/new','session/prompt']);
  f.store.rooms.setPaused(f.room.id,false);
  await until(()=>{f.runtime.poll();return f.user.hasRequest(id);});
  f.user.answer(f.actor,{request_id:id,lease,action:'accept',content:{option:'once'}});
  await until(()=>f.methods().includes('once'));
  f.finish();
  await until(()=>f.completed.length===1);
  assert.deepEqual(f.methods(),['initialize','session/new','session/prompt','once']);
});

for(const change of ['归档','换会话'])test(change+'后仅撤回待批准的操作，迟到选择说明原因，原提示仍能结束', {timeout:45000},async t=>{
  if(!await requireIndependentWindows(t))return;
  const f=await fixture(t,'approval');
  await until(()=>f.requests.length===1);
  const id=f.requests[0]!,{lease}=f.user.claim(f.actor,id);
  if(change==='归档')f.store.rooms.archive(f.room.id);
  else f.store.updatePeer(f.peer.id,{sessionId:'replacement'});
  const reason=change==='归档'?'成员已离开房间':'成员已更换会话';
  const late={code:'native_request_expired',user_text:reason+'，这个待批准的操作已取消，你的选择没有生效'};
  await assert.rejects(f.runtime.reconnectApproval(f.sender.id,id,lease),late);
  const next=f.replace();
  next.runtime.recoverHolders();
  await until(()=>f.methods().includes('cancelled'));
  assert.deepEqual(next.requests,[]);
  assert.ok(next.custody.has(f.generation));
  f.finish();
  await until(()=>{next.runtime.poll();return !next.custody.has(f.generation);});
  await assert.rejects(next.runtime.reconnectApproval(f.sender.id,id,lease),late);
  assert.deepEqual(f.completed,[]);
  assert.deepEqual(f.held,[]);
  assert.deepEqual(f.methods(),['initialize','session/new','session/prompt','cancelled']);
  assert.equal(f.copy(f.first).state,'contextObserved');
});
