import test from 'node:test';
import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {createRequire} from 'node:module';
import {existsSync,readFileSync,writeFileSync} from 'node:fs';
import path from 'node:path';
import {promisify} from 'node:util';
import {reserveBrokerStartup} from '../broker/broker-startup.js';
import {CustodyHolder} from '../broker/custody-holder.js';
import {CUSTODY_PROTOCOL} from '../broker/custody-protocol.js';
import {bootstrapBackground} from '../hosts/background-bootstrap.js';
import {modelError} from '../integration/mcp/model-error.js';
import {beginUpgradeRetry,canResumeUpgrade,pausedUpgrade,readUpgradeRetry,retryForOwner,saveUpgradeRetry,settleUpgradeRetry,upgradeNotice,upgradeOwner} from '../ipc/broker-upgrade-retry.js';
import {acquireBrokerOwner,brokerOwnerFile} from '../ipc/broker-owner.js';
import {formatGlobalStatus,formatStatus} from '../integration/mcp/presentation.js';
import {modelTraces} from './support/model-traces.js';
import {projectStatus} from '../broker/health/status-projection.js';
import {BrokerSession,brokerCall,connectBroker,listenServiceBroker,requireBrokerUpgradeComplete} from '../ipc/ipc.js';
import {BridgeError} from '../shared/errors.js';
import {pendingBrokerRuntime} from '../install/runtime-install.js';
import {readBrokerUpgradePending} from '../ipc/broker-upgrade.js';
import {scheduleBrokerUpgradeResume} from '../ipc/broker-upgrade-trigger.js';
import {ownedProcesses} from '../process/owned-processes.js';
import {ownedProcessState,stopOwnedProcess} from '../process/process-stop.js';
import {processIdentity} from '../process/process.js';
import {windowsHookIdentityHelper} from '../process/windows/windows-hook-identity.js';
import {atomicJson} from '../shared/files.js';
import {requireIndependentWindows} from './support/windows-job.js';
import {untilUpgrade,upgradeFixture} from './support/broker-upgrade-fixture.js';

test('普通和已停用的客户端不认领升级；待发布目标不借用旧指针',async t=>{
  const f=await upgradeFixture(t,false),gate=path.join(f.home,'run','broker-upgrade-resume.db');
  const target=(buildId:string)=>pendingBrokerRuntime(f.home,buildId);
  let lookups=0;
  const lookup=()=>{lookups++;return undefined;};
  scheduleBrokerUpgradeResume(f.home,lookup);
  f.record();scheduleBrokerUpgradeResume(f.home,target);
  assert.equal(existsSync(gate),false);
  writeFileSync(f.entry,'throw Error("未获准运行的旧目标");','utf8');
  f.publish();
  assert.ok(target(f.buildId));
  atomicJson(f.stateFile,{version:1,brokerUpgradePending:{...f.pending,buildId:'future-build'}});
  scheduleBrokerUpgradeResume(f.home,target);
  assert.equal(existsSync(gate),false);
  f.record(true);scheduleBrokerUpgradeResume(f.home,lookup);
  assert.equal(lookups,0);
  assert.equal(existsSync(gate),false);
  assert.equal(readBrokerUpgradePending(f.home)?.buildId,f.buildId);
});

