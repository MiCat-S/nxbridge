import {claimDirectWindow} from './support/takeover-direct.js';
import assert from 'node:assert/strict';
import test,{type TestContext} from 'node:test';
import {randomUUID} from 'node:crypto';
import {existsSync,mkdirSync,readFileSync,writeFileSync} from 'node:fs';
import {setTimeout as delay} from 'node:timers/promises';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {gatedAgyWindow} from '../hosts/launch.js';
import path from 'node:path';
import {hostingArguments} from '../app/commands/hosting-command.js';
import {openAgyWindow} from '../broker/recovery/agy-handoff.js';
import {hostingRecord,SessionTransfers,writeHosting} from '../broker/recovery/session-hosting.js';
import {Takeovers} from '../broker/recovery/takeover.js';
import {AgyRoomRuntime} from '../broker/rooms/agy-runtime.js';
import {AgyForegroundBindings} from '../broker/rooms/agy-foreground.js';
import {replayClosedAgyGenerations} from '../broker/rooms/agy-closure.js';
import {RoomFormationHosts} from '../broker/rooms/formation-hosts.js';
import {PartnerProfiles} from '../broker/profiles/partner-profile.js';
import {hostEnabled} from '../config/host-enabled.js';
import type {AgyHostOps,AgyOpenResult} from '../hosts/agy/contracts.js';
import {AgyRuntimeRecords,encodeTranscriptRoot} from '../hosts/agy/runtime-record.js';
import {pinAgyTranscriptRoot} from '../hosts/agy/hook-bundle.js';
import {generationFormat,processIdentity} from '../process/process.js';
import {BridgeError} from '../shared/errors.js';
import {fixture,lifecycle} from './support/broker-fixture.js';
import {registration} from './support/registration.js';

test('未组队的 Gemini 前台退出后不再出现在候选列表里',async t=>{
  const {store,broker}=fixture(t,{agyRooms:true});
  const native=await processIdentity(process.pid);
  const peer=store.register(registration('agy','exited',{cwd:broker.home,endpoint:{
    mode:'agy-foreground',address:'exited',epoch:randomUUID(),pid:native.pid,
    generationFormat,procStart:generationFormat==='darwin-lstart'?'Mon Jan 1 00:00:00 2024':String(BigInt(native.startedAt)+1n),
    configHome:broker.home,nativeSession:{interactive:true},
  }}));
  assert.equal(store.candidateWindows('agy',broker.home).length,1);
  await lifecycle(broker).observeManagedExits();
  assert.equal(store.peer(peer.id).state,'offline');
  assert.equal(store.bindings.current(peer.id),undefined);
  assert.equal(store.candidateWindows('agy',broker.home).length,0);
});

async function setup(t:TestContext){
  const f=fixture(t,{agyBinary:process.execPath,agyRooms:true}),{store,broker}=f,{home,config}=broker;
  const peer=store.updatePeer(store.placeholder('agy',home).id,{sessionId:randomUUID(),state:'ready'});
  const room=store.rooms.create([f.c.id,peer.id]),membership=store.rooms.membership(room.id,peer.id)!;
  const scope={memberId:peer.id,membershipId:membership.id,roomId:room.id};
  const records=new AgyRuntimeRecords(home),configHome=path.join(home,'.gemini','antigravity-cli');
  mkdirSync(configHome,{recursive:true});
  const root=pinAgyTranscriptRoot(configHome),generation=randomUUID();
  records.set({scope,version:1,phase:'ready',cwd:home,generation,executable:process.execPath,
    sessionId:peer.sessionId!,process:{pid:123,startedAt:'original'},transcriptRoot:encodeTranscriptRoot(root),recoveryUsed:true});
  const native=await processIdentity(process.pid),controller={pid:process.pid,procStart:native.startedAt};
  const input=registration('agy',peer.sessionId!,{cwd:peer.cwd,endpoint:{
    ...controller,epoch:randomUUID(),mode:'agy-foreground',configHome,address:'tui',nativeSession:{interactive:true},
  }});
  let previous:'unknown'|'dead'|'alive'='dead',window:'unknown'|'dead'|'alive'='alive';
  const probe=async(rows:{pid:number;procStart:string}[])=>rows.map(row=>
    row.pid===controller.pid&&row.procStart===controller.procStart?window:'dead' as const);
  const takeovers=new Takeovers(store,probe);
  const actions:string[]=[];
  const adapter={
    previousProcessState:async()=>{actions.push('probe');return previous;},
    ownedSession:()=>peer.sessionId??undefined,
    openOwned:async():Promise<AgyOpenResult>=>{
      actions.push('open');
      return{route:{...scope,sessionId:peer.sessionId!,generation},state:'ready',permission:'bypass',
        transcriptRoot:root,capabilities:{protocolVersion:1,images:false,loadSession:true,resumeSession:true,closeSession:true}};
    },
    activateOwned:()=>{},disconnectOwned:async()=>{},contextRecoveryNeeded:()=>undefined,
    turnProgress:()=>undefined,reconnectReady:()=>true,promptInProgress:()=>true,
    cancelOwned:async()=>{actions.push('cancel');},
    closeOwned:async(...args:Parameters<AgyHostOps['closeOwned']>)=>{
      assert.ok(takeovers.get(peer.id));
      args[1]?.beforeSubmit?.({});
      actions.push('close');
      records.set({...records.get(scope)!,phase:'held'});
    },
  };
  const runtime=new AgyRoomRuntime(store,config,adapter as unknown as AgyHostOps,{
    wake:()=>{},wakeWork:()=>[],render:async()=>{throw Error('不应投递');},
  });
  t.after(()=>runtime.stop());
  const transfers=new SessionTransfers(store,config,home,{
    agy:adapter,holder:async()=>window,prepare:async()=>{},stop:async()=>{},enabled:()=>{},
  });
  takeovers.agyBound=(peer,lease)=>transfers.releaseBoundAgy(peer,lease);
  const ports={store,config,home,takeovers,adapter,runtime,authorize:()=>{}};
  const open=(interrupt=false)=>openAgyWindow(peer,controller,interrupt,ports,async()=>{actions.push('plugin');},async()=>['alive']);
  return{...ports,broker,peer,room,membership,records,scope,input,controller,open,actions,transfers,probe,sender:f.c,
    previous:(state:typeof previous)=>{previous=state;},window:(state:typeof window)=>{window=state;}};
}

