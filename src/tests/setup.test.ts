import test from 'node:test';
import { VERSION } from '../version.js';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync, renameSync, statSync, utimesSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {parse} from 'smol-toml';
import { preparePlugins, setup, uninstall, updateGuidance, type SetupServices } from '../install/setup.js';
import { installedCacheDirectories } from '../install/installation.js';
import {atomicJson,readJson} from '../shared/files.js';
import {BridgeError} from '../shared/errors.js';
import {CLI_PATH} from '../shared/package-location.js';
import { activeRuntime,fileHashes,inspectRuntime } from '../install/runtime-install.js';
import { processIdentity } from '../process/process.js';
import {windowsHelperStatus} from '../process/windows/windows-hook-identity.js';
import { ownedProcessState } from '../process/process-stop.js';
import {forgetNativeOwnership,saveNativeOwnership,type NativeOwnership} from '../process/owned-native.js';
import {forgetOwnedProcess,ownedProcesses,recordOwnedProcess} from '../process/owned-processes.js';
import {unresolvedShutdownNotes} from '../storage/process-retirements.js';
import { fixture, autonomousNext, publishRevision } from './setup-fixture.js';

test('卸载只撤下同一成员和原生预约已结算的关闭提示',()=>{
  const notes=['房间收尾','两个成员的同样提示','两个成员的同样提示','其他协作者'];
  const first={peerId:'甲',launchId:'原启动',sessionId:'原会话'},second={...first,peerId:'乙'};
  const metadata=[{...first,index:1},{...second,index:2},{...first,index:-1},{...first,index:4},{...first,index:3,sessionId:undefined}];
  assert.deepEqual(unresolvedShutdownNotes(notes,undefined,[first]),notes,'旧协调器没有可对应的下标');
  assert.deepEqual(unresolvedShutdownNotes(notes,metadata,undefined),notes,'离线账本不可核验时没有结算记录');
  assert.deepEqual(unresolvedShutdownNotes(notes,metadata,[{...first,launchId:'后继启动'}]),notes);
  assert.deepEqual(unresolvedShutdownNotes(notes,metadata,[first]),[notes[0],notes[2],notes[3]]);
  assert.deepEqual(unresolvedShutdownNotes(notes,metadata,[first,second]),[notes[0],notes[3]]);
  assert.deepEqual(unresolvedShutdownNotes(notes,[...metadata,{...second,index:1}],[first]),notes,'同一下标指向两个不同预约时保留原提示');
});

test('后台回收待处理时保留运行时入口，卸载重试可直接调用该版本',async t=>{
  const f=fixture(t);await setup({home:f.home},f.services);
  const runtime=activeRuntime(f.home);assert.ok(runtime);
  f.services.broker=async()=>{throw Object.assign(Error('原协调器状态暂不可核验'),{code:'timeout'});};
  const result=await uninstall(f.home,{},f.services) as {removed:boolean;cleanupPending?:boolean;retryCommand?:string;notice:string};
  assert.equal(result.removed,false);assert.equal(result.cleanupPending,true);
  assert.equal(existsSync(path.join(f.home,'bin','runtime.json')),false);
  assert.equal(existsSync(runtime.entry),true);
  assert.ok(result.retryCommand);
  assert.ok(result.retryCommand.includes(runtime.entry));
  assert.ok(result.retryCommand.includes(f.home));assert.match(result.retryCommand,/ uninstall$/);
  assert.ok(result.notice.includes(result.retryCommand));
});

test('归属清理阶段才发现尚待核验的预约时保留卸载入口',async t=>{
  const f=fixture(t);await setup({home:f.home},f.services);
  const runtime=activeRuntime(f.home);assert.ok(runtime);
  const proof:NativeOwnership={version:1,home:f.home,configHome:f.home,id:randomUUID(),peerId:randomUUID(),
    phase:'bound',createdAt:Date.now(),sessionId:randomUUID(),handle:'1234abcd'};
  let published=false;
  const run=f.services.run!;
  f.services.run=async(host,args)=>{
    if(host==='claude'&&args[0]==='plugin'&&args[1]==='uninstall'){saveNativeOwnership(proof);published=true;}
    return run(host,args);
  };
  try{
    const result=await uninstall(f.home,{},f.services) as {removed:boolean;cleanupPending?:boolean;retryCommand?:string;notes:string[]};
    assert.equal(published,true);
    assert.equal(result.removed,false);assert.equal(result.cleanupPending,true);
    assert.match(result.notes.join(' '),/尚未通过原生清单核验预约已经停止/);
    assert.ok(result.retryCommand?.includes(runtime.entry));assert.equal(existsSync(runtime.entry),true);
  }finally{if(published)forgetNativeOwnership(proof);}
});

