import test,{type TestContext} from 'node:test';
import assert from 'node:assert/strict';
import fs,{cpSync,existsSync,mkdirSync,readFileSync,rmSync,writeFileSync} from 'node:fs';
import {syncBuiltinESMExports} from 'node:module';
import {execFileSync,spawnSync} from 'node:child_process';
import path from 'node:path';
import {fixture,publishRevision} from './setup-fixture.js';
import {setup,uninstall} from '../install/setup.js';
import {installAgyPlugin,preflightAgyPlugin,uninstallAgyPlugin} from '../install/agy-plugin.js';
import {readAgyPlugin} from '../hosts/agy/plugin.js';
import {AgyPluginSync,type AgySyncState} from '../install/agy-plugin-sync.js';
import {agyPluginInstallCommand,privateAgyPlugin,stageAgyPlugin} from '../install/agy-plugin-files.js';
import {windowsDirectoryBusy} from '../process/windows/windows-hook-identity.js';
import {projectStatus} from '../broker/health/status-projection.js';
import {AgyAdapter} from '../hosts/agy/adapter.js';
import {agyMcpServer} from '../integration/mcp/agy-session.js';
import {diagnoseGeminiHost} from '../app/commands/doctor.js';
import {DEFAULT_CONFIG} from '../config/defaults.js';
import {PACKAGE_ROOT} from '../shared/package-location.js';
import {atomicJson,readJson} from '../shared/files.js';
import {BridgeError} from '../shared/errors.js';

function geminiSetup(t:TestContext){
  const f=fixture(t),directory=path.join(f.directory,'gemini','nxbridge'),file=path.join(f.home,'setup-state.json');
  const actual={busy:false,denied:false,installs:0,validations:0};
  const target={directory,version:'隔离',busy:async()=>{
    if(actual.denied)throw new BridgeError('agy_plugin_access_denied','原生私有信息');
    return actual.busy;
  },run:async(args:string[],beforeSpawn?:()=>void)=>{
    beforeSpawn?.();
    if(args[0]==='list')return JSON.stringify(existsSync(path.join(directory,'plugin.json'))?[{name:'nxbridge',path:directory,enabled:true}]:[]);
    if(args[0]==='validate')actual.validations++;
    if(args[0]==='install'){assert.ok(!actual.busy&&!actual.denied);actual.installs++;cpSync(args[1]!,directory,{recursive:true});}
    return '';
  }};
  const native=f.services.agy=async()=>target;
  const start=(build:string)=>new AgyPluginSync(f.home,build,DEFAULT_CONFIG,native,target.busy);
  const install=(from?:string)=>setup({home:f.home,from},f.services) as Promise<{
    brokerRestarted:boolean;runtime:{buildId:string};notes:string[];updates:{host:string;mode:string;reason?:string}[];
  }>;
  return{f,directory,actual,start,install,state:()=>readJson<AgySyncState>(file)};
}

test('首次安装空目录被占用时继续切换协调器，原生目录释放后仅当前构建补装一次',async t=>{
  const {directory,actual,state,start,install}=geminiSetup(t);
  mkdirSync(directory,{recursive:true});actual.busy=true;
  const result=await install();
  const pending=state().agySync!;
  assert.equal(result.brokerRestarted,true);
  assert.equal(pending.buildId,result.runtime.buildId);
  assert.equal(state().pendingSetup,undefined);
  assert.equal(result.updates.find(u=>u.host==='agy')?.mode,'deferred');
  const restart=(build=pending.buildId)=>start(build);
  const first=restart();
  await first.poll();assert.equal(first.due(),false);assert.equal(actual.installs,0);
  const member={member_id:'gemini',address:'gemini',name:'Gemini',host:'agy',state:'ready',enabled:true,user_window:'here'} as const;
  const view=(elapsed:number)=>projectStatus({members:[member],agySync:first.status},pending.since+elapsed).status_bar;
  assert.equal(view(299999).info,undefined);assert.match(view(300000).info!,/Gemini/);
  assert.equal(projectStatus({members:[],agySync:first.status},pending.since+300000).status_bar.info,undefined);
  actual.busy=false;
  assert.equal(restart('旧构建').since,undefined);
  const second=restart();
  await Promise.all([second.poll(),second.poll()]);
  assert.equal(actual.installs,1);assert.equal(state().agySync,undefined);assert.equal(second.since,undefined);
  assert.equal(restart().since,undefined);

  writeFileSync(path.join(directory,'bridge.cjs'),'// 旧入口\n');
  actual.busy=true;
  await install();
  assert.equal(state().agySync?.installed,true);
  rmSync(directory,{recursive:true});actual.busy=false;
  await restart().poll();
  assert.equal(actual.installs,1);assert.equal(existsSync(directory),false);assert.equal(state().agySync,undefined);
  assert.equal(state().agyPluginStatus,'removed');
  await install();
  assert.equal(actual.installs,1);assert.equal(existsSync(directory),false);
});

