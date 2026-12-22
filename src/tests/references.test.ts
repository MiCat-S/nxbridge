import test from 'node:test';
import assert from 'node:assert/strict';
import { fixture } from './support/broker-fixture.js';
import { registration } from './support/registration.js';
import { temporary } from './support/temporary.js';
import {BridgeError} from '../shared/errors.js';
import { codexAgentPath } from '../hosts/codex/adapter.js';
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { hook } from '../integration/hooks/hook-control.js';
import {projectCommandInput} from '../integration/hooks/hook-input.js';

const cx={host:'codex' as const,sessionId:'x',callId:'ref'},cc={host:'claude' as const,sessionId:'c',callId:'ref'};
const code=(expected:string)=>(error:unknown)=>error instanceof BridgeError&&error.code===expected;
const wrap=(key:string,body:string)=>`[nxref ${key}]\n${body}\n[/nxref]`;

for(const roomed of [false,true])test(`0.1.19 的宿主和会话引用按唯一配置目录接续，已组队=${roomed}`,t=>{
  const {store,broker,c,x}=fixture(t),refs=broker.references;
  if(roomed)store.rooms.create([c.id,x.id]);
  const key='ref:agent:'+JSON.stringify([c.host,c.sessionId])+':child';
  store.setSetting(key,'原答案');
  const input=registration('claude','c');
  input.endpoint={...input.endpoint,configHome:store.endpoint(c.id)!.configHome,procStart:'second',epoch:'second'};
  const resumed=roomed?store.adopt(c.id,input):store.register(input);
  assert.equal(resumed.id===c.id,roomed);
  assert.equal(refs.expand(resumed,'nxref:agent:child'),wrap('agent:child','原答案'));
  store.maintain();
  assert.equal(store.setting(key),undefined);
  assert.deepEqual(store.referenceCandidates(resumed.id),[{kind:'agent',id:'child',text:'原答案'}]);
  const other=store.register(registration('codex','c'));
  assert.throws(()=>refs.expand(other,'nxref:agent:child'),code('ref_missing'));
  const switched=store.register({...input,sessionId:'new',contextStart:true});
  assert.throws(()=>refs.expand(switched,'nxref:agent:child'),code('ref_missing'));
  refs.capture(switched,'child','新对话的答案');
  const restored=store.register({...input,contextStart:true});
  assert.equal(refs.expand(restored,'nxref:agent:child'),wrap('agent:child','原答案'));
});

test('0.1.19 旧答案没有唯一配置目录时不跨目录猜测，独立服务可按唯一配置接续',t=>{
  const {store,broker,c}=fixture(t),refs=broker.references;
  const other=store.register(referenceWindow('claude','c',42,temporary(t)));
  store.setSetting('ref:agent:["claude","c"]:child','归属不明');
  const session='server:old',input=registration('codex',session);
  input.endpoint.configHome=broker.home;
  const server=store.register(input);
  store.setSetting('ref:agent:["codex","server:old"]:/root/test','原答案');
  store.maintain();
  for(const peer of [c,other])assert.throws(()=>refs.expand(peer,'nxref:agent:child'),code('ref_missing'));
  assert.equal(refs.expand(server,'nxref:agent:/root/test'),wrap('agent:/root/test','原答案'));
});

test('代码中的引号不闭合外部引号；长标点串后接字符仍可线性处理',{timeout:3000},t=>{
  const {broker,x}=fixture(t);broker.references.capture(x,'child','结果');
  const quoted='"example `"` with nxref:agent:child"';
  assert.equal(broker.references.expand(x,quoted),quoted);
  assert.equal(broker.references.expand(x,quoted+' nxref:agent:child'),quoted+' '+wrap('agent:child','结果'));
  const malformed='nxref:msg:'+'.'.repeat(100000)+'x';
  assert.equal(broker.references.expand(x,malformed),malformed);
});