for(const legacy of [false,true])test('安装命令退出后，连续暂缓和超时后仍自动接班，旧版服务='+legacy,async t=>{
  if(!await requireIndependentWindows(t))return;
  const f=await upgradeFixture(t,true,'0.1.2-abcdef012345');
  f.publish();f.record();
  if(process.platform==='win32')await windowsHookIdentityHelper(f.home);
  const old=await processIdentity(process.pid);
  let seals=0,observed=0;
  const holder=new CustodyHolder(f.home,old,async()=>{
    seals++;
    throw new BridgeError(seals===2?'timeout':'handoff_busy','旧服务仍在工作');
  },()=>assert.fail('尚未承诺封存'));
  const listener=await listenServiceBroker(f.home,async(method,params)=>{
    if(method==='broker.handoff.prepare')return holder.prepare(params);
    assert.equal(method,'ping');
    observed=seals;
    return{pid:old.pid,runtime:{generation:old.startedAt,buildId:'old'},handoff:{protocol:CUSTODY_PROTOCOL,...(!legacy&&{busyPreflight:true})}};
  });
  const trigger=new URL('../ipc/broker-upgrade-trigger.js',import.meta.url).href;
  const runtime=new URL('../install/runtime-install.js',import.meta.url).href;
  const script=`import {scheduleBrokerUpgradeResume} from ${JSON.stringify(trigger)};
    import {pendingBrokerRuntime} from ${JSON.stringify(runtime)};
    const home=process.argv[1];scheduleBrokerUpgradeResume(home,id=>pendingBrokerRuntime(home,id));`;
  try{
    await promisify(execFile)(process.execPath,['--input-type=module','-e',script,f.home],{windowsHide:true,timeout:3000});
    await untilUpgrade(()=>observed>=3?true:undefined,'短客户端退出后未独立重试三次');
    assert.deepEqual(readBrokerUpgradePending(f.home),f.pending);

    await listener.close();holder.close();
    const next=await untilUpgrade(()=>f.ping().catch(()=>undefined),'原服务退出后没有自动接续');
    assert.equal(next.runtime.buildId,f.buildId);assert.equal(seals,3);
    assert.equal(readBrokerUpgradePending(f.home),undefined);
    await untilUpgrade(()=>ownedProcesses(f.home).records.some(record=>record.role==='host-control')?undefined:true,
      '新协调器就绪后，恢复者没有释放启动预约并退出');
  }finally{holder.close();await listener.close();}
});

test('短客户端退出后恢复者继续等待，恢复者中断后再次启动沿用磁盘待办和退避',async t=>{
  if(!await requireIndependentWindows(t))return;
  const f=await upgradeFixture(t);
  f.publish();f.record();
  if(process.platform==='win32')await windowsHookIdentityHelper(f.home);

  const original=await acquireBrokerOwner(f.home,undefined,{buildId:'old'});
  try{
    original.update('serving');
    let retry=retryForOwner(readUpgradeRetry(f.home,f.pending),upgradeOwner(f.home)?.id);
    for(let i=0;i<3;i++)retry=settleUpgradeRetry(beginUpgradeRetry(retry),outcomes.repair);
    saveUpgradeRetry(f.home,f.pending,retry);
    assert.equal(pausedUpgrade(retry),true);
  }finally{original.release();}
  const startup=await reserveBrokerStartup(f.home,await processIdentity(process.pid));
  let released=false;
  const release=async()=>{if(!released){released=true;await startup();}};
  const launch=async()=>{
    const ipc=new URL('../ipc/ipc.js',import.meta.url).href;
    const helper=new URL('../process/windows/windows-hook-identity.js',import.meta.url).href;
    const script=`import {ensureBroker} from ${JSON.stringify(ipc)};
      import {windowsHookIdentityHelper} from ${JSON.stringify(helper)};
      const home=process.argv[1];if(process.platform==='win32')await windowsHookIdentityHelper(home);
      try{const connection=await ensureBroker(home,{deadline:performance.now()+500});connection.close();}catch(error){if(error.code!=='broker_upgrade_pending')throw error;}`;
    const began=performance.now();
    await promisify(execFile)(process.execPath,['--input-type=module','-e',script,f.home],{windowsHide:true,timeout:3000});
    assert.ok(performance.now()-began<3000,'短客户端应先于占用着启动预约的升级退出');
  };
  try{
    await launch();
    const interrupted=await untilUpgrade(()=>ownedProcesses(f.home).records.find(record=>record.role==='host-control'),'后台恢复者未启动');
    assert.equal(readBrokerUpgradePending(f.home)?.buildId,f.buildId);
    assert.equal(await ownedProcessState(interrupted.identity),'alive');

    await assert.rejects(bootstrapBackground(f.home,{preflight:async()=>assert.fail('已有升级待办')}),error=>{
      const detail=modelError(error);
      assert.equal(detail.code,'broker_upgrade_pending');
      assert.match(detail.message,/retries automatically/);
      assert.match(detail.status_text!.zh,/自动/);
      assert.doesNotMatch(JSON.stringify(detail)+String(error),/nxbridge update/);
      return true;
    });
    await stopOwnedProcess(interrupted.identity,{force:true});
    const retryFile=path.join(f.home,'run','broker-upgrade-retry.json'),retryAt=Date.now()+4500;
    atomicJson(retryFile,{...f.pending,attempts:2,retryAt});

    const recovered=await untilUpgrade(async()=>{
      await launch();
      const next=ownedProcesses(f.home).records.find(record=>record.role==='host-control'&&record.identity.pid!==interrupted.identity.pid);
      return next;
    },'没有恢复已持久化的升级待办');
    await release();
    const ready=await untilUpgrade(()=>f.ping().catch(()=>undefined),'恢复者退出前未启动新的协调器');
    assert.equal(ready.runtime.buildId,f.buildId);
    assert.equal(readBrokerUpgradePending(f.home),undefined);
    assert.equal(existsSync(retryFile),false,'切换完成后应清掉本次退避记录');
    assert.equal(await untilUpgrade(async()=>await ownedProcessState(recovered.identity)==='dead'?true:undefined,'恢复进程未退出'),true);
  }catch(error){
    const logfile=path.join(f.home,'run','broker.log');
    if(existsSync(logfile))t.diagnostic(readFileSync(logfile,'utf8').slice(-2000));
    throw error;
  }finally{await release();}
});

