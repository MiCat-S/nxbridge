import test,{type TestContext} from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {existsSync,mkdirSync,readFileSync,unlinkSync,writeFileSync} from 'node:fs';
import path from 'node:path';
import type {ClaudeNativeRetirement} from '../storage/process-retirements.js';
import {ownedProcessState} from '../process/process-stop.js';
import {Store} from '../storage/store.js';
import {DEFAULT_CONFIG} from '../config/defaults.js';
import {ClaudeAdapter,nativeStopSubmitted} from '../hosts/claude/adapter.js';
import {saveClaudeBackground} from '../hosts/claude/claude-capability.js';
import {resumeSource,type NativeAgent} from '../hosts/claude/native-recovery.js';
import {assertNativeSnapshot,captureNativeProcess,nativeOwnership,saveNativeOwnership,forgetNativeOwnership,submitNativeLaunch,type NativeOwnership} from '../process/owned-native.js';
import {processRegistryDirectory,ownedProcesses,recordOwnedProcess,forgetOwnedProcess,currentLinuxBootId} from '../process/owned-processes.js';
import {processIdentity,type ProcessIdentity} from '../process/process.js';
import {currentWindowScope,prepareWindowScope} from '../process/window-scope.js';
import {atomicJson} from '../shared/files.js';
import {BridgeError} from '../shared/errors.js';
import {Broker,type Adapters} from '../broker/coordinator.js';
import {managedRecoveryKey} from '../broker/recovery/managed-recovery.js';
import {FakeAdapter} from './support/fake-adapter.js';
import {lifecycle} from './support/broker-fixture.js';
import {temporaryDirectory} from './support/temporary.js';
import {modelTraces} from './support/model-traces.js';

interface Replay {
  worker:{phase:string};
  wait:{phase:string;revision:number;fresh:boolean;mature:boolean};
  stop:{phase:string;sends:number;proof:string;records:boolean};
}
const recoveryWaiting={code:'claude_native_recovery_waiting'};
const changed={code:'incident_changed'};
const dead={pid:2147483647,startedAt:'1'};


