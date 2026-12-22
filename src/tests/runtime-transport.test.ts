import assert from 'node:assert/strict';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import path from 'node:path';
import test,{type TestContext} from 'node:test';
import { WebSocketServer } from 'ws';
import { Broker,type Adapters } from '../broker/coordinator.js';
import { RuntimeIncidents } from '../broker/health/runtime-incidents.js';
import { RoomRuntime } from '../broker/rooms/runtime.js';
import { DEFAULT_CONFIG } from '../config/defaults.js';
import { CodexAdapter } from '../hosts/codex/adapter.js';
import { daemonRegistration } from '../hosts/codex/codex-daemon.js';
import { createRuntimeToken,managedRuntimeToken,saveManagedRuntime } from '../hosts/managed-runtimes.js';
import { managedMarker } from '../install/installation.js';
import { normalizedHome } from '../integration/hooks/session-bindings.js';
import { RpcClient,type RpcMessage } from '../ipc/rpc.js';
import { processIdentity } from '../process/process.js';
import { DeliveryError } from '../shared/errors.js';
import { Store } from '../storage/store.js';
import { fixture } from './support/broker-fixture.js';
import { FakeAdapter } from './support/fake-adapter.js';
import { codexInitializeResult,registration } from './support/registration.js';
import { temporaryDirectory } from './support/temporary.js';

function setup(t:TestContext,address:string,script?:string){
  const temp=temporaryDirectory(),home=temp.directory;
  const config={...DEFAULT_CONFIG,codexHome:home,codexEndpoint:address,codexBinary:process.execPath,implicit:'never' as const};
  if(script){config.codexBinary=path.join(home,'proxy.mjs');writeFileSync(config.codexBinary,script,'utf8');}
  const store=new Store(':memory:'),codex=new CodexAdapter(config,home);
  const broker=new Broker(store,config,{codex,claude:new FakeAdapter()} as unknown as Adapters,home);
  t.after(async()=>{await broker.stop();store.close();await temp.cleanup();});
  const x=store.register(registration('codex','x',{state:'ready',endpoint:{mode:'app-server',epoch:'x',address,pid:null,procStart:null}}));
  const c=store.register(registration('claude','c',{state:'ready'}));
  return{store,broker,home,codex,x,c,health:broker['runtimeHealth'],incidents:broker.incidents};
}

async function appServer(t:TestContext){
  const server=new WebSocketServer({host:'127.0.0.1',port:0});
  await once(server,'listening');
  t.after(async()=>{for(const client of server.clients)client.terminate();await new Promise<void>(resolve=>server.close(()=>resolve()));});
  const port=(server.address() as {port:number}).port;
  const calls:RpcMessage[]=[],headers:(string|undefined)[]=[];
  const responses={read:(_request:RpcMessage):unknown=>({data:['x']})};
  server.on('connection',(client,request)=>{
    headers.push(request.headers.authorization);
    client.on('message',data=>{
      const message=JSON.parse(data.toString());calls.push(message);
      if(message.id===undefined)return;
      const result=message.method==='initialize'?codexInitializeResult:responses.read(message);
      if(result!==undefined)client.send(JSON.stringify({id:message.id,result}));
    });
  });
  return{server,port,address:'ws://127.0.0.1:'+port,calls,headers,responses};
}

