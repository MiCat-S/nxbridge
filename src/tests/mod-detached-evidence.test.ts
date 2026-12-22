import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {appendFileSync,mkdirSync,realpathSync,unlinkSync,writeFileSync} from 'node:fs';
import path from 'node:path';
import test,{type TestContext} from 'node:test';
import {DetachedModControl} from '../broker/recovery/mod-detached.js';
import {observeDetachedMod,type DetachedModProbes,type DetachedModSubject} from '../broker/recovery/mod-detached-evidence.js';
import {recordManagedAdoption,type Takeover} from '../broker/recovery/takeover.js';
import {DEFAULT_CONFIG} from '../config/defaults.js';
import {ClaudeAdapter,type ClaudeReleaseGeneration} from '../hosts/claude/adapter.js';
import {claudeChildFile,type ClaudeChildRecord} from '../hosts/claude/claude-child.js';
import type {OwnedModRefresh} from '../integration/mod/owned-mod-refresh.js';
import {saveNativeOwnership,type NativeOwnership} from '../process/owned-native.js';
import {currentLinuxBootId,processRegistryDirectory,type OwnedProcessRecord} from '../process/owned-processes.js';
import {generationFormat} from '../process/process.js';
import type {WindowScope} from '../process/window-scope.js';
import {atomicJson} from '../shared/files.js';
import {Store} from '../storage/store.js';
import {differentGeneration} from './support/process-generation.js';
import {registration} from './support/registration.js';
import {temporary} from './support/temporary.js';

const identity=(pid:number)=>({pid,startedAt:differentGeneration(process.platform==='darwin'?'Thu Dec 17 00:00:00 2026':'1000',pid),
  generationFormat,parentPid:1,name:'claude'});
const source=51001,next=51002,windowPid=51003,worker=51004,wrapper=51005;
function setup(t:TestContext){
  const home=realpathSync.native(temporary(t)),store=new Store(':memory:');
  t.after(()=>store.close());
  const sessionId=randomUUID(),launchId=randomUUID(),handle='abcdef98',bootId=currentLinuxBootId();
  const file=path.join(home,'projects','测试',sessionId+'.jsonl');
  mkdirSync(path.dirname(file),{recursive:true});mkdirSync(path.join(home,'sessions'));
  writeFileSync(file,JSON.stringify({type:'user',sessionId})+'\n');
  const input=(pid:number,user=false)=>registration('claude',sessionId,{state:'ready',endpoint:{
    pid,procStart:identity(pid).startedAt,generationFormat,mode:'claude-inbox',configHome:home,address:'inbox-'+pid,epoch:randomUUID(),
    nativeSession:{interactive:user,transcriptPath:file},managedSessionId:user?undefined:sessionId}});
  const {id}=store.register(input(source));
  store.updatePeer(id,{owner:'nxbridge',state:'ready'});
  store.pair(id,store.register(registration('codex',randomUUID())).id);
  const member=store.cooperationFor(id)!,ep=store.endpoint(id)!;
  const refresh:OwnedModRefresh={sessionId,roomId:member.id,membershipId:member.membershipId,
    targetRevision:'新版',scope:'原重启',at:1,startedAt:1,committed:true,detached:true,phase:'stopping',
    source:{epoch:ep.epoch,bindingEpoch:ep.bindingEpoch,pid:source,procStart:ep.procStart!,generationFormat},
    affinity:{configHome:home},stopActuator:{kind:'native',launchId,handle}};
  const launch:DetachedModSubject={kind:'launch',refresh:{...refresh,phase:'launching',launchPendingSince:2,nativeLaunchId:randomUUID()}};
  const stop:DetachedModSubject={kind:'stop',refresh};
  const states=new Map<number,'alive'|'dead'|'unknown'>();
  const scope:WindowScope={domain:'linux',machine:'a'.repeat(64),bootId:randomUUID()};
  const deps:DetachedModProbes={scope:async()=>scope,probe:async rows=>rows.map(p=>states.get(p.pid)??'unknown'),
    verify:async(_lease,_host,row)=>row};
  const observe=(subject=stop,overrides:DetachedModProbes={})=>
    observeDetachedMod({store,home},store.peer(id),subject,{...deps,...overrides});
  const sessionFile=(pid:number)=>path.join(home,'sessions',pid+'.json');
  const session=(pid:number,patch:object={})=>atomicJson(sessionFile(pid),{
    pid,procStart:identity(pid).startedAt,sessionId,status:'idle',kind:'bg',unwatched:true,...patch});
  const native=(pid:number,patch:Partial<NativeOwnership>={})=>{
    const proof:NativeOwnership={version:1,id:launchId,peerId:id,sessionId,configHome:home,home,createdAt:1,bootId,phase:'bound',
      handle,native:identity(pid),...patch};
    saveNativeOwnership(proof);return proof;
  };
  const registry=(pid:number,role:OwnedProcessRecord['role'],patch:Partial<OwnedProcessRecord>={})=>{
    const directory=processRegistryDirectory(home);mkdirSync(directory,{recursive:true});
    const record:OwnedProcessRecord={version:1,id:randomUUID(),home,role,identity:identity(pid),peerId:id,sessionId,configHome:home,
      bootId,createdAt:1,proof:{kind:'spawn'},...patch};
    atomicJson(path.join(directory,record.id+'.json'),record);
  };
  const adopt=(pid:number,user:boolean,lease=true)=>{
    store.deactivate(id);store.bindings.save({...store.bindings.current(id)!,active:false});
    store.updatePeer(id,{owner:user?'user':'nxbridge',state:'offline'});
    const request=input(pid,user),peer=store.adopt(id,request);
    if(user&&lease)recordManagedAdoption(store,peer,request);
    session(pid,user?{kind:'cli',unwatched:false}:{});
    states.set(pid,'alive');
  };
  return{store,id,home,sessionId,scope,refresh,launch,stop,states,native,registry,session,sessionFile,observe,adopt,file};
}

