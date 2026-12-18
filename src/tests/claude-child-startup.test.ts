import test,{type TestContext} from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import childProcess,{spawn} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {once} from 'node:events';
import fs,{mkdirSync,writeFileSync,existsSync,readFileSync} from 'node:fs';
import {syncBuiltinESMExports} from 'node:module';
import {Store} from '../storage/store.js';
import {DEFAULT_CONFIG} from '../config/defaults.js';
import {atomicJson} from '../shared/files.js';
import {childCall,claudeChild,claudeChildFile,claudeWorkerPublication,ensureClaudeChild,findClaudeChild,reconcileClaudeChildStart,
  inspectClaudeChildStart,claimClaudeWorker,grantClaudeWorker,failedChildSpawn,stopClaudeChild,type ClaudeChildRecord} from '../hosts/claude/claude-child.js';
import {childGeneration} from '../hosts/claude/claude-handoff.js';
import {workerExited} from '../hosts/claude/claude-mode.js';
import {ClaudeAdapter} from '../hosts/claude/adapter.js';
import {managedRecoveryKey} from '../broker/recovery/managed-recovery.js';
import {hookClockMs} from '../shared/time-budget.js';
import {ensureHome} from '../ipc/home.js';
import {listenBroker} from '../ipc/ipc.js';
import {liveProcess,processIdentity} from '../process/process.js';
import {currentLinuxBootId,ownedProcesses,processRegistryDirectory,recordOwnedProcess,forgetOwnedProcess,rememberOwnedChild,releaseOwnedProcess,type OwnedProcessRecord} from '../process/owned-processes.js';
import {pruneDeadProcessRecords} from '../process/process-records.js';
import {ownedProcessState,stopOwnedProcess} from '../process/process-stop.js';
import {temporaryDirectory} from './support/temporary.js';
import {modelTraces} from './support/model-traces.js';
import {registration} from './support/registration.js';
import {Broker,type Adapters} from '../broker/coordinator.js';
import {FakeAdapter} from './support/fake-adapter.js';
import {lifecycle} from './support/broker-fixture.js';
import {claimDirectWindow} from './support/takeover-direct.js';
import type {Takeovers} from '../broker/recovery/takeover.js';

const linux={skip:process.platform!=='linux'};
interface Replay {worker:{phase:string;launch:number;existing:boolean;signal:string;terms:number;kills:number}}
async function setup(t:TestContext){
  const temp=temporaryDirectory(),home=temp.directory,store=new Store(':memory:'),sessionId='00000000-0000-4000-8000-000000000001';
  let server:Awaited<ReturnType<typeof listenBroker>>|undefined,owned:OwnedProcessRecord|undefined;
  let beforeCleanup:(()=>Promise<void>)|undefined;
  t.after(async()=>{await beforeCleanup?.();await server?.close();if(owned)forgetOwnedProcess(owned);store.close();await temp.cleanup();});
  await ensureHome(home);const peer={...store.placeholder('claude',home),sessionId},marker=path.join(home,'spawned'),program=path.join(home,'claude.cjs');
  writeFileSync(program,`if(process.argv.includes('--version'))console.log('2.1.328 (Claude Code)');else{require('node:fs').writeFileSync(${JSON.stringify(marker)},'started');process.exitCode=71;}`,'utf8');
  const projects=path.join(home,'projects','fixture');mkdirSync(projects,{recursive:true});writeFileSync(path.join(projects,sessionId+'.jsonl'),JSON.stringify({type:'user',version:'2.1.328',sessionId})+'\n','utf8');
  const config={...DEFAULT_CONFIG,claudeHome:home,claudeCommand:[process.execPath,program]},record:ClaudeChildRecord={version:1,peerId:peer.id,sessionId,cwd:home,address:path.join(home,'run','cc-startup.sock'),phase:'starting',hasSession:true,configHome:home,updatedAt:Date.now()};
  return{home,store,peer,config,record,marker,beforeCleanup:(work:()=>Promise<void>)=>{beforeCleanup=work;},serve:async(current:ClaudeChildRecord)=>{
    const identity=await processIdentity(process.pid);owned=await recordOwnedProcess(home,{role:'claude-worker',identity,peerId:peer.id,sessionId,proof:{kind:'spawn'}});
    server=await listenBroker(home,async()=>current,record.address);
  }};
}

