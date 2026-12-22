import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {childCall,claudeChildFile,type ClaudeChildRecord} from '../hosts/claude/claude-child.js';
import {ClaudeAdapter} from '../hosts/claude/adapter.js';
import {Store} from '../storage/store.js';
import {DEFAULT_CONFIG} from '../config/defaults.js';
import {BridgeError,DeliveryError} from '../shared/errors.js';
import {atomicJson} from '../shared/files.js';
import {listenBroker} from '../ipc/ipc.js';
import {ipcAddress} from '../shared/local-paths.js';
import {registration} from './support/registration.js';
import {ensureHome} from '../ipc/home.js';
import {ipcToken} from '../ipc/token.js';
import {currentLinuxBootId} from '../process/owned-processes.js';
import {lineSplitter} from '../shared/line-splitter.js';
import {temporary} from './support/temporary.js';

test('Claude 设置只在实际提交后占用交接，换代和封存均阻止旧连接写出',async t=>{
  const home=temporary(t);await ensureHome(home);
  const store=new Store(':memory:'),adapter=new ClaudeAdapter(DEFAULT_CONFIG,home);
  const registered=store.register(registration('claude',randomUUID())),peer=store.updatePeer(registered.id,{owner:'nxbridge'});
  const child={version:1,peerId:peer.id,sessionId:peer.sessionId!,cwd:home,address:ipcAddress(home),
    phase:'active',hasSession:true,launchId:randomUUID(),updatedAt:Date.now()} satisfies ClaudeChildRecord;
  const filename=claudeChildFile(home,peer.id),requests:unknown[]=[];
  atomicJson(filename,child);
  let received!:()=>void,release!:()=>void;
  const submitted=new Promise<void>(resolve=>{received=resolve;}),ack=new Promise<void>(resolve=>{release=resolve;});
  const server=await listenBroker(home,async(method,params,socket)=>{
    requests.push({method,params});
    if((params as {model:string}).model==='lost'){socket.destroy();return;}
    received();await ack;return params;
  });
  const set=(model:string)=>adapter.setProfile(peer,store.endpoint(peer.id)!,{model},()=>{});
  try{
    const replaced=set('replaced');
    atomicJson(filename,{...child,launchId:randomUUID()});
    await assert.rejects(replaced,{code:'session_changed',uncertain:false,phase:'prepare'});
    assert.equal(adapter.handoffPending,false);
    const pending=set('selected');
    assert.equal(adapter.handoffPending,false);
    await Promise.race([submitted,pending]);
    assert.equal(adapter.handoffPending,true);
    release();assert.deepEqual(await pending,{model:'selected'});
    assert.equal(adapter.handoffPending,false);
    await assert.rejects(set('lost'),{code:'disconnected',uncertain:true,phase:'enqueue'});
    assert.equal(adapter.handoffPending,false);
    const late=set('late');
    adapter.sealForHandoff();
    await assert.rejects(late,{code:'handoff_sealed',uncertain:false,phase:'prepare'});
    assert.deepEqual(requests,[{method:'profile',params:{model:'selected'}},{method:'profile',params:{model:'lost'}}]);
    assert.equal(adapter.handoffPending,false);
  }finally{release();await server.close();adapter.close();store.close();}
});