test('原进程死亡只结算停止，启动须同次提交的后继代次或同机重启',async t=>{
  const f=setup(t),{states,launch,observe,scope}=f;
  assert.equal((await observe()).live,'unknown');
  states.set(source,'dead');
  assert.equal((await observe()).exit,'dead');
  assert.equal((await observe({...f.stop,refresh:{...f.refresh,source:{...f.refresh.source,procStart:'损坏'}}})).exit,undefined);
  assert.equal((await observe(launch)).exit,undefined);
  assert.equal((await observe({...launch,kind:'stop'})).exit,undefined);
  states.set(next,'dead');
  f.native(next);
  assert.equal((await observe(launch)).exit,undefined);
  f.native(source,{id:launch.refresh.nativeLaunchId});
  assert.equal((await observe(launch)).exit,undefined);
  f.native(next,{id:launch.refresh.nativeLaunchId});
  assert.equal((await observe(launch)).exit,'dead');
  const remote={...launch,scope:{...scope,machine:'b'.repeat(64)}};
  const unknown=await observe(remote,{probe:async()=>assert.fail('不能把原机器的 PID 送到本机查询')});
  assert.equal(unknown.exit,undefined);assert.equal(unknown.live,'unknown');
  const reboot=await observe({...launch,scope:{...scope,bootId:randomUUID()}});
  assert.equal(reboot.exit,'reboot');assert.equal(reboot.owned,undefined);
});

test('原生后台只有精确执行器、未交还且无人接入才给出归属，晚到的其他后台会使旧证明失效',async t=>{
  const f=setup(t);f.states.set(source,'alive');f.session(source);
  const proof=f.native(source),sample=await f.observe();
  assert.equal(sample.owned?.kind,'native');assert.equal(sample.live,'owned');assert.ok(sample.current());
  f.session(source,{unwatched:false});assert.equal(sample.current(),false);
  assert.equal((await f.observe()).live,'other');f.session(source);
  for(const patch of [{releasedToUser:true},{id:randomUUID()},{handle:'bbbbbbbb'},{sessionId:randomUUID()}]){
    f.native(source,patch);assert.equal((await f.observe()).owned,undefined);
  }
  saveNativeOwnership(proof);const original=await f.observe();
  f.registry(next,'claude-native',{handle:'aaaaaaaa',proof:{kind:'native-session',launchId:randomUUID()}});
  f.states.set(next,'alive');assert.equal(original.current(),false);
  assert.equal((await f.observe()).live,'other');
});