test('普通卸载保留已交给用户的窗口和归属说明，并清理运行时',async t=>{
  const f=fixture(t);await setup({home:f.home},f.services);
  const runtime=activeRuntime(f.home);assert.ok(runtime);
  const identity=await processIdentity(process.pid);
  const proof:NativeOwnership={version:1,home:f.home,configHome:f.home,id:randomUUID(),peerId:randomUUID(),
    phase:'bound',createdAt:Date.now(),sessionId:randomUUID(),handle:'1234abcd',native:identity,releasedToUser:true};
  const record=await recordOwnedProcess(f.home,{role:'claude-native',identity,peerId:proof.peerId,sessionId:proof.sessionId,
    configHome:proof.configHome,handle:proof.handle,releasedToUser:true,proof:{kind:'native-session',launchId:proof.id}});
  try{
    saveNativeOwnership(proof);
    const result=await uninstall(f.home,{},f.services) as {removed:boolean;cleanupPending?:boolean;retryCommand?:string;notes:string[]};
    assert.equal(result.removed,true);assert.equal(result.cleanupPending,undefined);assert.equal(result.retryCommand,undefined);
    assert.match(result.notes.join(' '),/已交给用户窗口/);
    assert.match(result.notes.join(' '),/仍有对应进程或用户窗口/);
    assert.equal(existsSync(runtime.entry),false);assert.equal(await ownedProcessState(identity),'alive');
    assert.ok(ownedProcesses(f.home).records.some(value=>value.id===record.id&&value.releasedToUser));
  }finally{forgetNativeOwnership(proof);forgetOwnedProcess(record);}
});

function withoutMarketplace(f:ReturnType<typeof fixture>,missing:'claude'|'codex'):Partial<SetupServices>{
  return {...f.services,run:async(host,args)=>{
    if(host===missing&&args[0]==='--version')throw new BridgeError('cli_missing','找不到 '+host);
    return f.services.run!(host,args);
  },agy:async()=>({directory:path.join(f.directory,'gemini','nxbridge'),version:'仅后台 ACP',run:async args=>{
    if(args[0]==='list')throw Error('不支持插件清单');
    return assert.fail('意外的 Gemini 命令 '+args.join(' '));
  }})};
}

test('普通卸载后只装 Codex 和 Gemini，不继承旧 Claude 目录或卸载用户另装的同名插件',async t=>{
  const f=fixture(t);await setup({home:f.home},f.services);
  assert.equal((await uninstall(f.home,{},f.services) as {removed:boolean}).removed,true);
  await setup({home:f.home},withoutMarketplace(f,'claude'));
  const state=readJson<{hostHomes:unknown}>(path.join(f.home,'setup-state.json'));
  assert.deepEqual(state.hostHomes,{codex:f.codex});
  f.registry.claude.installed=true;f.calls.length=0;
  assert.equal((await uninstall(f.home,{},f.services) as {removed:boolean}).removed,true);
  assert.equal(f.registry.claude.installed,true);
  assert.ok(!f.calls.some(call=>call.host==='claude'));
});

test('跨版本更新沿用缺席端原收据，恢复后补齐市场清单和缓存',async t=>{
  const f=fixture(t);await setup({home:f.home},f.services);
  const cache=f.cache('codex'),skill=path.join(cache,'skills','partner','SKILL.md');
  const manifest=path.join(f.home,'marketplace','plugins','codex','.codex-plugin','plugin.json');
  const original=readFileSync(skill);

  const file=path.join(f.home,'install-manifest.json'),receipt=readJson<any>(file);
  for(const root of receipt.roots)root.directory+=path.sep+'.';
  atomicJson(file,receipt);
  rmSync(manifest);
  writeFileSync(skill,'外部改动','utf8');
  const from=await publishRevision(f.directory,'新版');
  await setup({home:f.home,from,repairLegacy:true},withoutMarketplace(f,'codex'));
  const drift=inspectRuntime(f.home).drift as string[];
  assert.equal(existsSync(manifest),false);
  assert.ok(drift.includes(manifest));
  assert.ok(drift.includes(skill));
  assert.ok(!drift.includes(path.join(cache,'hooks','hooks.json')),'未同步的旧钩子仍应以原收据为准');
  await setup({home:f.home,from,repairLegacy:true},f.services);
  assert.equal(readJson<{version:string}>(manifest).version,f.registry.codex.version);
  assert.deepEqual(readFileSync(skill),original);
  assert.deepEqual(inspectRuntime(f.home).drift,[]);
});

test('Windows 正式安装只隔离预检，市场写入、命名空间和协调器交接使用安装目录的身份助手',{skip:process.platform!=='win32'},async t=>{
  const f=fixture(t),{run,control,broker}=f.services;
  mkdirSync(f.home);writeFileSync(path.join(f.home,'config.toml'),'[hosts.agy]\nenabled=false\n','utf8');
  delete f.services.agy;
  const expected=windowsHelperStatus(f.home).binary,seen=new Set<string>();
  const record=(phase:string)=>{
    assert.equal(windowsHelperStatus().binary,expected,phase);
    seen.add(phase);
  };
  f.services.run=async(host,args)=>{
    if(args[0]==='--version'){
      assert.notEqual(windowsHelperStatus().binary,expected);
      seen.add('预检');
    }else if(args[1]==='install'||args[1]==='add')record(host);
    return run!(host,args);
  };
  f.services.control=async(...args)=>{
    const client=await control!(...args);
    const request=client.request.bind(client);
    client.request=(method,...rest)=>{
      if(method==='config/batchWrite')record('命名空间');
      return request(method,...rest);
    };
    return client;
  };
  f.services.broker=async(method,params,options)=>{
    if(method==='ping'&&options?.reserved)record('交接');
    return broker!(method,params,options);
  };
  await setup({home:f.home},f.services);
  assert.deepEqual(seen,new Set(['预检','claude','codex','命名空间','交接']));
});

