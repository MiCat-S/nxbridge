import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {appendFileSync,mkdirSync,readFileSync,writeFileSync} from 'node:fs';
import path from 'node:path';
import test,{type TestContext} from 'node:test';
import {closeClaudeProcess} from '../broker/lifecycle/closed-generation.js';
import {detachedArchive} from '../broker/recovery/detached-archive.js';
import {recordManagedAdoption,type Takeovers} from '../broker/recovery/takeover.js';
import {childHandoff,claudeChild,claudeChildFile,claudeChildGeneration,claudeChildLaunchCause,claudeHandoffTarget,claudeWorkerPublication,
  recordClaudeForeground,type ClaudeChildRecord} from '../hosts/claude/claude-child.js';
import {acceptClaudeHandoff,armClaudeHandoff} from '../hosts/claude/claude-handoff.js';
import {generationFormat,type probeProcesses,type processAncestors} from '../process/process.js';
import {saveNativeOwnership,type NativeOwnership} from '../process/owned-native.js';
import {currentLinuxBootId} from '../process/owned-processes.js';
import type {Peer} from '../types.js';
import type {verifiedWindowProcess} from '../hosts/window-identity.js';
import {atomicJson} from '../shared/files.js';
import {fixture,lifecycle} from './support/broker-fixture.js';
import {overrideEnvironment} from './support/environment.js';
import {registration} from './support/registration.js';
import {claimDirectWindow} from './support/takeover-direct.js';

