import test,{type TestContext} from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {existsSync,mkdirSync,symlinkSync,unlinkSync,writeFileSync} from 'node:fs';
import path from 'node:path';
import {ClaudeAdapter} from '../hosts/claude/adapter.js';
import {assertWorkerMode,canResumeNatively,claudeModePending,nativeHandback} from '../hosts/claude/claude-mode.js';
import {claudeChild,claudeChildFile,type ClaudeChildRecord} from '../hosts/claude/claude-child.js';
import {claudeBackground,claudeLaunchKey,probeClaudeBackground,saveClaudeBackground} from '../hosts/claude/claude-capability.js';
import {selectHostLaunch} from '../hosts/host-launch.js';
import {NATIVE_RESUME_HANDBACK,nativeOwnership,nativeResumeUnsubmitted,saveNativeOwnership,type NativeOwnership} from '../process/owned-native.js';
import {projectStatus} from '../broker/health/status-projection.js';
import {atomicJson,directoryKey} from '../shared/files.js';
import {DEFAULT_CONFIG} from '../config/defaults.js';
import {Store} from '../storage/store.js';
import {temporary} from './support/temporary.js';
import {modelTraces} from './support/model-traces.js';
import {fixture,lifecycle} from './support/broker-fixture.js';

interface Frame {result:string;rows:{'#set':string[]};elapsed:number}
const traces=new Map(modelTraces<Frame>('claudeMode'));
const pending={code:'claude_mode_pending'};
function setup(t:TestContext){
  const home=temporary(t),store=new Store(':memory:'),sessionId=randomUUID();
  const peer={...store.placeholder('claude',home),sessionId};
  const program=path.join(home,'claude.cjs'),submitted=path.join(home,'unexpected-launch');
  const config={...DEFAULT_CONFIG,claudeHome:home,claudeBinary:program};
  const adapter=new ClaudeAdapter(config,home);
  mkdirSync(path.join(home,'run'),{recursive:true});
  mkdirSync(path.join(home,'projects','fixture'),{recursive:true});
  writeFileSync(path.join(home,'projects','fixture',sessionId+'.jsonl'),JSON.stringify({sessionId,type:'user'})+'\n');
  writeFileSync(program,`
    if(process.argv.includes('--bg'))require('node:fs').writeFileSync(${JSON.stringify(submitted)},'1');
    else if(process.argv.includes('--version'))console.log('2.1.332 (Claude Code)');
    else if(process.argv.includes('agents'))console.log('[]');
    else { console.error("error: unknown option '--nxbridge-capability-probe'"); process.exitCode=1; }
  `);
  let childMode=false;
  t.mock.method(adapter as any,'childMode',()=>childMode);
  const mode=(worker:boolean)=>{childMode=worker;};
  const proof:NativeOwnership={version:1,id:randomUUID(),home,peerId:peer.id,configHome:home,sessionId,handle:'abc01234',phase:'bound',createdAt:Date.now()};
  const worker:ClaudeChildRecord={version:1,peerId:peer.id,sessionId,cwd:home,configHome:home,address:'fixture',phase:'starting',hasSession:true,updatedAt:Date.now(),launchId:randomUUID()};
  const publish=(value:ClaudeChildRecord)=>atomicJson(claudeChildFile(home,value.peerId),value);
  t.after(()=>{adapter.close();store.close();assert.equal(existsSync(submitted),false);});
  return{home,config,peer,adapter,mode,proof,worker,publish};
}

test('Claude 查询清单时配置目录被替换，复用重启入口时在核对历史和写入启动意图前拒绝恢复',async t=>{
  const {home,config,peer,adapter}=setup(t),configHome=path.join(temporary(t),'alias');
  symlinkSync(home,configHome,process.platform==='win32'?'junction':'dir');
  config.claudeHome=configHome;
  const launch=selectHostLaunch('claude',config,{home,cwd:home,current:{},baseline:{}});
  adapter['restartLaunches'].set(peer.id,{sessionId:peer.sessionId,key:claudeLaunchKey(config),launch});
  const affinity={configHome,configHomeKey:directoryKey(configHome),configHomeExplicit:true};

  adapter.list=async()=>{unlinkSync(configHome);mkdirSync(configHome);return [];};
  await assert.rejects(adapter.wake(peer,undefined,undefined,undefined,affinity),{code:'original_home_changed'});
  assert.notEqual(directoryKey(configHome),affinity.configHomeKey);
  assert.equal(nativeOwnership(home,peer.id),undefined);
});