for(const missing of ['claude','codex'] as const)test('同一构建中缺席的 '+missing+' 只在回归同步时恢复重载提示',async t=>{
  const f=fixture(t);await setup({home:f.home},f.services);
  const file=path.join(f.home,'setup-state.json'),state=readJson<any>(file);
  const reloadRequired={claude:missing==='claude',codex:missing==='codex'};
  state.pendingReloadGuidance={buildId:activeRuntime(f.home)!.buildId,reloadRequired,codexPluginChanged:reloadRequired.codex};
  atomicJson(file,state);
  const partial=await setup({home:f.home},withoutMarketplace(f,missing)) as {reloadRequired:unknown;next:string[];notice:string};
  assert.deepEqual(partial.reloadRequired,{claude:false,codex:false});
  assert.doesNotMatch([partial.notice,...partial.next].join('\n'),missing==='claude'?/Claude|\/reload-plugins/:/Codex|\/hooks/);
  assert.deepEqual(readJson<any>(file).pendingReloadGuidance,state.pendingReloadGuidance);
  const full=await setup({home:f.home},f.services) as {reloadRequired:unknown};
  assert.deepEqual(full.reloadRequired,reloadRequired);
  assert.equal(readJson<any>(file).pendingReloadGuidance,undefined);
});

test('其他发布目标的加载待办不会污染这次未改变的插件',async t=>{
  const f=fixture(t);await setup({home:f.home},f.services);
  const filename=path.join(f.home,'setup-state.json'),state=readJson<any>(filename);
  state.pendingReloadGuidance={buildId:'another-build',reloadRequired:{claude:true,codex:true},codexPluginChanged:true};atomicJson(filename,state);
  const result=await setup({home:f.home},f.services) as {reloadRequired:unknown;next:string[]};
  assert.deepEqual(result.reloadRequired,{claude:false,codex:false});assert.deepEqual(result.next,autonomousNext);
  assert.equal(readJson<any>(filename).pendingReloadGuidance,undefined);
});

test('兼容模板按目标包安装入口切换两端唯一服务和 Codex 取件钩子，降级时沿用旧名',async t=>{
  const f=fixture(t);
  for(const variant of ['current','legacy']){
    const packageRoot=path.join(f.directory,variant),codex=path.join(packageRoot,'plugins','codex');
    for(const host of ['codex','claude']){
      const plugin=path.join(packageRoot,'plugins',host),skills=path.join(plugin,'skills','partner');
      mkdirSync(skills,{recursive:true});
      writeFileSync(path.join(skills,'SKILL.md'),`---\nname: partner\n---\n`,'utf8');
      mkdirSync(path.join(plugin,`.${host}-plugin`));
      atomicJson(path.join(plugin,`.${host}-plugin`,'plugin.json'),{name:'nxbridge',version:VERSION});
      atomicJson(path.join(plugin,'.mcp.json'),{mcpServers:{[host==='codex'?'claude':'codex']:{command:'node',args:['bridge.cjs','mcp','--host',host]}}});
    }
    writeFileSync(path.join(packageRoot,'nxbridge-collaboration.md'),'协作指南','utf8');
    mkdirSync(path.join(codex,'hooks'));
    const hook={type:'mcp_tool',server:'claude',tool:'nxbridge_hook'};
    atomicJson(path.join(codex,'hooks','hooks.json'),{hooks:{PostToolUse:[{hooks:[hook,{...hook,tool:'other'}]}]}});
    if(variant==='current')writeFileSync(path.join(packageRoot,'runtime-setup.mjs'),'export {};','utf8');
    const root=await preparePlugins(path.join(f.home,variant),{packageRoot});
    const namespace=variant==='current'?'nxbridge':'claude';
    for(const host of ['codex','claude']){
      const target=path.join(root,'plugins',host),{mcpServers}=readJson<any>(path.join(target,'.mcp.json'));
      const name=host==='codex'?namespace:variant==='current'?'bridge':'codex';
      assert.deepEqual(Object.keys(mcpServers),[name]);
      assert.deepEqual(mcpServers[name].args,[path.join(target,'bridge.cjs'),'mcp','--host',host]);
    }
    const installed=readJson<any>(path.join(root,'plugins','codex','hooks','hooks.json'));
    assert.deepEqual(installed.hooks.PostToolUse[0].hooks,[{...hook,server:namespace},{...hook,tool:'other'}]);
    await setup({home:path.join(f.home,variant),prepareOnly:true},f.services);
    const prepared=path.join(root,'plugins','codex');
    assert.deepEqual(Object.keys(readJson<any>(path.join(prepared,'.mcp.json')).mcpServers),[namespace]);
    assert.equal(readJson<any>(path.join(prepared,'hooks','hooks.json')).hooks.PostToolUse[0].hooks[0].server,namespace);
  }
});

