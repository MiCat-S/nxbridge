import test from 'node:test';
import assert from 'node:assert/strict';
import {cpSync,existsSync,mkdirSync,readFileSync,rmSync,writeFileSync} from 'node:fs';
import {execFileSync,spawnSync} from 'node:child_process';
import path from 'node:path';
import {fixture} from './setup-fixture.js';
import {setup,uninstall} from '../install/setup.js';
import {installAgyPlugin,preflightAgyPlugin,uninstallAgyPlugin} from '../install/agy-plugin.js';
import {readAgyPlugin} from '../hosts/agy/plugin.js';
import {AgyPluginSync,type AgySyncState} from '../install/agy-plugin-sync.js';
import {windowsDirectoryBusy} from '../process/windows/windows-hook-identity.js';
import {projectStatus} from '../broker/health/status-projection.js';
import {AgyAdapter} from '../hosts/agy/adapter.js';
import {agyMcpServer} from '../integration/mcp/agy-session.js';
import {diagnoseGeminiHost} from '../app/commands/doctor.js';
import {DEFAULT_CONFIG} from '../config/defaults.js';
import {PACKAGE_ROOT} from '../shared/package-location.js';
import {readJson} from '../shared/files.js';

test('已登记的空目录被占用时继续切换协调器，原生目录释放后仅当前构建补装一次',async t=>{
  const f=fixture(t),directory=path.join(f.directory,'gemini','nxbridge'),file=path.join(f.home,'setup-state.json');
  let busy=false,installs=0;
  const target={directory,version:'隔离',busy:async()=>busy,run:async(args:string[])=>{
    if(args[0]==='list')return JSON.stringify(existsSync(path.join(directory,'plugin.json'))?[{name:'nxbridge',path:directory,enabled:true}]:[]);
    if(args[0]==='install'){assert.equal(busy,false);installs++;cpSync(args[1]!,directory,{recursive:true});}
    return '';
  }};
  const native=f.services.agy=async()=>target;
  await setup({home:f.home},f.services);
  rmSync(directory,{recursive:true});mkdirSync(directory);busy=true;
  const result=await setup({home:f.home},f.services) as any;
  const state=()=>readJson<AgySyncState>(file),pending=state().agySync!;
  assert.equal(result.brokerRestarted,true);
  assert.equal(pending.buildId,result.runtime.buildId);
  assert.equal(state().pendingSetup,undefined);
  assert.equal(result.updates.find((u:any)=>u.host==='agy').mode,'deferred');
  const restart=(build=pending.buildId)=>new AgyPluginSync(f.home,build,DEFAULT_CONFIG,native,target.busy);
  const first=restart();
  await first.poll();assert.equal(first.due(),false);assert.equal(installs,1);
  const active={member_id:'g',name:'Gemini',address:'gemini',host:'agy',state:'ready',enabled:true,user_window:'here'} as const;
  const view=(elapsed:number,members:typeof active[]=[active])=>projectStatus({members,agySyncSince:first.since},pending.since+elapsed).status_bar;
  assert.equal(view(300000,[]).info,undefined);
  assert.equal(view(299999).info,undefined);assert.match(view(300000).info!,/Gemini/);
  busy=false;
  assert.equal(restart('旧构建').due(),false);
  const second=restart();
  await Promise.all([second.poll(),second.poll()]);
  assert.equal(installs,2);assert.equal(state().agySync,undefined);assert.equal(second.since,undefined);
  assert.equal(restart().due(),false);

  writeFileSync(path.join(directory,'bridge.cjs'),'// 旧入口\n');
  busy=true;
  await setup({home:f.home},f.services);
  assert.equal(state().agySync?.installed,true);
  rmSync(directory,{recursive:true});busy=false;
  await restart().poll();
  assert.equal(installs,2);assert.equal(existsSync(directory),false);assert.equal(state().agySync,undefined);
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
  await setup({home:f.home},f.services);
  assert.equal(readFileSync(path.join(directory,'hooks.json'),'utf8'),hooks);
  const bg=path.join(f.home,'agy-hooks');mkdirSync(bg,{recursive:true});
  await uninstall(f.home,{},f.services);
  assert.equal(state().agyInstalled,false);
  assert.equal(existsSync(directory)||existsSync(bg),false);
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
  await assert.rejects(preflightAgyPlugin(control,f.home,PACKAGE_ROOT),{code:'agy_plugin_conflict'});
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