for(const choice of ['原选择','无选择','空默认','较新明确选择','旧版无租约'] as const)test('实际前台归还后 Claude child 重启消费成员选择和原宿主记录：'+choice,linux,async t=>{
  const f=await setup(t),broker=new Broker(f.store,f.config,{codex:new FakeAdapter(),claude:new FakeAdapter()} as unknown as Adapters,f.home);
  f.beforeCleanup(async()=>{await broker.stop();});
  const original={model:'claude-original',effort:'high'},foreground={pid:2147483647,startedAt:'1'};
  f.store.adopt(f.peer.id,registration('claude',f.peer.sessionId!,{cwd:f.home,endpoint:{mode:'claude-inbox',address:'child-foreground',epoch:'foreground',pid:foreground.pid,procStart:foreground.startedAt,configHome:f.home}}));
  const peer=f.store.updatePeer(f.peer.id,{owner:'nxbridge',state:'ready',...original}),other=f.store.register(registration('codex','child-profile-partner')),pair=f.store.pair(peer.id,other.id);
  if(choice!=='无选择'){broker.profiles.set(peer,original);broker.profiles.applied(peer,original);if(choice==='空默认')broker.profiles.set(peer,{},true);}
  t.mock.timers.enable({apis:['Date'],now:Date.now()});t.mock.timers.tick(10);
  const takeovers=(broker as unknown as {takeovers:Takeovers}).takeovers,handoffId='profile-return';
  const lease=choice==='旧版无租约'?undefined:takeovers.begin(f.store.peer(peer.id),f.store.endpoint(peer.id),handoffId);
  if(lease)claimDirectWindow(f.store,takeovers,lease,{pid:foreground.pid,procStart:foreground.startedAt});
  const child:ClaudeChildRecord={...f.record,phase:'user',foreground,handoffId,modelProfile:original,updatedAt:Date.now()};atomicJson(claudeChildFile(f.home,peer.id),child);
  t.mock.timers.tick(10);
  const actual={model:'claude-from-foreground',effort:'medium'},observedAt=Date.now();
  f.store.saveEndpoint({...f.store.endpoint(peer.id)!,nativeProfile:{model:actual.model,effective:actual,runtimeEffort:actual.effort,observedAt}});
  if(choice==='旧版无租约'){t.mock.timers.tick(1);atomicJson(claudeChildFile(f.home,peer.id),{...child,updatedAt:Date.now()});}
  const expected=choice==='较新明确选择'?{model:'newer-explicit-claude',effort:'xhigh'}:actual;
  if(choice==='较新明确选择'){t.mock.timers.tick(10);broker.profiles.set(f.store.peer(peer.id),expected);}
  if(lease)assert.equal(await lifecycle(broker).returnTakeover(peer.id,lease.id),true);
  else await (broker as unknown as {syncClaudePair:(value:typeof pair)=>Promise<void>}).syncClaudePair(pair);
  assert.equal(takeovers.get(peer.id),undefined);assert.equal(claudeChild(f.home,peer.id)?.phase,'stopped');
  assert.deepEqual(broker.profiles.requested(f.store.peer(peer.id)),expected);assert.deepEqual(claudeChild(f.home,peer.id)?.modelProfile,expected);
  assert.deepEqual(broker.profiles.view(f.store.peer(peer.id)).effective,choice==='较新明确选择'?original:actual);
  assert.equal(claudeChild(f.home,peer.id)?.sessionId,child.sessionId);assert.equal(claudeChild(f.home,peer.id)?.configHome,child.configHome);
  const stopped=new Error('记录完真实重启参数后停止，不启动原生模型');
  await assert.rejects(ensureClaudeChild(f.home,f.config,f.store.peer(peer.id),undefined,undefined,()=>{
    const next=claudeChild(f.home,peer.id)!;assert.deepEqual(next.modelProfile,expected);assert.equal(next.sessionId,child.sessionId);assert.equal(next.configHome,child.configHome);throw stopped;
  },{modelProfile:broker.profiles.requested(f.store.peer(peer.id))}),error=>error===stopped);
  assert.equal(existsSync(f.marker),false);
});

type StartStep=NonNullable<Awaited<ReturnType<typeof inspectClaudeChildStart>>>;
type StartSignal=NonNullable<ReturnType<Extract<StartStep,{kind:'term'|'kill'}>['commit']>>;
type PendingTerm=Awaited<ReturnType<StartSignal['send']>>;


async function workerFixture(t:TestContext,{hideAfterTerm=false}={}){
  const f=await setup(t),{home,peer}=f,file=claudeChildFile(home,peer.id);
  const read=()=>claudeChild(home,peer.id)!;
  const owned:OwnedProcessRecord[]=[],workers:ReturnType<typeof spawn>[]=[],exits:Promise<unknown>[]=[];
  const ticks=Number(childProcess.execFileSync('getconf',['CLK_TCK'],{encoding:'utf8'}));
  let proof:OwnedProcessRecord|undefined,age:number|undefined,groupUnknown=false,workerUnknown=false;
  const stat=fs.readFileSync,exists=fs.existsSync,entries=fs.readdirSync;

  t.mock.method(fs,'existsSync',(name:fs.PathLike)=>groupUnknown&&name===proof?.completionFile?false:exists(name));
  t.mock.method(fs,'readdirSync',((name:fs.PathLike,...options:any[])=>{
    if(groupUnknown&&name==='/proc')throw Object.assign(Error('无法枚举组'),{code:'EACCES'});
    return Reflect.apply(entries,fs,[name,...options]);
  }) as typeof entries);
  t.mock.method(fs,'readFileSync',((name:fs.PathOrFileDescriptor,...options:any[])=>{
    if(proof&&name==='/proc/uptime'&&age!==undefined)
      return ((Number(proof.identity.startedAt)+1)/ticks+age).toString()+' 0\n';
    if(proof&&name==='/proc/'+proof.identity.pid+'/stat'){
      if(workerUnknown)throw Object.assign(Error('暂时不可读'),{code:'EACCES'});
      if(groupUnknown){
        const text=stat(name,'utf8'),end=text.lastIndexOf(')')+2,fields=text.slice(end).split(' ');
        fields[2]='1';return text.slice(0,end)+fields.join(' ');
      }
    }
    return Reflect.apply(stat,fs,[name,...options]);
  }) as typeof stat);syncBuiltinESMExports();
  const sent:{pid:number;signal:string}[]=[],kill=process.kill;
  t.mock.method(process,'kill',(pid:number,signal?:number|NodeJS.Signals)=>{
    if(signal!==0){
      assert.ok(workers.some(w=>w.pid===pid&&w.exitCode===null&&w.signalCode===null),'只允许停止隔离夹具');
      sent.push({pid,signal:String(signal)});
    }
    const delivered=kill(pid,signal);
    if(delivered&&signal==='SIGTERM'&&hideAfterTerm)workerUnknown=true;
    return delivered;
  });
  const exit=async()=>{
    const worker=workers.at(-1);
    if(worker&&worker.exitCode===null&&worker.signalCode===null)worker.kill('SIGKILL');
    await exits.at(-1);
  };
  f.beforeCleanup(async()=>{
    t.mock.restoreAll();syncBuiltinESMExports();
    for(const worker of workers)if(worker.exitCode===null&&worker.signalCode===null)worker.kill('SIGKILL');
    await Promise.all(exits);
    for(const item of owned)forgetOwnedProcess(item);
  });
  const launch=async()=>{
    const worker=spawn(process.execPath,['-e',"process.on('SIGTERM',()=>{});process.stdout.write('ready');setInterval(()=>{},1000)"],
      {detached:true,stdio:['ignore','pipe','ignore']});
    workers.push(worker);exits.push(once(worker,'exit'));await once(worker.stdout!,'data');
  };
  const remember=async()=>{
    proof=await rememberOwnedChild(home,workers.at(-1)!,'claude-worker',
      {peerId:peer.id,sessionId:f.record.sessionId,configHome:home,posixGroup:true},read().launchId);
    assert.ok(proof);owned.push(proof);return proof;
  };
  const registry=()=>path.join(processRegistryDirectory(home),proof!.id+'.json');
  const alter=(value:Partial<OwnedProcessRecord>)=>atomicJson(registry(),{...proof,...value});
  const reservation=():ClaudeChildRecord=>({...f.record,bootId:currentLinuxBootId(),launchId:randomUUID(),
    launchStartedAt:f.record.updatedAt,workerStart:{stage:'reserved'}});
  return{...f,file,read,launch,remember,exit,reservation,alter,sent,registry,
    proof:()=>proof!,age:(n?:number)=>{age=n;},unreadable:(worker:boolean,group:boolean)=>{workerUnknown=worker;groupUnknown=group;}};
}

