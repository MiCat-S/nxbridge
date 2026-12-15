import assert from 'node:assert/strict';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import { DEFAULT_CONFIG } from '../config/defaults.js';
import { selectCodexHookLaunch } from '../hosts/codex/codex-hook-trust.js';
import { selectHostLaunch } from '../hosts/host-launch.js';
import { launchProfilesFile, type LaunchProfile } from '../hosts/launch-profiles.js';
import { temporary, temporaryAlias } from './support/temporary.js';

function profile(configHome:string,cwd:string,id:string,patch:Partial<LaunchProfile>={}):LaunchProfile{
  return{id,host:'codex',exe:process.execPath,version:'1.0.0',configHome,cwd,env:{TERM:id},sourceSession:id,sourcePid:1,sourceGeneration:'代次',capturedAt:1,dropped:[],...patch};
}

test('同批 hooks 检查按项目选终端，只读一次启动记录和重复路径，不复用到真实启动或下一批',async t=>{
  const home=temporary(t),configHome=temporary(t),file=launchProfilesFile(home);
  const config={...DEFAULT_CONFIG,codexBinary:process.execPath,codexHome:configHome};
  const extensions=path.join(home,'extensions'),exe=path.join(extensions,'openai.chatgpt-1.0.0','codex'),obsolete=path.join(home,'旧入口');
  fs.mkdirSync(path.dirname(exe),{recursive:true});
  fs.writeFileSync(exe,'测试入口');
  const profiles=Array.from({length:16},(_,index)=>{
    const id='project-'+index,cwd=path.join(home,id);fs.mkdirSync(cwd);
    return profile(configHome,cwd,id,{exe,capturedAt:8*24*60*60*1000});
  });
  const old=profile(configHome,home,'旧窗口',{version:'0.9.0',exe:obsolete});
  const state={version:1,profiles:[...profiles,old],preferred:{}};
  fs.writeFileSync(file,JSON.stringify(state));
  const read=t.mock.method(fs,'readFileSync'),exists=t.mock.method(fs,'existsSync'),realpath=t.mock.method(fs.realpathSync,'native');
  syncBuiltinESMExports();
  try{
    for(const {cwd,id} of profiles){
      const launch=selectCodexHookLaunch(config,home,cwd);
      assert.equal(launch.env.TERM,id);assert.equal(launch.cwd,cwd);
    }
    assert.equal(read.mock.calls.filter(call=>call.arguments[0]===file).length,1);
    assert.equal(read.mock.calls.filter(call=>path.normalize(String(call.arguments[0]))===path.join(extensions,'extensions.json')).length,1);
    assert.equal(exists.mock.calls.filter(call=>call.arguments[0]===exe).length,1);
    assert.ok(!exists.mock.calls.some(call=>call.arguments[0]===obsolete));
    for(const {cwd} of profiles)assert.ok(realpath.mock.calls.filter(call=>call.arguments[0]===cwd).length<=1);
  }finally{t.mock.restoreAll();syncBuiltinESMExports();}

  const first=profiles[0]!,last=profiles.at(-1)!;
  fs.writeFileSync(file,JSON.stringify({...state,preferred:{codex:first.sourceSession}}));
  assert.equal(selectHostLaunch('codex',config,{home,cwd:last.cwd}).env.TERM,first.id);
  await Promise.resolve();
  assert.equal(selectCodexHookLaunch(config,home,last.cwd).env.TERM,first.id);
  assert.equal(selectCodexHookLaunch(config,temporary(t),last.cwd).env.TERM,undefined);
});

test('项目别名可命中原窗口，升级只使用同一登录的用户模板，下一批重新探测缺失入口',async t=>{
  const home=temporary(t),configHome=temporaryAlias(t),cwd=temporaryAlias(t);
  const config={...DEFAULT_CONFIG,codexBinary:process.execPath,codexHome:configHome};
  const project=fs.realpathSync.native(cwd),actual=fs.realpathSync.native(configHome);
  const exe=path.join(home,'更新入口');
  const profiles=[
    profile(temporary(t),home,'其他配置',{version:'99.0.0',capturedAt:3}),profile(configHome,project,'原项目'),
    profile(configHome,home,'同登录新版',{version:'1.1.0'}),profile(configHome,home,'同登录更新中',{version:'1.2.0',exe}),
    profile(actual,home,'同目录其他登录',{version:'4.0.0'}),
  ];
  const observations=[
    profile(configHome,home,'托管后台',{version:'2.0.0',kind:'managed'}),
    profile(actual,home,'共享服务',{version:'3.0.0',kind:'daemon',exe}),
  ];
  fs.writeFileSync(launchProfilesFile(home),JSON.stringify({version:1,preferred:{},profiles,observations}));
  const launch=selectCodexHookLaunch(config,home,cwd);
  assert.equal(launch.env.TERM,'同登录新版');assert.equal(launch.cwd,cwd);assert.equal(launch.configHome,configHome);
  fs.writeFileSync(exe,'更新完成');
  await Promise.resolve();
  assert.equal(selectCodexHookLaunch(config,home,cwd).env.TERM,'同登录更新中');
});
