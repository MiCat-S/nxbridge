import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {appendFileSync,renameSync,writeFileSync} from 'node:fs';
import path from 'node:path';
import test,{type TestContext} from 'node:test';
import {Broker,type Adapters} from '../broker/coordinator.js';
import {closeAgyForeground} from '../broker/rooms/agy-closure.js';
import {agyForegroundWait} from '../broker/rooms/agy-foreground-turn.js';
import {DEFAULT_CONFIG} from '../config/defaults.js';
import {AgyAdapter} from '../hosts/agy/adapter.js';
import {hookBudget,hookClockMs} from '../shared/time-budget.js';
import {Store} from '../storage/store.js';
import {agyForegroundFixture} from './support/agy-foreground.js';
import {FakeAdapter} from './support/fake-adapter.js';
import {modelTraces} from './support/model-traces.js';
import {registration} from './support/registration.js';
import {temporaryDirectory} from './support/temporary.js';

const stopWindow=hookBudget('agy','Stop').hostSeconds*1000;
const answer={type:'PLANNER_RESPONSE',source:'MODEL',status:'DONE',content:'完成了。'};

async function setup(t:TestContext,clock=process.hrtime.bigint()){
  const tmp=temporaryDirectory(),home=tmp.directory,db=path.join(home,'broker.db');
  const open=()=>{
    const store=new Store(db),agy=new AgyAdapter(home,{},async()=>{throw Error('不启动真实宿主');});
    const adapters={codex:new FakeAdapter(),claude:new FakeAdapter(),agy} as unknown as Adapters;
    const broker=new Broker(store,{...DEFAULT_CONFIG,implicit:'never',claudeHome:home,codexHome:home,
      claudeBinary:process.execPath,codexBinary:process.execPath},adapters,home);
    broker.installRoomSupport();
    return broker;
  };
  let broker=open();
  const close=async()=>{await broker.stop();broker.store.close();};
  t.after(async()=>{await close();await tmp.cleanup();});
  const native=await agyForegroundFixture(t,broker.store),session=native.session('conversation');
  broker['agyForeground']=native.foreground;
  t.mock.timers.enable({apis:['Date'],now:Date.now()});
  t.mock.method(process.hrtime,'bigint',()=>clock);
  const tick=(ms:number)=>{clock+=BigInt(ms)*1000000n;t.mock.timers.tick(ms);};
  const hook=(event:string,fields:object={})=>broker.dispatch('agy.foreground.hook',session.event(event,fields));
  await hook('SessionStart');
  const {store}=broker,id=store.find('agy','conversation')!.id;
  const sender=store.register(registration('codex','sender')),other=store.register(registration('codex','other'));
  const room=store.rooms.create([id,sender.id,other.id]);
  const peer=()=>broker.store.peer(id);
  let step=0;
  const append=(fields:object)=>appendFileSync(session.transcript,JSON.stringify({step_index:step++,...fields})+'\n');
  const pre=()=>{
    append({type:'USER_INPUT',source:'USER_EXPLICIT',status:'DONE',content:'请处理'});
    return hook('PreInvocation',{invocation_num:0,initial_num_steps:step});
  };
  const stop=()=>hook('Stop',{stop_reason:'NO_TOOL_CALL',continuation_active:false});
  const patrol=async()=>{

    broker['lastReconcile']=broker['lastMaintenance']=Date.now();
    await broker.pump();
  };
  const restart=async()=>{
    await close();broker=open();
    broker['agyForeground']=native.broker(broker.store);
  };
  const addressed=()=>broker.store.rooms.accept({roomId:room.id,expectedRevision:room.revision,senderId:sender.id,
    callId:randomUUID(),body:'请查收',addressees:[{peerId:id,replyRequired:false}]});
  const status=()=>{
    const global=broker.status() as {rooms:{id:string;problems:{member_id?:string;owner:string;code?:string;zh:string}[]}[]};
    return global.rooms.find(r=>r.id===room.id)?.problems.filter(p=>p.member_id===id&&p.code==='agy_foreground_unverified')??[];
  };
  return{native,session,id,room,peer,hook,append,pre,stop,patrol,tick,restart,addressed,status,get broker(){return broker;}};
}