test('首次安装前留有未列出的自有文件，预览与实际安装均允许补装，日后卸载则不再补装',async t=>{
  const {f,directory,state,actual,start,install}=geminiSetup(t);
  stageAgyPlugin(directory,f.home,path.join(PACKAGE_ROOT,'publish'));
  rmSync(path.join(directory,'plugin.json'));
  const preview=await setup({home:f.home,dryRun:true},f.services) as {actions:string[]};
  assert.match(preview.actions.join(' '),/同步 Gemini/);
  actual.busy=true;
  const result=await install();
  assert.equal(state().agySync?.repair,true);
  assert.equal(actual.installs,0);
  actual.busy=false;
  await start(result.runtime.buildId).poll();
  assert.equal(state().agySync,undefined);assert.equal(actual.installs,1);
  rmSync(path.join(directory,'plugin.json'));
  await install();
  assert.equal(state().agyPluginStatus,'removed');assert.equal(actual.installs,1);
});

test('更新在写前中断，清单仍有自有插件且缺件时，重启后只修复一次',async t=>{
  const {directory,state,actual,start,install}=geminiSetup(t);
  await install();
  rmSync(path.join(directory,'bridge.cjs'));
  actual.busy=true;
  const result=await install();
  assert.equal(state().agySync?.installed,true);
  actual.busy=false;
  await start(result.runtime.buildId).poll();
  assert.ok(existsSync(path.join(directory,'bridge.cjs')));
  assert.equal(state().agySync,undefined);assert.equal(actual.installs,2);
  await start(result.runtime.buildId).poll();
  assert.equal(actual.installs,2);
});

test('Gemini 插件卸载后留下占用中的空目录，协调器仍升级，目录释放后也不重装',async t=>{
  const {f,directory,actual,state,start,install}=geminiSetup(t);
  const prior=await install();
  assert.equal(actual.installs,1);
  rmSync(directory,{recursive:true});mkdirSync(directory);actual.busy=true;
  const from=publishRevision(f.directory,'next');
  const upgraded=await install(from);
  assert.equal(upgraded.brokerRestarted,true);
  assert.notEqual(upgraded.runtime.buildId,prior.runtime.buildId);
  assert.equal(upgraded.updates.find(u=>u.host==='agy')?.reason,'removed');
  assert.equal(state().pendingSetup,undefined);
  actual.busy=false;
  await start(upgraded.runtime.buildId).poll();
  assert.equal(actual.installs,1);assert.deepEqual(fs.readdirSync(directory),[]);
  assert.equal(state().agySync,undefined);assert.equal(state().agyPluginStatus,'removed');
});

test('Gemini 目录拒绝访问时给出目标和自动重试说明，恢复权限后只安装一次',async t=>{
  const {directory,actual,state,start,install}=geminiSetup(t);
  mkdirSync(directory,{recursive:true});actual.denied=true;
  const result=await install();
  assert.equal(result.brokerRestarted,true);
  assert.equal(result.updates.find(u=>u.host==='agy')?.reason,'denied');
  assert.match(result.notes.join(' '),/没有权限改动/);
  assert.ok(result.notes.join(' ').includes(directory));
  assert.match(result.notes.join(' '),/自动重试/);
  assert.doesNotMatch(JSON.stringify(result),/原生私有信息|插件目录正在使用/);
  assert.equal(actual.installs,0);assert.equal(state().agySync?.buildId,result.runtime.buildId);
  actual.denied=false;
  await start(result.runtime.buildId).poll();
  assert.equal(actual.installs,1);assert.equal(state().agySync,undefined);
});

