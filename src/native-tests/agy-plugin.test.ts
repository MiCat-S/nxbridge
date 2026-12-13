import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import {existsSync,mkdirSync,writeFileSync} from 'node:fs';
import {DEFAULT_CONFIG} from '../config/defaults.js';
import {agyLaunch} from '../hosts/agy/launch.js';
import {AgyAdapter} from '../hosts/agy/adapter.js';
import {agyPluginCommand,agyPluginDirectory,assertAgyPluginEnabled,readAgyPlugin} from '../hosts/agy/plugin.js';
import {installAgyPlugin,preflightAgyPlugin,uninstallAgyPlugin} from '../install/agy-plugin.js';
import {PACKAGE_ROOT} from '../shared/package-location.js';
import {temporary} from '../tests/support/temporary.js';

test('原生 Gemini 在隔离用户目录校验、安装、停用更新和卸载，不启动会话',async t=>{
  let executable:string|undefined;
  try{executable=agyLaunch(DEFAULT_CONFIG).expectedNativeImage;}catch{                }
  if(!executable){t.skip('未找到原生 agy');return;}
  const profile=temporary(t),home=path.join(profile,'bridge');
  mkdirSync(home);
  const env:NodeJS.ProcessEnv={HOME:profile,USERPROFILE:profile,APPDATA:profile,LOCALAPPDATA:profile,
    TEMP:profile,TMP:profile,TMPDIR:profile,XDG_CONFIG_HOME:profile,XDG_DATA_HOME:profile,XDG_CACHE_HOME:profile,XDG_STATE_HOME:profile,
    SystemRoot:process.env.SystemRoot,PATH:[path.dirname(process.execPath),...(process.platform==='win32'?[path.join(process.env.SystemRoot!,'System32')]:['/usr/bin','/bin'])].join(path.delimiter)};
  const directory=agyPluginDirectory(env),run=agyPluginCommand(executable,home,profile,env);
  const control={run,directory,version:'native'},source=path.join(PACKAGE_ROOT,'publish');
  assert.equal(directory,path.join(profile,'.gemini','config','plugins','nxbridge'));
  const check=(required=false)=>assertAgyPluginEnabled({expectedNativeImage:executable,customLaunch:false},home,profile,required,env);
  assert.equal((await preflightAgyPlugin(control,home,source)).installed,false);
  await check();
  await assert.rejects(check(true),{code:'agy_plugin_missing'});
  assert.equal((await installAgyPlugin(control,home,source)).enabled,true);
  await check(true);
  await run(['disable','nxbridge']);
  await assert.rejects(check(),{code:'agy_plugin_disabled'});
  const adapter=new AgyAdapter(home,{},async()=>assert.fail('已停用时不能启动 ACP'));
  await assert.rejects(adapter.openOwned({scope:{roomId:'r',memberId:'m',membershipId:'n'},intent:'create',
    executable,expectedNativeImage:executable,env,cwd:profile}),{code:'agy_plugin_disabled'});
  writeFileSync(path.join(directory,'bridge.cjs'),'// 旧入口\n');
  const update=await installAgyPlugin(control,home,source);
  assert.equal(update.contentChanged,true);
  assert.equal(update.enabled,false);
  await run(['enable','nxbridge']);
  await check(true);
  await uninstallAgyPlugin(control,home);
  assert.equal(await readAgyPlugin(run),undefined);
  assert.equal(existsSync(directory),false);
});
