import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { writeFileSync } from 'node:fs';
import { McpHook } from '../integration/hooks/mcp-hook.js';
import { codexHookContext } from '../hosts/codex/codex-hook-context.js';
import { t3DesktopHome, t3DesktopLauncher } from '../shared/t3-thread.js';
import { overrideEnvironment } from './support/environment.js';
import { temporary } from './support/temporary.js';
import { DeliveryError } from '../shared/errors.js';
import {codexToolOutputReceipts} from '../hosts/codex/codex-history.js';

test('取图 hook 仅扣自家图片数据，保留有序文字、身份和房间回执，完整 IPC 未超限才提交',async t=>{
  t.after(overrideEnvironment({T3CODE_THREAD_ID:''}));
  const calls:any[]=[],hook=new McpHook({connect:async()=>{},request:async(_method:string,input:unknown)=>{
    calls.push(input);return{output:{}};
  }} as any);
  t.after(()=>hook.close());
  const event={session_id:'root',hook_event_name:'PostToolUse',turn_id:'turn',tool_use_id:'call',tool_name:'mcp__nxbridge__read_messages'};
  const packet={messages:[{message_id:'message'}],room_receipt:{id:'token',anchor:'message'}};
  const data=Buffer.alloc(5*1024*1024).toString('base64');
  const response=(data:string,extra={})=>({content:[{type:'text',text:JSON.stringify(packet)},
    {type:'image',mimeType:'image/png',data,...extra},{type:'text',text:JSON.stringify({notices:[{notice_id:'notice'}]})}]});
  const run=(input:unknown,threadId='root')=>hook.run(input,{threadId},1,new Map());
  for(const tool_name of ['mcp__nxbridge__read_messages','claude.receive_messages']){
    await run({...event,tool_name,tool_response:response(data)});
    const sent=calls.at(-1);
    assert.equal(sent.image_hook_projection,1);
    assert.deepEqual(sent.input,{...event,tool_name,tool_response:response('')});
    assert.deepEqual(codexToolOutputReceipts(sent.input.tool_response),[
      {messageId:'message',roomReceipt:packet.room_receipt},{messageId:'notice'}]);
  }
  const request={...event,tool_response:response(data)};
  const padding=8*1024*1024-Buffer.byteLength(JSON.stringify({...request,pad:''}));
  const exact={...request,pad:'x'.repeat(padding)};
  await run(exact);
  const reject={code:'input_too_large'};
  await assert.rejects(run({...exact,pad:exact.pad+'x'}),reject);
  await assert.rejects(run({...request,tool_name:'mcp__foreign__read_messages'}),reject);
  await assert.rejects(run({...request,tool_namespace:'foreign'}),reject);
  await assert.rejects(run(request,'child'),reject);
  await assert.rejects(run({...event,tool_response:response('A'.repeat(8*1024*1024))}),reject);
  await assert.rejects(run({...event,tool_response:response(data,{annotation:'字'.repeat(700000)})}),reject);

  const room=2*1024*1024-Buffer.byteLength(JSON.stringify({...event,tool_response:response(''),other:''}));
  await assert.rejects(run({...request,other:'x'.repeat(room)}),reject);
  assert.equal(calls.length,3);
  await run({...event,nxbridge_t3_thread_id:'untrusted'});
  assert.deepEqual(calls.at(-1).input,event);
  const restore=overrideEnvironment({T3CODE_THREAD_ID:'t3-root',T3CODE_HOME:t3DesktopHome,T3CODE_CLI_PATH:t3DesktopLauncher(t3DesktopHome)});
  try{
    await run({...request,nxbridge_t3_thread_id:'untrusted'});
    assert.deepEqual(calls.at(-1).input,{...event,nxbridge_t3_thread_id:'t3-root',tool_response:response('')});
    await assert.rejects(run(exact),reject,'真实 T3 编号也计入取图上限');
  }finally{restore();}
});

