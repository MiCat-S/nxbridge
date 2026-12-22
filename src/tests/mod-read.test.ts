import test,{type TestContext} from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { createHmac,randomBytes,randomUUID } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';
import { temporaryDirectory } from './support/temporary.js';
import { FakeAdapter } from './support/fake-adapter.js';
import { registration } from './support/registration.js';
import {ensureHome} from '../ipc/home.js';
import {PACKAGE_ROOT} from '../shared/package-location.js';
import { windowKey } from '../integration/hooks/session-bindings.js';
import { openModReadReceipt, bindModReadReceipt } from '../integration/mod/mod-read-receipt.js';
import { FETCH_BLOCKED_PORTS, ModReadServer, type ModReadTransport } from '../integration/mod/mod-read-server.js';
import { MOD_RELOAD_STABLE_MS, type ReloadAction, type ReloadUpdate } from '../integration/mod/mod-reload.js';
import {QUIET_MS} from '../shared/status-visibility.js';
import { MOD_REVISION } from '../mod-revision.js';
import { VERSION } from '../version.js';
import { acknowledgeRuntimeNotice } from '../broker/health/runtime-monitor.js';
import { Store } from '../storage/store.js';
import { Broker, type Adapters } from '../broker/coordinator.js';
import {DEFAULT_CONFIG} from '../config/defaults.js';
import {type Actor} from '../types.js';
import { ForegroundHealth } from '../broker/health/foreground-health.js';
import type http from 'node:http';
import {claudeChildFile} from '../hosts/claude/claude-child.js';
import {AgyAdapter} from '../hosts/agy/adapter.js';
import {processIdentity,type ProcessIdentity} from '../process/process.js';

async function window(home:string,configHome:string,native:number|ProcessIdentity,revision?:string){
  const pid=typeof native==='number'?native:native.pid;
  mkdirSync(path.join(configHome,'sessions'),{recursive:true});
  const record={sessionId:'same-conversation',cwd:configHome,procStart:typeof native==='number'?'generation-'+pid:native.startedAt};
  writeFileSync(path.join(configHome,'sessions',pid+'.json'),JSON.stringify(record),'utf8');
  const credential=await openModReadReceipt(home,configHome,{pid,record,native:{pid,parentPid:1,name:'claude',startedAt:record.procStart,procStart:record.procStart}},revision);
  const actor:Actor={host:'claude',sessionId:record.sessionId,callId:randomUUID(),binding:{key:windowKey({host:'claude',configHome,pid,procStart:record.procStart}),epoch:'binding-'+pid}};
  return{pid,credential,actor,record,receipt:bindModReadReceipt(home,credential,record.sessionId,actor.binding)};
}
function request(transport:ModReadTransport,operation:'status'|'monitor',change:Record<string,unknown>={}){
  return{body:JSON.stringify({operation,...change}),headers:{'Content-Type':'application/json','X-Nxbridge-Id':transport.id,Authorization:'Bearer '+transport.secret}};
}
const send=(transport:ModReadTransport,input:ReturnType<typeof request>)=>fetch(transport.url,{method:'POST',...input});

test('HTTP 禁用端口表与当前 Node Fetch 一致，核验不发出网络请求',async()=>{
  const noNetwork=new Error('只核对端口，不建立连接'),blocked:number[]=[];
  const options:RequestInit&{dispatcher:{dispatch():never}}={
    dispatcher:{dispatch(){throw noNetwork;}}
  };
  for(let port=1;port<=65535;port++){
    try{await fetch('http://127.0.0.1:'+port+'/',options);assert.fail('核验请求不能建立连接');}
    catch(error){
      const cause=(error as Error).cause;
      if(cause===noNetwork)continue;
      assert.equal((cause as Error)?.message,'bad port','端口 '+port);
      blocked.push(port);
    }
  }
  assert.deepEqual([...FETCH_BLOCKED_PORTS].sort((a,b)=>a-b),blocked);
});

test('监听建立后出现接收错误会留下诊断，后续能力读取仍可继续',async t=>{
  const temp=temporaryDirectory(),server=new ModReadServer(temp.directory,async()=>({ok:true}));
  t.after(async()=>{await server.close();await temp.cleanup();});
  const transport=await server.open({} as any,{host:'claude',sessionId:'session',callId:'call',binding:{key:'window',epoch:'epoch'}},'native');
  const stderr=t.mock.method(process.stderr,'write',()=>true);
  (server as any).server.emit('error',Object.assign(new Error('接收句柄不足'),{code:'EMFILE'}));
  assert.ok(stderr.mock.calls.some(call=>String(call.arguments[0]).includes('接收句柄不足')));
  assert.deepEqual(await(await send(transport,request(transport,'status'))).json(),{ok:true});
});

test('系统分配 Fetch 禁用端口时先关闭监听，再签发可读取的本机能力',async t=>{
  const temp=temporaryDirectory(),server=new ModReadServer(temp.directory,async()=>({ok:true}));
  t.after(async()=>{await server.close();await temp.cleanup();});
  const opening=server.open({} as any,{host:'claude',sessionId:'session',callId:'call',binding:{key:'window',epoch:'epoch'}},'native');
  const listener=(server as any).server as http.Server,address=listener.address.bind(listener);
  let firstBinding=true,bindings=0,closedBeforeCapability=false;
  t.mock.method(listener,'address',()=>{
    const actual=address();
    return firstBinding&&actual&&typeof actual==='object'?{...actual,port:6000}:actual;
  });
  listener.on('listening',()=>bindings++);
  listener.once('close',()=>{firstBinding=false;closedBeforeCapability=true;});
  const transport=await opening;
  assert.ok(bindings>=2);assert.equal(closedBeforeCapability,true);
  assert.notEqual(new URL(transport.url).port,'6000');
  assert.deepEqual(await(await send(transport,request(transport,'status'))).json(),{ok:true});
});

test('交接排空禁止 Mod 新读取及已取票的提交，回滚保留原连接能力',async t=>{
  const temp=temporaryDirectory(),home=path.join(temp.directory,'bridge');await ensureHome(home);
  let paused=false,reads=0,writes=0;
  const server=new ModReadServer(home,async()=>({reads:++reads}),async(_input,_actor,_receipt,_epoch,admit)=>{admit();return{writes:++writes};},()=>paused);
  t.after(async()=>{await server.close();await temp.cleanup();});
  const current=await window(home,path.join(temp.directory,'claude'),101),transport=await server.open(current.receipt,current.actor,'native');
  const post=async(input:unknown)=>{
    const channel=transport.write!,body=JSON.stringify(input),mac=createHmac('sha256',Buffer.from(channel.secret,'hex')).update(body).digest('hex');
    const reply=await fetch(channel.url,{method:'POST',body,headers:{'Content-Type':'application/json','X-Nxbridge-Id':channel.id,Authorization:'HMAC '+mac}});
    return{status:reply.status,...JSON.parse((await reply.json() as {body:string}).body)};
  };
  const nonce=randomBytes(32).toString('hex');
  const first=await post({phase:'prepare',nonce,operation:'state',bytes:50});assert.equal(first.ready,true);
  paused=true;
  const read=await send(transport,request(transport,'status'));assert.equal(read.status,401);await read.text();
  const commit=await post({phase:'commit',nonce,ticket:first.ticket,input:{operation:'state'}});assert.equal(commit.admitted,false);
  assert.equal((await post({phase:'prepare',nonce,operation:'state',bytes:50})).admitted,false);
  assert.equal(reads,0);assert.equal(writes,0);
  paused=false;
  assert.deepEqual(await (await send(transport,request(transport,'status'))).json(),{reads:1});
  const second=await post({phase:'prepare',nonce,operation:'state',bytes:50});
  assert.deepEqual((await post({phase:'commit',nonce,ticket:second.ticket,input:{operation:'state'}})).value,{writes:1});
});

test('Mod 等待读取凭据时切换对话会取消旧发送，长正文证据通过现有发送进程的标准输入传递',async()=>{
  const native=await import(pathToFileURL(path.join(PACKAGE_ROOT,'plugins/claude/hooks/mod-control.js')).href);native.setModVersion(undefined);
  let sessionId='before',entered!:()=>void,release!:()=>void;
  const started=new Promise<void>(resolve=>entered=resolve),gate=new Promise<void>(resolve=>release=resolve),calls:{operation:string;args:string[];options:any;input:any}[]=[];
  const sdk={session:{id:async()=>sessionId,cwd:async()=>'/project'},env:{get:async(key:string)=>key==='CLAUDE_CODE_MESSAGING_SOCKET'?'/inbox':undefined},plugin:{root:'/plugin'},
    fs:{read:async()=>JSON.stringify({home:'/bridge-home'})},
    http:{fetch:async()=>{}},clock:{now:async()=>Date.now(),sleep:async()=>{}},process:{run:async(args:string[],options:any)=>{
      const input=JSON.parse(options?.stdin??args.at(-1)!);calls.push({operation:input.operation,args,options,input});
      if(input.operation==='control-open'){entered();await gate;}
      return{exitCode:0,stdout:JSON.stringify(input.operation==='control-open'?{credential:{id:'a'.repeat(64),secret:'b'.repeat(64)}}:{message_id:'saved'})};
    }}};
  const payload={message:'回复'.repeat(20000),auto_reply_to:'source',auto_reply_text:'追加正文'.repeat(20000)};
  const pending=native.call(sdk,'send',payload);await started;sessionId='after';release();
  await assert.rejects(pending,{code:'session_changed',uncertain:false});assert.deepEqual(calls.map(c=>c.operation),['control-open']);
  assert.deepEqual(await native.call(sdk,'send',payload),{message_id:'saved'});
  const sent=calls.find(c=>c.operation==='send')!;assert.equal(sent.args.at(-1),'-');assert.equal(sent.options.timeoutMs,135000);
  assert.deepEqual({message:sent.input.message,auto_reply_to:sent.input.auto_reply_to,auto_reply_text:sent.input.auto_reply_text},payload);
  assert.equal(sent.input.sessionId,'after');assert.equal(calls.filter(c=>c.operation==='send').length,1);
});