test('回执只供核验，必须是同一启动、主管和空闲代次，不能授权停止或充当后继',async t=>{
  const f=setup(t),proof=f.native(source),supervisor=identity(worker);
  f.session(source);f.states.set(source,'alive');
  const receipt={launchId:proof.id,sessionId:f.sessionId,handle:proof.handle!,bootId:proof.bootId,
    configHome:f.home,native:identity(source),supervisor};
  const original=f.native(source,{stopReceipt:receipt,supervisor});
  const sample=await f.observe();
  assert.equal(sample.owned,undefined);assert.equal(sample.live,'other');
  assert.equal(sample.receipt&&sample.receipt!=='unverified'&&sample.receipt.proof.id,proof.id);
  for(const change of [{supervisor:identity(wrapper)},{launchId:randomUUID()},{handle:'bbbbbbbb'},{native:identity(next)},
    {sessionId:randomUUID()},{configHome:path.join(f.home,'另一目录')},{bootId:randomUUID()}]){
    f.native(source,{supervisor,stopReceipt:{...receipt,...change}});
    const stale=await f.observe();
    assert.equal(stale.receipt,'unverified');assert.equal(stale.owned,undefined);
  }
  saveNativeOwnership(original);
  f.session(source,{status:'busy'});assert.equal((await f.observe()).receipt,'unverified');
  f.session(source,{unwatched:false});assert.equal((await f.observe()).receipt,'unverified');
  f.session(source);f.states.set(source,'dead');assert.equal((await f.observe()).exit,'dead');
});

test('已回执后台仅为人工步骤只读核对官方清单，旧句柄、其他管理器与忙碌目标不签发命令',async t=>{
  const f=setup(t),peer=f.store.peer(f.id),proof=f.native(source),adapter=new ClaudeAdapter(DEFAULT_CONFIG,f.home);
  t.after(()=>adapter.close());
  const supervisor={...identity(worker),procStart:identity(worker).startedAt};
  const receipt={launchId:proof.id,sessionId:f.sessionId,handle:proof.handle!,bootId:proof.bootId,
    configHome:f.home,native:identity(source),supervisor};
  f.native(source,{supervisor,stopReceipt:receipt});
  const expected={...receipt,peerId:f.id,kind:'native' as const};
  atomicJson(path.join(f.home,'daemon.status.json'),{supervisorPid:worker,supervisorProcStart:supervisor.procStart});
  const agent={kind:'background',sessionId:f.sessionId,id:proof.handle!,pid:source,status:'idle'};
  const inventory={agents:[agent],supervisor};
  t.mock.method(adapter as unknown as {retirementInventory:()=>Promise<unknown>},'retirementInventory',async()=>inventory);
  t.mock.method(adapter as unknown as {releaseOwned:()=>Promise<void>},'releaseOwned',async()=>assert.fail('不得走释放入口'));
  const inspect=()=>adapter.detachedStopHandle(peer,expected,()=>{});
  assert.equal(await inspect(),proof.handle);
  await assert.rejects(adapter.stopDetachedBackground(peer,expected,async()=>assert.fail(),()=>{}),{code:'process_record_changed'});
  for(const change of [{pid:next},{id:'bbbbbbbb'},{sessionId:randomUUID()},{status:'busy'}]){
    inventory.agents=[{...agent,...change}];
    await assert.rejects(inspect(),{code:'claude_native_retirement_waiting'});
  }
  inventory.agents=[agent,agent];await assert.rejects(inspect(),{code:'claude_native_retirement_waiting'});
  inventory.agents=[];assert.equal(await inspect(),undefined);
  inventory.agents=[agent];inventory.supervisor={...supervisor,pid:wrapper};
  await assert.rejects(inspect(),{code:'claude_native_retirement_waiting'});
});

test('同次原生启动的 PTY 仍存活时不能只凭原生进程死亡自动结算',async t=>{
  const f=setup(t),proof=f.native(source);
  f.registry(wrapper,'claude-native',{handle:proof.handle,proof:{kind:'native-session',launchId:proof.id}});
  f.states.set(source,'dead');f.states.set(wrapper,'alive');
  assert.equal((await f.observe()).exit,undefined);
  f.states.set(wrapper,'dead');assert.equal((await f.observe()).exit,'dead');
});