test('房间无流量且原池为空，只为传输故障建立只读连接并确认同一加载线程',async t=>{
  const ws=await appServer(t),{store,health,codex,x,c,incidents}=setup(t,ws.address);
  store.rooms.create([x.id,c.id]);
  codex['tokens'].set(ws.address,'test-token');
  const endpoint=store.endpoint(x.id)!;
  await health.checkRuntimeIncidents();assert.equal(ws.headers.length,0);
  await health.probeRuntime(x,true);assert.equal(ws.calls.length,0,'普通探测只握手');
  incidents.failed(x,endpoint,new DeliveryError('authentication_failed','认证失败'));
  await health.checkRuntimeIncidents();assert.equal(ws.calls.length,0);
  incidents.failed(x,endpoint,new DeliveryError('timeout','暂时中断'));
  ws.responses.read=()=>({data:['other']});
  await health.probeRuntime(x,true);
  assert.equal(incidents.current(x,endpoint)?.state,'observing');
  ws.responses.read=message=>message.params.cursor?{data:[{id:'x'}],nextCursor:'unneeded'}:{data:['other'],nextCursor:'next'};
  await health.probeRuntime(x,true);
  assert.equal(ws.headers.length,3,'强制重测只按普通方式核验连接，不在限频内追加加载读取');
  const now=Date.now()+5000;t.mock.method(Date,'now',()=>now);
  await health.checkDeliveryHealth();
  assert.equal(incidents.current(x,endpoint)?.state,'recovering');
  assert.equal(store.setting('functionalDelivery:'+x.id),undefined);
  assert.equal(codex.rpcMetrics().connections,0);
  assert.deepEqual(ws.calls.map(call=>call.method),['initialize','initialized','thread/loaded/list','initialize','initialized','thread/loaded/list','thread/loaded/list']);
  assert.ok(ws.calls.filter(call=>call.method==='initialize').every(call=>call.params.clientInfo.name==='codex-backend'));
  assert.ok(ws.headers.every(header=>header==='Bearer test-token'));
  assert.doesNotMatch(JSON.stringify(incidents.current(x,endpoint)),/test-token|other/);
});

test('重启后自有回环端点以原代次凭证恢复空闲事故，临时连接不取得订阅',async t=>{
  const ws=await appServer(t),temp=temporaryDirectory(),home=temp.directory,db=path.join(home,'test.db');
  const native=await processIdentity(process.pid),old=new Store(db),runtimeId=randomUUID();
  const x=old.register(registration('codex','x',{state:'ready',endpoint:{mode:'app-server',address:ws.address,epoch:'first',
    runtimeId,pid:native.pid,procStart:native.startedAt}})),c=old.register(registration('claude','c'));
  old.pair(c.id,x.id);
  const peer=old.updatePeer(x.id,{owner:'nxbridge'}),endpoint=old.endpoint(peer.id)!;
  const saved={id:runtimeId,peerId:peer.id,sessionId:'x',owner:managedMarker(home),kind:'owned' as const,state:'ready' as const,
    endpoint:ws.address,pid:native.pid,procStart:native.startedAt,authenticatedLoopback:true,dedicated:true,createdAt:Date.now()};
  saveManagedRuntime(home,saved);createRuntimeToken(home,saved);
  new RuntimeIncidents(old).failed(peer,endpoint,new DeliveryError('timeout','暂时中断'));old.close();
  const store=new Store(db),codex=new CodexAdapter(DEFAULT_CONFIG,home);
  const broker=new Broker(store,DEFAULT_CONFIG,{codex,claude:new FakeAdapter()} as unknown as Adapters,home);
  t.after(async()=>{await broker.stop();store.close();await temp.cleanup();});
  await broker['runtimeHealth'].checkRuntimeIncidents();
  assert.equal(broker.incidents.current(peer,endpoint)?.state,'recovering');
  assert.equal(codex.hasSubscription(peer,endpoint),false);
  assert.equal(ws.headers.length,1);
  assert.ok(ws.headers[0]==='Bearer '+managedRuntimeToken(home,ws.address));
});

test('握手期间改换所有者或分页期间新增失败，终止旧核验且不再续页',async t=>{
  const ws=await appServer(t),{store,health,x,c,incidents}=setup(t,ws.address);
  store.pair(c.id,x.id);
  const endpoint=store.endpoint(x.id)!,fail=()=>incidents.failed(x,endpoint,new DeliveryError('timeout','暂时中断'));
  fail();
  ws.server.once('connection',()=>store.updatePeer(x.id,{owner:'nxbridge'}));
  await health.probeRuntime(x,true);
  assert.equal(ws.calls.some(call=>call.method==='thread/loaded/list'),false);
  assert.equal(incidents.current(x,endpoint)?.state,'observing');
  const owned=store.peer(x.id);
  const now=Date.now()+5000;t.mock.method(Date,'now',()=>now);
  ws.responses.read=()=>{incidents.failed(owned,endpoint,new DeliveryError('timeout','再次中断'));return{data:['other'],nextCursor:'next'};};
  await health.probeRuntime(owned,true);
  assert.equal(ws.calls.filter(call=>call.method==='thread/loaded/list').length,1);
  assert.equal(incidents.current(owned,endpoint)?.attempts,2);
  assert.equal(incidents.current(owned,endpoint)?.state,'observing');
});