function denyPluginRead(t:TestContext,method:'lstatSync'|'readdirSync'|'readFileSync',target:string){
  const original=fs[method];
  t.mock.method(fs,method,(...args:any[])=>{
    if(typeof args[0]==='string'&&path.resolve(args[0])===target)
      throw Object.assign(Error('原生私有信息'),{code:method==='readFileSync'?'EPERM':'EACCES'});
    return Reflect.apply(original,fs,args);
  });
  syncBuiltinESMExports();
  return ()=>{t.mock.restoreAll();syncBuiltinESMExports();};
}

test('首次遇到无法读取的 Gemini 目录不认领、不排队，其他宿主仍可安装',async t=>{
  const {f,directory,actual,state,start,install}=geminiSetup(t);
  mkdirSync(directory,{recursive:true});
  const foreign=path.join(directory,'外部文件');
  writeFileSync(foreign,'保留');
  const restore=denyPluginRead(t,'lstatSync',directory);
  try{
    const preview=await setup({home:f.home,dryRun:true},f.services) as {notes:string[];actions:string[]};
    assert.match(preview.notes.join(' '),/没有权限读取.*nxbridge setup/);
    assert.doesNotMatch(preview.actions.join(' '),/同步 Gemini/);
    assert.equal(existsSync(f.home),false);
    const result=await install();
    assert.equal(result.brokerRestarted,true);
    assert.ok(f.registry.claude.installed&&f.registry.codex.installed);
    assert.match(result.notes.join(' '),/没有权限读取.*nxbridge setup/);
    assert.doesNotMatch(JSON.stringify(result),/原生私有信息|agy plugin install/);
    assert.equal(state().agyInstalled,undefined);assert.equal(state().agySync,undefined);
    await start(result.runtime.buildId).poll();
  }finally{restore();}
  assert.equal(actual.installs,0);assert.equal(readFileSync(foreign,'utf8'),'保留');
  await assert.rejects(setup({home:f.home,dryRun:true},f.services),{code:'agy_plugin_conflict'});
});

test('已核验的 Gemini 目录无法枚举时交给新构建，恢复后重新验证再更新',async t=>{
  const {f,directory,actual,state,start,install}=geminiSetup(t);
  const prior=await install(),entry=path.join(directory,'bridge.cjs');
  writeFileSync(entry,'旧入口');
  const restore=denyPluginRead(t,'readdirSync',path.join(directory,'skills'));
  try{
    const result=await install(publishRevision(f.directory,'next'));
    assert.equal(result.brokerRestarted,true);
    assert.equal(result.updates.find(u=>u.host==='agy')?.reason,'denied');
    assert.match(result.notes.join(' '),/没有权限改动.*自动重试/);
    assert.equal(state().agySync?.buildId,result.runtime.buildId);
    assert.equal(state().agySync?.installed,true);
    await start(result.runtime.buildId).poll();
    assert.equal(actual.installs,1);assert.equal(readFileSync(entry,'utf8'),'旧入口');
  }finally{restore();}
  const current=state().agySync!.buildId;
  assert.notEqual(current,prior.runtime.buildId);
  await start(prior.runtime.buildId).poll();assert.equal(actual.installs,1);
  await start(current).poll();
  assert.equal(actual.validations,2);assert.equal(actual.installs,2);
  assert.equal(state().agySync,undefined);
});

test('Gemini 写入后读不到归属标记，换构建和恢复权限后也不重放用户已卸载的安装',async t=>{
  const {f,directory,actual,state,start,install}=geminiSetup(t);
  const restore=denyPluginRead(t,'readFileSync',path.join(directory,'runtime.json'));
  try{
    await install();
    const first=state().agySync!;
    assert.equal(first.attempted,true);
    const result=await install(publishRevision(f.directory,'next'));
    assert.equal(state().agySync?.buildId,result.runtime.buildId);
    assert.equal(state().agySync?.attempted,true);assert.equal(state().agySync?.since,first.since);
    assert.match(result.notes.join(' '),/没有权限读取.*nxbridge setup/);
    assert.doesNotMatch(result.notes.join(' '),/原生私有信息/);
  }finally{restore();}
  rmSync(directory,{recursive:true});
  const resumed=start(state().agySync!.buildId);await resumed.poll();
  assert.equal(resumed.status?.userStep,'checkPlugin');
  assert.equal(actual.installs,1);assert.equal(existsSync(directory),false);
});