test('重复准备保留稳定入口及未变文件，清理废弃文件而不删除插件目录',async t=>{
  const f=fixture(t),root=await preparePlugins(f.home),target=path.join(root,'plugins','codex'),bridge=path.join(target,'bridge.cjs'),old=new Date('2000-01-01T00:00:00Z');
  utimesSync(bridge,old,old);const before=statSync(bridge).mtimeMs;writeFileSync(path.join(target,'obsolete.js'),'已废弃','utf8');
  await preparePlugins(f.home);assert.equal(statSync(bridge).mtimeMs,before);assert.equal(existsSync(path.join(target,'obsolete.js')),false);assert.ok(existsSync(path.join(target,'.mcp.json')));
  const {mcpServers}=readJson<any>(path.join(target,'.mcp.json'));
  assert.deepEqual(Object.keys(mcpServers),['nxbridge']);
  const server=mcpServers.nxbridge;
  for(const name of ['NXBRIDGE_PROCESS_REGISTRY','NXBRIDGE_TEST_SCOPE']){assert.ok(server.env_vars.includes(name),'原生 MCP 必须转交测试归属变量');assert.equal(server.env?.[name],undefined,'插件只声明变量名，不固化本次测试路径或范围');}
});

test('MCP 入口用 PATH 中的 node，不写死会随 Node 升级失效的安装路径',async t=>{
  const f=fixture(t),root=await preparePlugins(f.home);
  const probe=path.join(f.home,'node-upgrade-probe.mjs');
  writeFileSync(probe,'process.stdout.write(JSON.stringify(process.argv.slice(2)))');
  for(const [host,server] of [['codex','nxbridge'],['claude','bridge']] as const){
    const target=path.join(root,'plugins',host),entry=readJson<{mcpServers:Record<string,{command:string;args:string[]}>}>(path.join(target,'.mcp.json')).mcpServers[server]!;
    assert.equal(entry.command,'node');assert.equal(entry.args[0],path.join(target,'bridge.cjs'));
    atomicJson(path.join(target,'runtime.json'),{node:path.join(f.home,'removed-node'),entry:probe,home:f.home});
    const output=execFileSync(entry.command,entry.args,{encoding:'utf8',windowsHide:true,timeout:5000});
    assert.deepEqual(JSON.parse(output),['mcp','--host',host]);
  }
});

test('嵌套来源清单在安装与卸载中使用同一归属判定',async t=>{
  const f=fixture(t),run=f.services.run!;
  f.services.run=async(host,args)=>{
    const result=await run(host,args);
    return args[1]==='marketplace'&&args[2]==='list'?JSON.stringify(JSON.parse(result).map((value:any)=>({name:value.name,source:{source:{path:value.path}}}))):result;
  };
  assert.equal((await setup({home:f.home},f.services) as any).installed,true);
  assert.equal((await setup({home:f.home},f.services) as any).installed,true);
  assert.equal((await uninstall(f.home,{},f.services) as any).removed,true);assert.equal(f.registry.codex.installed,false);assert.equal(f.registry.claude.installed,false);
});

test('安装、更新和卸载只读取自有 Codex 市场，远程目录故障不阻塞本地维护',async t=>{
  const f=fixture(t),run=f.services.run!;
  f.services.run=async(host,args)=>{
    if(host==='codex'&&args[0]==='plugin'&&args[1]==='list'&&args[args.indexOf('--marketplace')+1]!=='nxbridge-local')throw Error('隔离远程插件目录不可达');
    return run(host,args);
  };
  assert.equal((await setup({home:f.home},f.services) as any).installed,true);
  f.registry.codex.enabled=false;
  assert.equal((await setup({home:f.home},f.services) as any).installed,true);
  assert.equal(f.registry.codex.enabled,false);
  assert.equal((await uninstall(f.home,{},f.services) as any).removed,true);
  assert.ok(f.calls.filter(call=>call.host==='codex'&&call.args[1]==='list').length>=3);
});