async function setup(t:TestContext){
  const tmp=temporaryDirectory(),home=tmp.directory,store=new Store(':memory:'),sessionId=randomUUID();
  const supervisor=await processIdentity(process.pid),daemon=path.join(home,'daemon.status.json');
  const peer={...store.placeholder('claude',home),owner:'nxbridge' as const,sessionId};
  const entry=path.join(home,'fixture.cjs'),config={...DEFAULT_CONFIG,claudeHome:home,claudeCommand:[process.execPath,entry]};
  const history=path.join(home,'projects','fixture');mkdirSync(history,{recursive:true});mkdirSync(path.join(home,'run'));
  writeFileSync(path.join(history,sessionId+'.jsonl'),JSON.stringify({type:'user',version:'2.1.328',sessionId})+'\n','utf8');
  writeFileSync(entry,"if(process.argv.includes('--version'))console.log('2.1.328 (Claude Code)');else process.exitCode=1;",'utf8');
  saveClaudeBackground(home,config,{available:true,checkedAt:Date.now()});
  const register=(identity:ProcessIdentity)=>atomicJson(daemon,{supervisorPid:identity.pid,supervisorProcStart:identity.procStartFt??identity.procStart});
  register(supervisor);
  const proof:NativeOwnership={version:1,id:randomUUID(),peerId:peer.id,sessionId,home,configHome:home,configHomeExplicit:true,
    executable:entry,phase:'bound',handle:'12f04bc3',createdAt:Date.now(),native:dead,bootId:currentLinuxBootId()};
  const read=()=>nativeOwnership(home,peer.id,{includePreviousBoot:true});
  const generation={launchId:proof.id,sessionId,configHome:home,handle:proof.handle!,bootId:proof.bootId,native:dead};
  const target={...generation,supervisor:{pid:supervisor.pid,startedAt:supervisor.startedAt}};
  const incidentId=randomUUID(),submitted=()=>nativeStopSubmitted(home,peer.id,sessionId,incidentId);
  const committed={...proof,recoveryStop:{incidentId,target}};
  const row=(state:string):NativeAgent=>({id:generation.handle,sessionId,kind:'background',state});
  const fixture={
    agents:[row('working')],sends:0,commits:0,reads:0,claims:0,inventory:async()=>{},
    adapter:new ClaudeAdapter(config,home),
  };
  const claimed=Error('核验新启动意图后停止');
  const restart=()=>{
    fixture.adapter.close();
    const adapter=fixture.adapter=new ClaudeAdapter(config,home);
    adapter.list=async()=>fixture.agents;
    Object.assign(adapter,{
      officialNativeInventory:async(_scope:unknown,observed:ProcessIdentity)=>{
        fixture.reads++;await fixture.inventory();
        return{agents:fixture.agents,supervisor:observed,launch:{}};
      },
      stopOfficialNativeReservation:async(_scope:unknown,_launch:unknown,submit:()=>void)=>{
        submit();assert.equal(submitted(),true);fixture.sends++;
        return '';
      },
      submitLaunch:async(_peer:unknown,intent:NativeOwnership,_launch:unknown,args:string[])=>{
        fixture.claims++;assert.deepEqual(args,['--resume',sessionId,'--bg']);
        assert.equal(intent.sessionId,sessionId);assert.equal(intent.configHome,home);assert.equal(intent.executable,entry);
        assert.equal(read()?.id,intent.id);assert.notEqual(intent.id,proof.id);throw claimed;
      },
    });
  };
  const stop=(revision:string,check?:()=>void)=>fixture.adapter.stopStalledReservation(peer,incidentId,revision,()=>{
    assert.equal(submitted(),true);
    fixture.commits++;
  },check);
  const owned=async(pid=dead.pid)=>recordOwnedProcess(home,{role:'claude-native',peerId:peer.id,sessionId,configHome:home,
    handle:generation.handle,identity:pid===supervisor.pid?supervisor:{...supervisor,...dead,pid},proof:{kind:'native-session',launchId:proof.id}});
  const peek=()=>fixture.adapter.restartStopOffer(peer.id)?.evidence_revision;
  const retired:string[]=[];
  const wake=()=>fixture.adapter.wake(peer,undefined,undefined,undefined,{retiredStop:id=>{
    assert.equal(read(),undefined);
    retired.push(id);
  }});
  const release=()=>fixture.adapter.release(peer,undefined,{generation:{...generation,kind:'native',peerId:peer.id},observeStopOnly:true,
    guard:()=>{},settled:receipt=>fixture.adapter.cleanupNativeRetirement(peer.id,generation,receipt!,()=>{})});
  t.after(async()=>{
    fixture.adapter.close();store.close();
    const current=read();if(current)forgetNativeOwnership(current);
    for(const record of ownedProcesses(home).records)forgetOwnedProcess(record);
    await tmp.cleanup();
  });
  restart();saveNativeOwnership(proof);
  const recoveryFile=path.join(home,'run','claude-recovery-'+peer.id+'.json');
  return{store,config,fixture,peer,home,daemon,register,read,proof,target,generation,committed,row,restart,stop,owned,peek,wake,release,submitted,claimed,retired,recoveryFile};
}