function uncertain({store,sender,peer,room}:Awaited<ReturnType<typeof setup>>,epoch:string){
  const senderMembership=store.rooms.membership(room.id,sender.id)!;
  const {message}=store.rooms.accept({roomId:room.id,expectedRevision:room.revision,senderId:sender.id,callId:randomUUID(),
    body:'等待回执',addressees:[{peerId:peer.id,replyRequired:true}]});
  const copy=store.rooms.deliveryFor(message.id,peer.id)!;
  assert.ok(store.rooms.claim(copy,epoch));
  store.rooms.transition(copy,'unknown');
  return()=>{
    assert.equal(store.rooms.delivery(copy)?.state,'unknown');
    return store.rooms.oldestOutgoing(room.id,senderMembership.id,Date.now(),{[peer.id]:true})?.id===message.id;
  };
}

test('Gemini 关闭存根跨账本失败恢复，只结清原代次，不停用后继',async t=>{
  const f=await setup(t),{store,peer,records,scope,home}=f;
  const {generation,process:original}=records.get(scope)!;
  const endpoint={peerId:peer.id,mode:'agy-acp' as const,epoch:generation,pid:original!.pid,procStart:original!.startedAt,
    active:true,address:'原代次',seenAt:Date.now()};
  store.saveEndpoint(endpoint);
  const visible=uncertain(f,generation);
  replayClosedAgyGenerations(store,home);
  assert.equal(store.endpoint(peer.id)?.epoch,generation);
  const fault=t.mock.method(store.rooms,'recordClosedGeneration',()=>{throw Error('隔离事务失败');});
  await assert.rejects(f.open(),/隔离事务失败/);
  assert.equal(records.get(scope)?.phase,'closed');
  assert.equal(store.endpoint(peer.id)?.epoch,generation);
  assert.equal(visible(),true);
  fault.mock.restore();
  const closed=records.get(scope)!;
  records.set({...closed,process:{...original!,startedAt:'其他进程'}});
  replayClosedAgyGenerations(store,home);
  assert.equal(store.endpoint(peer.id)?.epoch,generation);
  assert.equal(visible(),true);
  records.set(closed);
  store.saveEndpoint({...endpoint,epoch:'后继',procStart:'另一进程'});
  replayClosedAgyGenerations(store,home);
  assert.equal(store.endpoint(peer.id)?.epoch,'后继');
  assert.equal(visible(),false);
  replayClosedAgyGenerations(store,home);
  assert.equal(store.endpoint(peer.id)?.epoch,'后继');
});