test('跨版本已登记宿主仍存活或代次未知时只同步现有路径，退出后才刷新原生版本登记',async t=>{
  const f=fixture(t);await setup({home:f.home},f.services);
  const previous=path.join(path.dirname(f.cache('codex')),'0.1.0');renameSync(f.cache('codex'),previous);f.registry.codex.version='0.1.0';
  atomicJson(path.join(previous,'.codex-plugin','plugin.json'),{name:'nxbridge',version:'0.1.0'});writeFileSync(path.join(previous,'bridge.cjs'),'旧轮次已信任的字节','utf8');const before=fileHashes(previous),run=f.services.run!;
  f.services.run=async(host,args)=>{if(host==='codex'&&args[1]==='add')rmSync(previous,{recursive:true});return run(host,args);};
  f.services.nativeProcesses=async()=>[{pid:123,startedAt:'仍在运行的原生代次'}];
  const updated=await setup({home:f.home},f.services) as any;
  const update=updated.updates.find((value:any)=>value.host==='codex');
  assert.ok(existsSync(previous));assert.notDeepEqual(fileHashes(previous),before);assert.equal(update.mode,'file-sync-fallback');assert.deepEqual(update.paths,[previous]);assert.equal(readJson<any>(path.join(previous,'.codex-plugin','plugin.json')).version,VERSION);
  assert.equal(f.registry.codex.version,'0.1.0');assert.equal(update.cacheVersions[0].nativeVersion,'0.1.0');assert.equal(update.cacheVersions[0].cacheVersion,VERSION);assert.equal(update.cacheVersions[0].nativeInventoryLag,true);
  const advertised=path.join(f.home,'marketplace','plugins','codex','.codex-plugin','plugin.json'),payload=path.join(f.home,'marketplace','.nxbridge-payload','codex');
  assert.equal(readJson<any>(advertised).version,'0.1.0');assert.deepEqual(fileHashes(payload),fileHashes(previous));
  assert.ok(updated.notes.some((value:string)=>value.includes('原生清单版本可能仍显示旧版')));
  assert.deepEqual(updated.reloadRequired,{claude:false,codex:true});
  const synced=fileHashes(previous);f.services.nativeProcesses=async()=>{throw Error('隔离探测不可用');};
  const unchanged=await setup({home:f.home},f.services) as any;assert.deepEqual(fileHashes(previous),synced);assert.deepEqual(unchanged.reloadRequired,{claude:false,codex:false});assert.deepEqual(unchanged.next,autonomousNext);
  f.services.nativeProcesses=async()=>[];
  f.services.run=async(host,args)=>{if(host==='codex'&&args[1]==='add'){assert.ok(existsSync(path.join(f.home,'cache-retention-pending.json')));assert.equal(readJson<any>(advertised).version,VERSION);}return run(host,args);};
  await setup({home:f.home},f.services);assert.equal(f.registry.codex.version,VERSION);assert.ok(existsSync(f.cache('codex')));assert.equal(readJson<any>(advertised).version,VERSION);
  await setup({home:f.home},f.services);assert.equal(existsSync(previous),false);
});

test('插件文件未变仍提示原生待信任状态，已信任和元数据不可读时分别给出准确操作',async t=>{
  const f=fixture(t);await setup({home:f.home},f.services);f.trust('modified');
  const pending=await setup({home:f.home},f.services) as any;
  assert.deepEqual(pending.reloadRequired,{claude:false,codex:false});assert.equal(pending.next.length,1+autonomousNext.length);assert.match(pending.next[0],/新开一个 Codex 窗口.*\/hooks.*信任/);assert.deepEqual(pending.next.slice(1),autonomousNext);assert.match(pending.notice,/还没有重新信任/);
  const config=readFileSync(path.join(f.codex,'config.toml'),'utf8');f.trust('trusted');
  const trusted=await setup({home:f.home},f.services) as any;assert.deepEqual(trusted.next,autonomousNext);assert.match(trusted.notice,/这次更新不需要已打开的 Claude 和 Codex 窗口额外操作；以前就有的 Codex hook 报错.*仍按 nxbridge status 里的清单处理/);assert.equal(readFileSync(path.join(f.codex,'config.toml'),'utf8'),config);
  f.trust(undefined);writeFileSync(path.join(f.cache('codex'),'bridge.cjs'),'隔离旧内容','utf8');
  const unknown=await setup({home:f.home},f.services) as any;assert.equal(unknown.reloadRequired.codex,true);assert.ok(unknown.next.some((value:string)=>value.startsWith('先做这一步：')&&value.includes('显示内容已变更')));assert.ok(!unknown.next.some((value:string)=>value.includes('/reload-plugins')));
});

test('插件更新按当前存活的 Codex 根会话给出确切重启或恢复命令，已结束会话不提示',async t=>{
  const f=fixture(t);await setup({home:f.home},f.services);
  const peers=[{id:'owned',host:'codex',name:'后台搭档',owner:'nxbridge',kind:'root',sessionId:'owned-session'},{id:'user',host:'codex',name:'用户窗口',owner:'user',kind:'root',sessionId:'user-session'},{id:'gone',host:'codex',name:'已结束窗口',owner:'user',kind:'root',sessionId:'gone-session'},{id:'child',host:'codex',name:'子代理',owner:'nxbridge',kind:'subagent',sessionId:'child-session'},{id:'off',host:'codex',name:'已关闭成员',owner:'nxbridge',kind:'root',enabled:false,sessionId:'off-session'}];
  let status={peers,endpoints:peers.map(peer=>({peerId:peer.id,active:peer.id!=='gone'}))};
  const broker=f.services.broker!;
  f.services.broker=async(method,params,options)=>method==='status'?status as any:broker(method,params,options);
  writeFileSync(path.join(f.cache('codex'),'bridge.cjs'),'待更新的原插件','utf8');
  const updated=await setup({home:f.home},f.services) as any,text=updated.next.join('\n');
  assert.match(text,/nxbridge restart codex --member owned/);assert.match(text,/你自己开的 Codex 窗口：/);assert.doesNotMatch(text,/「已结束窗口」|codex resume/);assert.doesNotMatch(text,/gone-session|child-session|off-session|<成员 ?ID>|下一轮会自动恢复/);

  assert.match(text,/你自己开的 Codex 窗口：(先信任 hooks，再)?逐个退出再恢复原会话，在那之前可能一直报“plugin contents changed; hook approval required”；哪些窗口受影响、各自怎么恢复，以 nxbridge status 里的清单为准/);
  status={peers:[],endpoints:[]};writeFileSync(path.join(f.cache('codex'),'bridge.cjs'),'再次更新的原插件','utf8');
  const empty=await setup({home:f.home},f.services) as any;assert.equal(empty.next.some((value:string)=>/restart codex|codex resume/.test(value)),false);
});

