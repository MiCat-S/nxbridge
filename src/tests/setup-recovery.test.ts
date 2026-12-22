import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, writeFileSync, renameSync, openSync, closeSync, unlinkSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { cp } from 'node:fs/promises';
import path from 'node:path';
import { preparePlugins, setup, uninstall } from '../install/setup.js';
import {BridgeError} from '../shared/errors.js';
import {atomicJson,readJson,sameDirectory} from '../shared/files.js';
import {PACKAGE_ROOT} from '../shared/package-location.js';
import {loadConfig} from '../config/load.js';
import { activeRuntime, fileHashes, inspectRuntime } from '../install/runtime-install.js';
import { registration } from './support/registration.js';
import { Store } from '../storage/store.js';

import { fixture } from './setup-fixture.js';

async function recoveryRelease(directory:string,filename='nxbridge-collaboration.md',prepare?:(source:string)=>void){
  const source=path.join(directory,'新的发布来源');await cp(path.join(PACKAGE_ROOT,'publish'),source,{recursive:true});
  const guide=path.join(source,filename);writeFileSync(guide,readFileSync(guide,'utf8')+'\n'+(filename.endsWith('.mjs')?'// ':'')+'隔离的中断恢复版本\n','utf8');
  prepare?.(source);
  const manifest=readJson<any>(path.join(source,'publish.json'));manifest.files=fileHashes(source,['publish.json']);
  manifest.buildId=manifest.version+'-'+createHash('sha256').update(JSON.stringify({files:manifest.files,dependencies:manifest.dependencies})).digest('hex').slice(0,12);atomicJson(path.join(source,'publish.json'),manifest);
  return{source,buildId:manifest.buildId};
}

test('更新从已暂存的候选包安装新增插件，中断后不切换指针，来源移走也能续装',async t=>{
  const f=fixture(t),stateFile=path.join(f.home,'setup-state.json');
  await setup({home:f.home},f.services);
  const previous=activeRuntime(f.home)!;
  f.registry.codex.enabled=false;

  const release=await recoveryRelease(f.directory,undefined,source=>writeFileSync(path.join(source,'runtime-setup.mjs'),`
    import {planPluginSetupV1 as existing} from './runtime-dispatch.mjs';
    export async function planPluginSetupV1(plan){
      plan.services.checkpoint?.('候选预检');
      const apply=await existing(plan);
      return async()=>{
        const result=await apply();
        plan.services.checkpoint?.('新增插件');
        plan.state.extraPlugin=import.meta.dirname;
        result.updates.push({host:'extra'});
        return result;
      };
    }`,'utf8'));
  const events:string[]=[];
  const services={...f.services,checkpoint:(step:string)=>{
    if(['候选预检','plan','新增插件'].includes(step))events.push(step);
    if(step==='新增插件')throw Error('模拟新增插件安装中断');
  }};
  const options={home:f.home,from:release.source,repairLegacy:true};
  await setup({...options,dryRun:true},services);
  assert.equal(events.length,0);
  await assert.rejects(setup(options,services),/模拟新增插件安装中断/);
  assert.deepEqual(events,['候选预检','plan','新增插件']);
  assert.equal(activeRuntime(f.home)?.buildId,previous.buildId);
  assert.equal(readJson<any>(stateFile).pendingSetup.buildId,release.buildId);
  renameSync(release.source,release.source+'.已移走');
  const updated:any=await setup({home:f.home,repairLegacy:true},f.services);
  assert.equal(updated.runtime.source,release.source);
  assert.equal(updated.runtime.buildId,release.buildId);
  assert.equal(updated.runtime.previous.buildId,previous.buildId);
  assert.equal(updated.updates.filter((item:any)=>item.host==='extra').length,1);
  const state=readJson<any>(stateFile);
  assert.equal(state.pendingSetup,undefined);
  assert.ok(sameDirectory(state.extraPlugin,updated.runtime.directory));
  assert.equal(f.registry.codex.enabled,false);
});

