import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, rmdirSync, writeFileSync, renameSync } from 'node:fs';
import path from 'node:path';
import { setup, updateGuidance, type SetupServices } from '../install/setup.js';
import { managedMarker } from '../install/installation.js';
import {atomicJson,readJson} from '../shared/files.js';
import { activeRuntime,fileHashes } from '../install/runtime-install.js';
import { currentStartupToken, reserveBrokerStartup, startupHeldElsewhere, withBrokerStartup } from '../broker/broker-startup.js';
import {custodyAddress,custodyPrepareSchema,CUSTODY_PROTOCOL} from '../broker/custody-protocol.js';
import {BridgeError} from '../shared/errors.js';
import {formatBrokerProgressLine,formatSetupOutput} from '../app/cli-output.js';
import {brokerUpdateFailure} from '../install/broker-update-diagnostics.js';
import { processIdentity } from '../process/process.js';
import { ownedProcessState } from '../process/process-stop.js';
import { BrokerSession, brokerCall, listenBroker,localRpcServer } from '../ipc/ipc.js';
import {socketDirectory} from '../ipc/home.js';
import { readBrokerUpgradePending } from '../ipc/broker-upgrade.js';
import { ownedSocketDirectory, ownedSocketSelection, socketDirectoryRecordFile } from '../shared/local-paths.js';
import { Store } from '../storage/store.js';
import { delay } from '../shared/time.js';
import { codexHookRefreshRecords } from '../hosts/codex/codex-hook-refresh.js';
import { requireIndependentWindows } from './support/windows-job.js';
import { untilUpgrade } from './support/broker-upgrade-fixture.js';
import { fixture, publishRevision, revisedHooks } from './setup-fixture.js';

for(const scenario of ['暂缓','未确认','释放预约后换代'])test('升级'+scenario+'时核实后台接续，保留信任提醒',async t=>{
  const busy=scenario==='暂缓',replaced=scenario==='释放预约后换代';
  const f=fixture(t),ticket='9'.repeat(64),updateId='eeeef00012345678';
  await setup({home:f.home},f.services);
  const from=await publishRevision(f.directory,'deferred'),before=activeRuntime(f.home)!;
  const server=localRpcServer(ticket,async method=>{
    if(method==='status')return{phase:'draining'};
    assert.equal(method,'seal');throw new BridgeError(busy?'handoff_busy':'timeout','仍有原生操作');
  },true);

  if(process.platform!=='win32'){
    const location=ownedSocketSelection(f.home);
    if(location.kind==='legacy'&&!existsSync(location.directory))t.after(()=>rmdirSync(location.directory));
    await socketDirectory(f.home);
  }
  await server.listen(custodyAddress(f.home,updateId));
  let resumes=0;const progress:string[]=[];
  f.services.progress=message=>{const line=formatBrokerProgressLine(message);if(line)progress.push(line);};
  f.services.resumeUpgrade=(home,lookup)=>{
    resumes++;assert.equal(home,f.home);
    const pending=readBrokerUpgradePending(home)!;
    assert.ok(lookup(pending.buildId)?.entry);
    return replaced?{...pending,createdAt:pending.createdAt+1}:pending;
  };
  f.services.broker=async(method,raw,options)=>{
    assert.ok(!options?.reserved);
    if(method==='broker.handoff.prepare'){
      const {protocol,expected,updater,buildId}=custodyPrepareSchema.parse(raw);
      return{protocol,expected,updater,buildId,updateId,ticket,expiresAt:Date.now()+30000} as any;
    }
    assert.equal(method,'ping');
    return{pid:process.pid,runtime:{generation:'original',buildId:before.buildId},handoff:{protocol:CUSTODY_PROTOCOL}} as any;
  };
  f.trust('modified');
  try{
    const result=JSON.parse(JSON.stringify(await setup({home:f.home,from,repairLegacy:true},f.services)));
    assert.equal(resumes,1);assert.equal(result.brokerRestarted,false);
    assert.equal(result.brokerUpgradePending,busy?true:undefined);assert.equal(result.brokerUpgradeUnconfirmed,busy?undefined:true);
    assert.equal(result.retryCommand,undefined);assert.equal(result.brokerUpdateFailure,undefined);
    assert.equal(result.servingGeneration.buildId,before.buildId);assert.ok(readBrokerUpgradePending(f.home));
    assert.equal(await startupHeldElsewhere(f.home),false);
    assert.doesNotMatch(progress.join('\n'),/失败|切换没有完成|已就绪|deferred/);
    for(const action of ['setup','update'] as const){
      const text=formatSetupOutput(result,action);
      assert.equal(text.split(result.notice).length,2);assert.ok(text.includes(result.runtime.buildId));
      assert.match(text,busy?/新版本已安装，等成员手头的操作完成后会自动切换，不需要你操作。/:
        replaced?/下次使用 nxbridge 时会自动核对当前服务/:/切换结果还没确认，会自动继续/);
      if(replaced)assert.doesNotMatch(text,/自动继续/);
      assert.doesNotMatch(text,/nxbridge update|已切换|更新完成|reload-plugins|逐个退出/);
      assert.match(text,/\/hooks/);
    }
  }finally{await server.close();}
});