test('只读初始化未返回时限时断开，不向投递池登记临时连接',async t=>{
  const server=new WebSocketServer({host:'127.0.0.1',port:0});await once(server,'listening');
  t.after(async()=>{for(const client of server.clients)client.terminate();await new Promise<void>(resolve=>server.close(()=>resolve()));});
  const {store,health,codex,x,c,incidents}=setup(t,'ws://127.0.0.1:'+(server.address() as {port:number}).port);
  store.rooms.create([x.id,c.id]);
  const endpoint=store.endpoint(x.id)!;
  incidents.failed(x,endpoint,new DeliveryError('timeout','暂时中断'));
  const closed=once(server,'connection').then(([client])=>once(client,'close',{signal:AbortSignal.timeout(5000)}));
  await Promise.all([health.checkRuntimeIncidents(),closed]);
  assert.equal(incidents.current(x,endpoint)?.state,'observing');
  assert.equal(codex.rpcMetrics().connections,0);
});

test('自管连接失去租约后只查加载编号，不恢复写权限或清除控制请求故障',async t=>{
  const address='ws://127.0.0.1:30731',{store,health,codex,x,c,incidents}=setup(t,address);
  store.pair(c.id,x.id);
  const peer=store.updatePeer(x.id,{owner:'nxbridge'}),endpoint=store.endpoint(x.id)!;
  const calls:string[]=[];
  const rpc=new RpcClient(message=>{
    calls.push(message.method!);
    rpc.receive({id:message.id,result:{data:['x']}});
  },()=>{});
  codex['clients'].set(address,rpc);
  health.recordRuntimeProbeFailure(peer,endpoint);
  await health.probeRuntime(peer,true);assert.deepEqual(calls,[]);
  incidents.failed(peer,endpoint,new DeliveryError('disconnected','连接已断开'));
  await health.probeRuntime(peer,true);
  assert.deepEqual(calls,['thread/loaded/list']);
  assert.equal(incidents.current(peer,endpoint)?.state,'recovering');
  assert.equal(health.runtimeProbeFailed(peer,endpoint),true);
  assert.equal(codex.hasSubscription(peer,endpoint),false);assert.equal(rpc.closed,false);
});

test('Windows 专用 Unix 入口通过受监督的 proxy 只读核验后回收',{skip:process.platform!=='win32'},async t=>{
  const ws=await appServer(t);
  const script=`import net from 'node:net';const socket=net.createConnection(${ws.port},'127.0.0.1');process.stdin.pipe(socket);socket.pipe(process.stdout);socket.on('close',()=>process.exit(0));`;
  const {store,x,c,incidents,health,codex}=setup(t,'unix://fixture',script);
  store.rooms.create([x.id,c.id]);
  const endpoint=store.endpoint(x.id)!;
  incidents.failed(x,endpoint,new DeliveryError('timeout','暂时中断'));
  await health.checkDeliveryHealth();
  assert.ok(health.pending,'后台代理核验不阻塞本轮健康巡检');
  assert.equal(health.probeRuntime(x,true),health.probeRuntime(x,true),'同一代的主动刷新共用在途核验');
  await health.checkRuntimeIncidents();await health.waitForIdle();
  assert.equal(incidents.current(x,endpoint)?.state,'recovering');
  assert.deepEqual(ws.calls.map(call=>call.method),['initialize','initialized','thread/loaded/list']);
  assert.equal(codex.rpcMetrics().connections,0);
});

