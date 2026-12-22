import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { writeFileSync, mkdirSync, realpathSync, statSync } from 'node:fs';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { temporary } from './support/temporary.js';
import { resolveNodeRuntime, supportedNode, encodedNodeDiscovery } from '../install/node-runtime.js';
import { installShim, planShim } from '../install/installation.js';
import {sameDirectory} from '../shared/files.js';
import {windowsPowerShell,windowsTool} from '../shared/windows-tools.js';
import { wrapperBlock } from '../hosts/shell.js';
import { persistentEnvironment } from '../process/environment.js';

const execute=promisify(execFile);
test('Node 记录失效后从持久基线选择兼容版本，拒绝无兼容版本的环境',t=>{
  const directory=temporary(t),missing=path.join(directory,'missing-node.exe');
  assert.equal(resolveNodeRuntime(process.execPath,{PATH:''}),process.execPath);
  assert.ok(sameDirectory(resolveNodeRuntime(missing,{PATH:path.dirname(process.execPath)}),process.execPath));
  assert.throws(()=>resolveNodeRuntime(missing,{PATH:''}),{code:'node_missing'});
  for(const version of ['v24.14.0','25.0.0','v26.1.0','v27.0.0','30.1.0'])assert.equal(supportedNode(version),true);
  for(const version of ['v23.9.0','v2.7.0','nonsense'])assert.equal(supportedNode(version),false);
});

test('稳定入口在旧 Node 被移除后复用当前兼容 Node，完整保留 argv 与退出码',async t=>{
  const directory=temporary(t),entry=path.join(directory,'entry.cjs');writeFileSync(entry,'console.log(JSON.stringify(process.argv.slice(2)));process.exitCode=23;','utf8');
  installShim(planShim(directory,{directories:[],pathValue:'',entry,node:path.join(directory,'old-node.exe')}));
  await assert.rejects(execute(process.execPath,[path.join(directory,'bin','nxbridge.cjs'),'中文 参数','',"a\"b"],{windowsHide:true}),error=>{const value=error as {code?:number;stdout?:string};assert.equal(value.code,23);assert.deepEqual(JSON.parse(value.stdout!),['中文 参数','',"a\"b"]);return true;});
});

test('Windows 持久 PATH 回退不使用受污染的调用方 PATH，包装器与命令仍可启动', {skip:process.platform!=='win32'},async t=>{
  const directory=temporary(t),missing=path.join(directory,'old-node.exe'),entry=path.join(directory,'entry.cjs'),bin=path.join(directory,'bin');mkdirSync(bin);
  try{resolveNodeRuntime(missing,persistentEnvironment());}
  catch(error){if((error as {code?:string}).code==='node_missing'){t.skip('运行环境的持久 PATH 没有 Node.js 24 或更高版本，无法执行持久安装回退验收');return;}throw error;}
  writeFileSync(entry,"console.log(JSON.stringify(process.argv.slice(2)));",'utf8');
  const env={...process.env,PATH:directory};
  const discovered=(await execute(windowsPowerShell(),['-NoLogo','-NoProfile','-NonInteractive','-EncodedCommand',encodedNodeDiscovery()],{env,windowsHide:true})).stdout.trim();
  assert.equal(path.basename(discovered).toLowerCase(),'node.exe');assert.notEqual(path.dirname(discovered),directory);
  const block=wrapperBlock('powershell',missing,entry),script=`[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false);${block}\ncodex '中文 参数' '';exit $LASTEXITCODE`;
  const result=await execute(windowsPowerShell(),['-NoLogo','-NoProfile','-NonInteractive','-EncodedCommand',Buffer.from(script,'utf16le').toString('base64')],{env,windowsHide:true});
  const [mode,encoded]=JSON.parse(result.stdout.trim());assert.equal(mode,'shell-codex');assert.deepEqual(JSON.parse(Buffer.from(encoded,'base64').toString()),['中文 参数','']);
  installShim(planShim(directory,{directories:[bin],pathValue:bin,entry,node:missing}));
  const command=path.join(bin,'nxbridge.cmd');
  const shim=await execute(windowsTool('cmd.exe'),['/d','/s','/c',`""${command}" "two words" tail"`],{env,windowsHide:true,windowsVerbatimArguments:true});assert.deepEqual(JSON.parse(shim.stdout.trim()),['two words','tail']);
});

for(const pinned of [true,false])
test('Windows Git Bash 按名启动无扩展名入口并保留参数、标准输入和退出码，'+(pinned?'固定 Node':'持久 PATH 回退'),{skip:process.platform!=='win32'},async t=>{
  const base=process.env.ProgramFiles;
  if(!base||!/^[a-z]:[\\/]/i.test(base)){t.skip('没有本机 ProgramFiles 目录');return;}
  const bash=path.join(base,'Git','bin','bash.exe');
  if(!statSync(bash,{throwIfNoEntry:false})?.isFile()||path.relative(bash,realpathSync.native(bash))!==''){
    t.skip('未在 ProgramFiles/Git/bin 找到本机 Git Bash');return;
  }
  const root=temporary(t),home=path.join(root,"私有 O'Neil"),bin=path.join(root,'bin'),entry=path.join(root,'隔离 入口.mjs');
  const node=pinned?process.execPath:path.join(root,'已移除的 Node.exe');
  if(!pinned){
    try{resolveNodeRuntime(node,persistentEnvironment());}
    catch(error){if((error as {code?:string}).code==='node_missing'){t.skip('持久 PATH 中没有兼容的 Node.js');return;}throw error;}
  }
  writeFileSync(entry,"import {readFileSync} from 'node:fs';console.log(JSON.stringify({args:process.argv.slice(2),input:readFileSync(0,'utf8')}));process.exitCode=23;",'utf8');
  installShim(planShim(home,{directories:[bin],pathValue:bin,entry,node}));

  writeFileSync(path.join(root,'probe.sh'),'export PATH="$PWD/bin"\n[ "$(command -v nxbridge)" = "$PWD/bin/nxbridge" ] || exit 90\nset -- "$ARG_TEXT" "" "$ARG_QUOTE" "$ARG_META"\nexec nxbridge "$@"\n','utf8');
  const args=['中文 参数','',"a'b",'x"$&*'],input='中文 标准输入\n';
  const env={SystemRoot:process.env.SystemRoot,HOME:root,USERPROFILE:root,TEMP:root,TMP:root,PATH:bin,LANG:'C.UTF-8',
    ARG_TEXT:args[0],ARG_QUOTE:args[2],ARG_META:args[3]};
  const running=execute(bash,['--noprofile','--norc','./probe.sh'],{cwd:root,env,windowsHide:true,timeout:10000});
  running.child.stdin?.end(input,'utf8');
  await assert.rejects(running,error=>{
    const result=error as Error&{code:number;stdout:string;stderr:string};
    assert.equal(result.code,23,result.stderr);assert.deepEqual(JSON.parse(result.stdout),{args,input});return true;
  });
});