for(const scenario of ['就绪','超时后才确认服务','同版原进程'] as const)test('安装输出分开说明服务和会话交接：'+scenario,async t=>{
  const f=fixture(t),progress:string[]=[],now=performance.now.bind(performance);
  let started=false,offset=0;
  t.mock.method(performance,'now',()=>now()+offset);
  f.services.progress=message=>{const line=formatBrokerProgressLine(message);if(line)progress.push(line);};
  f.services.broker=(async(method,_params,options)=>{
    if(method==='status')return{peers:[],endpoints:[]};
    if(method==='broker.handoff.prepare')throw new BridgeError('handoff_rejected','准备被拒绝');
    assert.equal(method,'ping');
    const runtime={generation:'current',buildId:activeRuntime(f.home)!.buildId,windowsIndependent:true};
    if(scenario==='同版原进程')return{pid:process.pid,runtime,handoff:{protocol:CUSTODY_PROTOCOL}};
    if(options?.reserved){
      assert.equal(started,false);started=true;
      const pending=scenario==='超时后才确认服务';
      return{pid:process.pid,runtime,handoff:{protocol:CUSTODY_PROTOCOL,used:true,transferred:0,held:1,pendingRoutes:2,pending}};
    }
    if(!started)throw Object.assign(Error('隔离协调器还没启动'),{code:'ENOENT'});
    if(options?.deadline!==undefined){offset+=60000;throw new BridgeError('timeout','交接截止');}

    return{pid:process.pid,runtime,handoff:{protocol:CUSTODY_PROTOCOL,used:true,transferred:3,held:0}};
  }) as SetupServices['broker'];
  const result=await setup({home:f.home},f.services) as any;
  const text=formatSetupOutput(result,'update');
  assert.equal(result.brokerRestarted,scenario==='就绪');
  if(scenario==='同版原进程'){
    assert.match(text,/原协调器仍在运行/);
    assert.doesNotMatch(text,/新版协调器已经在运行|会话还在重新连接/);
    return;
  }
  assert.match(text,/3 个会话还在重新连接/);
  assert.doesNotMatch([...progress,text].join('\n'),/切换没有完成|更新没有全部完成|重新运行 nxbridge update|协调器尚未切换|无法核验本次协调器交接/);
  assert.equal(result.handoff.transferred,0);
  if(scenario==='超时后才确认服务'){
    assert.equal(result.brokerUpdateFailure.code,'timeout');assert.match(text,/新版协调器已经在运行/);
    assert.doesNotMatch(text,/更新完成|协调器已切换/);
  }
});

test('交接未确认且待办已经失效时下次使用核验，不要求额外操作',()=>{
  const result=updateGuidance({codex:true,claude:true},false,undefined,true,{serving:'unknown',reason:'未确认'},'recheck');
  assert.deepEqual(result.next,[]);assert.match(result.notice,/下次使用 nxbridge 时会自动核对当前服务/);
  assert.doesNotMatch(result.notice,/自动继续|完成|失败/);
});

test('升级保留有效的 IPC 令牌，旧令牌为空且没有监听时重新生成并启动协调器',async t=>{
  const f=fixture(t),file=path.join(f.home,'run','token');
  await setup({home:f.home},f.services);
  const token=readFileSync(file,'utf8');
  await setup({home:f.home},f.services);
  assert.equal(readFileSync(file,'utf8'),token);
  writeFileSync(file,'','utf8');
  const preview=await setup({home:f.home,dryRun:true},f.services) as {actions:string[]};
  assert.ok(preview.actions.some(action=>action.includes('修复损坏的本地 IPC 令牌')));
  assert.equal(readFileSync(file,'utf8'),'');
  let starts=0;
  f.services.broker=async(method,_params,options)=>{
    if(method==='ping'&&options?.start!==false){
      starts++;assert.match(readFileSync(file,'utf8'),/^[a-f0-9]{64}$/);return {pid:process.pid,runtime:{generation:'new',buildId:activeRuntime(f.home)?.buildId,windowsIndependent:true}} as any;
    }
    throw Object.assign(Error('隔离 broker 不存在'),{code:'ENOENT'});
  };
  const result=await setup({home:f.home},f.services) as {brokerRestarted:boolean};
  assert.equal(result.brokerRestarted,true);
  assert.equal(starts,1);
  assert.notEqual(readFileSync(file,'utf8'),token);
});