for(const [name,frames] of modelTraces<Replay>('nativeRecovery')){
  const first=frames[0]!.state.worker;
  if(first.phase==='none')continue;
  test('Quint 逐步回放 Claude worker 启动预约 '+name,linux,async t=>{
    const f=await workerFixture(t),{home,peer,read}=f;
    let record=f.reservation(),owner=true,issuing=true,transferred=false,launch=1;
    const initial=record;
    let id:string|undefined,previous:ReturnType<typeof claudeWorkerPublication>|undefined;
    let worker:ClaudeChildRecord|undefined,writer:ReturnType<typeof claudeWorkerPublication>|undefined;
    let firstProof:OwnedProcessRecord|undefined,step:StartStep|undefined,term:StartSignal|undefined,force:StartSignal|undefined,pending:PendingTerm;
    let absent:string|undefined;
    const current=()=>owner&&!issuing;
    const inspect=()=>inspectClaudeChildStart(home,read(),current,current);
    const fresh=()=>{
      f.unreadable(false,false);
      if(f.proof()&&!transferred)f.alter({});
    };
    const publish=(stage:'bound'|'hostPossible')=>{
      if(!worker||!writer)return;
      worker.workerStart={stage,recordId:f.proof().id};
      writer.save();
    };
    if(first.phase==='legacy'){
      delete record.workerStart;record.hasSession=first.existing;issuing=false;
      atomicJson(f.file,record);await f.launch();await f.remember();
    }else claimClaudeWorker(home,peer,record,undefined,()=>undefined);

    for(const {event,state:{worker:w}} of frames){
      switch(event){
        case 'init':break;
        case 'spawn':await f.launch();break;
        case 'remember':{
          const proof=await f.remember();firstProof??=proof;
          if(issuing)assert.equal(await inspect(),undefined);
          break;
        }
        case 'release':{
          if(!f.proof())break;
          const grant=()=>grantClaudeWorker(home,record,f.proof(),()=>{if(!issuing)throw Error('父方操作已结束');});
          if(!issuing){assert.throws(grant);break;}
          worker=grant();writer=claudeWorkerPublication(home,worker);issuing=false;break;
        }
        case 'oldRelease':
          if(firstProof)assert.throws(()=>grantClaudeWorker(home,initial,firstProof!,()=>{}));
          break;
        case 'workerExit':await f.exit();failedChildSpawn(home,record,Error('登记前退出'));issuing=false;break;
        case 'cancel':await reconcileClaudeChildStart(home,read(),current);break;
        case 'bind':publish('bound');break;
        case 'oldBind':assert.equal(previous?.save(),false);break;
        case 'oldFailure':assert.equal(failedChildSpawn(home,initial,Error('迟到的失败')),false);break;
        case 'armNewHost':worker!.hasSession=false;worker!.creatingSession=true;publish('hostPossible');break;
        case 'armHost':publish('hostPossible');break;
        case 'wrapperExit':
          worker!.phase='failed';worker!.hasSession=true;
          assert.equal(writer!.save(),true);break;
        case 'active':
          worker!.phase='active';worker!.native=f.proof().identity;delete worker!.workerStart;writer!.save();break;
        case 'tupleOnly':f.alter({proof:{kind:'spawn'}});await f.exit();step=await inspect();assert.equal(step,undefined);break;
        case 'adopt':{
          await assert.rejects(ensureClaudeChild(home,f.config,peer),{code:'claude_child_pending'});
          const native=await processIdentity(process.pid);
          await f.serve({...record,worker:native,native,phase:'active',registration:registration('claude',record.sessionId)});
          assert.equal((await ensureClaudeChild(home,f.config,peer)).phase,'active');break;
        }
        case 'restart':
          issuing=false;step=undefined;term=undefined;force=undefined;pending=undefined;absent=undefined;break;
        case 'bootChanged':
          atomicJson(f.file,{...read(),bootId:'previous-boot'});issuing=false;absent=undefined;break;
        case 'handoff':owner=false;break;
        case 'transferred':case 'transferAtTerm':
          transferred=true;f.alter({releasedToUser:true});if(event==='transferAtTerm')await term!.send();break;
        case 'workerAlive':fresh();step=await inspect();break;
        case 'age59':{
          f.age(59);const step=await inspect();
          assert.equal(step?.kind,'wait');assert.ok(step.retryInMs>0&&step.retryInMs<=1001);break;
        }
        case 'ageUnknown':f.age(NaN);assert.equal(await inspect(),undefined);break;
        case 'overdue':{
          f.age(60.01);step=await inspect();
          if(step?.kind==='revoke')step.commit();break;
        }
        case 'commitTerm':case 'commitKill':{
          const action=await inspect();
          if(action?.kind==='term'&&event==='commitTerm')term=action.commit();
          if(action?.kind==='kill'&&event==='commitKill')force=action.commit();
          break;
        }
        case 'stopWorker':{
          const result=await term?.send();if(result)pending=result;break;
        }
        case 'process_stop_pending':pending?.();break;
        case 'grace4':case 'graceUnknown':case 'grace5':{
          const current=read(),gate=current.workerStart;
          if(gate?.stage==='revoking'&&gate.signal==='termPending'){
            gate.termAt=event==='graceUnknown'?undefined:hookClockMs()-(event==='grace4'?4000:5000);
            atomicJson(f.file,current);
            const action=await inspect();assert.equal(action?.kind,event==='grace5'?'kill':event==='grace4'?'wait':undefined);
          }
          break;
        }
        case 'forceWorker':await force?.send();break;
        case 'oldTerm':case 'oldKill':{
          const current=read();
          const stale={...current,launchId:randomUUID()};
          const op=await inspectClaudeChildStart(home,stale,()=>true,()=>true);
          assert.equal(op,undefined);break;
        }
        case 'groupAtKill':f.unreadable(false,true);await force!.send();break;
        case 'reusedPid':f.alter({identity:{...f.proof().identity,startedAt:'1'}});break;
        case 'oldRecord':f.alter({id:randomUUID()});break;
        case 'oldLaunch':f.alter({proof:{kind:'spawn',launchId:randomUUID()}});break;
        case 'wrongBoot':f.alter({bootId:'old-boot'});break;
        case 'noRecord':if(f.proof()&&existsSync(f.registry()))fs.unlinkSync(f.registry());break;
        case 'proofChanged':f.alter({releasedToUser:true});absent=undefined;break;
        case 'workerUnknown':case 'groupUnknown':case 'groupAlive':
          f.unreadable(event==='workerUnknown',event==='groupUnknown');
          step=await inspect();assert.equal(step,undefined);absent=undefined;break;
        case 'socketTimeout':await assert.rejects(childCall(home,read(),'status',{},50));break;
        case 'legacyDeath':case 'exactDeath':
          fresh();await f.exit();step=await inspect();
          if(step?.kind==='failed'){
            await pruneDeadProcessRecords(home);assert.ok(ownedProcesses(home).records.some(r=>r.id===f.proof().id));
          }
          break;
        case 'recordAtFail':{
          const second={...f.proof(),id:randomUUID()};
          const alternate=path.join(processRegistryDirectory(home),second.id+'.json');
          fs.unlinkSync(f.registry());atomicJson(alternate,second);
          try{assert.equal(step?.kind,'failed');assert.equal(step.commit(),undefined);}
          finally{fs.unlinkSync(alternate);f.alter({});}
          break;
        }
        case 'fail':if(step?.kind==='failed')step.commit();break;
        case 'absent':{
          fresh();
          const actual=read();
          if(owner&&!actual.workerStart&&['failed','stopped'].includes(actual.phase)&&(!actual.worker||await workerExited(actual)))
            absent=childGeneration(actual);
          break;
        }
        case 'claim':{
          const next=f.reservation(),claim=()=>claimClaudeWorker(home,peer,next,absent,()=>undefined);
          if(!absent){assert.throws(claim,{code:'claude_child_pending'});break;}
          claim();assert.notEqual(read().launchId,record.launchId);record=next;launch++;absent=undefined;issuing=true;
          previous=writer;writer=undefined;worker=undefined;step=undefined;term=undefined;force=undefined;pending=undefined;
          break;
        }
        default:assert.fail('缺少生产回放事件 '+event);
      }
      const actual=read(),gate=actual.workerStart;
      const phase=gate?.stage==='released'?'preBind':gate?.stage==='hostPossible'&&actual.phase==='failed'?'wrapperExit':
        gate?.stage??(actual.phase==='starting'?'legacy':actual.phase);
      assert.equal(phase,w.phase,event+' 启动阶段');
      assert.equal(launch,w.launch,event+' 认领次数');
      if(event==='spawn')id=undefined;
      if(event==='remember'||first.phase==='legacy')id=f.proof().id;
      if(gate&&'recordId' in gate)assert.equal(gate.recordId,id,event+' 登记号');
      if(gate?.stage==='revoking'){
        const persisted=w.signal.startsWith('kill')?'killCommitted':
          w.signal==='termPending'||w.signal==='graceExpired'?'termPending':w.signal?'termCommitted':undefined;
        assert.equal(gate.signal,persisted,event+' 停止提交');
      }
      if(f.proof()&&actual.worker){
        const signals=f.sent.filter(v=>v.pid===actual.worker!.pid);
        assert.equal(signals.filter(v=>v.signal==='SIGTERM').length,w.terms,event+' TERM 次数');
        assert.equal(signals.filter(v=>v.signal==='SIGKILL').length,w.kills,event+' KILL 次数');
      }
      assert.equal(existsSync(f.marker),false,'回放不得实际启动 Claude');
    }
  });
}