test('未完成 Gemini 预检的交接不重置已经用完的自动重试次数',async t=>{
  const {f,directory,actual,state,start,install}=geminiSetup(t);
  mkdirSync(directory,{recursive:true});actual.busy=true;await install();actual.busy=false;
  const saved=state();saved.agySync!.failures=3;
  atomicJson(path.join(f.home,'setup-state.json'),saved);
  const restore=denyPluginRead(t,'readdirSync',directory);
  try{await install(publishRevision(f.directory,'next'));}finally{restore();}
  const pending=state().agySync!;
  assert.notEqual(pending.id,saved.agySync!.id);assert.equal(pending.failures,3);
  await start(pending.buildId).poll();
  assert.equal(actual.installs,0);
});

test('Gemini 私有副本替换受阻时隐藏旧安装命令，重新准备成功后恢复',async t=>{
  const {f,directory,state,install}=geminiSetup(t);
  await install();
  rmSync(directory,{recursive:true});
  const copy=privateAgyPlugin(f.home),entry=path.join(copy,'bridge.cjs'),unlink=fs.unlinkSync,rename=fs.renameSync;
  writeFileSync(entry,'旧版入口','utf8');
  let blockUnlink=true;
  t.mock.method(fs,'unlinkSync',(file:fs.PathLike)=>{
    if(blockUnlink&&String(file).startsWith(copy+path.sep))throw Object.assign(Error('原生私有信息'),{code:'EACCES'});
    unlink(file);
  });
  t.mock.method(fs,'renameSync',(from:fs.PathLike,to:fs.PathLike)=>{
    if(String(to)===copy)throw Object.assign(Error('原生私有信息'),{code:'EBUSY'});
    rename(from,to);
  });
  syncBuiltinESMExports();
  try{
    const failed=await install();
    assert.equal(failed.brokerRestarted,true);assert.equal(state().agyPrivateUnavailable,true);
    assert.match(failed.notes.join(' '),/私有插件副本/);
    assert.doesNotMatch(failed.notes.join(' '),/原生私有信息|agy plugin install/);
    assert.equal(readFileSync(entry,'utf8'),'旧版入口');assert.equal(agyPluginInstallCommand(f.home),undefined);
    const preview=await setup({home:f.home,dryRun:true},f.services) as {notes:string[]};
    assert.doesNotMatch(preview.notes.join(' '),/agy plugin install/);
    blockUnlink=false;
    const retry=await install();
    assert.equal(retry.brokerRestarted,true);assert.equal(existsSync(copy),false);
    assert.doesNotMatch(retry.notes.join(' '),/原生私有信息|agy plugin install/);
  }finally{t.mock.restoreAll();syncBuiltinESMExports();}
  const restored=await install();
  assert.equal(state().agyPrivateUnavailable,undefined);
  assert.match(restored.notes.join(' '),/agy plugin install/);
});

test('Windows 仅探测共享冲突，不移动正在使用的目录',{skip:process.platform!=='win32'},async t=>{
  const f=fixture(t),cwd=process.cwd();
  mkdirSync(f.home);
  try{
    process.chdir(f.bin);
    assert.equal(await windowsDirectoryBusy(f.home,f.bin),true);
  }finally{process.chdir(cwd);}
  assert.equal(await windowsDirectoryBusy(f.home,f.bin),false);
});