for(const name of ['capability','competing'])test('Quint 回放，提交准备后模式或 worker 换代 '+name,async t=>{
  const {home,peer,adapter,mode,worker,publish,proof}=setup(t);
  adapter.list=async()=>[];
  let change:()=>void=()=>assert.fail('没有安排竞争');
  let prepared=false;
  for(const {event,state} of traces.get(name)!){
    if(event==='prepare')prepared=true;
    if(event==='child')change=()=>mode(true);
    if(event==='starting')change=()=>publish(worker);
    if(event==='commit'){
      assert.ok(prepared);
      await assert.rejects(adapter.wake(peer,undefined,undefined,()=>{
        assert.equal(nativeOwnership(home,peer.id)?.submission?.stage,'prepared');
        change();
      }),pending);
      assert.equal(state.result,'hold');
      const current=nativeOwnership(home,peer.id)!;
      assert.equal(current.submission?.stage,'absent');assert.ok(nativeResumeUnsubmitted(current));
      assert.equal(claudeChild(home,peer.id)?.launchId,name==='competing'?worker.launchId:undefined);
    }
    if(event==='copy'){
      await assert.rejects(adapter.createManualCopy(peer,proof,()=>assert.fail('不能提交副本')),pending);
      assert.equal(state.result,'hold');
    }
  }
});

test('Quint 回放，原生预约、无法核实的旧进程和冲突归属都不能切换',async t=>{
  const {home,peer,adapter,mode,worker,publish,proof}=setup(t);
  const noLaunch=()=>assert.fail('不应提交启动');
  adapter.list=async()=>assert.fail('不能依赖故障入口');
  t.mock.method(adapter as any,'officialResumeInventory',async()=>[]);
  let current=proof;
  for(const {event,state} of traces.get('hold')!){
    switch(event){
      case 'intent':current={...proof,phase:'intent'};delete current.handle;saveNativeOwnership(current);break;
      case 'child':mode(true);break;
      case 'live':current={...proof,native:{pid:process.pid,startedAt:'unknown'}};saveNativeOwnership(current);break;
      case 'worker':publish({...worker,phase:'active'});break;
      case 'copy':await assert.rejects(adapter.createManualCopy(peer,proof,noLaunch),pending);break;
      case 'restart':await assert.rejects(adapter.preflightRestart(peer,{} as never),pending);break;
      case 'wake':await assert.rejects(adapter.wake(peer,undefined,undefined,noLaunch),pending);break;
    }
    if(state.result){assert.equal(state.result,'hold');assert.deepEqual(nativeOwnership(home,peer.id),current);}
  }
  await assert.rejects(adapter.release(peer),{code:'claude_release_pending'});
  assert.deepEqual(nativeOwnership(home,peer.id),current);
});

