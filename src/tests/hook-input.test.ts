import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {Readable} from 'node:stream';
import test from 'node:test';
import {setTimeout as delay} from 'node:timers/promises';
import {CommandInput,projectCommandInput} from '../integration/hooks/hook-input.js';
import {HEALTH_WAKE_NOTICE,OWN_CHILDREN_WAKE_NOTICE,WAKE_NOTICE,type PluginHost} from '../types.js';
import {fixture} from './support/broker-fixture.js';


async function run(input:unknown,host:PluginHost='codex',options:{pause?:number;age?:number;open?:boolean;exit?:number}={}){
  const entry=new URL('../integration/hooks/hook-command.js',import.meta.url).href;
  const script='import {hookCommand} from '+JSON.stringify(entry)+';await hookCommand(["--host","'+host+'"],async(_host,input,provide)=>{'+
    'provide(async()=>{process.stderr.write("回执");});return {executed:true,size:Buffer.byteLength(JSON.stringify(input)),turn_id:input.turn_id,agent_id:input.agent_id};});';
  const child=spawn(process.execPath,['--no-warnings','--input-type=module','-e',script],
    {windowsHide:true,stdio:['pipe','pipe','pipe'],env:{...process.env,NXBRIDGE_HOOK_STARTED_AT:String(Date.now()-(options.age??0))}});
  let out='',err='';
  child.stdout.setEncoding('utf8').on('data',chunk=>out+=chunk);
  child.stderr.setEncoding('utf8').on('data',chunk=>err+=chunk);
  const closed=once(child,'close'),data=Buffer.from(typeof input==='string'?input:JSON.stringify(input));
  const write=async()=>{
    if(options.open){child.stdin.write(data);return;}
    const split=options.pause?data.length-32:0;
    if(split){child.stdin.write(data.subarray(0,split));await delay(options.pause);}
    const written=once(child.stdin,'finish');child.stdin.end(data.subarray(split));await written;
  };
  try{
    const [[exit]]=await Promise.all([closed,write()]);
    assert.equal(exit,options.exit??0,err);
    return{output:out?JSON.parse(out):undefined,err};
  }finally{if(child.exitCode===null&&child.signalCode===null)child.kill();}
}

test('命令 hook 按 UTF-8 字节计量并读到末尾，普通长提示、Stop 和权限请求只送必要参数',async()=>{
  const large='中文🙂'.repeat(240000);
  for(const event of [
    {hook_event_name:'UserPromptSubmit',prompt:large},
    {hook_event_name:'Stop',last_assistant_message:'x'.repeat(3*1024*1024),stop_hook_active:true},
    {hook_event_name:'PermissionRequest',tool_input:{command:large},tool_use_id:'permission'},
    {hook_event_name:'SubagentStop',last_assistant_message:large,agent_id:'child'},
  ]){
    const {output,err}=await run({...event,turn_id:'完整末尾'});
    assert.equal(output.executed,true);assert.ok(output.size<512);assert.equal(output.turn_id,'完整末尾');
    assert.equal(err,'回执');
  }
});

test('长提示完整检查命令、唤醒及空白，普通用户返回能恢复被中断的窗口并取件',async t=>{
  const {store,broker,c,x}=fixture(t),pair=store.pair(c.id,x.id);
  store.accept(pair,c,'未收取的来信','pending');
  await broker.dispatch('hook',{session_id:'x',hook_event_name:'Interrupt'});
  const spaces='　'.repeat(710000);
  const submit=(prompt:string)=>{
    const input={session_id:'x',hook_event_name:'UserPromptSubmit',prompt};
    projectCommandInput('codex',input,Buffer.byteLength(prompt));return input;
  };
  const blank=submit(spaces);
  assert.equal(blank.prompt,'');await broker.dispatch('hook',blank);
  assert.equal(store.peer(x.id).state,'paused');
  const normal=submit(spaces+'🙂正常任务');
  assert.equal(normal.prompt,'🙂');
  const result=await broker.dispatch('hook',normal) as any;
  assert.equal(store.peer(x.id).state,'busy');assert.match(result.hookSpecificOutput.additionalContext,/receive_messages/);
  assert.equal(submit('nxbridge status'+spaces+'不是命令').prompt,'n');
  assert.equal(submit(WAKE_NOTICE+spaces).prompt,'n');
  const control=await run({hook_event_name:'UserPromptSubmit',prompt:spaces+'nxbridge config confirm private-secret'});
  assert.equal(control.output.decision,'block');assert.doesNotMatch(control.err+JSON.stringify(control.output),/private-secret|回执/);
  const wake=await run({hook_event_name:'UserPromptSubmit',prompt:HEALTH_WAKE_NOTICE+'\n[nxbridge completion_notice=id]'+spaces});
  assert.deepEqual(wake.output,{continue:false});assert.doesNotMatch(wake.err,/回执/);
});

