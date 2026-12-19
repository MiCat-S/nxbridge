import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { appendFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fixture, lifecycle } from './support/broker-fixture.js';
import { temporary } from './support/temporary.js';
import { registration } from './support/registration.js';
import { SubagentCompletions } from '../broker/subagent-completions.js';
import { PatrolReads } from '../hosts/codex/codex-patrol-reads.js';
import { CODEX_WAKE_RETRY_MS } from '../hosts/codex/codex-wake.js';
import { HEALTH_UNVERIFIED_MS } from '../broker/health/notice-policy.js';
import { SUBAGENT_PROGRESS_STALE_MS } from '../broker/subagent-completions.js';
import type { DeliveryHealth } from '../broker/health/delivery.js';
import { BridgeError, DeliveryError } from '../shared/errors.js';
import { HEALTH_WAKE_NOTICE, WAKE_NOTICE, ownChildrenWakeId } from '../types.js';
import { hook as nativeHook } from '../integration/hooks/hook-control.js';
import { hookClient } from '../integration/hooks/hook-client.js';
import { overrideEnvironment } from './support/environment.js';
import { hookBudget } from '../shared/time-budget.js';

function setup(t:TestContext){
  const f=fixture(t),pair=f.store.pair(f.c.id,f.x.id),broker=f.broker as any;

  broker.pump=async()=>{};
  let native=0,queued=0,queuedPrompt:string|undefined;
  (f.codex as any).wakeSubagents=async(_p:any,_e:any,_s:any,authorize:()=>Promise<boolean>)=>await authorize()?'wake-'+(++native):undefined;
  (f.codex as any).queueWake=async(_p:any,_e:any,authorize:()=>Promise<void>,spawn:()=>void,text:string,marker?:()=>string)=>{
    await authorize();spawn();queued++;queuedPrompt=marker?text+'\n'+marker():text;
  };
  (f.codex as any).queueWakeReady=async()=>true;
  const peer=()=>f.store.peer(f.x.id),endpoint=()=>f.store.endpoint(f.x.id)!,ledger=f.broker.subagentCompletions;
  const hook=(event:string,fields:Record<string,unknown>={})=>f.broker.dispatch('hook',{session_id:'x',actor:{host:'codex',sessionId:'x',callId:'completion-hook'},hook_event_name:event,...fields}) as Promise<any>;
  const child=(id='child',turn='run',file?:string)=>hook('SubagentStop',{agent_id:id,turn_id:turn,...(file?{transcript_path:file}:{})});
  const signal=()=>broker.signalCodexWake(peer(),endpoint());

  const patrolStatus=(actor:Parameters<typeof f.broker.status>[0])=>{
    broker.refreshSubagentHold(peer());
    return broker.status(actor);
  };
  const prompt=(text=HEALTH_WAKE_NOTICE)=>hook('UserPromptSubmit',{prompt:text,turn_id:'parent-next'});
  return{...f,broker,pair,peer,endpoint,ledger,hook,child,signal,prompt,patrolStatus,queuedPrompt:()=>queuedPrompt,counts:()=>({native,queued})};
}

test('独立唤醒的 Hook 先于原生回执，仍以原提交编号跟踪到终态',async t=>{
  const f=setup(t),peer=f.peer(),scope=f.ledger.context(peer)!;
  await f.child();
  (f.codex as any).wakeSubagents=async(_p:unknown,_e:unknown,_s:unknown,authorize:()=>Promise<boolean>,message:()=>string)=>{
    assert.ok(await authorize());
    const prompt=message();assert.ok(ownChildrenWakeId(prompt));
    assert.match((await f.prompt(prompt)).hookSpecificOutput.additionalContext,/own_subagents_completed/);
    assert.equal(f.ledger.blocked(peer),true);
    return 'parent-next';
  };
  await f.signal();
  assert.deepEqual(f.ledger.wakeTurns(peer,scope),['parent-next']);
  f.ledger.completedWake(peer,scope,'parent-next');
  assert.deepEqual(f.ledger.wakeTurns(peer,scope),[]);
});

for(const restart of [false,true])test('早到的 Hook 缺轮号，终态先于原生响应时按原预约结清'+(restart?'（进程重建）':''),async t=>{
  const f=setup(t),peer=f.peer(),scope=f.ledger.context(peer)!;
  await f.child();
  if(restart)t.mock.method(f.broker,'syncSubagentWake',()=>{});
  Object.assign(f.codex,{wakeSubagents:async(_peer:unknown,_endpoint:unknown,_signal:unknown,authorize:()=>Promise<boolean>,message:()=>string)=>{
    assert.ok(await authorize());
    const id=ownChildrenWakeId(message());assert.ok(id);
    f.ledger.started(peer,true,id);
    f.broker.completeCodexWake(peer,scope,'parent-next');
    return 'parent-next';
  }});
  await f.signal();
  assert.equal(f.broker.codexWake.status(peer.id)?.completed,true);
  const ledger=restart?new SubagentCompletions(f.store):f.ledger;
  if(restart)ledger.recoverBatches();
  assert.deepEqual(ledger.wakeTurns(peer,scope),[]);
  assert.equal(ledger.hasOpenSubmission(peer),false);
  assert.equal(ledger.available(peer),true);
});

test('无编号旧 Hook 不吞掉在途提交的回滚，晚到的队列回调只结算原预约',async t=>{
  const f=setup(t),peer=f.peer(),scope=f.ledger.context(peer)!;
  await f.child();
  const first=f.ledger.reserve(peer,'native')!;
  f.ledger.started(peer,true);
  f.ledger.outcome(peer,first,'not_submitted');
  assert.equal(f.ledger.pending(peer),true);
  const queued=f.ledger.reserve(peer,'queue')!;
  f.ledger.outcome(peer,queued,'queued');
  f.ledger.started(peer);
  const other=f.ledger.reserve(peer,'native_existing')!;
  f.ledger.started(peer,true,queued,'old-queue');
  f.ledger.outcome(peer,other,'submitted','other');
  assert.deepEqual(f.ledger.wakeTurns(peer,scope),['old-queue']);
  assert.equal(f.ledger.wakeTurn(peer,scope),'other');
  f.ledger.completedWake(peer,scope,'old-queue');
  assert.deepEqual(f.ledger.wakeTurns(peer,scope),[]);
});

test('旧子代理去重记录迁移到按编号查询的持久键，重建协调器仍不会重提旧完成',async t=>{
  const f=setup(t),peer=f.peer(),scope=f.ledger.context(peer),key='subagentCompletions:'+peer.id;
  assert.ok(scope);
  f.store.setSetting(key,{scope,seen:[JSON.stringify(['old-agent','old-turn'])],pending:[]});
  await f.ledger.observe(peer,undefined);
  assert.deepEqual(f.store.setting(key),{scope,seen:[],pending:[]});
  const reopened=new SubagentCompletions(f.store);
  reopened.record(peer,'old-agent','old-turn',undefined,undefined);
  assert.equal(reopened.status(peer),undefined);
  reopened.record(peer,'old-agent','new-turn',undefined,undefined);
  reopened.record(peer,'old-agent','new-turn',undefined,undefined);
  assert.deepEqual(reopened.forwardChildren(peer).pending,['new-turn']);
  assert.deepEqual(f.store.setting<{seen?:unknown}>(key)?.seen,[]);
});

async function observedChild(t:TestContext){
  const f=setup(t),file=path.join(temporary(t),'observed-child.jsonl'),row=(value:unknown)=>JSON.stringify({timestamp:new Date().toISOString(),...(value as object)})+'\n';
  const append=(value:unknown)=>appendFileSync(file,row(value),'utf8');
  writeFileSync(file,row({type:'session_meta',payload:{id:'x'}})+row({type:'event_msg',payload:{type:'task_started',turn_id:'parent'}}),'utf8');
  await f.child('child','run',file);
  append({type:'event_msg',payload:{type:'item_completed',thread_id:'x',turn_id:'parent',item:{type:'SubAgentActivity',kind:'completed',id:'subagent-completed-run',agent_thread_id:'child',agent_path:'/root/child'}}});
  const result=(agent='child',sequence=10)=>{
    append({type:'inter_agent_communication_metadata',payload:{trigger_turn:false}});
    append({type:'response_item',metadata:{history_sequence:sequence},payload:{type:'agent_message',author:'/root/'+agent,recipient:'/root',content:[{type:'input_text',text:'Message Type: FINAL_ANSWER\nTask name: /root\nSender: /root/'+agent+'\nPayload:\n完成'}],internal_chat_message_metadata_passthrough:{turn_id:'parent',content_item_metadata:[{provenance:{type:'tool',namespace:'collaboration'}}]}}});
  };
  const tool=()=>append({type:'event_msg',payload:{type:'mcp_tool_call_begin',turn_id:'parent'}});
  const end=()=>append({type:'event_msg',payload:{type:'task_complete',turn_id:'parent'}});
  const observe=()=>f.ledger.observe(f.peer(),file);
  return{...f,file,append,result,tool,end,observe};
}

test('旧核验宽限结束后，新的子结果和跨批检查保持等待，但无法连接仍须提示',async t=>{
  t.mock.timers.enable({apis:['Date'],now:Date.now()});
  const f=await observedChild(t),peer=f.peer(),patrol=new PatrolReads();
  await f.ledger.observe(peer,undefined);t.mock.timers.tick(HEALTH_UNVERIFIED_MS+1);
  assert.equal(f.ledger.refreshWait(peer),'child_unverified');
  f.ledger.record(peer,'second','run2','/root/second',f.file);
  assert.equal(f.ledger.pending(peer),false);
  patrol.claim(8*1024*1024);
  await f.ledger.observe(peer,f.file,undefined,patrol);
  assert.equal(f.ledger.scanning(peer),true);
  assert.equal(f.ledger.refreshWait(peer),'children');
  assert.equal(f.ledger.observation(peer).state,'checking');
  f.store.updatePeer(peer.id,{state:'unknown'});
  f.broker.refreshSubagentHold(f.peer());
  const hold=f.broker.pairAnomalies.evidence(f.peer()).subagentHold;
  assert.match(hold.reason,/不可达/);assert.ok(!hold.observing);
  assert.deepEqual(f.counts(),{native:0,queued:0});
});