test('旧 Claude worker 仍监听时，损坏令牌阻止升级且保留安装和原连接',{skip:process.platform!=='linux'},async t=>{
  const f=fixture(t),file=path.join(f.home,'run','token');
  await setup({home:f.home},f.services);
  const address=path.join(ownedSocketDirectory(f.home),'cc-0123456789abcdef.sock');
  const server=await listenBroker(f.home,async()=>({}),address);
  try{
    const corrupted=Buffer.alloc(64);writeFileSync(file,corrupted);

    const ignored=readdirSync(path.dirname(address)).flatMap(name=>{
      const entry=path.join(path.dirname(address),name),stat=lstatSync(entry,{bigint:true});
      return stat.isSocket()&&String(stat.dev)===server.identity?.dev&&String(stat.ino)===server.identity?.ino?[path.relative(f.home,entry).replaceAll('\\','/')]:[];
    });
    const before=fileHashes(f.home,ignored),calls=f.calls.length;
    await assert.rejects(setup({home:f.home},f.services),{code:'ipc_token_repair_blocked',message:/重启电脑，或等后台 Claude 退出后，再运行同样的安装命令/});
    assert.deepEqual(fileHashes(f.home,ignored),before);
    assert.equal(f.calls.length,calls);
    assert.deepEqual(readFileSync(file),corrupted);
    assert.equal(existsSync(address),true);
  }finally{await server.close();}
});

test('令牌修复的后台预检失败只给已过滤原因，不更换令牌或运行入口',{skip:process.platform!=='win32'},async t=>{
  const f=fixture(t);await setup({home:f.home},f.services);
  const tokenFile=path.join(f.home,'run','token'),before=activeRuntime(f.home);writeFileSync(tokenFile,'','utf8');
  f.services.backgroundPreflight=async()=>{throw new Error('未筛选的 helper 内容与凭据');};
  await assert.rejects(setup({home:f.home},f.services),{code:'bootstrap_context_unavailable',
    message:'当前环境无法确认协调器能脱离本窗口独立运行，本次没有切换协调器。请在 Claude/Codex 等 AI 工具之外的普通 PowerShell 窗口里重新运行 nxbridge update。'});
  assert.equal(readFileSync(tokenFile,'utf8'),'');assert.deepEqual(activeRuntime(f.home),before);
  assert.equal(await startupHeldElsewhere(f.home),false);
});