async function delayedStop(t:TestContext,f:Awaited<ReturnType<typeof setup>>,window=false){
  let unblock!:()=>void,started!:()=>void;
  const pending=new Promise<void>(resolve=>{unblock=resolve;}),entered=new Promise<void>(resolve=>{started=resolve;});
  const wait=async()=>{started();await pending;};
  if(window){
    const reader=f.native.reader,ancestors=reader.ancestors;
    t.mock.method(reader,'ancestors',async(...args:Parameters<typeof ancestors>)=>{await wait();return ancestors(...args);},{times:1});
  }else{
    const runtime=f.broker['roomServices']!.runtime,reconcile=runtime.reconcile.bind(runtime);
    t.mock.method(runtime,'reconcile',async(...args:Parameters<typeof reconcile>)=>{await wait();return reconcile(...args);},{times:1});
  }
  const result=f.stop();
  await Promise.race([entered,result.then(()=>assert.fail('Stop 未到达核验边界'))]);
  return async()=>{unblock();assert.deepEqual(await result,{});};
}

interface View {peer:string;host:string;owner:string;kind:string;session:number;reason:string;fenced:boolean;step:string}
for(const [name,frames] of modelTraces<View>('memberLatches')){
  if(frames[0]?.state.host!=='agy')continue;
  test('Gemini 前台逐步回放 Quint '+name,async t=>{
    const f=await setup(t);
    let release!:()=>Promise<void>,check!:()=>Promise<void>;
    for(const {event,state} of frames){
      const {broker,session}=f,{store}=broker;
      switch(event){
        case'agy-foreground':break;
        case'preInvocation':await f.pre();break;
        case'postInvocation':await f.hook('PostInvocation',{invocation_num:0});break;
        case'captureStop':release=await delayedStop(t,f);break;
        case'deliverStop':await release();break;
        case'continuation':{
          f.append(answer);f.addressed();
          assert.match((await f.stop() as {continue_reason:string}).continue_reason,/receive_messages/);
          break;
        }
        case'lostStop':break;
        case'check':check=f.patrol;break;
        case'heartbeat':store.saveEndpoint({...store.endpoint(f.id)!,seenAt:Date.now()});break;
        case'drop':{
          const missing=session.transcript+'.delayed';
          renameSync(session.transcript,missing);
          try{await check();}finally{renameSync(missing,session.transcript);}
          break;
        }
        case'unknown':await check();break;
        case'before':f.tick(299999);break;
        case'ms':f.tick(1);break;
        case'fiveMinutes':f.tick(300000);break;
        case'brokerRestart':await f.restart();break;
        case'status':{
          const writes=t.mock.method(store,'setSetting');
          assert.deepEqual(f.status(),f.status());
          const binding=store.bindings.current(f.id)!;
          const view=broker.status({host:'agy',memberId:f.id,sessionId:'conversation',callId:'status',
            binding:{key:binding.key,epoch:binding.epoch}}) as {problems:{code?:string}[]};
          assert.deepEqual(view.problems.filter(p=>p.code==='agy_foreground_unverified'),f.status());
          assert.equal(writes.mock.callCount(),0);
          writes.mock.restore();break;
        }
        case'terminal':
          f.append(answer);await check();f.tick(stopWindow);await check();break;
        case'clear':await broker.dispatch('agy.foreground.hook',f.native.session('fresh').event('SessionStart'));break;
        default:assert.fail('未知动作 '+event);
      }
      const peer=f.peer(),wait=agyForegroundWait(f.broker.store,peer),problems=f.status();
      if(problems.length){
        assert.equal(problems.length,1);assert.equal(problems[0]!.owner,'user');assert.match(problems[0]!.zh,/原窗口/);
      }
      const {host,owner,kind,session:expectedSession,reason,fenced,step}=state;
      assert.deepEqual({host:peer.host,owner:peer.owner,kind:f.broker.store.cooperationFor(peer.id)?.kind,
        session:peer.sessionId==='conversation'?1:peer.sessionId==='fresh'?2:0,reason:peer.pauseReason??'',
        peer:peer.state,fenced:!!wait,step:problems.length?'checkWindow':''},
        {host,owner,kind,session:expectedSession,reason,peer:state.peer,fenced,step},name+' / '+event);
    }
  });
}