test('Stop 建议的总截止时间涵盖凭据准备；准备晚到后不会再启动提交进程',async()=>{
  const native=await import(pathToFileURL(path.join(PACKAGE_ROOT,'plugins/claude/hooks/mod-control.js')).href);native.setModVersion(undefined);
  let release!:()=>void;const gate=new Promise<void>(resolve=>{release=resolve;}),calls:{operation:string;timeout?:number}[]=[];
  const sdk={session:{id:async()=>'deadline-session',cwd:async()=>'/project'},env:{get:async()=>undefined},plugin:{root:'/plugin'},
    fs:{read:async()=>JSON.stringify({home:'/bridge-home'})},
    clock:{sleep:(ms:number,options:{signal:AbortSignal})=>sleep(ms,undefined,options)},process:{run:async(args:string[],options:any)=>{
      const input=JSON.parse(options?.stdin??args.at(-1)!);calls.push({operation:input.operation,timeout:options?.timeoutMs});
      if(input.operation==='control-open')await gate;
      return{exitCode:0,stdout:JSON.stringify({credential:{id:'a'.repeat(64),secret:'b'.repeat(64)}})};
    }}};
  const started=performance.now();
  await assert.rejects(native.call(sdk,'turn-stop-check',{turn_id:'turn',stop_hook_active:false,deadline_at:Date.now()+80}),/deadline/);
  assert.ok(performance.now()-started<1000);assert.equal(calls.length,1);assert.equal(calls[0]?.operation,'control-open');
  assert.ok(calls[0]!.timeout!>0&&calls[0]!.timeout!<=80);
  release();await new Promise(resolve=>setImmediate(resolve));assert.equal(calls.length,1,'准备的迟到结果不能转为业务提交');
});

test('Stop 已报告超时后即使墙钟仍在截止前，迟到凭据也不能启动业务进程',async()=>{
  const native=await import(pathToFileURL(path.join(PACKAGE_ROOT,'plugins/claude/hooks/mod-control.js')).href);native.setModVersion(undefined);
  let entered!:()=>void,release!:()=>void,expire!:()=>void;
  const started=new Promise<void>(resolve=>entered=resolve),credentials=new Promise<void>(resolve=>release=resolve),timer=new Promise<void>(resolve=>expire=resolve),calls:string[]=[];
  const sdk={session:{id:async()=>'cancelled-stop',cwd:async()=>'/project'},env:{get:async()=>undefined},plugin:{root:'/plugin'},
    fs:{read:async()=>JSON.stringify({home:'/bridge-home'})},
    clock:{sleep:()=>timer},process:{run:async(args:string[],options:any)=>{
      const operation=JSON.parse(options?.stdin??args.at(-1)!).operation;calls.push(operation);
      if(operation==='control-open'){entered();await credentials;}
      return{exitCode:0,stdout:JSON.stringify({credential:{id:'a'.repeat(64),secret:'b'.repeat(64)}})};
    }}};

  const pending=native.call(sdk,'turn-stop-check',{turn_id:'turn',stop_hook_active:false,deadline_at:Date.now()+60000});
  await started;expire();await assert.rejects(pending,/deadline/);release();await new Promise(resolve=>setImmediate(resolve));
  assert.deepEqual(calls,['control-open']);
});

test('去重与事务合并保持同序列状态和通知等价，每次响应前保存精确进展，重启不变',async t=>{
  t.mock.timers.enable({apis:['Date'],now:2000000});
  const start=Date.now();
  const exercise=async(legacy:boolean)=>{
    t.mock.timers.setTime(start);
    const temp=temporaryDirectory(),home=path.join(temp.directory,'bridge'),configHome=path.join(temp.directory,'claude');await ensureHome(home);
    const file=path.join(home,'equivalence.sqlite'),store=new Store(file),broker=new Broker(store,DEFAULT_CONFIG,{codex:new FakeAdapter(),claude:new FakeAdapter()} as unknown as Adapters,home);
    let stopped=false;
    try{
      const a=await window(home,configHome,await processIdentity(process.pid)),c=store.register(registration('claude',a.record.sessionId,{cwd:configHome,endpoint:{mode:'claude-inbox',address:'isolated',epoch:'native',pid:a.pid,procStart:a.record.procStart,configHome,questionSupport:true}})),x=store.register(registration('codex','partner',{cwd:configHome}));store.pair(c.id,x.id);
      const binding=store.bindings.current(c.id)!,actor={...a.actor,binding:{key:binding.key,epoch:binding.epoch}},transport=await broker.dispatch('mod.read.open',{actor,credential:a.credential}) as ModReadTransport;
      if(legacy){

        const current=(broker.pairAnomalies as any).currentEvidence.bind(broker.pairAnomalies),integration=broker.pairAnomalies.integration.bind(broker.pairAnomalies);
        broker.pairAnomalies.evidence=peer=>{const value=current(peer);store.setSetting('integration:'+peer.id,value);return value;};
        broker.pairAnomalies.integration=(peer,input)=>{broker.pairAnomalies.evidence(peer);integration(peer,input);};
        store.transaction=fn=>fn();
      }
      const outputs:unknown[]=[],snapshots:unknown[]=[];
      for(const state of ['running','waitingTool','needsHuman','running','ready','failed'] as const){
        t.mock.timers.tick(1000);const now=Date.now(),nativeHealth={turnId:state==='failed'?'second':'first',state,lastProgressAt:now,lastEventAt:now,observedProgressAt:now,tools:state==='waitingTool'||state==='needsHuman'?['tool']:[],...(state==='ready'?{completion:'completed'}:{}),...(state==='failed'?{completion:'failed',error:'原生诊断'}:{})};
        const status=await (await send(transport,request(transport,'status',{nativeHealth}))).json() as any;
        if(status.partner?.hosting)status.partner.hosting={...status.partner.hosting,pair_id:'pair',member_id:'partner',cwd:'project'};
        outputs.push({...status,self:{...status.self,id:'self'},...(status.partner?{partner:{...status.partner,id:'partner'}}:{})});
        outputs.push(await (await send(transport,request(transport,'monitor',{nativeHealth}))).json());
        assert.deepEqual(store.endpoint(c.id)?.nativeHealth,{...nativeHealth,source:'native-mod'},'HTTP 返回前原值已经落盘');
        snapshots.push(store.endpoint(c.id)?.nativeHealth);
      }
      const before=new ForegroundHealth(store).get(store.peer(c.id));
      await broker.stop();store.close();stopped=true;
      const reopened=new Store(file);
      try{assert.deepEqual(new ForegroundHealth(reopened).get(reopened.peer(c.id)),before);snapshots.push(reopened.endpoint(c.id)?.nativeHealth);}
      finally{reopened.close();}
      return{outputs,snapshots};
    }finally{if(!stopped){await broker.stop();store.close();}await temp.cleanup();}
  };
  assert.deepEqual(await exercise(false),await exercise(true));
});