test('旧版三次封存未确认后等待新活动，真正失败跨进程累积，状态和工具说明同一处理方法',async t=>{
  const f=await upgradeFixture(t,false);
  writeFileSync(f.entry,'');f.publish();f.record();
  const next=(outcome:Parameters<typeof settleUpgradeRetry>[1])=>{
    const state=retryForOwner(readUpgradeRetry(f.home,f.pending),upgradeOwner(f.home)?.id);
    saveUpgradeRetry(f.home,f.pending,settleUpgradeRetry(beginUpgradeRetry(state),outcome));
    return readUpgradeRetry(f.home,f.pending);
  };
  for(let i=1;i<=3;i++){
    const state=next({legacySeal:true,brokerUpgradeUnconfirmed:true});
    assert.equal(state.legacy,i);assert.equal(pausedUpgrade(state),i===3);
  }
  const patrol=()=>scheduleBrokerUpgradeResume(f.home,id=>pendingBrokerRuntime(f.home,id),undefined,'patrol');
  assert.match(patrol()!.notice!.zh,/继续使用.*自动重试/);
  for(let i=1;i<=3;i++){
    const state=next({failure:{code:'broker_owner_busy'}});
    assert.equal(state.failure!.count,i);assert.equal(state.legacy,3);
  }
  const stopped=readUpgradeRetry(f.home,f.pending);
  assert.ok(stopped.retryAt-Date.now()>3500_000);
  assert.equal(stopped.failure!.step,'repair');
  const notice=upgradeNotice(stopped)!;
  assert.match(notice.zh,/没有响应.*repair --apply/);
  const status=projectStatus({members:[],upgrade:{since:Date.now(),notice}});
  assert.equal(status.problems[0]!.owner,'user');
  assert.equal(status.problems[0]!.zh,notice.zh);
  assert.throws(()=>requireBrokerUpgradeComplete(f.home),error=>{
    const detail=modelError(error);
    return detail.status_text?.zh===notice.zh&&detail.message===notice.en;
  });
  saveUpgradeRetry(f.home,f.pending,{...stopped,retryAt:0});
  assert.equal(patrol()?.notice?.action,true);
  assert.equal(existsSync(path.join(f.home,'run','broker-upgrade-resume.db')),false);
  assert.equal(readUpgradeRetry(f.home,{...f.pending,createdAt:f.pending.createdAt+1}).failure,undefined);
  assert.equal(pausedUpgrade(next({brokerUpgradePending:true})),false);
});

test('旧退避保留磁盘截止时间，无法归属的故障次数不转给新写入者',()=>{
  const prior={owner:'old',attempts:8,retryAt:900000,legacy:3};
  assert.equal(canResumeUpgrade(prior,'activity',1),false);
  assert.equal(canResumeUpgrade(prior,'activity',900000),true);
  assert.equal(canResumeUpgrade(prior,'patrol',900000),false);
  assert.equal(retryForOwner(prior,undefined),prior);
  assert.equal(retryForOwner({...prior,owner:undefined,legacy:2},'new').legacy,0);
});

