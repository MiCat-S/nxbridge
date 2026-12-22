import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { copyFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { temporary } from './support/temporary.js';
import {PACKAGE_ROOT} from '../shared/package-location.js';
import { WAKE_NOTICE, HEALTH_WAKE_NOTICE } from '../types.js';
import {CLAUDE_END_FAILURE} from '../integration/hooks/hook-output.js';

async function invoke(script:string,input:unknown,options:{age?:number;openStdin?:boolean;code?:number;splitInput?:boolean;closeStdout?:boolean}={}){
  const start=performance.now(),child=spawn(process.execPath,['--no-warnings','--input-type=module','-e',script],{env:{...process.env,NXBRIDGE_HOOK_STARTED_AT:String(Date.now()-(options.age??0))},windowsHide:true,stdio:['pipe','pipe','pipe']});
  child.stdout.setEncoding('utf8');child.stderr.setEncoding('utf8');
  let out='',err='';child.stdout.on('data',data=>out+=data);child.stderr.on('data',data=>err+=data);
  const ended=once(child,'close');
  if(options.closeStdout)child.stdout.destroy();
  if(options.splitInput){
    await once(child.stderr,'data');
    const bytes=Buffer.from(JSON.stringify(input)),first=bytes.findIndex(byte=>byte>=0x80);child.stdin.write(bytes.subarray(0,first));
    for(const byte of bytes.subarray(first)){child.stdin.write(Buffer.from([byte]));await new Promise(resolve=>setTimeout(resolve,5));}
    child.stdin.end();
  }else if(!options.openStdin)child.stdin.end(JSON.stringify(input));
  try{const [code]=await ended;assert.equal(code,options.code??0,err);return{result:out?JSON.parse(out):undefined,out,err,wall:performance.now()-start};}
  finally{if(child.exitCode===null&&child.signalCode===null)child.kill();}
}
const runner=pathToFileURL(path.join(PACKAGE_ROOT,'dist/integration/hooks/hook-command.js')).href;
const script=(execute:string,host='codex')=>`import {hookCommand} from ${JSON.stringify(runner)};await hookCommand(['--host',${JSON.stringify(host)}],${execute});`;

test('原生 hook 标准输入跨数据块切开中文与 Emoji 时仍逐字保留',async()=>{
  const prompt='中文🙂异步输入',value=await invoke('process.stderr.write("stdin-ready");'+script('async(_host,input)=>({prompt:input.prompt})'),{hook_event_name:'UserPromptSubmit',prompt},{splitInput:true});
  assert.equal(value.result.prompt,prompt);
});

test('旧协调器漏回命令结果或子代理通信出错，确认行和配对码都留在本地',async()=>{
  const event={hook_event_name:'UserPromptSubmit'};
  for(const execute of ['async()=>({})',"async()=>{throw Error('窗口已过期')}"]){
    const value=await invoke(script(execute),{...event,agent_id:'child',prompt:'nxbridge config confirm private'});
    assert.equal(value.result.decision,'block');assert.doesNotMatch(value.out+value.err,/private/);
  }
  const pair=await invoke(script('async()=>({hookSpecificOutput:{additionalContext:"不能采用"}})'),{...event,prompt:'nxbridge pair 1234'});
  assert.equal(pair.result.decision,'block');assert.doesNotMatch(pair.out,/1234|不能采用/);
  assert.match(pair.result.reason,/可能已经执行.*nxbridge status/);
  const picker=await invoke(script('async()=>({hookSpecificOutput:{additionalContext:"打开选择框"}})'),{...event,prompt:'nxbridge pair'});
  assert.equal(picker.result.hookSpecificOutput.additionalContext,'打开选择框');
});

test('协调器启动退避时命令 hook 不刷屏，保留锚点、命令拦截、唤醒和工具准入',async()=>{
  const control=pathToFileURL(path.join(PACKAGE_ROOT,'dist/integration/hooks/hook-control.js')).href;
  const failure=(uncertain=false)=>`throw Object.assign(Error('协调器启动退避'),{code:'broker_start_backoff',uncertain:${uncertain}})`;
  const invokeHook=(event:string,extra={})=>invoke(
    `import {hook} from ${JSON.stringify(control)};`+script(`async(host,input,provided)=>hook(host,input,provided,{
      runtime:{pid:process.pid,procStart:'test'},call:async()=>{${failure()}}
    })`),{hook_event_name:event,session_id:'test',...extra});
  const start=await invokeHook('SessionStart');
  assert.equal(start.err,'');assert.match(start.result.hookSpecificOutput.additionalContext,/standing developer instructions/);
  const wake=await invokeHook('UserPromptSubmit',{prompt:WAKE_NOTICE});
  assert.equal(wake.err,'');assert.deepEqual(wake.result,{continue:false});
  const command=await invokeHook('UserPromptSubmit',{prompt:'nxbridge status'});
  assert.equal(command.result.decision,'block');assert.match(command.result.reason,/协调器启动退避/);
  const denied=await invokeHook('PreToolUse',{tool_input:{message:'nxref:msg:pending'}});
  assert.equal(denied.result.hookSpecificOutput.permissionDecision,'deny');
  const claude=await invoke(script(`async()=>{${failure()}}`,'claude'),{hook_event_name:'PreToolUse',tool_name:'mcp__bridge__read_messages'});
  assert.equal(claude.result.hookSpecificOutput.permissionDecision,'deny');
  const unknown=await invoke(script(`async()=>{${failure(true)}}`),{hook_event_name:'PostToolUse'});
  assert.match(unknown.err,/协调器启动退避/);
});

test('短事件总预算覆盖未关闭 stdin、异步模块加载和悬挂写后回执',{timeout:20000},async t=>{
  const stdin=await invoke(script('async()=>({})'),{}, {openStdin:true});assert.match(stdin.result.systemMessage,/timed out after 3s/);assert.ok(stdin.wall<3000,JSON.stringify(stdin));
  assert.equal(stdin.result.continue,undefined,'没有读到事件时不能擅自中止当前轮');

  const directory=temporary(t),entry=path.join(directory,'hook-entry.mjs');copyFileSync(path.join(PACKAGE_ROOT,'publish/hook-entry.mjs'),entry);
  writeFileSync(path.join(directory,'hook-control.mjs'),'await new Promise(()=>{});export async function hook(){}','utf8');
  const loading=await invoke(`process.argv=[process.execPath,${JSON.stringify(entry)},'hook','--host','codex'];await import(${JSON.stringify(pathToFileURL(entry).href)});`,{hook_event_name:'Interrupt'},{age:1800});
  assert.match(loading.result.systemMessage,/timed out after 3s/);assert.ok(loading.wall<3000,JSON.stringify(loading));
  const ack=await invoke(script("async(_host,_input,provided)=>{provided(async()=>new Promise(()=>{}));return{hookSpecificOutput:{hookEventName:'Interrupt',additionalContext:'已写出的通知'}};}"),{hook_event_name:'Interrupt'},{age:1800});
  assert.equal(ack.result.hookSpecificOutput.additionalContext,'已写出的通知');assert.ok(ack.wall<3000,JSON.stringify(ack));
});

test('总预算保留短事件的在途变更时间，PreToolUse 超时仍拒绝未展开引用',{timeout:15000},async()=>{
  const failed=await invoke(script("async()=>{throw Object.assign(Error('private'),{code:'claude_policy_unverified'});}"),{hook_event_name:'PreToolUse',tool_input:{message:'nxref:msg:pending'}});
  assert.match(failed.result.hookSpecificOutput.permissionDecisionReason,/nxref not expanded: Background Claude created/);
  assert.doesNotMatch(failed.result.hookSpecificOutput.permissionDecisionReason,/private/);
  const mutation=await invoke(script("async()=>{await new Promise(resolve=>setTimeout(resolve,150));process.stderr.write('mutation-complete');return{};}"),{hook_event_name:'SessionEnd'},{age:1800});
  assert.match(mutation.err,/mutation-complete/);assert.ok(mutation.wall>=150);assert.deepEqual(mutation.result,{});
  const denied=await invoke(script('async()=>new Promise(()=>{})'),{hook_event_name:'PreToolUse',tool_input:{message:'任务 nxref:msg:pending'}});
  assert.equal(denied.result.hookSpecificOutput.permissionDecision,'deny');assert.match(denied.result.hookSpecificOutput.permissionDecisionReason,/nxref not expanded/);assert.ok(denied.wall<10000,JSON.stringify(denied));
});

test('加载或执行失败及总预算超时都不能放行未经核验的唤醒',{timeout:20000},async()=>{
  for(const prompt of [WAKE_NOTICE,HEALTH_WAKE_NOTICE]){
    const failed=await invoke(script("async()=>{throw Error('隔离加载失败');}"),{hook_event_name:'UserPromptSubmit',prompt});
    assert.equal(failed.result.continue,false);assert.match(failed.err,/隔离加载失败/);
  }

  const agy=await invoke(script("async()=>{throw Error('隔离执行失败');}"),{hook_event_name:'UserPromptSubmit',prompt:'nxbridge on agy'});
  assert.equal(agy.result.decision,'block');assert.match(agy.result.reason,/nxbridge 命令结果尚未确认/);
  const timeout=await invoke(script('async()=>new Promise(()=>{})'),{hook_event_name:'UserPromptSubmit',prompt:WAKE_NOTICE});
  assert.equal(timeout.result.continue,false);assert.ok(timeout.wall<10000,JSON.stringify(timeout));
  assert.match(timeout.result.systemMessage,/timed out after 10s/);
});

test('总预算到达时等待已经开始的异步输出，长上下文不会被截断',{timeout:5000},async()=>{

  const delayed=`import {mock} from 'node:test';
    mock.timers.enable({apis:['setTimeout']});
    const write=process.stdout.write.bind(process.stdout);
    process.stdout.write=(chunk,callback)=>{
      mock.timers.runAll();
      mock.timers.tick(50);
      setImmediate(()=>write(chunk,callback));
      return true;
    };`;
  const value=await invoke(delayed+script("async(_host,_input,provided)=>{provided(async()=>process.stderr.write('超时后仍确认回执'));return {hookSpecificOutput:{hookEventName:'Interrupt',additionalContext:'完整上下文'.repeat(40000)}};}"),{hook_event_name:'Interrupt'});
  assert.equal(value.result.hookSpecificOutput.additionalContext,'完整上下文'.repeat(40000));
  assert.doesNotMatch(value.err,/超时后仍确认回执/);
});

test('hook 输出管道断开时返回失败，不确认未送达的回执',{skip:process.platform==='win32'},async()=>{
  const result=await invoke(script("async(_host,_input,provided)=>{provided(async()=>process.stderr.write('回执已确认'));return {payload:'有效输出'};}"),
    {hook_event_name:'SessionStart'},{closeStdout:true,code:1});
  assert.equal(result.out,'');assert.doesNotMatch(result.err,/回执已确认|Unhandled 'error' event/);
});

test('Claude 命令 hook 的等待受宿主截止时间约束',async()=>{
  const value=await invoke(script('async()=>new Promise(()=>{})','claude'),{hook_event_name:'SessionStart'},{age:8800});
  assert.match(value.result.systemMessage,/timed out after 10s/);assert.ok(value.wall<2000,JSON.stringify(value));
});

test('Claude 结束钩子的未确认操作在原生退出截止前如实报告',async()=>{
  const end=await invoke(script('async()=>new Promise(()=>{})','claude'),{hook_event_name:'SessionEnd',reason:'clear'},{age:600,code:1});
  assert.equal(end.out,'');assert.equal(end.err.trim(),CLAUDE_END_FAILURE);assert.ok(end.wall<1500,JSON.stringify(end));
});

test('退出保护器用 stderr 和退出码1，SessionStart 保留锚点，控制命令仍拦截',{timeout:20000},async()=>{
  const end=await invoke(script('async()=>new Promise(()=>{})'),{hook_event_name:'SessionEnd'},{age:2300,code:1});assert.equal(end.out,'');assert.match(end.err,/nxbridge hook timed out after 3s/);

  const [start,control]=await Promise.all([
    invoke(script('async()=>new Promise(()=>{})'),{hook_event_name:'SessionStart'},{age:1800}),
    invoke(script('async()=>new Promise(()=>{})'),{hook_event_name:'UserPromptSubmit',prompt:'nxbridge off'},{age:1800}),
  ]);
  assert.match(start.result.systemMessage,/timed out after 10s/);assert.match(start.result.hookSpecificOutput.additionalContext,/standing developer instructions/);
  assert.equal(control.result.decision,'block');assert.match(control.result.systemMessage,/timed out after 10s/);
});
