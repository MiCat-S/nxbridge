import assert from 'node:assert/strict';
import {mkdirSync,realpathSync,symlinkSync,writeFileSync} from 'node:fs';
import path from 'node:path';
import test,{type TestContext} from 'node:test';
import {DEFAULT_CONFIG} from '../config/defaults.js';
import {launchEnvironment} from '../hosts/launch-env.js';
import {agyLaunch,agyLaunchFingerprint,agyWindowLaunch,inspectAgyHost,readAgyUsage} from '../hosts/agy/launch.js';
import {installedAgy,rememberAgyImage} from '../hosts/agy/native-installation.js';
import {agyContextPreferences} from '../hosts/agy/context-policy.js';
import {neutralEnvironment} from '../process/environment.js';
import {AgyRuntimeRecords,agyCommandKey} from '../hosts/agy/runtime-record.js';
import {temporary} from './support/temporary.js';

const windows=process.platform==='win32',filename=windows?'agy.exe':'agy';
function fixture(t:TestContext){
  const home=realpathSync.native(temporary(t));
  const install=(name:string)=>{
    const dir=path.join(home,name),file=path.join(dir,filename);
    mkdirSync(dir,{recursive:true});writeFileSync(file,'隔离测试入口',{mode:0o755});
    return file;
  };
  const first=install('系统安装'),second=install('用户 安装');
  const dirs=[path.dirname(first),path.dirname(second)].join(path.delimiter);
  return{home,first,second,install,config:{...DEFAULT_CONFIG,agyEnv:{PATH:dirs}}};
}

test('GUI 缺少终端 PATH 时可发现当前用户安装，显式 PATH 仍由用户控制',t=>{
  const {home,install,first,config}=fixture(t);
  const native=install(windows?'agy/bin':'.local/bin');
  const base={PATH:'',HOME:home,USERPROFILE:home,LOCALAPPDATA:home,APPDATA:home};
  assert.equal(installedAgy(launchEnvironment('agy',DEFAULT_CONFIG,base)),native);
  assert.equal(installedAgy(launchEnvironment('agy',config,base)),first);
});

test('AGY 重新核验前台选择与接管提示，终端 PATH 顺序和链接拼写不同也能打开同一安装',t=>{
  const {home,first,second,install,config}=fixture(t),alias=path.join(home,'链接');
  symlinkSync(path.dirname(second),alias,windows?'junction':'dir');
  const base=neutralEnvironment().env,configHome=path.dirname(agyContextPreferences(base).settingsFile);
  assert.equal(agyLaunch(config,home).executable,first);
  rememberAgyImage(home,configHome,second);
  const launch=agyLaunch(config,home);
  assert.equal(launch.executable,second);
  const window={nativeImage:launch.expectedNativeImage};
  const different={...config,agyEnv:undefined},env={...base,PATH:[path.dirname(first),alias].join(path.delimiter)};
  const terminal=agyWindowLaunch(different,window,env);
  assert.equal(terminal.executable,second);
  assert.equal(terminal.launchKey,agyCommandKey({executable:second}));
  assert.equal(agyLaunch(config,home,first).executable,first,'旧会话不跟随另一个窗口更换安装');
  const unknown=install('未发现的安装');
  rememberAgyImage(home,configHome,unknown);
  assert.equal(agyLaunch(config,home).executable,first);
  assert.throws(()=>agyWindowLaunch(config,{...window,nativeImage:unknown},env),{code:'session_changed'});
  assert.throws(()=>agyWindowLaunch({...config,agyBinary:first},window,env),{code:'session_changed'});
});