for(const compact of [false,true])test('同会话刷新可以保留已落盘、未采样的子结果，设置快照后须重新绑定历史 '+compact,async t=>{
  const f=await observedChild(t),peer=f.peer(),scope=f.ledger.context(peer)!;
  f.result();if(compact)f.append({type:'compacted',payload:{}});f.end();await f.observe();
  assert.equal(f.ledger.refreshWait(peer),'children');
  assert.ok(f.ledger.consume(peer,scope));
  assert.equal(f.ledger.refreshWait(peer),undefined);
  const refresh=f.broker.refreshDelivery(undefined,false,true);
  const verify=()=>refresh.verify(peer,f.endpoint(),{id:peer.sessionId,path:f.file,turns:[]},undefined,()=>refresh.guard(peer,false));
  refresh.guard(peer,false);
  assert.throws(()=>f.broker.refreshDelivery().guard(peer,false),{code:'delivery_unsettled'});
  assert.throws(()=>f.broker.refreshDelivery(undefined,true,true).guard(peer,false),{code:'delivery_unsettled'});
  f.append({type:'event_msg',payload:{type:'thread_settings_applied'}});
  await verify();refresh.guard(peer,true);
  assert.equal(f.ledger.status(peer)?.unconfirmed,1);
  const hook=f.ledger.holdWakeHook(peer,scope,performance.now()+10000)!;
  assert.throws(()=>refresh.guard(peer,true),{code:'delivery_unsettled'});hook();
  refresh.guard(peer,true);
  f.append({type:'event_msg',payload:{type:'thread_settings_applied'}});
  assert.throws(()=>refresh.guard(peer,true),{code:'delivery_unsettled'});
  await verify();refresh.guard(peer,true);
  if(compact)f.ledger.record(peer,'second','new-turn',undefined,f.file);
  else f.append({type:'event_msg',payload:{type:'thread_rolled_back',num_turns:1}});
  assert.throws(()=>refresh.guard(peer,true),{code:'delivery_unsettled'});
  await f.observe();assert.ok(f.ledger.refreshWait(peer));
});

for(const state of ['queued','unknown','submitted'] as const)test('已读后仍核实原子任务唤醒，普通来信接管预约不能顶替原回执 '+state,async t=>{
  t.mock.timers.enable({apis:['Date'],now:Date.now()});
  const f=await observedChild(t),peer=f.peer(),scope=f.ledger.context(peer)!;
  const id=f.ledger.reserve(peer,'native')!;
  f.result();
  f.append({type:'response_item',metadata:{history_sequence:11,sampled_through_sequence:10},
    payload:{type:'message',role:'assistant',content:[{type:'output_text',text:'收到'}],internal_chat_message_metadata_passthrough:{turn_id:'parent'}}});
  f.end();await f.observe();
  assert.equal(f.ledger.status(peer),undefined);
  t.mock.timers.tick(CODEX_WAKE_RETRY_MS);
  assert.equal(f.ledger.refreshWait(peer),'children');
  assert.equal(await f.ledger.verifyRefresh(peer,f.file),undefined);
  f.ledger.outcome(peer,id,state,state==='submitted'?'old':undefined);
  t.mock.timers.tick(CODEX_WAKE_RETRY_MS);
  const other=f.ledger.reserve(peer,'native_existing')!;
  f.ledger.outcome(peer,other,'submitted','other');
  f.ledger.completedWake(peer,scope,'other');
  assert.ok(f.ledger.requiresSettlement(peer));
  if(state==='submitted'){
    const proof=await f.ledger.verifyRefresh(peer,f.file);
    assert.deepEqual(proof?.turns,['old']);
    f.ledger.completedWake(peer,scope,'old');
    assert.equal(proof?.current(),false);
    assert.equal(f.ledger.requiresSettlement(peer),false);
  }else{
    assert.equal(f.ledger.refreshWait(peer),'child_unverified');
    assert.equal(await f.ledger.verifyRefresh(peer,f.file),undefined);
  }
});

for(const inRoom of [false,true])test('明确未写入的子任务重试耗尽，保留待办但不阻塞无损维护 '+inRoom,async t=>{
  t.mock.timers.enable({apis:['Date'],now:Date.now()});
  const f=await observedChild(t),peer=f.peer();
  if(inRoom)f.store.rooms.adoptPair(f.pair.id,f.store.rooms.room(f.pair.id)!.revision);
  f.result();f.end();await f.observe();
  let attempts=0;
  Object.assign(f.codex,{wakeSubagents:async()=>{attempts++;throw new DeliveryError('wake_route_unverified','写入前未通过核验');}});
  const signal=()=>inRoom?f.broker.signalRoomSubagentWake(peer,f.endpoint(),()=>true):f.signal();
  for(let n=0;n<6;n++){await signal();t.mock.timers.tick(CODEX_WAKE_RETRY_MS);}
  assert.equal(attempts,3);
  assert.equal(f.broker.codexWake.pending(peer.id),undefined);
  assert.equal(f.ledger.pending(peer),true);
  assert.equal(f.ledger.pairBatch(peer),undefined);
  assert.equal(f.ledger.refreshWait(peer),undefined);
  assert.ok((await f.ledger.verifyRefresh(peer,f.file))?.current());
  assert.equal(f.ledger.status(peer)?.unconfirmed,1);
});

async function observedChildren(t:TestContext){
  const f=await observedChild(t);
  f.result();await f.child('second','run2',f.file);
  f.append({type:'event_msg',payload:{type:'item_completed',thread_id:'x',turn_id:'parent',item:{
    type:'SubAgentActivity',kind:'completed',id:'subagent-completed-run2',agent_thread_id:'second',agent_path:'/root/second'}}});
  f.result('second',11);f.end();await f.observe();
  return f;
}

function onlySecondCandidate(t:TestContext,ledger:SubagentCompletions){
  const candidates=ledger['wakeCandidates'].bind(ledger);
  return t.mock.method(ledger as any,'wakeCandidates',(...args:Parameters<typeof candidates>)=>
    candidates(...args).filter(item=>item.childTurnId==='run2'));
}

for(const unknown of [false,true])test('同批仅部分写出后剩余项耗尽，维护仍核对原生'+(unknown?'未知提交':'实际轮次'),async t=>{
  t.mock.timers.enable({apis:['Date'],now:Date.now()});
  const f=await observedChildren(t),peer=f.peer();
  const batch=f.ledger.batch(peer);
  let attempts=0;
  Object.assign(f.codex,{wakeSubagents:async(_p:unknown,_e:unknown,_s:unknown,authorize:()=>Promise<boolean>)=>{
    if(!await authorize())return;
    if(++attempts!==2)throw new DeliveryError('wake_route_unverified','写入前路由失效');
    if(unknown)throw new DeliveryError('timeout','未收到原生回执',true);
    return 'partial-turn';
  }});
  await f.signal();t.mock.timers.tick(CODEX_WAKE_RETRY_MS);

  const filter=onlySecondCandidate(t,f.ledger);
  await f.signal();filter.mock.restore();
  assert.deepEqual(f.ledger.forwardChildren(peer).pending,['run']);
  assert.equal(f.broker.codexWake.status(peer.id)?.anchor,batch);
  for(let n=0;n<2;n++){t.mock.timers.tick(CODEX_WAKE_RETRY_MS);await f.signal();}
  assert.equal(attempts,3);assert.equal(f.ledger.pairBatch(peer),undefined);
  const refresh=f.broker.refreshDelivery(undefined,false,true);
  if(unknown){
    assert.equal(f.ledger.refreshWait(peer),'child_unverified');
    assert.throws(()=>refresh.guard(peer,false),{code:'delivery_unsettled'});
  }else{
    const verify=(status:string)=>refresh.verify(peer,f.endpoint(),{id:peer.sessionId,path:f.file,
      turns:[{id:'partial-turn',status,items:[]}]},undefined,()=>refresh.guard(peer,false));
    await assert.rejects(verify('inProgress'),{code:'wake_turn_unverified'});
    await verify('completed');refresh.guard(peer,true);
  }
});

for(const terminal of ['failed','interrupted'] as const)test('同批最后一次仅部分入队，剩余项耗尽后维护核实'+
  (terminal==='failed'?'失败轮次':'回执保存失败后的中断轮次'),async t=>{
  t.mock.timers.enable({apis:['Date'],now:Date.now()});
  const f=await observedChildren(t);
  f.store.updatePeer(f.x.id,{owner:'nxbridge'});
  const peer=f.peer(),save=f.store.setSetting.bind(f.store);
  let attempts=0,lost=false;
  Object.assign(f.codex,{wakeSubagents:async(_p:unknown,_e:unknown,_s:unknown,authorize:()=>Promise<boolean>)=>{
    if(++attempts===3)throw new DeliveryError('-32601','不支持唤醒');
    if(await authorize())throw new DeliveryError('wake_route_unverified','写入前路由失效');
  }});
  for(let n=0;n<2;n++){await f.signal();t.mock.timers.tick(CODEX_WAKE_RETRY_MS);}

  const filter=onlySecondCandidate(t,f.ledger);
  const fault=t.mock.method(f.store,'setSetting',(key:string,value:unknown)=>{
    if(terminal==='interrupted'&&!lost&&key==='subagentCompletions:'+peer.id&&(value as {wake?:{state:string}})?.wake?.state==='queued'){
      lost=true;throw new Error('入队回执保存失败');
    }
    save(key,value);
  });
  try{await f.signal();}finally{fault.mock.restore();filter.mock.restore();}
  assert.equal(lost,terminal==='interrupted');
  const id=ownChildrenWakeId(f.queuedPrompt());assert.ok(id);
  assert.deepEqual(f.ledger.forwardChildren(peer).pending,['run']);
  t.mock.timers.tick(CODEX_WAKE_RETRY_MS);await f.signal();
  assert.equal(attempts,3);assert.equal(f.counts().queued,1);
  assert.equal(f.ledger.holdStatus(peer)?.exhausted,true);
  assert.equal(f.broker.codexWake.pending(peer.id)?.children,id,'耗尽第一项的额度不能抹掉第二项的预约编号');

  const verify=async(turn:string,status:string)=>{
    const refresh=f.broker.refreshDelivery(undefined,false,true);
    refresh.guard(peer,false);
    await refresh.verify(peer,f.endpoint(),{id:peer.sessionId,path:f.file,turns:[{id:turn,status,items:[]}]},undefined,()=>refresh.guard(peer,false));
    refresh.guard(peer,true);
  };
  f.ledger.started(peer,true,'other-id','queued-turn');
  await assert.rejects(verify('queued-turn',terminal),{code:'delivery_unsettled'});
  f.ledger.started(peer,true,id,'queued-turn');
  await assert.rejects(verify('other-turn',terminal),{code:'wake_turn_unverified'});
  await assert.rejects(verify('queued-turn','inProgress'),{code:'wake_turn_unverified'});
  await verify('queued-turn',terminal);
  assert.equal(f.ledger.status(peer)?.unconfirmed,2,'核实唤醒轮次不代表父会话已读子结果');
});