async function setup(t:TestContext,mode:'child'|'adopted'|'legacy',ended=false){
  t.mock.timers.enable({apis:['Date'],now:Date.now()});
  const {broker,store,c,x,claude}=fixture(t),{home}=broker;
  const {takeovers}=broker as unknown as {takeovers:Takeovers};
  const peer=store.updatePeer(c.id,{owner:'nxbridge',state:'ready'}),{id}=peer,sessionId=peer.sessionId!;
  const group=mode!=='adopted'?store.pair(id,x.id):store.rooms.create([x.id,id]);
  const backend=store.endpoint(id)!,file=path.join(home,'projects','original',sessionId+'.jsonl');
  mkdirSync(path.dirname(file),{recursive:true});
  writeFileSync(file,JSON.stringify({type:'user',sessionId})+'\n','utf8');
  const native={pid:2147483647,procStart:'1',generationFormat};
  const input=registration('claude',sessionId,{cwd:peer.cwd,state:'ready',endpoint:{
    mode:'claude-inbox',address:'接管窗口',epoch:randomUUID(),configHome:home,...native,
    nativeSession:{interactive:true,transcriptPath:file},nativeProfile:{model:'前台选择',observedAt:Date.now()},
  }});
  const system=takeovers as unknown as {probe:typeof probeProcesses;ancestors:typeof processAncestors};
  const probe:typeof probeProcesses=async rows=>rows.map(()=>'unknown');
  t.mock.method(system,'probe',probe);
  if(mode!=='adopted'){
    const controller={pid:51001,procStart:'控制器'},handoffId=randomUUID();
    const record:ClaudeChildRecord={version:1,peerId:id,sessionId,address:'原控制地址',cwd:peer.cwd,configHome:home,
      phase:'active',launchId:randomUUID(),updatedAt:Date.now(),hasSession:true,handoffProtocol:1,modelProfile:{model:'后台选择'},
      worker:{pid:3001,parentPid:1,startedAt:'worker',name:'原 worker'},
      native:{pid:backend.pid!,parentPid:3001,startedAt:backend.procStart!,name:'原生进程'}};
    mkdirSync(path.join(home,'run'),{recursive:true});
    if(mode==='legacy'){
      record.bootId=randomUUID();
      delete record.handoffProtocol;
      record.phase='user';record.handoffId=handoffId;
      record.foreground={pid:native.pid,startedAt:native.procStart};
      const lease=takeovers.beginClaude(peer,handoffId,controller,claudeChildGeneration(record));
      store.deactivate(id);
      store.adopt(id,input);
      store.setSetting('takeover:'+id,{...lease,foreground:{pid:52001,procStart:'旧包装器'},
        claude:{generation:claudeChildGeneration(record),ready:true}});
      atomicJson(claudeChildFile(home,id),record);
      if(currentLinuxBootId())assert.equal(claudeChild(home,id)?.foreground,undefined);
      t.mock.method(system,'probe',async()=>assert.fail('不可复用旧引导的 PID'));
    }else{
      atomicJson(claudeChildFile(home,id),record);
      const target=claudeHandoffTarget(record,handoffId),publication=claudeWorkerPublication(home,record);
      const lease=takeovers.beginClaude(peer,handoffId,controller,claudeChildGeneration(record),target,true);
      armClaudeHandoff(home,target,publication.guard);
      acceptClaudeHandoff(home,target,true,publication.current);
      record.phase='handoff';record.handoffId=handoffId;
      assert.ok(publication.save());
      store.transaction(()=>{
        closeClaudeProcess(store,peer,lease.membershipId,record.native!);
        takeovers.readyClaude(lease);
        store.updatePeer(id,{state:'needsHuman'});
      });
      claimDirectWindow(store,takeovers,lease,native);
      childHandoff(home,id,'user',handoffId,undefined,target);
      t.mock.method(system,'ancestors',async()=>[
        {pid:native.pid,startedAt:native.procStart,parentPid:controller.pid,name:'claude'},
      ]);
      assert.equal((await takeovers.registration(input))?.id,id);
      recordClaudeForeground(home,id,native.pid,native.procStart);
    }
  }else{
    store.deactivate(id);
    store.updatePeer(id,{owner:'user'});
    const adopted=store.adopt(id,input);
    recordManagedAdoption(store,adopted,input,backend);
  }

  const lease=takeovers.get(id)!,endpoint=store.endpoint(id)!;
  if(ended)assert.ok(store.endBoundContext(store.bindings.current(id)!,'unknown',Date.now()+1));
  const readChild=()=>claudeChild(home,id);
  const resumed=()=>store.setting<{leaseId:string;sessionId:string;membershipId:string;backend:{epoch:string}}>('takeoverResumed:'+id);
  const poll=()=>lifecycle(broker).returnTakeover(id,lease.id);
  assert.equal(await poll(),false);
  t.mock.timers.tick(3_600_000);
  assert.equal(await poll(),false);
  const token=takeovers.wait(id)?.token;assert.ok(token);
  await takeovers.confirmClosed(id,token,()=>{});
  const assertedAt=takeovers.get(id)?.assertedAt;assert.ok(assertedAt);


  const closed=t.mock.method(store.rooms,'recordClosedGeneration');
  const adopted=t.mock.method(broker.profiles,'adoptObserved'),follow=t.mock.method(broker.profiles,'foregroundReturned');
  const permissions=t.mock.method(takeovers.permissions!,'returned');
  const signals:number[]=[];
  t.mock.method(process,'kill',(pid:number,signal?:string|number)=>{if(signal!==0)signals.push(pid);return true;});
  let monotonic=1000;
  t.mock.method(performance,'now',()=>monotonic);
  const sample=async(ms=0)=>{
    monotonic+=ms;t.mock.timers.tick(ms);
    return poll();
  };
  async function almost(){
    assert.equal(await sample(),false);
    for(let i=0;i<7;i++)assert.equal(await sample(15_000),false);
    assert.equal(await sample(14_999),false);
    assert.equal(takeovers.get(id)?.assertedAt,assertedAt);
    assert.ok(!resumed());
  }
  function queue(body:string){
    const {message}=store.rooms.accept({roomId:group.id,expectedRevision:store.rooms.room(group.id)!.revision,
      senderId:x.id,callId:randomUUID(),body,addressees:[{peerId:id,replyRequired:false}]});
    return store.rooms.deliveryFor(message.id,id)!;
  }
  function noEffects(){
    assert.equal(closed.mock.callCount(),0);
    assert.ok(!store.events().some(row=>row.type==='takeover.returned'));
    assert.equal(adopted.mock.callCount(),0);
    assert.equal(follow.mock.callCount(),0);
    assert.equal(permissions.mock.callCount(),0);
    assert.deepEqual(signals,[]);
    assert.deepEqual([claude.created,claude.woken,claude.delivered,claude.released],[[],[],[],[]]);
  }
  async function resume(){
    const queued=queue('等待原成员处理');
    await almost();
    assert.equal(await sample(1),true);
    assert.ok(!takeovers.get(id));
    const marker=resumed();assert.ok(marker);
    assert.equal(marker.leaseId,lease.id);
    assert.equal(marker.sessionId,sessionId);
    assert.equal(marker.membershipId,lease.membershipId);
    if(mode!=='legacy')assert.equal(marker.backend.epoch,backend.epoch);
    assert.equal(store.peer(id).owner,'nxbridge');
    assert.equal(store.peer(id).sessionId,sessionId);
    assert.equal(store.peer(id).state,'offline');
    assert.equal(store.cooperationFor(id)?.membershipId,lease.membershipId);
    assert.equal(store.endpoint(id),undefined);
    assert.equal(store.bindings.current(id),undefined);

    assert.equal(await lifecycle(broker).returnTakeover(id,lease.id,'ended'),true);
    assert.deepEqual(resumed(),marker);
    assert.deepEqual(store.rooms.delivery(queued),queued);
    noEffects();
  }
  return{store,id,broker,claude,sessionId,file,lease,endpoint,readChild,takeovers,resumed,queue,sample,almost,resume,noEffects};
}