test('Windows 共享 daemon 仅凭已核验代次和交互线程的新鲜证据恢复，不因在世进程误报',{skip:process.platform!=='win32'},async t=>{
  const {store,home,c,incidents,health,broker}=setup(t,'unix://fixture'),native=await processIdentity(process.pid);
  const domain={configHome:home,address:'unix://daemon',pid:native.pid,procStart:native.startedAt};
  const thread={id:'daemon-thread',cwd:home,source:'cli',status:{type:'idle'}};
  const peer=store.register(daemonRegistration(thread,domain)),endpoint=store.endpoint(peer.id)!;
  store.pair(c.id,peer.id);
  let now=Date.now();t.mock.method(Date,'now',()=>now);
  incidents.failed(peer,endpoint,new DeliveryError('timeout','暂时中断'));
  await health.probeRuntime(peer,true);
  assert.equal(incidents.current(peer,endpoint)?.state,'observing');
  const calls:string[]=[];
  const rpc=new RpcClient(message=>{calls.push(message.method!);rpc.receive({id:message.id,result:{data:[thread.id]}});},()=>{});
  const connection={...domain,procStart:'旧代次',rpc,threads:[thread],revision:1,at:0};
  broker.daemons['clients'].set(normalizedHome(home),connection);
  now+=5000;
  await health.probeRuntime(peer,true);assert.deepEqual(calls,[]);
  connection.procStart=domain.procStart;
  now+=5000;
  await health.probeRuntime(peer,true);
  assert.equal(incidents.current(peer,endpoint)?.state,'recovering');
  assert.deepEqual(calls,['thread/loaded/list']);assert.equal(rpc.closed,false);
});

test('房间原生网络错误保留传输分类并隐藏凭证，仍有原文时不凭探测恢复',async t=>{
  const {store,broker,x,c,claude}=fixture(t);
  store.updatePeer(c.id,{state:'ready'});
  const room=store.rooms.create([c.id,x.id]),endpoint=store.endpoint(c.id)!;
  const runtime=new RoomRuntime(store,claude,{incidents:broker.incidents,allowed:()=>true,recover:async()=>{},body:m=>m.body,
    codexDirectCapable:()=>false,codexTransport:()=>broker.adapters.codex,wakeCodex:async()=>false,wake:()=>{}});
  claude.fail=Object.assign(new Error('Authorization: Bearer private-key'),{code:'ECONNRESET'});
  store.rooms.accept({roomId:room.id,senderId:x.id,expectedRevision:room.revision,callId:'reset',body:'消息',addressees:[{peerId:c.id,replyRequired:false}]});
  runtime.poll({only:c.id});await runtime['jobs'].get(c.id);await runtime.stop();
  assert.equal(broker.incidents.current(c,endpoint)?.causeClass,'transient');
  assert.equal(broker.incidents.canProbe(c,endpoint),false);
  const retry=store.setting<{code:string}>('roomDeliveryStatus:'+c.id);
  assert.equal(retry?.code,'ECONNRESET');assert.doesNotMatch(JSON.stringify(retry),/private-key/);
});

test('明确缺失路径覆盖未确认的观察原因，保留强阻塞原因',t=>{
  const {store,broker,x,c}=fixture(t);store.pair(c.id,x.id);
  const incidents=broker.incidents,endpoint=store.endpoint(c.id)!;
  const missing=()=>incidents.failed(c,endpoint,new DeliveryError('claude_inbox_missing','文件已移除'),[],'probe');
  incidents.failed(c,endpoint,new Error('结果未知'));
  assert.equal(missing().code,'claude_inbox_missing');
  assert.equal(missing().attempts,2);
  incidents.failed(c,endpoint,new DeliveryError('authentication_failed','认证失败'));
  assert.equal(missing().code,'authentication_failed');
});

test('墙钟回拨重启投递、轮次和已失败探测的取样，不跨成员沿用旧限频',async t=>{
  const {store,broker,x,c}=fixture(t);store.pair(c.id,x.id);
  const peer=store.updatePeer(x.id,{state:'busy',owner:'nxbridge'}),endpoint=store.endpoint(peer.id)!;
  const health=broker['runtimeHealth'],turns=t.mock.method(health,'probeTurnHealth',async()=>undefined);
  const monitor=t.mock.method(health,'deliveryAvailability',async()=>({state:'reachable' as const,reasons:[],checked_at:Date.now()}));
  let now=Date.now();t.mock.method(Date,'now',()=>now);
  await health.checkDeliveryHealth();await health.checkTurnHealth();
  health.recordRuntimeProbeFailure(peer,endpoint,now+5000);
  assert.equal(health.runtimeProbeDue(peer,endpoint),false);
  now-=600000;
  assert.equal(health.runtimeProbeDue(peer,endpoint),true);
  await health.checkDeliveryHealth();await health.checkTurnHealth();
  await health.checkDeliveryHealth();await health.checkTurnHealth();
  assert.equal(turns.mock.callCount(),2);assert.equal(monitor.mock.callCount(),4);
});
