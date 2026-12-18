import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdirSync} from 'node:fs';
import path from 'node:path';
import test,{type TestContext} from 'node:test';
import {atomicJson} from '../shared/files.js';
import {claudeChild,claudeChildFile,claudeChildGeneration,claudeHandoffTarget,claudeWorkerPublication,
  type ClaudeChildRecord,type ClaudeHandoffResult} from '../hosts/claude/claude-child.js';
import {acceptClaudeHandoff,armClaudeHandoff,finishClaudeHandoff,type ClaudeHandoffProbe} from '../hosts/claude/claude-handoff.js';
import {observeClaudeStop,settleClaudeHandback} from '../broker/lifecycle/claude-handback.js';
import {Takeovers,type Takeover} from '../broker/recovery/takeover.js';
import {originalHolders} from '../broker/recovery/takeover-custody.js';
import {recordedWindow,type WindowObservation} from '../hosts/takeover-window.js';
import {currentLinuxBootId} from '../process/owned-processes.js';
import {fixture,lifecycle} from './support/broker-fixture.js';
import {modelTraces} from './support/model-traces.js';
import {registration} from './support/registration.js';

function setup(t:TestContext,room=false,legacy=false){
  const {broker,store,c,x}=fixture(t),{home}=broker;
  mkdirSync(path.join(home,'run'),{recursive:true});
  const group=room?store.rooms.create([c.id,x.id]):store.pair(c.id,x.id);
  const peer=store.updatePeer(c.id,{owner:'nxbridge',state:'ready'}),endpoint=store.endpoint(c.id)!;
  const handoffId=randomUUID(),file=claudeChildFile(home,c.id);
  const record:ClaudeChildRecord={version:1,peerId:c.id,sessionId:c.sessionId!,address:'测试控制地址',cwd:home,
    configHome:home,phase:'active',launchId:randomUUID(),updatedAt:1,hasSession:true,handoffProtocol:legacy?undefined:1,
    worker:{pid:3001,parentPid:1,startedAt:'worker',name:'原 worker'},wrapper:{pid:3002,parentPid:3001,startedAt:'wrapper',name:'原入口'},
    native:{pid:endpoint.pid!,parentPid:3002,startedAt:endpoint.procStart!,name:'原生进程'}};
  atomicJson(file,record);
  const target=claudeHandoffTarget(record,handoffId,legacy),leases=new Takeovers(store);
  const lease=leases.beginClaude(peer,handoffId,undefined,claudeChildGeneration(record),legacy?undefined:target);
  const publication=claudeWorkerPublication(home,record);
  const handoff=()=>{record.phase='handoff';record.handoffId=handoffId;return publication.save();};
  const successor=()=>atomicJson(file,{...record,launchId:randomUUID(),address:'后继控制地址',phase:'active',handoffId:undefined,
    worker:{...record.worker,pid:4001,startedAt:'后继 worker'}});
  return{store,broker,home,group,peer,endpoint,lease,leases,file,target,record,publication,handoff,successor,
    read:()=>claudeChild(home,c.id)!,coordinator:lifecycle(broker)};
}