test('交接失败保留切换重试与已装钩子的信任步骤，成功重试再给出加载步骤',{skip:process.platform!=='win32'},async t=>{
  const f=fixture(t);await setup({home:f.home},f.services);f.trust('modified');
  const previous=f.cache('codex');f.registry.codex.version='0.1.0';renameSync(previous,f.cache('codex'));
  const native=await processIdentity(process.pid);f.services.nativeProcesses=async()=>[native];
  writeFileSync(path.join(f.cache('claude'),'hooks','register.js'),'// 隔离旧插件\n','utf8');
  writeFileSync(path.join(f.cache('codex'),'bridge.cjs'),'// 隔离旧入口\n','utf8');
  const peers=[{id:'owned',host:'codex',name:'后台搭档',owner:'nxbridge',kind:'root',sessionId:'owned-session'},
    {id:'user',host:'codex',name:'用户窗口',owner:'user',kind:'root',sessionId:'user-session'}];
  const status={peers,endpoints:peers.map(peer=>({peerId:peer.id,active:true})),capabilities:{codexHookAutoRefresh:false}};
  const normalBroker=f.services.broker!;
  f.services.backgroundPreflight=async()=>{throw Object.assign(Error('不回显的进程限制'),{code:'bootstrap_context_unavailable'});};
  f.services.broker=async(method,params,options)=>{
    if(method==='status')return status as any;
    if(method==='ping')return{pid:process.pid,runtime:{generation:'old',buildId:'old-build',windowsIndependent:false}} as any;
    return normalBroker(method,params,options);
  };
  const first=await setup({home:f.home},f.services) as any;
  assert.deepEqual(first.reloadRequired,{claude:true,codex:true});
  assert.equal(first.hookTrustRequired,true);
  assert.equal(first.next.length,2);assert.match(first.next[1],/^另外，.*重新信任.*\/hooks/);
  assert.equal((JSON.stringify(first).match(/nxbridge update/g)??[]).length,1);
  assert.doesNotMatch(first.notice,/。{2}|下面的步骤|可以移走或删除/);
  assert.equal(first.next[0],'请在 Claude/Codex 等 AI 工具之外的普通 PowerShell 窗口里重新运行 nxbridge update。');
  assert.doesNotMatch(JSON.stringify(first),/nxbridge bootstrap/);
  assert.doesNotMatch(first.next.join('\n'),/\/reload-plugins|逐个退出/);
  const stateFile=path.join(f.home,'setup-state.json');assert.ok(readJson<any>(stateFile).pendingReloadGuidance);
  const blocked=await setup({home:f.home},f.services) as any;
  assert.equal(blocked.brokerUpdateFailure.code,'bootstrap_context_unavailable');
  assert.deepEqual(blocked.updates.map((update:any)=>update.contentChanged),[false,false]);
  assert.deepEqual(blocked.reloadRequired,first.reloadRequired);
  f.services.backgroundPreflight=async()=>{};status.capabilities.codexHookAutoRefresh=true;
  f.services.broker=async(method,params,options)=>method==='status'?status as any:normalBroker(method,params,options);
  const retry=await setup({home:f.home},f.services) as any;
  assert.equal(retry.brokerRestarted,true);assert.deepEqual(retry.reloadRequired,{claude:true,codex:true});
  assert.match(retry.next.join('\n'),/\/reload-plugins/);assert.match(retry.next.join('\n'),/\/hooks/);
  assert.match(retry.next.join('\n'),/自动按原会话重启/);
  assert.equal(readJson<any>(stateFile).pendingReloadGuidance,undefined);
  assert.deepEqual((await setup({home:f.home},f.services) as any).reloadRequired,{claude:false,codex:false});
});

test('确定的协调器更新阻塞给出对应操作，不重复相同更新包的失败',()=>{
  const raw='不应公开的原生反馈';
  for(const [code,step] of [
    ['broker_legacy_unverified','请运行 nxbridge repair 处理旧协调器，再重新运行 nxbridge update。'],
    ['handoff_candidate_unsupported','请改用最新的完整发布包，再运行它的 nxbridge update。'],
    ['handoff_descriptor_invalid','请运行 nxbridge doctor 核对安装目录和正在服务的协调器。'],
  ] as const){
    const failure=brokerUpdateFailure('prepare',Object.assign(Error(raw),{code}));
    const view=updateGuidance({claude:true,codex:true},true,undefined,true,{reason:failure.message,nextStep:failure.nextStep,serving:'old'});
    assert.deepEqual(view.next,[step,'另外，Codex 里 nxbridge 的 hook 需要重新信任才会生效：新开一个 Codex 窗口，在 /hooks 里信任 nxbridge（已经开着的窗口里信任可能无效）；用了别的配置目录的 Codex 要分别信任。']);assert.ok(!view.notice.includes(raw));
    assert.doesNotMatch(view.next[0]!,/协调器切换结果还没确认/);
    assert.equal((JSON.stringify(view).match(/nxbridge update/g)??[]).length,code==='handoff_descriptor_invalid'?0:1);
  }
});