test('Gemini 前台覆盖存根前重放原关闭，回放失败保留存根和新绑定',async t=>{
  const f=await setup(t),{store,peer,records,scope,home,takeovers}=f;
  const {generation}=records.get(scope)!;
  await f.open();
  claimDirectWindow(store,takeovers,takeovers.get(peer.id)!,f.controller);
  const adopted=(await takeovers.registration(f.input))!;
  const foreground=new AgyForegroundBindings(store,f.config,home,takeovers,()=>undefined);
  const visible=uncertain(f,generation),binding=store.bindings.current(peer.id)!;
  const fault=t.mock.method(store.rooms,'recordClosedGeneration',()=>{throw Error('回放失败');});
  assert.throws(()=>foreground.record(adopted),/回放失败/);
  assert.equal(records.get(scope)?.generation,generation);
  assert.equal(records.get(scope)?.phase,'closed');
  assert.equal(visible(),true);
  fault.mock.restore();
  foreground.record(adopted);
  assert.equal(records.get(scope)?.bindingEpoch,binding.epoch);
  assert.equal(store.bindings.current(peer.id)?.epoch,binding.epoch);
  assert.equal(visible(),false);
});

test('Gemini 归还已停用的前台端点，原绑定关闭与租约结清同时生效',async t=>{
  const f=await setup(t),{store,peer,takeovers}=f,{leaseId}=await f.open();
  claimDirectWindow(store,takeovers,takeovers.get(peer.id)!,f.controller);
  await takeovers.registration(f.input);
  const endpoint=store.endpoint(peer.id)!,visible=uncertain(f,endpoint.bindingEpoch!);
  store.deactivate(peer.id,endpoint.epoch);
  f.window('dead');
  const fault=t.mock.method(store.rooms,'recordClosedGeneration',()=>{throw Error('归还提交失败');});
  await assert.rejects(takeovers.returned(peer.id,leaseId),/归还提交失败/);
  assert.equal(store.bindings.current(peer.id)?.epoch,endpoint.bindingEpoch);
  assert.equal(takeovers.get(peer.id)?.id,leaseId);
  assert.equal(visible(),true);
  fault.mock.restore();

  const rows=store.endpoints.bind(store);
  t.mock.method(store,'endpoints',(id?:string)=>rows(id).filter(ep=>ep.epoch!==endpoint.epoch));
  assert.equal(await takeovers.returned(peer.id,leaseId),true);
  assert.equal(store.bindings.current(peer.id),undefined);
  assert.equal(visible(),false);
});

test('Gemini 原窗口退出只结清精确进程与租约，保留已登记的后继',async t=>{
  const f=await setup(t),{store,peer,takeovers}=f,{leaseId}=await f.open();
  claimDirectWindow(store,takeovers,takeovers.get(peer.id)!,f.controller);
  await takeovers.registration(f.input);
  const endpoint=store.endpoint(peer.id)!,visible=uncertain(f,endpoint.epoch);
  const old=takeovers.get(peer.id)!;
  f.window('dead');
  assert.equal(await takeovers.returned(peer.id,'其他租约'),false);
  store.setSetting('takeover:'+peer.id,{...old,foreground:{...f.controller,procStart:'无关代次'}});
  assert.equal(await takeovers.returned(peer.id,leaseId),false);
  assert.equal(store.endpoint(peer.id)?.epoch,endpoint.epoch);
  assert.equal(visible(),true);

  store.setSetting('takeover:'+peer.id,{...old,agy:{...old.agy,endpointEpoch:undefined,bindingEpoch:undefined}});
  const successor=store.bindings.activate({host:'agy',pid:process.pid,procStart:'后继进程',configHome:endpoint.configHome!},
    peer.id,peer.sessionId!,'switch');
  store.saveEndpoint({...endpoint,epoch:'后继',procStart:successor.procStart,bindingEpoch:successor.epoch});
  assert.equal(await takeovers.returned(peer.id,leaseId),true);
  assert.equal(store.endpoint(peer.id)?.epoch,'后继');
  assert.equal(store.bindings.current(peer.id)?.epoch,successor.epoch);
  assert.equal(visible(),false);
});

test('Gemini 取消轮次失败或取消后资格变化都不预占关闭命令，原会话可继续接管',async t=>{
  const f=await setup(t),{peer,records,scope,takeovers,adapter}=f;
  f.runtime.poll();
  await new Promise(resolve=>setImmediate(resolve));
  const original=records.get(scope)!,cancel=adapter.cancelOwned;
  adapter.cancelOwned=async()=>{
    assert.equal(takeovers.get(peer.id)?.agy?.stopping,undefined);
    throw Error('中断尚未写入');
  };
  await assert.rejects(f.open(true),/中断尚未写入/);
  assert.ok(!takeovers.get(peer.id));
  adapter.cancelOwned=async()=>{
    await cancel();
    records.set({...original,generation:randomUUID()});
  };
  await assert.rejects(f.open(true),{code:'session_changed'});
  assert.ok(!takeovers.get(peer.id));
  assert.equal(f.actions.includes('close'),false);
  records.set(original);adapter.cancelOwned=cancel;
  const opened=await f.open(true);
  assert.equal(takeovers.get(peer.id)?.id,opened.leaseId);
  assert.equal(f.actions.filter(action=>action==='close').length,1);
});

