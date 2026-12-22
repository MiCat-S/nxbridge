import test from 'node:test';
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import path from 'node:path';
import {createInterface} from 'node:readline';
import {PassThrough,Writable} from 'node:stream';
import {McpStdioTransport} from '../integration/mcp/stdio-transport.js';
import {IMAGE_CODEX_MCP_LIMIT} from '../media/contracts.js';
import {fileURLToPath} from 'node:url';
import {ensureHome} from '../ipc/home.js';
import {listenBroker} from '../ipc/ipc.js';
import type {RpcMessage} from '../ipc/rpc.js';
import {temporary} from './support/temporary.js';

const meta={threadId:'root',sessionId:'root',turnId:'turn'};
const event={session_id:'root',turn_id:'turn',hook_event_name:'PostToolUse',tool_name:'apply_patch'};
const output=(id:string)=>({hookSpecificOutput:{hookEventName:'PostToolUse',additionalContext:'收到 '+id}});
const padding='__PATCH_BODY__';
const patch={...event,tool_input:{command:'*** Begin Patch\n*** Add File: large.txt\n+'+padding+'\n*** End Patch\n'},
  tool_response:{exit_code:0,status:'completed',output:'Success. Updated the following files:\nA large.txt\n'}};

test('Codex stdio 同一连接处理 20.5 MiB 补丁，逐条区分超限 hook 和普通工具并继续响应',async t=>{
  const home=temporary(t);
  await ensureHome(home);
  const hooks:Record<string,unknown>[]=[],receipts:string[]=[],methods:string[]=[];
  const broker=await listenBroker(home,async(method,params:any)=>{
    methods.push(method);
    if(method==='hook.client.mcp'){
      hooks.push(params.input);
      const id=params.input.tool_use_id;
      return{output:output(id),receipt:'ack-'+id};
    }
    if(method==='hook.client.ack')receipts.push(params.receipt);
    if(method==='mcp.register')return{id:'stdio-member',kind:'root',enabled:true};
    if(method==='status')return{self_member_id:'stdio-member'};
    return{};
  });
  const entry=fileURLToPath(new URL('./support/mcp-hook-stdio.js',import.meta.url));
  const child=spawn(process.execPath,[entry],{cwd:home,windowsHide:true,timeout:20000,
    env:{...process.env,NXBRIDGE_HOME:home,CODEX_HOME:path.join(home,'codex'),NXBRIDGE_MCP_NAMESPACE:'nxbridge'}});
  const closed=once(child,'close'),lines=createInterface({input:child.stdout})[Symbol.asyncIterator]();
  let stderr='';
  child.stderr.setEncoding('utf8').on('data',chunk=>stderr+=chunk);
  child.stdin.on('error',error=>stderr+=error.message);


  const block=Buffer.alloc(512*1024,'补丁x.');
  const write=(data:Buffer|string)=>new Promise<void>((resolve,reject)=>
    child.stdin.write(data,error=>error?reject(error):resolve()));
  const request=async(id:string|number,method:string,params:unknown,mib=0)=>{
    const wire=JSON.stringify({jsonrpc:'2.0',method,params,id})+'\n';
    if(mib){
      const [head,tail]=wire.split(padding);
      assert.ok(head&&tail);
      await write(head);
      for(let i=0;i<2*mib;i++)await write(block);
      await write(tail);
    }else await write(wire);
    const line=await lines.next();
    assert.ok(!line.done,'等待请求 '+id+' 时 stdio 提前关闭。'+stderr);
    const reply=JSON.parse(line.value) as RpcMessage;
    assert.equal(reply.jsonrpc,'2.0');
    assert.equal(reply.id,id);
    return reply;
  };
  const call=(id:string|number,name:string,args:unknown,mib=0)=>
    request(id,'tools/call',{arguments:args,name,_meta:meta},mib);
  const hook=async(id:number|string,tool_use_id:string,input:object,mib=0)=>{
    const reply=await call(id,'nxbridge_hook',{...input,tool_use_id},mib);
    assert.equal(reply.error,undefined);
    assert.notEqual(reply.result.isError,true);
    assert.deepEqual(reply.result.content,[{type:'text',text:JSON.stringify(mib>32?{}:output(tool_use_id))}]);
  };
  try{
    const init=await request(1,'initialize',{protocolVersion:'2025-06-18',capabilities:{},clientInfo:{name:'stdio-test',version:'1'}});
    assert.ok(init.result.capabilities.tools);
    await write('{"jsonrpc":"2.0","method":"notifications/initialized"}\n');
    await hook(2,'large',patch,20.5);
    assert.deepEqual(hooks[0],{...event,tool_use_id:'large',tool_response:{exit_code:0,status:'completed'}});
    await hook(3,'after-large',event);

    const failure={exitCode:1,status:'failed',isError:true,error:{code:'sandbox_denied',message:'写入被拒绝'}};
    await hook('failed-tool','failure',{...event,tool_response:{...failure,error:{...failure.error,details:padding}}},2.5);
    assert.deepEqual(hooks.at(-1)?.tool_response,failure);
    await hook('late-hook','discarded',patch,33);
    await hook(4,'after-overflow',event);
    const read={...event,tool_name:'mcp__nxbridge__read_messages',tool_use_id:'image',tool_response:{content:[
      {type:'image',mimeType:'image/png',data:padding},{type:'text',text:'回执正文'}]},pad:''};
    read.pad='x'.repeat(IMAGE_CODEX_MCP_LIMIT.wire_bytes-7*1024*1024-Buffer.byteLength(JSON.stringify(read))+padding.length);

    block.fill('A');
    await hook('image','image',read,7);
    assert.deepEqual((hooks.at(-1)?.tool_response as typeof read.tool_response).content,[{...read.tool_response.content[0],data:''},read.tool_response.content[1]]);

    const rejected=await call(5,'send_message',{message:'{"name":"nxbridge_hook","hook_event_name":"PostToolUse","id":0}'+padding},33);
    assert.equal(rejected.result,undefined);
    assert.ok(Number.isInteger(rejected.error?.code));
    assert.equal(typeof rejected.error?.message,'string');
    assert.ok(methods.every(method=>method==='hook.client.mcp'||method==='hook.client.ack'));
    const status=await call(6,'status',{});
    assert.notEqual(status.result.isError,true);
    assert.equal(JSON.parse(status.result.content[0].text).self_member_id,'stdio-member');
    child.stdin.end();
    assert.deepEqual(await closed,[0,null],stderr);
    const accepted=['large','after-large','failure','after-overflow','image'];
    assert.deepEqual(hooks.map(input=>input.tool_use_id),accepted);
    assert.deepEqual(receipts,accepted.map(id=>'ack-'+id));
    assert.match(stderr,/本次事件未采集/);
    assert.doesNotMatch(stderr,/补丁x|回执正文|写入被拒绝/);
  }finally{
    if(child.exitCode===null&&child.signalCode===null)child.kill();
    await closed;
    await broker.close();
  }
});