for(const promote of [false,true])test('新子结果独享下一批唤醒次数，'+(promote?'升房后在第三次回滚前到达':'配对旧批耗尽后到达'),async t=>{
  t.mock.timers.enable({apis:['Date'],now:Date.now()});
  const f=setup(t),peer=f.peer(),covered:string[][]=[];
  const first=JSON.stringify(['child','first']),next=JSON.stringify(['child','next']);
  await f.child('child','first');
  Object.assign(f.codex,{wakeSubagents:async(_p:unknown,_e:unknown,_s:unknown,authorize:()=>Promise<boolean>)=>{
    if(!await authorize())return;
    covered.push(f.store.setting<{wake:{keys:string[]}}>('subagentCompletions:'+peer.id)!.wake.keys);
    if(promote&&covered.length===3)await f.child('child','next');
    if(covered.length<6)throw new DeliveryError('wake_route_unverified','写入前路由失效');
    if(promote)throw new DeliveryError('timeout','提交结果未知',true);
    return 'parent-wake';
  }});
  for(let n=0;n<2;n++){await f.signal();t.mock.timers.tick(CODEX_WAKE_RETRY_MS);}

  if(promote)f.store.rooms.adoptPair(f.pair.id,f.store.rooms.room(f.pair.id)!.revision);
  const signal=()=>promote?f.broker.signalRoomSubagentWake(peer,f.endpoint(),()=>true):f.signal();
  await signal();await signal();
  assert.equal(covered.length,3,'回滚后仍须退避');
  t.mock.timers.tick(CODEX_WAKE_RETRY_MS);await signal();
  assert.equal(covered.length,3,'确认耗尽的本轮不同时提交新批');
  if(!promote)await f.child('child','next');
  for(let n=0;n<4;n++){await signal();t.mock.timers.tick(CODEX_WAKE_RETRY_MS);}
  assert.deepEqual(covered,[[first],[first],[first],[next],[next],[next]]);
  assert.equal(f.ledger.status(peer)?.wake?.state,promote?'unknown':'submitted');
  const context=(await f.prompt('继续')).hookSpecificOutput.additionalContext;
  assert.match(context,/"turn":"first"/);assert.match(context,/"turn":"next"/);
  assert.equal(f.ledger.available(peer),false);
});

test('旧版耗尽记录在共用预约清空后仍保护原批，新结果可独立唤醒',async t=>{
  const f=setup(t),peer=f.peer(),scope=f.ledger.context(peer)!,key='subagentCompletions:'+peer.id;
  const old=JSON.stringify(['old','done']);
  f.store.setSetting(key,{scope,seen:[old],batchId:'prior',exhaustedBatchId:'prior',
    pending:[{key:old,agentId:'old',childTurnId:'done'}]});
  await f.signal();
  assert.equal(f.counts().native,0);
  await f.child('new','done');await f.signal();
  assert.equal(f.counts().native,1);
  assert.deepEqual(f.store.setting<{wake:{keys:string[]}}>(key)!.wake.keys,[JSON.stringify(['new','done'])]);
  assert.equal(new SubagentCompletions(f.store).status(peer)?.awaitingContext,2);
});

test('交接后原端点继续登记结果，旧的重启资格失效',async t=>{
  const f=await observedChild(t);
  f.store.updatePeer(f.x.id,{owner:'nxbridge'});
  const peer=f.peer(),source={...f.endpoint(),runtimeId:'old',managedSessionId:peer.sessionId!};
  f.store.saveEndpoint(source);
  f.result();f.end();await f.observe();
  f.ledger.consume(peer,f.ledger.context(peer));
  const marker=()=>f.store.setting<{restart?:object}>('subagentCompletions:'+peer.id)?.restart;
  f.ledger.prepareRestart(peer,source);assert.ok(marker());
  f.ledger.cancelRestart(peer,source);assert.equal(marker(),undefined);
  f.ledger.prepareRestart(peer,source);assert.ok(marker());
  f.ledger.record(peer,'new','child2',undefined,f.file);
  assert.equal(marker(),undefined);
});

for(const order of ['verified','early','unrelated'] as const)test('仅核实同会话托管重启才延续子任务去重和未读记录 '+order,async t=>{
  const f=await observedChild(t);
  f.store.updatePeer(f.x.id,{owner:'nxbridge'});
  const peer=f.peer(),source={...f.endpoint(),runtimeId:'old',managedSessionId:peer.sessionId!};
  f.store.saveEndpoint(source);
  f.result();f.end();await f.observe();
  const scope=f.ledger.context(peer)!;assert.ok(f.ledger.consume(peer,scope));
  f.ledger.prepareRestart(peer,source);
  f.store.deactivate(peer.id,source.epoch);
  f.store.saveEndpoint({...source,mode:'app-server',address:'unix://replacement',epoch:'next',runtimeId:'new',seenAt:source.seenAt+1});
  const next=new SubagentCompletions(f.store,()=>order==='early'?'old':undefined);
  if(order==='early')next.record(peer,'next-agent','run2',undefined,f.file);
  next.verifiedRestart(peer,order==='unrelated'?'other':'old');
  assert.equal(next.consume(peer,scope),undefined);
  if(order==='unrelated'){
    assert.equal(next.status(peer),undefined);
    next.record(peer,'child','run',undefined,f.file);
    assert.equal(next.status(peer)?.needsWake,1);
  }else{
    next.record(peer,'child','run',undefined,f.file);
    assert.equal(next.status(peer)?.unconfirmed,order==='early'?2:1);
    assert.equal(next.status(peer)?.needsWake,order==='early'?1:0);
    assert.doesNotMatch(next.consume(peer,next.context(peer))??'',/"turn":"run"/);
  }
});

test('只读查询在瞬断和压缩过渡期间保留原完成队列，恢复后仍可消费',async t=>{
  const f=setup(t);await f.child('pending-child','pending-turn');
  const key='subagentCompletions:'+f.x.id,before=f.store.setting(key),endpoint=f.endpoint();
  for(const patch of [{active:false},{pendingContext:true}]){
    f.store.saveEndpoint({...endpoint,...patch});assert.equal(f.ledger.available(f.peer()),false);assert.equal(f.ledger.status(f.peer()),undefined);
    assert.deepEqual(f.store.setting(key),before);
    f.store.saveEndpoint(endpoint);assert.equal(f.ledger.available(f.peer()),true);
  }
  assert.match(f.ledger.consume(f.peer(),f.ledger.context(f.peer()))!,/pending-child/);
});

test('多个直属子结果跨实例和并发只提交一轮，带上已有搭档消息，重复输入静默丢弃',async t=>{
  const f=setup(t);
  await f.child('first','run-1');await f.child('second','run-2');await f.child('first','run-1');
  assert.equal(new SubagentCompletions(f.store).pending(f.peer()),true);
  f.store.accept(f.pair,f.c,'搭档工作','partner-task');
  await Promise.all(Array.from({length:12},f.signal));
  assert.deepEqual(f.counts(),{native:1,queued:0});
  assert.equal(f.ledger.pending(f.peer()),false,'已提交的提醒不自动重放');
  assert.equal(f.ledger.available(f.peer()),true,'提交不等于已读取或 hook 消费');
  const delivered=await f.prompt(WAKE_NOTICE),context=delivered.hookSpecificOutput.additionalContext;
  assert.match(context,/first/);assert.match(context,/second/);assert.match(context,/receive_messages/);
  assert.match(context,/Do not restart or rerun/);assert.match(context,/within this turn/);
  assert.equal(f.ledger.available(f.peer()),false);
  f.store.updatePeer(f.x.id,{state:'ready'});
  await f.signal();assert.equal(f.counts().native,1);

  await f.broker.dispatch('receive',{host:'codex',sessionId:'x',callId:'read-partner'});
  f.store.updatePeer(f.x.id,{state:'ready'});
  assert.deepEqual(await f.prompt(),{continue:false});
});

test('相同子代理的新轮次可再提醒；缺少原生终止身份、不配对和子线程均不启用',async t=>{
  const f=setup(t);
  await f.child();await f.signal();await f.prompt();
  f.store.updatePeer(f.x.id,{state:'ready'});
  await f.child();await f.signal();assert.equal(f.counts().native,1);
  await f.child('child','followup');await f.signal();assert.equal(f.counts().native,2);
  const other=f.store.register(registration('codex','unpaired'));
  f.ledger.record(other,'child','run',undefined,undefined);assert.equal(f.ledger.pending(other),false);
  const nested=f.store.register(registration('codex','nested',{kind:'subagent',parentId:'x'}));
  f.ledger.record(nested,'grandchild','run',undefined,undefined);assert.equal(f.ledger.pending(nested),false);
  await f.hook('SubagentStop',{agent_id:'weak'});assert.equal(f.ledger.batch(f.peer()),undefined);
});

test('结果在父模型最后一步后到达仍唤醒，已有后续模型输出则不额外唤醒',async t=>{
  for(const read of [false,true])await t.test(String(read),async sub=>{
    const f=setup(sub),file=path.join(temporary(sub),'parent.jsonl'),row=(value:unknown)=>JSON.stringify(value)+'\n';
    writeFileSync(file,row({type:'session_meta',payload:{id:'x'}})+row({type:'event_msg',payload:{type:'task_started',turn_id:'parent'}}),'utf8');
    const output={type:'response_item',payload:{type:'message',role:'assistant',content:[{type:'output_text',text:'父线程输出'}]}};
    appendFileSync(file,row(output),'utf8');
    f.store.updatePeer(f.x.id,{state:'busy'});await f.child('child','run',file);await f.signal();assert.equal(f.counts().native,0);
    appendFileSync(file,row({type:'response_item',payload:{type:'message',role:'user',content:[{type:'input_text',text:'<subagent_notification>\n'+JSON.stringify({agent_path:'child',status:{completed:'结果'}})+'\n</subagent_notification>'}],internal_chat_message_metadata_passthrough:{content_item_kinds:['multi_agent.subagent_notification']}}}), 'utf8');
    if(read)appendFileSync(file,row(output),'utf8');
    await f.hook('Stop',{turn_id:'parent',transcript_path:file});
    f.store.updatePeer(f.x.id,{state:'ready'});await f.signal();
    assert.equal(f.counts().native,read?0:1);
  });
});

test('长父轮次在 Stop 的首个扫描批次后保持唤醒占用，后续观察自动结清',async t=>{
  const f=await observedChild(t);
  f.append({type:'response_item',payload:{type:'message',role:'user',content:[{type:'input_text',
    text:'<subagent_notification>\n{"agent_path":"child","status":{"completed":"结果"}}\n</subagent_notification>'}],
    internal_chat_message_metadata_passthrough:{content_item_kinds:['multi_agent.subagent_notification']}}});
  f.append({type:'response_item',payload:{type:'message',role:'assistant',content:[{type:'output_text',text:'父轮次已读取'}]}});
  const padding=JSON.stringify({type:'response_item',payload:{type:'function_call_output',output:'x'.repeat(9*1024*1024)}})+'\n';
  appendFileSync(f.file,padding);
  await f.hook('Stop',{turn_id:'parent',transcript_path:f.file});
  f.store.updatePeer(f.x.id,{state:'ready'});
  assert.equal(f.ledger.blocked(f.peer()),true);
  await f.signal();
  assert.equal(f.counts().native,0);
  const mail=f.store.accept(f.pair,f.c,'核对历史期间的新来信','new-task-during-scan');
  await f.signal();
  assert.equal(f.store.message(mail.id).state,'contextObserved');
  assert.equal(f.codex.continuations.length,1);
  assert.equal(f.ledger.pending(f.peer()),false);
  for(let attempt=0;f.ledger.status(f.peer())&&attempt<100;attempt++)await f.observe();
  assert.equal(f.ledger.status(f.peer()),undefined);
  assert.equal(f.ledger.blocked(f.peer()),false);
  await f.signal();
  assert.equal(f.counts().native,0);
});