test('Gemini 后台忙时须明确中断，关闭、核验、原会话接管、归还和恢复按序进行',async t=>{
  const f=await setup(t),{scope,runtime,records,takeovers,peer,store}=f;
  const candidates=async()=>(await f.broker.dispatch('open.candidates',{host:'agy',cwd:peer.cwd,include_all:true}) as
    {candidates:{member_id:string}[]}).candidates.map(row=>row.member_id);
  assert.deepEqual(await candidates(),[peer.id]);
  runtime.poll();
  await new Promise(resolve=>setImmediate(resolve));
  assert.deepEqual(f.actions,['open']);
  const route={...scope,generation:records.get(scope)!.generation,sessionId:peer.sessionId!};
  runtime.events.stateChanged!(route,'busy');
  await assert.rejects(f.open(),{code:'native_work_pending'});
  assert.ok(!takeovers.get(peer.id));
  const {leaseId}=await f.open(true);
  assert.deepEqual(await candidates(),[]);
  assert.deepEqual(f.actions,['open','plugin','plugin','cancel','close','probe']);
  assert.equal(records.get(scope)?.phase,'closed');
  assert.equal(store.peer(peer.id).owner,'nxbridge');
  claimDirectWindow(store,takeovers,takeovers.get(peer.id)!,f.controller);
  const adopted=await takeovers.registration(f.input);
  assert.equal(adopted?.id,peer.id);
  assert.equal(adopted?.owner,'nxbridge');
  const record=records.foreground(scope,adopted!,store.endpoint(peer.id)!);
  assert.equal(record.ownerMode,'foreground');
  assert.equal(record.recoveryUsed,true);
  assert.equal(record.sessionId,peer.sessionId);
  assert.equal(record.process?.pid,process.pid);
  const restart=new Takeovers(store,f.probe);
  for(const state of ['alive','unknown'] as const){
    f.window(state);
    assert.equal(await restart.returned(peer.id,leaseId,'ended'),false);
    runtime.poll();
    await new Promise(resolve=>setImmediate(resolve));
    assert.equal(f.actions.filter(a=>a==='open').length,1);
  }
  f.window('dead');
  assert.equal(await restart.returned(peer.id,leaseId),true);
  assert.ok(!store.bindings.current(peer.id));
  runtime.poll();
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(f.actions.filter(a=>a==='open').length,2);
});

test('Gemini 上一个进程活跃、状态未知或核验期间换代时拒绝交接，启动失败归还租约',async t=>{
  const f=await setup(t),{peer,scope,records,takeovers}=f;
  for(const state of ['alive','unknown'] as const){
    f.previous(state);
    await assert.rejects(f.open(),{code:'agy_previous_unresolved'});
    assert.equal(records.get(scope)?.phase,'ready');
    assert.ok(!takeovers.get(peer.id));
  }
  f.previous('dead');
  const lease=await f.open();
  assert.equal(await takeovers.returned(peer.id,lease.leaseId,'not_started'),false);
  assert.equal(await takeovers.returned(peer.id,lease.leaseId,{controller:f.controller,outcome:'not_started'}),true);
  assert.ok(!takeovers.get(peer.id));
  f.adapter.previousProcessState=async()=>{
    records.set({...records.get(scope)!,generation:'replaced',phase:'ready'});
    return 'dead';
  };
  await assert.rejects(f.open(),{code:'session_changed'});
  assert.ok(!takeovers.get(peer.id));
  assert.equal(records.get(scope)?.generation,'replaced');
  assert.equal(records.get(scope)?.phase,'ready');
  await assert.rejects(openAgyWindow(peer,f.controller,false,f,async()=>{throw new BridgeError('agy_plugin_disabled','已停用');}),{code:'agy_plugin_disabled'});
  assert.ok(!takeovers.get(peer.id));
});

test('启动器在放行前消失不会打开窗口，旧版未登记窗口不能靠会话参数认领',async t=>{
  const f=await setup(t),{peer,store,controller}=f,{leaseId}=await f.open();
  const restart=new Takeovers(store,f.probe,async()=>assert.fail('不查询其他 Gemini 窗口'));
  await assert.rejects(restart.registration(f.input),{code:'foreground_active'});
  await assert.rejects(restart.claimAgy(peer.id,leaseId,controller),{code:'foreground_active'});
  f.window('unknown');
  assert.equal(await restart.returned(peer.id,leaseId),false);
  f.window('dead');
  assert.equal(await restart.returned(peer.id,leaseId),true);
  const legacy=restart.begin(peer,undefined,undefined,controller,undefined,undefined,{ready:true,configHome:f.home});
  assert.equal(await restart.returned(peer.id,legacy.id),false);
  assert.equal(restart.get(peer.id)?.foreground,undefined);
  assert.equal(await restart.returned(peer.id,legacy.id,'not_started'),false);
  assert.equal(restart.get(peer.id)?.id,legacy.id);
});