async function detached(t:TestContext,mode:'child'|'legacy'='child'){
  const f=await setup(t,mode),{store,id,broker,takeovers,lease}=f;
  const file=claudeChildFile(broker.home,id),raw=()=>readFileSync(file,'utf8'),before=raw();
  store.unpair(lease.pairId);
  await f.sample(3_600_000);
  const service=takeovers.detached,restore=()=>store.restorePair(lease.pairId),acquire=()=>service.acquire([id],restore);
  const refusal=await acquire().then(()=>assert.fail('未确认就恢复配对'),error=>service.explain(error));
  const token=refusal.message.match(/--lease ([a-f0-9-]+)/)?.[1];assert.ok(token,refusal.message);
  await takeovers.confirmClosed(id,token,()=>{});
  for(let i=0;i<=4;i++)await f.sample(i?30_000:0);
  assert.ok(service.ready(takeovers.get(id)!));
  assert.equal(raw(),before);
  const archive=()=>detachedArchive(store,id,lease.id);
  return{...f,service,life:lifecycle(broker),raw,before,childFile:file,archive,acquire,restore};
}

test('Claude 离房后未实际重入或外层回滚都不动交接文件，成功提交只撤下旧前台',async t=>{
  const f=await detached(t),{store,id,service,raw,before,archive,lease,takeovers,life}=f;
  const binding=store.bindings.current(id),held=takeovers.get(id);
  await service.acquire([id],()=>undefined);
  assert.equal(raw(),before);
  await assert.rejects(service.acquire([id],()=>{
    f.restore();
    assert.ok(archive()?.childCleanup);
    assert.equal(raw(),before);
    throw Error('模拟配对完成前事务失败');
  }),/模拟配对完成前事务失败/);
  assert.equal(raw(),before);
  assert.equal(archive(),undefined);
  assert.deepEqual(takeovers.get(id),held);
  assert.deepEqual(store.bindings.current(id),binding);
  assert.equal(store.endpoint(id)?.epoch,f.endpoint.epoch);
  assert.equal(store.cooperationFor(id),undefined);
  await f.acquire();
  const saved=f.readChild()!;
  assert.equal(saved.phase,'stopped');
  assert.equal(saved.foreground,undefined);
  assert.equal(saved.handoffId,undefined);
  assert.equal(claudeChildLaunchCause(saved),undefined);
  assert.deepEqual(saved.modelProfile,{model:'后台选择'});
  assert.equal(store.bindings.current(id),undefined);
  assert.equal(store.endpoint(id),undefined);
  assert.equal(takeovers.get(id),undefined);
  assert.equal(archive()?.childCleanup,undefined);
  assert.ok(archive()&&!JSON.stringify(archive()).includes(lease.handoffId!));
  assert.equal(life.retirementHeld(id),true);
  assert.equal(f.resumed(),undefined);
  f.noEffects();
});

