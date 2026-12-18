import test from 'node:test';
import assert from 'node:assert/strict';
import {EventEmitter,once} from 'node:events';
import {mkdirSync,writeFileSync} from 'node:fs';
import http,{type ServerResponse} from 'node:http';
import type {AddressInfo} from 'node:net';
import path from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {stringify} from 'smol-toml';
import {TurnHealthTracker} from '../broker/health/turn-health.js';
import {DEFAULT_CONFIG} from '../config/defaults.js';
import {connectAppServer} from '../hosts/codex/adapter.js';
import {codexServerVersion} from '../hosts/codex/codex-client-identity.js';
import {readCodexThread} from '../hosts/codex/codex-evidence.js';
import {codexParent} from '../hosts/codex/codex-lineage.js';
import {codexHttpStatus,CodexModelRequests,type ModelRequestStatus,providerBlocked,withModelRequest} from '../hosts/codex/codex-model-request.js';
import {loadedCodexThreads} from '../hosts/codex/codex-runtime-work.js';
import {codexThreadIdle} from '../hosts/codex/codex-thread-state.js';
import type {RpcClient,RpcMessage} from '../ipc/rpc.js';
import {resolveCli} from '../process/host-command.js';
import {processOwnershipEnvironment} from '../process/owned-processes.js';
import {nativeDescendant} from '../process/process.js';
import {waitForAppServer} from '../tests/support/app-server-ready.js';
import {releaseNativeTestLaunches,startNativeTestHost} from '../tests/support/native-launch.js';
import {temporaryDirectory} from '../tests/support/temporary.js';
import {readModelBody} from './model-http-fixture.js';

const rootModel='gpt-5.1-codex',childModel='gpt-6-sol';
const original='隔离子任务 RETRY_CHILD_ORIGINAL',continuation='继续原任务 RETRY_CHILD_CONTINUE';
const successor='独立的后继任务 RETRY_CHILD_SUCCESSOR';

interface Trial {
  tag:string;subscribed:boolean;attempts:number;continued:number;
  parent?:{response:ServerResponse;agentId?:string};
  first?:ServerResponse;later?:ServerResponse;spawned?:boolean;released?:boolean;
}

function spawnCall(tools:any[],tag:string){
  for(const entry of tools){
    const namespace=entry.type==='namespace'?entry.name:undefined;
    const spawn=(namespace?entry.tools:[entry]).find((tool:any)=>/(?:^|\.)spawn_agent$/.test(tool.name));
    if(!spawn)continue;
    const v2=(spawn.parameters??spawn.input_schema)?.required?.includes('task_name');
    return{type:'function_call',id:tag,call_id:tag,name:spawn.name,namespace,
      arguments:JSON.stringify({message:original+' '+tag,model:childModel,...(v2?{task_name:'retry_child',fork_turns:'none'}:{fork_context:false})})};
  }
  assert.fail('原生父线程没有提供 spawn_agent 工具');
}

function respond(res:ServerResponse,id:string,output:string|object){
  const item=typeof output==='string'?{type:'message',id:'msg-'+id,role:'assistant',status:'completed',content:[{type:'output_text',text:output}]}:output;
  res.writeHead(200,{'content-type':'text/event-stream'});
  for(const event of [
    {type:'response.created',response:{id,status:'in_progress',output:[]}},
    {type:'response.output_item.added',output_index:0,item},
    {type:'response.output_item.done',output_index:0,item},
    {type:'response.completed',response:{id,status:'completed',output:[item],usage:{input_tokens:10,output_tokens:5,total_tokens:15}}},
  ])res.write('data: '+JSON.stringify(event)+'\n\n');
  res.end();
}