test('自定义 Gemini 启动器共享终端组时在后台交接前提示直接运行',{skip:process.platform==='win32'},async t=>{
  const f=await setup(t);
  f.config.agyCommand=[process.execPath,'wrapper'];
  const child=spawn(process.execPath,['-e','process.stdin.resume()'],{stdio:['pipe','ignore','ignore']});
  const closed=once(child,'close');
  t.after(async()=>{child.stdin.end();await closed;});
  await once(child,'spawn');
  const identity=await processIdentity(child.pid!);
  await assert.rejects(openAgyWindow(f.peer,{pid:identity.pid,procStart:identity.startedAt},true,f,async()=>assert.fail()),
    {code:'user_terminal_required',message:new RegExp('nxbridge open agy --member '+f.peer.id+' --interrupt')});
  assert.deepEqual(f.actions,[]);
  assert.equal(f.takeovers.get(f.peer.id),undefined);
});

test('Gemini 启动门核验父链后才执行，重启后只核验原窗口',async t=>{
  const f=await setup(t),{peer,store,home}=f,{leaseId}=await f.open();
  const restart=()=>new Takeovers(store,undefined,async()=>assert.fail('不查询其他进程'),undefined,undefined,undefined,home);
  const out=path.join(home,'启动 验证.json');
  const run=(id:string,claim:Parameters<typeof gatedAgyWindow>[6])=>gatedAgyWindow(process.execPath,
    ['-e',"require('node:fs').writeFileSync(process.argv[1],JSON.stringify([process.pid,process.argv[2]]))",out,'空 格$&'],
    home,process.env,home,id,claim);
  await assert.rejects(run(randomUUID(),async()=>{throw Error('拒绝登记');}),/拒绝登记/);
  let gate=0;
  assert.equal(await run(leaseId,async(identity,job)=>{
    gate=identity.pid;
    assert.equal(existsSync(out),false);
    await restart().claimAgy(peer.id,leaseId,identity,job);
    await assert.rejects(restart().registration(f.input),{code:'foreground_active'});
    assert.equal(await restart().returned(peer.id,leaseId,'ended'),false);
  }),0);
  const [pid,arg]=JSON.parse(readFileSync(out,'utf8'));
  if(process.platform!=='win32')assert.equal(pid,gate);
  assert.equal(arg,'空 格$&');
  const end=Date.now()+7000;
  while(!await restart().returned(peer.id,leaseId)){assert.ok(Date.now()<end);await delay(50);}
  assert.equal(restart().get(peer.id),undefined);
});

test('Windows 包装器退出后仍等待原 Job 内未登记的窗口自然结束',{skip:process.platform!=='win32'},async t=>{
  const f=await setup(t),{peer,store,home}=f,{leaseId}=await f.open();
  const restart=()=>new Takeovers(store,undefined,undefined,undefined,undefined,undefined,home);
  const done=path.join(home,'窗口已退出');
  const native="setTimeout(()=>require('node:fs').writeFileSync(process.argv[1],'done'),1800)";
  const wrapper="require('node:child_process').spawn(process.execPath,['-e',process.argv[1],process.argv[2]],{detached:true,windowsHide:true,stdio:'ignore'}).unref()";
  assert.equal(await gatedAgyWindow(process.execPath,['-e',wrapper,native,done],home,process.env,home,leaseId,
    (foreground,job)=>restart().claimAgy(peer.id,leaseId,foreground,job)),0);
  assert.equal(await restart().returned(peer.id,leaseId,'ended'),false);
  const end=Date.now()+8000;
  while(!await restart().returned(peer.id,leaseId)){assert.ok(Date.now()<end);await delay(50);}
  assert.ok(existsSync(done));
});

test('原生窗口未载入会话就退出时保留后台归属，永久转交只接受核验过的同一窗口',async t=>{
  const f=await setup(t),{peer,store,takeovers,controller}=f;
  const release=()=>openAgyWindow(peer,controller,false,{...f,release:true},async()=>{});
  const aborted=await release();
  claimDirectWindow(store,takeovers,takeovers.get(peer.id)!,controller);
  assert.equal(store.peer(peer.id).owner,'nxbridge');
  f.window('dead');
  assert.equal(await takeovers.returned(peer.id,aborted.leaseId,'ended'),true);
  assert.equal(store.peer(peer.id).owner,'nxbridge');
  f.window('alive');
  const next=await release();
  claimDirectWindow(store,takeovers,takeovers.get(peer.id)!,controller);
  await assert.rejects(takeovers.registration({...f.input,cwd:path.join(peer.cwd,'wrong')}),{code:'foreground_active'});
  const user=await takeovers.registration(f.input);
  assert.equal(user?.owner,'user');
  assert.equal(takeovers.get(peer.id),undefined);
  await takeovers.claimAgy(peer.id,next.leaseId,controller);
  assert.ok(hostingRecord(store,peer)?.released);
});