for(const code of ['process_census_incomplete','process_identity_unknown','native_identity_unavailable','ECONNREFUSED',undefined])
test('同类启动故障跨进程保留并给出更新步骤 '+code,async t=>{
  const f=await upgradeFixture(t,false);
  for(let i=0;i<3;i++){
    const state=retryForOwner(readUpgradeRetry(f.home,f.pending),null);
    saveUpgradeRetry(f.home,f.pending,settleUpgradeRetry(beginUpgradeRetry(state),{failure:{code}}));
  }
  const paused=readUpgradeRetry(f.home,f.pending),notice=upgradeNotice(paused);
  assert.equal(notice?.action,true);assert.match(notice!.zh,/nxbridge update/);
  assert.equal(canResumeUpgrade(paused,'patrol',paused.retryAt),false);
  assert.equal(canResumeUpgrade(paused,'activity',paused.retryAt),true);
});

type RetryFrame={owner:string;attempts:number;delay:number;legacy:number;fault:string;count:number;active:boolean};
const outcomes={
  repair:{failure:{code:'broker_owner_unverified'}},bootstrap:{failure:{code:'bootstrap_context_unavailable'}},
  changed:{failure:{code:'broker_changed'}},timeout:{failure:{code:'timeout'}},
  census:{failure:{code:'process_census_incomplete'}},refused:{failure:{code:'ECONNREFUSED'}},uncoded:{failure:{}},
  busy:{brokerUpgradePending:true},held:{brokerUpgradePending:true,upgradeHeld:true},legacyBusy:{legacySeal:true,brokerUpgradePending:true},
  legacy:{legacySeal:true,brokerUpgradeUnconfirmed:true},prepare:{brokerUpgradeUnconfirmed:true},
} as const;
for(const [name,frames] of modelTraces<RetryFrame>('upgradeRetry'))test('Quint 升级重新领取与原写入者 '+name,async t=>{
  const f=await upgradeFixture(t,false);
  let intent=f.pending,now=Date.now(),active=false,owner:string|null='old';
  for(const {event,state} of frames){
    let retry=readUpgradeRetry(f.home,intent);
    if(event==='elapsed')now=retry.retryAt;
    else if(event==='crash')active=false;
    else if(event==='update'){
      intent={...intent,createdAt:intent.createdAt+1};
      retry=retryForOwner(readUpgradeRetry(f.home,intent),owner);
    }else if(event==='exit'||event==='replace'||event==='unreadable'||event==='init'){
      if(event==='exit')owner=null;
      if(event==='replace')owner=owner==='new'?'old':'new';
      const observed=event==='unreadable'?undefined:owner;
      if(active&&observed!==undefined&&observed!==retry.owner)active=false;
      retry=retryForOwner(retry,observed);
    }else if(event==='activity'||event==='auto'){
      if(!active&&canResumeUpgrade(retry,event==='auto'?'patrol':'activity',now)){
        active=true;retry=beginUpgradeRetry(retry,now);
      }
    }else{
      assert.ok(Object.hasOwn(outcomes,event),event);
      if(active){retry=settleUpgradeRetry(retry,outcomes[event as keyof typeof outcomes],now);active=false;}
    }
    saveUpgradeRetry(f.home,intent,retry);
    const saved=readUpgradeRetry(f.home,intent);
    const fault=({broker_owner_unverified:'repair',bootstrap_context_unavailable:'bootstrap',process_census_incomplete:'census',
      ECONNREFUSED:'refused',handoff_failed:'uncoded'} as Record<string,string>)[saved.failure?.code??''];
    assert.deepEqual({owner:saved.owner??'none',attempts:saved.attempts,delay:Math.max(0,saved.retryAt-now)/1000,
      legacy:saved.legacy,fault:fault??saved.failure?.code??'',
      count:saved.failure?.count??0,active},state,event);
  }
});