test('Stop 补查至未写完的尾行时保留轮次与子任务唤醒边界，续写后自动结清',async t=>{
  t.mock.timers.enable({apis:['Date'],now:Date.UTC(2026,11,11)});
  const f=await observedChild(t);
  f.append({type:'response_item',payload:{type:'message',role:'user',content:[{type:'input_text',
    text:'<subagent_notification>\n{"agent_path":"child","status":{"completed":"结果"}}\n</subagent_notification>'}],
    internal_chat_message_metadata_passthrough:{content_item_kinds:['multi_agent.subagent_notification']}}});
  f.append({type:'response_item',payload:{type:'function_call_output',output:'x'.repeat(9*1024*1024)}});
  appendFileSync(f.file,JSON.stringify({type:'response_item',payload:{type:'message',role:'assistant',content:[{type:'output_text',text:'已读取'}]}}));
  await f.hook('Stop',{turn_id:'parent',transcript_path:f.file});
  f.store.updatePeer(f.x.id,{state:'ready'});
  assert.equal(f.ledger.blocked(f.peer()),true);
  assert.equal(f.ledger.status(f.peer())?.unconfirmed,1);
  await f.signal();
  assert.equal(f.counts().native,0);
  for(let attempt=0;f.ledger.blocked(f.peer())&&attempt<100;attempt++){
    await f.observe();
    t.mock.timers.tick(HEALTH_UNVERIFIED_MS+1);
  }
  assert.equal(f.ledger.blocked(f.peer()),false,'长期不完整尾行不占用普通投递');
  await f.signal();
  assert.equal(f.counts().native,0,'不完整尾行不能否定可能已落盘的子结果读取');
  appendFileSync(f.file,'\n');
  await f.observe();
  assert.equal(f.ledger.status(f.peer()),undefined,'换行后仍能使用准确 Stop 轮次结算');
});

test('首次周期观察遇到同轮未完成采样时暂缓独立唤醒，追加后自动结清',async t=>{
  const f=await observedChild(t);
  f.store.setSetting('codexTranscript:'+f.x.id,{sessionId:'x',file:f.file});
  f.result();
  appendFileSync(f.file,JSON.stringify({type:'response_item',metadata:{sampled_through_sequence:10},
    payload:{type:'reasoning',internal_chat_message_metadata_passthrough:{turn_id:'parent'}}}));
  await f.broker.observeCodexHistory(f.peer());
  assert.equal(f.ledger.blocked(f.peer()),true);
  assert.equal(f.ledger.status(f.peer())?.unconfirmed,1);
  await f.signal();
  assert.equal(f.counts().native,0);
  appendFileSync(f.file,'\n');
  await f.broker.observeCodexHistory(f.peer());
  assert.equal(f.ledger.status(f.peer()),undefined);
  await f.signal();
  assert.equal(f.counts().native,0);
});

test('周期观察遇到损坏尾行时继续保留受影响结果，原生回滚后恢复首次唤醒',async t=>{
  t.mock.timers.enable({apis:['Date'],now:Date.UTC(2026,11,11)});
  const f=await observedChild(t);
  f.store.setSetting('codexTranscript:'+f.x.id,{sessionId:'x',file:f.file});
  f.result();
  appendFileSync(f.file,'{"type":');
  await f.broker.observeCodexHistory(f.peer());
  assert.equal(f.ledger.blocked(f.peer()),true);
  appendFileSync(f.file,'\n');
  f.end();
  await f.broker.observeCodexHistory(f.peer());
  assert.equal(f.ledger.status(f.peer())?.unconfirmed,1);
  t.mock.timers.tick(HEALTH_UNVERIFIED_MS+1);
  await f.broker.observeCodexHistory(f.peer());
  assert.equal(f.ledger.blocked(f.peer()),false);
  assert.equal(f.ledger.pending(f.peer()),false);
  await f.signal();
  assert.equal(f.counts().native,0);
  f.append({type:'event_msg',payload:{type:'thread_rolled_back'}});
  await f.broker.observeCodexHistory(f.peer());
  assert.equal(f.ledger.pending(f.peer()),true);
  await f.signal();
  assert.equal(f.counts().native,1);
});

test('旧结果宽限期结束后，周期补证仍暂缓新增子任务的独立唤醒',async t=>{
  t.mock.timers.enable({apis:['Date'],now:Date.UTC(2026,11,11)});
  let now=0;t.mock.method(performance,'now',()=>now);
  const f=await observedChild(t);
  f.store.setSetting('codexTranscript:'+f.x.id,{sessionId:'x',file:f.file});
  appendFileSync(f.file,'{"type":');
  await f.broker.observeCodexHistory(f.peer());
  t.mock.timers.tick(HEALTH_UNVERIFIED_MS+1);
  assert.equal(f.ledger.blocked(f.peer()),false);
  appendFileSync(f.file,'\n');
  await f.child('later','later-run',f.file);
  f.append({type:'response_item',payload:{type:'function_call_output',output:'x'.repeat(9*1024*1024)}});
  f.end();
  await f.broker.observeCodexHistory(f.peer());
  assert.equal(f.ledger.blocked(f.peer(),'delivery'),false,'旧宽限期结束后普通投递仍可继续');
  assert.equal(f.ledger.blocked(f.peer(),'children'),true,'跨批扫描暂缓子结果独立唤醒');
  assert.equal(f.ledger.status(f.peer())?.unconfirmed,2);
  assert.deepEqual(f.ledger.forwardChildren(f.peer()).pending,[]);
  await f.signal();
  assert.equal(f.counts().native,0);
  for(let attempt=0;!f.ledger.pending(f.peer())&&attempt<100;attempt++){now+=5000;await f.broker.observeCodexHistory(f.peer());}
  assert.deepEqual(f.ledger.forwardChildren(f.peer()).pending,['later-run']);
  await f.signal();
  await f.signal();
  assert.equal(f.counts().native,1,'只有扫描完整的新结果触发一次独立唤醒');
});

test('连接失去订阅时独立核验继续工作，继续与精确已读分别结算且保留迟到的新完成项',async t=>{
  const f=setup(t),file=path.join(temporary(t),'continued.jsonl'),row=(value:unknown)=>JSON.stringify({timestamp:new Date().toISOString(),...(value as object)})+'\n';
  const append=(value:unknown)=>appendFileSync(file,row(value),'utf8');
  const model=()=>append({type:'response_item',metadata:{sampled_through_sequence:10},payload:{type:'message',role:'assistant',content:[{type:'output_text',text:'继续工作'}],internal_chat_message_metadata_passthrough:{turn_id:'parent'}}});
  writeFileSync(file,row({type:'session_meta',payload:{id:'x'}})+row({type:'event_msg',payload:{type:'task_started',turn_id:'parent'}}),'utf8');
  await f.child('child','run',file);
  const batchId=f.ledger.batch(f.peer());
  append({type:'event_msg',payload:{type:'item_completed',thread_id:'x',turn_id:'parent',item:{type:'SubAgentActivity',kind:'completed',id:'subagent-completed-run',agent_thread_id:'child',agent_path:'/root/child'}}});
  model();
  f.store.updatePeer(f.x.id,{owner:'nxbridge',state:'offline'});(f.codex as any).hasSubscription=()=>false;
  await f.ledger.observe(f.peer(),file);
  assert.equal(f.ledger.running(f.peer()),true);
  assert.deepEqual(f.ledger.status(f.peer()),{unconfirmed:1,needsWake:1,awaitingContext:1,batchId});
  assert.equal(f.ledger.available(f.peer()),true,'父轮次活动不能冒充完成结果已进入上下文');
  assert.equal(f.patrolStatus({host:'claude',sessionId:'c',callId:'continued-status'}).partner.childCompletions.hold.observing,true);
  append({type:'inter_agent_communication_metadata',payload:{trigger_turn:false}});
  append({type:'response_item',metadata:{history_sequence:10},payload:{type:'agent_message',author:'/root/child',recipient:'/root',content:[{type:'input_text',text:'Message Type: FINAL_ANSWER\nTask name: /root\nSender: /root/child\nPayload:\n完成'}],internal_chat_message_metadata_passthrough:{turn_id:'parent',content_item_metadata:[{provenance:{type:'tool',namespace:'collaboration'}}]}}});
  await f.ledger.observe(f.peer(),file);assert.equal(f.ledger.status(f.peer())?.unconfirmed,1,'后落盘的结果仍需后续采样证明');
  model();
  const observing=f.ledger.observe(f.peer(),file);
  await f.child('late','late-run',file);
  await observing;
  assert.equal(f.ledger.status(f.peer())?.unconfirmed,1);
  assert.deepEqual(f.ledger.forwardChildren(f.peer()).pending,[],'期间新到的完成项也等自己的证据批次');
  append({type:'event_msg',payload:{type:'item_completed',thread_id:'x',turn_id:'parent',item:{type:'SubAgentActivity',kind:'completed',id:'subagent-completed-late-run',agent_thread_id:'late',agent_path:'/root/late'}}});
  append({type:'inter_agent_communication_metadata',payload:{trigger_turn:false}});
  append({type:'response_item',metadata:{history_sequence:10},payload:{type:'agent_message',author:'/root/late',recipient:'/root',content:[{type:'input_text',text:'Message Type: FINAL_ANSWER\nTask name: /root\nSender: /root/late\nPayload:\n迟到的任务完成'}],internal_chat_message_metadata_passthrough:{turn_id:'parent',content_item_metadata:[{provenance:{type:'tool',namespace:'collaboration'}}]}}});
  model();await f.ledger.observe(f.peer(),file);
  assert.equal(f.ledger.status(f.peer()),undefined);
  assert.equal(f.ledger.running(f.peer()),false,'账本结清后不留下影响后续普通消息的活动占用');
});

test('没有可用字节下界时只压住工作中父轮次的警告和唤醒，结束后仍可提醒未确认的完成项',async t=>{
  const f=setup(t),file=path.join(temporary(t),'open-without-floor.jsonl'),row=(value:unknown)=>JSON.stringify({timestamp:new Date().toISOString(),...(value as object)})+'\n';
  await f.child();
  writeFileSync(file,row({type:'session_meta',payload:{id:'x'}})+row({type:'event_msg',payload:{type:'task_started',turn_id:'parent'}})+row({type:'event_msg',payload:{type:'mcp_tool_call_begin',turn_id:'parent'}}),'utf8');
  await f.ledger.observe(f.peer(),file);
  assert.equal(f.ledger.running(f.peer()),true);assert.equal(f.ledger.pending(f.peer()),true);
  await f.signal();assert.equal(f.counts().native,0);
  assert.equal(f.patrolStatus({host:'claude',sessionId:'c',callId:'open-status'}).partner.childCompletions.hold.observing,true);
  appendFileSync(file,row({type:'event_msg',payload:{type:'task_complete',turn_id:'parent'}}),'utf8');
  await f.ledger.observe(f.peer(),file);
  assert.equal(f.ledger.running(f.peer()),false);assert.equal(f.ledger.pending(f.peer()),true);
  await f.signal();assert.equal(f.counts().native,1);
});