test('Claude 快通道按本轮终态补偿丢失的状态，用户恢复后旧中断不再生效',async t=>{
  const temp=temporaryDirectory(),home=path.join(temp.directory,'bridge'),configHome=path.join(temp.directory,'claude');await ensureHome(home);
  const store=new Store(':memory:'),broker=new Broker(store,DEFAULT_CONFIG,{codex:new FakeAdapter(),claude:new FakeAdapter()} as unknown as Adapters,home);
  t.after(async()=>{await broker.stop();store.close();await temp.cleanup();});
  const a=await window(home,configHome,await processIdentity(process.pid));
  const c=store.register(registration('claude',a.record.sessionId,{cwd:configHome,state:'busy',endpoint:{mode:'claude-inbox',address:'isolated',epoch:'native',pid:a.pid,procStart:a.record.procStart,configHome,questionSupport:true}}));
  const binding=store.bindings.current(c.id)!,actor={...a.actor,binding:{key:binding.key,epoch:binding.epoch}};
  const transport=await broker.dispatch('mod.read.open',{actor,credential:a.credential}) as ModReadTransport;
  const read=async(operation:'status'|'monitor',nativeHealth?:object)=>{
    const response=await send(transport,request(transport,operation,{nativeHealth}));
    assert.equal(response.status,200);
    return (await response.json() as {self?:{state:string}}).self?.state;
  };
  const at=Date.now(),first={turnId:'first',turnSeq:1,lastEventAt:at,lastProgressAt:at,state:'running',tools:[]};
  await read('monitor',first);
  const failed={...first,state:'failed',completion:'failed'};
  assert.equal(await read('status',failed),'busy','流异常不足以证明本轮结束');
  assert.equal(await read('status',{...failed,terminal:true}),'ready','同毫秒终态优先');
  const second={...first,turnSeq:2,turnId:'second',lastEventAt:at-1};
  await read('monitor',second);
  await broker.dispatch('peer.state',{actor:{...actor,turnId:'second'},turnSeq:2,state:'busy'});
  assert.equal(await read('status',{...failed,terminal:true,lastEventAt:at+1}),'busy','新轮不继承时钟较晚的旧终态');
  const interrupted={...second,state:'ready',completion:'interrupted',terminal:true};
  await read('monitor',interrupted);
  assert.equal(store.peer(c.id).state,'busy','监测通道不结算忙闲');
  assert.equal(await read('status'),'paused','重载后的心跳可使用已经持久化的终态');
  store.updatePeer(c.id,{state:'ready'});
  await broker.dispatch('peer.state',{actor:{...actor,turnId:'second'},turnSeq:2,state:'paused'});
  assert.equal(await read('status',interrupted),'ready','重复回执不撤销用户恢复');
  await broker.dispatch('peer.prompt',{actor});
  assert.equal(await read('status',interrupted),'busy','旧版输入也淘汰旧中断');
  const unseen={...interrupted,turnId:'lost-busy',turnSeq:30,lastEventAt:at+1000};
  assert.equal(await read('status',unseen),'busy','开轮丢失的高序号旧中断也已失效');
  const turnFloor=store.endpoint(c.id)!.claudeTurnFloor;
  const current={...unseen,turnFloor,turnId:'current',turnSeq:31};
  assert.equal(await read('status',current),'paused','新轮确认边界后允许快通道结算');
  const prompt={actor:{...actor,turnId:current.turnId},turnSeq:current.turnSeq,turnFloor};
  await broker.dispatch('peer.prompt',prompt);
  await broker.dispatch('peer.state',{...prompt,state:'busy'});
  assert.equal(await read('status',current),'paused','本轮晚到的本人输入和忙碌回执不应淘汰自己的中断');


  const native=await import(pathToFileURL(path.join(PACKAGE_ROOT,'plugins/claude/hooks/mod-read.js')).href);
  const turns=await import(pathToFileURL(path.join(PACKAGE_ROOT,'plugins/claude/hooks/turn-state.js')).href);
  const context={sessionId:actor.sessionId,binding:actor.binding};
  const sdk={env:{get:async()=>undefined},clock:{now:async()=>Date.now(),sleep:(ms:number,options:{signal:AbortSignal})=>sleep(ms,undefined,options)},
    http:{fetch:async(url:string,options:RequestInit)=>{const response=await fetch(url,options);return{status:response.status,text:await response.text()};}}};
  await native.prepareRead(sdk,context,async()=>({credential:a.credential}));native.attachRead(context,transport);
  for(const op of ['monitor','status']){
    await broker.dispatch('peer.prompt',{actor});
    const floor=store.endpoint(c.id)!.claudeTurnFloor;
    const received=await native.smallRead(sdk,context,op,async()=>true);
    assert.equal(received.handled,true);assert.equal(Object.hasOwn(received.value,'turnFloor'),false);
    const running=await turns.startRootProgress(sdk,context,'next-'+op);
    assert.equal(running.turnFloor,floor);
    Object.assign(running,{terminal:true,state:'ready',completion:'interrupted'});
    assert.equal((await native.smallRead(sdk,context,'status',async()=>true)).value.self.state,'paused');
  }
});

test('Mod HTTP 能力隔离窗口与上下文，只接受本机 bearer 读取信号，浏览器与业务操作均被拒绝',async t=>{
  const temp=temporaryDirectory(),home=path.join(temp.directory,'bridge'),configHome=path.join(temp.directory,'claude');await ensureHome(home);
  const calls:string[]=[],server=new ModReadServer(home,async(actor,operation)=>{calls.push(operation);return{sessionId:actor.sessionId,operation,notices:[]};});
  const anotherBroker=new ModReadServer(home,async()=>({}));
  t.after(async()=>{await server.close();await anotherBroker.close();await temp.cleanup();});
  const a=await window(home,configHome,101),b=await window(home,configHome,102);
  const first=await server.open(a.receipt,a.actor,'endpoint-101'),second=await server.open(b.receipt,b.actor,'endpoint-102');
  const otherEpoch=await anotherBroker.open(a.receipt,a.actor,'endpoint-101');
  assert.equal((await send(otherEpoch,request({...otherEpoch,secret:first.secret},'status'))).status,401,'另一 broker 代次不能复用旧 bearer');
  assert.equal(first.url,second.url);assert.notEqual(first.secret,second.secret);
  const input=request(first,'status'),response=await send(first,input);assert.equal(response.status,200);
  assert.deepEqual(await response.json(),{sessionId:a.actor.sessionId,operation:'status',notices:[]});
  assert.equal((await send(second,request(second,'monitor'))).status,200);
  assert.equal((await send(first,input)).status,200,'信号读取可以重复，不消费通知');
  const forged=request(first,'status');forged.headers.Authorization='Bearer '+'0'.repeat(64);
  const denied=await send(first,forged);assert.equal(denied.status,401);assert.deepEqual(await denied.json(),{error:'mod_read_unavailable'});
  assert.equal((await send(first,request(first,'status',{operation:'send'}))).status,401);
  const extended=await send(first,request(first,'status',{sessionId:'another-window',actor:b.actor,nativeHealth:{state:'bad'}}));
  assert.deepEqual(await extended.json(),{sessionId:a.actor.sessionId,operation:'status',notices:[]});
  for(const change of [{headers:{...input.headers,Origin:'http://localhost'}},{headers:{...input.headers,Authorization:''}},{headers:{...input.headers,'Content-Type':'text/plain'}},{method:'OPTIONS'}]){
    const browser=await fetch(first.url,{method:'POST',...input,...change});assert.equal(browser.status,401);assert.equal(browser.headers.has('access-control-allow-origin'),false);
  }
  const replacement=await server.open(a.receipt,a.actor,'endpoint-101');
  assert.equal((await send(first,request(first,'status'))).status,401);
  assert.equal((await send(second,request(second,'monitor'))).status,200);
  writeFileSync(path.join(configHome,'sessions','101.json'),JSON.stringify({...a.record,sessionId:'rotated'}),'utf8');
  assert.equal((await send(replacement,request(replacement,'status'))).status,200,'已签发信号读取不重读会话文件');
  assert.throws(()=>bindModReadReceipt(home,a.credential,a.actor.sessionId,a.actor.binding),{code:'mod_read_unavailable'});
  server.revoke(a.actor.binding);assert.equal((await send(replacement,request(replacement,'status'))).status,401);
  assert.deepEqual(calls,['status','monitor','status','status','monitor','status']);
});

test('Mod 原生读取保留慢请求槽位：同类读取共用在途结果，不同类独立，迟到上下文围栏放弃通道',async t=>{
  const temp=temporaryDirectory(),home=path.join(temp.directory,'bridge'),configHome=path.join(temp.directory,'claude');await ensureHome(home);
  const gates:(()=>void)[]=[];let entered!:()=>void,current=true;
  const waiting=()=>new Promise<void>(resolve=>entered=resolve);
  const server=new ModReadServer(home,async(_actor,operation)=>{if(operation==='status'){await new Promise<void>(resolve=>{gates.push(resolve);entered();});}return{operation,notices:[]};});
  t.after(async()=>{for(const gate of gates)gate();await server.close();await temp.cleanup();});
  const a=await window(home,configHome,103),transport=await server.open(a.receipt,a.actor,'endpoint-103'),context={sessionId:a.actor.sessionId,binding:a.actor.binding};
  const native=await import(pathToFileURL(path.join(PACKAGE_ROOT,'plugins/claude/hooks/mod-read.js')).href);
  let starts=0;
  const sdk={env:{get:async()=>undefined},clock:{now:async()=>Date.now(),sleep:(ms:number,options:{signal:AbortSignal})=>sleep(ms,undefined,options)},http:{fetch:async(url:string,options:RequestInit)=>{starts++;const result=await fetch(url,options);return{status:result.status,headers:Object.fromEntries(result.headers),text:await result.text()};}}};
  await native.prepareRead(sdk,context,async()=>({credential:a.credential}));native.attachRead(context,transport);
  let started=waiting();const slow=native.smallRead(sdk,context,'status',async()=>current);await started;

  const shared=native.smallRead(sdk,context,'status',async()=>current);
  assert.equal((await native.smallRead(sdk,context,'monitor',async()=>current)).value.operation,'monitor');assert.equal(starts,2);
  gates.shift()!();const [first,second]=await Promise.all([slow,shared]);
  assert.equal(first.value.operation,'status');assert.deepEqual(second,first);assert.notEqual(second.value,first.value,'共用结果各自一份，调用方修改互不影响');assert.equal(starts,2);
  started=waiting();const late=native.smallRead(sdk,context,'status',async()=>current);await started;
  current=false;gates.shift()!();assert.deepEqual(await late,{handled:false});
  assert.equal((await native.smallRead(sdk,context,'status',async()=>current)).handled,false);assert.equal(starts,3);
});