test('房间巡检只撤销原成员尚未核销的启动，换代和迟到的端点使授权失效',linux,async t=>{
  const f=await workerFixture(t),{home,store,read}=f;
  const broker=new Broker(store,f.config,{codex:new FakeAdapter(),claude:new ClaudeAdapter(f.config,home)} as unknown as Adapters,home);
  f.beforeCleanup(async()=>{await broker.stop();});
  const peer=store.updatePeer(f.peer.id,{owner:'nxbridge',sessionId:f.peer.sessionId,state:'offline'});
  const sender=store.register(registration('codex','worker-sender'));
  store.rooms.create([sender.id,peer.id]);
  const record=f.reservation(),engine=broker.managedRecovery;
  const incident=engine.observe(peer,store.cooperationFor(peer.id)!,undefined,{configHome:home});
  engine.claim(incident);engine.bindWorker(incident,record.launchId!);
  engine.settled(incident,Error('启动后失联'),true);
  claimClaudeWorker(home,peer,record,undefined,()=>undefined);
  await f.launch();grantClaudeWorker(home,record,await f.remember(),()=>{});f.age(70);
  const patrol=()=>lifecycle(broker).schedulePairedRecovery(peer.id,false);
  const key=managedRecoveryKey(peer.id),current=engine.get(peer.id)!;
  store.setSetting(key,{...current,membershipId:randomUUID()});
  await patrol();assert.equal(read().workerStart?.stage,'released');
  store.setSetting(key,current);
  const endpoint=registration('claude',peer.sessionId!,{cwd:home}).endpoint;
  store.saveEndpoint({...endpoint,peerId:peer.id,active:true,seenAt:Date.now()});
  await patrol();assert.equal(f.sent.length,0);
  store.deactivate(peer.id);
  await patrol();assert.deepEqual(f.sent.map(x=>x.signal),['SIGTERM']);
  await f.exit();await patrol();
  assert.equal(read().hostUnsubmitted,true);assert.equal(engine.get(peer.id)?.attempts.at(-1)?.state,'failed');
  assert.equal(existsSync(f.marker),false);
});