for(const [name,frames] of modelTraces<Replay>('nativeRecovery')){
  const first=frames[0]!.state;
  if(first.worker.phase!=='none')continue;
  test('Quint 逐帧回放 Claude 原生停止与退出核验 '+name,async t=>{
    const f=await setup(t),{fixture,peer,home,read,wake,row,peek,stop}=f;
    t.mock.timers.enable({apis:['Date'],now:Date.now()});
    const original=await f.owned(),incident=f.committed.recoveryStop.incidentId;
    const revisions=new Map<number,string>();
    let approval='',scope=true,previous=first,verified:NonNullable<ClaudeNativeRetirement['settled']>|undefined;
    let generation=f.generation,initialRows:NativeAgent[]|undefined,missing=false;
    if(first.stop.proof==='ordinary')saveNativeOwnership({...f.proof,stopReceipt:f.target});
    else if(first.stop.phase!=='none'){
      const target={...f.target,supervisor:{...dead,pid:dead.pid-1}};
      saveNativeOwnership({...f.proof,recoveryStop:{incidentId:incident,target},
        ...(first.stop.proof==='confirmed'?{stopReceipt:target}:{})});
    }
    const pending=async()=>{
      await assert.rejects(wake(),recoveryWaiting);
      assert.ok(read()?.recoveryStop);assert.equal(fixture.claims,0);
    };
    const observe=()=>fixture.adapter.release(peer,undefined,{generation:{...generation,kind:'native',peerId:peer.id},
      observeStopOnly:true,guard:()=>{},settled:receipt=>{verified=receipt;}});
    const secondRead=(next:()=>Promise<void>)=>{
      let count=0;
      fixture.inventory=async()=>{if(++count===2)await next();};
    };
    const guard=()=>{if(!scope)throw Object.assign(Error('成员已更换'),changed);};
    let cursor=0;
    const checkFrame=()=>{
      const {state,event}=frames[cursor]!,{wait,stop:s}=state;
      assert.equal(fixture.sends,s.sends,event+' 发送次数');
      if(s.phase==='none'){
        if(wait.phase!=='withdrawn'){
          const revision=peek();
          if(wait.fresh&&wait.mature){
            assert.ok(revision,event);
            const known=revisions.get(wait.revision);
            if(known)assert.equal(revision,known,event);
            else{assert.ok(!Array.from(revisions.values()).includes(revision));revisions.set(wait.revision,revision);}
          }else assert.equal(revision,undefined,event);
        }else if(scope&&event!=='supervisorChanged')assert.equal(peek(),undefined,event);
        assert.equal(read()?.recoveryStop,undefined,event);
      }else if(s.proof!=='none'){
        assert.equal(!!read()?.stopReceipt,['ordinary','confirmed'].includes(s.proof),event);
        assert.equal(f.submitted(),s.proof!=='ordinary',event);
        assert.equal(ownedProcesses(home).records.some(r=>r.id===original.id),s.records,event);
      }else if(s.phase!=='claimed'){
        assert.equal(read(),undefined,event);
        assert.equal(resumeSource(home,peer.id,peer.sessionId)?.executable,f.proof.executable,event);
        assert.equal(ownedProcesses(home).records.length,0,event);
      }
      assert.equal(fixture.claims,Number(s.phase==='claimed'),event);
      previous=state;
    };

    const arm=async()=>{
      const finish=Error('投影前中断'),lost=Error('发送结果未知');
      const adapter=fixture.adapter;
      const snapshot=readFileSync(f.recoveryFile,'utf8');
      assert.doesNotMatch(snapshot,/任务正文|其他任务/);
      Object.assign(adapter,{stopOfficialNativeReservation:async(_scope:unknown,_launch:unknown,submit:()=>void)=>{
        submit();
        assert.equal(frames[++cursor]?.event,'send');
        fixture.sends++;checkFrame();
        if(frames[cursor+1]?.event!=='ack')throw lost;
      }});
      try{
        await adapter.stopStalledReservation(peer,incident,approval,()=>{
          checkFrame();
          if(frames[cursor+1]?.event!=='project')throw finish;
          cursor++;fixture.commits++;checkFrame();
        },guard);
        assert.equal(frames[++cursor]?.event,'ack');
      }catch(error){
        if(error!==finish&&error!==lost)throw error;
        assert.ok(!read()?.stopReceipt);
        if(error===finish)assert.equal(fixture.commits,0);
        if(frames[cursor+1]?.event===(error===finish?'projectionFailed':'lostAck'))cursor++;
      }
    };
    for(;cursor<frames.length;cursor++){
      const {event,state}=frames[cursor]!;
      const phase=state.stop.phase;
      switch(event){
        case 'init':case 'preview':case 'ask':case 'approve':
          if(event==='approve'&&state.wait.phase==='approved')approval=peek()!;
          break;
        case 'working':case 'blocked':
          fixture.agents=[{...row(event),status:'idle'}];
          await assert.rejects(wake(),state.wait.fresh&&state.wait.mature?recoveryWaiting:{code:'claude_start_pending'});
          break;
        case 'minute':t.mock.timers.tick(60_000);break;
        case 'volatile':
          Object.assign(fixture.agents.find(agent=>agent.sessionId===peer.sessionId)!,{title:'清单中的任务正文',updatedAt:Date.now()});
          fixture.agents.unshift({...row('working'),sessionId:randomUUID(),id:'其他任务'});break;
        case 'check':{

          const checked=Error('首读完成');
          if(state.wait.phase==='first')await assert.rejects(stop(approval,()=>{throw checked;}),error=>error===checked);
          else await assert.rejects(stop(approval,guard),changed);
          break;
        }
        case 'memberChanged':scope=false;break;
        case 'restart':
          f.restart();approval='';verified=undefined;initialRows=undefined;break;
        case 'arm':
          if(phase==='armed')await arm();
          else if(approval)await assert.rejects(stop(approval,guard),changed);
          break;
        case 'send':case 'oldApproval':case 'project':case 'ack':
          if(state.stop.proof!=='none')await assert.rejects(stop(approval||'旧确认'),changed);
          break;
        case 'running':fixture.agents=[row('working')];await pending();break;
        case 'hasPid':fixture.agents=[{...row('done'),pid:1}];await pending();break;
        case 'hasStatus':fixture.agents=[{...row('done'),status:'idle'}];await pending();break;
        case 'ambiguous':
          fixture.agents=[row('done'),row('done')];await pending();
          fixture.agents=[{...row('done'),id:'其他预约'}];await pending();break;
        case 'unreadable':atomicJson(f.daemon,{supervisorPid:1});await pending();break;
        case 'done':case 'empty':case 'stopped':case 'noSupervisor':{
          const rows=event==='empty'||event==='noSupervisor'?[]:[row(event)];
          if(phase==='first'||phase==='missingFirst'){
            if(previous.stop.phase==='missingDead'&&event!=='noSupervisor'){

              const identity=await processIdentity(process.pid);
              const adapter=fixture.adapter as unknown as {retirementInventory(...args:unknown[]):Promise<unknown>};
              const inventory=adapter.retirementInventory.bind(adapter);
              let reads=0;
              adapter.retirementInventory=async(...args:unknown[])=>{
                const result=await inventory(...args);
                if(++reads===1)f.register(identity);
                return result;
              };
              fixture.agents=rows;await pending();assert.equal(reads,2);f.restart();
            }
            missing=event==='noSupervisor';
            if(missing&&existsSync(f.daemon))unlinkSync(f.daemon);
            initialRows=fixture.agents=rows;
          }else if(phase==='verified'){
            assert.ok(initialRows);fixture.agents=initialRows;
            if(!missing)secondRead(async()=>{fixture.agents=rows;});
            await observe();assert.ok(verified);
            fixture.inventory=async()=>{};initialRows=undefined;
          }else{
            fixture.agents=rows;
            await assert.rejects(observe(),{code:'claude_native_retirement_waiting'});
          }
          break;
        }
        case 'oldBootProof':case 'allDead':
          for(const record of ownedProcesses(home).records)assert.equal(await ownedProcessState(record.identity),'dead');
          break;
        case 'liveProcess':case 'currentUnknown':{
          const live=await f.owned(process.pid);
          if(event==='currentUnknown'){

            const identity={...live.identity,startedAt:'unknown'};
            assert.equal(await ownedProcessState(identity),'unknown');
            atomicJson(path.join(processRegistryDirectory(home),live.id+'.json'),{...live,identity});
          }
          await pending();forgetOwnedProcess(live);initialRows=undefined;break;
        }
        case 'newRecord':
          secondRead(async()=>{await f.owned(dead.pid-2);});
          await pending();fixture.inventory=async()=>{};initialRows=undefined;break;
        case 'bootChanged':{
          if(process.platform==='linux'){
            const proof=read()!,recoveryStop=proof.recoveryStop!,bootId='previous-boot';
            saveNativeOwnership({...proof,bootId,recoveryStop:{...recoveryStop,target:{...recoveryStop.target!,bootId}}});
            generation={...generation,bootId};
          }
          f.register(await processIdentity(process.ppid));
          f.restart();initialRows=undefined;break;
        }
        case 'supervisorChanged':{
          const next=await processIdentity(process.ppid);
          if(previous.stop.phase==='dead'){
            secondRead(async()=>{f.register(next);});
            await pending();fixture.inventory=async()=>{};initialRows=undefined;
          }else f.register(next);
          break;
        }
        case 'partialCleanup':case 'cleanup':
          if(previous.stop.phase==='verified'){
            assert.ok(verified);
            const clean=()=>fixture.adapter.cleanupNativeRetirement(peer.id,generation,verified!,()=>{
              if(event==='partialCleanup'&&!ownedProcesses(home).records.some(r=>r.id===original.id))throw Error('进程记录刚清理，协调器退出');
            });
            if(event==='partialCleanup')assert.throws(clean,/进程记录刚清理/);else clean();
            verified=undefined;
          }else assert.equal(verified,undefined);
          break;
        case 'freshAbsence':{
          const after=Error('已复查原生退出，尚未启动');
          fixture.adapter.list=async()=>{throw after;};
          await assert.rejects(wake(),{...recoveryWaiting,cause:after});
          assert.equal(f.retired.at(-1),incident);fixture.adapter.list=async()=>fixture.agents;break;
        }
        case 'oldExpected':
          assert.throws(()=>assertNativeSnapshot(home,peer.id,f.proof),{code:'process_record_changed'});break;
        case 'successor':fixture.agents=[row('working')];await assert.rejects(wake(),recoveryWaiting);break;
        case 'claimChild':case 'claim':
          if(phase==='claimed'&&previous.stop.phase!=='claimed'){
            if(existsSync(f.daemon))unlinkSync(f.daemon);
            if(event==='claimChild'&&process.platform==='linux'){
              saveClaudeBackground(home,f.config,{available:false,checkedAt:Date.now()});
              await assert.rejects(fixture.adapter.wake(peer,undefined,undefined,(_cause,id)=>{
                assert.ok(id);assert.equal(read(),undefined);fixture.claims++;throw f.claimed;
              }),error=>error===f.claimed);
            }else{
              await assert.rejects(wake(),error=>error===f.claimed);
              assert.equal(read()?.phase,'intent');
            }
          }else if(phase==='pending')await pending();
          else if(phase==='detached')await assert.rejects(wake(),recoveryWaiting);
          break;
        default:assert.fail('未回放的原生事件 '+event);
      }
      checkFrame();
    }
  });
}