test('Gemini 巡检等待原会话证据，显式托管和意外错误仍报告失败',async t=>{
  const f=await setup(t),{peer,scope,records,store,transfers}=f;
  const user=store.updatePeer(peer.id,{owner:'user'}),original=records.get(scope)!;
  writeHosting(store,user,{background:true});
  records.set({...original,sessionId:randomUUID()});
  assert.equal(await transfers.reconcileOwned(user),false);
  assert.equal(hostingRecord(store,user)?.reason,'agy_session_unverified');
  await assert.rejects(transfers.adopt(user),{code:'agy_session_unverified'});
  records.set(original);
  f.adapter.previousProcessState=async()=>{records.set({...original,generation:randomUUID()});return 'dead';};
  assert.equal(await transfers.reconcileOwned(user),false);
  assert.equal(store.peer(peer.id).owner,'user');
  assert.equal(hostingRecord(store,user)?.reason,'session_changed');
  f.adapter.previousProcessState=async()=>{throw Error('意外异常');};
  await assert.rejects(transfers.reconcileOwned(user),/意外异常/);
  f.adapter.previousProcessState=async()=>'dead';
  assert.equal(await transfers.reconcileOwned(user),true);
  assert.equal(hostingRecord(store,user)?.reason,undefined);
});

for(const event of ['暂停房间','暂停成员','停用','离房'] as const)test('转交核验期间'+event+'使旧请求失效，保留关窗核验',async t=>{
  const f=await setup(t),{peer,room,store,takeovers,transfers}=f;
  await f.open();
  const lease=takeovers.get(peer.id)!;
  claimDirectWindow(store,takeovers,lease,f.controller);
  const revoke=()=>{
    if(event==='暂停房间'){
      store.rooms.setPaused(room.id,true);store.rooms.setPaused(room.id,false);
    }else if(event==='暂停成员'){
      store.updatePeer(peer.id,{state:'paused'});store.updatePeer(peer.id,{state:'ready'});
    }else if(event==='停用'){
      store.updatePeer(peer.id,{enabled:false});store.updatePeer(peer.id,{enabled:true});
    }else store.rooms.leave(room.id,peer.id);
  };
  t.mock.method(transfers as any,'observe',async()=>{revoke();return{verdict:'active'};});
  await assert.rejects(transfers.release(store.peer(peer.id)),{code:'session_changed'});
  assert.equal(takeovers.get(peer.id)?.id,lease.id);
  assert.equal(takeovers.get(peer.id)?.agy?.release,undefined);
  assert.equal(takeovers.wait(peer.id)?.token,undefined);
  assert.equal(store.peer(peer.id).owner,'nxbridge');
});

for(const event of ['暂停房间','暂停成员','停用成员'] as const)test(event+'时不预约 Gemini 永久转交，恢复后没有旧请求',async t=>{
  const f=await setup(t),{peer,store,takeovers,room}=f;
  const change=(blocked:boolean)=>{
    if(event==='暂停房间')store.rooms.setPaused(room.id,blocked);
    else if(event==='暂停成员')store.updatePeer(peer.id,{state:blocked?'paused':'ready'});
    else store.updatePeer(peer.id,{enabled:!blocked});
  };
  change(true);
  await assert.rejects(openAgyWindow(peer,f.controller,false,{...f,release:true},async()=>{}),
    {code:event==='停用成员'?'member_disabled':'session_changed'});
  assert.deepEqual(f.actions,[]);
  assert.equal(takeovers.get(peer.id),undefined);
  change(false);
  await assert.rejects(openAgyWindow(peer,f.controller,false,{...f,release:true},async()=>{
    change(true);change(false);
  }),{code:'session_changed'});
  assert.equal(takeovers.get(peer.id),undefined);
  await f.open();
  claimDirectWindow(store,takeovers,takeovers.get(peer.id)!,f.controller);
  assert.equal((await takeovers.registration(f.input))?.owner,'nxbridge');
});