test('离房退役不把 worker 启动期和 TERM 宽限期算作失败，仍会升级停止',linux,async t=>{
  const f=await workerFixture(t),{home,store,read}=f;
  const broker=new Broker(store,f.config,{codex:new FakeAdapter(),claude:new ClaudeAdapter(f.config,home)} as unknown as Adapters,home);
  try{
    const peer=store.updatePeer(f.peer.id,{owner:'nxbridge',sessionId:f.peer.sessionId,state:'offline'});
    const record=f.reservation(),life=lifecycle(broker);
    claimClaudeWorker(home,peer,record,undefined,()=>undefined);
    await f.launch();grantClaudeWorker(home,record,await f.remember(),()=>{});
    const release=async()=>{await life.releaseOwned([peer.id]);return life.retirements()[peer.id];};
    for(const age of [0,30,60.1,61]){
      f.age(age);
      const now=Date.now(),pending=await release();
      assert.equal(pending?.attempts,0);
      assert.ok(pending.nextAt>=now&&pending.nextAt<=Date.now()+(age<60?60000-age*1000:5000)+1);
    }
    assert.deepEqual(f.sent.map(s=>s.signal),['SIGTERM']);
    const started=read(),gate=started.workerStart;
    assert.equal(gate?.stage,'revoking');assert.equal(gate.signal,'termPending');
    gate.termAt=hookClockMs()-5000;atomicJson(f.file,started);
    await release();await f.exit();
    assert.deepEqual(f.sent.map(s=>s.signal),['SIGTERM','SIGKILL']);
    if(life.retirements()[peer.id])assert.equal(await release(),undefined);
    assert.equal(existsSync(f.marker),false);
  }finally{await broker.stop();}
});

test('并发巡检按原授权撤销，只有 TERM 确切发出且超过宽限才停止同代 worker',linux,async t=>{
  const f=await workerFixture(t),{home,peer,read}=f,record=f.reservation();
  claimClaudeWorker(home,peer,record,undefined,()=>undefined);
  await f.launch();const proof=await f.remember();
  const allowed=grantClaudeWorker(home,record,proof,()=>{});
  const publish=claudeWorkerPublication(home,allowed),current=()=>true;
  f.age(70);
  let signalled=false;
  await assert.rejects(stopOwnedProcess(proof.identity,{deadline:Date.now()-1,posixSignalSent:()=>{signalled=true;}}),
    {code:'process_stop_pending'});
  assert.equal(signalled,false);
  await assert.rejects(ensureClaudeChild(home,f.config,peer),{code:'claude_child_pending',claudeWaitSince:record.launchStartedAt});
  assert.equal(await reconcileClaudeChildStart(home,read(),current,()=>false),undefined);
  assert.equal(f.sent.length,0);assert.equal(read().workerStart?.stage,'released');
  const patrol=()=>reconcileClaudeChildStart(home,read(),current,current);
  await Promise.all([patrol(),patrol()]);
  assert.deepEqual(f.sent.map(s=>s.signal),['SIGTERM']);
  const pending=read(),gate=pending.workerStart;
  assert.equal(gate?.stage,'revoking');assert.equal(gate.signal,'termPending');assert.ok(gate.termAt);
  allowed.workerStart={stage:'bound',recordId:proof.id};assert.equal(publish.save(),false);
  await patrol();assert.equal(f.sent.length,1);
  gate.termAt=hookClockMs()-5000;atomicJson(f.file,pending);
  await Promise.all([patrol(),patrol()]);
  assert.deepEqual(f.sent.map(s=>s.signal),['SIGTERM','SIGKILL']);
  await f.exit();
  if(read().phase==='starting')await patrol();
  assert.equal(read().phase,'failed');assert.equal(read().hostUnsubmitted,true);
  assert.ok(ownedProcesses(home).records.some(r=>r.id===proof.id),'退出证据保留到独立回收阶段');
  const halt=Error('已核验启动权限，停止在新 worker 创建之前');
  await assert.rejects(ensureClaudeChild(home,f.config,peer,undefined,undefined,()=>{
    assert.notEqual(read().launchId,record.launchId);assert.equal(read().workerStart?.stage,'reserved');throw halt;
  }),error=>error===halt);
});

for(const recovered of [true,false])test('TERM 已发出但排空期间进程身份不可读，提交时'+(recovered?'重新核实同代才开始宽限':'仍不可读则不授权升级'),linux,async t=>{
  const f=await workerFixture(t,{hideAfterTerm:true}),{home,peer,read}=f,record=f.reservation();
  claimClaudeWorker(home,peer,record,undefined,()=>undefined);
  await f.launch();const proof=await f.remember();
  grantClaudeWorker(home,record,proof,()=>{});f.age(65);
  const inspect=()=>inspectClaudeChildStart(home,read(),()=>true,()=>true);
  const revoke=await inspect();assert.equal(revoke?.kind,'revoke');assert.ok(revoke.commit());
  const term=await inspect();assert.equal(term?.kind,'term');
  const signal=term.commit();assert.ok(signal);
  const before=hookClockMs(),pending=await signal.send(),after=hookClockMs();
  assert.ok(pending);
  assert.equal(await ownedProcessState(proof.identity),'unknown');
  if(recovered)f.unreadable(false,false);
  pending();
  f.unreadable(false,false);
  assert.equal(pending(),undefined);
  const gate=read().workerStart;
  assert.equal(gate?.stage,'revoking');
  if(recovered){
    assert.equal(gate.signal,'termPending');
    assert.ok(gate.termAt!==undefined&&gate.termAt>=before&&gate.termAt<=after);
    assert.equal((await inspect())?.kind,'wait');
  }else{
    assert.equal(gate.signal,'termCommitted');assert.equal(gate.termAt,undefined);
    assert.equal(await inspect(),undefined);
  }
  assert.deepEqual(f.sent.map(s=>s.signal),['SIGTERM']);
});