test('worker、包装器和原生子进程分别核实，启动未登记子进程或换执行器时不能沿用旧证明',async t=>{
  const f=setup(t),launchId=randomUUID();
  const child:ClaudeChildRecord={version:1,peerId:f.id,sessionId:f.sessionId,cwd:f.home,configHome:f.home,address:'worker',
    launchId,bootId:currentLinuxBootId(),worker:identity(worker),wrapper:identity(wrapper),native:identity(source),
    phase:'active',hasSession:true,updatedAt:1};
  const save=(patch:Partial<ClaudeChildRecord>={})=>atomicJson(claudeChildFile(f.home,f.id),{...child,...patch});
  mkdirSync(path.join(f.home,'run'));save();
  f.refresh.stopActuator={kind:'child',launchId,worker:identity(worker)};
  for(const pid of [source,worker,wrapper])f.states.set(pid,'alive');
  f.session(source,{kind:'sdk'});
  const before=await f.observe();assert.equal(before.owned?.kind,'child');
  save({worker:identity(51008)});assert.equal(before.current(),false);assert.equal((await f.observe()).owned,undefined);
  save();f.states.set(source,'dead');assert.equal((await f.observe()).exit,undefined);
  f.states.set(worker,'dead');assert.equal((await f.observe()).exit,undefined);
  f.states.set(wrapper,'dead');assert.equal((await f.observe()).exit,'dead');
  const claimed=randomUUID();
  const launch:DetachedModSubject={kind:'launch',refresh:{...f.launch.refresh,nativeLaunchId:undefined,workerLaunchId:claimed}};
  save({launchId:claimed,native:undefined,phase:'starting'});
  assert.equal((await f.observe(launch)).exit,undefined);
  save({launchId:claimed,native:identity(next)});f.states.set(next,'dead');
  assert.equal((await f.observe(launch)).exit,'dead');
  const entry=path.join(f.home,'wrapper.mjs');
  launch.refresh.affinity={configHome:f.home,executable:process.execPath};
  save({launchId:claimed,native:identity(next),executable:entry});
  assert.equal((await f.observe(launch)).exit,undefined,'旧账本无本次入口，不能把任意脚本等同于解释器');
  launch.refresh.workerExecutable=entry;
  assert.equal((await f.observe(launch)).exit,'dead');
  launch.refresh.affinity.profileId='原模板';
  assert.equal((await f.observe(launch)).exit,undefined,'旧预约仍要求原模板');
  launch.refresh.workerProfile=null;
  assert.equal((await f.observe(launch)).exit,'dead','显式配置已在启动前选定，不借用原模板');
  const profileSource={sessionId:'新窗口',kind:'captured'} as const;
  launch.refresh.workerProfile={id:'新模板',source:profileSource};
  const selected={launchId:claimed,native:identity(next),executable:entry,profileId:'新模板',profileSource};
  assert.equal((await f.observe(launch)).exit,undefined,'改选模板后不能退回无模板的启动');
  save({...selected,profileSource:{...profileSource,sessionId:'另一窗口'}});
  assert.equal((await f.observe(launch)).exit,undefined);
  save({...selected,profileId:'原模板'});assert.equal((await f.observe(launch)).exit,undefined);
  save(selected);assert.equal((await f.observe(launch)).exit,'dead');
  save({...selected,executable:process.execPath});
  assert.equal((await f.observe(launch)).exit,undefined,'提交新入口后不能再用旧映像代替它');
});

test('健康接续前台可用，独立接管优先，外窗逐代退出才清除活证据',async t=>{
  const f=setup(t);f.adopt(windowPid,true);
  const lease=f.store.setting<Takeover>('takeover:'+f.id)!;
  const sample=await f.observe(f.launch);
  assert.equal(sample.foreground,'idle');assert.equal(sample.live,'unknown');assert.ok(sample.transcript);
  f.session(windowPid,{kind:'cli',status:'busy'});assert.equal(sample.current(),false);
  assert.equal((await f.observe(f.launch)).foreground,'busy');
  for(const pid of [next,worker]){f.session(pid,{kind:'cli'});f.states.set(pid,'alive');}
  assert.equal((await f.observe(f.launch)).live,'other');
  f.states.set(next,'dead');assert.equal((await f.observe(f.launch)).live,'other');
  f.states.set(worker,'dead');assert.equal((await f.observe(f.launch)).live,'unknown');
  f.store.setSetting('takeover:'+f.id,{...lease,wait:{since:1,reason:'missing'}});
  assert.equal((await f.observe(f.launch)).foreground,'conflict');
  f.store.setSetting('takeover:'+f.id,{...lease,adopted:undefined});
  assert.equal((await f.observe(f.launch)).foreground,'conflict');
});