test('Gemini 安装预演只读，更新保留停用状态，卸载清理插件和后台钩子',async t=>{
  const f=fixture(t),directory=path.join(f.directory,'gemini','nxbridge'),calls:string[][]=[];
  let enabled=true;
  f.services.agy=async()=>({directory,version:'原生测试版本',run:async args=>{
    calls.push(args);
    switch(args[0]){
      case 'list':return JSON.stringify(existsSync(path.join(directory,'plugin.json'))?[{name:'nxbridge',path:directory,enabled}]:[]);
      case 'validate':assert.ok(args.includes('--strict'));assert.ok(existsSync(path.join(args.at(-1)!,'hooks.json')));break;
      case 'install':cpSync(args[1]!,directory,{recursive:true});break;
      case 'uninstall':assert.equal(args[1],'nxbridge');rmSync(directory,{recursive:true});mkdirSync(directory);break;
      default:assert.fail('意外的 Gemini 命令 '+args.join(' '));
    }
    return '';
  }});
  const preview:any=await setup({home:f.home,dryRun:true},f.services);
  assert.equal(preview.preflight.agy.validated,true);
  assert.deepEqual(calls.map(args=>args[0]),['list','validate']);
  assert.equal(existsSync(f.home),false);
  await setup({home:f.home},f.services);
  const state=()=>readJson<{agyInstalled:boolean}>(path.join(f.home,'setup-state.json'));
  assert.equal(state().agyInstalled,true);
  assert.equal(readJson<{home:string}>(path.join(directory,'runtime.json')).home,f.home);
  const hooks=readFileSync(path.join(directory,'hooks.json'),'utf8');
  assert.doesNotMatch(hooks,/PLUGIN_ROOT|TOKEN/);
  assert.deepEqual(Object.keys(JSON.parse(hooks).nxbridge),['SessionStart','PreInvocation','PostInvocation','Stop']);
  assert.deepEqual(Object.keys(JSON.parse(readFileSync(path.join(directory,'mcp_config.json'),'utf8')).mcpServers),['nxbridge_window']);
  const skill=path.join(directory,'skills','partner');
  assert.match(readFileSync(path.join(skill,'SKILL.md'),'utf8'),/references\/cli-ops\.md/);
  const cli=path.join(skill,'references','cli-ops.md');
  assert.deepEqual(readFileSync(cli),readFileSync(path.join(PACKAGE_ROOT,'publish','plugins','codex','skills','partner','references','cli-ops.md')));
  enabled=false;
  writeFileSync(cli,'旧版速查');
  const update:any=await setup({home:f.home},f.services);
  assert.equal(update.updates.find((item:any)=>item.host==='agy').enabled,false);
  assert.match(readFileSync(cli,'utf8'),/nxbridge status/);
  assert.equal(readFileSync(path.join(directory,'hooks.json'),'utf8'),hooks);
  await setup({home:f.home},f.services);
  assert.equal(calls.filter(args=>args[0]==='install').length,2);
  rmSync(directory,{recursive:true});
  mkdirSync(directory);
  const extra=path.join(directory,'extra');
  writeFileSync(extra,'保留');
  await assert.rejects(setup({home:f.home,dryRun:true},f.services),{code:'agy_plugin_conflict'});
  rmSync(extra);
  const skipped:any=await setup({home:f.home},f.services);
  assert.match(skipped.notes.join(' '),/agy plugin install/);
  assert.equal(existsSync(path.join(directory,'hooks.json')),false);

  cpSync(path.join(f.home,'agy-plugin'),directory,{recursive:true});
  await setup({home:f.home},f.services);
  assert.equal(readFileSync(path.join(directory,'hooks.json'),'utf8'),hooks);
  const bg=path.join(f.home,'agy-hooks');mkdirSync(bg,{recursive:true});
  await uninstall(f.home,{},f.services);
  assert.equal(state().agyInstalled,false);
  assert.equal(readJson<AgySyncState>(path.join(f.home,'setup-state.json')).agyPluginVerified,undefined);
  assert.equal(existsSync(directory)||existsSync(bg)||existsSync(path.join(f.home,'agy-plugin')),false);
});

