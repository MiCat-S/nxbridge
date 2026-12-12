import assert from 'node:assert/strict';
import {existsSync} from 'node:fs';
import {readFile} from 'node:fs/promises';
import path from 'node:path';
import {setImmediate} from 'node:timers/promises';
import test from 'node:test';
import {decode} from '@jimp/pngjs';
import {imageProviderScope, observedClaudeImageEvidence} from '../broker/rooms/image-evidence.js';
import {ImageProbes, probeReceiver, type Receiver} from '../broker/rooms/image-probes.js';
import {activeModelInput, sessionProfileOptions} from '../hosts/agy/protocol.js';
import {nativeVisionProbe} from '../hosts/vision-probe.js';
import {Store} from '../storage/store.js';
import {registration} from './support/registration.js';
import {temporary, temporaryDirectory} from './support/temporary.js';

const baseUrl = 'https://gateway.test/v1';
const receiver: Receiver = {nativeSessionId:'session',routeGeneration:'generation',renderer:'mcp',rendererReady:true,
  model:'model-a',vision:'unknown',provider:{kind:'custom',scope:imageProviderScope('claude','anthropic',baseUrl)!}};

test('只有当前模型的单一原生输入声明能补强 ACP 通用传输能力',()=>{
  const a={value:'a',name:'one',inputModalities:['text','image']}, b={value:'b',name:'two',inputModalities:['text']};
  const read=(currentValue:string,options:unknown[])=>activeModelInput(sessionProfileOptions({configOptions:[
    {type:'select',id:'model',options,currentValue}]}));
  assert.deepEqual(read('b',[a,b]),['text']);
  assert.deepEqual(read('a',[{options:[a,b]}]),['text','image']);
  assert.equal(read('a',[a,a]),undefined);
  assert.equal(read('c',[a,b]),undefined);
  assert.deepEqual(activeModelInput(sessionProfileOptions({models:{currentModelId:'b',
    availableModels:[{modelId:'b',name:'two',input_modalities:['image']}]}})),['image']);
});

test('原生地址必须与本地环境完全一致，旧来源、其他路径、混合鉴权和未证实的运行时都不能启动', t=>{
  const home=temporary(t),store=new Store(':memory:');
  t.after(()=>store.close());
  const peer=store.register(registration('claude','session'));
  const endpoint={...store.endpoint(peer.id)!,imageReceiver:{model:receiver.model,provider_mode:'anthropic' as const,
    base_url:'https://gateway.test',base_path:'/v1' as const}};
  const current=observedClaudeImageEvidence(peer,endpoint,'mcp')!;
  assert.ok(probeReceiver(home,current,endpoint,undefined,{ANTHROPIC_BASE_URL:baseUrl+'/'})?.probe);
  assert.equal(probeReceiver(home,current,endpoint,undefined,{ANTHROPIC_BASE_URL:'https://gateway.test'})?.probe,undefined);
  assert.equal(probeReceiver(home,current,{...endpoint,imageReceiver:{...endpoint.imageReceiver,base_path:undefined}},
    undefined,{ANTHROPIC_BASE_URL:baseUrl})?.probe,undefined);
  const provider={base_url:baseUrl,wire_api:'responses'};
  const config={mcpNames:[],model_provider:'gateway',model_providers:{gateway:provider}};
  const state={model:receiver.model,providerId:'gateway',config,sessionId:'session',probeConfig:async()=>config};
  const native={id:'runtime',endpoint:'unix://local',sessionId:'session',kind:'owned' as const,state:'ready' as const,
    dedicated:true,peerId:peer.id,pid:12,procStart:'generation',configHome:home,owner:'test',executable:'codex',createdAt:1};
  const route={...endpoint,mode:'app-server' as const,runtimeId:native.id,address:native.endpoint};
  const evidence={...receiver,provider:{kind:'custom' as const,scope:imageProviderScope('codex','gateway',baseUrl)!}};
  const env={};
  assert.ok(probeReceiver(home,evidence,route,{state,native},env)?.probe);
  assert.equal(probeReceiver(home,evidence,route,{state},env)?.probe,undefined);
  assert.equal(probeReceiver(home,evidence,route,{state:{...state,probeConfig:undefined},native},env)?.probe,undefined);
  assert.equal(probeReceiver(home,evidence,route,{state:{...state,config:{...config,model_providers:{gateway:{...provider,extended:true}}}},native},env)?.probe,undefined);
});