test('协调器交接失败不会把安装留在“没装完”状态：恢复标记照常清除，下次更新照常进行',async t=>{
  const f=fixture(t);await setup({home:f.home},f.services);
  const stateFile=path.join(f.home,'setup-state.json'),pending=()=>readJson<{pendingSetup?:unknown}>(stateFile).pendingSetup!==undefined;

  for(const [phase,code] of [['reserved','EPERM'],['reserved','EPIPE'],['wait_ready','ENOENT'],['prepare','ECONNREFUSED'],['prepare','EPIPE']] as const){
    writeFileSync(path.join(f.cache('codex'),'bridge.cjs'),'恢复标记检查 '+code,'utf8');
    let oldProbes=0;
    f.services.broker=async(method,_params,options)=>{
      assert.ok(phase!=='reserved'||!options?.reserved,'首次探测失败后不能启动协调器');
      if(method==='ping'&&options?.start===false){
        if(phase==='prepare'&&oldProbes++===0)return{pid:2147483647,runtime:{generation:'old',buildId:'0.1.1-2441d4ab28d8'},handoff:{protocol:CUSTODY_PROTOCOL}} as any;
        if(phase==='wait_ready')throw Object.assign(Error('隔离 broker 不存在'),{code:'ENOENT'});
      }
      throw Object.assign(Error('交接失败'),{code});
    };
    const result=await setup({home:f.home},f.services) as any;
    assert.equal(pending(),false,code);

    assert.equal(result.installed,true);assert.equal(result.brokerRestarted,false);

    const reason=code==='ECONNREFUSED'?'旧入口拒绝连接。':'无法核验本次协调器交接。';
    assert.equal(result.brokerUpdateFailure.code,code);assert.equal(result.brokerUpdateFailure.message,reason);
    assert.equal(result.brokerUpdateFailure.phase,phase);assert.doesNotMatch(JSON.stringify(result.brokerUpdateFailure),/交接失败/);
    assert.ok(result.notice.startsWith('更新没有全部完成：新版运行文件和插件已经装好，但协调器的切换还没确认。'+
      reason+'现在运行的是哪个版本的协调器、能否连上，暂时确认不了'),result.notice);

    assert.ok(result.next.some((value:string)=>/重新运行 nxbridge update/.test(value)),result.next.join('\n'));assert.equal(result.notes.some((value:string)=>value.includes('broker 更新状态')),false);
    assert.match(result.brokerUpdateFailure.log,/broker-update\.log$/);
  }
});

test('安装等待协调器启动超时后保留目标，释放原预约后可继续安装',async t=>{
  const f=fixture(t);
  await setup({home:f.home},f.services);
  f.trust('modified');
  const from=await publishRevision(f.directory,'timeout-candidate');
  const previous=activeRuntime(f.home),owner=await processIdentity(process.pid),starting=await reserveBrokerStartup(f.home,owner);
  assert.ok(previous);
  t.after(starting);
  const now=performance.now.bind(performance),stateFile=path.join(f.home,'setup-state.json');
  const activeFiles=[previous.entry,path.join(f.codex,'config.toml')],hookFile=path.join(f.cache('codex'),'hooks','hooks.json');
  const activeBytes=activeFiles.map(file=>readFileSync(file));
  const previousHooks=readFileSync(hookFile),candidateHooks=revisedHooks(previousHooks);
  assert.notDeepEqual(candidateHooks,previousHooks);
  const hookRefresh=codexHookRefreshRecords(f.home);
  let advance=0;
  t.mock.method(performance,'now',()=>now()+advance);
  let staged!:()=>void;
  const staging=new Promise<void>(resolve=>staged=resolve);
  f.services.checkpoint=step=>{if(step==='namespace-state')staged();};
  const install=setup({home:f.home,from},f.services);
  let buildId:string;
  try{
    await Promise.race([staging,install]);
    const observed=await Promise.race([install,delay(400).then(()=>null)]);
    assert.equal(observed,null,'原启动未释放时安装仍在等待');
    advance=31000;
    await assert.rejects(install,{code:'broker_startup_busy',message:/等待协调器启动或交接结束已超时/});
    advance=0;
    assert.deepEqual(activeRuntime(f.home),previous);
    assert.deepEqual(activeFiles.map(file=>readFileSync(file)),activeBytes);
    assert.deepEqual(readFileSync(hookFile),candidateHooks,'未激活的插件文件可已暂存，但不能提前切换运行入口或刷新账本');
    assert.deepEqual(codexHookRefreshRecords(f.home),hookRefresh);
    buildId=readJson<any>(stateFile).pendingSetup.buildId;
    assert.notEqual(buildId,previous.buildId);
    await starting.assertCurrent();
  }finally{advance=0;await starting();}
  const result=await setup({home:f.home,from},f.services) as {installed:boolean;brokerRestarted:boolean;reloadRequired:{codex:boolean};next:string[]};
  assert.equal(result.installed,true);
  assert.equal(result.brokerRestarted,true);
  assert.equal(result.reloadRequired.codex,true);assert.match(result.next.join('\n'),/\/hooks/);assert.match(result.next.join('\n'),/restart codex/);
  assert.equal(activeRuntime(f.home)?.buildId,buildId);
  assert.equal(readJson<any>(stateFile).pendingSetup,undefined);
  assert.equal(await startupHeldElsewhere(f.home),false);
});