test('Gemini 前台只有当前轮最终 Stop 才恢复房间通知取件，旧票据和获批续跑均不解锁',async t=>{
  const f=await setup(t),{broker,room,id}=f,health=broker.deliveryHealth,notice='foreground-retry';
  const scope=broker['roomNoticeScope'](f.peer()),hold=()=>health.retryHold(room.id,id,notice);
  health.enqueue(room.id,id,{id:notice,scope,kind:'room:delivery_terminal',message:'前台被动提醒',
    state:'pending',tier:3,wake:false,consumesNoticeCredit:false});
  for(let i=0;i<2;i++){
    const offer=health.prepare(room.id,id,notice,scope)!;
    health.acknowledge(room.id,id,notice,'pending',undefined,offer.attemptId);
  }
  assert.equal(hold(),'notice_retry_held');
  await f.pre();
  const release=await delayedStop(t,f,true);
  f.tick(1);await f.pre();await release();
  assert.equal(hold(),'notice_retry_held');
  f.append(answer);f.addressed();
  assert.match((await f.stop() as {continue_reason:string}).continue_reason,/receive_messages/);
  assert.equal(hold(),'notice_retry_held');
  f.tick(1);await f.stop();
  assert.equal(hold(),undefined);
  await f.pre();
  const {actor}=await f.native.foreground.mcp({...f.session.call,tool_name:'receive_messages'});
  assert.match(JSON.stringify(broker.receive(actor)),/前台被动提醒/);
});

test('Gemini 核验前已捕获的 Stop 与更早发出的同会话 Stop 都不能撤销新工具资格',async t=>{
  const f=await setup(t);
  await f.pre();
  const release=await delayedStop(t,f,true),clock=hookClockMs();
  f.tick(1);await f.pre();await release();
  await f.hook('Stop',{stop_reason:'NO_TOOL_CALL',monotonic_start_ms:clock,started_at:Date.now()-1});
  assert.equal(f.peer().state,'busy');
  assert.equal((await f.native.foreground.mcp(f.session.call)).actor.turnId,'user:1');
  await f.stop();assert.equal(f.peer().state,'ready');
  await f.hook('PreInvocation',{invocation_num:0,initial_num_steps:3,monotonic_start_ms:hookClockMs()+60000});
  assert.equal(f.peer().state,'busy');f.tick(1);
  await f.hook('Stop',{stop_reason:'NO_TOOL_CALL',monotonic_start_ms:hookClockMs()});
  assert.equal(f.peer().state,'ready');
});

test('Gemini 重放同一首步不会覆盖已追加的终态或跨校时重置等待，核验后撤销工具资格',async t=>{

  const f=await setup(t,374288000008n);
  await f.pre();await f.patrol();f.tick(299999);
  assert.equal(f.status().length,0);
  f.append({type:'SYSTEM_MESSAGE',source:'SYSTEM_SDK',status:'DONE',content:'房间通知'});
  f.append({...answer,tool_calls:[]});
  const route=f.broker.store.endpoint(f.id)!.deliveryRevision;
  await f.hook('PreInvocation',{invocation_num:0,initial_num_steps:1});
  assert.equal(f.broker.store.endpoint(f.id)!.deliveryRevision,route);
  t.mock.timers.setTime(Date.now()-600000);f.tick(1);
  assert.equal(agyForegroundWait(f.broker.store,f.peer())?.elapsed,300000);
  assert.equal(f.status().length,1);
  await f.patrol();f.tick(stopWindow);await f.patrol();
  assert.equal(f.peer().state,'ready');assert.equal(f.status().length,0);
  await f.hook('PreInvocation',{invocation_num:0,initial_num_steps:1});
  assert.equal(f.peer().state,'ready');
  await assert.rejects(f.native.foreground.mcp(f.session.call),{code:'agy_mcp_unverified'});
});