test('nxref 消息和子代理递归展开，账本保留原文，重试沿用接收快照',async t=>{
  const {store,broker,c,x,codex}=fixture(t);store.pair(c.id,x.id);
  await broker.dispatch('ref.capture',{actor:cc,agent_id:'child',text:'长正文'});
  const first=broker.send({actor:cc,message:'任务 nxref:agent:child。'}) as any;
  assert.equal(store.message(first.message_id).body,'任务 nxref:agent:child。');
  const next=broker.send({actor:{...cc,callId:'nested'},message:`沿用 nxref:msg:${first.message_id}.`}) as any;
  await broker.dispatch('ref.capture',{actor:cc,agent_id:'child',text:'后续答案'});
  assert.equal((broker.send({actor:cc,message:'任务 nxref:agent:child。'}) as any).message_id,first.message_id);
  const firstBody='任务 '+wrap('agent:child','长正文')+'。',nextBody='沿用 '+wrap('msg:'+first.message_id,firstBody)+'.';
  await broker.pump();assert.deepEqual(codex.delivered.map(m=>m.body),[firstBody,nextBody]);
  assert.equal(broker.references.message(store.message(next.message_id)),nextBody);
  assert.throws(()=>broker.send({actor:cc,message:'修改'}),code('idempotency_conflict'));
  const expanded:any=await broker.dispatch('ref.expand',{actor:cx,text:`转给子代理 nxref:msg:${first.message_id}`});
  assert.equal(expanded.text,'转给子代理 '+wrap('msg:'+first.message_id,firstBody));
});

test('nxref 未知、跨根、旧配对、循环和大小错误均拒绝，不落账',async t=>{
  const {store,broker,c,x}=fixture(t);store.pair(c.id,x.id);
  broker.references.capture(c,'same-id','自己的答案');
  for(const raw of ['nxref:msg:missing','nxref:agent:same-id'])await assert.rejects(broker.dispatch('ref.expand',{actor:cx,text:raw}),code('ref_missing'));
  broker.references.capture(x,'a','nxref:agent:b');broker.references.capture(x,'b','nxref:agent:a');
  await assert.rejects(broker.dispatch('ref.expand',{actor:cx,text:'nxref:agent:a'}),code('ref_cycle'));
  broker.references.capture(x,'large','中'.repeat(50000));
  await assert.rejects(broker.dispatch('ref.expand',{actor:cx,text:'nxref:agent:large nxref:agent:large'}),code('ref_too_large'));
  const count=store.messages().length;assert.throws(()=>broker.send({actor:cx,message:'nxref:msg:missing'}),code('ref_missing'));assert.equal(store.messages().length,count);
  const source=broker.send({actor:cc,message:'原配对'}) as any;
  const other=store.register(registration('claude','other'));store.pair(other.id,x.id,true);
  await assert.rejects(broker.dispatch('ref.expand',{actor:cx,text:'nxref:msg:'+source.message_id}),code('ref_missing'));
});

test('语法不完整的 nxref 说明保留原文，同一正文内合法引用仍展开',t=>{
  const {broker,c}=fixture(t);broker.references.capture(c,'answer','保存的答案');
  const prose='格式为 nxref:msg:、nxref:agent: 或 nxref:unknown:id；示例 nxref:agent:answer。';
  assert.equal(broker.references.expand(c,prose),'格式为 nxref:msg:、nxref:agent: 或 nxref:unknown:id；示例 '+wrap('agent:answer','保存的答案')+'。');
});