interface LeaseState {mode:string;phase:string;origin:string;record:string;backendDead:boolean;backendClosed:boolean;settled:boolean}
for(const [name,frames] of modelTraces<LeaseState>('takeoverLease')){
  const last=frames.at(-1)!.state,events=frames.map(row=>row.event);
  if(last.mode!=='child'||events.includes('claim')||!events.includes('arm')&&last.origin!=='oldWorker')continue;
  test('Claude 未发布租约按原 worker 证据结算 '+name,async t=>{
    const f=setup(t,false,last.origin==='oldWorker'),{store,home,lease,peer,leases,target,publication,coordinator}=f;
    let dead=false;

    const service=coordinator as unknown as {reconcileClaudeStop:(value:Takeover,probe?:ClaudeHandoffProbe)=>Promise<ClaudeHandoffResult>};
    const observe=service.reconcileClaudeStop.bind(service);
    t.mock.method(service,'reconcileClaudeStop',(value:Takeover)=>observe(value,async()=>dead?'dead':'alive'));
    const check=()=>coordinator.returnTakeover(peer.id,lease.id);
    const close=t.mock.method(store.rooms,'recordClosedGeneration');
    const rejected=events.includes('workerRejected');
    for(const {event,state} of frames){
      switch(event){
        case'arm':armClaudeHandoff(home,target,publication.guard);break;
        case'submit':

          if(state.phase==='stopping'&&!rejected)acceptClaudeHandoff(home,target,true,publication.current);
          if(state.phase==='cancelled')assert.throws(()=>acceptClaudeHandoff(home,target,true,publication.current),{code:'handoff_changed'});
          break;
        case'workerRejected':assert.throws(()=>acceptClaudeHandoff(home,target,true,()=>false),{code:'handoff_changed'});break;
        case'cancelStop':
          assert.equal(await observe(lease,async()=>'alive'),state.phase==='cancelled'?'cancelled':'pending');break;
        case'successor':f.successor();break;
        case'lateHandoff':case'workerSave':case'stopConfirmed':
          if(state.record!=='original')assert.equal(f.handoff(),state.record==='handoff');
          break;
        case'workerPartial':finishClaudeHandoff(home,target,'partial');break;
        case'workerFinal':finishClaudeHandoff(home,target,'final');break;
        case'backendDead':

          if(last.record==='stopped'&&f.record.phase==='active')assert.ok(f.handoff());
          break;
      }
      dead=state.backendDead;
      if(event==='patrol'&&!state.settled&&['accepted','stopping'].includes(state.phase)){
        const release=coordinator.beginRestart(peer.id);
        try{assert.equal(await check(),false);}finally{release();}
        assert.equal(leases.get(peer.id)?.id,lease.id);
      }
    }
    assert.equal(await check(),last.settled);
    assert.equal(!!leases.get(peer.id),!last.settled);
    assert.equal(close.mock.callCount()>0,last.backendClosed);
    assert.equal(store.activeEndpoints(peer.id).length,last.backendClosed?0:1);
    const after=f.read();
    if(last.record==='successor'){
      assert.equal(after.address,'后继控制地址');
      assert.equal(store.peer(peer.id).state,'ready');
    }else assert.equal(after.phase,last.record==='original'?'active':last.record);
    if(last.settled)assert.equal(await check(),true);
    assert.ok(close.mock.callCount()<=1);
  });
}

test('Claude 停止期间若接管凭据改变或等待记录另有含义，原预约不得发布',t=>{
  const {store,peer,lease,leases}=setup(t);
  const wait={since:Date.now(),reason:'stopping'} as const;
  const changes:Partial<Takeover>[]=[
    {controller:{pid:51001,procStart:'另一控制器'}},
    {claude:{...lease.claude!,generation:'后继代次'}},
    {verifiedNative:{pid:51002,procStart:'后来登记'}},
    {wait:{...wait,token:randomUUID()}},
    {wait:{...wait,reason:'settleFailed',failures:1}},
  ];
  for(const change of changes){
    store.setSetting('takeover:'+peer.id,{...lease,wait,...change});
    const before=leases.get(peer.id);
    assert.throws(()=>leases.readyClaude(lease),{code:'handoff_changed'});
    assert.deepEqual(leases.get(peer.id),before);
  }
});

test('停止中的 Claude 后台回调不重建端点，也不破坏 worker 的交接文件',{skip:process.platform!=='linux'},async t=>{
  const f=setup(t),{peer,broker,store,endpoint,lease}=f;
  assert.ok(f.handoff());
  const input=registration('claude',lease.sessionId,{endpoint:{...endpoint,epoch:randomUUID()}});
  await assert.rejects(broker.dispatch('register',input),{code:'stale_context'});
  assert.equal(store.endpoint(peer.id)?.epoch,endpoint.epoch);
  assert.equal(f.read().foreground,undefined);
  f.publication.guard();
});