for(const changed of [false,true])test('Claude 重入已提交但文件尚未写回，重启时'+(changed?'保留同交接号的后继':'只补写原代次'),async t=>{
  const f=await detached(t,changed?'child':'legacy'),{store,id,lease,life,raw,before,archive}=f;
  const commit=store.afterCommit.bind(store);
  const crash=t.mock.method(store,'afterCommit',(stage:string,run:()=>void)=>{
    if(stage!=='detached_claude:'+lease.id)commit(stage,run);
  });
  await f.acquire();crash.mock.restore();
  assert.equal(raw(),before);
  assert.ok(archive()?.childCleanup&&!JSON.stringify(archive()).includes(lease.handoffId!));
  assert.throws(()=>life.assertWindowAvailable(store.peer(id)),{code:'foreground_active'});
  await assert.rejects(life.prepare(store.peer(id)),{code:'foreground_active'});
  assert.equal(life.assertedSession(id,lease.handoffId),lease.sessionId);
  if(changed)atomicJson(f.childFile,{...f.readChild(),launchId:randomUUID()});
  const onRestart=raw();
  await life.reconcileMembersAtStartup(()=>undefined);
  if(changed)assert.equal(raw(),onRestart);
  else{
    assert.equal(f.readChild()?.phase,'stopped');
    assert.equal(f.readChild()?.handoffId,undefined);
  }
  assert.equal(archive()?.childCleanup,undefined);
  assert.equal(life.retirementHeld(id),true);
  f.noEffects();
});

for(const mode of ['child','adopted'] as const){
  test('原绑定收到普通结束通知后，用户声明及静默只撤销原路由 '+mode,async t=>{
    const f=await setup(t,mode,true);
    await f.resume();
    if(mode==='child')assert.deepEqual(f.readChild()?.modelProfile,{model:'后台选择'});
  });
  test('声明后临近接续时收到明确切换，旧授权作废 '+mode,async t=>{
    const f=await setup(t,mode,true);
    await f.almost();
    const binding=f.store.bindings.current(f.id)!;
    f.store.endBoundContext(binding,'switch',Date.now()+1);
    assert.equal(await f.sample(1),false);
    assert.equal(f.takeovers.wait(f.id)?.readiness,'revoked');
    assert.ok(!f.resumed());f.noEffects();
  });
}

test('旧版包装器跨引导后只认原交接与原绑定，声明和完整静默后接回后台',async t=>{
  const f=await setup(t,'legacy');
  const previous=f.takeovers.get(f.id)?.window?.previousClaudeBinding;
  assert.equal(previous?.bindingEpoch,f.endpoint.bindingEpoch);
  assert.equal(previous?.pid,f.endpoint.pid);
  await f.resume();
  assert.equal(f.readChild()?.phase,'stopped');
});

async function resumed(t:TestContext){
  const f=await setup(t,'adopted'),{id,sessionId,broker,takeovers}=f,{home}=broker;
  await f.resume();
  if(!process.env.NXBRIDGE_TEST_SCOPE||!process.env.NXBRIDGE_PROCESS_REGISTRY)
    t.after(overrideEnvironment({NXBRIDGE_PROCESS_REGISTRY:path.join(home,'registry')}));
  const launchId=randomUUID(),pid=51004,procStart='新后台',native={pid,startedAt:procStart,generationFormat};
  const input=registration('claude',sessionId,{ownedLaunch:{peerId:id,launchId},endpoint:{
    pid,procStart,mode:'claude-inbox',epoch:randomUUID(),address:'新后台收件箱',configHome:home}});
  const proof:NativeOwnership={version:1,home,peerId:id,sessionId,id:launchId,configHome:home,createdAt:Date.now(),
    phase:'bound',handle:'原生后台回执',native,bootId:currentLinuxBootId()};
  const verify=t.mock.method(takeovers as unknown as {verify:typeof verifiedWindowProcess},'verify',async()=>undefined);
  return{...f,home,input,proof,verify,register:()=>broker.dispatch('register',input) as Promise<Peer>};
}

test('静默接续后后台换代，Mod 与内嵌 MCP 都按原生证明重认；另一前台仍触发冲突',async t=>{
  const f=await resumed(t),{input,proof,store,broker,id}=f;
  saveNativeOwnership(proof);
  const mcp={...input,endpoint:{...input.endpoint,mode:'embedded',address:'',epoch:randomUUID()}};
  const registered=await broker.dispatch('mcp.register',mcp) as Peer;
  assert.equal(registered.id,id);
  assert.equal((await f.register()).owner,'nxbridge');
  assert.equal(store.endpoint(id)?.managedSessionId,input.sessionId);
  assert.equal(store.bindings.current(id)?.pid,proof.native!.pid);
  assert.equal(f.verify.mock.callCount(),0);
  assert.equal(store.peersForSession('claude',input.sessionId).length,1);
  const other={pid:51005,procStart:'其他窗口',generationFormat};
  f.verify.mock.mockImplementation(async()=>other);
  await assert.rejects(broker.dispatch('register',{...input,endpoint:{...input.endpoint,...other}}),{code:'foreground_active'});
  assert.equal(f.takeovers.get(id)?.foreign?.[0]?.pid,other.pid);
  assert.equal(store.bindings.current(id)?.pid,proof.native!.pid);
});