for(const loss of ['authority','native','sealAfterTerm'] as const)test('停止意图已落盘后失去权限，原回调和重启均不得补发 '+loss,linux,async t=>{
  const f=await workerFixture(t),{home,peer,read}=f,record=f.reservation();
  claimClaudeWorker(home,peer,record,undefined,()=>undefined);
  await f.launch();const proof=await f.remember();
  grantClaudeWorker(home,record,proof,()=>{});f.age(65);
  let allowed=true;
  const inspect=()=>inspectClaudeChildStart(home,read(),()=>allowed,()=>true);
  const revoke=await inspect();assert.equal(revoke?.kind,'revoke');assert.ok(revoke.commit());
  const next=await inspect();assert.equal(next?.kind,'term');
  const signal=next.commit();assert.ok(signal);
  if(loss==='sealAfterTerm'){
    const pending=await signal.send();assert.ok(pending);
    allowed=false;assert.equal(pending(),undefined);
    allowed=true;assert.equal(pending(),undefined);
    const gate=read().workerStart;
    assert.equal(gate?.stage,'revoking');assert.equal(gate.signal,'termCommitted');
  }else{
    if(loss==='authority')allowed=false;
    else f.alter({native:proof.identity});
    await signal.send();
  }
  allowed=true;f.alter({});
  await signal.send();assert.equal(await inspect(),undefined);
  assert.deepEqual(f.sent.map(v=>v.signal),loss==='sealAfterTerm'?['SIGTERM']:[]);
  await f.exit();assert.equal((await reconcileClaudeChildStart(home,read(),()=>true))?.hostUnsubmitted,true);
});

test('armHost 先发布时旧撤销失效，原组消失和失败回执也不能重放宿主',linux,async t=>{
  const f=await workerFixture(t),{home,peer,read}=f,record=f.reservation();
  claimClaudeWorker(home,peer,record,undefined,()=>undefined);
  await f.launch();const proof=await f.remember();
  const state=grantClaudeWorker(home,record,proof,()=>{}),publisher=claudeWorkerPublication(home,state);
  state.workerStart={stage:'bound',recordId:proof.id};assert.ok(publisher.save());
  f.age(60.01);
  const revoke=await inspectClaudeChildStart(home,read(),()=>true,()=>true);
  assert.equal(revoke?.kind,'revoke');
  state.workerStart={stage:'hostPossible',recordId:proof.id};assert.ok(publisher.save());
  assert.equal(revoke.commit(),undefined);
  state.phase='failed';state.updatedAt+=1000;assert.ok(publisher.save());await f.exit();
  assert.equal(await reconcileClaudeChildStart(home,read(),()=>true,()=>true),undefined);
  const pending={code:'claude_child_pending',claudeWaitSince:record.launchStartedAt};
  await assert.rejects(stopClaudeChild(home,read()),pending);
  await assert.rejects(ensureClaudeChild(home,f.config,peer),pending);
  assert.deepEqual(f.sent,[]);assert.equal(read().workerStart?.stage,'hostPossible');
});

test('父方持久化精确派生记录后 worker 在绑定前退出，无需重启即核销同一次启动',linux,async t=>{
  const f=await setup(t),start=childProcess.spawn;
  let worker:ReturnType<typeof spawn>|undefined;
  t.mock.method(childProcess,'spawn',(...args:unknown[])=>{
    const child=Reflect.apply(start,childProcess,args) as ReturnType<typeof spawn>;
    if(Array.isArray(args[1])&&args[1].includes('claude-worker'))worker=child;
    return child;
  });syncBuiltinESMExports();
  t.after(()=>{t.mock.restoreAll();syncBuiltinESMExports();});
  let granted=false;
  await assert.rejects(ensureClaudeChild(f.home,f.config,f.peer,undefined,undefined,undefined,{releaseGuard:id=>{
    const record=claudeChild(f.home,f.peer.id)!;
    assert.equal(record.launchId,id);assert.equal(record.workerStart?.stage,'reserved');
    const proof=ownedProcesses(f.home).records.find(r=>r.proof.launchId===id);
    assert.equal(proof?.role,'claude-worker');assert.equal(proof?.identity.pid,worker?.pid);
    assert.ok(worker?.kill('SIGKILL'));granted=true;
  }}),{code:'claude_child_failed'});
  const failed=claudeChild(f.home,f.peer.id)!;
  assert.equal(granted,true);assert.equal(failed.hostUnsubmitted,true);assert.equal(failed.phase,'failed');
  assert.equal(failed.worker?.pid,worker?.pid);assert.equal(existsSync(f.marker),false);
});

test('同一成员重启使用新控制地址，不接管旧代次遗留的入口',linux,async t=>{
  const f=await setup(t),failure=new Error('尚未创建实际原生进程');
  const attempt=()=>ensureClaudeChild(f.home,f.config,f.peer,undefined,undefined,()=>{throw failure;});
  await assert.rejects(attempt(),error=>error===failure);
  const previous=claudeChild(f.home,f.peer.id)!;
  await assert.rejects(attempt(),error=>error===failure);
  const next=claudeChild(f.home,f.peer.id)!;
  assert.notEqual(next.launchId,previous.launchId);assert.notEqual(next.address,previous.address);
  assert.equal(next.sessionId,previous.sessionId);assert.ok(Buffer.byteLength(path.basename(next.address))<=24);
  assert.equal(existsSync(f.marker),false);
});

test('旧启动记录尚无 worker 身份时保留未知，不能把未填 PID 当成没有启动',linux,async t=>{
  const f=await setup(t);atomicJson(claudeChildFile(f.home,f.peer.id),f.record);
  await assert.rejects(ensureClaudeChild(f.home,f.config,f.peer),{code:'claude_child_pending'});
  assert.deepEqual(claudeChild(f.home,f.peer.id),f.record);assert.equal(existsSync(f.marker),false);
});