test('候选安装入口损坏时拒绝执行或回退，未提供入口的旧包仍可安装',async t=>{
  const f=fixture(t),state=path.join(f.home,'setup-state.json');
  const sourceEntry=(source:string)=>path.join(source,'runtime-setup.mjs');
  const release=await recoveryRelease(f.directory,undefined,source=>writeFileSync(sourceEntry(source),'export {};\n','utf8'));
  const options={home:f.home,from:release.source,repairLegacy:true};
  await assert.rejects(setup(options,f.services),{code:'publish_invalid'});
  assert.equal(existsSync(state),false);
  const entry=path.join(f.home,'runtime',release.buildId,'runtime-setup.mjs');
  writeFileSync(entry,'throw Error("未核验的安装入口");\n','utf8');
  await assert.rejects(setup(options,f.services),{code:'runtime_drift'});
  assert.equal(existsSync(state),false);
  renameSync(release.source,release.source+'.损坏');
  const old=await recoveryRelease(f.directory,undefined,source=>{
    unlinkSync(sourceEntry(source));
    unlinkSync(path.join(source,'runtime-setup-hosts.mjs'));
  });
  const result:any=await setup({...options,from:old.source},f.services);
  assert.equal(result.runtime.buildId,old.buildId);
  assert.equal(f.registry.codex.installed&&f.registry.claude.installed,true);
});

function acpSetup(t:Parameters<typeof fixture>[0]){
  const f=fixture(t),run=f.services.run!,available={claude:true,codex:true};
  f.services.run=async(host,args)=>{
    if(!available[host]&&args.length===1&&args[0]==='--version')throw new BridgeError('cli_missing','找不到 '+host);
    return run(host,args);
  };
  f.services.agy=async()=>({directory:path.join(f.directory,'gemini','nxbridge'),version:'仅后台 ACP',run:async args=>{
    if(args[0]==='list')throw Error('不支持插件清单');
    return assert.fail('意外的 Gemini 命令 '+args.join(' '));
  }});
  return {...f,available};
}

test('只有 V1 入口的旧包在写入前拒绝单市场，双市场仍调用候选入口',async t=>{
  const f=acpSetup(t),events:string[]=[];
  const old=await recoveryRelease(f.directory,undefined,source=>{
    unlinkSync(path.join(source,'runtime-setup-hosts.mjs'));
    writeFileSync(path.join(source,'runtime-setup.mjs'),`
      import {planPluginSetupV1 as prepare} from './runtime-dispatch.mjs';
      export function planPluginSetupV1(plan){
        plan.services.checkpoint('旧版双市场入口');
        return prepare(plan);
      }`,'utf8');
  });
  f.services.checkpoint=step=>events.push(step);
  const options={home:f.home,from:old.source};
  for(const host of ['claude','codex'] as const){
    f.available[host]=false;
    for(const dryRun of [true,false]){
      await assert.rejects(setup({...options,dryRun},f.services),error=>{
        assert.ok(error instanceof BridgeError&&error.code==='setup_host_subset_unsupported');
        assert.match(error.message,/node nxbridge\.mjs update --from \./);
        assert.deepEqual((error as {status_text?:unknown}).status_text,{zh:error.message});
        return true;
      });
      assert.equal(existsSync(f.home),false);
    }
    f.available[host]=true;
  }
  assert.equal(events.length,0);assert.equal(f.edits.length,0);
  assert.equal(f.registry.claude.market||f.registry.codex.market,false);
  await setup(options,f.services);
  assert.ok(events.includes('旧版双市场入口'));
  assert.equal(f.registry.claude.installed&&f.registry.codex.installed,true);
});