test('工具输入超出 IPC 限制，完整引用和 Claude 授权都拒绝，绝不发送部分参数',async()=>{
  const command='中'.repeat(700000);
  for(const host of ['codex','claude'] as const){
    const input=host==='codex'?{tool_name:'spawn_agent',tool_input:{message:command+' nxref:agent:child'}}:
      {tool_name:'mcp__bridge__read_messages',tool_input:{command}};
    const {output,err}=await run({hook_event_name:'PreToolUse',...input},host);
    assert.equal(output.hookSpecificOutput.permissionDecision,'deny');
    assert.doesNotMatch(err,/回执/);
  }
});

test('超过 32 MiB 的工具调用排空 stdin 后按末尾的事件名拒绝，不误识别内层事件',async()=>{
  const input={tool_input:{hook_event_name:'Stop',message:'x'.repeat(32*1024*1024)+' nxref:msg:private-secret'},hook_event_name:'PreToolUse'};
  const {output,err}=await run(input);
  assert.equal(output.hookSpecificOutput.permissionDecision,'deny');
  assert.match(err,/32 MiB/);assert.doesNotMatch(err+JSON.stringify(output),/private-secret|回执/);
});

test('流式核对只处理完整顶层事件，跨块的转义、空白及伪造前缀不能混淆命令或唤醒',async()=>{
  const parse=async(raw:string,limit=32):Promise<Record<string,any>>=>{
    const chunks=Readable.from(Array.from(Buffer.from(raw),byte=>Buffer.from([byte])));
    const reader=new CommandInput('codex',undefined,limit);
    try{return await reader.read(chunks);}
    catch(error){if((error as {code?:string}).code==='input_too_large')return reader.failure();throw error;}
  };
  const submit=(prompt:string)=>parse(JSON.stringify({prompt,session_id:'x',hook_event_name:'UserPromptSubmit'}));
  const routed={prompt:'来自子代理',session_id:'x',hook_event_name:'UserPromptSubmit',via:'child'};
  assert.equal((await parse(JSON.stringify(routed))).via,'child');
  projectCommandInput('codex',routed,2*1024*1024);
  assert.equal(routed.via,'child');
  const spaces='　 \n'.repeat(160);
  for(const prompt of [spaces+'nxbridge'+spaces+'off',spaces+'nxbridge'+spaces+'收信',spaces+'nxbridge config confirm x','nxbridge pair 1024'+spaces])
    assert.equal((await submit(prompt)).decision,'block');
  const reservation=WAKE_NOTICE+'\n[nxbridge wake_reservation='+'a'.repeat(512)+']';
  for(const prompt of [WAKE_NOTICE,HEALTH_WAKE_NOTICE+'\n[nxbridge completion_notice=id]'+spaces,OWN_CHILDREN_WAKE_NOTICE+'\n[nxbridge own_children_wake=abe-12]',reservation])
    assert.deepEqual(await submit(prompt),{continue:false});
  for(const prompt of [spaces,spaces+'普通输入','nxbridge status'+spaces+'说明',WAKE_NOTICE+spaces,reservation+'说明'])
    assert.equal((await submit(prompt)).prompt,/\S/u.exec(prompt)?.[0]??'');
  const escaped='{\n "hook_event_\\u006eame":"Pre\\u0054oolUse","tool_input":{"message":"中文🙂"}\n}';
  assert.equal((await parse(escaped)).hookSpecificOutput.permissionDecision,'deny');
  assert.equal((await parse(escaped,Buffer.byteLength(escaped))).tool_input.message,'中文🙂');
  await assert.rejects(parse(escaped+'{}'),{code:'invalid_hook_input'});
  await assert.rejects(parse(escaped.slice(0,-1)),{code:'invalid_hook_input'});
});

test('慢写跨过短事件守卫且事件名在 32 MiB 后，仍能收到子代理完成事实',async()=>{
  const stop={session_id:'x',agent_id:'child',last_assistant_message:'x'.repeat(32*1024*1024),turn_id:'turn',hook_event_name:'SubagentStop'};
  const {output,err}=await run(stop,'codex',{pause:3200});
  assert.deepEqual([output.executed,output.agent_id,output.turn_id,err],[true,'child','turn','回执']);
  assert.ok(output.size<512);
});