for(const subagentSend of ['allow-verified','deny'] as const)test('Codex hook 原生展开保留所有参数，正常失败 deny；仅已核验根捕获子代理答案：'+subagentSend,async t=>{
  const {store,broker,c,x}=fixture(t,{subagentSend});store.pair(c.id,x.id);
  const context_key=`${process.pid}:test:x`;
  await broker.dispatch('hook',{session_id:'x',hook_event_name:'SessionStart',context_key});
  const stop={session_id:'x',hook_event_name:'SubagentStop',context_key,agent_id:'child',last_assistant_message:'子代理最终答案',model:'small'};
  await broker.dispatch('hook',{...stop,context_key:'foreign'});
  await assert.rejects(broker.dispatch('ref.expand',{actor:cx,text:'nxref:agent:child'}),code('ref_missing'));
  await broker.dispatch('hook',{...stop,agent_path:'/root/reference_child'});assert.equal(store.peer(x.id).model,undefined);
  assert.equal(broker.references.expand(x,'nxref:agent:/root/reference_child'),wrap('agent:/root/reference_child','子代理最终答案'));
  const tool={message:'任务 nxref:agent:child',task_name:'child2',model:'gpt-6-sol',reasoning_effort:'high',fork_turns:'none'};
  const hook={session_id:'x',hook_event_name:'PreToolUse',context_key,tool_name:'spawn_agent',tool_input:tool};
  const result:any=await broker.dispatch('hook',hook);
  assert.equal(result.hookSpecificOutput.permissionDecision,'allow');assert.deepEqual(result.hookSpecificOutput.updatedInput,{...tool,message:'任务 '+wrap('agent:child','子代理最终答案')});
  for(const name of ['collaborationspawn_agent','collaboration.spawn_agent'])assert.deepEqual((await broker.dispatch('hook',{...hook,tool_name:name}) as any).hookSpecificOutput.updatedInput,result.hookSpecificOutput.updatedInput);
  for(const changed of [{session_id:'unknown'},{context_key:'foreign'},{tool_input:{message:'nxref:msg:missing'}}])assert.equal((await broker.dispatch('hook',{...hook,...changed}) as any).hookSpecificOutput.permissionDecision,'deny');
});

test('子代理答案恰好 256 KiB 可完整保留，超限仍登记完成，编号和已核验路径不沿用旧答案',async t=>{
  const {store,broker,c,x}=fixture(t);store.pair(c.id,x.id);
  const home=temporary(t),transcript_path=path.join(home,'rollout-time-x.jsonl'),agent_transcript_path=path.join(home,'child.jsonl');
  const context_key=process.pid+':test:'+transcript_path,agent_id='child',agent_path='/root/child';
  writeFileSync(transcript_path,JSON.stringify({type:'session_meta',payload:{id:'x',session_id:'x'}})+'\n','utf8');
  writeFileSync(agent_transcript_path,JSON.stringify({type:'session_meta',payload:{id:agent_id,session_id:'x',agent_path}})+'\n','utf8');
  await broker.dispatch('hook',{session_id:'x',hook_event_name:'SessionStart',context_key});
  const stop={session_id:'x',hook_event_name:'SubagentStop',agent_id,transcript_path,agent_transcript_path,agent_path:'/unverified'};
  const submit=(input:typeof stop)=>{
    projectCommandInput('codex',input,Buffer.byteLength(JSON.stringify(input)));
    assert.equal(input.agent_path,undefined);
    return hook('codex',input,()=>{},{home,configHome:home,runtime:{pid:process.pid,procStart:'test',appServer:true} as any,
      call:((method:string,params:unknown)=>broker.dispatch(method,params)) as any});
  };
  const answer='中'.repeat(87381)+'!';
  assert.equal(Buffer.byteLength(answer),256*1024);
  const first={...stop,turn_id:'one',last_assistant_message:answer,extension:'x'.repeat(2*1024*1024)};
  await submit(first);
  assert.equal(Object.hasOwn(first,'extension'),false);
  await broker.dispatch('hook',{...stop,context_key:'foreign',turn_id:'foreign',last_assistant_message:answer+'!'});
  assert.deepEqual(store.referenceCandidates(x.id),[agent_id,agent_path].map(id=>({kind:'agent',id,text:answer})));
  for(const [turn_id,project] of [['two',true],['three',false]] as const){
    const next={...stop,turn_id,last_assistant_message:answer+'!'};
    if(project)await submit(next);else await broker.dispatch('hook',{...next,context_key,agent_path});
    assert.equal(Object.hasOwn(next,'last_assistant_message'),!project);
    for(const id of [agent_id,agent_path])assert.throws(()=>broker.references.expand(x,'nxref:agent:'+id),code('ref_missing'));
  }
  assert.deepEqual(store.events().filter(row=>row.type==='subagent.completed').map(row=>(row.data as any).childTurnId),['one','two','three']);
});