test('旧版仍响应时，命令行、窗口和常驻模型客户端共享暂停原因，写入者退出后自动恢复资格',async t=>{
  const f=await upgradeFixture(t,false);
  writeFileSync(f.entry,'');f.publish();f.record();
  let owner=await acquireBrokerOwner(f.home,undefined,{buildId:'old'});
  owner.update('serving');
  let retry=retryForOwner(readUpgradeRetry(f.home,f.pending),upgradeOwner(f.home)?.id);
  for(let i=0;i<3;i++)retry=settleUpgradeRetry(beginUpgradeRetry(retry),outcomes.repair);
  saveUpgradeRetry(f.home,f.pending,retry);
  const notice=upgradeNotice(retry)!;
  const wait={owner:'auto',zh:'nxbridge 正在升级，等其他会话空闲后自动完成，无需操作。',en:'nxbridge is upgrading. It finishes automatically once other sessions are idle. No action needed.'};
  const listener=await listenServiceBroker(f.home,async method=>{
    assert.equal(method,'status');
    const rooms=[{id:'alpha',problems:[wait],status_bar:{info:wait.zh}},{id:'beta',problems:[wait,{owner:'user',zh:'待办',en:'Action'}]}];
    return{peers:[],pairs:[],rooms,room:{kind:'room',id:'room'},members:[],self_member_id:'self',problems:[wait],
      lines:['roster',wait.en],status_bar:{info:wait.zh},integrationIssues:[{code:'hooks_refresh_pending',state:'service_upgrading'}]};
  });
  const client=new BrokerSession(f.home,()=>connectBroker(f.home));
  try{
    const read=()=>brokerCall('status',{},{home:f.home,start:false});
    const status=await read();
    const global=formatGlobalStatus(status);
    assert.equal(global.split(notice.zh).length,2);
    assert.doesNotMatch(global,/正在升级/);assert.match(global,/待办/);
    assert.deepEqual(status.rooms[0].status_bar,{});
    assert.ok(formatStatus(status).includes(notice.zh));
    assert.deepEqual(status.status_bar,{user:notice.zh});
    assert.deepEqual(status.integrationIssues,[]);
    saveUpgradeRetry(f.home,f.pending,{...retry,retryAt:0});
    const model=await client.request('status',{model_view:true});
    assert.deepEqual(model.lines,['roster',notice.en]);
    assert.equal(model.problems.length,1);assert.equal(model.problems[0].en,notice.en);
    assert.equal(model.problems[0].zh,undefined);
    assert.equal(existsSync(path.join(f.home,'run','broker-upgrade-resume.db')),false);
    owner.record.buildId=f.buildId;owner.update('serving');
    assert.deepEqual((await read()).problems,[wait]);
    owner.record.buildId='old';owner.update('serving');
    saveUpgradeRetry(f.home,f.pending,retry);
    owner.release();
    assert.equal(scheduleBrokerUpgradeResume(f.home,id=>pendingBrokerRuntime(f.home,id),0)?.notice,undefined);
    assert.throws(()=>requireBrokerUpgradeComplete(f.home,0),{operation:'broker.upgrade.resume'});
    owner=await acquireBrokerOwner(f.home,undefined,{buildId:'old'});owner.update('serving');
    assert.deepEqual((await read()).problems,[wait]);
    writeFileSync(path.join(f.home,'run','broker-upgrade-retry.json'),'{');
    assert.throws(()=>requireBrokerUpgradeComplete(f.home,0),{operation:'broker.upgrade.resume'});
  }finally{client.close();await listener.close();owner.release();}
});