test('Gemini 首步重放保留在途工具和用户来源，Stop 及交接后不能重开原轮',async t=>{
  const f=await setup(t);
  const repeat=()=>f.hook('PreInvocation',{invocation_num:0,initial_num_steps:1});
  const tool=async(step:number)=>{
    const value=await f.broker.dispatch('agy.foreground.mcp',{...f.session.call,progress_token:'trajectory:'+step});
    return (value as {actor:{turnId?:string}}).actor.turnId;
  };
  await f.pre();
  assert.equal(await tool(3),'user:0');
  await repeat();
  assert.equal(await tool(2),'user:0');
  await assert.rejects(tool(3),{code:'agy_mcp_unverified'});
  await f.hook('PreInvocation',{invocation_num:1,initial_num_steps:4});
  await f.stop();
  const check=async()=>{
    await repeat();
    assert.equal(f.peer().state,'ready');
    await assert.rejects(tool(4),{code:'agy_mcp_unverified'});
  };
  await check();await f.restart();await check();
  await f.pre();
  assert.equal(f.peer().state,'busy');
  assert.equal(await tool(5),'user:1');
});

test('Gemini 同窗停用重开仍排除旧步，写入新日志或切换会话后可以复用首步号',async t=>{
  const f=await setup(t),first={invocation_num:0,initial_num_steps:1};
  const enable=(enabled:boolean)=>f.broker.store.updatePeer(f.id,{enabled});
  await f.pre();await f.stop();
  enable(false);enable(true);
  await f.hook('PreInvocation',first);
  assert.equal(f.peer().state,'ready');
  enable(false);
  writeFileSync(f.session.transcript,JSON.stringify({step_index:0,type:'USER_INPUT',source:'USER_EXPLICIT',status:'DONE',content:'重新开始'})+'\n');
  enable(true);
  await f.hook('PreInvocation',first);
  assert.equal(f.peer().state,'busy');
  await f.stop();
  const next=f.native.session('new-conversation');
  await f.broker.dispatch('agy.foreground.hook',next.event('PreInvocation',first));
  assert.equal(f.peer().state,'busy');
  assert.equal((await f.native.foreground.mcp(next.call)).actor.sessionId,'new-conversation');
});

test('Gemini 未入房时结束的调用不会排除入房后同一步号的新调用',async t=>{
  const f=await setup(t),{store}=f.broker;
  store.rooms.leave(f.room.id,f.id);
  await f.pre();await f.stop();
  store.rooms.join(f.room.id,f.id);
  await f.hook('PreInvocation',{invocation_num:0,initial_num_steps:1});
  assert.equal(f.peer().state,'busy');
});

test('Gemini 首步暂时读不到文件时，重放不会重计五分钟或从后来文件补建原轮下界',async t=>{
  const f=await setup(t,53300000000000n),{transcript}=f.session,hidden=transcript+'.delayed';
  const {bindings}=f.native,register=bindings.register.bind(bindings);

  t.mock.method(bindings,'register',async(...args:Parameters<typeof register>)=>{
    const peer=await register(...args);
    renameSync(transcript,hidden);
    return peer;
  },{times:1});
  await f.pre();
  renameSync(hidden,transcript);
  await f.patrol();f.tick(299999);
  assert.equal(agyForegroundWait(f.broker.store,f.peer())?.elapsed,299999);
  await f.hook('PreInvocation',{invocation_num:0,initial_num_steps:1});
  f.tick(1);
  assert.equal(f.status().length,1);
  f.append(answer);await f.patrol();f.tick(stopWindow);await f.patrol();
  assert.equal(f.peer().state,'busy');
  await f.stop();assert.equal(f.peer().state,'ready');
  await f.hook('PreInvocation',{invocation_num:0,initial_num_steps:1});
  assert.equal(f.peer().state,'busy');
});

test('Gemini 工具、审批、残行、旧记录和未核实的模型输出都不能证明空闲',async t=>{
  const f=await setup(t);
  const check=async()=>{
    await f.patrol();f.tick(stopWindow);await f.patrol();
    assert.equal(f.peer().state,'busy');
  };
  f.append(answer);await f.pre();await check();
  for(const extra of [{type:'GENERIC'},{type:'CALL_MCP_TOOL'},{source:'TOOL'},{tool_calls:[{id:'审批'}]},
    {tool_calls:{}},{status:'ERROR'},{step_index:0},{error:'服务失败'}]){
    await f.pre();f.append({...answer,...extra});await check();
  }
  await f.pre();f.append(answer);appendFileSync(f.session.transcript,'{"step_index":');await check();
  writeFileSync(f.session.transcript,JSON.stringify({...answer,step_index:1000})+'\n');await check();
  await f.pre();f.append(answer);
  const {store}=f.broker;
  store.updatePeer(f.id,{state:'needsHuman'});await f.patrol();await f.stop();
  assert.equal(f.peer().state,'needsHuman');
});