test('V2 路径从原生元数据读取，同时核验根和子线程，允许宿主独立 home',t=>{
  const home=temporary(t),sessions=path.join(home,'sessions');mkdirSync(sessions);
  const file=path.join(sessions,'child.jsonl'),meta={id:'child',session_id:'root',agent_path:'/root/child'};
  const parent=path.join(sessions,'root.jsonl');writeFileSync(parent,JSON.stringify({type:'session_meta',payload:{id:'root',session_id:'root'}})+'\n','utf8');
  writeFileSync(file,JSON.stringify({type:'session_meta',payload:meta})+'\n'+JSON.stringify({type:'response_item',payload:'无需读取正文'}),'utf8');
  assert.equal(codexAgentPath('root','child',file,parent),'/root/child');
  assert.throws(()=>codexAgentPath('foreign','child',file,parent),code('unverified_parent'));assert.throws(()=>codexAgentPath('root','foreign',file,parent),code('unverified_parent'));
  const foreign=path.join(home,'foreign.jsonl');writeFileSync(foreign,JSON.stringify({type:'session_meta',payload:{...meta,id:'foreign'}}),'utf8');assert.throws(()=>codexAgentPath('root','child',file,foreign),code('unverified_parent'));
});

test('子代理元数据跨读取块时仍完整解析，并且不解析后续正文',t=>{
  const home=temporary(t),parent=path.join(home,'root.jsonl'),child=path.join(home,'child.jsonl');
  writeFileSync(parent,JSON.stringify({type:'session_meta',payload:{id:'root',session_id:'root',instructions:'中文'.repeat(200000)}})+'\n这不是 JSON','utf8');
  writeFileSync(child,JSON.stringify({type:'session_meta',payload:{id:'child',session_id:'root',agent_path:'/root/长路径',instructions:'规则'.repeat(8000)}})+'\n'+'.'.repeat(2*1024*1024),'utf8');
  assert.equal(codexAgentPath('root','child',child,parent),'/root/长路径');
});

for(const mode of ['missing','invalid','foreign'] as const)test('路径补充失败仍提交已绑定的 SubagentStop，不认领未核验路径：'+mode,async t=>{
  const home=temporary(t),parent=path.join(home,'root.jsonl'),child=path.join(home,'child.jsonl');
  writeFileSync(parent,JSON.stringify({type:'session_meta',payload:{id:'root',session_id:'root'}}),'utf8');
  if(mode!=='missing')writeFileSync(child,mode==='invalid'?'尚未完整写入':JSON.stringify({type:'session_meta',payload:{id:'child',session_id:'foreign',agent_path:'/foreign/child'}}),'utf8');
  const calls:string[]=[],input={session_id:'root',hook_event_name:'SubagentStop',agent_id:'child',agent_path:'/unverified/child',agent_transcript_path:child,transcript_path:parent,last_assistant_message:'已完成'};
  const result=await hook('codex',input,()=>{}, {home,configHome:home,runtime:{pid:process.pid,procStart:'test',appServer:true} as any,call:(async(method:string,params:any)=>{calls.push(method);assert.equal(params.agent_path,undefined);assert.equal(params.agent_id,'child');return{accepted:true};}) as any});
  assert.deepEqual(result,{accepted:true});assert.deepEqual(calls,['hook']);
});

test('embedded 缓存保存展开正文，问题来源核验读取同一快照',async t=>{
  const {store,broker,c,x}=fixture(t);store.pair(c.id,x.id);store.saveEndpoint({...store.endpoint(c.id)!,mode:'embedded'});
  broker.references.capture(x,'child','原始任务');const sent:any=broker.send({actor:cx,message:'nxref:agent:child'});
  const expanded=wrap('agent:child','原始任务');
  const result:any=broker.receive(cc);assert.equal(result.messages[0].message,expanded);assert.equal(result.messages[0].relationship,undefined);assert.equal(result.messages[0].in_reply_to,undefined);
  assert.equal((store.setting<any>(`receive:${c.id}:${cc.sessionId}:ref`)).messages[0].message,expanded);
  assert.equal((await broker.dispatch('question.origin',{actor:cc,message_id:sent.message_id}) as any).body,expanded);
});