test('协调器启动时只重试明确未提交的 hook，成功后按原回执确认',async t=>{
  let submissions=0;
  const connection={connect:async()=>{},request:async()=>{if(++submissions===1)throw new DeliveryError('starting','协调器正在恢复',false);return{output:{ok:true},receipt:'receipt'};}};
  const hook=new McpHook(connection as any,1000),receipts=new Map<string|number,string>();t.after(()=>hook.close());
  assert.deepEqual(await hook.run({session_id:'root',hook_event_name:'PostToolUse'},{threadId:'root'},1,receipts),{ok:true});
  assert.equal(submissions,2);assert.equal(receipts.get(1),'receipt');
});

test('协调器持续启动时有界等待后返回空结果，后续新 hook 仍可提交',async t=>{
  let starting=true,submissions=0;
  const connection={connect:async()=>{},request:async()=>{submissions++;if(starting)throw new DeliveryError('starting','协调器正在恢复',false);return{output:{ok:true}};}};
  const hook=new McpHook(connection as any,1000),receipts=new Map<string|number,string>(),input={session_id:'root',hook_event_name:'PostToolUse'};t.after(()=>hook.close());
  assert.deepEqual(await hook.run(input,{threadId:'root'},1,receipts),{});assert.equal(submissions,3);assert.equal(receipts.size,0);
  starting=false;assert.deepEqual(await hook.run(input,{threadId:'root'},2,receipts),{ok:true});assert.equal(submissions,4);
});

test('启动响应不确定时原样报错，剩余预算不够时不排入迟到的重试',async t=>{
  let submissions=0;
  const connection={connect:async()=>{},request:async()=>{submissions++;throw new DeliveryError('starting','结果不明',true);}};
  const hook=new McpHook(connection as any,1000),receipts=new Map<string|number,string>(),input={session_id:'root',hook_event_name:'PostToolUse'};t.after(()=>hook.close());
  await assert.rejects(hook.run(input,{threadId:'root'},1,receipts),{code:'starting',uncertain:true});assert.equal(submissions,1);
  connection.request=async()=>{submissions++;throw new DeliveryError('starting','明确未提交',false);};
  const short=new McpHook(connection as any,50);t.after(()=>short.close());
  assert.deepEqual(await short.run(input,{threadId:'root'},2,receipts),{});
  await new Promise(resolve=>setTimeout(resolve,120));assert.equal(submissions,2);assert.equal(receipts.size,0);
});

test('启动重试等待期间原生取消，不再提交后续请求',async t=>{
  let submissions=0;
  const cancelled=new AbortController(),connection={connect:async()=>{},request:async()=>{submissions++;setTimeout(()=>cancelled.abort(),10).unref();throw new DeliveryError('starting','明确未提交',false);}};
  const hook=new McpHook(connection as any,1000),receipts=new Map<string|number,string>();t.after(()=>hook.close());
  await assert.rejects(hook.run({session_id:'root',hook_event_name:'PostToolUse'},{threadId:'root'},1,receipts,cancelled.signal),{code:'cancelled'});
  await new Promise(resolve=>setTimeout(resolve,120));assert.equal(submissions,1);assert.equal(receipts.size,0);
});

test('MCP hook 每次核验当前 rollout，fork 独立且子代理不继承根身份',async t=>{
  const transcript=path.join(temporary(t),'rollout.jsonl'),input={session_id:'thread',hook_event_name:'PostToolUse',transcript_path:transcript};
  for(const extra of [{},{forked_from_id:'parent'},{parent_thread_id:'parent'},{source:{subagent:{thread_spawn:{parent_thread_id:'parent'}}}}]){
    writeFileSync(transcript,JSON.stringify({type:'session_meta',payload:{id:'thread',...extra}})+'\n','utf8');
    const result=await codexHookContext(input,'thread',false);
    assert.equal(result.agent_id,'parent_thread_id'in extra||'source'in extra?'thread':undefined);
  }
  writeFileSync(transcript,JSON.stringify({type:'session_meta',payload:{id:'foreign'}})+'\n','utf8');
  await assert.rejects(codexHookContext(input,'thread',true),{code:'unverified_identity'});
  await assert.rejects(codexHookContext({...input,transcript_path:null},'thread',false),{code:'unverified_identity'});
  assert.equal((await codexHookContext({...input,transcript_path:null},'thread',true)).agent_id,undefined);
  writeFileSync(transcript,JSON.stringify({type:'session_meta',payload:{id:'child',parent_thread_id:'thread',source:{subagent:{thread_spawn:{parent_thread_id:'thread'}}}}})+'\n','utf8');
  assert.equal((await codexHookContext(input,'child',false)).agent_id,'child','原生子代理事件的 session_id 保留根线程');
  writeFileSync(transcript,JSON.stringify({type:'session_meta',payload:{id:'child'}})+'\n','utf8');
  await assert.rejects(codexHookContext(input,'child',false),{code:'unverified_identity'});
});