test('Gemini 离房重入、关停重开与换线路会撤销旧回执及旧提示，保留实际工作',async t=>{
  const f=await setup(t),{store}=f.broker;
  for(const change of [
    ()=>{store.rooms.leave(f.room.id,f.id);store.rooms.join(f.room.id,f.id);},
    ()=>{store.updatePeer(f.id,{enabled:false});store.updatePeer(f.id,{enabled:true});},
    ()=>{const ep=store.endpoint(f.id)!;store.deactivate(f.id,ep.epoch);store.saveEndpoint(ep);},
  ]){
    await f.pre();await f.patrol();f.tick(300000);assert.equal(f.status().length,1);
    const release=await delayedStop(t,f);
    change();await release();
    assert.equal(f.peer().state,'busy');assert.equal(f.status().length,0);
    await f.patrol();assert.equal(f.status().length,0);
    await f.stop();assert.equal(f.peer().state,'ready');
  }
});

test('旧版 Gemini 忙碌记录没有调用边界时不借用历史回复，新 Stop 可结算，原进程退出后撤销记录',async t=>{
  const f=await setup(t,374288000008n),key='agyForegroundTurn:'+f.id;
  f.append(answer);
  f.broker.store.updatePeer(f.id,{state:'busy'});
  await f.patrol();f.tick(299999);
  const saved=f.broker.store.setting<{wait:{since:number;clock:number}}>(key)!;
  const {since,clock}=saved.wait;
  f.broker.store.setSetting(key,{...saved,wait:{since,clock}});
  await f.restart();f.tick(1);await f.patrol();
  assert.equal(agyForegroundWait(f.broker.store,f.peer())?.elapsed,300000);
  assert.equal(f.peer().state,'busy');assert.equal(f.status().length,1);
  await f.stop();assert.equal(f.peer().state,'ready');assert.equal(f.status().length,0);
  await f.pre();await f.patrol();
  const {store}=f.broker;
  assert.ok(store.setting(key));
  closeAgyForeground(store,store.cooperationFor(f.id)?.membershipId,store.endpoint(f.id)!,f.peer().sessionId!);
  assert.equal(store.setting(key),undefined);
});

test('Gemini 文件核验共用巡检额度，读到终态后资格更换须重新核验',async t=>{

  const f=await setup(t,259644000004n),{store}=f.broker,reads=f.broker['runtimeHealth'].patrolReads;
  await f.pre();f.append(answer);await f.patrol();
  const claim=reads.claim.bind(reads);
  let grants=0;
  t.mock.method(reads,'claim',(...args:Parameters<typeof claim>)=>{
    if(args[1]==='agy-foreground:'+f.id){
      if(++grants===1)return 0;
      if(grants===2){
        store.updatePeer(f.id,{enabled:false});
        store.updatePeer(f.id,{enabled:true});
      }
    }
    return claim(...args);
  });
  f.tick(stopWindow);await f.patrol();assert.equal(f.peer().state,'busy');
  f.tick(stopWindow);await f.patrol();assert.equal(f.peer().state,'busy');
  await f.patrol();f.tick(stopWindow);await f.patrol();
  assert.equal(grants,3);assert.equal(f.peer().state,'ready');
});

test('Gemini 已采样的尾部缩短后不可沿用旧调用下界，仍等待新 Stop',async t=>{
  const f=await setup(t);
  await f.pre();
  f.append({...answer,content:'长'.repeat(1000)});
  await f.patrol();
  writeFileSync(f.session.transcript,JSON.stringify({step_index:0,type:'USER_INPUT',source:'USER_EXPLICIT',status:'DONE',content:'请处理'})+'\n'+
    JSON.stringify({...answer,step_index:1})+'\n');
  await f.patrol();f.tick(stopWindow);await f.patrol();
  assert.equal(f.peer().state,'busy');
  await f.stop();assert.equal(f.peer().state,'ready');
});