test('前台换绑、核验失败或另一会话的原生登记不能遮蔽活体',async t=>{
  const f=setup(t);f.adopt(windowPid,true,false);
  const accepted=await f.observe(f.launch);assert.equal(accepted.foreground,'idle');
  const failed=await f.observe(f.launch,{verify:async()=>undefined});
  assert.equal(failed.foreground,'unknown');assert.equal(failed.live,'other');
  f.session(windowPid,{sessionId:randomUUID()});
  assert.equal((await f.observe(f.launch)).foreground,'unknown');
  f.session(windowPid,{kind:'cli'});
  const stale=await f.observe(f.launch,{verify:async(_lease,_host,row)=>{
    f.store.bindings.save({...f.store.bindings.current(f.id)!,transitioning:true});return row;
  }});
  assert.equal(stale.current(),false);
});

test('确认后仍观察原历史和未知写入，盘点不完整或历史不可读时没有静默样本',async t=>{
  const f=setup(t),subject={...f.launch,releasedAt:10};
  const initial=await f.observe(subject);assert.ok(initial.transcript);
  appendFileSync(f.file,'{}\n');assert.equal(initial.current(),false);
  const after=await f.observe(subject);assert.notEqual(after.transcript?.stamp,initial.transcript.stamp);
  writeFileSync(f.sessionFile(next),'{');assert.equal(after.current(),false);
  assert.equal((await f.observe(subject)).transcript,undefined);
  f.session(next,{sessionId:randomUUID()});f.states.set(next,'alive');
  assert.ok((await f.observe(subject)).transcript);
  unlinkSync(f.file);assert.equal((await f.observe(subject)).transcript,undefined);
});

test('结算后只排除重新签发且当前正在服务的后台，迟到的原启动和早于结算的其他启动仍属活证据',async t=>{
  const f=setup(t),subject={...f.launch,releasedAt:10};
  f.adopt(next,false);f.states.set(source,'dead');
  const resumed={id:randomUUID(),handle:'addcccdf'};
  f.native(next,{...resumed,createdAt:9});
  assert.equal((await f.observe(subject)).live,'other');
  f.native(next,{...resumed,id:f.launch.refresh.nativeLaunchId,createdAt:11});
  const late=await f.observe(subject);assert.equal(late.live,'other');assert.equal(late.owned,undefined);
  f.native(next,{...resumed,createdAt:11});
  const current=await f.observe(subject);assert.equal(current.foreground,'idle');assert.equal(current.live,'unknown');
  f.store.updatePeer(f.id,{state:'busy'});assert.equal(current.current(),false);
  assert.equal((await f.observe(subject)).foreground,'busy');
  f.session(windowPid,{kind:'cli'});f.states.set(windowPid,'alive');
  assert.equal((await f.observe(subject)).live,'other');
});

test('启动未留编号且系统回拨时，只认结算后另行批准的后台，保留同一会话的多次启动',async t=>{
  const f=setup(t),first=randomUUID(),second=randomUUID();
  const subject={...f.launch,refresh:{...f.launch.refresh,nativeLaunchId:undefined},releasedAt:100,successors:[first,second]};
  f.adopt(next,false);f.states.set(source,'dead');
  for(const id of [first,second]){
    f.native(next,{id,handle:'deadbeef',createdAt:1});
    assert.equal((await f.observe(subject)).foreground,'idle');
  }
  mkdirSync(path.join(f.home,'run'));
  atomicJson(claudeChildFile(f.home,f.id),{version:1,peerId:f.id,sessionId:f.sessionId,cwd:f.home,configHome:f.home,address:'worker',
    launchId:randomUUID(),bootId:currentLinuxBootId(),worker:identity(worker),wrapper:identity(wrapper),native:identity(source),
    phase:'active',hasSession:true,updatedAt:1} satisfies ClaudeChildRecord);
  f.states.set(worker,'dead');f.states.set(wrapper,'unknown');
  assert.equal((await f.observe(subject)).live,'other');
  f.states.set(wrapper,'dead');
  assert.equal((await f.observe(subject)).foreground,'idle');
  f.native(next,{id:randomUUID(),handle:'deadbeef',createdAt:101});
  assert.equal((await f.observe(subject)).live,'other');
});

