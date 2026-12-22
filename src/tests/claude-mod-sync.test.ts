import assert from 'node:assert/strict';
import {mkdirSync,readFileSync,writeFileSync} from 'node:fs';
import path from 'node:path';
import test,{type TestContext} from 'node:test';
import {syncClaudeModCache} from '../install/claude-mod-sync.js';
import {managedMarker,markMarketplace} from '../install/installation.js';
import {fileHashes,pluginFileHashes} from '../install/runtime-install.js';
import {withSetupRecoveryLock} from '../install/setup-journal.js';
import {atomicJson} from '../shared/files.js';
import {VERSION} from '../version.js';
import {temporaryDirectory} from './support/temporary.js';

function installation(t:TestContext){
  const tmp=temporaryDirectory(),home=tmp.directory,owner=managedMarker(home),buildId='本次安装';
  t.after(()=>tmp.cleanup());
  const runtime=path.join(home,'runtime',buildId),entry=path.join(runtime,'nxbridge.mjs');
  const config=path.join(home,'Claude'),marketplace=path.join(home,'marketplace');
  const cache=path.join(config,'plugins','cache','nxbridge-local','nxbridge',VERSION);
  const source=path.join(marketplace,'plugins','claude');
  mkdirSync(runtime,{recursive:true});mkdirSync(path.join(home,'bin'));
  writeFileSync(entry,'隔离运行时，不执行');
  atomicJson(path.join(runtime,'publish.json'),{owner:'nxbridge-publish-v1',version:VERSION,buildId,files:fileHashes(runtime)});
  atomicJson(path.join(runtime,'.nxbridge-runtime.json'),{owner});
  atomicJson(path.join(home,'bin','runtime.json'),{owner,buildId,directory:runtime,entry,home});
  const hook=(root:string)=>path.join(root,'hooks','register.js');
  for(const root of [source,cache]){
    mkdirSync(path.join(root,'.claude-plugin'),{recursive:true});
    mkdirSync(path.join(root,'hooks'));
    atomicJson(path.join(root,'.claude-plugin','plugin.json'),{name:'nxbridge',version:VERSION});
    atomicJson(path.join(root,'runtime.json'),{home});
    writeFileSync(hook(root),'当前插件');
  }
  markMarketplace(marketplace,home);
  const observed={host:'claude',directory:cache,observedAt:new Date().toISOString()};
  const state={version:1,claudeInstalled:true,marketplace,hostHomes:{claude:config},cacheDirectories:[observed],cacheInventory:[observed]};
  atomicJson(path.join(home,'setup-state.json'),state);
  const receipt={owner,buildId,roots:[{directory:marketplace,files:fileHashes(marketplace)},{directory:cache,files:pluginFileHashes(cache,'claude')}]};
  atomicJson(path.join(home,'install-manifest.json'),receipt);
  writeFileSync(hook(cache),'仍在加载的旧插件');
  const sync=()=>syncClaudeModCache(home,buildId,config,()=>{});
  return{home,config,cache,source,hook,sync,buildId,state};
}

test('Claude 仅使用当前已发布的自有插件修复原配置目录，停止前复核缓存和安装状态',async t=>{
  const {home,cache,hook,sync,state}=installation(t);
  const marker=path.join(cache,'.orphaned_at');
  writeFileSync(marker,'原生标记');
  await withSetupRecoveryLock(home,async()=>assert.equal((await sync()).status,'busy'));
  const done=await sync();
  assert.equal(done.status,'synced');assert.ok(done.verify?.());
  assert.equal(readFileSync(hook(cache),'utf8'),'当前插件');
  assert.equal(readFileSync(marker,'utf8'),'原生标记');
  writeFileSync(hook(cache),'宿主重新载入了旧文件');
  assert.equal(done.verify?.(),false);
  const again=await sync();
  assert.equal(again.status,'synced');assert.equal(again.generation,done.generation);
  atomicJson(path.join(home,'setup-state.json'),{...state,pendingSetup:{buildId:'新版本'}});
  assert.equal(again.verify?.(),false);assert.equal((await sync()).status,'busy');
});

test('插件来源、缓存归属和安装回执只要一项不符就不回写，不接管其他安装的文件',async t=>{
  const {home,buildId,config,cache,source,hook,sync}=installation(t);
  assert.equal((await syncClaudeModCache(home,buildId,home,()=>{})).status,'unavailable');
  assert.equal((await syncClaudeModCache(home,'其他构建',config,()=>{})).status,'unavailable');
  await assert.rejects(syncClaudeModCache(home,buildId,config,()=>{throw Object.assign(Error('交接'),{code:'handoff_retry'});}),{code:'handoff_retry'});
  await assert.rejects(syncClaudeModCache(home,buildId,config,()=>{throw Error('检查被中断');}),/检查被中断/);
  writeFileSync(hook(source),'安装回执以外的内容');
  assert.equal((await sync()).status,'unavailable');
  writeFileSync(hook(source),'当前插件');
  atomicJson(path.join(cache,'runtime.json'),{home:config});
  assert.equal((await sync()).status,'unavailable');
  atomicJson(path.join(cache,'runtime.json'),{home});
  writeFileSync(path.join(cache,'未登记文件'),'保留');
  assert.equal((await sync()).status,'unavailable');
  assert.equal(readFileSync(hook(cache),'utf8'),'仍在加载的旧插件');
  assert.equal(readFileSync(path.join(cache,'未登记文件'),'utf8'),'保留');
});