test('单市场专用入口接收已核验的宿主，未返回安装操作时不能改用双市场入口',async t=>{
  const f=acpSetup(t),events:string[]=[];
  f.available.codex=false;
  const release=await recoveryRelease(f.directory,undefined,source=>{
    writeFileSync(path.join(source,'runtime-setup-hosts.mjs'),`
      export function planPluginSetupV1(plan){
        plan.services.checkpoint(plan.inventories.map(item=>item.host).join(','));
        plan.services.checkpoint(plan.preflight.agyBackground?.version);
      }`,'utf8');
  });
  f.services.checkpoint=step=>events.push(step);
  await assert.rejects(setup({home:f.home,from:release.source},f.services),{code:'publish_invalid'});
  assert.deepEqual(events,['claude','仅后台 ACP']);
  assert.equal(existsSync(path.join(f.home,'setup-state.json')),false);
  assert.equal(activeRuntime(f.home),undefined);assert.equal(f.registry.claude.market,false);
});

for(const planned of [false,true])test(planned?'中断后原定市场宿主缺席，保留原计划直至恢复':'中断后新出现的市场宿主留到下次更新再安装',async t=>{
  const f=acpSetup(t),state=path.join(f.home,'setup-state.json');
  f.available.codex=planned;
  await assert.rejects(setup({home:f.home},{...f.services,checkpoint:step=>{
    if(step==='plan')throw Error('保存宿主计划后中断');
  }}),/保存宿主计划后中断/);
  const resume=()=>setup({home:f.home},f.services);
  if(planned){
    const saved=readFileSync(state);
    f.available.codex=false;
    await assert.rejects(resume(),BridgeError);
    assert.deepEqual(readFileSync(state),saved);
    assert.equal(activeRuntime(f.home),undefined);assert.equal(f.registry.claude.market,false);
  }
  f.available.codex=true;
  await resume();
  assert.equal(readJson<{pendingSetup?:unknown}>(state).pendingSetup,undefined);
  assert.equal(f.registry.claude.installed,true);assert.equal(f.registry.codex.installed,planned);
  if(!planned){
    assert.equal(f.registry.codex.market,false);assert.equal(f.edits.length,0);
    await setup({home:f.home,repairLegacy:true},f.services);
    assert.equal(f.registry.codex.installed,true);
  }
});

test('指定目录的宿主缺席不能被忽略，清除旧命令后可按同一参数续装',async t=>{
  const f=acpSetup(t);
  f.available.codex=false;
  const home=f.home;
  await assert.rejects(setup({home,hostHomes:{codex:f.codex}},f.services),{code:'cli_missing'});
  assert.equal(existsSync(home),false);
  const options={home,commands:{codex:null}};
  await assert.rejects(setup(options,{...f.services,checkpoint:step=>{
    if(step==='plan')throw Error('保存后中断');
  }}),/保存后中断/);
  await assert.rejects(setup({home,commands:{codex:[process.execPath]}},f.services),{code:'setup_recovery_pending'});
  await setup(options,f.services);
  assert.equal(loadConfig(home).codexCommand,undefined);
  assert.equal(f.registry.codex.market,false);
  assert.equal(f.registry.claude.installed,true);
});

test('Claude 原生 GC 标记不属于插件载荷，重复更新保留标记且仍报告实际载荷漂移',async t=>{
  const f=fixture(t);await setup({home:f.home},f.services);
  const state=readJson<any>(path.join(f.home,'setup-state.json'));
  const cache=state.cacheDirectories.find((value:any)=>value.host==='claude').directory;
  const marker=path.join(cache,'.orphaned_at');writeFileSync(marker,'原生 GC 时间戳','utf8');
  assert.deepEqual(inspectRuntime(f.home).drift,[]);
  const updated:any=await setup({home:f.home},f.services);
  assert.equal(updated.reloadRequired.claude,false);assert.equal(readFileSync(marker,'utf8'),'原生 GC 时间戳');
  assert.deepEqual(inspectRuntime(f.home).drift,[]);
  const payload=path.join(cache,'bridge.cjs');writeFileSync(payload,readFileSync(payload,'utf8')+'\n// 手工改动\n','utf8');
  assert.ok((inspectRuntime(f.home).drift as string[]).includes(payload));
});