test('Mod 快速读取挂起超过 5 秒时放弃通道改走进程路径，协调器不应答也不会一直读不到监测',async t=>{
  let release!:(value:unknown)=>void;const stalled=new Promise<unknown>(resolve=>release=resolve),expires:(()=>void)[]=[];
  t.after(()=>release({status:200,text:'{"notices":[]}'}));
  const context={sessionId:'stalled',binding:{key:'window',epoch:'epoch'}},transport={url:'http://127.0.0.1:1/mod-read',id:'a'.repeat(64),secret:'b'.repeat(64),bindingEpoch:'epoch'};
  const native=await import(pathToFileURL(path.join(PACKAGE_ROOT,'plugins/claude/hooks/mod-read.js')).href);
  let now=Date.now(),starts=0;
  const sdk={env:{get:async()=>undefined},clock:{now:async()=>now,sleep:async()=>new Promise<void>(resolve=>expires.push(resolve))},http:{fetch:async()=>{starts++;return stalled;}}};
  await native.prepareRead(sdk,context,async()=>({credential:{id:'c'.repeat(64),secret:'d'.repeat(64)}}));native.attachRead(context,transport);
  const first=native.smallRead(sdk,context,'monitor',async()=>true);while(!expires.length)await sleep(0);

  now+=4000;const second=native.smallRead(sdk,context,'monitor',async()=>true);while(expires.length<2)await sleep(0);
  now+=2000;expires[0]!();assert.deepEqual(await first,{handled:false});
  expires[1]!();assert.deepEqual(await second,{handled:false});
  assert.deepEqual(await native.smallRead(sdk,context,'monitor',async()=>true),{handled:false});assert.equal(starts,1);
});

test('Mod 读取在异步核验期间换代，迟到的下界不能进入新绑定',async()=>{
  const native=await import(pathToFileURL(path.join(PACKAGE_ROOT,'plugins/claude/hooks/mod-read.js')).href);
  const turns=await import(pathToFileURL(path.join(PACKAGE_ROOT,'plugins/claude/hooks/turn-state.js')).href);
  const context={sessionId:'session',binding:{key:'window',epoch:'first'}};
  const transport={url:'http://127.0.0.1:1/mod-read',id:'a'.repeat(64),secret:'b'.repeat(64),bindingEpoch:'first'};
  const sdk={env:{get:async()=>undefined},clock:{now:async()=>Date.now(),sleep:(ms:number,options:{signal:AbortSignal})=>sleep(ms,undefined,options)},
    http:{fetch:async()=>({status:200,text:'{"turnFloor":12,"notices":[]}'})}};
  await native.prepareRead(sdk,context,async()=>({credential:{id:'c'.repeat(64),secret:'d'.repeat(64)}}));native.attachRead(context,transport);
  const result=await native.smallRead(sdk,context,'monitor',async()=>{context.binding.epoch='second';return true;});
  assert.deepEqual(result,{handled:false});
  assert.equal((await turns.startRootProgress(sdk,context,'next')).turnFloor,0);
});

test('Mod 健康 HTTP 超过原 350ms 预算仍直接返回结果，不并发启动回退进程',async()=>{
  const native=await import(pathToFileURL(path.join(PACKAGE_ROOT,'plugins/claude/hooks/mod-read.js')).href),context={sessionId:'slow',binding:{key:'window',epoch:'epoch'}};
  const transport={url:'http://127.0.0.1:1/mod-read',id:'a'.repeat(64),secret:'b'.repeat(64),bindingEpoch:'epoch'};
  const sdk={env:{get:async()=>undefined},clock:{now:async()=>Date.now(),sleep:(ms:number,options:{signal:AbortSignal})=>sleep(ms,undefined,options)},http:{fetch:async()=>{await sleep(400);return{status:200,text:'{"paired":true}'};}}};
  await native.prepareRead(sdk,context,async()=>({credential:{id:'c'.repeat(64),secret:'d'.repeat(64)}}));native.attachRead(context,transport);
  assert.deepEqual(await native.smallRead(sdk,context,'status',async()=>true),{handled:true,value:{paired:true}});
});

test('Mod 只读投影不读取正文，绑定、端点及加载版本变化撤销能力',async t=>{
  const temp=temporaryDirectory(),home=path.join(temp.directory,'bridge'),configHome=path.join(temp.directory,'claude');await ensureHome(home);
  const store=new Store(path.join(home,'nxbridge.db')),codex=new FakeAdapter(),claude=new FakeAdapter(),broker=new Broker(store,DEFAULT_CONFIG,{codex,claude} as unknown as Adapters,home);
  t.after(async()=>{await broker.stop();store.close();await temp.cleanup();});

  const a=await window(home,configHome,await processIdentity(process.pid));
  const c=store.register(registration('claude',a.record.sessionId,{cwd:configHome,endpoint:{mode:'claude-inbox',address:'isolated-inbox',epoch:'endpoint-104',pid:a.pid,procStart:a.record.procStart,configHome,questionSupport:true}}));
  const x=store.register(registration('codex','other',{cwd:configHome})),pair=store.pair(c.id,x.id),binding=store.bindings.current(c.id)!;
  const actor={...a.actor,binding:{key:binding.key,epoch:binding.epoch}};
  store.accept(pair,x,'私有正文不得进入快通道','private-body');
  broker.deliveryHealth.enqueue(pair.id,c.id,{id:'pending-read',message:'通知正文只在最终准备时生成',state:'pending'});
  const transport=await broker.dispatch('mod.read.open',{actor,credential:a.credential}) as ModReadTransport;
  for(const method of ['messages','messagesFor','pending'] as const)t.mock.method(store,method,()=>{throw Error('快通道不得物化消息正文');});
  const questionRead=t.mock.method(store,'questions',()=>{throw Error('状态投影不得物化问答');});
  const nativeHealth={turnId:'native-turn',lastProgressAt:Date.now()-1000,lastEventAt:Date.now()-1000,state:'running',tools:[]};
  const response=await send(transport,request(transport,'status',{nativeHealth}));assert.equal(response.status,200);
  assert.equal(store.endpoint(c.id)?.nativeHealth?.turnId,'native-turn');assert.equal(store.endpoint(c.id)?.nativeHealth?.source,'native-mod');
  const value=await response.json() as any;assert.equal(value.paired,true);assert.equal(value.self.id,c.id);assert.equal(value.pending,undefined);assert.equal(JSON.stringify(value).includes('私有正文'),false);
  questionRead.mock.restore();
  const monitor=await send(transport,request(transport,'monitor'));assert.equal(monitor.status,200);
  assert.deepEqual(await monitor.json(),{notices:[{id:'pending-read',tier:3,wake:false}]});
  assert.equal(broker.deliveryHealth.get(pair.id,c.id,'pending-read')?.state,'pending','HTTP 响应丢失不能令原有回退路径丢失通知信号');
  assert.deepEqual(await (await send(transport,request(transport,'monitor'))).json(),{notices:[{id:'pending-read',tier:3,wake:false}]});
  assert.equal(store.endpoint(c.id)?.nativeHealth?.lastProgressAt,nativeHealth.lastProgressAt,'只读时钟和心跳不能重置原生进展');
  const official=path.join(configHome,'sessions',a.pid+'.json');
  writeFileSync(official,JSON.stringify({...a.record,sessionId:'same-pid-new-session'}),'utf8');
  await assert.rejects(broker.dispatch('health.monitor',{actor,notice_id:'pending-read',admit:true}),{code:'session_changed'});
  assert.equal(broker.deliveryHealth.get(pair.id,c.id,'pending-read')?.admitted,undefined,'同 PID 切换会话后，旧 actor 的下一次领取必须重新核验官方记录');
  await assert.rejects(acknowledgeRuntimeNotice(home,'claude',a.actor.sessionId,{pid:a.pid,procStart:a.record.procStart},'pending-read','submitted'),{code:'session_changed'});
  assert.equal(broker.deliveryHealth.get(pair.id,c.id,'pending-read')?.state,'pending','旧会话的迟到确认不能消费当前窗口的通知');
  writeFileSync(official,JSON.stringify(a.record),'utf8');
  const endpoint=store.endpoint(c.id)!;store.deactivate(c.id,endpoint.epoch);store.saveEndpoint({...endpoint,epoch:'replacement-endpoint'});
  assert.equal((await send(transport,request(transport,'status'))).status,401);
  const next=await broker.dispatch('mod.read.open',{actor,credential:a.credential}) as ModReadTransport;
  store.saveEndpoint({...store.endpoint(c.id)!,modRevision:'1234567890abcdef'});
  assert.equal((await send(next,request(next,'monitor'))).status,401);
});