test('后继迟到时保留预约，接续核实后仅保留服务代次、尚未退出的其他代次和最新预约',async t=>{
  const f=setup(t),{store,id}=f,key='modDetached:'+id;
  f.adopt(next,false);f.states.set(source,'dead');
  store.setSetting(key,{watches:[{...f.launch,releasedAt:100,successors:[]}]});
  const control=()=>new DetachedModControl({
    store,home:f.home,enabled:()=>true,paused:()=>false,wake:()=>{},background:()=>{},stop:async()=>assert.fail(),
  },(_environment,_peer,subject)=>f.observe(subject));
  const reserve=control(),reserveId=(value:string)=>reserve.reserveSuccessor(store.peer(id),()=>value);
  const patrol=()=>control().patrol(store.peer(id));
  const ids=()=>store.setting<{watches:{successors:string[]}[]}>(key)!.watches[0]!.successors;
  const serving=randomUUID(),other=randomUUID(),latest=randomUUID();
  const attempts=[serving,other,...Array.from({length:8},()=>randomUUID()),latest];
  for(const value of attempts)reserveId(value);
  reserveId(latest);
  f.native(next,{id:serving,handle:'deadbeef',createdAt:1});
  f.states.set(next,'unknown');
  await patrol();assert.deepEqual(ids(),attempts);
  f.states.set(next,'alive');
  f.registry(wrapper,'claude-native',{handle:'dabbadee',proof:{kind:'native-session',launchId:other}});
  f.states.set(wrapper,'alive');
  assert.ok(await patrol());assert.deepEqual(ids(),[serving,other,latest]);
  f.states.set(wrapper,'unknown');await patrol();assert.deepEqual(ids(),[serving,other,latest]);
  f.states.set(wrapper,'dead');
  assert.equal(await patrol(),false);assert.deepEqual(ids(),[serving,latest]);
  const retry=randomUUID();
  reserveId(randomUUID());reserveId(retry);
  assert.equal(await patrol(),false);assert.deepEqual(ids(),[serving,retry]);
  f.states.set(next,'dead');f.adopt(windowPid,false);
  f.native(windowPid,{id:retry,handle:'abcddcba',createdAt:2});
  assert.equal(await patrol(),false);assert.deepEqual(ids(),[retry]);
});

test('worker 后继按实际接续的启动号保留，未核实 worker 存活时不能淘汰其他预约',async t=>{
  const f=setup(t),launchId=randomUUID(),subject={...f.launch,releasedAt:100,successors:[launchId,randomUUID()]};
  f.adopt(next,false);f.session(next,{kind:'sdk'});f.states.set(source,'dead');
  mkdirSync(path.join(f.home,'run'));
  atomicJson(claudeChildFile(f.home,f.id),{version:1,peerId:f.id,sessionId:f.sessionId,cwd:f.home,configHome:f.home,address:'worker',
    launchId,bootId:currentLinuxBootId(),worker:identity(worker),native:identity(next),
    phase:'active',hasSession:true,updatedAt:1} satisfies ClaudeChildRecord);
  f.registry(worker,'claude-worker',{proof:{kind:'spawn',launchId}});
  assert.equal((await f.observe(subject)).activeSuccessors,undefined);
  f.states.set(worker,'alive');
  assert.deepEqual((await f.observe(subject)).activeSuccessors,new Set([launchId]));
});

test('原生登记消失后保留已经核实的外窗，跨域未核实时继续逐代等待',async t=>{
  const f=setup(t),pids=[windowPid,next];
  const subject={...f.launch,scope:f.scope,releasedAt:5};
  for(const pid of pids){f.session(pid,{kind:'cli'});f.states.set(pid,'alive');}
  const first=await f.observe(subject);
  assert.deepEqual(first.witnesses?.map(row=>row.pid).sort(),[next,windowPid]);
  for(const pid of pids)unlinkSync(f.sessionFile(pid));
  const held={...subject,witnesses:first.witnesses};
  const remote=await f.observe(held,{scope:async()=>undefined});
  assert.equal(remote.live,'unknown');assert.deepEqual(remote.witnesses,first.witnesses);
  f.states.set(next,'dead');f.states.set(windowPid,'unknown');
  const remaining=await f.observe(held);
  assert.equal(remaining.live,'other');assert.deepEqual(remaining.witnesses?.map(row=>row.pid),[windowPid]);
  f.states.set(windowPid,'dead');
  const gone=await f.observe({...subject,witnesses:remaining.witnesses});
  assert.deepEqual(gone.witnesses,[]);assert.equal(gone.live,'unknown');
});