test('代理路径 ID 与 UUID 都能捕获和展开，边界计入字节上限',async t=>{
  const {broker,c}=fixture(t);
  for(const id of ['/root/reference_child','root/child-2','01234567-89ab-cdef-0123-456789abcdef']){
    broker.references.capture(c,id,'最终答复');assert.equal(broker.references.expand(c,'nxref:agent:'+id),wrap('agent:'+id,'最终答复'));
  }
  for(const id of ['/root/../child','/root//child','/root/child/'])assert.throws(()=>broker.references.capture(c,id,'答案'),code('agent_incomplete'));
  broker.references.capture(c,'boundary','x'.repeat(256*1024));assert.throws(()=>broker.references.expand(c,'nxref:agent:boundary'),code('ref_too_large'));
});

test('行内三反引号与后续代码围栏各自闭合，展开保留引用后的标点',t=>{
  const {broker,c}=fixture(t);broker.references.capture(c,'child','答案');
  const literal='说明 ```nxref:agent:example``` 和「nxref:msg:example」\n';
  const fence='> ```text\n> nxref:agent:example\n> ```\n';
  const input=literal+'第一处 nxref:agent:child:\n'+fence+'第二处 nxref:agent:child：最后 nxref:agent:child、';
  const expanded=wrap('agent:child','答案');
  assert.equal(broker.references.expand(c,input),literal+'第一处 '+expanded+':\n'+fence+'第二处 '+expanded+'：最后 '+expanded+'、');
});

test('深层引用可以正常展开，反复引用同一份子树全程共用字节上限',t=>{
  const {broker,c}=fixture(t);
  broker.references.capture(c,'leaf','最终答案');
  let previous='leaf';
  for(let i=0;i<3000;i++){
    const id='chain-'+i;broker.references.capture(c,id,'nxref:agent:'+previous);previous=id;
  }
  const expanded=broker.references.expand(c,'nxref:agent:'+previous);
  assert.equal(expanded.match(/\[\/nxref\]/g)?.length,3001);
  assert.match(expanded,/最终答案/);
  previous='leaf';
  for(let i=0;i<35;i++){
    const id='branch-'+i,child='nxref:agent:'+previous;
    broker.references.capture(c,id,child+' '+child);previous=id;
  }
  assert.throws(()=>broker.references.expand(c,'nxref:agent:'+previous),code('ref_too_large'));
});

function referenceWindow(host:'claude'|'codex',sessionId:string,pid:number,configHome:string){
  return registration(host,sessionId,{contextStart:true,endpoint:{mode:host==='claude'?'claude-inbox':'embedded',
    address:'window-'+pid,epoch:pid+':'+sessionId,pid,procStart:'generation-'+pid,configHome}});
}

test('未组队的 Claude 原会话换进程后仍能引用子代理答案，复用提示和过期策略一致',async t=>{
  const {store,broker,c}=fixture(t),first=store.bindings.current(c.id)!;
  await broker.dispatch('ref.capture',{actor:{...cc,binding:first},agent_id:'child',text:'原会话结论'});
  store.deactivate(c.id);store.updatePeer(c.id,{state:'offline'});
  const resumed=store.register(referenceWindow('claude','c',first.pid+1,first.configHome));
  assert.notEqual(resumed.id,c.id);
  const actor={...cc,binding:store.bindings.current(resumed.id)!};
  store.register({...referenceWindow('claude','c#child',first.pid+1,first.configHome),kind:'subagent',parentId:'c',expectedBinding:actor.binding});
  await assert.rejects(broker.dispatch('ref.capture',{actor:{...actor,sessionId:'c#child',via:'child'},agent_id:'child',text:'越权改写'}),code('subagent_denied'));
  const expand=()=>broker.dispatch('ref.expand',{actor,text:'nxref:agent:child'});
  assert.deepEqual(await expand(),{text:wrap('agent:child','原会话结论')});
  assert.deepEqual(store.referenceCandidates(resumed.id),[{kind:'agent',id:'child',text:'原会话结论'}]);
  store.maintain({referenceMaxAgeMs:1},Date.now()+10);
  await assert.rejects(expand(),code('ref_missing'));
});