test('巡检在途和清单暂不可用时不撤销确认，第二次核验失败后须从头复核',async t=>{
  const {fixture,peer,wake,peek,stop,read}=await setup(t);
  t.mock.timers.enable({apis:['Date'],now:Date.now()});
  await assert.rejects(wake(),{code:'claude_start_pending'});
  t.mock.timers.tick(60000);
  const revision=peek();assert.ok(revision);
  const revoked=()=>fixture.adapter.restartStopChanged(peer.id,revision);
  fixture.adapter.list=async()=>{
    assert.equal(peek(),revision);assert.equal(revoked(),false);
    await assert.rejects(stop(revision),{code:'restart_in_progress'});
    throw Error('暂时不可读');
  };
  await assert.rejects(wake(),/暂时不可读/);
  assert.equal(peek(),undefined);assert.equal(revoked(),false);
  fixture.inventory=async()=>{if(fixture.reads===2)throw Error('复查失败');};
  await assert.rejects(stop(revision),{code:'claude_native_retirement_waiting'});
  assert.equal(peek(),undefined);assert.equal(revoked(),false);assert.equal(read()?.recoveryStop,undefined);
  await stop(revision);
  assert.equal(fixture.reads,4);assert.equal(fixture.sends,1);assert.equal(fixture.commits,1);
});