async function staleModRoom(t:TestContext,old='a'.repeat(16),manualReload?:boolean){
  t.mock.timers.enable({apis:['Date'],now:1_000_000});
  const temp=temporaryDirectory(),home=path.join(temp.directory,'bridge'),configHome=path.join(temp.directory,'claude');await ensureHome(home);
  const store=new Store(path.join(home,'nxbridge.db')),codex=new FakeAdapter(),claude=new FakeAdapter();
  const agyAdapter=new AgyAdapter(home,{},async()=>{throw new Error('此夹具不会启动原生后台。');});
  const broker=new Broker(store,{...DEFAULT_CONFIG,agyRooms:false},{codex,claude,agy:agyAdapter} as unknown as Adapters,home);
  t.after(async()=>{await broker.stop();store.close();await temp.cleanup();});
  const native=await processIdentity(process.pid);
  const atRevision=(revision:string)=>window(home,configHome,native,revision);
  const a=await atRevision(old);
  const c=store.register(registration('claude',a.record.sessionId,{cwd:configHome,endpoint:{mode:'claude-inbox',address:'room-inbox',epoch:'first',pid:a.pid,procStart:a.record.procStart,configHome,questionSupport:true,modVersion:'0.0.1',modRevision:old,manualReload}}));
  const x=store.register(registration('codex','room-member',{cwd:configHome}));
  const agy=store.placeholder('agy',configHome),room=store.rooms.create([c.id,x.id,agy.id]);
  broker.installRoomSupport();
  assert.equal(store.legacyPairFor(c.id),undefined);
  const binding=store.bindings.current(c.id)!,actor={...a.actor,binding:{key:binding.key,epoch:binding.epoch}};
  const open=(credential=a.credential)=>broker.dispatch('mod.read.open',{actor,credential}) as Promise<ModReadTransport>;
  type Status={room_id:string;members:unknown[];self:{id:string};integrationIssues:{code:string;peerId:string}[];integrationAction?:ReloadAction;
    integrationReloadCommand?:{leaseId:string};
    integrationReloadOutcome?:{kind:string;human_message?:string;model_message?:string;user_step?:'/reload-plugins'}};
  const status=(heartbeat?:true)=>broker.dispatch('status',{actor,heartbeat}) as Promise<Status>;
  const read=async(transport:ModReadTransport,nativeHealth?:object)=>{
    const response=await send(transport,request(transport,'status',{nativeHealth}));
    assert.equal(response.status,200);
    return await response.json() as Status;
  };
  const original=await open();

  const advance=async(ms:number)=>{
    while(ms>60_000){t.mock.timers.tick(60_000);await read(original);ms-=60_000;}
    t.mock.timers.tick(ms);
  };
  const ownStale=(status:Status)=>status.integrationIssues.filter(issue=>issue.code==='mod_stale').map(issue=>issue.peerId);
  const report=(action:ReloadAction,target=action.targetRevision,update?:ReloadUpdate)=>broker.dispatch('mod.reload.attempt',{
    actor:{...actor,callId:randomUUID()},attempt_id:action.attemptId,target_revision:target,update}) as Promise<{recorded:boolean;leaseId?:string}>;
  return{store,broker,old,atRevision,c,room,actor,open,original,status,read,advance,ownStale,report};
}

test('三成员房间的 Mod 状态按当前窗口报告过期，稳定后只接受一次同代次重载尝试',async t=>{
  const {store,old,atRevision,c,room,open,original,status,read,advance,ownStale,report}=await staleModRoom(t);
  const initial=await read(original);
  assert.equal(initial.room_id,room.id);assert.equal(initial.members.length,3);assert.equal(initial.self.id,c.id);
  assert.deepEqual(ownStale(initial),[c.id]);assert.equal(initial.integrationAction,undefined);
  const initialFallback=await status();
  assert.deepEqual(ownStale(initialFallback),[c.id],'备用状态同样支持本窗口的手动重载工具');
  assert.equal(initial.integrationReloadOutcome?.kind,'pending');
  assert.equal(initial.integrationReloadOutcome?.human_message,undefined);
  assert.deepEqual(initialFallback.integrationReloadOutcome,initial.integrationReloadOutcome);
  t.mock.timers.tick(MOD_RELOAD_STABLE_MS);
  const previous=(await read(original)).integrationAction!;
  assert.equal(previous.targetRevision,MOD_REVISION);
  assert.deepEqual((await status(true)).integrationAction,previous);
  assert.deepEqual((await read(original)).integrationAction,previous);

  await advance(QUIET_MS-MOD_RELOAD_STABLE_MS-1);
  assert.equal((await read(original)).integrationReloadOutcome?.human_message,undefined);
  t.mock.timers.tick(1);
  const waiting=await read(original);
  assert.deepEqual(waiting.integrationAction,previous);
  assert.equal(waiting.integrationReloadOutcome?.kind,'pending');
  assert.equal(waiting.integrationReloadOutcome?.user_step,undefined);
  assert.doesNotMatch(waiting.integrationReloadOutcome?.human_message??'',/\/reload-plugins/);
  assert.deepEqual((await status()).integrationReloadOutcome,waiting.integrationReloadOutcome);
  await assert.rejects(report(previous,'b'.repeat(16)),{code:'reload_attempt_stale'});

  const endpoint=store.endpoint(c.id)!;
  store.deactivate(c.id,endpoint.epoch);store.saveEndpoint({...endpoint,epoch:'second'});
  await assert.rejects(report(previous),{code:'reload_attempt_stale'});
  const current=await open();
  assert.equal((await read(current)).integrationAction,undefined,'新端点从自己的首次核验开始计时');
  t.mock.timers.tick(MOD_RELOAD_STABLE_MS);
  const offer=(await read(current)).integrationAction!;
  assert.notEqual(offer.attemptId,previous.attemptId);
  await assert.rejects(report(previous),{code:'reload_attempt_stale'});

  const installed=await atRevision(MOD_REVISION);
  const {modVersion:_previousVersion,...registeredEndpoint}=store.endpoint(c.id)!;
  store.register(registration('claude',installed.record.sessionId,{cwd:installed.record.cwd,endpoint:{...registeredEndpoint,modRevision:MOD_REVISION}}));
  assert.equal(store.endpoint(c.id)?.modVersion,undefined,'当前修订号的登记不能继承旧修订号的包版本');
  const loaded=await read(await open(installed.credential));
  assert.deepEqual(ownStale(loaded),[]);assert.equal(loaded.integrationAction,undefined);
  assert.deepEqual(ownStale(await status()),[]);
  await assert.rejects(report(offer),{code:'reload_attempt_stale'});
  store.saveEndpoint({...store.endpoint(c.id)!,modRevision:old});
  const rollback=await atRevision(old),transport=await open(rollback.credential);
  const late=await read(transport);
  assert.deepEqual(ownStale(late),[]);assert.equal(late.integrationAction,undefined,'旧环境的迟到心跳不能将当前修订降级');
  t.mock.timers.tick(121_000);
  const stale=await read(transport);
  assert.deepEqual(ownStale(stale),[c.id]);assert.equal(stale.integrationAction,undefined);
  t.mock.timers.tick(MOD_RELOAD_STABLE_MS);
  const ready=(await read(transport)).integrationAction!;
  assert.notEqual(ready.attemptId,offer.attemptId);
  await assert.rejects(report(offer),{code:'reload_attempt_stale'});
  const completed_at=Date.now();
  assert.deepEqual(await report(ready,MOD_REVISION,{kind:'reserve',completed_at}),{recorded:true});
  assert.deepEqual(await report(ready,MOD_REVISION,{kind:'unavailable',completed_at,text:"/reload-plugins isn't available over a remote connection in this session."}),{recorded:true});
  await assert.rejects(report(ready),{code:'reload_attempt_stale'});
  const refusal=await read(transport),fallback=await status(true);
  assert.equal(refusal.integrationAction,undefined);
  assert.equal(refusal.integrationReloadOutcome?.kind,'unavailable');
  assert.match(refusal.integrationReloadOutcome!.human_message!,/这个 Claude 会话不支持插件自动重载/);
  assert.match(refusal.integrationReloadOutcome!.model_message!,/does not support automatic plugin reload/);
  assert.doesNotMatch(refusal.integrationReloadOutcome!.human_message!,/远程|重开|\/reload-plugins/);
  assert.deepEqual(fallback.integrationReloadOutcome,refusal.integrationReloadOutcome);
});