test('异步父历史取证不结算切换原生上下文后新记下的完成项',async t=>{
  const f=setup(t),file=path.join(temporary(t),'old-context.jsonl'),row=(value:unknown)=>JSON.stringify(value)+'\n';
  writeFileSync(file,row({type:'session_meta',payload:{id:'x'}})+row({type:'event_msg',payload:{type:'task_started',turn_id:'old-parent'}}),'utf8');
  await f.child('old','old-run',file);
  const observing=f.ledger.observe(f.peer(),file);
  const endpoint=f.endpoint();f.store.deactivate(f.x.id);
  f.store.saveEndpoint({...endpoint,epoch:'new-context'});
  f.ledger.record(f.peer(),'new','new-run',undefined,undefined);
  await observing;
  assert.equal(f.ledger.running(f.peer()),false);
  assert.deepEqual(f.ledger.forwardChildren(f.peer()).pending,['new-run']);
});

test('已看到结果后的工具活动只临时抑制提醒，父轮次结束未确认已读时按原批次首次唤醒',async t=>{
  const f=await observedChild(t),batch=f.ledger.batch(f.peer());
  f.result();f.tool();await f.observe();
  assert.equal(f.ledger.running(f.peer()),true);assert.equal(f.ledger.status(f.peer())?.needsWake,0);
  const saved=f.store.setting<any>('subagentCompletions:'+f.x.id);
  assert.equal(saved.batchId,batch);assert.equal(saved.pending[0].notified,undefined);
  await f.signal();assert.equal(f.counts().native,0);
  f.end();await f.observe();
  assert.equal(f.ledger.running(f.peer()),false);assert.equal(f.ledger.status(f.peer())?.needsWake,1);assert.equal(f.ledger.batch(f.peer()),batch);
  await f.signal();assert.equal(f.counts().native,1);
  await f.observe();await f.signal();assert.equal(f.counts().native,1,'已经提交的首次唤醒不能因终态重放');
});

test('临时尾行保留新鲜观察，进展过期后仍等覆盖补齐再恢复唤醒',async t=>{
  t.mock.timers.enable({apis:['Date'],now:Date.UTC(2026,10,26,20)});
  const f=await observedChild(t);f.result();f.tool();await f.observe();
  appendFileSync(f.file,'{"type":','utf8');await f.observe();
  assert.equal(f.ledger.running(f.peer()),true);assert.equal(f.ledger.pending(f.peer()),false);
  const actor={host:'claude' as const,sessionId:'c',callId:'partial-status'};
  assert.equal(f.patrolStatus(actor).partner.childCompletions.hold.observing,true);
  t.mock.timers.tick(SUBAGENT_PROGRESS_STALE_MS+1);
  assert.equal(f.ledger.running(f.peer()),false);assert.equal(f.ledger.pending(f.peer()),false);
  const status=f.patrolStatus(actor);
  assert.equal(status.partner.childCompletions.hold.observing,undefined);
  assert.ok(status.integrationIssues.some((issue:any)=>issue.code==='subagent_completion_held'));
  await f.signal();assert.equal(f.counts().native,0);
  appendFileSync(f.file,'"event_msg","payload":{"type":"task_complete","turn_id":"parent"}}\n');
  await f.observe();
  assert.equal(f.ledger.pending(f.peer()),true);
  await f.signal();assert.equal(f.counts().native,1);
});

test('时钟回拨后的未来进展不能延长继续工作状态或压住原批次首次唤醒',async t=>{
  const now=Date.UTC(2026,10,26,20);
  t.mock.timers.enable({apis:['Date'],now:now+6*60*60_000});
  const f=await observedChild(t);f.result();f.tool();await f.observe();
  assert.equal(f.ledger.running(f.peer()),true);assert.equal(f.ledger.pending(f.peer()),false);
  t.mock.timers.setTime(now);
  assert.equal(f.ledger.running(f.peer()),false);assert.equal(f.ledger.pending(f.peer()),true);
  assert.equal(f.ledger.observation(f.peer()).state,'stale');
  t.mock.timers.tick(SUBAGENT_PROGRESS_STALE_MS+1);await f.observe();
  assert.equal(f.ledger.running(f.peer()),false);assert.equal(f.ledger.pending(f.peer()),true);
  await f.signal();assert.equal(f.counts().native,1);
});

test('原生状态未核验只在重启观察窗口内静默，超过窗口仍不能确认时给出真实提醒',async t=>{
  t.mock.timers.enable({apis:['Date'],now:Date.UTC(2026,10,26,20)});
  const f=setup(t);await f.child();f.store.updatePeer(f.x.id,{owner:'nxbridge',state:'offline'});(f.codex as any).hasSubscription=()=>false;
  const actor={host:'claude' as const,sessionId:'c',callId:'grace-status'};
  assert.equal(f.patrolStatus(actor).partner.childCompletions.hold.observing,true);
  t.mock.timers.tick(HEALTH_UNVERIFIED_MS+1);
  const status=f.patrolStatus(actor);
  assert.equal(status.partner.childCompletions.hold.observing,undefined);
  assert.ok(status.integrationIssues.some((issue:any)=>issue.code==='subagent_completion_held'));
});

test('同一批子结果在活跃和停滞之间变化，状态照常反映但被动完成通知只送达一次',async t=>{
  t.mock.timers.enable({apis:['Date'],now:Date.UTC(2026,10,26,20)});
  const f=await observedChild(t),batch=f.ledger.batch(f.peer()),actor={host:'claude' as const,sessionId:'c',callId:'cycle-status'};
  const health=f.broker.deliveryHealth as DeliveryHealth;
  const pending=()=>health.peek(f.pair.id,f.c.id)
    .flatMap(notice=>notice.componentIds??[notice.id])
    .map(id=>health.get(f.pair.id,f.c.id,id))
    .find(notice=>notice?.kind?.endsWith(':subagent_completion_held'));
  f.result();f.tool();await f.observe();
  assert.equal(f.patrolStatus(actor).partner.childCompletions.hold.observing,true);
  assert.equal(pending(),undefined);
  t.mock.timers.tick(SUBAGENT_PROGRESS_STALE_MS+1);
  const stale=f.patrolStatus(actor);assert.equal(stale.partner.childCompletions.hold.batchId,batch);
  const notice=pending();assert.ok(notice);
  const delivered=health.prepare(f.pair.id,f.c.id,notice.id,notice.scope);assert.ok(delivered);
  assert.equal(notice.factKey,batch);health.outcome(f.pair.id,f.c.id,notice.id,'submitted');
  f.tool();await f.observe();
  assert.equal(f.patrolStatus(actor).partner.childCompletions.hold.observing,true);
  t.mock.timers.tick(SUBAGENT_PROGRESS_STALE_MS+1);
  const again=f.patrolStatus(actor);
  assert.equal(again.partner.childCompletions.hold.batchId,batch);
  assert.equal(again.partner.childCompletions.hold.observing,undefined);
  assert.ok(again.integrationIssues.some((issue:any)=>issue.code==='subagent_completion_held'));
  assert.equal(pending(),undefined,'同一事实再次停滞可以显示状态，但不能再投递一条被动通知');
  assert.deepEqual(f.counts(),{native:0,queued:0});
});

test('实际提交结果不明的唤醒不受派生继续状态和父轮次终态重新开放',async t=>{
  const f=await observedChild(t);let submitted=0;
  (f.codex as any).wakeSubagents=async(_p:any,_e:any,_s:any,authorize:()=>Promise<boolean>)=>{if(await authorize()){submitted++;throw new DeliveryError('timeout','原生提交后回执丢失',true);}};
  await f.signal();assert.equal(submitted,1);assert.equal(f.ledger.status(f.peer())?.wake?.state,'unknown');
  f.result();f.tool();await f.observe();f.end();await f.observe();
  assert.equal(f.ledger.pending(f.peer()),false);
  await f.signal();assert.equal(submitted,1);
  const hold=(f.broker.status({host:'claude',sessionId:'c',callId:'unknown-after-end'}) as any).partner.childCompletions.hold;
  assert.equal(hold.observing,undefined);assert.match(hold.reason,/结果不明.*未重复提交/);
});

for(const previous of ['已耗尽','已提交未结束'])test('前批'+previous+'时，后批耗尽提示仍归属后批',async t=>{
  t.mock.timers.enable({apis:['Date'],now:Date.now()});
  const f=setup(t),peer=f.peer(),scope=f.ledger.context(peer)!;
  const exhaust=async()=>{
    for(let n=0;n<3;n++){await f.signal();t.mock.timers.tick(CODEX_WAKE_RETRY_MS);}
    await f.signal();
  };
  await f.child('child','first');
  const first=f.ledger.batch(peer);
  if(previous==='已提交未结束'){await f.signal();t.mock.timers.tick(CODEX_WAKE_RETRY_MS);}

  Object.assign(f.codex,{wakeSubagents:async()=>{throw new DeliveryError('wake_route_unverified','写入前未通过核验');}});
  if(previous==='已耗尽')await exhaust();
  await f.child('child','next');
  const next=f.ledger.batch(peer);
  assert.ok(next&&next!==first);
  await exhaust();
  const view=f.patrolStatus({host:'claude',sessionId:'c',callId:'latest-held'}).partner.childCompletions;
  assert.equal(view.hold.batchId,next);
  assert.match(view.hold.reason,/用完|耗尽/);
  if(previous==='已提交未结束')assert.deepEqual(f.ledger.wakeTurns(peer,scope),['wake-1']);
});

test('历史已结束而忙闲广播持续没有跟上时仍会提醒，短暂收尾间隙不抢先告警',async t=>{
  t.mock.timers.enable({apis:['Date'],now:Date.UTC(2026,10,26,20)});
  const f=await observedChild(t);f.result();f.tool();await f.observe();f.store.updatePeer(f.x.id,{state:'busy'});
  f.end();await f.observe();
  const actor={host:'claude' as const,sessionId:'c',callId:'busy-ended-status'};
  assert.equal(f.patrolStatus(actor).partner.childCompletions.hold,null);
  t.mock.timers.tick(CODEX_WAKE_RETRY_MS+1);
  const hold=f.patrolStatus(actor).partner.childCompletions.hold;
  assert.equal(hold.observing,undefined);assert.match(hold.reason,/已经结束.*还没能确认/);
  await f.signal();assert.equal(f.counts().native,0,'独立终态不能绕过原生忙碌闸门');
});

test('运行时闸门同时抑制自动提交和系统输入消费，用户正常恢复可领取事实',async t=>{
  const gates=['pair_pause','interrupt','human','self_disabled','partner_disabled','pending_context','conflict'] as const;
  for(const gate of gates)await t.test(gate,async sub=>{
    const f=setup(sub);await f.child();
    if(gate==='pair_pause')f.store.setPaused(true,f.pair.id);
    if(gate==='interrupt')await f.hook('Interrupt',{turn_id:'parent'});
    if(gate==='human')f.store.updatePeer(f.x.id,{state:'needsHuman'});
    if(gate==='self_disabled')f.store.updatePeer(f.x.id,{enabled:false});
    if(gate==='partner_disabled')f.store.updatePeer(f.c.id,{enabled:false});
    if(gate==='pending_context')f.store.saveEndpoint({...f.endpoint(),pendingContext:true});
    if(gate==='conflict')f.store.setSetting('managedSessionConflict:'+f.x.id,{conflict:true});
    if(gate==='self_disabled')await assert.rejects(f.signal(),{code:'member_disabled'});else await f.signal();
    assert.deepEqual(f.counts(),{native:0,queued:0});
    const input=await f.prompt();
    assert.equal(input.continue,false);
    assert.equal(f.ledger.available(f.peer()),gate!=='pending_context','切换中的旧上下文事实作废，其余保留');
  });
  const f=setup(t);await f.child();await f.hook('Interrupt',{turn_id:'parent'});
  const user=await f.prompt('继续刚才的任务');assert.match(user.hookSpecificOutput.additionalContext,/own_subagents_completed/);
});