test('Gemini 转交核验中通过窗口配置关闭再开启，旧请求失效，新请求独立核验',async t=>{
  const f=await setup(t),{broker,store,peer,sender}=f;
  const {transfers,takeovers}=broker as unknown as {transfers:SessionTransfers;takeovers:Takeovers};
  t.mock.method(broker,'pump',async()=>{});
  writeFileSync(path.join(f.home,'config.toml'),'[hosts.agy]\nbinary='+JSON.stringify(process.execPath)+'\n','utf8');
  const toggle=(enabled:boolean)=>broker.configuration.human({
    host:sender.host,sessionId:sender.sessionId!,memberId:sender.id,window:'配置窗口',
  },['set','hosts.agy.enabled',String(enabled)]);
  await assert.rejects(openAgyWindow(peer,f.controller,false,{...f,release:true},async()=>{
    toggle(false);toggle(true);
  }),{code:'session_changed'});
  assert.equal(takeovers.get(peer.id),undefined);
  assert.deepEqual(f.actions,[]);
  await f.open();
  claimDirectWindow(store,takeovers,takeovers.get(peer.id)!,f.controller);
  let resume!:()=>void;
  const waiting=new Promise<void>(resolve=>resume=resolve);
  const observed=t.mock.method(transfers as any,'observe',async()=>{await waiting;return{verdict:'active'};});
  const old=transfers.release(store.peer(peer.id));
  assert.equal(observed.mock.callCount(),1);
  toggle(false);toggle(true);
  const fresh=transfers.release(store.peer(peer.id));
  resume();
  await assert.rejects(old,{code:'session_changed'});
  assert.equal((await fresh as {status:string}).status,'held');
  assert.equal(observed.mock.callCount(),2);
  assert.equal(takeovers.get(peer.id)?.agy?.release,true);
  assert.equal((await takeovers.registration(f.input))?.owner,'user');
});

test('配置轮询在 Gemini 登记期间应用旧开关，配置报错和重载都不能复活转交',async t=>{
  const f=await setup(t),{broker,store,peer,home,controller}=f;
  const {takeovers}=broker as unknown as {takeovers:Takeovers};
  t.mock.method(broker,'pump',async()=>{});
  const file=path.join(home,'config.toml');
  const enable=async()=>{
    writeFileSync(file,'[hosts.agy]\nrooms=false\nenabled=true\n','utf8');
    await broker.dispatch('reload',{});
    assert.equal(hostEnabled(broker.config,'agy'),true);
  };
  await openAgyWindow(peer,controller,false,{...f,release:true},async()=>{});
  const lease=takeovers.get(peer.id)!;
  claimDirectWindow(store,takeovers,lease,controller);
  store.setSetting('takeover:'+peer.id,{...takeovers.get(peer.id),wait:{since:0,reason:'missing',token:randomUUID()}});
  await enable();
  assert.equal(takeovers.get(peer.id)?.agy?.release,true,'统一开关优先');
  t.mock.method(takeovers as any,'ancestors',async()=>{
    writeFileSync(file,'[hosts.agy]\nrooms=false\n[hosts.codex]\nargs="格式有误"\n','utf8');
    (broker as unknown as {reloadConfiguration():void}).reloadConfiguration();
    assert.equal(hostEnabled(broker.config,'agy'),false);
    assert.equal(takeovers.get(peer.id)?.wait,undefined);
    assert.equal(takeovers.get(peer.id)?.agy?.release,undefined);
    await enable();
    return[{pid:controller.pid,startedAt:controller.procStart,parentPid:1,name:'agy'}];
  });
  assert.equal((await takeovers.registration(f.input))?.owner,'nxbridge');
  assert.equal(takeovers.get(peer.id)?.id,lease.id);
  assert.equal(takeovers.get(peer.id)?.agy?.bindingEpoch,store.bindings.current(peer.id)?.epoch);
  assert.ok(!hostingRecord(store,peer)?.released);
});

test('旧版在房间已暂停时预约了转交，原生登记仍能完成且恢复后不转交',async t=>{
  const f=await setup(t),{room,store,peer,takeovers}=f;
  await f.open();
  claimDirectWindow(store,takeovers,takeovers.get(peer.id)!,f.controller);
  store.rooms.setPaused(room.id,true);
  const lease=takeovers.get(peer.id)!;
  store.setSetting('takeover:'+peer.id,{...lease,agy:{...lease.agy,release:true}});
  assert.equal((await takeovers.registration(f.input))?.owner,'nxbridge');
  assert.equal(takeovers.get(peer.id)?.agy?.release,undefined);
  store.rooms.setPaused(room.id,false);
  assert.equal((await takeovers.registration(f.input))?.owner,'nxbridge');
  assert.equal(takeovers.get(peer.id)?.id,lease.id);
});