test('Codex 同窗切换原生会话隔离重名子代理，切回后编号与路径仍指向各自答案',t=>{
  const {store,broker}=fixture(t),refs=broker.references;
  const open=(id:string)=>store.register(referenceWindow('codex',id,41,broker.home));
  const first=open('first'),names=['child','/root/check'];
  refs.captureCompletion(first,'child','/root/check','第一份');
  const other=open('other');assert.equal(other.id,first.id);
  for(const name of names)assert.throws(()=>refs.expand(other,'nxref:agent:'+name),code('ref_missing'));
  assert.deepEqual(store.referenceCandidates(other.id),[]);
  refs.captureCompletion(other,'child','/root/check','第二份');
  const back=open('first');
  for(const name of names)assert.equal(refs.expand(back,'nxref:agent:'+name),wrap('agent:'+name,'第一份'));
});

test('Codex 结束会话后拒绝有无租约的迟到完成，原会话恢复后仅核验通过的空答案撤销引用',async t=>{
  const {store,broker}=fixture(t),input=referenceWindow('codex','moving',63,broker.home);
  const {sessionId:session_id,endpoint:{pid,procStart}}=input,context_key=`${pid}:${procStart}:${session_id}`;
  const open=()=>store.register({...input,hookContextKey:context_key});
  const root=open(),actor={...cx,sessionId:session_id,binding:store.bindings.current(root.id)!};
  const stop={session_id,context_key,hook_event_name:'SubagentStop',agent_id:'child',agent_path:'/root/check'};
  await broker.dispatch('hook',{...stop,actor,last_assistant_message:'已核验答案'});
  await broker.dispatch('hook',{session_id,context_key,actor,hook_event_name:'SessionEnd'});
  assert.deepEqual(await broker.dispatch('context.lookup',{host:'codex',configHome:broker.home,pid,procStart,session_id,boundary_started_at:Date.now()}),{});
  await assert.rejects(broker.dispatch('hook',{...stop,actor}),code('stale_context'));
  await assert.rejects(broker.dispatch('hook',{...stop,last_assistant_message:'迟到答案'}),code('stale_context'));
  await assert.rejects(broker.dispatch('ref.capture',{actor,agent_id:'child',text:'迟到答案'}),code('stale_context'));
  assert.deepEqual(store.referenceCandidates(root.id),[]);

  const resumed=open(),current={...actor,binding:store.bindings.current(resumed.id)!};
  for(const id of [stop.agent_id,stop.agent_path])
    assert.deepEqual(await broker.dispatch('ref.expand',{actor:current,text:'nxref:agent:'+id}),{text:wrap('agent:'+id,'已核验答案')});
  await broker.dispatch('hook',{...stop,actor:current});
  assert.deepEqual(store.referenceCandidates(resumed.id),[]);
});

test('同号原生会话不能跨宿主或配置目录引用，接续原成员编号也不例外',t=>{
  const {store,broker,c,x}=fixture(t),first=store.bindings.current(c.id)!;
  store.pair(c.id,x.id);broker.references.capture(c,'child','原配置私有答案');
  store.setSetting('ref:agent:'+c.id+':legacy','原配置旧答案');
  const codex=store.register(referenceWindow('codex','c',42,first.configHome));
  const moved=store.register(referenceWindow('claude','c',43,temporary(t)),{peerId:c.id,previousKey:first.key});
  assert.equal(moved.id,c.id);
  for(const peer of [codex,moved]){
    assert.throws(()=>broker.references.expand(peer,'nxref:agent:child'),code('ref_missing'));
    assert.deepEqual(store.referenceCandidates(peer.id),[]);
  }
  const original=store.register(referenceWindow('claude','c',44,first.configHome));
  assert.equal(broker.references.expand(original,'nxref:agent:legacy'),wrap('agent:legacy','原配置旧答案'));
});

test('首次维护前同窗切换会话，旧成员键仍只归原会话',t=>{
  const {store,broker}=fixture(t);
  const open=(id:string)=>store.register(referenceWindow('codex',id,45,broker.home));
  const first=open('first');
  store.setSetting('ref:agent:'+first.id+':child','原会话');
  const other=open('other');
  assert.equal(other.id,first.id);
  assert.throws(()=>broker.references.expand(other,'nxref:agent:child'),code('ref_missing'));
  assert.equal(broker.references.expand(open('first'),'nxref:agent:child'),wrap('agent:child','原会话'));
});