test('重启、回收和退役分别暂缓唤醒及子结果上下文准入',async t=>{
  const f=setup(t),life=lifecycle(f.broker);
  const allowed=()=>[f.broker.codexWakeAllowed(f.peer(),f.endpoint(),f.pair.id),f.broker.subagentContextAllowed(f.peer(),true)];
  assert.deepEqual(allowed(),[true,true]);
  const release=life.beginRestart(f.x.id);
  try{assert.deepEqual(allowed(),[false,false]);}finally{release();}
  const recycle=t.mock.method(life.codexRecycle,'fenced',(id:string)=>id===f.x.id);
  assert.deepEqual(allowed(),[false,false]);recycle.mock.restore();
  const retire=t.mock.method(life,'isRetiring',(id:string)=>id===f.x.id);
  assert.deepEqual(allowed(),[false,false]);retire.mock.restore();
  assert.deepEqual(allowed(),[true,true]);
});

test('异步最后核验期间暂停或原生跳过不消耗提醒预算，也不留下假提交',async t=>{
  const f=setup(t);await f.child();let skipped=0;
  (f.codex as any).wakeSubagents=async(_p:any,_e:any,_s:any,authorize:()=>Promise<boolean>)=>{skipped++;await authorize();return undefined;};
  for(let i=0;i<5;i++)await f.signal();
  assert.equal(skipped,5);assert.equal(f.ledger.pending(f.peer()),true);assert.equal(f.ledger.blocked(f.peer()),false);
  (f.codex as any).wakeSubagents=async(_p:any,_e:any,_s:any,authorize:()=>Promise<boolean>)=>{f.store.setPaused(true,f.pair.id);assert.equal(await authorize(),false);return undefined;};
  await f.signal();assert.equal(f.ledger.pending(f.peer()),true);assert.equal(f.counts().queued,0);
});

test('禁用时排队输入在 hook 入口停止，旧预约取消且不吞掉完成事实',async t=>{
  const f=setup(t);await f.child();await f.signal();assert.equal(f.ledger.blocked(f.peer()),true);
  f.broker.switchMember(f.peer(),false);assert.equal(f.ledger.blocked(f.peer()),false);assert.equal(f.ledger.available(f.peer()),true);
  const input={session_id:'x',hook_event_name:'UserPromptSubmit',prompt:HEALTH_WAKE_NOTICE};
  const result=await nativeHook('codex',input,()=>{},{home:f.broker.home,configHome:f.broker.config.codexHome,runtime:{pid:process.pid,procStart:'test',appServer:true} as any,call:(async()=>assert.fail('禁用的系统输入不能启动或联系 broker')) as any});
  assert.deepEqual(result,{continue:false});
  assert.deepEqual(await f.prompt(),{continue:false});
  const restore=overrideEnvironment({NXBRIDGE_HOME:f.broker.home});
  try{assert.deepEqual(await hookClient('codex',input,()=>{},async()=>assert.fail('轻量客户端不应回退或访问 broker')),{continue:false});}finally{restore();}
});

for(const channel of ['native','embedded'] as const)test(`系统输入等待健康核验时，预约过期和新收件都不会重复唤醒：${channel}`,async t=>{
  t.mock.timers.enable({apis:['Date'],now:Date.now()});
  const f=setup(t);
  if(channel==='embedded')f.store.saveEndpoint({...f.endpoint(),mode:'embedded',address:'',configHome:f.broker.home});
  const signal=channel==='embedded'?()=>f.broker.signalEmbeddedWake(f.peer(),f.endpoint()):f.signal;
  await f.child('first-child','first-turn');
  await signal();
  const submitted=channel==='embedded'?{native:0,queued:1}:{native:1,queued:0};
  assert.deepEqual(f.counts(),submitted);
  f.broker.runtimeHealth.prepareNotices=async()=>{
    t.mock.timers.tick(CODEX_WAKE_RETRY_MS+1);
    await f.child('late-child','late-turn');
    const message=f.store.accept(f.pair,f.c,'等待取件的新消息','during-health-check');
    assert.equal(f.peer().state,'ready');
    assert.equal(f.broker.foregroundHealth.get(f.peer()),undefined);
    assert.equal(f.broker.deliveryTarget(f.x.id,message.id),undefined);
    await signal();
    assert.deepEqual(f.counts(),submitted);
    return[];
  };
  const accepted=await f.prompt();
  assert.match(accepted.hookSpecificOutput.additionalContext,/first-child.*late-child/);
  assert.match(accepted.hookSpecificOutput.additionalContext,/receive_messages/);
  assert.equal(f.peer().state,'busy');
});

test('旧 Hook 在核验期间换端点，保留新上下文的完成事实、通知和原生预约',async t=>{
  const f=setup(t);await f.child();
  const receiptKey='embeddedWake:'+f.x.id;
  let receipt:unknown;
  f.broker.runtimeHealth.prepareNotices=async()=>{
    const old=f.endpoint();f.store.deactivate(f.x.id,old.epoch);
    f.store.saveEndpoint({...old,mode:'embedded',address:'',configHome:f.broker.home,epoch:'new-hook-context'});
    f.ledger.record(f.peer(),'new-child','run',undefined,undefined);
    f.broker.deliveryHealth.enqueue(f.pair.id,f.x.id,{id:'new-health',state:'pending',source:'turn_health',kind:'explicit_recovery',message:'新上下文的健康通知'});
    await f.broker.signalEmbeddedWake(f.peer(),f.endpoint());
    assert.deepEqual(f.counts(),{native:0,queued:1});
    receipt=f.store.setting(receiptKey);
    assert.ok(receipt);
    return f.broker.deliveryHealth.peek(f.pair.id,f.x.id);
  };
  assert.deepEqual(await f.prompt(),{continue:false});
  assert.equal(f.ledger.available(f.peer()),true);
  assert.equal(f.broker.deliveryHealth.due(f.pair.id,f.x.id),true);
  assert.deepEqual(f.store.setting(receiptKey),receipt);
  assert.equal(f.peer().state,'ready');
  assert.equal(f.broker.foregroundHealth.get(f.peer()),undefined);
});

test('健康核验抛出异常后释放唤醒占用，下一次原生提交仍可正常进行',async t=>{
  const f=setup(t);await f.child();
  f.broker.runtimeHealth.prepareNotices=async()=>{throw new BridgeError('fixture_probe_failed','健康核验失败');};
  await assert.rejects(f.prompt(),{code:'fixture_probe_failed'});
  assert.equal(f.peer().state,'ready');
  assert.equal(f.broker.foregroundHealth.get(f.peer()),undefined);
  await f.signal();
  assert.deepEqual(f.counts(),{native:1,queued:0});
});

test('健康核验超过 Hook 期限时放行新占用，迟到回调不消费预约或释放新占用',async t=>{
  const f=setup(t);await f.child();
  let now=performance.now();t.mock.method(performance,'now',()=>now);
  let replacement:ReturnType<SubagentCompletions['holdWakeHook']>;
  f.broker.runtimeHealth.prepareNotices=async()=>{
    now+=hookBudget('codex','UserPromptSubmit').request;
    assert.equal(f.ledger.wakeHookPending(f.peer()),false);
    replacement=f.ledger.holdWakeHook(f.peer(),f.ledger.context(f.peer())!,now+1000);
    assert.ok(replacement?.current());
    return[];
  };
  assert.deepEqual(await f.prompt(),{continue:false});
  assert.ok(replacement?.current(),'旧回调的 finally 保留后来的同上下文占用');
  assert.equal(f.ledger.available(f.peer()),true);
  assert.equal(f.peer().state,'ready');
  replacement!();
  await f.signal();
  assert.deepEqual(f.counts(),{native:1,queued:0});
});

test('原生获准后明确不支持写入，只有兼容队列的预约号能补齐本次轮号',async t=>{
  const f=setup(t),peer=f.peer();
  await f.child();
  let first:string|undefined;
  Object.assign(f.codex,{wakeSubagents:async(_peer:unknown,_endpoint:unknown,_signal:unknown,authorize:()=>Promise<boolean>,message:()=>string)=>{
    assert.ok(await authorize());first=ownChildrenWakeId(message());
    throw new DeliveryError('-32601','不支持唤醒');
  }});
  await f.signal();
  const queued=ownChildrenWakeId(f.queuedPrompt());
  assert.ok(first&&queued&&first!==queued);
  f.ledger.started(peer,true,first,'other-turn');
  assert.equal(f.broker.codexWake.pending(peer.id)?.turnId,undefined);
  f.ledger.started(peer,true,queued,'queued-turn');
  assert.equal(f.broker.codexWake.pending(peer.id)?.turnId,'queued-turn');
});

test('确定未写入的传输拒绝走一次队列；已排队后自然恢复不丢失原预约',async t=>{
  const f=setup(t);await f.child();let primary=0;
  (f.codex as any).wakeSubagents=async()=>{primary++;throw new DeliveryError('-32601','不支持唤醒');};
  await f.signal();await f.signal();assert.equal(primary,1);assert.deepEqual(f.counts(),{native:0,queued:1});
  const natural=await f.prompt('继续');assert.match(natural.hookSpecificOutput.additionalContext,/child/);
  f.store.updatePeer(f.x.id,{state:'ready'});await f.child('late','run-2');await f.signal();
  assert.equal(primary,1,'自然输入后旧队列尚未消费，新完成加入旧预约');
  const text=f.queuedPrompt();assert.ok(ownChildrenWakeId(text));
  const queued=await f.prompt(text);assert.match(queued.hookSpecificOutput.additionalContext,/late/);
  assert.deepEqual(f.ledger.wakeTurns(f.peer()),['parent-next']);
  f.store.updatePeer(f.x.id,{state:'ready'});assert.deepEqual(await f.prompt(),{continue:false});
  await f.child('next','run-3');await f.signal();assert.equal(f.counts().queued,2,'丢弃过期系统输入也必须释放已消费的预约');
});