test('取消待登记的永久转交时同步撤下原提示，恢复后仍只临时接管',async t=>{
  const f=await setup(t),{peer,store,takeovers}=f;
  await f.open();
  const lease=takeovers.get(peer.id)!;
  claimDirectWindow(store,takeovers,lease,f.controller);
  const current=takeovers.get(peer.id)!;
  store.setSetting('takeover:'+peer.id,{...current,agy:{...current.agy,release:true},wait:{since:0,reason:'missing',token:randomUUID()}});
  store.updatePeer(peer.id,{enabled:false});
  assert.equal(takeovers.get(peer.id)?.wait,undefined);
  store.updatePeer(peer.id,{enabled:true});
  assert.equal((await takeovers.registration(f.input))?.owner,'nxbridge');
  assert.equal(takeovers.get(peer.id)?.id,lease.id);
});

test('永久释放后关闭 Gemini 窗口不恢复后台，重新托管等待同一代次退出',async t=>{
  const f=await setup(t),{peer,scope,takeovers,store,transfers}=f,{leaseId}=await f.open();
  store.setSetting('takeoverResumed:'+peer.id,{leaseId:randomUUID(),sessionId:peer.sessionId,configHome:f.home});
  t.mock.method(transfers as any,'observe',async()=>({verdict:'active',native:f.controller,backendDead:true}));
  claimDirectWindow(store,takeovers,takeovers.get(peer.id)!,f.controller);
  const current=(await takeovers.registration(f.input))!;
  f.records.foreground(scope,current,store.endpoint(peer.id)!);
  const visible=uncertain(f,store.endpoint(peer.id)!.epoch);
  await transfers.release(current);
  assert.equal(takeovers.get(peer.id),undefined);
  assert.equal(store.peer(peer.id).owner,'user');
  assert.equal(store.setting('takeoverResumed:'+peer.id),undefined);
  f.window('dead');
  assert.equal(await takeovers.returned(peer.id,leaseId),true);
  assert.ok(hostingRecord(store,peer)?.released);
  assert.equal(await transfers.reconcileOwned(store.peer(peer.id)),false);
  f.previous('alive');
  await transfers.adopt(store.peer(peer.id));
  assert.equal(store.peer(peer.id).owner,'user');
  f.previous('unknown');
  assert.equal(await transfers.reconcileOwned(store.peer(peer.id)),false);
  assert.equal(visible(),true);
  f.previous('dead');
  assert.equal(await transfers.reconcileOwned(store.peer(peer.id)),true);
  assert.equal(store.peer(peer.id).owner,'nxbridge');
  assert.equal(store.peer(peer.id).sessionId,peer.sessionId);
  assert.equal(visible(),false);
  assert.deepEqual(hostingArguments(['gemini','--member',peer.id]),{host:'agy',peer_id:peer.id});
});

test('原生前台记录支持同进程换会话，离房后只允许恢复已确认退出的原会话',async t=>{
  const f=await setup(t),{peer,scope,records,store,room,home,config}=f;
  records.set({...records.get(scope)!,phase:'closed'});
  const window=store.adopt(peer.id,f.input),endpoint=store.endpoint(peer.id)!;
  records.foreground(scope,window,endpoint);
  const rotated=store.updatePeer(peer.id,{sessionId:randomUUID(),owner:'user'});
  const current=records.foreground(scope,rotated,{...endpoint,epoch:randomUUID()});
  assert.equal(current.recoveryUsed,undefined);
  store.rooms.leave(room.id,peer.id,room.revision);
  const origin=store.peers().find(value=>value.host==='claude')!;
  const hosts=new RoomFormationHosts({store,home,config,profiles:new PartnerProfiles(store,home,config),agy:f.adapter,
    activateAgy:()=>{},prepareMember:async()=>{},launchHeld:()=>false,wake:()=>{}});
  const input={peer:origin,policy:hosts.policies(origin).find(policy=>policy.host==='agy')!,attachable:[],
    previous:[{peer:rotated,membership:f.membership}]};
  for(const state of ['alive','unknown'] as const){
    f.previous(state);
    assert.deepEqual((await hosts.observe(input)).candidates,[]);
  }
  f.previous('dead');
  const candidate=(await hosts.observe(input)).candidates[0]!;
  assert.equal(candidate.kind,'restore');
  assert.equal(candidate.ownership?.generation,current.generation);
  const member=store.rooms.join(room.id,rotated.id);
  hosts.reserve({kind:'restore',peer:rotated,member,roomId:room.id,planId:'restore',ownership:candidate.ownership,
    origin:{host:origin.host,memberId:origin.id,sessionId:origin.sessionId!,callId:'restore'}});
  assert.equal(store.peer(peer.id).owner,'nxbridge');
  assert.ok(!store.bindings.current(peer.id));
});