test('旧版缓存恢复意图不再覆盖或删除 Claude 在中断后更新的 GC 标记',async t=>{
  const f=fixture(t);await setup({home:f.home},f.services);
  const state=readJson<any>(path.join(f.home,'setup-state.json'));
  const cache=state.cacheDirectories.find((value:any)=>value.host==='claude').directory,marker=path.join(cache,'.orphaned_at');
  writeFileSync(marker,'中断前的标记','utf8');
  const release=await recoveryRelease(f.directory,'mod-entry.mjs');
  await assert.rejects(setup({home:f.home,from:release.source},{...f.services,checkpoint:step=>{
    if(step!=='cache:claude:intent')return;
    const pending=path.join(f.home,'setup-pending.json'),intent=readJson<any>(pending);
    intent.before['.orphaned_at']=fileHashes(cache)['.orphaned_at'];atomicJson(pending,intent);
    writeFileSync(marker,'中断后原生 GC 更新的标记','utf8');throw Error('隔离 GC 标记恢复');
  }}),/隔离 GC 标记恢复/);
  await setup({home:f.home,from:release.source},f.services);
  assert.equal(readFileSync(marker,'utf8'),'中断后原生 GC 更新的标记');assert.deepEqual(inspectRuntime(f.home).drift,[]);
});


for(const [entry,required] of [['mcp-entry.mjs',{claude:true,codex:true}],['mod-entry.mjs',{claude:true,codex:false}],['vendor-core.mjs',{claude:true,codex:true}],['runtime-native-source.mjs',{claude:true,codex:true}]] as const){
  test(`仅长驻入口代码变化也提示对应窗口重载，同一版本重复更新无需再次操作（${entry}）`,async t=>{
    const f=fixture(t);await setup({home:f.home},f.services);
    const release=await recoveryRelease(f.directory,entry),updated=await setup({home:f.home,from:release.source},f.services) as any;
    assert.deepEqual(updated.reloadRequired,required);assert.equal(updated.hookTrustRequired,false);
    assert.equal(updated.next.some((value:string)=>value.includes('nxbridge restart codex')),required.codex);
    assert.ok(updated.next.some((value:string)=>value.includes('/reload-plugins')));
    assert.deepEqual((await setup({home:f.home,from:release.source},f.services) as any).reloadRequired,{claude:false,codex:false});
  });
}

test('显式正式来源可替换手工未知构建，保留配对、未知投递、禁用状态且忽略旧 adopt 文件',async t=>{
  const f=fixture(t);await setup({home:f.home},f.services);
  const old=activeRuntime(f.home)!,buildId='0.1.1-9adde6a52f32',directory=path.join(f.home,'runtime',buildId);
  renameSync(old.directory,directory);
  for(const name of ['publish.json','.nxbridge-runtime.json']){
    const file=path.join(directory,name);atomicJson(file,{...readJson<any>(file),buildId});
  }
  atomicJson(path.join(f.home,'bin','runtime.json'),{...old,buildId,directory,entry:path.join(directory,'nxbridge.mjs')});

  const stateFile=path.join(f.home,'setup-state.json'),state=readJson<any>(stateFile);
  for(const file of state.managedFiles)file.content=readFileSync(file.file,'utf8');atomicJson(stateFile,state);
  const receipt=path.join(f.home,'install-manifest.json');atomicJson(receipt,{...readJson<any>(receipt),buildId});
  const obsolete=path.join(f.home,'adopt-codex.json'),obsoleteText='{"sessionId":"未经授权的旧文件"}';writeFileSync(obsolete,obsoleteText,'utf8');
  const store=new Store(path.join(f.home,'nxbridge.db'));
  try{
  const claude=store.register(registration('claude','unknown-build-source')),codex=store.register(registration('codex','preserved-session'));
  const pair=store.pair(claude.id,codex.id),message=store.accept(pair,claude,'未知投递必须保留','unknown-build-call');
  store.claim(message.id);store.transition(message.id,'unknown','旧版本投递结果不确定，不自动重发');
  const pairs=store.pairs(),messages=store.messages(),configuration=readFileSync(path.join(f.home,'config.managed.toml'),'utf8');f.registry.codex.enabled=false;
  const updated:any=await setup({home:f.home,from:path.join(PACKAGE_ROOT,'publish')},f.services);
  assert.notEqual(updated.runtime.buildId,buildId);assert.equal(updated.runtime.previous.buildId,buildId);
  assert.deepEqual(store.pairs(),pairs);assert.deepEqual(store.messages(),messages);assert.equal(store.peer(codex.id).sessionId,'preserved-session');assert.equal(store.peer(codex.id).owner,'user');
  assert.equal(f.registry.codex.enabled,false);assert.equal(readFileSync(obsolete,'utf8'),obsoleteText);assert.equal(readFileSync(path.join(f.home,'config.managed.toml'),'utf8'),configuration);
  }finally{store.close();}
});