test('短暂歧义保留等待起点，明确撤销或切换引导代次时重启也不能复用原确认',async t=>{
  await prepareWindowScope();
  const {fixture,peer,peek,wake,stop,register,restart,daemon,row,recoveryFile}=await setup(t);
  t.mock.timers.enable({apis:['Date'],now:Date.now()});
  await assert.rejects(wake(),{code:'claude_start_pending'});
  t.mock.timers.tick(60000);
  const revision=peek();assert.ok(revision);
  fixture.agents=[row('working'),row('working')];
  await assert.rejects(wake(),recoveryWaiting);
  assert.equal(peek(),undefined);assert.equal(fixture.adapter.restartStopChanged(peer.id,revision),false);
  fixture.agents.pop();atomicJson(daemon,{supervisorPid:1});
  await assert.rejects(wake(),recoveryWaiting);
  assert.equal(peek(),undefined);assert.equal(fixture.adapter.restartStopChanged(peer.id,revision),false);
  register(await processIdentity(process.pid));
  await assert.rejects(wake(),recoveryWaiting);assert.equal(peek(),revision);
  const previous=JSON.parse(readFileSync(recoveryFile,'utf8'));
  unlinkSync(daemon);
  await assert.rejects(stop(revision),changed);
  restart();assert.equal(fixture.adapter.restartStopChanged(peer.id,revision),true);
  register(await processIdentity(process.pid));
  await assert.rejects(wake(),{code:'claude_start_pending'});
  t.mock.timers.tick(60000);assert.notEqual(peek(),revision);
  if(previous.scope){
    if(previous.scope.domain==='windows')previous.scope.uptime+=3600;
    else previous.scope.bootId=randomUUID();
    atomicJson(recoveryFile,previous);restart();
    assert.equal(fixture.adapter.restartStopChanged(peer.id,revision),true);
    await assert.rejects(stop(revision),changed);
  }
  assert.equal(fixture.sends,0);
});