test('启动合并临时窗口前按各自会话迁移旧键，迟到登记回滚，重名来源不能复活',t=>{
  const {store,broker,c}=fixture(t),now=Date.now();
  t.mock.timers.enable({apis:['Date'],now});
  const window=(id:string,pid:number)=>referenceWindow('codex',id,pid,broker.home);
  const old=store.register(window('before',46)),input={...window('after',47),boundaryStartedAt:now};
  store.rooms.create([c.id,old.id]);
  store.deactivate(old.id);store.updatePeer(old.id,{state:'offline'});
  const fresh=store.register(input),other=store.register(window('after',48));
  const key='ref:agent:'+fresh.id+':child';
  store.setSetting('ref:agent:'+old.id+':child','原会话');
  store.setSetting(key,'接续会话');
  for(const peer of [fresh,other])store.setSetting('ref:agent:'+peer.id+':duplicate','归属冲突');
  t.mock.timers.tick(10);
  assert.throws(()=>store.adopt(old.id,{...input,boundaryStartedAt:now-1},fresh.id),{code:'stale_context'});
  assert.equal(store.setting(key),'接续会话');
  const joined=store.adopt(old.id,input,fresh.id,{continuation:true});
  assert.deepEqual(store.referenceCandidates(joined.id),[{kind:'agent',id:'child',text:'接续会话'}]);
  assert.equal(store.settingUpdatedAt(store.agentReferences.keys(joined).get('child')!),now);
  const original=store.register(window('before',49));
  assert.equal(broker.references.expand(original,'nxref:agent:child'),wrap('agent:child','原会话'));
});

test('旧成员键只接续归属唯一的答案，本轮缺少答案时不能回退到旧值',t=>{
  const {store,broker}=fixture(t),refs=broker.references;
  const open=(id:string,pid:number)=>store.register(referenceWindow('codex',id,pid,broker.home));
  const original=open('same',51),mixed=open('before',52);
  const switched=open('after',52);assert.equal(switched.id,mixed.id);
  store.setSetting('ref:agent:'+mixed.id+':child','不明归属');
  store.setSetting('ref:agent:'+original.id+':child','唯一归属');
  assert.throws(()=>refs.expand(switched,'nxref:agent:child'),code('ref_missing'));
  assert.deepEqual(store.referenceCandidates(switched.id),[]);
  const resumed=open('same',53);
  assert.equal(refs.expand(resumed,'nxref:agent:child'),wrap('agent:child','唯一归属'));
  refs.captureCompletion(resumed,'child',undefined,undefined);
  assert.throws(()=>refs.expand(resumed,'nxref:agent:child'),code('ref_missing'));
});

test('同根子代理路径冲突时只认各自编号，更新和撤销同步移除旧路径',t=>{
  const {store,broker}=fixture(t),refs=broker.references;
  const root=store.register(referenceWindow('codex','private-root',54,broker.home));
  const read=(name:string)=>refs.expand(root,'nxref:agent:'+name);
  refs.captureCompletion(root,'a','/root/check','甲');
  refs.captureCompletion(root,'b','/root/check','乙');
  assert.throws(()=>read('/root/check'),code('ref_missing'));
  assert.equal(read('a'),wrap('agent:a','甲'));assert.equal(read('b'),wrap('agent:b','乙'));
  assert.deepEqual(store.referenceCandidates(root.id).map(row=>row.id),['b','a']);
  const keys=store.settingKeys('ref:agent-session');
  assert.equal(keys.length,2);
  for(const key of keys)assert.ok(!key.includes(root.sessionId!)&&!key.includes(broker.home)&&!key.includes(root.id));
  refs.captureCompletion(root,'a','/root/other','甲改');
  assert.equal(read('/root/check'),wrap('agent:/root/check','乙'));
  refs.captureCompletion(root,'b',undefined,'乙改');
  refs.captureCompletion(root,'a',undefined,undefined);
  for(const name of ['a','/root/check','/root/other'])assert.throws(()=>read(name),code('ref_missing'));
  assert.deepEqual(store.referenceCandidates(root.id),[{kind:'agent',id:'b',text:'乙改'}]);
});