test('安装等待期间另一安装改变待办时，不激活旧目标并允许按新待办重试',async t=>{
  const f=fixture(t);await setup({home:f.home},f.services);
  f.trust('modified');
  const previous=activeRuntime(f.home),from=await publishRevision(f.directory,'changed-candidate'),anotherFrom=await publishRevision(f.directory,'another-candidate');
  const starting=await reserveBrokerStartup(f.home,await processIdentity(process.pid));t.after(starting);
  const stateFile=path.join(f.home,'setup-state.json');let staged!:()=>void;
  const staging=new Promise<void>(resolve=>staged=resolve);
  f.services.checkpoint=step=>{if(step==='namespace-state')staged();};
  const install=setup({home:f.home,from},f.services);
  try{
    await Promise.race([staging,install]);
    const changed=readJson<any>(stateFile);changed.pendingSetup={...changed.pendingSetup,source:anotherFrom};atomicJson(stateFile,changed);
    await starting();
    await assert.rejects(install,{code:'setup_changed',message:/安装目标已改变/});
    assert.deepEqual(activeRuntime(f.home),previous);
    assert.deepEqual(readJson<any>(stateFile).pendingSetup,changed.pendingSetup);
  }finally{await starting();}
  f.services.checkpoint=undefined;
  const retry=await setup({home:f.home},f.services) as {brokerRestarted:boolean;reloadRequired:{codex:boolean};next:string[]};
  assert.equal(retry.brokerRestarted,true);assert.equal(retry.reloadRequired.codex,true);
  assert.match(retry.next.join('\n'),/\/hooks/);assert.match(retry.next.join('\n'),/restart codex/);
  assert.equal(readJson<any>(stateFile).pendingSetup,undefined);
});

test('升级待办存在且协调器已退出时，同一次 update 能继续并清除启动限制',async t=>{
  const f=fixture(t);await setup({home:f.home},f.services);
  const stateFile=path.join(f.home,'setup-state.json'),state=readJson<any>(stateFile);
  state.brokerUpgradePending={buildId:activeRuntime(f.home)!.buildId,createdAt:Date.now(),repairLegacy:true};atomicJson(stateFile,state);
  const result=await setup({home:f.home,repairLegacy:true},f.services) as {brokerRestarted:boolean};
  assert.equal(result.brokerRestarted,true);assert.equal(readBrokerUpgradePending(f.home),undefined);
});

