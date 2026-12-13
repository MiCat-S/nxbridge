import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs, { existsSync, mkdirSync, readdirSync, realpathSync, renameSync, symlinkSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { pruneRuntimeCaches } from '../install/runtime-caches.js';
import { fileHashes, pruneRuntimes, stageRuntime } from '../install/runtime-install.js';
import { managedMarker } from '../install/installation.js';
import { WINDOWS_IDENTITY_REVISION } from '../process/windows/identity-revision.js';
import { temporary } from './support/temporary.js';

const stale=new Date(Date.now()-8*86400000);
const age=(file:string)=>utimesSync(file,stale,stale);

test('按实际 Node 模块 URL 只回收本安装已移除版本的旧缓存，跳过联接、未知内容和近期文件',async t=>{
  const home=path.join(realpathSync.native(temporary(t)),'中文 缓存'),run=path.join(home,'run'),cache=path.join(run,'compile-cache');
  const root=path.join(home,'runtime','0.1.2-0123456789ab'),entry=path.join(root,'mcp-entry.mjs');
  mkdirSync(root,{recursive:true});writeFileSync(entry,"import {getCompileCacheDir} from 'node:module';console.log(getCompileCacheDir());");
  const env:NodeJS.ProcessEnv={...process.env,NODE_COMPILE_CACHE:cache};delete env.NODE_DISABLE_COMPILE_CACHE;delete env.NODE_COMPILE_CACHE_PORTABLE;
  const directory=(await promisify(execFile)(process.execPath,[entry],{env,windowsHide:true})).stdout.trim();
  const files=readdirSync(directory);assert.equal(files.length,1);
  const file=path.join(directory,files[0]!),unknown=path.join(directory,files[0]==='acdcabcd'?'01234567':'acdcabcd');
  writeFileSync(unknown,'未知内容');age(unknown);age(file);
  await pruneRuntimeCaches(home,[root]);assert.ok(existsSync(file));
  renameSync(root,path.join(home,'已移走'));const now=new Date();utimesSync(file,now,now);
  await pruneRuntimeCaches(home,[]);assert.ok(existsSync(file));
  age(file);
  const outside=path.join(home,'其他应用');renameSync(cache,outside);
  symlinkSync(outside,cache,process.platform==='win32'?'junction':'dir');
  await pruneRuntimeCaches(home,[]);assert.ok(existsSync(file));
  unlinkSync(cache);renameSync(outside,cache);
  await pruneRuntimes(home);
  assert.ok(!existsSync(file));assert.ok(existsSync(unknown));
});

function staleHelper(home:string,revision:string){
  const dir=path.join(home,'run','hook-identity-'+revision),file=path.join(dir,'identity.exe'),stamp=file+'.sha256';
  mkdirSync(dir,{recursive:true});writeFileSync(file,'助手');writeFileSync(stamp,createHash('sha256').update('助手').digest('hex')+'\n');
  age(file);age(stamp);age(dir);return dir;
}

test('Windows 旧 MCP 和 Mod 不登记，助手失去引用后须再确认同机重启才回收',{skip:process.platform!=='win32'},async t=>{
  const home=temporary(t),runtime=path.join(home,'runtime','保留'),marker=path.join(runtime,'.nxbridge-runtime.json');
  mkdirSync(runtime,{recursive:true});writeFileSync(marker,'{}');
  const helper=(revision:string)=>staleHelper(home,revision);
  const current=helper(WINDOWS_IDENTITY_REVISION),pinned=helper('a'.repeat(16)),obsolete=helper('b'.repeat(16));
  const extra=helper('c'.repeat(16)),recent=helper('d'.repeat(16)),broken=helper('e'.repeat(16));
  const reused=helper('f'.repeat(16));
  writeFileSync(path.join(extra,'other'),'用户文件');age(extra);
  const now=new Date();utimesSync(path.join(recent,'identity.exe'),now,now);
  const invalid=path.join(broken,'identity.exe.sha256');writeFileSync(invalid,'无效');age(invalid);age(broken);
  let uptime=100;
  t.mock.method(os,'uptime',()=>uptime);syncBuiltinESMExports();
  try{
    await pruneRuntimeCaches(home,[runtime]);
    writeFileSync(marker,JSON.stringify({identityRevision:'a'.repeat(16)}));
    uptime=90;await pruneRuntimes(home);assert.ok(existsSync(obsolete),'缺少修订时不能开始计时');
    uptime+=864000;await pruneRuntimes(home);assert.ok(existsSync(obsolete),'同一启动中即使已过十天仍需保留助手');
    const old=path.join(home,'runtime','旧版');mkdirSync(old);
    writeFileSync(path.join(old,'.nxbridge-runtime.json'),JSON.stringify({owner:managedMarker(home),identityRevision:'f'.repeat(16)}));
    writeFileSync(path.join(old,'publish.json'),JSON.stringify({owner:'nxbridge-publish-v1',buildId:'旧版',version:'1',files:{}}));
    uptime=30;assert.deepEqual((await pruneRuntimes(home)).removed,[old]);
    assert.ok(!existsSync(obsolete));
    for(const root of [current,pinned,extra,recent,broken,reused])assert.ok(existsSync(path.join(root,'identity.exe')));
    uptime=10;await pruneRuntimes(home);assert.ok(!existsSync(reused),'重新使用的助手从最后一次失去引用开始计时');
  }finally{t.mock.restoreAll();syncBuiltinESMExports();}
});

test('助手删除中断后只继续清理已核验的校验文件，保留替换件和无记录的孤立文件',{skip:process.platform!=='win32'},async t=>{
  const home=temporary(t);mkdirSync(path.join(home,'runtime'));
  const [recover,changed,orphan]=['1','2','3'].map(n=>staleHelper(home,n.repeat(16))) as [string,string,string];
  const stamp=(root:string)=>path.join(root,'identity.exe.sha256');
  unlinkSync(path.join(orphan,'identity.exe'));age(orphan);
  let uptime=200,block=true,locked=false;
  const unlink=fs.unlinkSync,stat=fs.lstatSync;
  t.mock.method(os,'uptime',()=>uptime);
  t.mock.method(fs,'lstatSync',((...args:any[])=>{
    if(locked&&args[0]===stamp(recover))throw new Error('模拟独占未解除');
    return Reflect.apply(stat,fs,args);
  }) as typeof fs.lstatSync);
  t.mock.method(fs,'unlinkSync',(file:fs.PathLike)=>{
    if(block&&(file===stamp(recover)||file===stamp(changed)))throw new Error('模拟校验文件被占用');
    unlink(file);
  });syncBuiltinESMExports();
  try{
    await pruneRuntimes(home);uptime=10;await pruneRuntimes(home);
    assert.deepEqual(readdirSync(recover),['identity.exe.sha256']);
    block=false;writeFileSync(stamp(changed),'用户文件');age(stamp(changed));
    locked=true;await pruneRuntimes(home);locked=false;
    await pruneRuntimes(home);
    assert.ok(!existsSync(recover));assert.equal(fs.readFileSync(stamp(changed),'utf8'),'用户文件');assert.ok(existsSync(stamp(orphan)));
  }finally{t.mock.restoreAll();syncBuiltinESMExports();}
});

test('复用运行时时助手修订补写失败仍可完成准备，按候选实际报告的修订保护助手',{skip:process.platform!=='win32'},async t=>{
  const home=temporary(t),root=path.join(home,'runtime'),work=path.join(root,'准备'),revision='9'.repeat(16);
  mkdirSync(work,{recursive:true});
  for(const file of ['nxbridge.mjs','question-control.mjs','plugins/claude/bridge.cjs','plugins/codex/bridge.cjs','nxbridge-collaboration.md']){
    mkdirSync(path.dirname(path.join(work,file)),{recursive:true});
    writeFileSync(path.join(work,file),file==='nxbridge.mjs'?`console.log(JSON.stringify({windowsHelper:{revision:'${revision}'}}));`:'');
  }
  const files=fileHashes(work),dependencies={},version='0.1.2';
  const buildId=version+'-'+createHash('sha256').update(JSON.stringify({files,dependencies})).digest('hex').slice(0,12);
  const directory=path.join(root,buildId),marker=path.join(directory,'.nxbridge-runtime.json');
  renameSync(work,directory);
  writeFileSync(path.join(directory,'publish.json'),JSON.stringify({owner:'nxbridge-publish-v1',version,buildId,files,dependencies}));
  writeFileSync(marker,JSON.stringify({owner:managedMarker(home),identityRevision:'8'.repeat(16)}));
  const helper=staleHelper(home,revision),rename=fs.renameSync;
  let failed=false,uptime=20;
  t.mock.method(os,'uptime',()=>uptime);
  t.mock.method(fs,'renameSync',(from:fs.PathLike,to:fs.PathLike)=>{
    if(to===marker){failed=true;throw new Error('模拟无法写入标记');}
    rename(from,to);
  });syncBuiltinESMExports();
  try{
    await pruneRuntimeCaches(home,[directory]);
    const candidate=await stageRuntime(home,directory);
    assert.ok(failed);assert.ok(candidate.reused);assert.equal(candidate.identityRevision,revision);
    uptime=10;await pruneRuntimeCaches(home,[directory],new Set(),candidate.identityRevision);
    assert.ok(existsSync(helper));
    await pruneRuntimeCaches(home,[directory]);
    const staging=path.join(root,'.stage-并行更新');mkdirSync(staging);
    uptime=5;await pruneRuntimeCaches(home,[directory]);
    assert.ok(existsSync(helper),'候选快照形成后又有安装开始暂存时不执行删除');
  }finally{t.mock.restoreAll();syncBuiltinESMExports();}
});