test('旧版首次安装未确认且私有副本混入外部文件，预演和更新都不重装，其他宿主仍能更新',async t=>{
  const f=fixture(t),file=path.join(f.home,'setup-state.json'),directory=path.join(f.directory,'gemini','nxbridge');
  await setup({home:f.home},f.services);
  const extra=path.join(f.home,'agy-plugin','保留文件');
  writeFileSync(extra,'不可覆盖');
  atomicJson(file,{...readJson<AgySyncState>(file),agyInstalled:true,agyDirectory:directory});
  let installs=0;
  f.services.agy=async()=>({directory,version:'模拟',run:async args=>{
    if(args[0]==='list')return '[]';
    if(args[0]==='install')installs++;
    return '';
  }});
  const before=readFileSync(file);
  for(const dryRun of [true,false]){
    const result=await setup({home:f.home,dryRun},f.services) as {notes:string[];updates?:{host:string}[]};
    assert.match(result.notes.join(' '),/没能确认装上/);
    assert.doesNotMatch(result.notes.join(' '),/agy plugin install|之前被你卸载/);
    if(dryRun)assert.deepEqual(readFileSync(file),before);
    else for(const host of ['claude','codex'])assert.ok(result.updates?.some(update=>update.host===host));
    assert.equal(readFileSync(extra,'utf8'),'不可覆盖');
    assert.equal(installs,0);
  }
  const saved=readJson<AgySyncState>(file);
  assert.equal(saved.agySync?.attempted,true);
  assert.equal(saved.agyPluginVerified,undefined);
  assert.equal(saved.pendingSetup,undefined);
});

test('Gemini 清单遗漏损坏插件时只清理本次安装文件，保留额外文件',async t=>{
  const f=fixture(t),directory=path.join(f.directory,'plugin');
  mkdirSync(f.home,{recursive:true});
  const control={directory,version:'测试',run:async(args:string[])=>{
    if(args[0]==='install')cpSync(args[1]!,directory,{recursive:true});
    return JSON.stringify(existsSync(directory)?[{name:'nxbridge',enabled:true,path:directory}]:[]);
  }};
  await installAgyPlugin(control,f.home,path.join(PACKAGE_ROOT,'publish'));
  const unlisted={...control,run:async()=>'[]'},extra=path.join(directory,'skills','partner','extra');
  writeFileSync(extra,'保留');
  await assert.rejects(uninstallAgyPlugin(unlisted,f.home),{code:'agy_plugin_conflict'});
  assert.equal(readFileSync(extra,'utf8'),'保留');
  assert.ok(existsSync(path.join(directory,'bridge.cjs')));
  rmSync(extra);
  await uninstallAgyPlugin(unlisted,f.home);
  assert.equal(existsSync(directory),false);
});

test('旧发布可安装，带技能的发布缺少速查时拒绝确认已更新',async t=>{
  const f=fixture(t),directory=path.join(f.directory,'plugin'),runtime=path.join(f.directory,'source');
  const source=path.join(runtime,'plugins','agy');
  mkdirSync(f.home,{recursive:true});
  cpSync(path.join(PACKAGE_ROOT,'publish','plugins','agy'),source,{recursive:true});
  rmSync(path.join(source,'skills'),{recursive:true});
  const control={directory,version:'测试',run:async(args:string[])=>{
    if(args[0]==='install'){
      cpSync(args[1]!,directory,{recursive:true});
      rmSync(path.join(directory,'skills','partner','references','cli-ops.md'),{force:true});
    }
    return JSON.stringify(existsSync(directory)?[{name:'nxbridge',enabled:true,path:directory}]:[]);
  }};
  assert.equal((await installAgyPlugin(control,f.home,runtime)).mode,'install');
  assert.equal((await installAgyPlugin(control,f.home,runtime)).mode,'unchanged');
  await assert.rejects(installAgyPlugin(control,f.home,path.join(PACKAGE_ROOT,'publish')),{code:'agy_plugin_unverified'});
});

test('Gemini 清单不可核验或同名目录属于其他安装时不覆盖、不卸载',async t=>{
  const f=fixture(t),directory=path.join(f.directory,'other');
  mkdirSync(directory);
  const run=async(args:string[])=>{
    assert.equal(args[0],'list');
    return '[]';
  };
  const control={run,version:'测试',directory};
  writeFileSync(path.join(directory,'other.txt'),'保留');
  await assert.rejects(preflightAgyPlugin(control,f.home,PACKAGE_ROOT),{code:'agy_plugin_conflict'});
  rmSync(path.join(directory,'other.txt'));
  await assert.rejects(uninstallAgyPlugin(control,f.home),{code:'agy_plugin_conflict'});
  await uninstallAgyPlugin({...control,previouslyInstalled:true},f.home);
  assert.equal(existsSync(directory),false);
  for(const result of ['{}','[{"name":"nxbridge"}]','[{"name":"nxbridge","enabled":"false"}]'])
    await assert.rejects(readAgyPlugin(async()=>result),{code:'agy_plugin_unverified'});
});