test('仅凭继承的启动标记、旧代次或已交给用户的记录不能重认后台',async t=>{
  const f=await resumed(t),{proof,store,id}=f;
  const reject=async()=>{
    await assert.rejects(f.register(),{code:'foreground_active'});
    assert.equal(store.endpoint(id),undefined);
    assert.equal(store.bindings.current(id),undefined);
    assert.ok(!f.takeovers.get(id));
  };
  await reject();
  for(const value of [{...proof,native:{...proof.native!,startedAt:'旧代次'}},{...proof,releasedToUser:true},
    {...proof,phase:'unproven' as const},{...proof,configHome:path.join(f.home,'另一个登录')}]){
    saveNativeOwnership(value);await reject();
  }
});

test('原生后台回执先于进程发布，核实代次后接续；核验期间新租约必须保留',async t=>{
  const f=await resumed(t),{proof,store,id}=f;
  const pending={...proof,phase:'intent' as const,native:undefined};
  saveNativeOwnership(pending);
  const late={...f.lease,id:randomUUID(),assertedAt:Date.now()};
  Object.assign(f.claude,{corroborateRegistration:async()=>{
    saveNativeOwnership(proof);store.setSetting('takeover:'+id,late);return proof;
  }});
  await assert.rejects(f.register(),{code:'session_changed'});
  assert.equal(f.takeovers.get(id)?.id,late.id);
  assert.equal(store.endpoint(id),undefined);
  store.setSetting('takeover:'+id,null);
  saveNativeOwnership(pending);
  Object.assign(f.claude,{corroborateRegistration:async()=>{saveNativeOwnership(proof);return proof;}});
  assert.equal((await f.register()).id,id);
});

test('后台证明待核实时，已核实的外来窗口仍建立冲突并阻止迟到的后台登记',async t=>{
  const f=await resumed(t),{proof,store,id,input,broker}=f;
  saveNativeOwnership({...proof,phase:'intent',native:undefined});
  let finish!:()=>void,started!:()=>void;
  const pending=new Promise<void>(resolve=>finish=resolve),checking=new Promise<void>(resolve=>started=resolve);
  Object.assign(f.claude,{corroborateRegistration:async(candidate:typeof input)=>{
    if(candidate.endpoint.pid!==proof.native!.pid)return;
    started();await pending;saveNativeOwnership(proof);return proof;
  }});
  const owned=f.register();await checking;
  const other={pid:51005,procStart:'外来窗口',generationFormat};
  f.verify.mock.mockImplementation(async()=>other);
  try{
    await assert.rejects(broker.dispatch('register',{...input,endpoint:{...input.endpoint,...other}}),{code:'foreground_active'});
  }finally{finish();}
  await assert.rejects(owned,{code:'session_changed'});
  assert.equal(f.takeovers.get(id)?.foreign?.[0]?.pid,other.pid);
  assert.equal(store.endpoint(id),undefined);
});

test('Linux 子进程回调先到时等同一 worker 发布原生代次，不采用包装器身份',{skip:!currentLinuxBootId()},async t=>{
  const f=await resumed(t),{home,id,proof}=f;
  t.mock.restoreAll();
  const file=claudeChildFile(home,id);
  mkdirSync(path.dirname(file),{recursive:true});
  const worker={pid:51006,startedAt:'worker',name:'worker',parentPid:1};
  const record:ClaudeChildRecord={version:1,peerId:id,sessionId:f.sessionId,phase:'starting',address:'控制通道',
    cwd:home,configHome:home,worker,launchId:randomUUID(),bootId:currentLinuxBootId(),updatedAt:Date.now(),hasSession:true};
  atomicJson(file,record);
  const publish=claudeWorkerPublication(home,record),pending=f.register();
  record.wrapper={pid:51007,startedAt:'包装器',name:'包装器',parentPid:worker.pid};
  assert.ok(publish.save());
  record.native={...proof.native!,parentPid:record.wrapper.pid,name:'claude'};
  assert.ok(publish.save());
  assert.equal((await pending).id,id);
  assert.equal(f.store.bindings.current(id)?.pid,record.native.pid);
  assert.equal(f.takeovers.get(id),undefined);
});

