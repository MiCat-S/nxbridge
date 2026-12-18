import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdirSync,writeFileSync,readFileSync,existsSync,renameSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
import {Store} from '../storage/store.js';
import {ensureHome} from '../ipc/home.js';
import {managedMarker} from '../install/installation.js';
import {fileHashes} from '../install/runtime-install.js';
import {atomicJson} from '../shared/files.js';
import {PACKAGE_ROOT} from '../shared/package-location.js';
import {VERSION} from '../version.js';
import { registration } from './support/registration.js';
import { temporaryDirectory } from './support/temporary.js';

const cli='skills/partner/references/cli-ops.md',guide='skills/partner/references/collaboration.md';

function publishedDocs(home:string){
  const draft=path.join(home,'runtime','draft');
  for(const [name,content] of Object.entries({
    'nxbridge.mjs':'','question-control.mjs':'','plugins/claude/bridge.cjs':'','plugins/codex/bridge.cjs':'',
    ['plugins/codex/'+cli]:'命令速查',['plugins/codex/'+guide]:'被覆盖的副本','nxbridge-collaboration.md':'注入的指南',
  })){
    const file=path.join(draft,name);
    mkdirSync(path.dirname(file),{recursive:true});
    writeFileSync(file,content,'utf8');
  }
  const files=fileHashes(draft),dependencies={},version=VERSION;
  const buildId=version+'-'+createHash('sha256').update(JSON.stringify({files,dependencies})).digest('hex').slice(0,12);
  const directory=path.join(home,'runtime',buildId),owner=managedMarker(home);
  renameSync(draft,directory);
  atomicJson(path.join(directory,'publish.json'),{owner:'nxbridge-publish-v1',version,buildId,files,dependencies});
  atomicJson(path.join(directory,'.nxbridge-runtime.json'),{owner,buildId});
  return {files,pointer:{owner,buildId,directory,entry:path.join(directory,'nxbridge.mjs')}};
}