test('主通道和队列提交结果不明都不重放，明确写入前失败则释放预约并受原预算限制',async t=>{
  for(const channel of ['native','queue','队列显式未确认','队列写入后异常'] as const)await t.test(channel,async sub=>{
    sub.mock.timers.enable({apis:['Date'],now:1000000});
    const f=setup(sub);await f.child();let calls=0;
    (f.codex as any).wakeSubagents=async(_p:any,_e:any,_s:any,authorize:()=>Promise<boolean>)=>{
      if(channel!=='native')throw new DeliveryError('-32601','不支持');
      calls++;await authorize();throw new DeliveryError('timeout','确认超时',true);
    };
    (f.codex as any).queueWake=async(_p:any,_e:any,authorize:()=>Promise<void>,written:()=>void)=>{
      calls++;await authorize();
      if(channel==='队列显式未确认')throw new DeliveryError('timeout','控制连接状态未知',true);
      written();
      if(channel==='队列写入后异常')throw new Error('控制连接丢失');
      throw new DeliveryError('queue_result_unknown','入队未知',true);
    };
    await f.signal();assert.equal(calls,1);
    assert.equal(f.broker.codexWake.pending(f.x.id)?.attempts,1);
    assert.equal(new SubagentCompletions(f.store).pending(f.peer()),false);
    sub.mock.timers.tick(CODEX_WAKE_RETRY_MS);
    await f.signal();assert.equal(calls,1);assert.equal(f.ledger.available(f.peer()),true);
  });
  t.mock.timers.enable({apis:['Date'],now:1000000});
  const f=setup(t);await f.child();let attempts=0;
  (f.codex as any).wakeSubagents=async()=>{throw new DeliveryError('-32601','不支持');};
  (f.codex as any).queueWake=async(_p:any,_e:any,authorize:()=>Promise<void>)=>{attempts++;await authorize();throw new BridgeError('queue_route_unverified','写入前路由失效');};
  for(let n=1;n<=3;n++){
    await f.signal();assert.equal(attempts,n);
    assert.equal(f.broker.codexWake.pending(f.x.id),undefined,'明确未写入就应释放公共预约');
    t.mock.timers.tick(CODEX_WAKE_RETRY_MS-1);
    await f.signal();assert.equal(attempts,n,'释放公共预约不能缩短退避');
    t.mock.timers.tick(1);
  }
  await f.signal();await f.signal();
  assert.equal(attempts,3);assert.equal(f.ledger.pending(f.peer()),true);assert.equal(f.ledger.blocked(f.peer()),false);
  assert.equal(f.ledger.pairBatch(f.peer()),undefined);
});

test('子结果已入队后本地回执保存失败，重建账本也不能恢复待发或重复入队',async t=>{
  t.mock.timers.enable({apis:['Date'],now:1000000});
  const f=setup(t),save=f.store.setSetting.bind(f.store);
  await f.child();
  (f.codex as any).wakeSubagents=async()=>{throw new DeliveryError('-32601','不支持');};
  let failed=false;
  t.mock.method(f.store,'setSetting',(key:string,value:unknown)=>{
    if(!failed&&key==='subagentCompletions:'+f.x.id&&(value as {wake?:{state:string}})?.wake?.state==='queued'){
      failed=true;throw new Error('入队回执保存失败');
    }
    save(key,value);
  });
  await f.signal();assert.ok(failed);assert.equal(f.counts().queued,1);
  const restored=new SubagentCompletions(f.store);
  Object.assign(f.broker,{subagentCompletions:restored});
  assert.equal(restored.pending(f.peer()),false);assert.equal(restored.available(f.peer()),true);
  assert.ok(f.broker.codexWake.pending(f.x.id));
  t.mock.timers.tick(CODEX_WAKE_RETRY_MS);
  await f.signal();assert.equal(f.counts().queued,1);
});

for(const remote of [false,true])test('子任务独立唤醒耗尽后，搭档来信只推进普通投递：'+(remote?'远端取件':'本机直投'),async t=>{
  t.mock.timers.enable({apis:['Date'],now:1000000});
  const f=setup(t);
  if(remote)f.store.saveEndpoint({...f.endpoint(),address:'ws://remote-test'});
  await f.child();
  let attempts=0;
  (f.codex as any).wakeSubagents=async()=>{attempts++;throw new DeliveryError('wake_route_unverified','未通过核验');};
  for(let i=0;i<3;i++){await f.signal();t.mock.timers.tick(CODEX_WAKE_RETRY_MS);}
  await f.signal();
  assert.equal(f.broker.deliveryMayAdvance(f.x.id),false);
  const message=f.store.accept(f.pair,f.c,'新的搭档任务','after-exhaustion');
  assert.equal(f.broker.deliveryMayAdvance(f.x.id),true);
  await Promise.all([f.signal(),f.signal()]);
  assert.equal(f.codex.woken.length,1);
  assert.deepEqual(f.codex.delivered.map(row=>row.id),remote?[]:[message.id]);
  if(remote)await f.broker.dispatch('receive',{host:'codex',sessionId:'x',callId:'pickup'});
  t.mock.timers.tick(CODEX_WAKE_RETRY_MS);
  await f.signal();
  assert.equal(attempts,3,'普通取件不能补充子任务的重试次数');
  assert.equal(f.codex.woken.length,1);
  assert.match((await f.prompt('继续')).hookSpecificOutput.additionalContext,/own_subagents_completed/);
  f.store.updatePeer(f.x.id,{state:'ready'});
  await f.child('new-child','new-turn');await f.signal();
  assert.equal(attempts,4,'消费后新批次可独立唤醒');
});

async function pickupWhileCheckingChildren(t:TestContext,f:ReturnType<typeof setup>){
  const checking=t.mock.method(f.ledger as any,'evidenceChecking',()=>true);
  f.store.accept(f.pair,f.c,'核对期间的普通消息','during-check');
  await f.signal();assert.equal(f.codex.woken.length,1);
  await f.broker.dispatch('receive',{host:'codex',sessionId:'x',callId:'pickup'});
  checking.mock.restore();
  f.ledger.started(f.peer(),true);
}

test('子任务重试期间远端取件接管预约，取走正文后原批次仍受原退避和上限限制',async t=>{
  t.mock.timers.enable({apis:['Date'],now:1000000});
  const f=setup(t);f.store.saveEndpoint({...f.endpoint(),address:'ws://remote-test'});
  await f.child();
  let attempts=0;
  (f.codex as any).wakeSubagents=async()=>{attempts++;throw new DeliveryError('wake_route_unverified','未通过核验');};
  await f.signal();
  await pickupWhileCheckingChildren(t,f);
  await f.signal();assert.equal(attempts,1);
  for(let i=0;i<4;i++){t.mock.timers.tick(CODEX_WAKE_RETRY_MS);await f.signal();}
  assert.equal(attempts,3);
  assert.equal(f.ledger.available(f.peer()),true);
});

for(const saved of [false,true])test('旧版子任务'+(saved?'已保存退避':'准备中断')+'，普通取件后新旧结果各用原额度',async t=>{
  t.mock.timers.enable({apis:['Date'],now:1000000});
  const f=setup(t),peer=f.peer();f.store.saveEndpoint({...f.endpoint(),address:'ws://remote-test'});
  const scope=f.ledger.context(peer)!,old=JSON.stringify(['child','first']);
  const budget={scope,anchor:'prior',attempts:2,at:Date.now()};
  f.store.setSetting('subagentCompletions:'+peer.id,{scope,seen:[old],batchId:budget.anchor,
    pending:[{key:old,agentId:'child',childTurnId:'first'}],...(saved?{retry:{...budget,notSubmitted:true}}:{})});
  if(!saved)f.store.setSetting('codexWake:'+peer.id,budget);
  f.ledger.recoverBatches();
  await pickupWhileCheckingChildren(t,f);

  new SubagentCompletions(f.store).record(peer,'child','next',undefined,undefined);
  let attempts=0,remaining:string[]|undefined;
  Object.assign(f.codex,{wakeSubagents:async(_p:unknown,_e:unknown,_s:unknown,authorize:()=>Promise<boolean>)=>{
    if(!await authorize())return;
    remaining??=f.ledger.forwardChildren(peer).pending;
    attempts++;throw new DeliveryError('wake_route_unverified','写入前路由失效');
  }});
  t.mock.timers.tick(CODEX_WAKE_RETRY_MS-1);await f.signal();assert.equal(attempts,0);
  t.mock.timers.tick(1);await f.signal();
  assert.deepEqual(remaining,['next'],'旧批授权不能覆盖迟到结果');
  t.mock.timers.tick(CODEX_WAKE_RETRY_MS);await f.signal();
  assert.equal(attempts,1,'旧批只剩最后一次尝试，下一次调度确认耗尽');
  for(let n=0;n<5;n++){await f.signal();t.mock.timers.tick(CODEX_WAKE_RETRY_MS);}
  assert.equal(attempts,4,'迟到结果另有三次尝试');
  assert.equal(f.ledger.pairBatch(peer),undefined);
});

test('迟到的子任务沿用远端取件退避，独立唤醒也不能让旧正文重新获得次数',async t=>{
  t.mock.timers.enable({apis:['Date'],now:1000000});
  const f=setup(t);f.store.saveEndpoint({...f.endpoint(),address:'ws://remote-test'});
  f.store.accept(f.pair,f.c,'原文仍在等待取件','original');
  await f.signal();await f.child();
  const tick=async()=>{t.mock.timers.tick(CODEX_WAKE_RETRY_MS);await f.signal();};
  await tick();await tick();await tick();
  assert.equal(f.codex.woken.length,3);
  assert.equal(f.counts().native,0);
  await f.signal();await tick();
  assert.equal(f.counts().native,1);
  assert.equal(f.codex.woken.length,3,'子任务预约不能重置已耗尽的普通取件次数');
  f.store.accept(f.pair,f.c,'后续新正文','next');
  await f.signal();
  assert.equal(f.codex.woken.length,4);
});

test('未知完成唤醒超过合并期限后，新搭档消息仍能续跑且不重放完成提醒',async t=>{
  for(const channel of ['native','queue'] as const)await t.test(channel,async sub=>{
    sub.mock.timers.enable({apis:['Date'],now:1000000});
    const f=setup(sub);await f.child();let attempts=0;
    (f.codex as any).wakeSubagents=async(_p:any,_e:any,_s:any,authorize:()=>Promise<boolean>)=>{
      if(channel==='queue')throw new DeliveryError('-32601','不支持');
      attempts++;await authorize();throw new DeliveryError('timeout','确认超时',true);
    };
    (f.codex as any).queueWake=async(_p:any,_e:any,authorize:()=>Promise<void>)=>{attempts++;await authorize();throw new DeliveryError('queue_result_unknown','入队未知',true);};
    await f.signal();assert.equal(attempts,1);
    sub.mock.timers.tick(CODEX_WAKE_RETRY_MS);
    await f.signal();assert.equal(attempts,1,'过期只释放合并占用，不能重放未知的完成提醒');
    assert.equal(f.ledger.pending(f.peer()),false);assert.equal(f.ledger.available(f.peer()),true);
    const message=f.store.accept(f.pair,f.c,'新的搭档任务','after-unknown');
    await f.signal();await f.signal();
    assert.equal(f.codex.delivered.filter(row=>row.id===message.id).length,1,'新消息必须进入原父会话');
    assert.equal(f.codex.woken.length,1,'原父会话仍须为新搭档任务续跑');
    assert.equal(attempts,1,'新消息不能重复提交旧的子代理完成提醒');
    assert.match((await f.prompt(WAKE_NOTICE)).hookSpecificOutput.additionalContext,/own_subagents_completed/);
  });
});