test('不能自动换新的旧插件不因后台计数隐藏手动提示，原生忙碌和写入仍须等待',async t=>{
  const {broker,store,c,read,original,status}=await staleModRoom(t,'1dc379f322b0603e');
  const unknown=(await read(original)).integrationReloadOutcome!;
  assert.equal(unknown.user_step,undefined);
  assert.match(unknown.human_message!,/若本窗口支持手动重载.*\/reload-plugins/);
  store.saveEndpoint({...store.endpoint(c.id)!,manualReload:false});
  const unsupported=(await read(original)).integrationReloadOutcome!;
  assert.equal(unsupported.user_step,undefined);
  assert.match(unsupported.human_message!,/本窗口不支持手动重载，这个会话下次启动时加载新版插件/);
  assert.doesNotMatch(unsupported.human_message!+unsupported.model_message!,/\/reload-plugins|重开|reopen/);
  assert.deepEqual((await status()).integrationReloadOutcome,unsupported);
  store.saveEndpoint({...store.endpoint(c.id)!,manualReload:true});
  for(const [tasks,crons] of [[0,1],[1,0]] as const){
    store.saveEndpoint({...store.endpoint(c.id)!,nativeBackground:{tasks,crons,observedAt:Date.now()}});
    const fast=await read(original);
    assert.equal(fast.integrationAction,undefined);
    assert.equal(fast.integrationReloadOutcome?.user_step,'/reload-plugins');
    assert.deepEqual((await status()).integrationReloadOutcome,fast.integrationReloadOutcome);
    assert.equal(broker.pairAnomalies.modStatus(store.peer(c.id),true)?.quiet,false);
  }
  store.setSetting('modMarkerUntil:'+c.id,Date.now()+1000);
  assert.equal((await read(original)).integrationReloadOutcome?.user_step,undefined);
  t.mock.timers.tick(1000);
  const busy=await read(original,{turnId:'active',state:'running',lastEventAt:Date.now(),lastProgressAt:Date.now(),tools:[]});
  assert.equal(busy.integrationReloadOutcome?.user_step,undefined);
});

async function offeredModRoom(t:TestContext){
  const f=await staleModRoom(t,undefined,true),{store,broker,c,actor,original,read}=f;

  t.mock.method(broker,'pump',async()=>{});
  await read(original);
  t.mock.timers.tick(MOD_RELOAD_STABLE_MS);
  const offeredAt=Date.now(),offer=(await read(original)).integrationAction;
  assert.ok(offer);
  const key='modReload:'+c.id;
  const firstCleanAt=(db=store)=>db.setting<{eligibility?:{firstCleanAt?:number}}>(key)?.eligibility?.firstCleanAt;
  const submitCompletion=async(turn_id:string,completed_at:number,tasks=0)=>{
    const result=await broker.dispatch('peer.turn.completed',{
      actor:{...actor,turnId:turn_id,callId:randomUUID()},turn_id,completed_at,
      stats:{startedAt:completed_at-1000,covered:true,actions:1,workTools:1},background:{tasks,crons:0},interventions:[]});
    assert.deepEqual(result,{recorded:tasks===0},turn_id);
  };
  const complete=async(turn_id:string,completed_at=Date.now(),tasks=0)=>{
    await read(original,{turnId:turn_id,state:'ready',completion:'completed',lastEventAt:completed_at,lastProgressAt:completed_at,tools:[]});
    await submitCompletion(turn_id,completed_at,tasks);
  };
  const returnToUser=()=>{
    store.updatePeer(c.id,{owner:'nxbridge'});
    t.mock.timers.tick(1000);
    store.updatePeer(c.id,{owner:'user'});
  };
  return{...f,offer,offeredAt,key,firstCleanAt,submitCompletion,complete,returnToUser};
}

test('三成员房间的用户 Mod 只从重载下发后的空闲完成事件累计手动提示时间',async t=>{
  const {store,broker,room,original,status,read,advance,offer,offeredAt,key,firstCleanAt,complete}=await offeredModRoom(t);
  const outcome=async()=>{
    const writes=t.mock.method(store,'setSetting');
    const normal=await status();
    assert.ok(!writes.mock.calls.some(call=>call.arguments[0]===key),'普通状态只投影时间，不写重载账本');
    writes.mock.restore();
    const mod=await read(original);
    assert.deepEqual(mod.integrationAction,offer,'手动提示不能消耗或更换自动重载许可');
    assert.deepEqual(mod.integrationReloadOutcome,normal.integrationReloadOutcome);
    return mod.integrationReloadOutcome;
  };

  t.mock.timers.tick(1000);
  await complete('late',offeredAt-1);
  await complete('same-millisecond',offeredAt);
  assert.equal(firstCleanAt(),undefined,'完成时间必须严格晚于下发时间');
  await complete('busy',Date.now(),1);
  assert.equal(firstCleanAt(),undefined,'仍有后台任务时不能起算');
  store.rooms.setPaused(room.id,true);
  t.mock.timers.tick(1000);
  const skippedAt=Date.now();
  await complete('paused',skippedAt);
  assert.equal(firstCleanAt(),undefined,'房间暂停时不能起算');
  store.rooms.setPaused(room.id,false);
  t.mock.timers.tick(1000);
  await complete('paused',skippedAt);
  assert.equal(firstCleanAt(),undefined,'恢复后重报被跳过的同一轮不能补记');
  await advance(QUIET_MS);
  assert.equal((await outcome())?.user_step,undefined);

  const cleanAt=Date.now();
  await complete('clean',cleanAt);
  const reopened=Store.openMaintenance(path.join(broker.home,'nxbridge.db'));
  try{assert.equal(firstCleanAt(reopened),cleanAt,'完成应答返回时新连接应能读到首次空闲时间');}
  finally{reopened.close();}
  await advance(60_000);await read(original);
  store.rooms.setPaused(room.id,true);await read(original);
  await advance(120_000);await read(original);
  store.rooms.setPaused(room.id,false);await read(original);
  await advance(QUIET_MS-60_000-1);
  const early=await outcome();
  assert.equal(early?.user_step,undefined,'暂停期间不累计空闲时间');
  assert.doesNotMatch(early?.human_message??'',/\/reload-plugins/);
  t.mock.timers.tick(1);
  const due=await outcome();
  assert.equal(due?.user_step,'/reload-plugins');
  assert.match(due?.human_message??'',/已等 5 分钟.*\/reload-plugins/);
  assert.match(due?.model_message??'',/\/reload-plugins/);
});

test('宿主配置关闭后再开启，重载提示只累计启用期间的空闲时间',async t=>{
  const {broker,original,read,complete,advance}=await offeredModRoom(t);
  const setEnabled=async(enabled:boolean)=>{
    writeFileSync(path.join(broker.home,'config.toml'),'[hosts.claude]\nenabled='+enabled+'\n','utf8');
    await broker.dispatch('reload',{});
  };
  t.mock.timers.tick(1);
  await complete('clean');
  t.mock.timers.tick(10_000);
  await setEnabled(false);
  t.mock.timers.tick(30_000);
  await setEnabled(true);
  await read(original);
  await advance(QUIET_MS-10_000-1);
  assert.equal((await read(original)).integrationReloadOutcome?.user_step,undefined);
  t.mock.timers.tick(1);
  assert.equal((await read(original)).integrationReloadOutcome?.user_step,'/reload-plugins');
});

test('原窗口恢复后才收到暂停期间的首个完成事件，正常忙闲切换仍允许回执稍晚送达',async t=>{
  const {store,broker,c,room,actor,original,read,complete,submitCompletion,firstCleanAt,key}=await offeredModRoom(t);
  store.rooms.setPaused(room.id,true);
  t.mock.timers.tick(1000);
  const pausedAt=Date.now();

  t.mock.timers.tick(1000);
  store.rooms.setPaused(room.id,false);
  t.mock.timers.tick(1);
  await complete('delayed',pausedAt);
  assert.equal(firstCleanAt(),undefined,'恢复后不能补记暂停期间已经结束的轮次');

  const turnId='next',turnSeq=1;
  await read(original,{turnId,turnSeq,state:'running',lastEventAt:Date.now(),lastProgressAt:Date.now(),tools:[]});
  await broker.dispatch('peer.state',{actor:{...actor,turnId},turnSeq,state:'busy'});
  assert.equal(store.peer(c.id).state,'busy');
  t.mock.timers.tick(1000);
  const endedAt=Date.now();
  t.mock.timers.tick(1);
  await read(original,{turnId,turnSeq,state:'ready',completion:'completed',terminal:true,lastEventAt:endedAt,lastProgressAt:endedAt,tools:[]});
  assert.equal(store.peer(c.id).state,'ready');
  assert.equal(firstCleanAt(),undefined,'只更新健康状态不能替代完成回执');
  t.mock.timers.tick(1);
  await submitCompletion(turnId,endedAt);
  assert.ok(firstCleanAt()!==undefined,'正常轮末可以略早于就绪状态和完成回执');

  const writes=t.mock.method(store,'setSetting');
  for(let i=0;i<8;i++){t.mock.timers.tick(250);await read(original);}
  assert.equal(broker.pairAnomalies.evidence(store.peer(c.id),false).modSeenAt,Date.now());
  assert.ok(writes.mock.calls.filter(call=>call.arguments[0]===key).length<=1,'连续健康心跳不能逐次写入重载账本');
});