test('已有安装的 MCP 连接正在启动协调器时，安装等待并核验实际服务代次',async t=>{
  if(!await requireIndependentWindows(t))return;
  const f=fixture(t),priorBuild='隔离旧运行时',bin=path.join(f.home,'bin'),directory=path.join(f.home,'runtime',priorBuild);
  const entry=path.join(directory,'nxbridge.mjs'),gate=path.join(f.home,'broker-fixture-ready');
  mkdirSync(directory,{recursive:true});mkdirSync(bin,{recursive:true});
  Store.openLegacyFixture(path.join(f.home,'nxbridge.db')).close();
  atomicJson(path.join(bin,'runtime.json'),{owner:managedMarker(f.home),home:f.home,version:'fixture',node:process.execPath,directory,entry,buildId:priorBuild});
  if(process.platform!=='win32'){
    const location=ownedSocketSelection(f.home);
    if(location.kind==='legacy'&&!existsSync(location.directory))t.after(()=>{
      if(existsSync(location.directory))rmdirSync(location.directory);
    });
  }
  writeFileSync(entry,`import {existsSync} from 'node:fs';
import {listenServiceBroker} from ${JSON.stringify(new URL('../ipc/ipc.js',import.meta.url).href)};
import {withBrokerStartup} from ${JSON.stringify(new URL('../broker/broker-startup.js',import.meta.url).href)};
import {processIdentity} from ${JSON.stringify(new URL('../process/process.js',import.meta.url).href)};
import {registerCurrentProcess} from ${JSON.stringify(new URL('../process/owned-processes.js',import.meta.url).href)};
import {setTimeout as delay} from 'node:timers/promises';
const home=process.env.NXBRIDGE_HOME;
const identity=process.platform==='win32'?await processIdentity(process.pid):(await registerCurrentProcess(home,'broker')).identity;
const deadline=performance.now()+15000;
while(!existsSync(${JSON.stringify(gate)})){if(performance.now()>=deadline)throw Error('等待隔离启动超时');await delay(20);}
const server=await withBrokerStartup(home,JSON.parse(process.env.NXBRIDGE_SERVICE_ORIGIN),()=>listenServiceBroker(home,async method=>{
 if(method==='ping')return {pid:process.pid,runtime:{generation:identity.startedAt,buildId:${JSON.stringify(priorBuild)}}};
 if(method==='shutdown'){setTimeout(()=>void server.close(),50);return {state:'stopping'};}
 throw Error(method);
}),process.env.NXBRIDGE_BROKER_STARTUP_TOKEN,true);
if(!server)throw Error('原启动预约丢失');`,'utf8');
  const session=new BrokerSession(f.home),started=session.connect().then(async rpc=>{
    try{return await rpc.request<{pid:number;runtime:{generation:string}}>('ping',{});}finally{session.close();}
  });
  t.after(()=>session.close());
  const priorToken=await Promise.race([started.then(()=>{throw Error('隔离启动提前完成');}),untilUpgrade(async()=>
    await startupHeldElsewhere(f.home)?await currentStartupToken(f.home):undefined,'MCP 连接没有预约协调器启动')]);
  const broker=f.services.broker!;
  f.services.broker=async(method,params,options)=>method==='ping'&&options?.start===false?brokerCall(method,params,options):broker(method,params,options);
  let stops=0;
  f.services.shutdown=async(home,request)=>{
    const prior=await started;
    assert.deepEqual(request?.expected,{pid:prior.pid,startedAt:prior.runtime.generation});
    assert.ok(request?.startupToken);
    assert.notEqual(request.startupToken,priorToken);
    assert.equal(await ownedProcessState(request.expected!),'alive');
    stops++;
    return brokerCall('shutdown',request,{home,start:false,mutation:true});
  };
  let staged!:()=>void;
  const staging=new Promise<void>(resolve=>staged=resolve);
  f.services.checkpoint=step=>{if(step==='namespace-state')staged();};
  const install=setup({home:f.home},f.services);
  try{
    await Promise.race([staging,install]);
    assert.equal(await Promise.race([install,delay(350).then(()=>null)]),null);
    assert.equal(activeRuntime(f.home)?.buildId,priorBuild);
    assert.equal(await currentStartupToken(f.home),priorToken);
  }finally{writeFileSync(gate,'ready');}
  const [prior,result]=await Promise.all([started,install as Promise<{installed:boolean;brokerRestarted:boolean}>]).catch(async error=>{
    await Promise.allSettled([started,install]);
    const log=path.join(f.home,'run','broker.log'),location=socketDirectoryRecordFile(f.home);
    for(const file of [location,log])if(existsSync(file))t.diagnostic(readFileSync(file,'utf8').slice(-3000));
    throw error;
  });
  assert.equal(result.installed,true);
  assert.equal(result.brokerRestarted,true);
  assert.equal(stops,1);
  assert.equal(await ownedProcessState({pid:prior.pid,startedAt:prior.runtime.generation}),'dead');
  assert.notEqual(activeRuntime(f.home)?.buildId,priorBuild);
});

test('Windows 更新在旧协调器停止前预约，直到新协调器就绪才释放',{skip:process.platform!=='win32'},async t=>{
  const f=fixture(t),owner=await processIdentity(process.pid),steps:string[]=[];
  mkdirSync(f.home);Store.openLegacyFixture(path.join(f.home,'nxbridge.db')).close();
  f.services.broker=(async(method,_params,options)=>{
    steps.push(method+(options?.start===false?':existing':':start'));
    if(steps.length<=3){
      assert.equal(await withBrokerStartup(f.home,[],async()=>true),undefined,'交接期间其他宿主不能绑定端点');
      assert.equal(await withBrokerStartup(f.home,[owner],async()=>true),true,'更新调用方仍可启动');
    }else assert.equal(await withBrokerStartup(f.home,[],async()=>true),true,'就绪检查前已释放交接预约');
    if(method==='status')return{questions:[]};
    if(options?.start!==false){assert.equal(options?.reserved,true);return{pid:process.pid,runtime:{generation:owner.startedAt,buildId:activeRuntime(f.home)?.buildId,windowsIndependent:true}};}
    return{pid:2147483647,runtime:{generation:'old',buildId:'0.1.1-2441d4ab28d8',windowsIndependent:true}};
  }) as SetupServices['broker'];
  f.services.shutdown=async(_home,request)=>{
    steps.push('shutdown:existing');assert.ok(request?.startupToken);
    assert.equal(await withBrokerStartup(f.home,[],async()=>true),undefined,'停止期间仍持有预约');
    return{state:'stopping'};
  };
  const result:any=await setup({home:f.home},f.services);
  assert.equal(result.brokerRestarted,true);
  assert.equal(result.brokerUpdateFailure,undefined);assert.match(result.notice,/^更新完成/);
  assert.deepEqual(steps,['ping:existing','shutdown:existing','ping:start','status:existing']);
  assert.deepEqual(result.handoff,{supported:false,used:false,transferred:0,held:0});
  assert.equal(await withBrokerStartup(f.home,[],async()=>true),true);
});

