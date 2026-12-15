import assert from 'node:assert/strict';
import {realpathSync,writeFileSync} from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import {DEFAULT_CONFIG} from '../config/defaults.js';
import {codexRuntimeArguments,restoreBootstrapKey} from '../hosts/codex/codex-isolation.js';
import {codexControlLaunch,codexLaunchCommandKey,codexObservedHome} from '../hosts/codex/codex-launch.js';
import {selectHostLaunch} from '../hosts/host-launch.js';
import {managedSessionLaunchAffinity,type ManagedRuntime} from '../hosts/managed-runtimes.js';
import {codexDedicatedEndpointArguments} from '../process/process.js';
import {saveUserProfile} from './support/launch-profile.js';
import {temporary,temporaryAlias} from './support/temporary.js';

test('托管 Codex 创建和恢复只加一次自定义参数，独立前台保留入口前缀，原生监听证据仍能核验',t=>{
  const home=temporary(t),script=path.join(home,'包装 入口.cjs');
  writeFileSync(script,'// 入口夹具');
  const prefix=['--enable-source-maps',script],custom=['--add-dir','普通 目录','-c','personality="pragmatic"'];
  const config={...DEFAULT_CONFIG,codexCommand:[process.execPath,...prefix],codexArgs:custom,codexEnv:{PROFILE_LABEL:'私有值'}};
  const launch=selectHostLaunch('codex',config,{home,cwd:home,configHome:home,baseline:{}});
  assert.deepEqual(launch.executable.prefix,prefix);
  assert.equal(launch.env.PROFILE_LABEL,'私有值');
  const endpoint='ws://127.0.0.1:45678',tokenFile=path.join(home,'token');
  for(const sessionId of [undefined,'恢复的会话']){
    const args=codexRuntimeArguments(launch,{endpoint,peerId:'成员',sessionId},tokenFile);
    assert.deepEqual(args.slice(0,prefix.length+custom.length+1),[...prefix,...custom,'--no-daemon']);
    assert.equal(args.filter(value=>value==='--add-dir').length,1);
    assert.equal(args.includes('default_permissions="nxbridge_bootstrap"'),!!sessionId);
    assert.deepEqual(args.slice(-6),['--listen',endpoint,'--ws-auth','capability-token','--ws-token-file',tokenFile]);
    assert.equal(codexDedicatedEndpointArguments(['codex',...args.slice(prefix.length)],endpoint),true);
  }
  const independent=codexRuntimeArguments(launch,{endpoint,sessionId:'前台'});
  assert.deepEqual(independent.slice(0,prefix.length+1),[...prefix,'--no-daemon']);
  assert.ok(!independent.includes('--add-dir'));
});

test('启动与能力摘要区分显式登录、参数和环境变更，包装脚本更新后刷新探测且不保留私有值',t=>{
  const home=temporary(t),file=path.join(home,'入口.mjs');
  writeFileSync(file,'// v1');
  const config={...DEFAULT_CONFIG,codexCommand:[process.execPath,'--enable-source-maps',file,'--token','private-wrapper'],
    codexArgs:['--add-dir','private-folder'],codexEnv:{LABEL:'private-value',EMPTY:''}};
  const launch=selectHostLaunch('codex',config,{home,configHome:home,cwd:home,baseline:{}});
  const before=restoreBootstrapKey(launch),command=codexLaunchCommandKey(launch);
  assert.ok(before);assert.doesNotMatch(before+command,/private-|\.mjs/);
  assert.equal(restoreBootstrapKey({...launch,envKeys:['EMPTY','LABEL'],env:{...launch.env,NXBRIDGE_OWNED_LAUNCH:'新代次'}}),before);
  for(const changed of [{...launch,sessionArgs:['--add-dir','其他']},{...launch,env:{...launch.env,LABEL:'更新'}}]){
    assert.notEqual(codexLaunchCommandKey(changed),command);
    assert.notEqual(restoreBootstrapKey(changed),before);
  }
  assert.notEqual(restoreBootstrapKey({...launch,configHomeExplicit:!launch.configHomeExplicit}),before);
  writeFileSync(file,'// 更新入口');
  assert.notEqual(restoreBootstrapKey(launch),before);
});

test('原生报告展开路径和后来的全局配置都不会替换已核验的 Codex 登录',t=>{
  const home=temporary(t),alias=temporaryAlias(t),actual=realpathSync.native(alias);
  assert.equal(codexObservedHome(alias,actual),alias);
  assert.equal(codexObservedHome(home,actual),actual);
  const exe=path.join(home,'codex.exe');writeFileSync(exe,'隔离入口',{mode:0o700});
  const user=saveUserProfile(home,{id:'profile',host:'codex',exe,version:'0.170.0',cwd:home,configHome:alias,
    configHomeExplicit:true,env:{SOURCE_WINDOW:'用户窗口'},sourceSession:'user',sourcePid:1,sourceGeneration:'1',capturedAt:1,dropped:[]});
  const runtime:ManagedRuntime={kind:'owned',owner:'nxbridge',state:'ready',dedicated:true,id:'后台',endpoint:'unix://test',
    peerId:'成员',sessionId:'托管会话',createdAt:2,pid:2,procStart:'2',configHome:alias,configHomeExplicit:true,
    executable:user.exe,profileId:user.id,profileSource:{kind:'captured',sessionId:user.sourceSession}};
  const affinity=managedSessionLaunchAffinity(runtime.peerId,runtime.sessionId,runtime,{configHomeExplicit:false});
  assert.equal(affinity.configHomeExplicit,true);
  const reservation:ManagedRuntime={...runtime,state:'failed',launchReady:undefined};
  const pinned=managedSessionLaunchAffinity(runtime.peerId,runtime.sessionId,reservation,{executable:exe,configHomeExplicit:false});
  assert.equal(pinned.configHomeExplicit,false);
  assert.equal(pinned.profileId,undefined);
  assert.equal(managedSessionLaunchAffinity(runtime.peerId,runtime.sessionId,reservation).executable,undefined);
  assert.equal(managedSessionLaunchAffinity(runtime.peerId,'其他会话',runtime).profileId,undefined);
  const launch=codexControlLaunch(home,{...DEFAULT_CONFIG,codexHome:home},runtime,home);
  assert.equal(launch.env.CODEX_HOME,alias);
  assert.equal(launch.env.SOURCE_WINDOW,'用户窗口');
});