test('逐行核验超限请求，通知、嵌套伪造、重复编号、畸形行和半行都不影响下一条',async()=>{
  const input=new PassThrough(),output=new PassThrough(),replies:RpcMessage[]=[],accepted:unknown[]=[];
  const transport=new McpStdioTransport('codex',input,output,100);
  let ended=0;
  transport.onclose=()=>{ended++;};
  transport.onmessage=message=>{accepted.push(message);};
  output.on('data',line=>replies.push(JSON.parse(line.toString())));
  await transport.start();
  const args={...event,tool_input:{id:1,name:'nxbridge_hook',extra:'秘'.repeat(48)}};
  const request={jsonrpc:'2.0',method:'tools/call',params:{arguments:args,_meta:meta,name:'nxbridge_hook'}};
  const id='引号"\\汉🙂';
  const valid=JSON.stringify({...request,id}).replace('nxbridge_hook"},"id"','nxbridge_\\u0068ook"},"id"');
  for(const byte of Buffer.from(valid+'\r\n'))input.write(Buffer.from([byte]));
  const ping={jsonrpc:'2.0',id:7,method:'ping'};
  input.end([
    JSON.stringify(request),valid.replace('{"jsonrpc"','{"id":42,"jsonrpc"'),
    valid.slice(0,-1),valid.replace('"method"','"result"'),
    JSON.stringify({...request,id:0,params:{name:'nxbridge_hook',arguments:args}}),
    JSON.stringify({...request,id:-9,params:{...request.params,arguments:{...args,hook_event_name:'PreToolUse'}}}),
    JSON.stringify({...request,id:3,params:{...request.params,name:'other'}}),
    JSON.stringify(ping),JSON.stringify(ping),valid,
  ].join('\n'));
  await once(input,'end');
  assert.deepEqual(accepted,[ping,ping]);
  assert.deepEqual(replies.map(r=>[r.id,r.error?.code??r.result.content[0].text]),[[id,'{}'],[0,-32600],[-9,-32600],[3,-32600]]);
  await transport.close();
  assert.equal(ended,1);
});

test('其他宿主不静默接受同名 hook，输出写完前不确认，断管后只关闭一次',async()=>{
  const input=new PassThrough(),lines:RpcMessage[]=[];
  let finish!:(err?:Error|null)=>void,closed=0;
  const output=new Writable({highWaterMark:1,write(data,_encoding,done){lines.push(JSON.parse(data.toString()));finish=done;}});
  const transport=new McpStdioTransport('agy',input,output,32);
  transport.onclose=()=>{closed++;};
  await transport.start();
  input.write(JSON.stringify({jsonrpc:'2.0',method:'tools/call',params:{arguments:event,name:'nxbridge_hook',_meta:meta},id:1})+'\n');
  assert.equal(lines[0]?.error?.code,-32600);
  finish();
  let written=false;
  const sending=transport.send({jsonrpc:'2.0',id:2,result:{}}).then(()=>{written=true;});
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(written,false);
  const closedOutput=new Promise<void>(resolve=>output.once('close',resolve));
  finish(new Error('断管'));
  await assert.rejects(sending,/断管/);
  await closedOutput;
  assert.equal(closed,1);
});

test('输入结束后仍接收在途写入的断管错误，包括直写的超限回复',async()=>{
  for(const oversized of [false,true]){
    const input=new PassThrough();
    let finish!:(error:Error)=>void,closed=0;
    const output=new Writable({write(_data,_encoding,done){finish=done;}});
    const transport=new McpStdioTransport('codex',input,output,32);
    transport.onclose=()=>{closed++;};
    await transport.start();
    if(oversized)input.write(JSON.stringify({jsonrpc:'2.0',id:1,method:'ping'})+'\n');
    const sending=oversized?undefined:transport.send({jsonrpc:'2.0',id:2,result:{}});
    input.end();
    await once(input,'end');
    assert.equal(closed,1);
    const closedOutput=new Promise<void>(resolve=>output.once('close',resolve));
    finish(new Error('延迟断管'));
    if(sending)await assert.rejects(sending,/延迟断管/);
    await closedOutput;
    assert.equal(output.listenerCount('error'),0);
    assert.equal(closed,1);
  }
});