test('原窗口短暂转为托管再归还，保留版本过期时间并撤销旧许可和提示计时',async t=>{
  const {store,broker,c,original,read,advance,offer,complete,firstCleanAt,report,returnToUser}=await offeredModRoom(t);
  const staleSince=()=>broker.pairAnomalies.modEvidence(store.peer(c.id))?.since;
  const since=staleSince();
  assert.ok(since!==undefined);
  t.mock.timers.tick(1000);
  await complete('before-transfer');
  await advance(QUIET_MS);
  assert.equal((await read(original)).integrationReloadOutcome?.user_step,'/reload-plugins');
  returnToUser();
  await assert.rejects(report(offer,MOD_REVISION,{kind:'waiting'}),{code:'reload_attempt_stale'});
  const fresh=await read(original);
  assert.equal(staleSince(),since);
  assert.ok(fresh.integrationAction);
  assert.notEqual(fresh.integrationAction.attemptId,offer.attemptId);
  assert.equal(firstCleanAt(),undefined);
  t.mock.timers.tick(1000);
  await complete('after-transfer');
  assert.equal((await read(original)).integrationReloadOutcome?.user_step,undefined,'新一轮不能继承此前已满五分钟的空闲时间');
});

test('原窗口后台任务及定时任务只抑制手动提示，托管往返仍保留实际命令及终态',async t=>{
  const {store,c,original,read,advance,offer,report,complete,returnToUser}=await offeredModRoom(t);
  t.mock.timers.tick(1000);
  const completed_at=Date.now();
  await complete('clean',completed_at);
  await advance(QUIET_MS);
  assert.equal((await read(original)).integrationReloadOutcome?.user_step,'/reload-plugins');
  const background=(tasks:number,crons:number)=>store.saveEndpoint({...store.endpoint(c.id)!,nativeBackground:{tasks,crons,observedAt:Date.now()}});
  background(1,1);
  const busy=await read(original);
  assert.equal(busy.integrationReloadOutcome?.user_step,undefined);
  assert.deepEqual(busy.integrationAction,offer);
  const {leaseId:lease_id}=await report(offer,MOD_REVISION,{kind:'reserve',completed_at,lease_protocol:1});
  assert.ok(lease_id);
  assert.deepEqual(await report(offer,MOD_REVISION,{kind:'invoke',completed_at,lease_id}),{recorded:true});
  returnToUser();
  const held=await read(original);
  assert.equal(held.integrationReloadCommand?.leaseId,lease_id);
  assert.equal(held.integrationAction,undefined);
  assert.deepEqual(await report(offer,MOD_REVISION,{kind:'unavailable',completed_at,lease_id}),{recorded:true});
  background(0,0);
  returnToUser();
  const settled=await read(original);
  assert.equal(settled.integrationReloadCommand,undefined);
  assert.equal(settled.integrationAction,undefined);
  assert.equal(settled.integrationReloadOutcome?.kind,'unavailable');
});

test('Mod 缺失原生接口或收到无效响应时回退，不改写业务上下文',async()=>{
  const native=await import(pathToFileURL(path.join(PACKAGE_ROOT,'plugins/claude/hooks/mod-read.js')).href);
  for(const kind of ['missing-http','missing-clock','invalid-response']){
    const context={sessionId:'original',binding:{key:'window',epoch:'epoch'}};
    const transport={url:'http://127.0.0.1:1/mod-read',id:'a'.repeat(64),secret:'b'.repeat(64),bindingEpoch:'epoch'};
    const sdk={env:{get:async()=>undefined},clock:{now:async()=>Date.now(),...(kind==='missing-clock'?{}:{sleep:(ms:number,options:{signal:AbortSignal})=>sleep(ms,undefined,options)})},
      ...(kind==='missing-http'?{}:{http:{fetch:async()=>({status:200,text:'invalid-json'})}})};
    await native.prepareRead(sdk,context,async()=>({credential:{id:'c'.repeat(64),secret:'d'.repeat(64)}}));native.attachRead(context,transport);
    assert.deepEqual(await native.smallRead(sdk,context,'status',async()=>true),{handled:false},kind);
    assert.deepEqual(context,{sessionId:'original',binding:{key:'window',epoch:'epoch'}});
  }
});

test('Mod 响应按 UTF-8 字节限额，边界可读且超限后安静回退',async()=>{
  const native=await import(pathToFileURL(path.join(PACKAGE_ROOT,'plugins/claude/hooks/mod-read.js')).href);
  const limit=256*1024,overhead=Buffer.byteLength(JSON.stringify({text:''})),budget=limit-overhead;
  const boundary='中'.repeat(Math.floor(budget/3))+'x'.repeat(budget%3);
  for(const [value,accepted]of [[boundary,true],['x'.repeat(budget+1),false],[boundary+'中',false]] as const){
    const text=JSON.stringify({text:value}),context={sessionId:'original',binding:{key:'window',epoch:'epoch'}};
    const transport={url:'http://127.0.0.1:1/mod-read',id:'a'.repeat(64),secret:'b'.repeat(64),bindingEpoch:'epoch'};
    let requests=0,validated=0;
    const sdk={env:{get:async()=>undefined},clock:{now:async()=>Date.now(),sleep:(ms:number,options:{signal:AbortSignal})=>sleep(ms,undefined,options)},http:{fetch:async(_url:string,options:RequestInit)=>{
      requests++;assert.equal((options.headers as Record<string,string>).Authorization,'Bearer '+transport.secret);
      return{status:200,text};
    }}};
    await native.prepareRead(sdk,context,async()=>({credential:{id:'c'.repeat(64),secret:'d'.repeat(64)}}));native.attachRead(context,transport);
    const result=await native.smallRead(sdk,context,'status',async()=>{validated++;return true;});
    assert.equal(result.handled,accepted);assert.equal(validated,accepted?1:0);
    if(accepted)assert.equal(result.value.text,value);
    else{assert.deepEqual(result,{handled:false});assert.deepEqual(await native.smallRead(sdk,context,'status',async()=>true),{handled:false});}
    assert.equal(requests,1);assert.deepEqual(context,{sessionId:'original',binding:{key:'window',epoch:'epoch'}});
  }
});

test('同一份房间状态每个成员只取一次事实，单项诊断故障不掩盖其他成员的告警',async t=>{
  const temp=temporaryDirectory(),home=path.join(temp.directory,'bridge'),configHome=path.join(temp.directory,'claude');await ensureHome(home);
  const store=new Store(path.join(home,'nxbridge.db')),codex=new FakeAdapter(),claude=new FakeAdapter();
  const agy=new AgyAdapter(home,{},async()=>{throw Error('此夹具不会启动原生后台。');});
  const broker=new Broker(store,DEFAULT_CONFIG,{codex,claude,agy} as unknown as Adapters,home);
  t.after(async()=>{await broker.stop();store.close();await temp.cleanup();});
  const a=await window(home,configHome,await processIdentity(process.pid),MOD_REVISION);
  const c=store.register(registration('claude',a.record.sessionId,{cwd:configHome,endpoint:{mode:'claude-inbox',address:'inbox',epoch:'e',pid:a.pid,procStart:a.record.procStart,configHome,questionSupport:true,modVersion:VERSION,modRevision:MOD_REVISION}}));
  const x=store.register(registration('codex','remote',{cwd:configHome})),y=store.register(registration('codex','other',{cwd:configHome}));
  store.rooms.create([c.id,x.id,y.id]);broker.installRoomSupport();
  const binding=store.bindings.current(c.id)!,actor={...a.actor,binding:{key:binding.key,epoch:binding.epoch}};
  const transport=await broker.dispatch('mod.read.open',{actor,credential:a.credential}) as ModReadTransport;
  const port=broker as any,read=port.memberFacts.bind(broker),calls:string[]=[];
  t.mock.method(port,'memberFacts',(peer:typeof c,...args:unknown[])=>{calls.push(peer.id);return read(peer,...args);});
  const recovery=port.memberLifecycle.recoveryStatus.bind(port.memberLifecycle);
  const broken=t.mock.method(port.memberLifecycle,'recoveryStatus',(peer:typeof c)=>{
    if(peer.id===y.id)throw Error('隔离损坏的诊断');
    return recovery(peer);
  });
  broker.incidents.failed(x,store.endpoint(x.id),Object.assign(Error('测试告警'),{code:'codex_socket_target_missing'}));
  const fast=async()=>await (await send(transport,request(transport,'status'))).json() as any;
  const initial=await fast();
  assert.deepEqual(calls.splice(0).sort(),[c.id,x.id,y.id].sort());
  const full=broker.status(actor) as any;
  assert.deepEqual(calls.splice(0).sort(),[c.id,x.id,y.id].sort());
  for(const view of [initial,full]){
    assert.equal(view.members.find((m:any)=>m.member_id===y.id).diagnosticUnavailable,true);
    const socket=view.problems.find((p:any)=>p.member_id===x.id&&p.code==='runtime_blocked');
    assert.match(socket.en,/Codex partner protected socket.*resume the original session.*do not resend/);
    assert.match(socket.zh,/这个 Codex 窗口.*选回原会话/);
    assert.doesNotMatch(JSON.stringify(socket),/resume (?:remote|undefined|null)/);
  }
  assert.ok(full.incidents.some((i:any)=>i.peerId===x.id));
  assert.ok(!initial.incidents.some((i:any)=>i.peerId===x.id),'快速读取的原始事故仍只属于当前窗口');

  broken.mock.restore();
  const model=await broker.dispatch('status',{actor,model_view:true});
  assert.doesNotMatch(JSON.stringify(model),/resume (?:remote|undefined|null)/);
  const issues=t.mock.method(port,'integrationIssues',port.integrationIssues.bind(broker));
  const db=(store as unknown as {db:import('node:sqlite').DatabaseSync}).db,exec=t.mock.method(db,'exec',db.exec.bind(db));
  const writes=()=>exec.mock.calls.filter(call=>/^BEGIN IMMEDIATE/i.test(call.arguments[0])).length;
  store.deleteSetting('integration:'+x.id);
  const changes=()=>db.prepare('SELECT total_changes() AS n').get()!.n;
  const baseline=changes();
  assert.equal((await fast()).members.find((m:any)=>m.member_id===y.id).diagnosticUnavailable,undefined);
  assert.equal(issues.mock.calls.length,1);
  assert.deepEqual(new Set(issues.mock.calls[0]!.arguments[0]),new Set([c.id,x.id,y.id]));
  assert.equal((await send(transport,request(transport,'monitor'))).status,200);
  assert.equal(writes(),0,'平稳的房间状态和监测都只读');
  assert.equal(changes(),baseline,'缺少其他成员的接入记录也不自动提交写入');
  const room=store.cooperationFor(c.id)!;
  port.deliveryHealth.enqueue(room.id,c.id,{kind:'room:member_facts',id:'facts:gone',state:'pending',message:'离开前的成员',scope:port.roomNoticeScope(c)});
  assert.equal(port.deliveryHealth.get(room.id,c.id,'facts:gone').state,'pending');
  const before=writes();
  assert.equal((await send(transport,request(transport,'monitor'))).status,200);
  assert.equal(writes(),before+1);
  assert.equal(port.deliveryHealth.recordedNotice(room.id,c.id,'facts:gone').state,'denied','成员离开后仍结算通知');
});