test('新协调器会自动刷新时，后台 Codex 不再列手动命令；用户窗口仍逐个列出，已信任时不要求先信任',async t=>{
  const f=fixture(t);await setup({home:f.home},f.services);
  const peers=[{id:'owned',host:'codex',name:'后台搭档',owner:'nxbridge',kind:'root',sessionId:'owned-session'},{id:'user',host:'codex',name:'用户窗口',owner:'user',kind:'root',sessionId:'user-session'}];
  const status={peers,endpoints:peers.map(peer=>({peerId:peer.id,active:true})),capabilities:{codexHookAutoRefresh:true}};
  const broker=f.services.broker!;
  f.services.broker=async(method,params,options)=>method==='status'?status as any:broker(method,params,options);
  for(const trust of ['modified','trusted'] as const){
    f.trust(trust);writeFileSync(path.join(f.cache('codex'),'bridge.cjs'),'自动刷新前的原插件 '+trust,'utf8');
    const updated=await setup({home:f.home},f.services) as any,text=updated.next.join('\n');
    assert.equal(updated.reloadRequired.codex,true,trust);
    assert.match(text,/nxbridge 后台的 Codex：.*nxbridge 会在它们空闲时自动按原会话重启，不用操作/,trust);
    assert.doesNotMatch(text,/nxbridge restart codex --member owned/,trust);
    assert.match(text,/你自己开的 Codex 窗口：.*以 nxbridge status 里的清单为准/,trust);
    if(trust==='trusted'){assert.doesNotMatch(text,/先信任 hooks|先做这一步/);assert.match(text,/你自己开的 Codex 窗口：逐个退出再恢复原会话/);}
    else{assert.match(text,/先做这一步：/);assert.match(text,/信任 hooks 后，nxbridge 会在它们空闲时自动按原会话重启/);assert.match(text,/先信任 hooks，再逐个退出再恢复原会话/);}
  }

  delete (status.capabilities as any).codexHookAutoRefresh;f.trust('trusted');writeFileSync(path.join(f.cache('codex'),'bridge.cjs'),'旧协调器下的原插件','utf8');
  const manual=(await setup({home:f.home},f.services) as any).next.join('\n');
  assert.match(manual,/nxbridge restart codex --member owned/);assert.doesNotMatch(manual,/自动按原会话重启/);

  (status.capabilities as any).codexHookAutoRefresh=false;(status.endpoints[1] as any).configHome=f.codex;writeFileSync(path.join(f.cache('codex'),'bridge.cjs'),'未启动独立后台时的原插件','utf8');
  const bootstrap=(await setup({home:f.home},f.services) as any).next.join('\n');
  assert.match(bootstrap,/独立后台还没启动，没法自动重启：先在普通 PowerShell 运行一次 nxbridge bootstrap/);assert.doesNotMatch(bootstrap,/--member owned/);
  assert.match(bootstrap,/你自己开的 Codex 窗口：.*以 nxbridge status 里的清单为准/);
});

test('只是程序入口变了时，不要求信任也不承诺不报错；已有报错按状态清单处理',()=>{
  const targets={owned:[{id:'owned',name:'后台搭档'}],user:[{name:'用户窗口',sessionId:'s'}],autoRestartAvailable:true};
  const entryOnly=updateGuidance({claude:false,codex:true},false,targets,false).next.join(' ');
  assert.match(entryOnly,/你自己开的 Codex 窗口：这次更新没有改 Codex 插件的 hooks，不需要重新信任；窗口里 nxbridge 的工具要等这个窗口退出再恢复原会话后才用上新版.*按 nxbridge status 里的清单处理/);
  assert.doesNotMatch(entryOnly,/先信任 hooks|不会报错/);assert.match(entryOnly,/nxbridge 会在它们空闲时自动按原会话重启/);

  const unknownTrust=updateGuidance({claude:false,codex:true},undefined,targets,false).next;
  assert.doesNotMatch(unknownTrust.join(' '),/先信任 hooks，再|重新信任才会生效/);assert.equal(unknownTrust.some(value=>value.startsWith('先做这一步')),false);

  const pendingTrust=updateGuidance({claude:false,codex:true},true,targets,false).next.join(' ');
  assert.match(pendingTrust,/先做这一步：Codex 里 nxbridge 的 hook 需要重新信任/);assert.doesNotMatch(pendingTrust,/不需要重新信任/);
  assert.match(updateGuidance({claude:false,codex:true},true,targets,true).next.join(' '),/先信任 hooks，再逐个退出再恢复原会话/);
});