test('旧协调器把后台误写为前台时须核验整代退出，陌生前台仍阻止结算',async t=>{
  const f=setup(t),{peer,home,store,lease,coordinator}=f;
  armClaudeHandoff(home,f.target,f.publication.guard);
  acceptClaudeHandoff(home,f.target,true,f.publication.current);
  assert.ok(f.handoff());
  const before=f.read(),native=before.native!;
  atomicJson(f.file,{...before,foreground:{pid:native.pid,startedAt:'另一代'}});
  assert.equal(await observeClaudeStop(home,lease,async()=>assert.fail('不得借后台进程核验陌生前台')),'pending');
  atomicJson(f.file,{...before,foreground:{pid:native.pid,startedAt:native.startedAt}});
  assert.equal(await observeClaudeStop(home,lease,async p=>p.pid===native.pid?'alive':'dead'),'pending');
  const verdict=await observeClaudeStop(home,lease,async()=>'dead');
  assert.equal(verdict,'dead');
  store.transaction(()=>settleClaudeHandback(f,lease,peer,undefined,verdict,true,(child,adopt)=>
    coordinator.returnClaudeChild(peer,child,lease.handoffId!,lease,adopt)));
  assert.equal(f.read().phase,'stopped');
  assert.equal(store.endpoint(peer.id),undefined);
});

test('无机器基线的旧协调器退出后，只在原 Linux 引导与发行版内恢复停止取证',{skip:!currentLinuxBootId()},async t=>{
  const f=setup(t),{record,home,lease}=f;
  const distro=process.env.WSL_DISTRO_NAME;
  t.after(()=>{if(distro===undefined)delete process.env.WSL_DISTRO_NAME;else process.env.WSL_DISTRO_NAME=distro;});
  process.env.WSL_DISTRO_NAME='测试发行版';
  record.bootId=currentLinuxBootId();atomicJson(f.file,record);
  const target=claudeHandoffTarget(record,lease.handoffId!),publication=claudeWorkerPublication(home,record);
  armClaudeHandoff(home,target,publication.guard);acceptClaudeHandoff(home,target,true,publication.current);
  const local:Takeover={...lease,window:{protocol:'gated',localBroker:randomUUID(),natives:[],live:true},
    claude:{...lease.claude!,target,generation:claudeChildGeneration(record),scope:undefined,distro:process.env.WSL_DISTRO_NAME}};
  assert.equal(await observeClaudeStop(home,local,async()=>'alive'),'pending');
  assert.equal(await observeClaudeStop(home,local,async()=>'dead'),'dead');
  const foreign={...target,bootId:randomUUID()};
  for(const claude of [{...local.claude!,distro:randomUUID()},{...local.claude!,distro:undefined},
    {...local.claude!,target:foreign,generation:claudeChildGeneration(foreign)}])
    assert.equal(await observeClaudeStop(home,{...local,claude},async()=>assert.fail('引导或发行版不合不得探测本机 PID')),'pending');
  delete process.env.WSL_DISTRO_NAME;
  assert.equal(await observeClaudeStop(home,local,async()=>assert.fail('无法核验原发行版时不得探测本机 PID')),'pending');
});

test('旧版在途停止遇后继时只探测签发时的进程，缺少整代退出证据保留租约',async t=>{
  const f=setup(t,false,true),seen:number[]=[];
  f.successor();
  assert.equal(await observeClaudeStop(f.home,f.lease,async p=>{seen.push(p.pid);return p.pid===3002?'unknown':'dead';}),'pending');
  assert.deepEqual(seen,[3001,3002,f.endpoint.pid]);
  assert.equal(await observeClaudeStop(f.home,f.lease,async()=>'dead'),'dead');
  assert.equal(f.read().address,'后继控制地址');
});

test('异域接管和探测期间替换的租约均不能借原进程的退出结果释放',async t=>{
  const f=setup(t),{lease,coordinator,store}=f;
  const foreign:Takeover={...lease,claude:{...lease.claude!,scope:{domain:'wsl2',machine:'a'.repeat(64),distro:'另一发行版'}}};
  assert.equal(await observeClaudeStop(f.home,foreign,async()=>assert.fail('异域不能探测本机 PID')),'pending');
  const service=coordinator as unknown as {reconcileClaudeStop:(value:Takeover,probe:ClaudeHandoffProbe)=>Promise<ClaudeHandoffResult>};
  const replacement={...lease,id:randomUUID()};
  assert.equal(await service.reconcileClaudeStop(lease,async()=>{
    store.setSetting('takeover:'+f.peer.id,replacement);return'dead';
  }),'pending');
  assert.equal(f.leases.get(f.peer.id)?.id,replacement.id);
});