test('已提交的停止目标不能被迟到的注册或冲突回执替换',async t=>{
  const f=await setup(t),{target,committed,row,read}=f;
  saveNativeOwnership(committed);
  await assert.rejects(captureNativeProcess(f.proof,{...row('working'),pid:process.pid}),recoveryWaiting);
  assert.deepEqual(read()?.recoveryStop?.target,JSON.parse(JSON.stringify(target)));
  const conflict={...target,supervisor:dead};
  saveNativeOwnership({...committed,stopReceipt:conflict});
  f.fixture.agents=[];
  await assert.rejects(f.wake(),recoveryWaiting);
  assert.throws(f.submitted,{code:'claude_native_retirement_waiting'});
  assert.equal(read()?.stopReceipt?.supervisor.pid,dead.pid);assert.equal(f.fixture.sends,0);
});

for(const approved of [false,true])test('退役原预约后重入同一会话，'+(approved?'保留已提交停止的接续来源':'撤销普通等待'),async t=>{
  const f=await setup(t),{fixture,peer,home,wake,peek,recoveryFile}=f;
  t.mock.timers.enable({apis:['Date'],now:Date.now()});
  await assert.rejects(wake(),{code:'claude_start_pending'});
  t.mock.timers.tick(60000);
  const revision=peek();assert.ok(revision);assert.ok(existsSync(recoveryFile));
  if(approved){
    await f.stop(revision);
    assert.equal(existsSync(recoveryFile),false);
    fixture.agents=[f.row('done')];
    await f.release();
  }else{
    fixture.agents=[f.row('stopped')];
    await fixture.adapter.release(peer);
  }
  assert.equal(f.read(),undefined);assert.equal(peek(),undefined);
  assert.equal(existsSync(recoveryFile),approved);
  assert.equal(resumeSource(home,peer.id,peer.sessionId)?.incidentId,approved?f.committed.recoveryStop.incidentId:undefined);
  f.restart();
  await assert.rejects(f.stop(revision),changed);
  unlinkSync(f.daemon);
  const incidentId=f.committed.recoveryStop.incidentId;
  await assert.rejects(fixture.adapter.wake(peer,undefined,undefined,undefined,{submittedStopId:randomUUID()}),recoveryWaiting);
  assert.equal(f.read(),undefined);
  await assert.rejects(fixture.adapter.wake(peer,undefined,undefined,undefined,{
    submittedStopId:approved?incidentId:undefined,retiredStop:id=>f.retired.push(id),
  }),error=>error===f.claimed);
  assert.equal(fixture.claims,1);assert.equal(fixture.sends,Number(approved));
  assert.deepEqual(f.retired,approved?[f.committed.recoveryStop.incidentId]:[]);
});

test('旧版遗留的等待不授予停止或接续权限，核实归属、进程和原生清单后解除阻塞',async t=>{
  const f=await setup(t),{fixture,peer,home,wake,row}=f;
  await assert.rejects(wake(),{code:'claude_start_pending'});
  forgetNativeOwnership(f.proof);
  f.restart();
  assert.equal(resumeSource(home,peer.id,peer.sessionId),undefined);assert.equal(f.submitted(),false);
  await assert.rejects(fixture.adapter.wake(peer,undefined,undefined,undefined,{submittedStopId:randomUUID()}),recoveryWaiting);
  for(const entries of [[row('working')],[row('done')],[{...row('stopped'),id:'其他预约'}]]){
    fixture.agents=entries;await assert.rejects(wake(),recoveryWaiting);
  }
  fixture.agents=[];
  const live=await f.owned(process.pid);
  await assert.rejects(wake(),recoveryWaiting);
  forgetOwnedProcess(live);
  atomicJson(f.daemon,{supervisorPid:1});
  await assert.rejects(wake(),recoveryWaiting);
  f.register(await processIdentity(process.pid));
  assert.equal(f.read(),undefined);assert.equal(fixture.claims,0);assert.ok(existsSync(f.recoveryFile));

  fixture.adapter.list=async()=>{unlinkSync(f.daemon);return[];};
  await assert.rejects(wake(),error=>error===f.claimed);
  assert.equal(fixture.claims,1);assert.equal(fixture.sends,0);assert.deepEqual(f.retired,[]);
});