test('托管记录只有缺失才代表不存在，坏 JSON、未知版本和读取失败均保留未知',async t=>{
  const f=await setup(t),file=claudeChildFile(f.home,f.peer.id);
  assert.equal(claudeChild(f.home,f.peer.id),undefined);assert.equal(findClaudeChild(f.home,f.peer.sessionId),undefined);
  for(const content of ['{"private":"不能进入错误的内容',JSON.stringify({...f.record,version:2}),JSON.stringify({...f.record,peerId:'foreign-member'})]){
    writeFileSync(file,content,'utf8');
    for(const read of [()=>claudeChild(f.home,f.peer.id),()=>findClaudeChild(f.home,f.peer.sessionId,[f.peer.id])])
      assert.throws(read,error=>{assert.equal((error as {code:string}).code,'claude_child_unverified');assert.ok(!(error as Error).message.includes('不能进入错误的内容'));return true;});
    assert.equal(readFileSync(file,'utf8'),content);
  }
  atomicJson(file,f.record);
  const read=fs.readFileSync;
  t.mock.method(fs,'readFileSync',((name:fs.PathOrFileDescriptor,...options:any[])=>{
    if(name===file)throw Object.assign(new Error('权限拒绝'),{code:'EACCES'});
    return Reflect.apply(read,fs,[name,...options]);
  }) as typeof read);syncBuiltinESMExports();
  try{
    assert.throws(()=>claudeChild(f.home,f.peer.id),{code:'claude_child_unverified'});
    assert.throws(()=>findClaudeChild(f.home,f.peer.sessionId,[f.peer.id]),{code:'claude_child_unverified'});
  }finally{t.mock.restoreAll();syncBuiltinESMExports();}
  assert.deepEqual(claudeChild(f.home,f.peer.id),f.record);
});

test('无法核验旧托管记录时阻止另起 worker，原文件和原生入口均不改动',linux,async t=>{
  const f=await setup(t),file=claudeChildFile(f.home,f.peer.id),content='{"version":1,';writeFileSync(file,content,'utf8');
  let launches=0;
  await assert.rejects(ensureClaudeChild(f.home,f.config,f.peer,()=>{launches++;}),{code:'claude_child_unverified'});
  assert.equal(launches,0);assert.equal(existsSync(f.marker),false);assert.equal(readFileSync(file,'utf8'),content);
});

test('旧 worker 已认领控制通道时恢复它的身份，不创建第二份或覆盖活动会话',linux,async t=>{
  const f=await setup(t),native=await processIdentity(process.pid),active:ClaudeChildRecord={...f.record,phase:'active',worker:native,native,registration:registration('claude',f.peer.sessionId)};
  atomicJson(claudeChildFile(f.home,f.peer.id),f.record);await f.serve(active);
  const result=await ensureClaudeChild(f.home,f.config,f.peer);
  assert.equal(result.worker?.pid,native.pid);assert.equal(claudeChild(f.home,f.peer.id)?.phase,'active');assert.equal(existsSync(f.marker),false);
});

test('启动预检让出执行权后再核对记录，晚到的 worker 身份不能被新意图覆盖',linux,async t=>{
  const f=await setup(t),native=await processIdentity(process.pid),before={...f.record,phase:'failed' as const},active:ClaudeChildRecord={...f.record,phase:'active',worker:native,native,registration:registration('claude',f.peer.sessionId)};
  atomicJson(claudeChildFile(f.home,f.peer.id),before);
  await assert.rejects(ensureClaudeChild(f.home,f.config,f.peer,async()=>{atomicJson(claudeChildFile(f.home,f.peer.id),active);}),{code:'claude_child_pending'});
  assert.deepEqual(claudeChild(f.home,f.peer.id),active);assert.equal(existsSync(f.marker),false);
});

test('明确没有提交的 worker 启动失败可重试，失败回执只更新自己的启动意图',linux,async t=>{
  const f=await setup(t);atomicJson(claudeChildFile(f.home,f.peer.id),{...f.record,phase:'failed'});
  let previous:string|undefined;
  for(let attempt=0;attempt<2;attempt++){
    await assert.rejects(ensureClaudeChild(f.home,f.config,f.peer,undefined,undefined,async()=>{throw Error('创建前拒绝');}),/创建前拒绝/);
    const record=claudeChild(f.home,f.peer.id)!;assert.equal(record.phase,'failed');assert.ok(record.launchId);assert.notEqual(record.launchId,previous);previous=record.launchId;
  }
  assert.equal(existsSync(f.marker),false);
});

test('状态查询之后 worker 才退出时，先回收旧原生进程再另起 worker',linux,async t=>{
  const f=await setup(t);
  const idle=async(role:'claude-worker'|'claude-child')=>{
    const child=spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:'ignore'}),closed=once(child,'exit');await once(child,'spawn');
    const owned=await rememberOwnedChild(f.home,child,role,{peerId:f.peer.id});assert.ok(owned);
    t.after(async()=>{if(child.exitCode===null&&child.signalCode===null)child.kill();await closed;forgetOwnedProcess(owned);});
    return{child,closed,identity:owned.identity};
  };
  const worker=await idle('claude-worker'),native=await idle('claude-child');
  const record:ClaudeChildRecord={...f.record,phase:'starting',worker:worker.identity,native:native.identity};atomicJson(claudeChildFile(f.home,f.peer.id),record);

  const server=await listenBroker(f.home,async()=>{worker.child.kill('SIGKILL');await worker.closed;return record;},record.address);t.after(()=>server.close());
  const abort=Error('测试在实际派生 worker 前结束');let nativeAtLaunch:string|undefined;
  await assert.rejects(ensureClaudeChild(f.home,f.config,f.peer,async()=>{nativeAtLaunch=await ownedProcessState(native.identity);throw abort;}),error=>error===abort);
  assert.equal(nativeAtLaunch,'dead','另起 worker 前必须先回收旧 worker 留下的原生进程');
  assert.equal(existsSync(f.marker),false);
});

