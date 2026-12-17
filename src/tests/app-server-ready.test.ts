import test from 'node:test';
import assert from 'node:assert/strict';
import {ChildProcess} from 'node:child_process';
import {waitForAppServer} from './support/app-server-ready.js';

test('隔离服务冷启动先拒绝连接，握手成功后移除退出监听和超时取消',async t=>{
  const child=new ChildProcess();
  let attempts=0;
  const signal=await waitForAppServer(child,async signal=>{
    if(++attempts===1)throw Error('正在启动');
    return signal;
  },()=>assert.fail('成功时不应读取诊断'));
  assert.equal(attempts,2);
  assert.equal(child.listenerCount('exit'),0);
  child.emit('exit',0,null);
  assert.equal(signal.aborted,false);
  t.mock.timers.enable({apis:['setTimeout']});
  const pending=waitForAppServer(child,signal=>new Promise((_,reject)=>{
    signal.addEventListener('abort',()=>reject(Error('握手中止')));
  }),()=>'启动记录');
  t.mock.timers.tick(30_000);
  await assert.rejects(pending,/等待 30 秒超时.*握手中止.*启动记录/);
  assert.equal(child.listenerCount('exit'),0);
});

test('隔离服务在握手前或握手中退出立即报告退出原因和最后一次失败',async()=>{
  const child=new ChildProcess();
  const pending=waitForAppServer(child,signal=>new Promise((_,reject)=>{
    signal.addEventListener('abort',()=>reject(Error('连接断开')));
  }));
  Object.assign(child,{signalCode:'SIGTERM'});
  child.emit('exit',null,'SIGTERM');
  await assert.rejects(pending,/提前退出.*SIGTERM.*连接断开/);
  Object.assign(child,{signalCode:null,exitCode:7});
  let calls=0;
  await assert.rejects(waitForAppServer(child,async()=>++calls),/提前退出.*7/);
  assert.equal(calls,0);
});
