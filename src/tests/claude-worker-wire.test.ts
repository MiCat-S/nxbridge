import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {childCall,claudeChildFile,type ClaudeChildRecord} from '../hosts/claude/claude-child.js';
import {ClaudeAdapter} from '../hosts/claude/adapter.js';
import {Store} from '../storage/store.js';
import {DEFAULT_CONFIG} from '../config/defaults.js';
import {BridgeError} from '../shared/errors.js';
import {atomicJson} from '../shared/files.js';
import {listenBroker} from '../ipc/ipc.js';
import {registration} from './support/registration.js';
import {ensureHome} from '../ipc/home.js';
import {ipcToken} from '../ipc/token.js';
import {currentLinuxBootId} from '../process/owned-processes.js';
import {lineSplitter} from '../shared/line-splitter.js';
import {temporary} from './support/temporary.js';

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