test('MCP hook 截止覆盖连接，迟到连接不提交；故障后不重复等待或重放',async t=>{
  let release!:()=>void,calls=0;
  const connection={connect:()=>new Promise<void>(resolve=>{release=resolve;}),request:async()=>{calls++;return{output:{}};}};
  const hook=new McpHook(connection as any,25),receipts=new Map<string|number,string>(),input={session_id:'root',hook_event_name:'PostToolUse'};t.after(()=>hook.close());
  await assert.rejects(hook.run({...input,hook_event_name:'UserPromptSubmit'},{threadId:'root'},1,receipts),{code:'unverified_identity'});
  await assert.rejects(hook.run(input,{threadId:'root'},1,receipts),{code:'timeout'});
  release();await new Promise(resolve=>setImmediate(resolve));assert.equal(calls,0);
  await assert.rejects(hook.run(input,{threadId:'root'},2,receipts),{code:'hook_unavailable'});assert.equal(calls,0);
});

test('MCP hook 提交后断连不重放，正常响应的回执独立确认',async t=>{
  const calls:{method:string;params:any}[]=[];let broken=false;
  const connection={connect:async()=>{},request:async(method:string,params:any)=>{calls.push({method,params});if(broken)throw Object.assign(Error('断连'),{code:'disconnected'});return{output:{ok:true},receipt:'receipt'};}};
  const hook=new McpHook(connection as any),receipts=new Map<string|number,string>();t.after(()=>hook.close());
  assert.deepEqual(await hook.run({session_id:'root',hook_event_name:'PostToolUse'},{threadId:'root'},1,receipts,undefined,true),{ok:true});
  assert.equal(calls[0]!.params.mcp_form,true);
  assert.equal(receipts.get(1),'receipt');assert.equal(calls.length,1);assert.equal(calls[0]!.method,'hook.client.mcp');
  hook.acknowledge('receipt');await new Promise(resolve=>setImmediate(resolve));assert.equal(calls[1]!.method,'hook.client.ack');
  broken=true;await assert.rejects(hook.run({session_id:'root',hook_event_name:'PostToolUse'},{threadId:'root'},2,receipts),{code:'disconnected'});
  await assert.rejects(hook.run({session_id:'root',hook_event_name:'PostToolUse'},{threadId:'root'},3,receipts),{code:'hook_unavailable'});assert.equal(calls.length,3);
});

test('MCP hook 后台探测协调器恢复，只提交新的调用',async t=>{
  let online=false,submissions=0,pings=0;
  const connection={connect:async()=>{if(!online)throw Object.assign(Error('协调器离线'),{code:'ECONNREFUSED'});},request:async(method:string)=>{if(method==='ping'){pings++;return{};}submissions++;return{output:{ok:true}};}};
  const hook=new McpHook(connection as any),receipts=new Map<string|number,string>(),input={session_id:'root',hook_event_name:'PostToolUse'};t.after(()=>hook.close());
  await assert.rejects(hook.run(input,{threadId:'root'},1,receipts),{code:'ECONNREFUSED'});
  online=true;
  await assert.rejects(hook.run(input,{threadId:'root'},2,receipts),{code:'hook_unavailable'});
  await new Promise(resolve=>setTimeout(resolve,5200));
  assert.equal(pings,1);assert.equal(submissions,0);
  assert.deepEqual(await hook.run(input,{threadId:'root'},3,receipts),{ok:true});assert.equal(submissions,1);
});