for(const kind of ['room','pair'] as const)test('Quint 回放，跨模式核验满五分钟只显示当前成员的退出选项，空闲也能接回 '+kind,async t=>{
  let now=Date.now(),reconnected=false,checks=0;
  t.mock.method(Date,'now',()=>now);
  const f=fixture(t),{store,c,x,broker,claude}=f,members=lifecycle(broker);
  const group=kind==='room'?store.rooms.create([c.id,x.id]):store.pair(c.id,x.id);
  store.deactivate(c.id);store.updatePeer(c.id,{owner:'nxbridge',state:'offline'});
  const since=now,discover=claude.discover.bind(claude);
  t.mock.method(claude,'wake',async()=>{checks++;if(!reconnected)throw claudeModePending();});
  t.mock.method(claude,'discover',async(sessionId:string)=>{
    const value=(await discover(sessionId))!;
    return{...value,endpoint:{...value.endpoint,configHome:broker.home}};
  });
  for(const {event,state} of traces.get('uncertain')!){
    if(event==='live'){reconnected=true;now+=31_000;}
    if(event==='early'||event==='deadline')now=since+state.elapsed*1000;
    if(event==='wake'){
      if(!checks)await members.recover(store.peer(c.id));
      else await members.schedulePairedRecovery(c.id,false);
    }
    if(!checks)continue;
    const recovery=members.recoveryStatus(store.peer(c.id))!;
    const result=projectStatus({room:{kind,id:group.id,paused:false},members:[{
      member_id:c.id,address:'claude',name:c.name,host:'claude',owner:'nxbridge',enabled:true,state:store.peer(c.id).state,
      launch_failure:{code:'claude_start_pending'},recovery,
    }]},now);
    if(state.result==='reuseNative'){
      assert.equal(recovery.state,'ready');assert.equal(store.peer(c.id).sessionId,c.sessionId);break;
    }
    assert.equal(recovery.precondition,'claude_mode_pending');
    assert.ok('since' in recovery);assert.equal(recovery.since,since);assert.equal(recovery.attempts_used,0);
    const rows=result.problems.filter(row=>!row.quiet);
    assert.equal(rows.length,state.rows['#set'].length,event);
    if(rows.length){
      assert.equal(rows[0]!.member_id,c.id);assert.ok(rows[0]!.zh.includes(c.name));
      assert.ok(rows[0]!.en.includes(kind==='room'?'nxbridge room leave --room '+group.id+' --member '+c.id:'nxbridge unpair --member '+c.id));
      assert.match(rows[0]!.zh,/自动继续.*消息会作废/);
    }
  }
  assert.equal(checks,3);
});

test('同一会话的异主记录、交还范围和配置在切换前必须一致',async t=>{
  const {home,peer,adapter,proof,worker,publish}=setup(t);
  const handed={...proof,phase:'failed' as const,failure:NATIVE_RESUME_HANDBACK+'原预约'};
  for(const {event,state} of traces.get('handback')!){
    if(event==='handback')assert.ok(nativeHandback(handed,peer.sessionId));
    if(state.result==='child')assertWorkerMode(home,peer.id,peer.sessionId,handed,worker);
    if(state.result==='hold')assert.equal(canResumeNatively(worker),false);
  }
  for(const value of [proof,{...handed,handle:undefined},{...handed,sessionId:randomUUID()},{...handed,releasedToUser:true},
    {...handed,submission:{attempt:1 as const,stage:'submitted' as const,cwd:home,reservation:'创建'}}])
    assert.throws(()=>assertWorkerMode(home,peer.id,peer.sessionId,value,worker),pending);
  assert.throws(()=>assertWorkerMode(home,peer.id,peer.sessionId,handed,{...worker,configHome:path.join(home,'other')}),{code:'original_home_changed'});
  saveNativeOwnership({...proof,peerId:randomUUID()});
  assert.throws(()=>assertWorkerMode(home,peer.id,peer.sessionId),pending);
  publish({...worker,peerId:randomUUID()});
  await assert.rejects(adapter.create(peer),pending);await assert.rejects(adapter.wake(peer),pending);
});

test('能力探测失败后同一配置可以自愈，旧探测不能覆盖新结果',async t=>{
  const {home,config,adapter,peer}=setup(t);
  const check=()=> (adapter as unknown as {recheckNativeMode(p:typeof peer):Promise<void>}).recheckNativeMode(peer);
  const fail=async()=>probeClaudeBackground(async()=>{throw Error('短时不可用');},config);
  saveClaudeBackground(home,config,await fail());
  await check();assert.ok(claudeBackground(home,config)?.available);
  saveClaudeBackground(home,config,await fail());
  await assert.rejects(check(),pending);assert.equal(claudeBackground(home,config)?.available,false);
  (adapter as any).nextNativeCheck=0;
  const late=check(),updated={...await fail(),checkedAt:Date.now()+60_000};
  saveClaudeBackground(home,config,updated);
  await assert.rejects(late,pending);assert.equal(claudeBackground(home,config)?.checkedAt,updated.checkedAt);
});
