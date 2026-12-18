import test from 'node:test';
import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {promisify} from 'node:util';
import {requireRestartProcess,terminalOrigin} from '../hosts/user-origin.js';
import {ensureHome} from '../ipc/home.js';
import {listenBroker} from '../ipc/ipc.js';
import {CLI_PATH} from '../shared/package-location.js';
import {fixture,lifecycle} from './support/broker-fixture.js';
import {windowRequest} from './support/takeover-controller.js';
import {registration} from './support/registration.js';

test('重启命令只核实当前进程代次，输入重定向时仍可提交',async()=>{
  const identity=await terminalOrigin();
  assert.equal(identity.pid,process.pid);
  for(const tty of [false,true]){
    const origin={...identity,tty};
    await requireRestartProcess(origin);
    await assert.rejects(requireRestartProcess({...origin,procStart:'失效代次'}),{code:'process_identity_unknown'});
  }
});

test('命令行移除成员不要求终端，仍拒绝错误版本和无凭据的原生请求',async t=>{
  const {broker,store,c,x}=fixture(t);
  t.mock.method(broker,'pump',async()=>{});
  broker.enableRooms();
  const guest=store.register(registration('codex','guest'));
  const room=store.rooms.create([c.id,x.id,guest.id]);
  const target={room_id:room.id,revision:room.revision,peer_id:guest.id};
  await assert.rejects(broker.dispatch('room.leave',{...target,revision:room.revision+1}),{code:'room_membership_changed'});
  const actor={host:'codex',sessionId:x.sessionId!,callId:randomUUID()};
  await assert.rejects(broker.dispatch('room.leave',{...target,actor}),{code:'pairing_human_origin_required'});
  assert.equal(store.cooperationFor(guest.id)?.id,room.id);
  await ensureHome(broker.home);
  const server=await listenBroker(broker.home,async(method,params)=>{
    if(method==='ping')return{};
    if(method==='status')return{rooms:[room]};
    assert.equal(method,'room.leave');
    assert.deepEqual(params,target);
    return broker.dispatch(method,params);
  });
  try{
    await promisify(execFile)(process.execPath,[CLI_PATH,'room','leave','--room',room.id,'--member',guest.id],{
      env:{...process.env,NXBRIDGE_HOME:broker.home,CODEX_THREAD_ID:x.sessionId!},windowsHide:true,timeout:10000,
    });
  }finally{await server.close();}
  assert.equal(store.cooperationFor(guest.id),undefined);
  assert.equal(store.cooperationFor(c.id)?.id,room.id);
  assert.equal(store.cooperationFor(x.id)?.id,room.id);
});

test('命令行切换托管仍核对原目录和待处理审批',async t=>{
  const {broker,store,c,x}=fixture(t);
  store.pair(c.id,x.id);
  t.mock.method(broker,'pump',async()=>{});
  const target={peer_id:x.id};
  await assert.rejects(broker.dispatch('hosting.adopt',{...target,home:broker.home,cwd:broker.home}),{code:'cwd_mismatch'});
  store.updatePeer(x.id,{state:'needsHuman'});
  await assert.rejects(broker.dispatch('hosting.release',target),{code:'pending_approval'});
  store.updatePeer(x.id,{state:'ready'});
  const released=await broker.dispatch('hosting.release',target) as {status:string};
  assert.equal(released.status,'paired');
  assert.equal(store.pairFor(x.id)?.claude,c.id);
});

test('命令行释放 Gemini 需要新开原生窗口时仍检查终端输入能力',async t=>{
  const {broker,store,c}=fixture(t,{agyRooms:true});
  const {id}=store.placeholder('agy',broker.home);
  store.updatePeer(id,{sessionId:randomUUID(),owner:'nxbridge',state:'ready'});
  store.rooms.create([c.id,id]);
  await assert.rejects(broker.dispatch('hosting.release',{host:'agy',peer_id:id,agy_gate:true,window_gate:true,
    terminal_origin:{pid:process.pid,procStart:'test',tty:false}}),{code:'user_terminal_required'});
  assert.equal(store.peer(id).owner,'nxbridge');
});

test('命令行回收后台仍核验当前事件、证据版本和原因',async t=>{
  const {broker,store,c,x}=fixture(t);
  store.pair(c.id,x.id);store.updatePeer(x.id,{owner:'nxbridge'});
  const target={peer_id:x.id,recycle:true};
  await assert.rejects(broker.dispatch('codex.recover',target),{code:'invalid_arguments'});
  await assert.rejects(broker.dispatch('codex.recover',{...target,incident_id:randomUUID(),evidence_revision:'旧证据',reason:'用户要求回收'}),
    {code:'incident_changed'});
});

test('主动打开离线成员只使用已核验的窗口控制进程，不依赖终端来源',async t=>{
  const {broker,store,c,x}=fixture(t);
  store.pair(c.id,x.id);store.updatePeer(x.id,{state:'offline'});
  const request_id=randomUUID(),params={host:'codex',peer_id:x.id,request_id,...await windowRequest()};
  const grants=t.mock.method(broker.managedRecovery,'authorize',()=>undefined);
  const preparing=t.mock.method(lifecycle(broker),'prepare',async()=>{throw Error('已进入恢复准备');});
  await assert.rejects(broker.dispatch('open',{...params,controller:{...params.controller,procStart:'错误代次'}}),{code:'process_identity_unknown'});
  assert.equal(grants.mock.callCount(),0);assert.equal(preparing.mock.callCount(),0);
  await assert.rejects(broker.dispatch('open',params),/已进入恢复准备/);
  assert.deepEqual(grants.mock.calls.map(row=>row.arguments),[[x.id,request_id]]);
});