test('没有消费边界的历史唤醒预约有期限，完成事实和通知去重不随占用过期',async t=>{
  for(const state of ['submitting','unknown','queued','submitted'] as const)await t.test(state,async sub=>{
    sub.mock.timers.enable({apis:['Date'],now:1000000});
    const f=setup(sub);await f.child();
    const id=f.ledger.reserve(f.peer(),'native');assert.ok(id);
    if(state!=='submitting')f.ledger.outcome(f.peer(),id,state);
    const restored=new SubagentCompletions(f.store);
    assert.equal(restored.blocked(f.peer()),true);
    assert.equal(restored.reserve(f.peer(),'native_existing'),undefined);
    sub.mock.timers.tick(CODEX_WAKE_RETRY_MS);
    assert.equal(restored.blocked(f.peer()),false);
    assert.equal(f.ledger.status(f.peer())?.wake?.state,state,'保留未确认唤醒的诊断事实');
    assert.equal(f.ledger.pending(f.peer()),false,'同一完成提醒仍然不能自动重放');
    assert.equal(f.ledger.available(f.peer()),true,'未读结果仍可随之后的正常输入领取');
    if(state==='submitting'){
      Object.assign(f.broker,{subagentCompletions:restored});
      const view=f.patrolStatus({host:'claude',sessionId:'c',callId:'interrupted-submit'}).partner.childCompletions;
      assert.match(view.hold.reason,/不明|未知|未确认/);
      assert.doesNotMatch(view.hold.reason,/已接受|已入队/);
      assert.ok(restored.requiresSettlement(f.peer()),'占用期满不能代替原生回执');
    }
    assert.ok(restored.reserve(f.peer(),'native_existing'),'既有搭档投递也必须能取得合并预约');
  });
});

test('提交超过合并窗口仍不能并发预约，提交返回后才开始计算占用期限',async t=>{
  t.mock.timers.enable({apis:['Date'],now:1000000});
  const f=setup(t);await f.child();
  let entered!:()=>void,finish!:(turn:string)=>void;
  const started=new Promise<void>(resolve=>entered=resolve),submitted=new Promise<string>(resolve=>finish=resolve);
  (f.codex as any).wakeSubagents=async(_p:any,_e:any,_s:any,authorize:()=>Promise<boolean>)=>{await authorize();entered();return submitted;};
  const work=f.signal();await started;
  try{
    t.mock.timers.tick(CODEX_WAKE_RETRY_MS+1000);
    assert.equal(f.ledger.blocked(f.peer()),true,'在途 RPC 不能因年龄放出第二次唤醒');
    assert.equal(f.ledger.blocked(f.peer(),'delivery'),true);
    assert.equal(f.ledger.reserve(f.peer(),'native_existing'),undefined,'未走信号串行队列的直接投递也不能重入');
  }finally{finish('slow-native-turn');}
  await work;
  assert.equal(f.ledger.blocked(f.peer()),true,'回执返回后重新起算合并期限');
  t.mock.timers.tick(CODEX_WAKE_RETRY_MS-1);assert.equal(f.ledger.blocked(f.peer()),true);
  t.mock.timers.tick(1);assert.equal(f.ledger.blocked(f.peer()),false);
});

test('合并期限过后仍按原生忙碌状态等待，慢启动的已接受唤醒不会重复续跑',async t=>{
  for(const stalePeer of [false,true])await t.test(stalePeer?'登记状态滞后':'登记为忙碌',async sub=>{
    sub.mock.timers.enable({apis:['Date'],now:1000000});
    const f=setup(sub);await f.child();await f.signal();
    const original=f.codex.injectionState.bind(f.codex);
    f.codex.injectionState=async(...args)=>{
      const value=await original(...args);
      value.thread.status.type='active';value.thread.turns=[{id:'wake-1',status:'inProgress'}];return value;
    };
    if(!stalePeer)f.store.updatePeer(f.x.id,{state:'busy'});
    sub.mock.timers.tick(CODEX_WAKE_RETRY_MS+1000);
    const message=f.store.accept(f.pair,f.c,'等待原轮次领取的新任务','slow-start');
    await f.signal();
    assert.equal(f.ledger.blocked(f.peer()),false,'合并占用已到期，真正的原生忙碌闸门仍生效');
    assert.deepEqual(f.counts(),{native:1,queued:0});assert.equal(f.codex.woken.length,0);
    assert.equal(f.store.message(message.id).state,'accepted');assert.equal(f.codex.delivered.length,0);
    if(stalePeer)assert.equal(f.broker.codexDirect.status(f.x.id).wait.native_status,'active');
    f.codex.injectionState=original;
    const input=await f.prompt(WAKE_NOTICE);assert.match(input.hookSpecificOutput.additionalContext,/own_subagents_completed/);
    await f.broker.dispatch('receive',{host:'codex',sessionId:'x',callId:'read-slow-start'});
    await f.hook('Stop',{turn_id:'wake-1'});f.store.updatePeer(f.x.id,{state:'ready'});await f.signal();
    assert.deepEqual(f.counts(),{native:1,queued:0});assert.equal(f.codex.woken.length,0,'消息由原来的唯一轮次领取');
  });
});

test('审批或身份拒绝不借队列绕过；最后入队边界重新核验配对',async t=>{
  for(const code of ['pending_approval','session_changed','codex_identity_conflict'])await t.test(code,async sub=>{
    const f=setup(sub);await f.child();(f.codex as any).wakeSubagents=async()=>{throw new DeliveryError(code,'拒绝');};
    await f.signal();assert.equal(f.counts().queued,0);
    assert.equal(f.broker.identities.issue(f.x.id)?.code,code==='codex_identity_conflict'?code:undefined);
  });
  const f=setup(t);await f.child();(f.codex as any).wakeSubagents=async()=>{throw new DeliveryError('attach_failed','离线');};
  (f.codex as any).queueWake=async(_p:any,_e:any,authorize:()=>Promise<void>)=>{f.store.setPaused(true,f.pair.id);await authorize();assert.fail('暂停后不能入队');};
  await f.signal();assert.equal(f.ledger.pending(f.peer()),true);assert.equal(f.ledger.blocked(f.peer()),false);
  const noIdle=setup(t);await noIdle.child();
  (noIdle.codex as any).wakeSubagents=async()=>{throw new DeliveryError('-32601','不支持');};
  (noIdle.codex as any).queueWakeReady=async()=>false;
  await noIdle.signal();assert.equal(noIdle.counts().queued,0);assert.equal(noIdle.ledger.pending(noIdle.peer()),true);
});

test('子代理唤醒已排队后发现连接身份变化，核验前不启动、不消费完成结果',async t=>{
  const f=setup(t);await f.child();await f.signal();
  const identities=f.broker.identities;
  identities.watch(f.peer(),f.endpoint())(new BridgeError('codex_identity_changed','连接代次变化'));
  assert.deepEqual(await f.prompt(),{continue:false});
  assert.equal(f.ledger.available(f.peer()),true);
  await f.broker.checkCodexIdentities();
  assert.match((await f.prompt()).hookSpecificOutput.additionalContext,/own_subagents_completed/);
});

for(const uncertain of [false,true])test('子代理身份失败只撤回明确未提交的唤醒预约，结果未知='+uncertain,async t=>{
  const f=setup(t);await f.child();
  const submit=t.mock.method(f.broker.adapters.codex,'wakeSubagents',async()=>{throw new DeliveryError('codex_identity_changed','身份改变',uncertain);});
  await f.signal();
  assert.equal(f.broker.identities.issue(f.x.id)?.code,'codex_identity_changed');
  assert.equal(!!f.broker.codexWake.pending(f.x.id),uncertain);
  assert.equal(f.ledger.available(f.peer()),true);
  submit.mock.restore();
  await f.broker.checkCodexIdentities();
  await f.signal();
  assert.deepEqual(f.counts(),{native:Number(!uncertain),queued:0});
});

test('完成受阻出现在状态和 Claude 的一次被动通知中，恢复后旧提示撤销',async t=>{
  const f=setup(t);await f.child();
  (f.codex as any).wakeSubagents=async()=>{throw new DeliveryError('attach_failed','离线');};
  (f.codex as any).queueWakeReady=async()=>false;
  await f.signal();
  const actor={host:'claude' as const,sessionId:'c',callId:'held-status'},status=f.broker.status(actor) as any;
  const issue=status.integrationIssues.find((issue:any)=>issue.code==='subagent_completion_held');
  assert.ok(issue);assert.equal(issue.owner,'user');assert.equal(issue.session_id,'x');assert.equal(issue.name,'x');
  assert.match(status.partner.childCompletions.hold.reason,/未通过核验/);
  const notices=f.broker.deliveryHealth.peek(f.pair.id,f.c.id).filter((notice:any)=>notice.kind?.endsWith(':subagent_completion_held'));
  assert.equal(notices.length,1);assert.equal(notices[0].wake,false);
  f.broker.status(actor);assert.equal(f.broker.deliveryHealth.peek(f.pair.id,f.c.id).filter((notice:any)=>notice.kind?.endsWith(':subagent_completion_held')).length,1);
  assert.equal(f.claude.delivered.length,0);
  await f.prompt('继续');f.patrolStatus(actor);
  assert.equal(f.broker.deliveryHealth.peek(f.pair.id,f.c.id).some((notice:any)=>notice.kind?.endsWith(':subagent_completion_held')),false);
});

test('搭档直接投递期间到达的结果加入既有续跑，健康提醒也共用一轮',async t=>{
  const f=setup(t),original=f.codex.continueInjected.bind(f.codex);
  f.codex.continueInjected=async(peer,endpoint)=>{await f.child();return original(peer,endpoint);};
  f.store.accept(f.pair,f.c,'真实任务','direct');
  await f.signal();await f.signal();assert.equal(f.codex.woken.length,1);assert.equal(f.counts().native,0);
  const result=await f.prompt();assert.match(result.hookSpecificOutput.additionalContext,/own_subagents_completed/);
  const g=setup(t);await g.child();
  g.broker.deliveryHealth.enqueue(g.pair.id,g.x.id,{id:'health',kind:'explicit_recovery',state:'pending',message:'继续已有任务'});
  await (g.broker as any).runtimeHealth.checkDeliveryHealth();await g.signal();assert.equal(g.counts().native,1);
  const mixed=await g.prompt();assert.match(mixed.hookSpecificOutput.additionalContext,/继续已有任务/);assert.match(mixed.hookSpecificOutput.additionalContext,/own_subagents_completed/);
});

test('端点或配对改变后旧结果不再成为新会话的行动',async t=>{
  const f=setup(t);await f.child();const old=f.endpoint();f.store.deactivate(f.x.id,old.epoch);f.store.saveEndpoint({...old,epoch:'replacement'});
  await f.signal();assert.equal(f.ledger.pending(f.peer()),false);assert.equal(f.counts().native,0);
  await f.child('new-child','run-2');const other=f.store.register(registration('claude','other'));f.store.pair(other.id,f.x.id,true);
  await f.signal();assert.equal(f.ledger.pending(f.peer()),false);assert.equal(f.counts().native,0);
});