test('发布入口中断保留待核验的升级标记，旧协调器核验后在原预约中清除',async t=>{
  const f=fixture(t);
  mkdirSync(f.home);Store.openLegacyFixture(path.join(f.home,'nxbridge.db')).close();
  f.services.checkpoint=step=>{if(step==='obsolete-state')throw new Error('模拟发布入口后中断');};
  await assert.rejects(setup({home:f.home,repairLegacy:true},f.services),/模拟发布入口后中断/);
  const filename=path.join(f.home,'setup-state.json');
  const interrupted=readJson<any>(filename).brokerUpgradePending;
  assert.equal(interrupted.buildId,activeRuntime(f.home)?.buildId);
  assert.equal(interrupted.repairLegacy,true);
  f.services.checkpoint=undefined;
  const broker=f.services.broker!;
  let startups=0;
  f.services.broker=async(method,params,options)=>{
    if(options?.reserved){
      startups++;
      assert.equal(readJson<any>(filename).brokerUpgradePending,undefined);
    }
    return broker(method,params,options);
  };
  const result=await setup({home:f.home,repairLegacy:true},f.services) as {brokerRestarted:boolean};
  assert.equal(result.brokerRestarted,true);
  assert.equal(startups,1);
  assert.equal(readJson<any>(filename).brokerUpgradePending,undefined);
});

for(const existing of [true,false])test(existing?'Windows 更新预检拒绝时继续保留旧协调器，不进入停止或启动步骤':
  'Windows 首次装入时预检拒绝，释放预约且不留下待核验升级标记',{skip:process.platform!=='win32'},async t=>{
  const f=fixture(t),steps:string[]=[];
  if(existing){
    await setup({home:f.home},f.services);
    Store.openLegacyFixture(path.join(f.home,'nxbridge.db')).close();
  }
  f.services.backgroundPreflight=async()=>{steps.push('probe');throw Object.assign(Error('普通 PowerShell 中运行 nxbridge bootstrap'),{code:'bootstrap_context_unavailable'});};
  f.services.broker=(async(method,_params,options)=>{
    assert.equal(options?.start,false);
    steps.push(method);
    if(method==='status')return{peers:[],endpoints:[]};
    assert.equal(method,'ping');
    if(!existing)throw Object.assign(Error('隔离协调器尚未启动'),{code:'ENOENT'});
    return{pid:process.pid,runtime:{generation:'old',buildId:'0.1.1-2441d4ab28d8',windowsIndependent:false}};
  }) as SetupServices['broker'];
  const result:any=await setup({home:f.home,repairLegacy:true},f.services);
  assert.equal(result.installed,true);assert.equal(result.brokerRestarted,false);
  assert.equal(result.brokerUpdateFailure.phase,'preflight');
  assert.equal(result.brokerUpdateFailure.code,'bootstrap_context_unavailable');
  assert.match(result.next.join('\n'),/普通 PowerShell.*nxbridge update/);
  assert.doesNotMatch(result.brokerUpdateFailure.message,/交接。$/);
  assert.deepEqual(steps,existing?['probe','ping']:['probe','ping','status']);
  assert.equal(await startupHeldElsewhere(f.home),false);
  const pending=readBrokerUpgradePending(f.home);
  if(existing){
    assert.equal(pending?.buildId,activeRuntime(f.home)?.buildId);
    assert.doesNotMatch(result.notes.join('\n'),/nxbridge bootstrap/);
    assert.match(result.next.join('\n'),/普通 PowerShell.*nxbridge update/);
  }
  else assert.equal(pending,undefined);
  assert.ok(result.next.some((note:string)=>note.includes('普通 PowerShell')));
  if(!existing){

    steps.length=0;
    const retry=await setup({home:f.home,repairLegacy:true},f.services) as {brokerRestarted:boolean};
    assert.equal(retry.brokerRestarted,false);
    assert.deepEqual(steps,['probe','ping','status']);
    assert.equal(readBrokerUpgradePending(f.home),undefined);
    assert.equal(await startupHeldElsewhere(f.home),false);
  }
});
