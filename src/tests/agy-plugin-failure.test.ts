import assert from 'node:assert/strict';
import {cpSync,mkdirSync,rmSync,writeFileSync} from 'node:fs';
import path from 'node:path';
import test,{type TestContext} from 'node:test';
import {agyDirectoryBusy,installAgyPlugin,type AgyPluginControl} from '../install/agy-plugin.js';
import {stageAgyPlugin} from '../install/agy-plugin-files.js';
import {AgyPluginTicket,deferAgyPlugin,type AgySyncState} from '../install/agy-plugin-ticket.js';
import {BridgeError} from '../shared/errors.js';
import {atomicJson,readJson} from '../shared/files.js';
import {temporary} from './support/temporary.js';


function fixture(t:TestContext,listed:boolean,write?:(staging:string,directory:string)=>void){
  const home=temporary(t),directory=path.join(home,'target'),file=path.join(home,'setup-state.json');
  const runtime=path.join(home,'runtime'),source=path.join(runtime,'plugins','agy');
  mkdirSync(source,{recursive:true});
  for(const name of ['plugin.json','hooks.json','mcp_config.json','bridge.cjs'])writeFileSync(path.join(source,name),'{}');
  if(listed){
    stageAgyPlugin(directory,home,runtime);
    writeFileSync(path.join(directory,'bridge.cjs'),'旧版本');
  }
  const state:AgySyncState={};
  deferAgyPlugin(state,directory,'build',listed);atomicJson(file,state);
  const ticket=new AgyPluginTicket(home,state,()=>true);
  const pending=()=>readJson<AgySyncState>(file).agySync!;
  let calls=0;
  const control:AgyPluginControl={directory,version:'隔离',busy:async()=>false,run:async(args,guard)=>{
    if(args[0]==='list')return JSON.stringify(listed?[{name:'nxbridge',enabled:true,path:directory}]:[]);
    guard?.();assert.equal(args[0],'install');assert.equal(pending().attempted,true);
    calls++;write?.(args[1]!,directory);return '';
  }};
  const install=()=>installAgyPlugin(control,home,runtime,ticket);
  return{home,directory,ticket,pending,control,install,calls:()=>calls};
}

const secret='原生私密内容';
const failure=(fields:object)=>Object.assign(Error(secret),fields);

test('探测异常不冒充共享冲突，写前标记前后失败均不调用安装命令',async t=>{
  for(const afterMark of [false,true]){
    const f=fixture(t,false);
    f.control.busy=async()=>{
      if(afterMark&&!f.pending().attempted)return false;
      if(afterMark)throw failure({code:'EACCES',syscall:'spawn helper'});
      throw new BridgeError('agy_plugin_unverified',secret);
    };
    if(!afterMark)await assert.rejects(agyDirectoryBusy(f.home,f.directory,f.control.busy),error=>
      error instanceof BridgeError&&error.code==='agy_plugin_probe_failed'&&!error.message.includes(secret));
    const result=await f.install(),pending=f.pending();
    assert.ok(result.mode==='deferred'&&result.reason==='retry');
    assert.equal(f.calls(),0);assert.equal(pending.attempted,undefined);
    assert.equal(pending.failures,1);assert.equal(pending.failure,'probe');
    assert.doesNotMatch(JSON.stringify({pending,result}),/原生私密内容/);
  }
});

test('明确的共享冲突才等待释放，不消耗重试次数',async t=>{
  for(const error of [
    {code:'EBUSY',syscall:'rename'},
    {code:'UNKNOWN',nativeCode:32,syscall:'rename'},
    {code:'UNKNOWN',nativeCode:33,syscall:'rename'},
    {code:1,stderr:'moving the installed plugin: The process cannot access the file because it is being used by another process.'},
  ]){
    const f=fixture(t,true,()=>{throw failure(error);});
    const result=await f.install();
    assert.ok(result.mode==='deferred'&&result.reason==='busy');
    assert.equal(f.pending().attempted,undefined);assert.equal(f.pending().failures,undefined);
  }
});

test('移动旧目录的权限错误和普通命令退出码消耗安装次数，不能无限等待文件解锁',async t=>{
  for(const [listed,error] of [
    [true,{code:'EACCES',syscall:'rename'}],[false,{code:'EPERM',syscall:'rename'}],
    [true,{code:1,stderr:'unrelated sharing violation\nmoving the installed plugin: permission denied'}],
    [true,{code:1,stderr:'moving the installed plugin: invalid cross-device link'}],
    [true,{code:32}],[true,{code:33}],[false,{code:'ENOENT',syscall:'spawn agy'}],
  ] as const){
    const f=fixture(t,listed,()=>{throw failure(error);});
    const result=await f.install(),pending=f.pending();
    assert.ok(result.mode==='deferred'&&result.reason==='retry');
    assert.equal(pending.failures,1);assert.equal(pending.failure,'cli');assert.equal(pending.attempted,undefined);
    assert.doesNotMatch(JSON.stringify({pending,result}),/原生私密内容/);
  }
});

test('控制容器包装的启动前权限拒绝仍可识别，撤回未发出的写前标记',async t=>{
  const f=fixture(t,false),run=f.control.run;
  f.control.run=async(args,guard)=>{
    if(args[0]!=='install')return run(args,guard);
    t.mock.method(f.ticket,'check',()=>{throw new BridgeError('agy_plugin_access_denied',secret);});
    try{guard!();}catch(ownershipError){throw failure({ownershipError});}
    assert.fail('权限拒绝后不可启动安装');
  };
  const result=await f.install(),pending=f.pending();
  assert.ok(result.mode==='deferred'&&result.reason==='denied');
  assert.equal(pending.denied,true);assert.equal(pending.attempted,undefined);assert.equal(pending.failures,undefined);
});

test('命令超时与已登记的旧文件未更新分别计数，原生输出不进入票据',async t=>{
  for(const kind of ['timeout','incomplete'] as const){
    const f=fixture(t,true,()=>{
      if(kind==='timeout')throw failure({code:'ETIMEDOUT',killed:true,signal:'SIGKILL',stderr:'moving the installed plugin: sharing violation'});
    });
    const result=await f.install(),pending=f.pending();
    assert.ok(result.mode==='deferred'&&result.reason==='retry');
    assert.equal(pending.failure,kind);assert.equal(pending.failures,1);assert.equal(pending.attempted,undefined);
    assert.doesNotMatch(JSON.stringify({pending,result}),/原生私密内容|sharing violation/);
  }
});

test('首次写入后超时保留未决标记，用户移除文件后不能自动重装',async t=>{
  const f=fixture(t,false,(staging,directory)=>{
    cpSync(staging,directory,{recursive:true});throw failure({code:'ETIMEDOUT',killed:true});
  });
  await assert.rejects(f.install(),{code:'ETIMEDOUT'});
  assert.equal(f.pending().attempted,true);assert.equal(f.pending().failures,undefined);
  rmSync(f.directory,{recursive:true});
  const result=await f.install();
  assert.ok(result.mode==='deferred'&&result.reason==='checkPlugin');
  assert.equal(f.calls(),1);
});