test('Linux 上次启动的托管记录只保留恢复资料，复用的 PID 不被探测或停止',linux,async t=>{
  const f=await setup(t),neighbor=spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:'ignore'}),closed=once(neighbor,'exit');
  await once(neighbor,'spawn');
  const owned=await rememberOwnedChild(f.home,neighbor,'host-control');assert.ok(owned);
  t.after(async()=>{await releaseOwnedProcess(owned);await closed;});
  const file=claudeChildFile(f.home,f.peer.id),previous:ClaudeChildRecord={...f.record,bootId:'previous-boot',phase:'active',native:owned.identity,
    registration:registration('claude',f.peer.sessionId)};
  const bootId=currentLinuxBootId();assert.ok(bootId);
  atomicJson(file,previous);
  const recovered=findClaudeChild(f.home,f.peer.sessionId,[f.peer.id])!;
  assert.equal(recovered.phase,'stopped');assert.equal(recovered.native,undefined);assert.equal(recovered.registration,undefined);
  await assert.rejects(childCall(f.home,previous,'status'),{code:'claude_child_offline'});
  assert.equal((await stopClaudeChild(f.home,previous)).phase,'released');
  assert.equal(liveProcess(owned.identity.pid),true);
  atomicJson(file,{...previous,phase:'user',foreground:owned.identity});
  await assert.rejects(ensureClaudeChild(f.home,f.config,f.peer),{code:'claude_handoff'});
  atomicJson(file,previous);
  const abort=Error('测试在实际派生 worker 前结束');
  await assert.rejects(ensureClaudeChild(f.home,f.config,f.peer,undefined,undefined,()=>{
    const intent=claudeChild(f.home,f.peer.id)!;
    assert.equal(intent.phase,'starting');assert.equal(intent.bootId,bootId);assert.equal(intent.sessionId,f.peer.sessionId);assert.equal(intent.hasSession,true);
    throw abort;
  }),error=>error===abort);
  assert.equal(liveProcess(owned.identity.pid),true);assert.equal(existsSync(f.marker),false);
});

test('Linux 旧托管文件没有启动代号时，保留无法核验的活进程且不另起副本',linux,async t=>{
  const f=await setup(t),neighbor=spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:'ignore'}),closed=once(neighbor,'exit');
  await once(neighbor,'spawn');const owned=await rememberOwnedChild(f.home,neighbor,'host-control');assert.ok(owned);
  t.after(async()=>{await releaseOwnedProcess(owned);await closed;});
  atomicJson(claudeChildFile(f.home,f.peer.id),{...f.record,phase:'active',native:owned.identity});
  await assert.rejects(ensureClaudeChild(f.home,f.config,f.peer),{code:'claude_child_orphan'});
  await assert.rejects(stopClaudeChild(f.home,claudeChild(f.home,f.peer.id)!),{code:'claude_child_orphan'});
  assert.equal(liveProcess(owned.identity.pid),true);assert.equal(existsSync(f.marker),false);
  const legacy=await recordOwnedProcess(f.home,{role:'host-control',identity:owned.identity,parent:await processIdentity(process.pid),peerId:f.peer.id,proof:{kind:'spawn'}});
  t.after(()=>forgetOwnedProcess(legacy));delete legacy.bootId;atomicJson(path.join(processRegistryDirectory(f.home),legacy.id+'.json'),legacy);
  atomicJson(claudeChildFile(f.home,f.peer.id),{...f.record,phase:'active',native:owned.identity});
  await assert.rejects(ensureClaudeChild(f.home,f.config,f.peer),{code:'claude_child_orphan'});
  await assert.rejects(stopClaudeChild(f.home,claudeChild(f.home,f.peer.id)!),{code:'claude_child_orphan'});
  assert.equal(liveProcess(owned.identity.pid),true,'旧归属记录同样缺少启动代号时不能绕过原生停止边界');
  assert.equal(claudeChild(f.home,f.peer.id)?.phase,'active');assert.equal(existsSync(f.marker),false);
});

test('Claude 停止应答后只在原期限内复核未退出的持有者，持续未知不重发也不放行',linux,async t=>{
  const f=await setup(t),worker=await processIdentity(process.pid),native={...worker,pid:2147483647};
  const record:ClaudeChildRecord={...f.record,phase:'failed',worker,native};
  let replied=false,persistent=false,reads=0,requests=0,signals=0,now=1000;
  const server=await listenBroker(f.home,async method=>{
    assert.equal(method,'stop');requests++;replied=true;
    return{...record,phase:'released'};
  },record.address);
  f.beforeCleanup(async()=>{t.mock.restoreAll();await server.close();});
  t.mock.method(performance,'now',()=>now);
  const kill=process.kill;
  t.mock.method(process,'kill',(pid:number,signal?:number|NodeJS.Signals)=>{
    if(pid!==worker.pid&&pid!==native.pid)return kill(pid,signal);
    if(signal!==0){signals++;return false;}
    if(!replied)return kill(pid,signal);

    if(pid===native.pid){
      reads++;
      if(persistent)now+=4000;
      if(persistent||reads===1)throw Object.assign(Error('无法核验'),{code:'EIO'});
    }
    throw Object.assign(Error('已经退出'),{code:'ESRCH'});
  });
  assert.equal((await stopClaudeChild(f.home,record)).phase,'released');
  assert.equal(reads,2);
  replied=false;persistent=true;reads=0;
  await assert.rejects(stopClaudeChild(f.home,record),{code:'process_identity_unknown'});
  assert.equal(reads,1);assert.equal(requests,2);assert.equal(signals,0);
});

test('Linux 升级后仍通过存活旧 worker 的原控制通道停止未带启动代号的进程',linux,async t=>{
  const f=await setup(t),worker=spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:'ignore'}),closed=once(worker,'exit');
  await once(worker,'spawn');const owned=await rememberOwnedChild(f.home,worker,'claude-worker',{peerId:f.peer.id});assert.ok(owned);
  t.after(async()=>{if(worker.exitCode===null&&worker.signalCode===null)worker.kill();await closed;forgetOwnedProcess(owned);});
  delete owned.bootId;atomicJson(path.join(processRegistryDirectory(f.home),owned.id+'.json'),owned);
  const legacy:ClaudeChildRecord={...f.record,phase:'active',worker:owned.identity,native:owned.identity};atomicJson(claudeChildFile(f.home,f.peer.id),legacy);
  let requests=0;
  const server=await listenBroker(f.home,async method=>{
    assert.equal(method,'stop');requests++;worker.kill();await closed;
    return{...legacy,phase:'stopped'};
  },legacy.address);t.after(()=>server.close());
  const result=await stopClaudeChild(f.home,legacy);assert.equal(result.phase,'stopped');assert.equal(requests,1);assert.equal(liveProcess(owned.identity.pid),false);
});