function foreground(t:TestContext,room=false,pid=5001){
  const f=setup(t,room),{store,peer,endpoint,lease,file,record,home,coordinator}=f;
  const native={pid,procStart:'接管窗口'};
  const binding=store.bindings.activate({host:'claude',configHome:home,...native},peer.id,lease.sessionId,'接管');
  const window={...endpoint,...native,epoch:randomUUID(),bindingEpoch:binding.epoch,
    nativeProfile:{model:'窗口选择',effective:{model:'窗口选择'},observedAt:lease.startedAt+1}};
  store.deactivate(peer.id);store.saveEndpoint(window);
  lease.foreground=native;lease.claude!.ready=true;lease.claude!.foreground=window;
  store.setSetting('takeover:'+peer.id,lease);
  atomicJson(file,{...record,phase:'user',handoffId:lease.handoffId,foreground:{pid:native.pid,startedAt:native.procStart}});

  const commit=(declared=false)=>store.transaction(()=>{
    const current=store.peer(peer.id);
    return settleClaudeHandback({store,home},lease,current,lease.foreground,undefined,current.enabled!==false,(child,adopt)=>
      coordinator.returnClaudeChild(current,child,lease.handoffId!,lease,adopt),declared);
  });
  return{...f,window,commit};
}

for(const reason of ['unknown','switch','reset','fork'] as const)test('Claude 结束通知只在确认原窗口退出且未明确切换时采纳前台强度 '+reason,t=>{
  const f=foreground(t),{store,peer,broker,window}=f;
  const binding=store.bindings.current(peer.id)!;
  store.saveEndpoint({...window,nativeProfile:{...window.nativeProfile,effective:{effort:'high'},runtimeEffort:'medium'}});
  store.setSetting('takeover:'+peer.id,{...f.lease,verifiedNative:f.lease.foreground});
  assert.ok(store.endBoundContext(binding,'unknown',Date.now()+1));
  if(reason!=='unknown')assert.equal(store.endBoundContext(binding,reason,Date.now()+2),false);
  assert.equal(broker.profiles.adoptObserved(peer,{effort:'medium'},f.lease.startedAt+2),false);
  assert.throws(()=>f.commit(true),{code:'handoff_changed'});
  assert.equal(f.read().phase,'user');
  const returned=reason==='unknown';
  assert.equal(f.commit(),returned);
  assert.equal(f.read().modelProfile?.effort,returned?'medium':undefined);
  assert.equal(broker.profiles.requested(store.peer(peer.id)).effort,returned?'medium':undefined);
});

for(const newer of [false,true])test('Claude 子进程归还文件保留待提交的模型选择：'+(newer?'前台随后改强度':'同毫秒未排序'),t=>{
  const f=foreground(t),{store,peer,broker,window}=f;
  t.mock.timers.enable({apis:['Date'],now:f.lease.startedAt+1});
  const current=store.updatePeer(peer.id,{model:window.nativeProfile.model,effort:'low'});
  broker.profiles.set(current,{model:'后台选择',effort:'max'});
  if(newer)t.mock.timers.tick(1);
  store.saveEndpoint({...window,nativeProfile:{...window.nativeProfile,runtimeEffort:'medium',observedAt:Date.now()}});
  assert.equal(f.commit(),true);
  const expected={model:'后台选择',effort:newer?'medium':'max'};
  assert.deepEqual(broker.profiles.requested(store.peer(peer.id)),expected);
  assert.equal(broker.profiles.intent(store.peer(peer.id))?.status,'pending');
  assert.deepEqual(f.read().modelProfile,expected);
});