test('后台服务切换未确认时按正在运行的版本说明结果、原因和下一步',()=>{
  const partial=updateGuidance({claude:false,codex:false},false,undefined,false,{reason:'原协调器拒绝了交接准备。',log:'/h/run/broker-update.log',serving:'old'});
  const unknown=updateGuidance({claude:false,codex:false},false,undefined,false,{reason:'等待新服务就绪超时',serving:'unknown'}).notice;
  const next=updateGuidance({claude:false,codex:false},false,undefined,false,{reason:'交接结果未结算',serving:'new'});
  const prefix='更新没有全部完成：新版运行文件和插件已经装好，但协调器的切换还没确认。';
  assert.equal(partial.notice,prefix+'原协调器拒绝了交接准备。旧版协调器仍在工作，会话和消息不受影响。');
  assert.equal(next.notice,'新版协调器已经在运行，会话和消息记录都保留着。');
  assert.deepEqual(next.next,[]);
  assert.equal(unknown,prefix+'等待新服务就绪超时。现在运行的是哪个版本的协调器、能否连上，暂时确认不了；会话和消息记录都保留着。');
  assert.deepEqual(partial.next,['协调器切换结果还没确认，请重新运行 nxbridge update 完成切换；会话和消息记录都保留着。']);
  assert.match(updateGuidance({claude:false,codex:false},false,undefined,false).notice,/^更新完成/);
  assert.equal(JSON.stringify(updateGuidance({claude:false,codex:false},false,undefined,false)),JSON.stringify({next:[],notice:'更新完成，运行文件已复制到 nxbridge 私有目录，原工程目录可以移走或删除。插件内容没有变化，这次更新不需要已打开的 Claude 和 Codex 窗口额外操作；以前就有的 Codex hook 报错（如“plugin contents changed”）仍按 nxbridge status 里的清单处理。'}));
});

test('更新说明区分自动加载和需要手动确认的信任变更',()=>{
  const view=updateGuidance({claude:true,codex:true},false,{owned:[{id:'owned',name:'后台'}],user:[],autoRestartAvailable:true},true);
  assert.equal(JSON.stringify(view),JSON.stringify({next:[
    '支持自动重载的 Claude 窗口会在空闲时尝试加载新版插件。若窗口提供 /reload-plugins 命令，也可在空闲时手动执行。请以宿主实际加载的版本为准。如在用 codex MCP 备用入口，再到 /mcp 重新连接。',
    'nxbridge 后台的 Codex：nxbridge 会在它们空闲时自动按原会话重启，不用操作（忙着的等这一轮做完）。',
  ],notice:'更新完成，运行文件已复制到 nxbridge 私有目录，原工程目录可以移走或删除。插件内容有变化。支持自动重载的 Claude 窗口会在空闲时尝试加载新版，Codex 会在下次启动时加载新版。想马上更新或遇到问题时，可查看下面的提示。'}));
  const trust=updateGuidance({claude:true,codex:true},true);
  assert.match(trust.notice,/重新信任一次.*支持自动重载的 Claude 窗口会在空闲时尝试加载新版/);
  assert.doesNotMatch(updateGuidance({claude:false,codex:true},false).notice,/Claude|空闲时自动/);
});

test('安装预检拒绝 Node、命名空间、市场和命令冲突，检查失败不写安装目录',async t=>{
  const f=fixture(t);
  await assert.rejects(setup({home:f.home},{...f.services,nodeVersion:'23.0.0'}),{code:'node_version'});assert.equal(existsSync(f.home),false);
  writeFileSync(path.join(f.codex,'config.toml'),'[mcp_servers.nxbridge]\ncommand="用户命令"\n','utf8');
  await assert.rejects(setup({home:f.home},f.services),{code:'namespace_conflict'});assert.equal(existsSync(f.home),false);
  rmSync(path.join(f.codex,'config.toml'));
  f.registry.codex.market=true;f.marketSource(path.join(f.directory,'foreign'));
  await assert.rejects(setup({home:f.home},f.services),{code:'marketplace_conflict'});assert.equal(existsSync(f.home),false);
  f.registry.codex.market=false;
  const filename=path.join(f.bin,process.platform==='win32'?'nxbridge.cmd':'nxbridge');writeFileSync(filename,'用户自己的命令','utf8');
  await assert.rejects(setup({home:f.home},f.services),{code:'shim_conflict'});assert.equal(readFileSync(filename,'utf8'),'用户自己的命令');assert.equal(existsSync(f.home),false);
  rmSync(filename);const root=path.join(f.home,'marketplace');mkdirSync(root,{recursive:true});writeFileSync(path.join(root,'user.txt'),'用户目录','utf8');
  await assert.rejects(setup({home:f.home},f.services),{code:'marketplace_conflict'});assert.deepEqual(readdirSync(root),['user.txt']);
});