test('AGY 明确的原生命令优先，包装器的身份只能来自另行核实的原生安装',async t=>{
  const {home,first,second,config}=fixture(t);
  const direct={...config,agyCommand:[second],agyBinary:first};
  assert.equal(agyLaunch(direct).expectedNativeImage,second);
  assert.equal(agyLaunch(direct).customLaunch,true);
  const script=path.join(home,'包装.mjs');
  writeFileSync(script,'export {};');
  const wrapper={...config,agyCommand:[script,'--fixed','前缀值'],agyBinary:second};
  const launch=agyLaunch(wrapper);
  assert.equal(launch.executable,process.execPath);
  assert.deepEqual(launch.prefix,[script,'--fixed','前缀值']);
  assert.equal(launch.expectedNativeImage,second);
  assert.notEqual(launch.launchKey,agyLaunch({...wrapper,agyBinary:first}).launchKey);
  const execute=t.mock.fn(async()=>({stdout:'agy 1.5.30',stderr:''}));
  assert.equal((await inspectAgyHost(wrapper,home,home,execute)).state,'unverified');
  assert.equal(execute.mock.callCount(),0);
  assert.deepEqual(await inspectAgyHost(wrapper,home,home,execute,'plugin'),{state:'available',version:'agy 1.5.30',executable:second});
  const missing=path.join(home,'未安装',filename);
  assert.throws(()=>agyLaunch({...wrapper,agyBinary:missing}),{code:'agy_unavailable'});
  assert.throws(()=>agyLaunch({...wrapper,agyCommand:[missing]}),{code:'agy_unavailable'});
  assert.throws(()=>agyLaunch({...direct,agyArgs:['--conversation','其他会话']}),{code:'launch_args_conflict'});
});

test('AGY 会话参数不进入原生探测，配置环境按键参与摘要且版本回显不含私有值',async t=>{
  const {first,home}=fixture(t);
  const config={...DEFAULT_CONFIG,agyBinary:first,agyArgs:['--log-file','会话 文件'],agyEnv:{AGY_FIXTURE:'仅供启动的私有值',AGY_ADC_AUTH:'true'}};
  const launch=agyLaunch(config),changes=[
    {...config,agyArgs:['--log-file','另一文件']},
    {...config,agyEnv:{...config.agyEnv,AGY_FIXTURE:'其他值'}},
  ];
  assert.deepEqual(launch.args,config.agyArgs);
  const foreground=agyWindowLaunch(config,{nativeImage:first},{});
  assert.deepEqual(foreground.prefix,[]);
  assert.equal(foreground.env.AGY_FIXTURE,config.agyEnv.AGY_FIXTURE);
  assert.equal(launch.launchKey,agyLaunch({...config,agyEnv:{AGY_ADC_AUTH:'true',AGY_FIXTURE:config.agyEnv.AGY_FIXTURE}}).launchKey);
  for(const changed of changes){
    assert.notEqual(launch.launchKey,agyLaunch(changed).launchKey);
    assert.notEqual(agyLaunchFingerprint(config,{}),agyLaunchFingerprint(changed,{}));
  }
  const execute=t.mock.fn(async(file:string,args:string[],options:{env?:NodeJS.ProcessEnv})=>{
    assert.equal(file,first);assert.deepEqual(args,['--version']);
    assert.equal(options.env?.AGY_FIXTURE,config.agyEnv.AGY_FIXTURE);
    return {stdout:'agy 1.5.30 '+config.agyEnv.AGY_FIXTURE,stderr:''};
  });
  const host=await inspectAgyHost(config,home,home,execute);
  assert.equal(host.state,'available');
  assert.doesNotMatch(JSON.stringify(host),/仅供启动的私有值|会话 文件/);
  assert.equal(await readAgyUsage(config,home,home,first,execute),undefined);
  assert.equal(execute.mock.callCount(),1);
});

test('AGY 发现忽略相对目录和同名脚本，只采用可执行的原生目标',{skip:windows},t=>{
  const {home,first,second}=fixture(t);
  writeFileSync(first,'#!/bin/sh\nexit 1\n');
  const alias=path.join(home,'agy-alias');
  symlinkSync(second,alias);
  assert.equal(agyLaunch({...DEFAULT_CONFIG,agyCommand:[alias]}).expectedNativeImage,second);
  assert.equal(installedAgy({PATH:['.',path.dirname(first),path.dirname(second)].join(path.delimiter),HOME:home}),second);
});

test('旧版 AGY 运行记录仅迁移包装命令摘要，保留会话代次和恢复预算',t=>{
  const {home,second}=fixture(t),records=new AgyRuntimeRecords(home);
  const scope={roomId:'r',memberId:'m',membershipId:'first'};
  const old={version:1 as const,scope,generation:'generation',cwd:home,executable:second,command:[second,'包装私有参数'],
    phase:'held' as const,sessionId:'session',recoveryUsed:true as const};
  records.set(old);
  const current=records.get(scope)!;
  assert.equal(current.launchKey,agyCommandKey({executable:second,prefix:old.command.slice(1)}));
  assert.doesNotMatch(JSON.stringify(current),/包装私有参数/);
  assert.deepEqual([current.sessionId,current.generation,current.recoveryUsed],['session','generation',true]);
});