for(const step of ['plan','prepared','market:claude','cache-state:claude','market:codex','cache-state:codex','namespace-state','obsolete-state']){
  test(`安装阶段 ${step} 中断后普通重跑保留原版本和 bin，来源移走仍能恢复`,async t=>{
    const f=fixture(t),release=await recoveryRelease(f.directory),checkpoint=(current:string)=>{if(current===step)throw Error('隔离安装阶段故障 '+step);};
    await assert.rejects(setup({home:f.home,from:release.source,binDirectory:f.bin},{...f.services,checkpoint}),/隔离安装阶段故障/);
    const state=readJson<any>(path.join(f.home,'setup-state.json'));
    if(step!=='obsolete-state'){
      assert.equal(state.pendingSetup.buildId,release.buildId);assert.equal(state.pendingSetup.binDirectory,f.bin);
      renameSync(release.source,release.source+'.已移走');
      const before=fileHashes(f.home);await assert.rejects(setup({home:f.home,dryRun:true},f.services),{code:'setup_recovery_pending'});assert.deepEqual(fileHashes(f.home),before);
    }

    const result:any=await setup({home:f.home,...(step==='obsolete-state'?{from:release.source}:{})},f.services);
    assert.equal(result.installed,true);assert.equal(result.runtime.buildId,release.buildId);assert.equal(result.bin.directory,f.bin);
    assert.equal(readJson<any>(path.join(f.home,'setup-state.json')).pendingSetup,undefined);assert.equal(existsSync(path.join(f.home,'setup-pending.json')),false);
    assert.equal(readJson<any>(path.join(f.home,'install-manifest.json')).buildId,release.buildId);
  });
}

test('Windows 实际状态文件 EPERM：指针已更新而 receipt 未更新，关闭占用后普通 update 自动完成',{skip:process.platform!=='win32'},async t=>{
  const f=fixture(t);await setup({home:f.home},f.services);const before=activeRuntime(f.home)!,release=await recoveryRelease(f.directory),stateFile=path.join(f.home,'setup-state.json'),receiptFile=path.join(f.home,'install-manifest.json');
  const configBefore=readFileSync(path.join(f.codex,'config.toml'),'utf8');let descriptor:number|undefined;
  try{
    await assert.rejects(setup({home:f.home,from:release.source},{...f.services,checkpoint:step=>{if(step==='activation:write:2')descriptor=openSync(stateFile,'r');}}),error=>(error as NodeJS.ErrnoException).code==='EPERM'&&(error as Error).message.includes(stateFile));
    assert.equal(activeRuntime(f.home)!.buildId,release.buildId);assert.equal(readJson<any>(receiptFile).buildId,before.buildId);assert.equal(existsSync(path.join(f.home,'setup-pending.json')),true);
  }finally{if(descriptor!==undefined)closeSync(descriptor);}
  const recovered:any=await setup({home:f.home},f.services);assert.equal(recovered.runtime.buildId,release.buildId);assert.equal(readJson<any>(receiptFile).buildId,release.buildId);
  assert.equal(loadConfig(f.home).codexHome,undefined);assert.equal(loadConfig(f.home).claudeHome,undefined);
  assert.equal(recovered.notes.some((note:string)=>note.includes('自动完成中断')),true);assert.equal(readFileSync(path.join(f.codex,'config.toml'),'utf8'),configBefore);
  const state=readJson<any>(stateFile);for(const file of state.managedFiles)assert.equal(readFileSync(file.file,'utf8'),file.content);assert.equal(state.pendingSetup,undefined);assert.equal(existsSync(path.join(f.home,'setup-pending.json')),false);
});