test('首次安装创建可撤销入口，重复 setup 同步缓存且保留两端禁用状态',async t=>{
  const f=fixture(t);writeFileSync(path.join(f.codex,'config.toml'),'[features]\ncode_mode=true\nother_feature=true\n','utf8');
  const broker=f.services.broker!;
  f.services.broker=async(method,params,options)=>{
    if(method==='ping'&&options?.start===false)throw Object.assign(Error('隔离协调器尚未运行'),{code:'ENOENT'});
    return broker(method,params,options);
  };
  const first:any=await setup({home:f.home},f.services);assert.equal(first.command,'nxbridge');assert.equal(first.installed,true);
  assert.equal(first.brokerRestarted,true);assert.equal(first.brokerUpdateFailure,undefined);assert.match(first.notice,/^更新完成/);
  const runtime=readJson<any>(path.join(f.home,'bin','runtime.json'));
  assert.ok(runtime.entry.startsWith(path.join(f.home,'runtime')+path.sep));assert.notEqual(runtime.entry,CLI_PATH);
  for(const host of ['claude','codex'] as const){f.registry[host].enabled=false;writeFileSync(path.join(f.cache(host),'skills','partner','SKILL.md'),'旧缓存','utf8');}
  f.calls.length=0;
  const next:any=await setup({home:f.home},f.services);
  assert.equal(f.calls.some(call=>['add','install','remove','uninstall'].includes(call.args[1]!)),false);
  assert.equal(f.registry.codex.enabled,false);assert.equal(f.registry.claude.enabled,false);
  assert.ok(next.updates.some((update:any)=>update.host==='codex'&&update.mode==='file-sync-fallback'));
  assert.notEqual(readFileSync(path.join(f.cache('codex'),'skills','partner','SKILL.md'),'utf8'),'旧缓存');
  const config:any=parse(readFileSync(path.join(f.codex,'config.toml'),'utf8'));assert.equal(config.features.other_feature,true);assert.equal(config.features.code_mode.enabled,true);
  const before=readFileSync(path.join(f.home,'setup-state.json'),'utf8');
  assert.equal((await setup({home:f.home,dryRun:true},f.services) as any).dryRun,true);assert.equal(readFileSync(path.join(f.home,'setup-state.json'),'utf8'),before);
});

test('只准备插件和预演均不会启动协调器',async t=>{
  const f=fixture(t);let calls=0;
  f.services.broker=async()=>{calls++;throw Error('不应调用协调器');};
  assert.equal((await setup({home:f.home,dryRun:true},f.services) as {dryRun:boolean}).dryRun,true);
  assert.equal((await setup({home:f.home,prepareOnly:true},f.services) as {prepared:boolean}).prepared,true);
  assert.equal(calls,0);
  assert.equal(existsSync(path.join(f.home,'run','broker-startup.db')),false);
});

for(const enabled of [true,false,undefined])test(`跨版本更新：Codex 启用状态 ${enabled} 决定官方登记更新或保留文件同步`,async t=>{
  const f=fixture(t);await setup({home:f.home},f.services);
  const original=f.cache('codex');f.registry.codex.version='0.1.0';renameSync(original,f.cache('codex'));
  f.registry.codex.enabled=enabled;const previous=f.cache('codex'),configuration=readFileSync(path.join(f.codex,'config.toml'),'utf8');f.calls.length=0;
  const result:any=await setup({home:f.home},f.services);
  const adds=f.calls.filter(call=>call.host==='codex'&&call.args[1]==='add');
  assert.equal(adds.length,enabled===true?1:0);assert.equal(f.registry.codex.enabled,enabled);
  assert.equal(f.registry.codex.version,enabled===true?VERSION:'0.1.0');
  assert.equal(readJson<any>(path.join(f.home,'marketplace','plugins','codex','.codex-plugin','plugin.json')).version,enabled===true?VERSION:'0.1.0');
  assert.equal(result.updates.find((update:any)=>update.host==='codex').mode,enabled===true?'official-update':'file-sync-fallback');
  if(enabled!==true)assert.ok(result.notes.some((note:string)=>note.includes('原生清单版本可能仍显示旧版')));
  for(const cache of installedCacheDirectories(f.codex,'codex'))assert.equal(readJson<any>(path.join(cache,'.codex-plugin','plugin.json')).version,VERSION);
  assert.equal(readJson<any>(path.join(f.cache('codex'),'.codex-plugin','plugin.json')).version,VERSION);

  if(enabled===true)assert.equal(existsSync(previous),false);
  else assert.equal(readJson<any>(path.join(previous,'.codex-plugin','plugin.json')).version,VERSION);
  assert.equal(readFileSync(path.join(f.codex,'config.toml'),'utf8'),configuration);
});

test('安装中途失败保留进度，重试修复缺失的宿主与缓存',async t=>{
  const f=fixture(t);f.fail('codex plugin add');
  await assert.rejects(setup({home:f.home},f.services),/隔离故障/);
  assert.equal(readJson<any>(path.join(f.home,'setup-state.json')).claudeInstalled,true);
  f.fail('');f.calls.length=0;await setup({home:f.home},f.services);
  assert.equal(f.calls.some(call=>call.host==='claude'&&call.args[1]==='install'),false);
  assert.equal(f.registry.codex.installed,true);
  f.registry.codex.installed=false;rmSync(f.cache('codex'),{recursive:true});await setup({home:f.home},f.services);
  assert.equal(installedCacheDirectories(f.codex,'codex').length,1);
});