test('Mod 快速读取与完整 status 的成员事实同源，状态栏读取的字段两条路径一致',async t=>{
  const temp=temporaryDirectory(),home=path.join(temp.directory,'bridge'),configHome=path.join(temp.directory,'claude');await ensureHome(home);
  const store=new Store(path.join(home,'nxbridge.db')),codex=new FakeAdapter(),claude=new FakeAdapter(),broker=new Broker(store,DEFAULT_CONFIG,{codex,claude} as unknown as Adapters,home);
  t.after(async()=>{await broker.stop();store.close();await temp.cleanup();});
  const a=await window(home,configHome,await processIdentity(process.pid));
  const c=store.register(registration('claude',a.record.sessionId,{cwd:configHome,endpoint:{mode:'claude-inbox',address:'isolated-inbox',epoch:'endpoint-105',pid:a.pid,procStart:a.record.procStart,configHome,questionSupport:true}}));
  const x=store.register(registration('codex','other',{cwd:configHome})),pair=store.pair(c.id,x.id),binding=store.bindings.current(c.id)!;
  const actor={...a.actor,binding:{key:binding.key,epoch:binding.epoch}};
  const transport=await broker.dispatch('mod.read.open',{actor,credential:a.credential}) as ModReadTransport;

  await broker.pump();
  store.setSetting('codexRecycleUserLine:'+c.id,{pairId:pair.id,incidentId:'stuck-1',line:'卡住会话的处理结果'});

  const fast=await (await send(transport,request(transport,'status'))).json() as any,full=JSON.parse(JSON.stringify(broker.status(actor)));

  for(const role of ['self','partner'])for(const field of ['state','enabled','owner','hosting','delivery_wait','delivery_mode','context_state','claude_auto_mode','recovery','partner_profile','permission_change','completion_guard'])
    assert.deepEqual(fast[role][field],full[role][field],role+'.'+field);
  assert.ok(fast.partner.partner_profile&&fast.self.enabled===true&&full.partner.enabled===true);
  assert.equal(full.partner.partner_profile.permission_change,undefined,'权限改动放在成员顶层，与读取方一致');
  assert.equal(fast.stuck_session_result,undefined);assert.equal(full.stuck_session_result,undefined);
  assert.equal(fast.native_feedback,undefined);assert.equal(full.native_feedback,undefined);
  assert.ok(store.setting('codexRecycleUserLine:'+c.id),'两条状态路径都不消费或迁移旧反馈');
  assert.ok(Buffer.byteLength(JSON.stringify(fast))<32*1024);
  store.saveEndpoint({...store.endpoint(x.id)!,epoch:'另一个活动端点'});
  assert.throws(()=>store.endpoint(x.id),{code:'ambiguous_endpoint'});
  const response=await send(transport,request(transport,'status'));
  assert.equal(response.status,200);
  for(const view of [await response.json() as any,broker.status(actor) as any]){
    assert.equal(view.partner.diagnosticUnavailable,true);
    assert.equal(view.self.state,c.state);
  }
});

test('一份托管记录无法核验时全局状态和 Mod 只标记该成员未知，其他成员继续可读',async t=>{
  const temp=temporaryDirectory(),home=path.join(temp.directory,'bridge'),configHome=path.join(temp.directory,'claude');await ensureHome(home);
  const store=new Store(path.join(home,'nxbridge.db')),codex=new FakeAdapter(),claude=new FakeAdapter(),broker=new Broker(store,DEFAULT_CONFIG,{codex,claude} as unknown as Adapters,home);
  t.after(async()=>{await broker.stop();store.close();await temp.cleanup();});
  const a=await window(home,configHome,await processIdentity(process.pid));
  const c=store.register(registration('claude',a.record.sessionId,{cwd:configHome,endpoint:{mode:'claude-inbox',address:'isolated-inbox',epoch:'endpoint-106',pid:a.pid,procStart:a.record.procStart,configHome,questionSupport:true}}));
  const x=store.register(registration('codex','other',{cwd:configHome}));store.pair(c.id,x.id);
  const binding=store.bindings.current(c.id)!,actor={...a.actor,binding:{key:binding.key,epoch:binding.epoch}};
  const transport=await broker.dispatch('mod.read.open',{actor,credential:a.credential}) as ModReadTransport;
  writeFileSync(claudeChildFile(home,c.id),'{"private":"不能进入状态的原始内容','utf8');
  const global=broker.status() as any,unavailable=global.peers.find((peer:any)=>peer.id===c.id),available=global.peers.find((peer:any)=>peer.id===x.id);
  assert.equal(unavailable.state,'unknown');assert.equal(unavailable.diagnosticUnavailable,true);assert.equal(available.state,x.state);assert.equal(available.diagnosticUnavailable,undefined);
  const response=await send(transport,request(transport,'status'));assert.equal(response.status,200);
  const fast=await response.json() as any,full=broker.status(actor) as any;
  for(const view of [fast,full]){assert.equal(view.self.state,'unknown');assert.equal(view.self.diagnosticUnavailable,true);assert.equal(view.partner.state,x.state);assert.equal(view.partner.diagnosticUnavailable,undefined);}
  assert.equal(store.peer(c.id).state,c.state,'诊断未知不能改写已存成员状态');
  assert.equal(JSON.stringify({global,fast,full}).includes('不能进入状态的原始内容'),false);
  assert.ok(store.events(0,1000).some(event=>event.type==='pump.failed'&&(event.data as {stage:string}).stage==='member_facts:'+c.id));
});

test('Mod 本人输入票据：并发重开只换一次，换密钥即撤旧读取通道，读取通道打开时记下绑定代次，时钟回拨不放大等待',async t=>{
  const read=await import(pathToFileURL(path.join(PACKAGE_ROOT,'plugins/claude/hooks/mod-read.js')).href);
  t.mock.timers.enable({apis:['Date'],now:1_000_000});
  const sdk={env:{get:async()=>undefined}};let opens=0,release!:()=>void;
  const gate=new Promise<void>(resolve=>release=resolve);
  const open=async()=>{opens++;if(opens===2)await gate;return{credential:{id:'a'.repeat(64),secret:String(opens).repeat(64)},composer:true};};
  const context={sessionId:'renew',binding:{key:'key',epoch:'E1'}};
  await read.prepareRead(sdk,context,open);assert.equal(opens,1);
  const transport={url:'http://127.0.0.1:1/mod-read',id:'b'.repeat(64),secret:'c'.repeat(64),bindingEpoch:'E1'};
  read.attachRead(context,transport);
  const state=await read.prepareRead(sdk,context,open);assert.equal(state.composerEpoch,'E1','打开读取通道时记下后台钉住的绑定代次');

  const first=read.prepareRead(sdk,context,open,{renew:true,force:true}),second=read.prepareRead(sdk,context,open,{renew:true,force:true});
  await new Promise(resolve=>setImmediate(resolve));release();await Promise.all([first,second]);
  assert.equal(opens,2,'并发重开共用同一次重开');
  assert.equal(state.credential.secret,'2'.repeat(64));assert.equal(state.transport,undefined,'同一编号换了密钥也算新票据，旧读取通道作废');
});