test('同窗 Mod 重载刷新租约快照，退出时一并结算原收件端点与已登记的 MCP',async t=>{
  const f=foreground(t,false,process.pid),{store,broker,lease,leases,peer,window}=f;
  const close=t.mock.method(store.rooms,'recordClosedGeneration');
  const reload=registration('claude',lease.sessionId,{endpoint:{...window,epoch:randomUUID(),address:'重载后的收件端点',
    nativeProfile:{model:'重载后的选择',effective:{model:'重载后的选择'},observedAt:lease.startedAt+2}}});
  const mcp=registration('claude',lease.sessionId,{endpoint:{...window,mode:'embedded',address:'',epoch:randomUUID(),nativeProfile:undefined}});
  for(const input of [reload,mcp,reload])await broker.dispatch('register',input);
  Object.assign(lease,leases.get(peer.id));
  assert.equal(lease.claude!.foreground?.epoch,reload.endpoint.epoch);
  assert.equal(lease.claude!.foreground?.bindingEpoch,window.bindingEpoch);
  assert.ok(originalHolders(store,lease,store.peer(peer.id)));
  assert.equal(close.mock.callCount(),0);
  assert.equal(f.commit(),true);
  assert.deepEqual(new Set(close.mock.calls.map(call=>call.arguments[2])),new Set([window.epoch,reload.endpoint.epoch,mcp.endpoint.epoch]));
  assert.equal(store.activeEndpoints(peer.id).length,0);
  assert.equal(store.bindings.current(peer.id),undefined);
  assert.equal(broker.profiles.requested(store.peer(peer.id))?.model,'重载后的选择');
});

test('离房后普通窗口的旧客户端登记不能覆盖已交接的 Claude 前台',{skip:process.platform!=='linux'},async t=>{
  const f=foreground(t,true,process.pid),{store,broker,lease,group}=f;
  const before=f.read();store.rooms.archive(group.id);
  const input=registration('claude',lease.sessionId);
  input.endpoint.procStart='另一个窗口';
  await broker.dispatch('register',input);
  assert.deepEqual(f.read(),before);
  assert.equal(f.commit(),false);
  assert.equal(f.read().phase,'stopped');
});

test('升级旧租约后，已停用的原端点仍能核验原绑定；声明不签发退出证明或采用前台设置',t=>{
  const f=foreground(t),{store,peer,lease,broker}=f;
  lease.claude={generation:lease.claude!.generation,ready:true};
  assert.ok(originalHolders(store,lease,peer));
  store.deactivate(peer.id);
  assert.ok(originalHolders(store,lease,peer));
  lease.window=recordedWindow(lease);
  assert.ok(originalHolders(store,lease,peer));
  const close=t.mock.method(store.rooms,'recordClosedGeneration'),before=f.read();
  assert.equal(f.commit(true),false);
  assert.equal(f.read().phase,'stopped');assert.deepEqual(f.read().foreground,before.foreground);
  assert.equal(close.mock.callCount(),0);
  assert.equal(store.bindings.current(peer.id),undefined);
  assert.equal(store.peer(peer.id).state,'offline');
  assert.notEqual(broker.profiles.requested(store.peer(peer.id))?.model,'窗口选择');
});

test('升级时原文件与会话绑定共同定位包装器的原生后代，探测后仍须复核交接文件',async t=>{
  const f=foreground(t),{store,peer,lease,home,window}=f;
  lease.claude={generation:lease.claude!.generation,ready:true};
  lease.foreground={pid:9000,procStart:'接管入口'};
  store.setSetting('takeover:'+peer.id,lease);store.deactivate(peer.id);
  const seen:number[]=[];
  const takeovers=new Takeovers(store,async rows=>rows.map(row=>{seen.push(row.pid);return'dead';}),
    undefined,undefined,undefined,undefined,home);
  const service=takeovers as unknown as {inspect:(value:Takeover)=>Promise<{result:WindowObservation;unchanged:()=>boolean}>};
  const observed=await service.inspect(lease);
  assert.ok(seen.includes(lease.foreground.pid)&&seen.includes(window.pid));
  assert.equal(observed.result.window?.mode,'opaque');
  assert.ok(originalHolders(store,{...lease,window:observed.result.window},peer));
  f.successor();assert.equal(observed.unchanged(),false);
});