test('同一会话和控制地址更换 Claude worker 后，旧写入的成功、拒绝和只读结果都失效',async t=>{
  const home=temporary(t);await ensureHome(home);
  const store=new Store(':memory:'),adapter=new ClaudeAdapter(DEFAULT_CONFIG,home);
  const peer=store.updatePeer(store.register(registration('claude',randomUUID())).id,{owner:'nxbridge'});
  const filename=claudeChildFile(home,peer.id),address=ipcAddress(home),launchId=randomUUID();
  let generation=0;
  const replace=()=>atomicJson(filename,{
    version:1,peerId:peer.id,sessionId:peer.sessionId!,cwd:home,address,phase:'active',hasSession:true,launchId,
    worker:{pid:process.pid,parentPid:process.ppid,startedAt:String(++generation),name:'worker'},updatedAt:Date.now(),
  } satisfies ClaudeChildRecord);
  replace();
  const server=await listenBroker(home,async(method,params)=>{
    replace();
    if(method==='profile'&&(params as {model:string}).model==='busy')
      throw Object.assign(new DeliveryError('session_busy','还没有写入原生设置'),{phase:'prepare'});
    if(method==='profile'&&(params as {model:string}).model==='reject')throw new BridgeError('claude_control_rejected','旧进程拒绝设置');
    return {model:'old'};
  });
  t.after(async()=>{await server.close();adapter.close();store.close();});
  for(const model of ['accept','reject'])
    await assert.rejects(adapter.setProfile(peer,store.endpoint(peer.id)!,{model},()=>{}),
      {code:'session_changed',uncertain:true,phase:'enqueue'});
  await assert.rejects(adapter.setProfile(peer,store.endpoint(peer.id)!,{model:'busy'},()=>{}),
    {code:'session_busy',uncertain:false,phase:'prepare'});
  await assert.rejects(adapter.readProfile(peer),{code:'session_changed'});
  assert.equal(generation,5);
});

for(const code of ['profile_verification_failed','claude_control_rejected'] as const)test('兼容旧 worker 的配置比较错误，原生明确拒绝仍沿用：'+code,{skip:process.platform!=='linux'},async t=>{
  const home=temporary(t);await ensureHome(home);const store=new Store(':memory:'),adapter=new ClaudeAdapter(DEFAULT_CONFIG,home);
  const registered=store.register(registration('claude',randomUUID())),peer=store.updatePeer(registered.id,{owner:'nxbridge'}),address=path.join(home,'run','profile.sock');
  atomicJson(claudeChildFile(home,peer.id),{version:1,peerId:peer.id,sessionId:peer.sessionId,cwd:peer.cwd,address,phase:'active',hasSession:true,updatedAt:Date.now()});
  const server=await listenBroker(home,async()=>{throw new BridgeError(code,'旧宿主回读结果');},address);
  t.after(async()=>{await server.close();adapter.close();store.close();});
  if(code==='profile_verification_failed')assert.deepEqual(await adapter.readProfile(peer),{});
  else await assert.rejects(adapter.readProfile(peer),{code});
});

test('现有托管 Claude 控制地址直接共用原协议，无需升级或第二份凭据',{skip:process.platform!=='linux'},async t=>{
  const home=temporary(t);await ensureHome(home);const token=ipcToken(home),address=path.join(home,'run','worker.sock'),methods:string[]=[],sockets=new Set<net.Socket>();
  const server=net.createServer(socket=>{
    sockets.add(socket);socket.on('close',()=>sockets.delete(socket));socket.on('error',()=>{});socket.setEncoding('utf8');
    socket.on('data',lineSplitter(8192,{line:line=>{
      const request=JSON.parse(line);assert.equal(request.token,token);methods.push(request.method);
      socket.end(JSON.stringify({jsonrpc:'2.0',id:request.id,result:{method:request.method}})+'\n');
    },overflow:()=>socket.destroy()}));
  });
  await new Promise<void>(resolve=>server.listen(address,resolve));
  t.after(async()=>{for(const socket of sockets)socket.destroy();await new Promise<void>(resolve=>server.close(()=>resolve()));});
  const record:ClaudeChildRecord={version:1,bootId:currentLinuxBootId(),peerId:'existing-worker',sessionId:randomUUID(),cwd:home,address,phase:'active',hasSession:true,updatedAt:Date.now()};
  const expected=['status','profile.get','interrupt','stop'] as const;
  for(const method of expected)assert.deepEqual(await childCall(home,record,method),{method});
  assert.deepEqual(methods,expected);
});