test('Claude 启动树以外的同会话原生窗口先于关窗声明登记，不能放行旧令牌',async t=>{
  t.mock.timers.enable({apis:['Date'],now:Date.now()});
  const {store,broker,c,x}=fixture(t);
  const {takeovers}=broker as unknown as {takeovers:Takeovers};
  store.pair(c.id,x.id);
  const peer=store.updatePeer(c.id,{owner:'nxbridge',state:'ready'});
  const lease=takeovers.beginClaude(peer,randomUUID(),{pid:51001,procStart:'原控制器'},'旧代次');
  takeovers.readyClaude(lease);
  claimDirectWindow(store,takeovers,lease,{pid:51002,procStart:'原窗口',generationFormat});
  const system=takeovers as unknown as {probe:typeof probeProcesses;ancestors:typeof processAncestors;verify:typeof verifiedWindowProcess};
  const other={pid:51003,procStart:'其他原生窗口',generationFormat};
  t.mock.method(system,'probe',async(rows:Parameters<typeof probeProcesses>[0])=>rows.map(row=>row.pid===other.pid?'alive':'unknown'));
  t.mock.method(system,'ancestors',async()=>[{pid:other.pid,startedAt:other.procStart,parentPid:1,name:'claude'}]);
  t.mock.method(system,'verify',async()=>other);
  await takeovers.returned(c.id,lease.id);t.mock.timers.tick(3_600_000);await takeovers.returned(c.id,lease.id);
  const token=takeovers.wait(c.id)?.token;assert.ok(token);
  const input=registration('claude',peer.sessionId!,{cwd:peer.cwd,endpoint:{...other,
    mode:'claude-inbox',address:'另一窗口',epoch:randomUUID(),configHome:broker.home}});
  await assert.rejects(takeovers.registration(input),{code:'foreground_active'});
  assert.equal(takeovers.wait(c.id)?.reason,'foreign');
  await assert.rejects(takeovers.confirmClosed(c.id,token,()=>{}),{code:'takeover_confirmation_unavailable'});
  assert.equal(takeovers.get(c.id)?.foreground?.pid,51002);
});

test('Claude 子进程交接后，墙钟跳变不计时，原生会话继续写入后须重新静默满两分钟',async t=>{
  const f=await setup(t,'child');
  assert.equal(await f.sample(),false);
  t.mock.timers.tick(3_600_000);
  await f.almost();
  appendFileSync(f.file,JSON.stringify({type:'assistant',sessionId:f.sessionId})+'\n','utf8');
  assert.equal(await f.sample(1),false);
  assert.equal(f.readChild()?.phase,'user');
  await f.resume();
  const child=f.readChild()!;
  assert.equal(child.phase,'stopped');
  assert.equal(child.foreground,undefined);
  assert.equal(child.handoffId,f.lease.handoffId);
  assert.deepEqual(child.modelProfile,{model:'后台选择'});
});

test('Claude 临时采用的用户窗口有在途投递时保留原租约，收到回执后重新计时才归还托管权',async t=>{
  const f=await setup(t,'adopted'),{store,id}=f;
  const delivery=f.queue('已向原窗口提交');
  assert.ok(store.rooms.claim(delivery,f.endpoint.epoch));
  await f.almost();
  assert.equal(await f.sample(1),false);
  assert.equal(store.peer(id).owner,'user');
  assert.ok(store.setting('managedAdopted:'+id));
  assert.equal(store.rooms.delivery(delivery)?.state,'sending');
  assert.ok(store.rooms.transition(delivery,'contextObserved'));
  await f.resume();
  assert.ok(!store.setting('managedAdopted:'+id));
  assert.equal(store.rooms.delivery(delivery)?.state,'contextObserved');
  assert.ok(!store.setting('roomPastDelivery:'+delivery.messageId));
});

test('Claude 声明后即使会话未换，静默期末的新持有者也不能被旧租约撤下',async t=>{
  const f=await setup(t,'child'),{store,id}=f;
  await f.almost();
  const successor={...f.endpoint,epoch:randomUUID(),address:'后继收件箱'};
  store.deactivate(id,f.endpoint.epoch);
  store.saveEndpoint(successor);
  assert.equal(await f.sample(1),false);
  assert.equal(store.endpoint(id)?.epoch,successor.epoch);
  assert.equal(f.takeovers.get(id)?.id,f.lease.id);
  assert.ok(!f.resumed());
  assert.equal(f.readChild()?.phase,'user');
  f.noEffects();
});