interface CustodyState {mode:string;seat:string;file:string;history:boolean;offline:boolean;follow:string}
for(const [name,frames] of modelTraces<CustodyState>('takeoverCustody')){
  if(frames[0]!.state.mode!=='child')continue;
  test('Claude 交接按原资格和退出证据归还 '+name,t=>{
    const f=foreground(t,frames[0]!.state.seat==='room'),{store,peer,group}=f;
    const close=t.mock.method(store.rooms,'recordClosedGeneration');
    for(const [index,{event,state}] of frames.entries()){
      switch(event){
        case'archive':store.rooms.archive(group.id);break;
        case'upgradeMoved':store.updatePeer(peer.id,{sessionId:'后继会话'});break;
        case'disabled':store.updatePeer(peer.id,{enabled:false});break;
        case'paused':case'resumed':store.rooms.setPaused(group.id,event==='paused');break;
        case'promote':store.rooms.promotePair(group.id,store.register(registration('agy','第三位成员')).id,store.rooms.room(group.id)!.revision);break;
        case'successor':f.successor();break;
        case'writeStopped':
          if(state.file==='stopped'&&frames[index+1]?.event==='crash'){
            close.mock.mockImplementationOnce(()=>{throw Error('模拟事务回滚');});
            assert.throws(f.commit,/模拟事务回滚/);
            assert.equal(f.read().phase,'stopped');
            assert.equal(store.endpoint(peer.id)?.epoch,f.window.epoch);
          }
          break;
        case'commit':
          if(!state.history)break;
          assert.equal(f.commit(),state.follow==='queued');
          assert.ok(close.mock.callCount()>0);
          assert.equal(store.peer(peer.id).state==='offline',state.offline);
          if(state.file==='different')assert.equal(f.read().address,'后继控制地址');
          else assert.equal(f.read().phase,state.file);
          assert.notEqual(store.peer(peer.id).model,'窗口选择');
          break;
      }
    }
  });
}

test('归还文件写成后数据库失败，下一次只补结算和前台设置',t=>{
  const f=foreground(t),{store,peer,broker}=f;
  const failure=t.mock.method(store.rooms,'recordClosedGeneration',()=>{throw Error('模拟关闭记录失败');});
  assert.throws(f.commit,/模拟关闭记录失败/);
  const saved=f.read();
  assert.equal(saved.phase,'stopped');
  assert.notEqual(store.peer(peer.id).model,'窗口选择');
  assert.equal(store.endpoint(peer.id)?.epoch,f.window.epoch);
  failure.mock.restore();
  assert.equal(f.commit(),true);
  assert.deepEqual(f.read(),saved);
  assert.equal(store.peer(peer.id).state,'offline');
  assert.equal(broker.profiles.requested(store.peer(peer.id))?.model,'窗口选择');
});

for(const kind of ['新端点','换绑'] as const)test('同一原生进程的后继登记保留端点、绑定和成员设置 '+kind,t=>{
  const f=foreground(t),{store,peer,window}=f;
  const binding=kind==='换绑'?store.bindings.activate({host:'claude',configHome:f.home,pid:window.pid,procStart:window.procStart},
    peer.id,f.lease.sessionId,'后继绑定'):store.bindings.current(peer.id)!;
  const replacement={...window,epoch:kind==='新端点'?randomUUID():window.epoch,bindingEpoch:binding.epoch};
  store.saveEndpoint(replacement);
  assert.equal(originalHolders(store,f.lease,peer),false);
  assert.throws(()=>f.commit(true),{code:'handoff_changed'});
  assert.equal(f.read().phase,'user');
  assert.equal(f.commit(),false);
  assert.equal(f.read().phase,'stopped');
  assert.equal(store.endpoint(peer.id)?.epoch,replacement.epoch);
  assert.equal(store.bindings.current(peer.id)?.epoch,binding.epoch);
  assert.equal(store.peer(peer.id).state,'ready');
  assert.notEqual(store.peer(peer.id).model,'窗口选择');
});