test('清单复核期间发布新代次，旧等待不能覆盖新归属或再次停止',async t=>{
  const f=await setup(t),{fixture,wake,proof}=f;
  await assert.rejects(wake(),{code:'claude_start_pending'});
  forgetNativeOwnership(proof);
  f.restart();
  const successor={...proof,id:randomUUID()};
  fixture.agents=[];
  fixture.inventory=async()=>saveNativeOwnership(successor);
  await assert.rejects(wake(),{code:'process_record_changed'});
  assert.equal(f.read()?.id,successor.id);assert.equal(fixture.claims,0);assert.equal(fixture.sends,0);
});

test('旧版等待中已见过的控制器仍存活，删除进程账本也不能推断退出',async t=>{
  const f=await setup(t),live=await f.owned(process.pid);
  await assert.rejects(f.wake(),{code:'claude_start_pending'});
  forgetNativeOwnership(f.proof);forgetOwnedProcess(live);
  f.restart();f.fixture.agents=[];
  await assert.rejects(f.wake(),recoveryWaiting);
  assert.equal(f.read(),undefined);assert.equal(f.fixture.sends,0);assert.equal(f.fixture.claims,0);
});

test('停止回执观察期间原生权限撤销，保留原错误和未结算归属',async t=>{
  const f=await setup(t);
  saveNativeOwnership(f.committed);
  f.fixture.agents=[f.row('done')];
  for(const code of ['handoff_retry','handoff_sealed','session_changed','member_disabled','retirement_authority_changed']){
    const error=new BridgeError(code,'资格已经改变');
    await assert.rejects(f.fixture.adapter.wake(f.peer,undefined,undefined,undefined,{releaseGuard:()=>{throw error;}}),e=>e===error);
    assert.ok(f.submitted());assert.equal(f.fixture.claims,0);
  }
});

for(const interrupted of [false,true])test('离房后核销原生停止，按同一事故解除保管 '+(interrupted?'清理后中断':'直接完成'),async t=>{
  const f=await setup(t),{store,home,fixture,peer:{id}}=f;
  const broker=new Broker(store,f.config,{codex:new FakeAdapter(),claude:fixture.adapter} as unknown as Adapters,home);
  try{
    const peer=store.updatePeer(id,{owner:'nxbridge',sessionId:f.peer.sessionId,state:'offline'});
    const engine=broker.managedRecovery,life=lifecycle(broker);
    const incident=engine.observe(peer,{id:randomUUID()},undefined,{configHome:home});
    store.setSetting(managedRecoveryKey(id),{...incident,id:f.committed.recoveryStop.incidentId,state:'blocked',detached:true,claudeStop:'submitted'});
    saveNativeOwnership(f.committed);fixture.agents=[f.row('done')];
    if(interrupted){
      const crash=t.mock.method(engine,'retiredClaudeStop',()=>{throw Error('清理后中断');});
      assert.ok((await life.releaseOwned([id])).length);
      assert.equal(f.read(),undefined);assert.equal(engine.get(id)?.claudeStop,'submitted');
      crash.mock.restore();
    }
    assert.deepEqual(await life.releaseOwned([id]),[]);
    assert.equal(engine.get(id)?.state,'closed');assert.equal(engine.get(id)?.claudeStop,undefined);
    assert.equal(fixture.sends,0);assert.ok(f.submitted());
    assert.equal(engine.observe({...peer,sessionId:randomUUID()},{id:randomUUID()}).state,'pending');
  }finally{await broker.stop();}
});

