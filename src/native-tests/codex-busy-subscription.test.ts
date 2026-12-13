import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import path from 'node:path';
import {mkdirSync,existsSync,writeFileSync} from 'node:fs';
import {stringify} from 'smol-toml';
import {Broker,type Adapters} from '../broker/coordinator.js';
import {CodexAdapter} from '../hosts/codex/adapter.js';
import {runtimeFor} from '../hosts/managed-runtimes.js';
import {readSessionProfile} from '../hosts/codex/codex-session-profile.js';
import type {RpcMessage} from '../ipc/rpc.js';
import {DEFAULT_CONFIG} from '../config/defaults.js';
import {Store} from '../storage/store.js';
import {ensureHome} from '../ipc/home.js';
import {delay} from '../shared/time.js';
import {FakeAdapter} from '../tests/support/fake-adapter.js';
import {registration} from '../tests/support/registration.js';
import {temporaryDirectory} from '../tests/support/temporary.js';
import {releaseNativeTestLaunches} from '../tests/support/native-launch.js';
import {lifecycle} from '../tests/support/broker-fixture.js';
import {readModelBody} from './model-http-fixture.js';

test('后台长工具运行时重连，迟到的原生订阅回执只在复核后生效',{timeout:90000},async t=>{
  const temp=temporaryDirectory(),root=temp.directory,home=path.join(root,'bridge'),codexHome=path.join(root,'codex');
  mkdirSync(codexHome);await ensureHome(home);
  const entered=path.join(root,'entered'),release=path.join(root,'release'),script=path.join(root,'wait.mjs');
  writeFileSync(script,`import {writeFileSync,existsSync} from 'node:fs';
writeFileSync(${JSON.stringify(entered)},'ready');
const end=Date.now()+45000;
while(!existsSync(${JSON.stringify(release)})&&Date.now()<end)await new Promise(resolve=>setTimeout(resolve,50));
console.log("TOOL_DONE");`,'utf8');
  let requests=0;
  const model=http.createServer(async(req,res)=>{
    try{
      const body=await readModelBody(req);
      if(!req.url?.includes('/responses')){res.writeHead(200,{'content-type':'application/json'});res.end('{"data":[]}');return;}
      JSON.parse(body.toString());const id='repair-'+(++requests);
      const item=requests===1?{type:'function_call',id:'wait-tool',call_id:'wait-tool',name:'exec_command',
        arguments:JSON.stringify({cmd:'node "'+script.replaceAll('\\','/')+'"',login:false,yield_time_ms:30000})}:{id:'answer-'+id,type:'message',role:'assistant',status:'completed',content:[{type:'output_text',text:'隔离接回轮次完成 '+id}]};
      res.writeHead(200,{'content-type':'text/event-stream'});
      for(const event of [{type:'response.created',response:{id,status:'in_progress',output:[]}},{type:'response.output_item.added',output_index:0,item},
        {type:'response.output_item.done',output_index:0,item},{type:'response.completed',response:{id,status:'completed',output:[item],usage:{input_tokens:1,output_tokens:1,total_tokens:2}}}])
        res.write('data: '+JSON.stringify(event)+'\n\n');
      res.end();
    }catch(error){res.writeHead(500);res.end(String(error));}
  });
  await new Promise<void>(resolve=>model.listen(0,'127.0.0.1',resolve));
  writeFileSync(path.join(codexHome,'config.toml'),stringify({model:'gpt-5.1-codex',model_provider:'repair_local',model_reasoning_effort:'high',
    approval_policy:'never',sandbox_mode:'danger-full-access',web_search:'disabled',check_for_update_on_startup:false,analytics:{enabled:false},
    features:{apps:false,remote_plugin:false,code_mode:false},model_providers:{repair_local:{name:'本地接回验收',
      base_url:'http://127.0.0.1:'+(model.address() as {port:number}).port+'/v1',wire_api:'responses',requires_openai_auth:false}}}),'utf8');
  const config={...DEFAULT_CONFIG,implicit:'never' as const,codexHome,...(process.env.NXBRIDGE_TEST_CODEX_BINARY?{codexBinary:process.env.NXBRIDGE_TEST_CODEX_BINARY}:{})};
  const database=path.join(home,'repair-test.sqlite');let store=new Store(database),codex=new CodexAdapter(config,home),broker=new Broker(store,config,{codex,claude:new FakeAdapter()} as unknown as Adapters,home);
  t.after(async()=>{
    writeFileSync(release,'ok');await broker.stop();
    assert.deepEqual(await releaseNativeTestLaunches(home,()=>true),[]);
    model.closeAllConnections();await new Promise<void>(resolve=>model.close(()=>resolve()));store.close();await temp.cleanup();
  });
  const wait=async(check:()=>boolean|Promise<boolean>,description:string,timeout=15000)=>{
    const deadline=Date.now()+timeout;while(!await check()){assert.ok(Date.now()<deadline,description);await delay(40);}
  };
  const x=store.placeholder('codex',root),c=store.register(registration('claude','repair-native-partner',{cwd:root}));store.pair(c.id,x.id);
  const modelProfile=codex.modelProfile;codex.modelProfile=member=>({...modelProfile(member),effort:'high',serviceTier:'default'});
  const created=await codex.create(x,undefined,undefined,'bypass');store.adopt(x.id,created);
  const peer=()=>store.peer(x.id),endpoint=()=>store.endpoint(x.id)!,id=peer().sessionId!,address=endpoint().address;
  const initial=runtimeFor(home,{endpoint:address})!.value;
  await codex.wake(peer(),endpoint(),undefined,undefined,'运行隔离长工具');
  await wait(()=>existsSync(entered),'原生长工具未启动');
  const original=await codex.connect(address);
  const file=(await original.request('thread/read',{threadId:id,includeTurns:false})).thread.path;
  const saved=await readSessionProfile(file,id);
  original.close();
  assert.equal(store.endpoint(x.id),undefined);
  await broker.stop();
  codex=new CodexAdapter(config,home);broker=new Broker(store,config,{codex,claude:new FakeAdapter()} as unknown as Adapters,home);
  const rpc=await codex.connect(address),receive=rpc.receive.bind(rpc),send=rpc.request.bind(rpc);
  let late:RpcMessage|undefined,resumes=0;
  t.mock.method(rpc,'receive',(message:RpcMessage,measurement?:{bytes:number;parseMs:number})=>{
    if(message.result?.thread?.id===id&&message.result.approvalPolicy!==undefined){late=message;return;}
    receive(message,measurement);
  });
  t.mock.method(rpc,'request',(method:string,params?:unknown,options?:Parameters<typeof send>[2])=>{
    if(method==='thread/resume'){resumes++;return send(method,params,{...options,timeout:300});}
    return send(method,params,options);
  });
  const coordinator=lifecycle(broker);
  await coordinator.schedulePairedRecovery(x.id,true);
  assert.equal(resumes,1,JSON.stringify({peer:peer(),events:store.events(0,100).slice(-6)}));
  await wait(()=>!!late,'订阅未收到原生响应');
  assert.equal(codex.hasSubscription(peer(),endpoint()),false);
  assert.equal(runtimeFor(home,{endpoint:address})!.value.subscriptionRepair?.outcome,'pending');
  receive(late!);
  assert.equal(codex.hasSubscription(peer(),endpoint()),false);
  await wait(async()=>{await coordinator.schedulePairedRecovery(x.id,true);return codex.hasSubscription(peer(),endpoint());},'迟到回执没有通过重新核验');
  assert.equal(resumes,1);assert.equal(requests,1);assert.equal(peer().state,'busy');
  assert.equal(runtimeFor(home,{endpoint:address})!.value.subscriptionRepair,undefined);

  rpc.close();
  const dropped=await codex.connect(address),forward=dropped.receive.bind(dropped),submit=dropped.request.bind(dropped);
  let lost=0;
  t.mock.method(dropped,'receive',(message:RpcMessage,measurement?:{bytes:number;parseMs:number})=>{
    if(message.result?.thread?.id===id&&message.result.approvalPolicy!==undefined){lost++;return;}
    forward(message,measurement);
  });
  t.mock.method(dropped,'request',(method:string,params?:unknown,options?:Parameters<typeof submit>[2])=>
    submit(method,params,method==='thread/resume'?{...options,timeout:300}:options));
  await wait(async()=>{await coordinator.schedulePairedRecovery(x.id,true);return lost===1;},'断线后的订阅未发起');
  assert.equal(runtimeFor(home,{endpoint:address})!.value.subscriptionRepair?.outcome,'pending');

  let offset=31000;
  const now=Date.now,clock=t.mock.method(Date,'now',()=>now()+offset);
  const recoveryClock=t.mock.method((broker as any).managedRecovery,'now',Date.now);
  await coordinator.schedulePairedRecovery(x.id,true);
  await wait(()=>runtimeFor(home,{endpoint:address})!.value.subscriptionRepair?.outcome==='closed','原生连接未自动关闭或未结算');
  assert.equal(dropped.closed,true);
  assert.equal(lost,1);
  offset+=31000;
  await wait(async()=>{await coordinator.schedulePairedRecovery(x.id,true);return !!endpoint()&&codex.hasSubscription(peer(),endpoint());},'丢失回执的连接关闭后未能接回');
  recoveryClock.mock.restore();clock.mock.restore();
  assert.equal(requests,1);
  assert.equal(runtimeFor(home,{endpoint:address})!.value.subscriptionRepair,undefined);
  const after=await readSessionProfile(file,id);
  assert.deepEqual(after.settings,saved.settings);assert.equal(after.settingsOffset,saved.settingsOffset);
  writeFileSync(release,'ok');
  await wait(()=>peer().state==='ready'&&requests===2,'原轮次未正常完成');
  assert.equal(runtimeFor(home,{endpoint:address})!.value.procStart,initial.procStart);
  assert.equal(peer().sessionId,id);
});