test('超大命令保留经核实的上下文，完整答案可引用，过大答案清旧引用并登记完成',async t=>{
  const {store,broker,x,c}=fixture(t);store.pair(c.id,x.id);
  const large=Buffer.alloc(1024*1024,120);
  const read=(head:string,tail:string)=>new CommandInput('codex').read((async function*(){
    yield Buffer.from(head);for(let i=0;i<33;i++)yield large;yield Buffer.from(tail);
  })());
  const stop=await read('{"last_assistant_message":"','","session_id":"x","turn_id":"parent","stop_hook_active":true,"hook_event_name":"Stop"}');
  assert.deepEqual(stop,{session_id:'x',turn_id:'parent',stop_hook_active:true,hook_event_name:'Stop'});
  const answer='中'.repeat(87381)+'!';
  const first=await read('{"tool_input":{"agent_id":"foreign","extra":"','"},"session_id":"x","agent_id":"child","turn_id":"one","hook_event_name":"SubagentStop","last_assistant_message":"'+answer+'"}');
  await broker.dispatch('hook',first);
  assert.deepEqual(store.referenceCandidates(x.id),[{kind:'agent',id:'child',text:answer}]);
  const next=await read('{"last_assistant_message":"','","session_id":"x","turn_id":"two","agent_id":"child","hook_event_name":"SubagentStop"}');
  await broker.dispatch('hook',next);
  assert.deepEqual(store.referenceCandidates(x.id),[]);
  assert.deepEqual(store.events().filter(row=>row.type==='subagent.completed').map(row=>(row.data as any).childTurnId),['one','two']);
  const permission=await read('{"tool_input":{"message":"','"},"session_id":"x","tool_use_id":"call","hook_event_name":"PermissionRequest"}');
  assert.deepEqual(permission,{session_id:'x',tool_use_id:'call',hook_event_name:'PermissionRequest'});
  store.accept(store.pairFor(x.id)!,c,'正在等待','pending');
  const prompt=await read('{"prompt":"🙂','","session_id":"x","hook_event_name":"UserPromptSubmit"}');
  assert.equal(prompt.prompt,'🙂');
  assert.match(((await broker.dispatch('hook',prompt)) as any).hookSpecificOutput.additionalContext,/receive_messages/);
});

test('投影拒绝身份缺失、重复、错型、超限、无效编码和半条 JSON，不能指定协调器身份',async()=>{
  const read=(raw:string|Buffer)=>new CommandInput('codex',undefined,16).read(Readable.from([Buffer.from(raw)]));
  const prefix='{"hook_event_name":"SubagentStop","agent_id":"child",';
  for(const field of ['"nested":{"session_id":"x"}','"session_id":{}','"session_id":"x","session_\\u0069d":"other"',
    '"session_id":"x","agent_id":"other"','"session_id":"x","turn_id":[]','"session_id":"x","stop_hook_active":"true"',
    '"session_id":"x","agent_transcript_path":"'+'x'.repeat(65537)+'"','"session_id":"x","hook_event_name":"Stop"'])
    await assert.rejects(read(prefix+field+'}'),{code:'invalid_hook_input'});
  await assert.rejects(read(prefix+'"session_id":"x"'),{code:'invalid_hook_input'});
  await assert.rejects(read(Buffer.concat([Buffer.from(prefix+'"session_id":"x","other":"'),Buffer.from([0xff]),Buffer.from('"}')])),{code:'invalid_hook_input'});
  const projected=await read(prefix+'"session_id":"x","actor":{"memberId":"foreign"},"context_key":"forged","agent_path":"/other","permission_mode":null,"stop_hook_active":null}');
  assert.deepEqual(projected,{hook_event_name:'SubagentStop',session_id:'x',agent_id:'child'});
});

test('输入出错时未知事件不停止当前轮，已识别的工具、控制命令与唤醒不能放行',async()=>{
  for(const [event,extra,expected] of [['Stop',{},'unknown'],['PreToolUse',{},'deny'],
    ['UserPromptSubmit',{prompt:'nxbridge config confirm private-secret'},'block'],['UserPromptSubmit',{prompt:WAKE_NOTICE},'wake']] as const){
    const raw=JSON.stringify({hook_event_name:event,...extra}).slice(0,-1);
    const {output,err}=await run(raw);
    if(expected==='unknown')assert.deepEqual(output,{});
    else if(expected==='deny')assert.equal(output.hookSpecificOutput.permissionDecision,'deny');
    else if(expected==='wake')assert.deepEqual(output,{continue:false});
    else assert.equal(output.decision,'block');
    assert.doesNotMatch(err+JSON.stringify(output),/回执|private-secret/);
  }
  assert.deepEqual((await run('not-json')).output,{});
  const duplicate=await run('{"hook_event_name":"UserPromptSubmit","prompt":"说明","prompt":"nxbridge pair 1024"}');
  assert.equal(duplicate.output.decision,'block');
  const conflict=await run('{"hook_event_name":"PreToolUse","hook_event_name":"SessionEnd"}','claude');
  assert.equal(conflict.output.hookSpecificOutput.permissionDecision,'deny');
});

test('读到短事件后立即沿用原生截止，事件名迟到也不提交已过期请求',async()=>{
  const [interrupt,end,late]=await Promise.all([
    run({hook_event_name:'Interrupt'},'codex',{open:true,age:1600}),
    run({hook_event_name:'SessionEnd'},'claude',{open:true,age:400,exit:1}),
    run({padding:'x'.repeat(1024),hook_event_name:'Interrupt'},'codex',{age:1600,pause:1450}),
  ]);
  for(const {output,err} of [interrupt,late]){
    assert.match(output.systemMessage,/timed out after 3s/);assert.equal(output.executed,undefined);assert.doesNotMatch(err,/回执/);
  }
  assert.equal(end.output,undefined);assert.match(end.err,/没能及时登记/);
});