test('旧 Gemini 工具钩子、截断输入和未知事件都不输出决策，命令以失败退出',t=>{
  const {home}=fixture(t);
  for(const input of ['', '{"hookEventName":','null','{}',...['PreToolUse','PostToolUse','Unknown'].map(hookEventName=>JSON.stringify({hookEventName}))]){
    const result=spawnSync(process.execPath,[path.join(PACKAGE_ROOT,'dist','cli.js'),'agy-hook'],{
      env:{...process.env,NXBRIDGE_HOME:home},input,encoding:'utf8',timeout:5000,windowsHide:true});
    assert.ifError(result.error);assert.equal(result.stdout,'');assert.equal(result.stderr,'');assert.equal(result.status,1);
  }
});

test('Gemini 诊断只保留插件开关和登录状态，不收录原生输出',async t=>{
  const {home}=fixture(t);
  const result=await diagnoseGeminiHost(DEFAULT_CONFIG,home,home,[],async()=>({state:'available',version:'原生版本',executable:'模拟'}),
    async(_exe,args)=>{
      if(args[0]==='plugin')return{stdout:'[{"name":"nxbridge","enabled":false}]',stderr:''};
      assert.deepEqual(args,['login','--status']);
      throw Object.assign(Error('原生私有信息'),{code:1});
    });
  assert.equal(result.plugin,'disabled');
  assert.equal(result.login,'signed_out');
  assert.doesNotMatch(JSON.stringify(result),/原生私有信息/);
});

test('全局 Gemini 插件与内联入口隔离，ACP 宿主只接收非敏感标记',async t=>{
  const {home,directory}=fixture(t),plugin=path.join(directory,'plugin');
  cpSync(path.join(PACKAGE_ROOT,'publish','plugins','agy'),plugin,{recursive:true});
  mkdirSync(path.join(home,'bin'),{recursive:true});
  writeFileSync(path.join(plugin,'runtime.json'),JSON.stringify({home}));
  writeFileSync(path.join(home,'bin','nxbridge.cjs'),`
    const env=process.env;
    console.log(JSON.stringify({args:process.argv.slice(2),home:env.NXBRIDGE_HOME,global:env.NXBRIDGE_AGY_GLOBAL_PLUGIN,
      token:env.NXBRIDGE_AGY_MCP_TOKEN,scope:env.NXBRIDGE_AGY_MCP_SCOPE,hook:env.NXBRIDGE_AGY_HOOK_TOKEN}));
  `);
  const env={HOME:directory,USERPROFILE:directory,NXBRIDGE_HOME:directory,NXBRIDGE_AGY_MCP_TOKEN:'stale',
    NXBRIDGE_AGY_MCP_SCOPE:'stale',NXBRIDGE_AGY_HOOK_TOKEN:'stale',NXBRIDGE_AGY_GLOBAL_PLUGIN:'1'};
  for(const args of [['mcp','--host','agy'],['agy-hook']]){
    const result=execFileSync(process.execPath,['./bridge.cjs',...args],{env,cwd:plugin,encoding:'utf8',windowsHide:true});
    assert.deepEqual(JSON.parse(result),{args,home,global:'1'});
  }
  const scope={roomId:'room',memberId:'member',membershipId:'membership'};
  let observed:NodeJS.ProcessEnv|undefined;
  const adapter=new AgyAdapter(home,{},async input=>{observed=input.env;throw Error('已捕获启动参数');});
  const server=agyMcpServer('entry',home,scope,'new-token');
  await assert.rejects(adapter.openOwned({scope,intent:'create',cwd:directory,executable:process.execPath,env,mcpServers:[server]}));
  assert.equal(observed?.NXBRIDGE_AGY_ACP_INLINE,'1');
  assert.deepEqual(Object.keys(observed!).filter(key=>key.startsWith('NXBRIDGE_AGY_')),['NXBRIDGE_AGY_ACP_INLINE']);
  assert.equal(server.env.find(item=>item.name==='NXBRIDGE_AGY_MCP_TOKEN')?.value,'new-token');
});