test('占位先提交再探测，并发和重启不重复计费，失败、撤销、停机与迟到的结果保持引用',async t=>{
  const scratch=temporaryDirectory(),db=path.join(scratch.directory,'probe.db'),store=new Store(db),first=new ImageProbes(store);
  let current=store;
  t.after(async()=>{current.close();await scratch.cleanup();});
  let finish!:(value:boolean)=>void;
  const pending=new Promise<boolean>(resolve=>{finish=resolve;});
  let calls=0;
  const probe=async()=>{calls++;return pending;};
  const target={...receiver,probe};
  assert.equal(first.supported(target,false),false);
  assert.equal(first.supported({...target,vision:'unsupported'},true),false);
  assert.equal(first.supported({...target,rendererReady:false},true),false);
  assert.throws(()=>store.transaction(()=>{first.supported(target,true);throw Error('回滚');}));
  await setImmediate();
  assert.equal(calls,0);
  assert.equal(first.supported(target,true),false);
  assert.equal(new ImageProbes(store).supported(target,true),false);
  await setImmediate();
  assert.equal(calls,1);
  first.stop();
  store.close();
  const restored=new Store(db),next=new ImageProbes(restored);
  current=restored;
  finish(true);
  const success={...target,model:'model-b'};
  assert.equal(next.supported(target,true),false);
  assert.equal(next.supported(success,true),false);
  await setImmediate();
  assert.equal(next.supported({...success,routeGeneration:'new'},true),true);
  assert.equal(next.supported({...success,provider:{...receiver.provider,scope:'other'}},false),false);
  assert.equal(next.supported({...success,vision:'unsupported'},true),false);
  const rejected={...target,model:'rejected'};
  next.supported(rejected,true);
  next.reject(rejected.provider.scope,rejected.model);
  const failed={...target,model:'failed',probe:async()=>{calls++;throw Error('失败');}};
  next.supported(failed,true);
  await setImmediate();
  for(const item of [failed,rejected,target])assert.equal(next.supported(item,true),false);
  await setImmediate();
  assert.equal(calls,4);
});

for (const host of ['claude','codex'] as const) test(host+' 原生探测只传合成 PNG，核对最终答案并清理临时目录', async t=>{
  const home=temporary(t),model='sample-model',answer='013579';
  const managed=host==='codex'?{provider:'gateway',configHome:home,servers:async()=>['external']}:undefined;
  const target={managed,executable:path.join(home,host),baseUrl,host,model,pid:1,procStart:'start'};
  const signal=new AbortController().signal;
  let directory='',result=answer,extra=false;
  const run=()=>nativeVisionProbe(home,target,signal,{
    environment:host==='claude'?{ANTHROPIC_BASE_URL:baseUrl}:{},
    canonical:async file=>file,
    identity:async()=>({name:host,pid:1,parentPid:0,startedAt:'start',image:path.join(home,host)}),
    digits:()=>answer,
    execute:async(_command,args,options)=>{
      directory=options.cwd!;
      assert.ok(!args.join(' ').includes(answer));
      assert.equal(args[args.indexOf('--model')+1],model);
      let png:Buffer,events:unknown[];
      if(host==='claude'){
        assert.equal(options.env?.CLAUDE_CONFIG_DIR,directory);
        assert.ok(args.includes('--bare')&&args.includes('--no-session-persistence'));
        assert.equal(args[args.indexOf('--tools')+1],'');
        const content=JSON.parse(options.input!).message.content;
        assert.equal(content.length,2);
        assert.ok(!content[1].text.includes(answer));
        png=Buffer.from(content[0].source.data,'base64');
        events=[{type:'assistant',message:{model,content:[{type:'thinking'},{type:'text',text:result}]}},
          {type:'result',subtype:'success',is_error:false,num_turns:1,result}];
      }else{
        assert.equal(options.env?.CODEX_HOME,home);
        for(const option of ['--no-daemon','--ephemeral','features.hooks=false','features.plugins=false',
          'model_provider="gateway"','mcp_servers.external.enabled=false','history.persistence="none"'])assert.ok(args.includes(option));
        assert.ok(!args.join(' ').includes(baseUrl));
        assert.ok(!existsSync(path.join(home,'config.toml')));
        png=await readFile(args[args.indexOf('--image')+1]!);
        events=[{type:'thread.started'},{type:'turn.started'},{type:'item.started',item:{type:'reasoning'}},{type:'item.completed',item:{type:'agent_message',text:result}},{type:'turn.completed'}];
      }
      const {width,height,data}=decode(png);
      assert.ok(width>height&&data.includes(0)&&data.includes(255));
      assert.ok(!png.includes(answer));
      if(extra)events.splice(1,0,{type:'tool_use'});
      return {stdout:events.map(event=>JSON.stringify(event)).join('\n'),stderr:''};
    },
  });
  assert.equal(await run(),true);
  assert.equal(existsSync(directory),false);
  result='wrong';
  assert.equal(await run(),false);
  result=answer;extra=true;
  assert.equal(await run(),false);
});