test('未知端点仅能触发查证，无独立原生证据不能制造外窗冲突',async t=>{
  const f=setup(t);f.adopt(windowPid,true,false);unlinkSync(f.sessionFile(windowPid));
  const subject={...f.launch,releasedAt:5};
  const unverified=await f.observe(subject);
  assert.equal(unverified.foreground,'unknown');assert.equal(unverified.live,'unknown');
  assert.deepEqual(unverified.witnesses,[]);
  f.session(windowPid,{kind:'cli'});
  assert.equal(unverified.current(),false);
  const verified=await f.observe(subject);
  assert.equal(verified.writer?.pid,windowPid);assert.equal(verified.foreground,'idle');
});

test('独立停止只把已核实的原后台交给执行器，普通释放仍拒绝用户窗口',async t=>{
  const f=setup(t),proof=f.native(source),peer=f.store.updatePeer(f.id,{owner:'user'});
  const adapter=new ClaudeAdapter(DEFAULT_CONFIG,f.home);
  t.after(()=>adapter.close());
  const expected:ClaudeReleaseGeneration={kind:'native',peerId:f.id,launchId:proof.id,sessionId:f.sessionId,
    native:identity(source),configHome:f.home,bootId:proof.bootId,handle:proof.handle!};
  let calls=0,preparations=0,claims=0;
  const agent={status:'idle',pid:source,id:proof.handle!};
  let replace=false;

  type Actuator={releaseOwned(peer:unknown,before:(agent:unknown)=>Promise<()=>void>,control:{guard():void}):Promise<void>};
  t.mock.method(adapter as unknown as Actuator,'releaseOwned',async(_peer:unknown,before:(agent:unknown)=>Promise<()=>void>,control:{guard():void})=>{
    calls++;control.guard();
    const claim=await before(agent);
    if(replace)f.native(source,{id:randomUUID()});
    control.guard();claim();
  });
  const stop=(generation:ClaudeReleaseGeneration)=>adapter.stopDetachedBackground(peer,generation,async()=>{
    preparations++;return()=>{claims++;};
  },()=>{});
  await assert.rejects(adapter.release(peer),{code:'process_owned_by_user'});
  await assert.rejects(stop({...expected,launchId:randomUUID()}),{code:'process_record_changed'});
  await assert.rejects(stop({...expected,native:{pid:source,startedAt:identity(next).startedAt}}),{code:'process_record_changed'});
  assert.equal(calls,0);
  agent.status='busy';await assert.rejects(stop(expected),{code:'process_record_changed'});assert.equal(preparations,0);
  agent.status='idle';replace=true;await assert.rejects(stop(expected),{code:'process_record_changed'});assert.equal(claims,0);
  replace=false;saveNativeOwnership(proof);await stop(expected);assert.equal(claims,1);
});

test('独立停止的 worker、包装器和原生子进程必须同时属于同一次启动',async t=>{
  const f=setup(t),peer=f.store.updatePeer(f.id,{owner:'user'}),adapter=new ClaudeAdapter(DEFAULT_CONFIG,f.home);
  t.after(()=>adapter.close());
  const generation={peerId:f.id,sessionId:f.sessionId,configHome:f.home,address:'worker',launchId:randomUUID(),
    bootId:currentLinuxBootId(),worker:identity(worker),wrapper:identity(wrapper),native:identity(source)};
  const child:ClaudeChildRecord={...generation,version:1,cwd:f.home,phase:'active',hasSession:true,updatedAt:1};
  mkdirSync(path.join(f.home,'run'));atomicJson(claudeChildFile(f.home,f.id),child);
  const expected={kind:'child' as const,...generation};
  let calls=0;
  t.mock.method(adapter as unknown as {releaseOwned:()=>Promise<void>},'releaseOwned',async()=>{calls++;});
  const stop=(g:ClaudeReleaseGeneration)=>adapter.stopDetachedBackground(peer,g,async()=>()=>{},()=>{});
  for(const key of ['worker','wrapper','native'] as const){
    await assert.rejects(stop({...expected,[key]:{...expected[key],startedAt:identity(next).startedAt}}),{code:'process_record_changed'});
  }
  assert.equal(calls,0);await stop(expected);assert.equal(calls,1);
  atomicJson(claudeChildFile(f.home,f.id),{...child,handoffId:randomUUID()});
  await assert.rejects(stop(expected),{code:'process_record_changed'});assert.equal(calls,1);
});