test('升级暂停且写入者记录不可读时，只在原连接确认旧版仍响应后提示核验身份',async t=>{
  const f=await upgradeFixture(t,false);
  writeFileSync(f.entry,'');f.publish();f.record();
  const {DatabaseSync}=createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite');
  const lock=new DatabaseSync(brokerOwnerFile(f.home));
  lock.exec('BEGIN EXCLUSIVE');
  let retry=readUpgradeRetry(f.home,f.pending);
  for(let i=0;i<3;i++)retry=settleUpgradeRetry(beginUpgradeRetry(retry),outcomes.repair);
  saveUpgradeRetry(f.home,f.pending,retry);
  let serving='old',connection:unknown;
  const server=await listenServiceBroker(f.home,async(method,_params,socket)=>{
    if(method==='status'){connection=socket;return{problems:[],status_bar:{}};}
    assert.equal(method,'ping');assert.equal(socket,connection);
    if(!serving)throw new BridgeError('stopping','正在退出');
    return{runtime:{buildId:serving}};
  });
  const client=new BrokerSession(f.home,()=>connectBroker(f.home));
  try{
    const read=()=>brokerCall('status',{},{home:f.home,start:false});
    const notice=upgradeNotice(retry)!;
    assert.deepEqual((await read()).status_bar,{user:notice.zh});
    writeFileSync(path.join(f.home,'run','broker-owner.json'),'{');
    saveUpgradeRetry(f.home,f.pending,{...retry,owner:'previous'});
    assert.equal((await client.request('status',{model_view:true})).problems[0].en,notice.en);
    serving=f.buildId;
    assert.deepEqual((await read()).problems,[]);
    serving='';
    assert.deepEqual((await client.request('status')).problems,[]);
    assert.deepEqual(readUpgradeRetry(f.home,f.pending),{...retry,owner:'previous'});
  }finally{lock.close();client.close();await server.close();}
});

test('显式修复保留仍由旧服务处理的待办，目标不符时提示更新，确认新服务后才清除',async t=>{
  const f=await upgradeFixture(t);
  f.publish();f.record();
  const {DatabaseSync}=createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite');

  const gate=new DatabaseSync(path.join(f.home,'run','broker-upgrade-resume.db'));
  gate.exec('BEGIN EXCLUSIVE');
  const owner=await acquireBrokerOwner(f.home,undefined,{buildId:'old'});
  owner.update('serving');
  const server=await listenServiceBroker(f.home,async method=>{
    assert.equal(method,'ping');
    const {pid,startedAt,buildId}=owner.record;
    return{pid,runtime:{generation:startedAt,buildId}};
  });
  const repair=async()=>JSON.parse((await promisify(execFile)(process.execPath,[f.entry,'repair','--apply','--json'],
    {windowsHide:true,timeout:10000,env:{...process.env,NXBRIDGE_HOME:f.home}})).stdout);
  try{
    let retry=retryForOwner(readUpgradeRetry(f.home,f.pending),upgradeOwner(f.home)?.id);
    for(let i=0;i<3;i++)retry=settleUpgradeRetry(beginUpgradeRetry(retry),outcomes.repair);
    saveUpgradeRetry(f.home,f.pending,retry);
    const pending=await repair();
    assert.equal(pending.brokerUpgradePending,true);
    assert.match(pending.verdict.summary_zh,/旧版协调器还没交接完.*自动重试/);
    assert.deepEqual(readBrokerUpgradePending(f.home),f.pending);
    assert.equal(pausedUpgrade(readUpgradeRetry(f.home,f.pending)),false);
    const changed={...f.pending,buildId:'other'};
    atomicJson(f.stateFile,{brokerUpgradePending:changed});
    await assert.rejects(repair(),(error:{stdout:string})=>{
      const {verdict}=JSON.parse(error.stdout);
      assert.equal(verdict.next_command,'nxbridge update');
      assert.match(verdict.summary_zh,/AI 工具外的普通.*nxbridge update/);return true;
    });
    assert.deepEqual(readBrokerUpgradePending(f.home),changed);
    f.record();owner.record.buildId=f.buildId;owner.update('serving');
    const completed=await repair();
    assert.equal(completed.upgradeCompleted,true);assert.match(completed.verdict.summary_zh,/升级完成/);
    assert.equal(readBrokerUpgradePending(f.home),undefined);
  }finally{gate.close();owner.release();await server.close();}
});

test('短客户端计时到期但已核实入口时不误报目标损坏',async t=>{
  const f=await upgradeFixture(t,false);
  writeFileSync(f.entry,'');f.publish();f.record();
  assert.throws(()=>requireBrokerUpgradeComplete(f.home,0),{operation:'broker.upgrade.resume'});
  assert.equal(existsSync(path.join(f.home,'run','broker-upgrade-resume.db')),false);
});