test('无配置证据只在原成员原进程引用，独立服务按唯一配置归属接续',async t=>{
  const {store,broker,x}=fixture(t),refs=broker.references;
  const open=(pid:number,configHome?:string)=>store.register(registration('codex','x',{endpoint:{
    mode:'app-server',address:'unix://server-'+pid,epoch:'server-'+pid,pid,procStart:'test-'+pid,configHome}}));
  refs.capture(x,'child','仅限原进程');
  const other=open(55);assert.notEqual(other.id,x.id);
  assert.throws(()=>refs.expand(other,'nxref:agent:child'),code('ref_missing'));
  const first=open(56,broker.home);refs.capture(first,'child','可接续');
  const resumed=open(57,broker.home);
  assert.equal(refs.expand(resumed,'nxref:agent:child'),wrap('agent:child','可接续'));
  store.saveEndpoint({...store.endpoint(resumed.id)!,epoch:'foreign',configHome:temporary(t)});
  await assert.rejects(broker.dispatch('ref.capture',{actor:{...cx,memberId:resumed.id},agent_id:'child',text:'归属不明'}),code('unverified_identity'));
  assert.throws(()=>refs.expand(resumed,'nxref:agent:child'),code('ref_missing'));
  assert.deepEqual(store.referenceCandidates(resumed.id),[]);
  store.deactivate(resumed.id,'foreign');
  assert.equal(refs.expand(resumed,'nxref:agent:child'),wrap('agent:child','可接续'));
  assert.equal(refs.expand(x,'nxref:agent:child'),wrap('agent:child','仅限原进程'));
});

test('失效根绑定、冒用根身份与同号旧进程的回调不能改写当前答案',async t=>{
  const {store,broker,x}=fixture(t),refs=broker.references;
  const first=store.register(referenceWindow('codex','switched',58,broker.home));
  const stale={...cx,sessionId:first.sessionId!,binding:store.bindings.current(first.id)!};
  const next=store.register(referenceWindow('codex','next',58,broker.home));
  await assert.rejects(broker.dispatch('ref.capture',{actor:stale,agent_id:'child',text:'过期'}),code('stale_context'));
  refs.captureCompletion(first,'child',undefined,'过期');assert.deepEqual(store.referenceCandidates(next.id),[]);
  refs.capture(x,'child','原答案');
  const via={...cx,via:'fake'},old='59:old:x';
  store.setSetting('hookContext:'+old,'x');
  await assert.rejects(broker.dispatch('ref.capture',{actor:via,agent_id:'child',text:'冒用'}),code('subagent_denied'));
  for(const extra of [{actor:via},{context_key:old},{actor:cx,session_id:'other'}])
    await broker.dispatch('hook',{session_id:'x',hook_event_name:'SubagentStop',agent_id:'child',last_assistant_message:'冒用',...extra});
  assert.equal(refs.expand(x,'nxref:agent:child'),wrap('agent:child','原答案'));
});

test('维护先处理旧键归属，再裁剪沿袭；迁移不延期，重复来源和混用记录不能复活',t=>{
  const {store,broker}=fixture(t),refs=broker.references;
  const open=(id:string,pid:number)=>store.register(referenceWindow('codex',id,pid,broker.home));
  const a=open('same',60),b=open('same',61),mixed=open('previous',62),next=open('next',62);
  const single='ref:agent:'+a.id+':single';
  store.setSetting(single,'唯一');
  const updatedAt=store.settingUpdatedAt(single)!;
  for(const peer of [a,b,mixed])store.setSetting('ref:agent:'+peer.id+':child','无法区分');
  store.setSetting('ref:agent:'+a.id+':/root/old','关联编号未知');
  assert.deepEqual(store.referenceCandidates(b.id),[{kind:'agent',id:'single',text:'唯一'}]);
  store.maintain({historyMaxAgeMs:1},Date.now()+10);
  assert.equal(store.settingUpdatedAt(store.agentReferences.keys(b).get('single')!),updatedAt);
  assert.equal(store.setting(single),undefined);
  assert.deepEqual(store.bindings.lineage(next.id).map(row=>row.sessionId),['next']);
  for(const peer of [a,b,next])assert.throws(()=>refs.expand(peer,'nxref:agent:child'),code('ref_missing'));
  store.maintain({referenceMaxAgeMs:1},Date.now()+20);
  assert.deepEqual(store.referenceCandidates(b.id),[]);
});