test('原生 Codex 在子代理连续收到 503 时只中断目标轮次，并在同一子线程保留任务继续执行',
  {timeout:80000,skip:process.platform!=='linux'&&'本用例使用 Linux 隔离宿主和 Unix 套接字'},async t=>{
  const temp=temporaryDirectory(),cwd=temp.directory,home=path.join(cwd,'bridge'),codexHome=path.join(cwd,'codex');
  const endpoint='unix://'+path.join(cwd,'retry.sock'),health=new TurnHealthTracker(),events:RpcMessage[]=[];
  const progress=new EventEmitter();
  let failure:unknown,rpc:RpcClient|undefined,stderr='';

  const trials:Trial[]=[
    {tag:'retry_direct',subscribed:false,attempts:0,continued:0},
    {tag:'retry_attached',subscribed:true,attempts:0,continued:0},
  ];
  const fail=(error:unknown)=>{failure??=error;progress.emit('change');};
  const unavailable=(trial:Trial,res:ServerResponse)=>{
    trial.attempts++;
    res.writeHead(503,{'content-type':'application/json'});
    res.end(JSON.stringify({error:{message:'隔离服务暂不可用',type:'server_error'}}));
    progress.emit('change');
  };
  const model=http.createServer(async(req,res)=>{
    try{
      const bytes=await readModelBody(req);
      if(!req.url?.includes('/responses')){res.writeHead(200,{'content-type':'application/json'});res.end('{"data":[]}');return;}
      const body=JSON.parse(bytes.toString('utf8')),input=JSON.stringify(body.input);
      const trial=trials.find(row=>input.includes(row.tag));
      assert.ok(trial,'模型请求缺少隔离任务标记');
      if(body.model===childModel){
        assert.ok(input.includes(original),'子代理采样缺少原始任务');
        if(input.includes(successor)){
          assert.ok(!trial.later,'后继轮次重复采样');
          trial.later=res;progress.emit('change');
        }else if(input.includes(continuation)){
          trial.continued++;
          respond(res,trial.tag+'-continued','子代理已继续原任务');
        }else if(!trial.first){

          trial.first=res;progress.emit('change');
        }else unavailable(trial,res);
        return;
      }
      assert.equal(body.model,rootModel);
      if(!trial.spawned){trial.spawned=true;respond(res,trial.tag+'-spawn',spawnCall(body.tools,trial.tag));return;}
      if(trial.released){respond(res,trial.tag+'-result','已收到子代理结果');return;}
      const result=body.input.find((row:any)=>row.type==='function_call_output'&&row.call_id===trial.tag);
      assert.ok(result,'父线程没有收到原生子代理启动结果');
      const output=JSON.parse(result.output);
      assert.ok(output.agent_id||output.id||output.task_name,'原生子代理启动失败 '+result.output);
      assert.ok(!trial.parent,'父线程重复请求了已挂起的采样');
      trial.parent={response:res,agentId:output.agent_id??output.id};
      progress.emit('change');
    }catch(error){fail(error);res.destroy();}
  });
  t.after(async()=>{
    rpc?.close();
    try{assert.deepEqual(await releaseNativeTestLaunches(home),[]);}
    finally{
      model.closeAllConnections();
      if(model.listening)await new Promise<void>(resolve=>model.close(()=>resolve()));
      await temp.cleanup();
    }
  });
  mkdirSync(home);mkdirSync(codexHome);
  model.listen(0,'127.0.0.1');await once(model,'listening');
  writeFileSync(path.join(codexHome,'config.toml'),stringify({
    model:rootModel,model_provider:'retry_local',model_reasoning_effort:'low',approval_policy:'never',sandbox_mode:'read-only',
    web_search:'disabled',check_for_update_on_startup:false,analytics:{enabled:false},
    features:{multi_agent:true,multi_agent_v2:false,apps:false,remote_plugin:false,daemon_auto_start:false,code_mode:{enabled:false}},
    model_providers:{retry_local:{name:'本地子代理重试验收',base_url:'http://127.0.0.1:'+(model.address() as AddressInfo).port+'/v1',
      wire_api:'responses',requires_openai_auth:false,request_max_retries:1,stream_max_retries:10}},
  }),'utf8');
  const env={...processOwnershipEnvironment(),PATH:process.env.PATH,HOME:cwd,CODEX_HOME:codexHome,NXBRIDGE_HOME:home,LANG:'C.UTF-8'};
  const executable=resolveCli('codex',process.env.NXBRIDGE_TEST_CODEX_BINARY,env);
  const {child,record}=await startNativeTestHost({executable,cwd,env,configHome:codexHome},['app-server','--listen',endpoint],
    {home,stdio:['ignore','ignore','pipe']});
  child.stderr!.on('data',chunk=>stderr=(stderr+chunk).slice(-1500));
  const client=rpc=await waitForAppServer(child,signal=>connectAppServer(endpoint,{...DEFAULT_CONFIG,codexHome},undefined,home,{signal}),()=>stderr);
  const native=await nativeDescendant(child.pid!,'codex',0,endpoint,record);
  const deadline=performance.now()+35000,signal=AbortSignal.timeout(35000);
  client.on('notification',(event:RpcMessage)=>{
    health.observe(endpoint,event);
    if(event.method==='error'||event.method==='turn/completed'){events.push(event);progress.emit('change');}
  });
  client.on('request',(event:RpcMessage)=>fail(Error('出现意外的原生交互 '+event.method)));
  client.once('disconnected',()=>fail(Error('隔离宿主断开 '+stderr)));
  async function waitFor<T>(description:string,read:()=>T|undefined):Promise<T>{
    for(;;){
      if(failure)throw failure;
      const value=read();if(value!==undefined)return value;
      try{await once(progress,'change',{signal});}
      catch(error){throw new Error(description+'，本地 503 次数 '+trials.map(row=>row.attempts).join('/')+'，末次通知 '+JSON.stringify(events.at(-1)?.params??null).slice(0,500),{cause:error});}
    }
  }
  const read=(threadId:string,progress=false)=>readCodexThread(client,threadId,{deadline,observeTurn:true,requireSummary:true,progress});
  const start=async(threadId:string,text:string):Promise<string>=>{
    const {turn}=await client.request('turn/start',{threadId,input:[{type:'text',text,text_elements:[]}]},{mutation:true,timeout:5000});
    assert.ok(turn.id);return turn.id;
  };
  const completed=(threadId:string,turnId:string)=>waitFor('未收到原生结束事件 '+turnId,()=>events.find(event=>
    event.method==='turn/completed'&&event.params.threadId===threadId&&event.params.turn.id===turnId));
  async function terminal(threadId:string,turnId:string,status:'completed'|'interrupted',subscribed:boolean){

    if(subscribed)assert.equal((await completed(threadId,turnId)).params.turn.status,status);
    const end=Math.min(deadline,performance.now()+8000);
    let firstMismatch:unknown;
    for(;;){
      if(failure)throw failure;
      const thread=await read(threadId),last=thread.turns?.at(-1);
      if(last?.id===turnId&&codexThreadIdle(thread)&&last.status===status){
        if(firstMismatch)t.diagnostic(JSON.stringify({firstMismatch,settled:status,turnId}));
        return thread;
      }
      const summary={threadId,turnId,want:status,latest:last?.id,actual:last?.status,thread:thread.status};
      if(last?.id===turnId&&codexThreadIdle(thread))firstMismatch??=summary;
      assert.ok(performance.now()<end,'未确认子线程终态 '+JSON.stringify({...summary,firstMismatch,
        turns:thread.turns?.slice(-3).map(turn=>[turn.id,turn.status]),continued:trials.map(trial=>trial.continued),
        events:events.filter(event=>event.method==='turn/completed'&&event.params.threadId===threadId)
          .map(event=>[event.params.turn?.id,event.params.turn?.status])}));
      await delay(100);
    }
  }
  for(const trial of trials)await t.test(trial.subscribed?'订阅子线程后核对原生通知和后继轮次':'只订阅根线程，通过加载列表和轮次概要控制子代理',async phase=>{
    const {subscribed,tag}=trial,known=await loadedCodexThreads(client,deadline);
    const {thread:root}=await client.request('thread/start',{cwd,approvalPolicy:'never',sandbox:'read-only'},{mutation:true,timeout:5000});
    const rootTurn=await start(root.id,'生成一个独立子代理执行隔离任务 '+tag);
    const held=await waitFor('未取得子代理启动结果',()=>trial.parent);
    const initial=await waitFor('子代理未发起模型请求',()=>trial.first);

    const loaded=await loadedCodexThreads(client,deadline);
    assert.ok(loaded.has(root.id));
    const children=[...loaded].filter(id=>id!==root.id&&!known.has(id));
    assert.equal(children.length,1);
    const childId=children[0]!;
    if(held.agentId)assert.equal(held.agentId,childId);
    if(subscribed){
      const attached=await client.request('thread/resume',{threadId:childId,excludeTurns:true},{mutation:true,timeout:5000});
      assert.equal(attached.thread.id,childId);
      assert.equal(codexParent(attached.thread),root.id);
    }
    const firstRead=await read(childId,true),turnId=firstRead.turns?.at(-1)?.id;
    assert.equal(codexParent(firstRead),root.id);
    assert.ok(typeof turnId==='string'&&turnId.length);
    health.read(endpoint,firstRead);
    unavailable(trial,initial);
    const retry=()=>events.find(event=>event.method==='error'&&event.params.threadId===childId&&
      event.params.turnId===turnId&&event.params.willRetry===true);
    if(subscribed){
      await waitFor('没有收到目标子代理的原生重试事件',()=>trial.attempts>=2?retry():undefined);
      assert.equal(health.get(endpoint,childId)?.state,'networkRetrying');
    }else{

      await waitFor('未订阅的子代理没有持续重试',()=>trial.attempts>=3?true:undefined);
    }
    const busy=await read(childId,true);
    assert.equal(codexParent(busy),root.id);
    assert.equal(busy.status?.type,'active');
    assert.equal(busy.turns?.at(-1)?.id,turnId);
    assert.equal(busy.turns?.at(-1)?.status,'inProgress');
    const observed=health.read(endpoint,busy)!;
    if(!subscribed){

      const until=Math.min(deadline,performance.now()+10000);
      let request:ModelRequestStatus|undefined;
      for(;;){
        if(failure)throw failure;
        request=new CodexModelRequests().read(codexHome,childId,turnId,native.pid);
        if((request&&request.at>=observed.lastProgressAt)||performance.now()>=until)break;
        await delay(200);
      }
      const blocked=providerBlocked(withModelRequest(observed,request));
      phase.diagnostic(JSON.stringify({childId,turnId,source:request?.source??null,statusCode:request?.statusCode??null,blocked}));
      await phase.test('生产日志读取器按原生进程、子线程和当前轮次确认 503 重试',()=>{
        assert.partialDeepStrictEqual(request,{source:'native-log',state:'retrying',kind:'http',statusCode:503});
        assert.ok(blocked);
      });
    }
    const notice=retry(),error=notice?.params.error,info=error?.codexErrorInfo,statusCode=codexHttpStatus(error);
    phase.diagnostic(JSON.stringify({subscribed,willRetry:notice?.params.willRetry??false,
      codexErrorInfo:info&&typeof info==='object'?Object.keys(info):info??null,statusCode:statusCode??null,progressEvidence:busy.progressEvidence}));
    if(statusCode!=null)assert.equal(statusCode,503);
    assert.equal(busy.progressEvidence,true,'原生轮次概要须能补查当前条目');
    await client.request('turn/interrupt',{threadId:childId,turnId},{mutation:true,timeout:10000});
    const stopped=await terminal(childId,turnId,'interrupted',subscribed);
    assert.equal(codexParent(stopped),root.id);
    const before=trial.attempts,parentTurn=(await read(root.id)).turns?.at(-1);
    assert.equal(parentTurn?.id,rootTurn);
    assert.equal(parentTurn?.status,'inProgress','子代理中断不能结束仍在等待模型响应的父轮次');
    phase.diagnostic(JSON.stringify({version:codexServerVersion(client),subscribed,rootTurn,childId,turnId,attempts:before,child:'interrupted',parent:'inProgress'}));

    const next=await start(childId,continuation);
    assert.notEqual(next,turnId);
    phase.diagnostic(JSON.stringify({subscribed,turnId,next,continued:trial.continued}));
    const resumed=await terminal(childId,next,'completed',subscribed);
    assert.equal(codexParent(resumed),root.id);
    assert.deepEqual(resumed.turns?.slice(-2).map(turn=>[turn.id,turn.status]),[[turnId,'interrupted'],[next,'completed']]);
    trial.released=true;respond(held.response,tag+'-end','父代理任务完成');
    assert.equal((await completed(root.id,rootTurn)).params.turn.status,'completed');
    assert.equal(trial.attempts,before,'中断后旧子轮仍在重试');
    assert.equal(trial.continued,1,'原任务只能续跑一次');
    if(failure)throw failure;
    phase.diagnostic(JSON.stringify({subscribed,childId,next,originalContext:true,continued:trial.continued,parent:'completed',realModelCalls:0}));
    if(!subscribed)return;


    await phase.test('向同一子线程发送已经结束的旧轮次编号，不得中断后继任务',async probe=>{
      const current=await start(childId,successor);
      const pending=await waitFor('没有收到后继任务请求',()=>trial.later);
      const active=(await read(childId)).turns?.at(-1);
      assert.equal(active?.id,current);
      assert.notEqual(current,turnId);
      assert.equal(active?.status,'inProgress');
      let reply='acknowledged';
      try{await client.request('turn/interrupt',{threadId:childId,turnId},{mutation:true,timeout:5000});}
      catch(error){
        const code=String((error as {code?:unknown}).code);
        if(code!=='-32600'&&code!=='-32602')throw error;
        reply=code;
      }
      if(!pending.destroyed)respond(pending,'child-successor','后继任务完成');
      const status=(await completed(childId,current)).params.turn.status;
      probe.diagnostic(JSON.stringify({version:codexServerVersion(client),childId,stale:turnId,current,reply,status}));
      assert.equal(status,'completed','原生宿主将旧轮次的中断请求应用到了后继任务');
      assert.equal((await read(childId)).turns?.at(-1)?.status,'completed');
    });
  });
});
