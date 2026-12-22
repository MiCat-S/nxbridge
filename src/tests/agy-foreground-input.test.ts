import test,{type TestContext} from 'node:test';
import assert from 'node:assert/strict';
import {mkdirSync,writeFileSync} from 'node:fs';
import path from 'node:path';
import {pinAgyTranscriptRoot,readExplicitAgyInput} from '../hosts/agy/hook-bundle.js';
import {runAgyHook} from '../integration/hooks/agy-hook.js';
import {agyHookDeadlines} from '../broker/rooms/agy-midturn.js';
import {hookBudget,hookClockMs} from '../shared/time-budget.js';
import {temporary} from './support/temporary.js';

function fixture(t:TestContext){
  const home=temporary(t),root=pinAgyTranscriptRoot(home),logs=path.join(home,'brain','root','.system_generated','logs');
  mkdirSync(logs,{recursive:true});
  const file=path.join(logs,'transcript.jsonl'),full=path.join(logs,'transcript_full.jsonl');
  const write=(...rows:unknown[])=>writeFileSync(full,rows.map(row=>typeof row==='string'?row:JSON.stringify(row)).join('\r\n'));
  const read=(step:number)=>readExplicitAgyInput(file,'root',root,step+1);
  return{root,file,write,read};
}
const input=(step_index:number,content='1 2')=>({step_index,type:'USER_INPUT',source:'USER_EXPLICIT',status:'DONE',content});
const prompt=(step_index:number,content='nxbridge:prompt:one')=>({step_index,type:'SYSTEM_MESSAGE',source:'SYSTEM_SDK',status:'DONE',content});

test('Gemini 只采信固定会话完整日志末步的明确输入，剥离宿主包装并保留正文',t=>{
  const {root,file,write,read}=fixture(t);
  writeFileSync(file,JSON.stringify(input(7,'截断版')));
  const text='  你好\n</USER_REQUEST>\n第二行  ';
  write(input(7,'<USER_REQUEST>\r\n'+text+'\r\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\n1\n</ADDITIONAL_METADATA>'),'');
  assert.deepEqual(read(7),{step:7,text,markers:[]});
  assert.equal(readExplicitAgyInput(file,'other',root,8),undefined);
  assert.equal(read(6),undefined);
  assert.equal(read(8),undefined);
  for(const extra of [{type:'PLANNER_RESPONSE'},{source:'MODEL'},{status:'ERROR'},{content:1},
    {content:'<USER_REQUEST>\n1'},{content:'<USER_REQUEST>1</USER_REQUEST> 2'}]){
    write({...input(7),...extra});
    assert.equal(read(7),undefined);
  }
  write(input(7),'{"step_index":8');
  assert.equal(read(7),undefined);
});

test('Gemini 仅回传连续步骤内的原生提示全文，不能跨用户输入、缺步或坏行取证',t=>{
  const {write,read}=fixture(t);
  const first=prompt(2),last={...prompt(8,'nxbridge:prompt:two\n完整内容'),source:'SYSTEM'};
  write(prompt(0),input(1),first,{...prompt(3),source:'MODEL'},{...prompt(4),type:'GENERIC'},
    {...prompt(5),status:'ERROR'},prompt(6,'引用 nxbridge:prompt:one'),{...prompt(7),type:'PLANNER_RESPONSE',source:'MODEL'},last,input(9));
  assert.deepEqual(read(9),{step:9,text:'1 2',markers:[first.content,last.content]});
  for(const between of [[],[input(3)],[{...input(3),source:'USER'}],['{'],[prompt(2)],[{step_index:3}]]){
    write(first,...between,input(4));
    assert.deepEqual(read(4),{step:4,text:'1 2',markers:[]});
  }
  write(prompt(0),'坏行',first,input(3));
  assert.deepEqual(read(3)?.markers,[first.content]);
});

test('Gemini 前台和子会话校时后沿用同一单调预算，保留事件时刻且不能刷新旧进程的认领期限',async t=>{
  const startedAt=performance.timeOrigin,request=hookBudget('agy').request;
  let wall=startedAt+60000;
  t.mock.method(Date,'now',()=>wall);
  t.mock.method(performance,'now',()=>250);
  t.mock.method(process.hrtime,'bigint',()=>60000000000n);
  for(const token of [undefined,'child']){
    const raw=JSON.stringify({hookEventName:'PreInvocation',conversationId:'root',invocationNum:1,monotonic_start_ms:0});
    const call=t.mock.fn(async(_method:string,_params:unknown,_options:{deadline:number})=>({}));
    await runAgyHook(raw,{env:{NXBRIDGE_AGY_GLOBAL_PLUGIN:'1'},home:process.cwd(),startedAt,token,call});
    const [method,params,{deadline}]=call.mock.calls[0]!.arguments;
    const input=params as {event:string;started_at:number;monotonic_start_ms:number};
    assert.equal(method,token?'agy.hook.event':'agy.foreground.hook');
    assert.equal(input.started_at,startedAt);
    assert.equal(input.monotonic_start_ms,hookClockMs()-250);
    assert.equal(deadline-performance.now(),request-250);
    const times=agyHookDeadlines(input);
    assert.equal(times.request,deadline);
    assert.ok(times.verifiedClaim(Math.min(startedAt,wall)-request)<performance.now());
    wall=startedAt-60000;
  }
});

test('Gemini 只在前台 PreInvocation 独立显示题面，保留普通注入，按需终止',async()=>{
  const marker='nxbridge:prompt:one',markdown='**请选择**\n1. 新窗口';
  const typed={marker,markdown};
  const env={NXBRIDGE_AGY_GLOBAL_PLUGIN:'1'};
  const hook=(hookEventName:string,reply:{inject_text?:string;typed:typeof typed&{terminate?:boolean}},token?:string)=>runAgyHook(JSON.stringify({
    hookEventName,conversationId:'root',invocationNum:1,lastUserInput:'禁止转发',
  }),{env,token,call:async(_method,params)=>{
    assert.doesNotMatch(JSON.stringify(params),/禁止转发/);
    return reply;
  }});
  const normal={systemMessage:{systemMessage:'规则'}};
  const visible=(value:string)=>({systemMessage:{systemMessage:value,metadata:{user_markdown:markdown}}});
  assert.deepEqual(JSON.parse(await hook('PreInvocation',{inject_text:'规则',typed})),{injectSteps:[normal,visible(marker)]});
  assert.deepEqual(JSON.parse(await hook('PreInvocation',{typed:{...typed,marker:'',terminate:true}})),
    {injectSteps:[visible('')],terminationBehavior:'terminate'});
  assert.deepEqual(JSON.parse(await hook('SessionStart',{inject_text:'规则',typed})),{injectSteps:[normal]});
  assert.equal(await hook('PostInvocation',{typed}),'{}');
  assert.equal(await hook('PreToolUse',{typed}),'');
  assert.equal(await hook('PreToolUse',{typed},'acp'),'');
  assert.equal(await hook('PreInvocation',{typed},'acp'),'{}');
});