test('中断安装仍可卸载，取消待完成计划后再次安装不引用已清理的版本',async t=>{
  const f=fixture(t);await assert.rejects(setup({home:f.home},{...f.services,checkpoint:step=>{if(step==='activation:write:2')throw Error('隔离中断');}}),/隔离中断/);
  assert.equal(existsSync(path.join(f.home,'setup-pending.json')),true);const removed:any=await uninstall(f.home,{},f.services);assert.equal(removed.removed,true,JSON.stringify(removed));
  assert.equal(existsSync(path.join(f.home,'setup-pending.json')),false);assert.equal(readJson<any>(path.join(f.home,'setup-state.json')).pendingSetup,undefined);
  assert.equal((await setup({home:f.home},f.services) as any).installed,true);
});

test('插件首次准备中断时归属标记已经写入，普通 setup 可重建未完成的自有目录',async t=>{
  const f=fixture(t);await assert.rejects(preparePlugins(f.home,{packageRoot:path.join(f.directory,'不存在的发布来源')}),{code:'ENOENT'});
  const root=path.join(f.home,'marketplace');assert.equal(existsSync(path.join(root,'.nxbridge-owned.json')),true);
  mkdirSync(path.join(root,'plugins','claude'),{recursive:true});writeFileSync(path.join(root,'plugins','claude','bridge.cjs'),'未完成的复制内容','utf8');
  const result:any=await setup({home:f.home},f.services);assert.equal(result.installed,true);assert.notEqual(readFileSync(path.join(root,'plugins','claude','bridge.cjs'),'utf8'),'未完成的复制内容');
});

test('中断安装允许显式修正入口和来源，目录冲突和来源错误保留原计划',async t=>{
  const f=fixture(t);await assert.rejects(setup({home:f.home},{...f.services,checkpoint:step=>{if(step==='plan')throw Error('隔离计划中断');}}),/隔离计划中断/);
  const before=fileHashes(f.home);
  await assert.rejects(setup({home:f.home,hostHomes:{codex:path.join(f.directory,'其他配置')}},f.services),{code:'setup_recovery_pending'});
  await assert.rejects(setup({home:f.home,from:path.join(f.directory,'无效来源')},f.services),{code:'publish_missing'});
  assert.deepEqual(fileHashes(f.home),before);
  const stateFile=path.join(f.home,'setup-state.json'),state=readJson<any>(stateFile);state.pendingSetup.newerBuildObservation={state:'新增诊断状态'};atomicJson(stateFile,state);
  const release=await recoveryRelease(f.directory),commands={codex:[process.execPath]},binDirectory=path.join(f.directory,'其他bin');mkdirSync(binDirectory);
  const result:any=await setup({home:f.home,from:release.source,commands,binDirectory},{...f.services,pathValue:binDirectory});
  assert.equal(result.installed,true);assert.equal(result.runtime.buildId,release.buildId);assert.equal(result.bin.directory,binDirectory);
  assert.deepEqual(loadConfig(f.home).codexCommand,commands.codex);assert.equal(readJson<any>(stateFile).pendingSetup,undefined);
});