test('更新审计先持久化快照，允许普通终态轮转，拒绝待处理消息和祖先丢失并保留失败证据',async t=>{
  const temp=temporaryDirectory(),root=temp.directory,home=path.join(root,'bridge'),codex=path.join(root,'codex');
  const cacheRoot=path.join(codex,'plugins/cache/nxbridge-local/nxbridge'),cache=path.join(cacheRoot,'0.1.1');
  function cacheMetadata(directory:string){
    mkdirSync(path.join(directory,'.codex-plugin'),{recursive:true});
    atomicJson(path.join(directory,'.codex-plugin','plugin.json'),{name:'nxbridge',version:VERSION});
    atomicJson(path.join(directory,'runtime.json'),{home});
    return {host:'codex',directory,nativeVersion:path.basename(directory)};
  }
  await ensureHome(home);mkdirSync(path.dirname(path.join(cache,cli)),{recursive:true});
  const active=cacheMetadata(cache);
  writeFileSync(path.join(cache,cli),'原文档','utf8');writeFileSync(path.join(cache,'.mcp.json'),'{}','utf8');
  writeFileSync(path.join(codex,'config.toml'),'[hooks.state]\n','utf8');writeFileSync(path.join(home,'config.json'),JSON.stringify({codexHome:codex}),'utf8');
  const store=new Store(path.join(home,'nxbridge.db'));t.after(async()=>{store.close();await temp.cleanup();});
  const c=store.register(registration('claude','audit-c')),x=store.register(registration('codex','audit-x')),pair=store.pair(c.id,x.id);
  const old=store.accept(pair,c,'允许过期的历史','old');store.transition(old.id,'responded');
  const parent=store.accept(pair,c,'需要保留的祖先','parent');store.transition(parent.id,'responded');
  const pending=store.accept(pair,x,'仍待处理的回复','pending',parent.id);

  (store as any).db.prepare('INSERT INTO questions(id,pair_id,actor_key,status,expires_at,data) VALUES(?,?,?,?,?,?)').run('坏问题',pair.id,'audit-malformed','pending',Date.now()+600000,'{invalid');
  const tool=path.join(PACKAGE_ROOT,'tools/audit-runtime-update.mjs'),file=path.join(root,'before.json'),run=(...args:string[])=>promisify(execFile)(process.execPath,['--no-warnings',tool,...args],{env:{...process.env,NXBRIDGE_HOME:home},windowsHide:true,timeout:10000});

  await run('snapshot',file);const before=JSON.parse(readFileSync(file,'utf8'));
  assert.equal(before.bundle.directory,cache);
  const retained=cacheMetadata(path.join(cacheRoot,VERSION)),stateFile=path.join(home,'setup-state.json');
  const state={codexInstalled:true,hostHomes:{codex},cacheDirectories:[active,retained],cacheInventory:[active]};
  atomicJson(stateFile,{...state,cacheInventory:[active,retained]});
  await assert.rejects(run('snapshot',path.join(root,'ambiguous.json')),/无法确认唯一/);

  atomicJson(stateFile,{codexInstalled:true,cacheDirectories:[active]});
  atomicJson(path.join(home,'config.json'),{codexHome:path.join(root,'other-codex')});
  assert.equal(before.state.messages.find((row:any)=>row.id===parent.id).protected,true);
  assert.equal(before.state.messages.find((row:any)=>row.id===pending.id).protected,true);
  assert.equal(before.state.messages.find((row:any)=>row.id===old.id).protected,false);
  store.maintain({maxMessages:0});
  const report=JSON.parse((await run('verify',file)).stdout);assert.deepEqual(report.removedUnprotectedTerminalIds,[old.id]);assert.equal(report.protectedMessagesPreserved,true);

  atomicJson(stateFile,state);
  const after=JSON.parse(readFileSync(file+'.after.json','utf8')),audit=await import(pathToFileURL(tool).href);
  for(const id of [pending.id,parent.id])assert.throws(()=>audit.verifyUpdateAudit(before,{...after,state:{...after.state,messages:after.state.messages.filter((row:any)=>row.id!==id)}}),/待处理消息及受保护/);
  const badFile=path.join(root,'invalid-before.json'),bad=structuredClone(before);bad.state.messages.push({id:'必须报告的缺失消息',state:'unknown',protected:true});writeFileSync(badFile,JSON.stringify(bad),'utf8');
  await assert.rejects(run('verify',badFile));
  assert.ok(existsSync(badFile+'.after.json'));assert.match(JSON.parse(readFileSync(badFile+'.report.json','utf8')).error,/待处理消息及受保护/);

  await t.test('获准的文档必须与活动发布包和缓存同时吻合，原快照和其他审计约束保持不变',async()=>{
    const original=readFileSync(file,'utf8'),{files,pointer}=publishedDocs(home);
    const cliHash=files['plugins/codex/'+cli]!,guideHash=files['nxbridge-collaboration.md']!;
    const changes=[guide+'='+guideHash.toUpperCase(),cli+'='+cliHash],args=changes.flatMap(value=>['--expected-change',value]);
    writeFileSync(path.join(cache,cli),'命令速查','utf8');writeFileSync(path.join(cache,guide),'注入的指南','utf8');
    await assert.rejects(run('verify',file,...args),/活动运行时/);
    mkdirSync(path.join(home,'bin'),{recursive:true});atomicJson(path.join(home,'bin','runtime.json'),pointer);
    await assert.rejects(run('verify',file),/运行时更新不能改变插件文件字节/);
    const result=JSON.parse((await run('verify',file,...args)).stdout);
    assert.equal(result.bundleUnchanged,false);
    assert.deepEqual(result.expectedChanges,[
      {path:cli,beforeSha256:before.bundle.files[cli],afterSha256:cliHash},
      {path:guide,beforeSha256:null,afterSha256:guideHash},
    ]);
    const installed=JSON.parse(readFileSync(file+'.after.json','utf8'));
    const check=(snapshot=installed,claims=changes)=>audit.verifyUpdateAudit(before,snapshot,claims);
    const withFile=(name:string,hash:string)=>({...installed,bundle:{...installed.bundle,files:{...installed.bundle.files,[name]:hash}}});
    for(const name of ['hooks/hooks.json','.mcp.json','bridge.cjs','runtime.json','.codex-plugin/plugin.json',
      '/skills/partner/a.md','C:/skills/partner/a.md','skills/../a.md','skills/partner\\a.md','skills/partner/a.js'])
      assert.throws(()=>check(installed,[name+'='+cliHash]),/仅允许 skills/);
    assert.throws(()=>check(installed,[cli+'=1234']),/SHA-256/);
    assert.throws(()=>check(installed,[...changes,...changes]),/路径重复/);
    assert.throws(()=>audit.verifyUpdateAudit(installed,installed,changes),/没有变化/);
    assert.throws(()=>check(withFile(cli,guideHash),[guide+'='+guideHash,cli+'='+guideHash]),/与发布清单不符/);
    assert.throws(()=>check(withFile(cli,guideHash)),/插件文件与声明的摘要不符/);
    assert.throws(()=>check(withFile('.mcp.json',guideHash)),/内容变化 \.mcp\.json/);
    assert.throws(()=>check({...installed,hookTrust:null}),/原生 hooks 信任/);
    assert.throws(()=>check({...installed,state:{...installed.state,pairs:[]}}),/原配对/);
    assert.throws(()=>check({...installed,state:{...installed.state,messages:[]}}),/待处理消息及受保护/);
    const pointerFile=path.join(home,'bin','runtime.json');
    atomicJson(pointerFile,{...pointer,entry:path.join(pointer.directory,'question-control.mjs')});
    assert.throws(()=>check(),/活动运行时/);
    atomicJson(pointerFile,pointer);

    writeFileSync(pointer.entry,'被篡改的入口','utf8');
    await assert.rejects(run('verify',file,...args),/发布目录与构建清单不一致/);
    assert.equal(readFileSync(file,'utf8'),original);
  });
});
