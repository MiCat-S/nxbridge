import test from 'node:test';
import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import { cpSync, renameSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {promisify} from 'node:util';
import { parse, stringify } from 'smol-toml';
import { preparePlugins, setup, uninstall, type SetupServices } from '../install/setup.js';
import {BridgeError} from '../shared/errors.js';
import {controlCommandStarts} from '../process/contained-command.js';
import { installWrapper } from '../hosts/shell.js';
import { planShim } from '../install/installation.js';
import { RpcClient } from '../ipc/rpc.js';
import {loadConfig} from '../config/load.js';
import { randomUUID } from 'node:crypto';
import { forgetOwnedProcess,ownedProcesses,prepareProcessRegistry,processRegistryDirectory } from '../process/owned-processes.js';
import { saveManagedRuntime,runtimeFor } from '../hosts/managed-runtimes.js';
import { managedMarker } from '../install/installation.js';
import { unknownContainerFixture } from './unknown-container-fixture.js';
import {brokerOwnerFile,withBrokerOwnerGuard} from '../broker/broker-owner.js';
import {installationEnabled} from '../ipc/ipc.js';
import {Store} from '../storage/store.js';
import {ROOM_SCHEMA_VERSION} from '../shared/room-schema-version.js';

import {ensureAgyHookDir} from '../hosts/agy/hook-bundle.js';
import { fixture } from './setup-fixture.js';
import {overrideEnvironment} from './support/environment.js';
import {readOnlyNodeFixture} from './support/temporary.js';
import {activeRuntime} from '../install/runtime-install.js';
import {upgradeFixture} from './support/broker-upgrade-fixture.js';

test('同一构建的运行文件漂移可通过完整普通卸载后重装修复，配置和账本保留',async t=>{
  const f=fixture(t),userConfig=path.join(f.home,'config.toml');
  mkdirSync(f.home,{recursive:true});
  writeFileSync(userConfig,'[questions]\ntimeout_ms = 4321\n','utf8');await setup({home:f.home},f.services);
  const before=activeRuntime(f.home)!;
  const dbFile=path.join(f.home,'nxbridge.db'),db=new Store(dbFile);
  db.setSetting('sameBuildRepairFixture','保留');db.close();
  const configBefore=readFileSync(userConfig,'utf8');
  writeFileSync(before.entry,'// 隔离测试：运行文件与构建清单不一致。\n','utf8');
  await assert.rejects(setup({home:f.home},f.services),{code:'runtime_drift'});
  const removed=await uninstall(f.home,{},f.services) as {removed:boolean;failures:string[];purged:boolean};
  assert.equal(removed.removed,true,JSON.stringify(removed));assert.equal(removed.purged,false);
  assert.equal(existsSync(before.directory),false);
  assert.equal(readFileSync(userConfig,'utf8'),configBefore);
  await setup({home:f.home},f.services);
  const restored=activeRuntime(f.home)!;assert.equal(restored.buildId,before.buildId);
  assert.notEqual(readFileSync(restored.entry,'utf8'),'// 隔离测试：运行文件与构建清单不一致。\n');
  const retained=new Store(dbFile);try{assert.equal(retained.setting('sameBuildRepairFixture'),'保留');}finally{retained.close();}
});

test('卸载预览不写文件；正常卸载恢复配置、删除自有入口并保留账本',async t=>{
  const f=fixture(t);writeFileSync(path.join(f.codex,'config.toml'),'[features]\ncode_mode=true\n','utf8');await setup({home:f.home},f.services);
  f.retainCache();
  const agyHooks=ensureAgyHookDir(f.home);
  const ledger=path.join(f.home,'nxbridge.db'),history={message:'保留账本'};
  const store=new Store(ledger);try{store.event('uninstall.fixture',history);}finally{store.close();}
  const ledgerSnapshot=readFileSync(ledger);
  const snapshot=readFileSync(path.join(f.home,'setup-state.json'),'utf8');
  const preview:any=await uninstall(f.home,{dryRun:true,purge:true},f.services);assert.equal(preview.dryRun,true);assert.ok(preview.actions.some((action:string)=>action.includes(f.home)));assert.equal(readFileSync(path.join(f.home,'setup-state.json'),'utf8'),snapshot);assert.equal(existsSync(agyHooks),true);
  assert.deepEqual(readFileSync(ledger),ledgerSnapshot);
  const removed:any=await uninstall(f.home,{},f.services);assert.equal(removed.removed,true);assert.equal(removed.purged,false);assert.equal(existsSync(path.join(f.home,'marketplace')),false);assert.equal(existsSync(agyHooks),false);
  const retained=Store.openMaintenance(ledger);try{assert.deepEqual(retained.events().find(event=>event.type==='uninstall.fixture')?.data,history);}finally{retained.close();}
  assert.equal((parse(readFileSync(path.join(f.codex,'config.toml'),'utf8')) as any).features.code_mode,true);
  assert.equal(existsSync(path.join(f.bin,process.platform==='win32'?'nxbridge.cmd':'nxbridge')),false);
  assert.equal(existsSync(f.cache('claude')),false);assert.equal(existsSync(f.cache('codex')),false);
  assert.equal((await uninstall(f.home,{},f.services) as any).removed,true);
});

test('卸载命令保留无法读取的记录库和独立入口，恢复记录库后可以完成卸载',async t=>{
  const f=await upgradeFixture(t);
  f.publish();
  const ledger=path.join(f.home,'nxbridge.db'),store=new Store(ledger),history={message:'卸载后仍可读取的历史'};
  try{store.event('uninstall.fixture',history);}finally{store.close();}
  const backup=readFileSync(ledger),damaged=Buffer.from(backup),originalEntry=readFileSync(f.entry);
  damaged.fill(0,0,16);
  writeFileSync(ledger,damaged);
  const run=(args:string[],flags:string[]=[])=>promisify(execFile)(process.execPath,[...flags,f.entry,'uninstall',...args],{
    env:{...process.env,NXBRIDGE_HOME:f.home},encoding:'utf8',timeout:20000,windowsHide:true,
  });
  const result=JSON.parse((await run(['--json'])).stdout);
  assert.equal(result.removed,false);
  assert.equal(result.cleanupPending,true);
  assert.equal(result.purged,false);
  assert.ok(result.notice.includes(ledger));
  assert.match(result.notice,/备份.*再运行/);
  assert.match(result.notice,/没有备份.*维护者协助恢复/);
  assert.ok(result.retryCommand.includes(f.entry));
  assert.ok(result.notice.includes(result.retryCommand));
  assert.doesNotMatch(result.retryCommand,/--purge/);
  assert.deepEqual(readFileSync(ledger),damaged);
  assert.deepEqual(readFileSync(f.entry),originalEntry);

  const tty='data:text/javascript,Object.defineProperty(process.stdout,"isTTY",{value:true})';
  const {stdout}=await run(['--purge'],['--import',tty]);
  assert.match(stdout,/卸载未完全完成/);
  assert.match(stdout,/备份.*再运行/);
  assert.match(stdout,/没有备份.*维护者协助恢复/);
  assert.ok(stdout.includes(f.entry));
  assert.deepEqual(readFileSync(ledger),damaged);
  assert.deepEqual(readFileSync(f.entry),originalEntry);

  writeFileSync(ledger,backup);
  const newer=new DatabaseSync(ledger);
  try{newer.exec('PRAGMA user_version='+String(ROOM_SCHEMA_VERSION+1));}finally{newer.close();}
  const newerSnapshot=readFileSync(ledger),incompatible=JSON.parse((await run(['--json'])).stdout);
  assert.equal(incompatible.removed,false);
  assert.equal(incompatible.cleanupPending,true);
  assert.match(incompatible.notice,/来自较新版本.*能读取它的较新版本/);
  assert.equal(incompatible.retryCommand,undefined);
  assert.ok(!incompatible.notice.includes(f.entry));
  assert.deepEqual(readFileSync(ledger),newerSnapshot);
  assert.deepEqual(readFileSync(f.entry),originalEntry);

  writeFileSync(ledger,backup);
  const recovered=JSON.parse((await run(['--json'])).stdout);
  assert.equal(recovered.removed,true,JSON.stringify(recovered));
  assert.equal(existsSync(f.entry),false);
  const retained=Store.openMaintenance(ledger);try{assert.deepEqual(retained.events().find(event=>event.type==='uninstall.fixture')?.data,history);}finally{retained.close();}
});

test('卸载独立处理宿主失败，保留可重试状态；缺失状态记录仍按自有标记清理',async t=>{
  const f=fixture(t);await setup({home:f.home},f.services);f.fail('codex plugin remove');
  const partial:any=await uninstall(f.home,{},f.services);assert.equal(partial.removed,false);assert.equal(f.registry.claude.installed,false);assert.equal(f.registry.codex.installed,true);assert.equal(existsSync(path.join(f.home,'bin','nxbridge.cjs')),true);
  assert.match(partial.notice,/卸载没有全部完成.*uninstall/);assert.doesNotMatch(partial.notice,/--purge/);
  f.fail('');assert.equal((await uninstall(f.home,{},f.services) as any).removed,true);
  await setup({home:f.home},f.services);rmSync(path.join(f.home,'setup-state.json'));
  const missing:any=await uninstall(f.home,{},f.services);assert.equal(missing.removed,true);assert.equal(f.registry.claude.market,false);assert.equal(f.registry.codex.installed,false);
  assert.equal(existsSync(path.join(f.bin,process.platform==='win32'?'nxbridge.cmd':'nxbridge')),false);
});

test('用户修改的 shim 与命名空间保留；明确 purge 只清除可核验的私有目录',async t=>{
  const f=fixture(t);await setup({home:f.home},f.services);
  const configFile=path.join(f.codex,'config.toml'),userConfig:any=parse(readFileSync(configFile,'utf8'));userConfig.features.code_mode.user_setting='保留用户修改';writeFileSync(configFile,stringify(userConfig),'utf8');
  const shim=path.join(f.bin,process.platform==='win32'?'nxbridge.cmd':'nxbridge');writeFileSync(shim,'用户替换的命令','utf8');
  const profile=path.join(f.directory,'user-profile');installWrapper({home:f.home,file:profile,shell:'bash'});
  const edited=readFileSync(profile,'utf8').replace('codex() {','codex() { # 用户修改\n');writeFileSync(profile,edited,'utf8');
  const preserved:any=await uninstall(f.home,{purge:true},f.services);assert.equal(preserved.purged,true);assert.equal(readFileSync(shim,'utf8'),'用户替换的命令');assert.equal(existsSync(f.home),true);
  assert.equal(readFileSync(profile,'utf8'),edited);assert.match(preserved.wrappers.notes.join(' '),/已被修改/);
  assert.match(readFileSync(configFile,'utf8'),/保留用户修改/);
  const clean=fixture(t);await setup({home:clean.home},clean.services);writeFileSync(path.join(clean.home,'history.txt'),'自有历史','utf8');
  assert.equal((await uninstall(clean.home,{purge:true},clean.services) as any).purged,true);
  assert.deepEqual(readdirSync(clean.home).sort(),['run','setup-state.json']);
  assert.equal(installationEnabled(clean.home),false);
  assert.equal(existsSync(brokerOwnerFile(clean.home)),true);
  assert.equal(existsSync(clean.codex),true);
});

test('私有目录内被修改的命令不能随 purge 删除',async t=>{
  const f=fixture(t);await setup({home:f.home},f.services);
  const entry=path.join(f.home,'bin','nxbridge.cjs');writeFileSync(entry,'用户的改动','utf8');
  const result:any=await uninstall(f.home,{purge:true},f.services);
  assert.equal(result.purged,false);assert.equal(readFileSync(entry,'utf8'),'用户的改动');
});

test('卸载遇到缺失的宿主命令和拒绝连接的旧套接字，保留原生配置后可继续清理',async t=>{
  const f=fixture(t);await setup({home:f.home},f.services);
  const file=path.join(f.codex,'config.toml'),before=readFileSync(file,'utf8');
  const services:Partial<SetupServices>={...f.services,
    broker:async()=>{throw Object.assign(Error('协调器没有监听'),{code:'ECONNREFUSED'});},
    run:async host=>{throw Object.assign(Error('宿主命令已移除'),{code:host==='codex'?'cli_missing':'launch_command_missing'});},
    control:async()=>{throw Object.assign(Error('宿主命令已移除'),{code:'ENOENT'});},
  };
  const result:any=await uninstall(f.home,{},services);
  assert.equal(result.removed,true);assert.match(result.notes.join(' '),/保留原有命名空间配置/);
  assert.equal((await uninstall(f.home,{purge:true},services) as any).purged,true);
  assert.equal(readFileSync(file,'utf8'),before);
});

test('普通卸载保留未知容器，明确 purge 收尾不再被信息提示或无原生 PID 的预约阻塞',{skip:process.platform!=='win32'},async t=>{
  const f=fixture(t);await setup({home:f.home},f.services);const record=await unknownContainerFixture(f.home);
  saveManagedRuntime(f.home,{id:record.proof.launchId!,owner:managedMarker(f.home),kind:'owned',state:'starting',createdAt:Date.now(),endpoint:'unix://purge-unconfirmed'});
  try{
    const normal=await uninstall(f.home,{},f.services) as any;assert.equal(normal.purged,false);assert.equal(ownedProcesses(f.home).records.length,1);assert.ok(runtimeFor(f.home,{id:record.proof.launchId}));
    const purged=await uninstall(f.home,{purge:true},f.services) as any;assert.equal(purged.purged,true);assert.deepEqual(purged.failures,[]);assert.equal(purged.processes.removed,true);assert.match(purged.notes.join(' '),/未确认.*全部退出/);assert.equal(installationEnabled(f.home),false);assert.equal(existsSync(record.completionFile!),false);
  }finally{forgetOwnedProcess(record);}
});

test('卸载 purge 在协调器持锁时保留账本，锁释放后清除数据仍保留同一锁 inode',async t=>{
  const f=fixture(t);
  await setup({home:f.home},f.services);
  const ledger=path.join(f.home,'nxbridge.db');
  const store=Store.openLegacyFixture(ledger);
  store.event('purge.fixture',{message:'待清除的历史'});
  store.close();
  const history=readFileSync(ledger);
  const file=brokerOwnerFile(f.home);
  const before=await withBrokerOwnerGuard(f.home,async()=>{
    const inode=statSync(file,{bigint:true});
    const result=await uninstall(f.home,{purge:true},f.services) as {purged:boolean};
    assert.equal(result.purged,false);
    assert.deepEqual(readFileSync(ledger),history);
    return inode;
  });
  const result=await uninstall(f.home,{purge:true},f.services) as {purged:boolean;failures:string[]};
  assert.equal(result.purged,true,JSON.stringify(result.failures));
  assert.equal(existsSync(ledger),false);
  assert.equal(statSync(file,{bigint:true}).ino,before.ino);
  assert.equal(installationEnabled(f.home),false);
});

test('明确 purge 清除记录提交前遗留的孤立完成凭据，普通卸载保留',async t=>{
  const f=fixture(t);await setup({home:f.home},f.services);await prepareProcessRegistry(f.home);const orphan=path.join(processRegistryDirectory(f.home),randomUUID()+'.json.done');writeFileSync(orphan,'','utf8');
  assert.equal((await uninstall(f.home,{},f.services) as any).purged,false);assert.equal(existsSync(orphan),true);
  const result=await uninstall(f.home,{purge:true},f.services) as any;assert.equal(result.purged,true);assert.deepEqual(result.failures,[]);assert.equal(result.processes.orphanReceiptsRemoved,1);assert.equal(existsSync(orphan),false);
});

test('缓存位置采用官方清单；旧安装缺失状态文件和新标记时仍能核验来源',async t=>{
  const f=fixture(t),services={...f.services,claudeDirectory:path.join(f.directory,'managed-config')};
  await setup({home:f.home},services);assert.equal(existsSync(f.cache('claude')),true);
  rmSync(path.join(f.home,'setup-state.json'));rmSync(path.join(f.home,'marketplace','.nxbridge-owned.json'));
  assert.equal((await uninstall(f.home,{},services) as any).removed,true);assert.equal(f.registry.claude.installed,false);
});

test('插件准备和安装共享空目录与旧状态归属规则，不因缺少新标记卡住修复',async t=>{
  const f=fixture(t),root=path.join(f.home,'marketplace');mkdirSync(root,{recursive:true});
  assert.equal((await setup({home:f.home,dryRun:true},f.services) as any).dryRun,true);
  await setup({home:f.home},f.services);rmSync(path.join(root,'.nxbridge-owned.json'));rmSync(path.join(root,'.agents'),{recursive:true});rmSync(path.join(root,'plugins'),{recursive:true});
  writeFileSync(path.join(root,'interrupted.txt'),'中断准备留下的内容','utf8');
  assert.equal((await setup({home:f.home},f.services) as any).installed,true);
  assert.equal(existsSync(path.join(root,'.nxbridge-owned.json')),true);
});

test('原生配置层和已安装插件提供配置目录时无需预先解析宿主路径',async t=>{
  const f=fixture(t),root=await preparePlugins(f.home),services={...f.services};
  delete services.codexDirectory;delete services.claudeDirectory;
  cpSync(path.join(root,'plugins','claude'),f.cache('claude'),{recursive:true});f.registry.claude.installed=true;
  const result=await setup({home:f.home,dryRun:true},services) as any;
  assert.equal(result.launches.codex.configHome,f.codex);assert.equal(result.launches.claude.configHome,f.claude);
  assert.equal(existsSync(path.join(f.home,'setup-state.json')),false);
});

test('没有 PATH 可写目录时提供完整命令，未在 PATH 的注入目录不会被写入',t=>{
  const f=fixture(t),plan=planShim(f.home,{directories:[f.bin],pathValue:path.join(f.directory,'other')});assert.equal(plan.directory,null);assert.equal(plan.files.length,0);assert.match(plan.command,/nxbridge\.cjs/);assert.equal(readdirSync(f.bin).length,0);
});

test('其他安装的 Codex 缓存不阻止同步自有版本，也不允许原生 add 覆盖',async t=>{
  const f=fixture(t);await setup({home:f.home},f.services);
  const original=f.cache('codex'),foreign=path.join(path.dirname(original),'0.0.1');
  cpSync(original,foreign,{recursive:true});
  const marker=path.join(foreign,'runtime.json'),content=JSON.stringify({home:path.join(f.directory,'other')});
  writeFileSync(marker,content,'utf8');
  f.registry.codex.version='0.1.0';renameSync(original,f.cache('codex'));f.calls.length=0;
  const result:any=await setup({home:f.home},f.services);
  assert.equal(result.installed,true);assert.match(result.notes.join(' '),/跳过可能覆盖/);
  assert.equal(f.calls.some(call=>call.host==='codex'&&call.args[1]==='add'),false);
  assert.equal(readFileSync(marker,'utf8'),content);
  assert.ok(!JSON.parse(readFileSync(path.join(f.home,'setup-state.json'),'utf8')).cacheDirectories.some((cache:any)=>cache.directory===foreign));
});

test('命名空间迁移写入前中断，重跑仍只替换旧安装新增的名称，卸载保留后续修改',async t=>{
  const f=fixture(t),configFile=path.join(f.codex,'config.toml'),stateFile=path.join(f.home,'setup-state.json');
  const names={enabled:true,server_names:['notes','claude']},code={enabled:false,direct_only_tool_namespaces:['claude']};
  mkdirSync(f.home);
  writeFileSync(stateFile,JSON.stringify({version:1,marketplace:path.join(f.home,'marketplace'),hostHomes:{codex:f.codex,claude:f.claude},codexInstalled:true,claudeInstalled:false,changes:[
    {keyPath:'features.non_prefixed_mcp_tool_names',before:{enabled:true,server_names:['notes']},after:names},
    {keyPath:'features.code_mode',before:false,after:code},
  ]}),'utf8');
  writeFileSync(configFile,stringify({features:{non_prefixed_mcp_tool_names:{...names,server_names:[...names.server_names,'other']},code_mode:code}}),'utf8');
  await assert.rejects(setup({home:f.home},{...f.services,checkpoint:step=>{if(step==='namespace-state')throw Error('模拟写入中断');}}),/模拟写入中断/);
  assert.equal(f.edits.length,0);
  await setup({home:f.home},f.services);
  const config:any=parse(readFileSync(configFile,'utf8'));
  assert.deepEqual(config.features.non_prefixed_mcp_tool_names.server_names,['notes','other','nxbridge']);
  assert.deepEqual({...config.features.code_mode},{enabled:false,direct_only_tool_namespaces:['nxbridge']});
  config.features.non_prefixed_mcp_tool_names.server_names.push('claude','later');
  writeFileSync(configFile,stringify(config),'utf8');
  assert.equal((await uninstall(f.home,{},f.services) as any).removed,true);
  const restored:any=parse(readFileSync(configFile,'utf8'));
  assert.deepEqual(restored.features.non_prefixed_mcp_tool_names.server_names,['notes','other','claude','later']);
  assert.equal(restored.features.code_mode,false);
});

test('用户自己的 claude 服务不冲突，两个列表中预先存在的名称均不归安装器所有',async t=>{
  const f=fixture(t),file=path.join(f.codex,'config.toml');
  const original={mcp_servers:{claude:{command:'独立服务'}},features:{
    non_prefixed_mcp_tool_names:{enabled:true,server_names:['claude']},code_mode:{direct_only_tool_namespaces:['nxbridge','notes']},
  }};
  writeFileSync(file,stringify(original),'utf8');
  await setup({home:f.home},f.services);
  assert.deepEqual((parse(readFileSync(file,'utf8')) as any).features.non_prefixed_mcp_tool_names.server_names,['claude','nxbridge']);
  assert.equal((await uninstall(f.home,{},f.services) as any).removed,true);
  assert.deepEqual(parse(readFileSync(file,'utf8')),parse(stringify(original)));
});

test('旧安装直接卸载只清理各列表里有归属记录的名称',async t=>{
  const f=fixture(t),file=path.join(f.codex,'config.toml');
  mkdirSync(f.home);
  writeFileSync(path.join(f.home,'setup-state.json'),JSON.stringify({version:1,marketplace:path.join(f.home,'marketplace'),hostHomes:{codex:f.codex,claude:f.claude},codexInstalled:false,claudeInstalled:false,changes:[
    {keyPath:'features.non_prefixed_mcp_tool_names',before:null,after:{enabled:true,server_names:['claude']}},
    {keyPath:'features.code_mode',before:{direct_only_tool_namespaces:['claude']},after:{direct_only_tool_namespaces:['claude','nxbridge']}},
  ]}),'utf8');
  writeFileSync(file,stringify({features:{
    non_prefixed_mcp_tool_names:{enabled:true,server_names:['claude','nxbridge']},
    code_mode:{direct_only_tool_namespaces:['claude','nxbridge','notes']},
  }}),'utf8');
  assert.equal((await uninstall(f.home,{},f.services) as any).removed,true);
  const {features}:any=parse(readFileSync(file,'utf8'));
  assert.deepEqual(features.non_prefixed_mcp_tool_names.server_names,['nxbridge']);
  assert.deepEqual(features.code_mode.direct_only_tool_namespaces,['claude','notes']);
});

test('命名空间管理策略在安装前检查，严格第三方工具策略沿用原生 MCP',async t=>{
  const control=(strict:boolean):SetupServices['control']=>async()=>{
    const rpc=new RpcClient(message=>{
      assert.ok(['config/read','configRequirements/read'].includes(message.method!));
      const result=message.method==='config/read'?{config:{features:{code_mode_only_strict_3p_tools:strict}}}:{requirements:{featureRequirements:{non_prefixed_mcp_tool_names:false}}};
      queueMicrotask(()=>rpc.receive({id:message.id,result}));
    },()=>{});return rpc;
  };
  for(const strict of [true,false]){
    const f=fixture(t),result:any=await setup({home:f.home},{...f.services,control:control(strict)});
    assert.equal(result.toolMode,'policy-controlled-mcp');assert.equal(f.edits.length,0);
    assert.match(result.notes.join(' '),/原生 MCP 策略/);assert.equal(existsSync(path.join(f.codex,'config.toml')),false);
  }
});

test('配置有误时，预览、准备插件和完整安装都在写入前指出同一个错误',async t=>{
  const f=fixture(t),file=path.join(f.home,'config.toml'),invalid='[questions]\ntimeout_ms=-1\n';
  mkdirSync(f.home);writeFileSync(file,invalid);
  for(const prepareOnly of [true,false])for(const dryRun of [true,false]){
    await assert.rejects(setup({home:f.home,prepareOnly,dryRun},f.services),{code:'invalid_config',message:/config\.toml:2:1.*questions\.timeout_ms/});
    assert.deepEqual(readdirSync(f.home),['config.toml']);
    assert.equal(readFileSync(file,'utf8'),invalid);
  }
  assert.deepEqual(f.calls,[]);
});

test('安装选项与手写配置冲突时，预览和安装都不启动宿主或保存待恢复的安装记录',async t=>{
  const f=fixture(t),file=path.join(f.home,'config.toml');
  mkdirSync(f.home);writeFileSync(file,'[hosts.codex]\ncommand=["user-command"]\n');
  for(const dryRun of [true,false]){
    await assert.rejects(setup({home:f.home,dryRun,commands:{codex:null}},f.services),{code:'config_user_override'});
    assert.deepEqual(readdirSync(f.home),['config.toml']);
  }
  assert.deepEqual(f.calls,[]);
});

test('启动命令与配置目录只在预检通过后保存，预览与失败不改配置',async t=>{
  const f=fixture(t),configFile=path.join(f.home,'config.managed.toml'),commands={codex:[process.execPath,'包装 参数'],claude:[process.execPath,'另一个 参数']},hostHomes={codex:f.codex,claude:f.claude};
  const preview:any=await setup({home:f.home,dryRun:true,commands,hostHomes},f.services);assert.equal(preview.dryRun,true);assert.equal(preview.launches.codex.configHome,f.codex);assert.equal(existsSync(configFile),false);
  f.fail('claude --version');await assert.rejects(setup({home:f.home,commands,hostHomes},f.services),/隔离故障/);assert.equal(existsSync(configFile),false);f.fail('');
  await setup({home:f.home,commands,hostHomes},f.services);
  let saved=loadConfig(f.home);assert.deepEqual(saved.codexCommand,commands.codex);assert.deepEqual(saved.claudeCommand,commands.claude);assert.equal(saved.codexHome,f.codex);assert.equal(saved.claudeHome,f.claude);
  const before=readFileSync(configFile,'utf8');await setup({home:f.home,dryRun:true,commands:{codex:null}},f.services);assert.equal(readFileSync(configFile,'utf8'),before);
  await setup({home:f.home,commands:{codex:null}},f.services);saved=loadConfig(f.home);assert.equal(saved.codexCommand,undefined);assert.deepEqual(saved.claudeCommand,commands.claude);
  const other=path.join(f.directory,'other-home');mkdirSync(other);
  await assert.rejects(setup({home:f.home,hostHomes:{codex:other}},{...f.services,codexDirectory:other}),{code:'launch_home_changed'});assert.equal(loadConfig(f.home).codexHome,f.codex);
});

test('普通更新控制原安装目录，不把已记录的安装目录写成新的启动 pin',async t=>{
  const f=fixture(t);await setup({home:f.home},f.services);
  let checked=false;
  await setup({home:f.home},{...f.services,control:async config=>{assert.equal(config.codexHome,f.codex);assert.equal(config.claudeHome,f.claude);checked=true;return f.services.control!(config);}});
  assert.equal(checked,true);const saved=loadConfig(f.home);assert.equal(saved.codexHome,undefined);assert.equal(saved.claudeHome,undefined);
});

test('Windows 正式安装只有 Gemini 时，版本和清单探测不在安装目标留下原生助手',{skip:process.platform!=='win32'},async t=>{
  const f=fixture(t),binary=path.join(f.bin,'agy.exe');

  t.mock.method(process,'cwd',()=>f.directory);
  t.after(overrideEnvironment({USERPROFILE:f.directory}));
  readOnlyNodeFixture(binary);
  writeFileSync(path.join(f.directory,'plugin'),`
    if(process.argv.slice(2).join(' ')==='list --json')
      process.stdout.write(JSON.stringify([{name:'nxbridge',enabled:false}]));
  `,'utf8');
  mkdirSync(f.home);
  writeFileSync(path.join(f.home,'config.toml'),stringify({hosts:{agy:{binary}}}),'utf8');
  f.services.run=async host=>{throw new BridgeError('cli_missing','找不到 '+host);};
  delete f.services.agy;
  const before=controlCommandStarts().version??0;
  await assert.rejects(setup({home:f.home},f.services),{code:'setup_hosts_required',message:/插件已停用/});
  assert.equal(controlCommandStarts().version,before+1);
  assert.deepEqual(readdirSync(f.home),['config.toml']);
});

test('dry-run 清理新建的空归属目录，既有目录与异常诊断保留',async t=>{
  const f=fixture(t),control=f.services.control!,directory=processRegistryDirectory(f.home);
  f.services.control=async config=>{await prepareProcessRegistry(f.home);return control(config);};
  await setup({home:f.home,dryRun:true},f.services);assert.equal(existsSync(directory),false);
  mkdirSync(directory,{recursive:true});await setup({home:f.home,dryRun:true},f.services);assert.equal(existsSync(directory),true);
  writeFileSync(path.join(directory,'keep.txt'),'其他进程的证据','utf8');f.fail('codex plugin list');
  await assert.rejects(setup({home:f.home,dryRun:true},f.services));assert.equal(readFileSync(path.join(directory,'keep.txt'),'utf8'),'其他进程的证据');rmSync(directory,{recursive:true});
});

test('dry-run 与真实安装共享版本预检，旧 Codex 在写入前拒绝而旧 Claude 仍按能力判断',async t=>{
  const old=fixture(t),oldRun:SetupServices['run']=async(host,args)=>args[0]==='--version'?(host==='codex'?'codex-cli 0.120.0':'2.0.1 (Claude Code)'):old.services.run!(host,args);
  for(const dryRun of [true,false]){await assert.rejects(setup({home:old.home,dryRun},{...old.services,run:oldRun}),{code:'codex_version'});assert.equal(existsSync(old.home),false);assert.equal(old.edits.length,0);}
  const f=fixture(t),run:SetupServices['run']=async(host,args)=>args[0]==='--version'?(host==='codex'?'codex-cli 0.164.0':'2.0.1 (Claude Code)'):f.services.run!(host,args);
  const preview:any=await setup({home:f.home,dryRun:true},{...f.services,run});
  assert.equal(existsSync(f.home),false);assert.equal(preview.bin.directory,f.bin);assert.match(preview.bin.reason,/指定/);
  assert.equal(preview.preflight.requiredCapabilities.passed,true);assert.equal(preview.preflight.compatibility.hosts.codex.status,'tested');assert.equal(preview.preflight.compatibility.hosts.claude.status,'older-than-tested');
  const result:any=await setup({home:f.home},{...f.services,run});
  assert.deepEqual(result.preflight.requiredCapabilities,preview.preflight.requiredCapabilities);assert.deepEqual(result.preflight.compatibility,preview.preflight.compatibility);
  const failed=fixture(t);failed.fail('codex plugin list');
  for(const dryRun of [true,false]){await assert.rejects(setup({home:failed.home,dryRun},failed.services),/隔离故障/);assert.equal(existsSync(failed.home),false);}
});

test('自定义命令版本输出无法识别时按必需能力预检判断',async t=>{
  const f=fixture(t),commands={codex:[process.execPath,'codex-wrapper'],claude:[process.execPath,'claude-wrapper']};
  const unknown:SetupServices['run']=async(host,args)=>args[0]==='--version'?`${host} wrapper build unknown`:f.services.run!(host,args);
  for(const dryRun of [true,false]){
    const result:any=await setup({home:f.home,dryRun,commands},{...f.services,nodeVersion:'27.0.0',run:unknown});
    assert.equal(result.preflight.compatibility.hosts.codex.status,'unrecognized');
    assert.equal(result.preflight.requiredCapabilities.passed,true);assert.equal(result.preflight.compatibility.hosts.claude.status,'unrecognized');
    assert.ok(result.notes.some((note:string)=>note.includes('自定义 claude')&&note.includes('必需能力检查')));
  }
  const failed=fixture(t);failed.fail('codex plugin list');
  await assert.rejects(setup({home:failed.home,commands},{...failed.services,run:async(host,args)=>args[0]==='--version'?'wrapper':failed.services.run!(host,args)}),{code:'preflight_failed'});
  assert.equal(existsSync(failed.home),false);
});

test('市场清单支持宿主包装格式，不把未知内容当作空清单',async t=>{
  const f=fixture(t);
  const probe=(content:string)=>setup({home:f.home,dryRun:true},{...f.services,run:async(host,args)=>{
    if(args[0]==='plugin')return args[1]==='marketplace'?'{"marketplaces":[]}':content;
    return f.services.run!(host,args);
  }});
  await probe('{"plugins":[]}');
  await assert.rejects(probe('{}'),{code:'preflight_failed'});
  assert.equal(existsSync(f.home),false);
});

test('一个市场的清单读取失败时，等另一端退出后才结束预检',async t=>{
  const f=fixture(t);
  let done=false;
  const run:SetupServices['run']=async(host,args)=>{
    if(args[0]==='plugin'){
      if(host==='codex')throw Error('清单失败');
      if(args[1]==='list'){await new Promise<void>(resolve=>setImmediate(resolve));done=true;}
    }
    return f.services.run!(host,args);
  };
  await assert.rejects(setup({home:f.home,dryRun:true},{...f.services,run}),{code:'preflight_failed'});
  assert.ok(done);assert.equal(existsSync(f.home),false);
});

test('dry-run 与实际安装都拒绝空清单输出和无效发布来源，失败有版本及输出诊断',async t=>{
  const f=fixture(t),run:SetupServices['run']=async(host,args)=>host==='codex'&&args[0]==='plugin'&&args[1]==='list'?'':f.services.run!(host,args);
  for(const dryRun of [true,false]){
    await assert.rejects(setup({home:f.home,dryRun},{...f.services,run}),error=>{assert.equal((error as any).code,'preflight_failed');assert.match((error as Error).message,/codex-cli 0\.166\.0/);assert.match((error as Error).message,/退出码=0/);assert.match((error as Error).message,/标准输出末尾：.*空/);return true;});
    await assert.rejects(setup({home:f.home,dryRun,from:path.join(f.directory,'missing-release')},f.services),{code:'publish_missing'});
    assert.equal(existsSync(f.home),false);
  }
});