test('退役后首次官方清单或再次列举未证实空闲，保留接续来源供房间巡检',async t=>{
  const f=await setup(t),{fixture,wake,row}=f;
  saveNativeOwnership(f.committed);
  fixture.agents=[row('done')];await f.release();
  fixture.inventory=async()=>{throw Error('暂时不能读取官方清单');};
  await assert.rejects(wake(),recoveryWaiting);
  assert.deepEqual(f.retired,[]);
  fixture.inventory=async()=>{};
  fixture.adapter.list=async()=>[row('working')];
  await assert.rejects(wake(),recoveryWaiting);
  assert.ok(f.submitted());assert.equal(fixture.claims,0);
  unlinkSync(f.daemon);
  f.restart();await assert.rejects(wake(),error=>error===f.claimed);
  assert.equal(fixture.claims,1);assert.equal(fixture.sends,0);
});

test('旧记录没有精确停止目标，清理后仍不能用含糊的 done 证明接续安全',async t=>{
  const f=await setup(t),{fixture,wake,row}=f;
  saveNativeOwnership({...f.proof,recoveryStop:{incidentId:f.committed.recoveryStop.incidentId}});
  fixture.agents=[row('stopped')];await f.release();
  f.restart();fixture.agents=[row('done')];
  await assert.rejects(wake(),recoveryWaiting);
  assert.equal(f.read(),undefined);assert.equal(fixture.sends,0);assert.equal(fixture.claims,0);
});

test('接续未提交时保留来源，已提交而回执丢失时后继退役不再复活旧事故',async t=>{
  const f=await setup(t),{fixture,home,peer,wake}=f;
  saveNativeOwnership(f.committed);fixture.agents=[f.row('done')];await f.release();
  unlinkSync(f.daemon);
  await assert.rejects(wake(),error=>error===f.claimed);
  assert.equal(resumeSource(home,peer.id,peer.sessionId)?.incidentId,f.committed.recoveryStop.incidentId);
  f.restart();
  Object.assign(fixture.adapter,{submitLaunch:async(_peer:unknown,intent:NativeOwnership)=>{
    submitNativeLaunch(intent,intent.executable!);throw new BridgeError('timeout','回执丢失');
  }});
  await assert.rejects(fixture.adapter.wake(peer),{code:'timeout'});
  const next=f.read()!;assert.equal(next.submission?.stage,'submitted');
  assert.equal(resumeSource(home,peer.id,peer.sessionId),undefined);
  forgetNativeOwnership(next);assert.equal(f.submitted(),false);
});

test('核验完毕后接续来源被后继事故替换，旧操作不写新启动意图',async t=>{
  const f=await setup(t),{fixture,wake,row}=f;
  saveNativeOwnership(f.committed);
  fixture.agents=[row('done')];await f.release();
  unlinkSync(f.daemon);
  const successor={...resumeSource(f.home,f.peer.id,f.peer.sessionId)!,incidentId:randomUUID()};
  fixture.adapter.list=async()=>{atomicJson(f.recoveryFile,successor);return[];};
  await assert.rejects(wake(),recoveryWaiting);
  assert.equal(f.read(),undefined);assert.equal(fixture.claims,0);
  assert.deepEqual(resumeSource(f.home,f.peer.id,f.peer.sessionId),successor);
});

test('无回执的旧开机意图仍须核对当前持有者，本代证据和未核验登记不能放行',async t=>{
  await prepareWindowScope();
  const current=currentWindowScope();
  if(!current){t.skip('当前主机无法核对开机标识');return;}
  const f=await setup(t),{fixture,wake,proof}=f;
  const intent:NativeOwnership={...proof,phase:'intent',handle:undefined,native:undefined,launchScope:current,
    submission:{stage:'submitted',attempt:1,cwd:f.home,submittedAt:Date.now()}};
  saveNativeOwnership(intent);
  await assert.rejects(wake(),{code:'claude_start_pending'});
  const launchScope=current.domain==='windows'?{...current,uptime:current.uptime!+3600}:{...current,bootId:randomUUID()};
  saveNativeOwnership({...intent,launchScope});
  await assert.rejects(wake(),recoveryWaiting);
  fixture.agents=[];
  const live=await f.owned(process.pid);
  await assert.rejects(wake(),recoveryWaiting);
  forgetOwnedProcess(live);
  atomicJson(f.daemon,{supervisorPid:1});
  await assert.rejects(wake(),recoveryWaiting);
  assert.equal(f.read()?.id,proof.id);assert.equal(fixture.claims,0);
  unlinkSync(f.daemon);
  await assert.rejects(wake(),error=>error===f.claimed);
  assert.equal(fixture.claims,1);assert.equal(fixture.sends,0);
});
