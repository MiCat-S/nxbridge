import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {appendFileSync,mkdirSync,writeFileSync} from 'node:fs';
import path from 'node:path';
import test,{type TestContext} from 'node:test';
import type {AgyForegroundContext} from '../broker/rooms/agy-foreground.js';
import {AgyForegroundDelivery} from '../broker/rooms/agy-foreground-delivery.js';
import {admitAgyHook} from '../broker/rooms/agy-foreground-turn.js';
import {agyHookDeadlines} from '../broker/rooms/agy-midturn.js';
import {RoomInstructions} from '../broker/rooms/instructions.js';
import {claimRoomBatch,RoomRuntime,type BatchReceipt,type RoomRuntimePorts} from '../broker/rooms/runtime.js';
import {roomWakeWork} from '../broker/rooms/wake-policy.js';
import {createTranscriptCursor,pinAgyTranscriptRoot,scanAgyTranscriptBatches} from '../hosts/agy/hook-bundle.js';
import {PatrolReads} from '../hosts/codex/codex-patrol-reads.js';
import {neutralRuleCapability} from '../shared/member-rule-capability.js';
import {hookClockMs} from '../shared/time-budget.js';
import type {Actor} from '../types.js';
import {fixture} from './support/broker-fixture.js';
import {registration} from './support/registration.js';

function setup(t:TestContext){
  const {store,c,x,claude,broker}=fixture(t),cwd=broker.home,sessionId=randomUUID(),epoch=randomUUID();
  const transcriptPath=path.join(cwd,'brain',sessionId,'.system_generated','logs','transcript.jsonl');
  mkdirSync(path.dirname(transcriptPath),{recursive:true});
  const transcriptRoot=pinAgyTranscriptRoot(cwd);
  const composer={MEMBER_RULES_REVISION:'mr:test',composeMemberRules:()=> '协作规则全文',familySection:()=>''};
  const peer=store.register(registration('agy',sessionId,{cwd,state:'busy',endpoint:{mode:'agy-foreground',address:'agy:'+epoch,
    epoch,runtimeId:epoch,pid:process.pid,procStart:'fake',configHome:cwd,nativeSession:{interactive:true,transcriptPath},
    ...neutralRuleCapability(composer.MEMBER_RULES_REVISION)}}));
  const endpoint=store.endpoint(peer.id)!,binding=store.bindings.current(peer.id)!;
  const actor:Actor={host:'agy',memberId:peer.id,sessionId,callId:randomUUID(),binding:{key:binding.key,epoch:binding.epoch}};
  const ports:RoomRuntimePorts={allowed:()=>true,body:message=>message.body,recover:async()=>{},codexDirectCapable:()=>false,
    codexTransport:()=>{throw Error('不应调用 Codex');},wakeCodex:async()=>false,wake:()=>{},
    agyTranscript:()=>({file:transcriptPath,root:transcriptRoot})};
  const create=()=>{
    const runtime=new RoomRuntime(store,claude,ports);
    const rules=new RoomInstructions(store,composer,()=> 'gemini');
    const foreground=new AgyForegroundDelivery(store,rules,runtime,{...ports,wakeWork:work=>roomWakeWork(store,work),
      syncTip:current=>broker.communicationTips.syncTip(current,30)});
    const hook=(event:AgyForegroundContext['input']['event'],fields:Partial<AgyForegroundContext['input']>={},connected?:()=>boolean)=>{
      const input={event,conversation_id:sessionId,hook_pid:process.pid,started_at:Date.now(),cwd,transcript_path:transcriptPath,...fields};
      const context={peer:store.peer(peer.id),endpoint,actor,transcriptRoot,input,claimDeadline:agyHookDeadlines(input).claim};
      const ticket=connected?.()===false?undefined:admitAgyHook(store,context);
      return ticket?foreground.hookEvent({...context,ticket},connected):Promise.resolve({} as {inject_text?:string;continue_reason?:string});
    };
    const pre=(invocation_num:number,initial_num_steps=1)=>hook('PreInvocation',{invocation_num,initial_num_steps});
    const stop=()=>hook('Stop',{stop_reason:'NO_TOOL_CALL',continuation_active:false});
    const receive=(step:number)=>runtime.received({...actor,callId:'trajectory:'+step},peer);
    return{runtime,rules,hook,pre,stop,receive};
  };
  const append=(step_index:number,content:string,type='SYSTEM_MESSAGE',source='SYSTEM_SDK',status='DONE')=>
    appendFileSync(transcriptPath,JSON.stringify({step_index,content,type,source,status})+'\n','utf8');
  const join=()=>store.rooms.create([c.id,x.id,peer.id]);
  const send=(body:string,addressed=true)=>{
    const room=store.cooperationFor(peer.id)!;
    const {message}=store.rooms.accept({roomId:room.id,expectedRevision:store.rooms.room(room.id)!.revision,
      senderId:c.id,body,callId:randomUUID(),addressees:[{peerId:addressed?peer.id:x.id,replyRequired:false}]});
    return()=>store.rooms.deliveryFor(message.id,peer.id)!;
  };
  const rejected=()=>store.events().filter(event=>event.type==='agy.receipt.rejected').map(event=>event.data);
  return{peer,actor,append,join,send,create,store,broker,c,rejected,ports,transcriptPath,transcriptRoot,sessionId,...create()};
}

test('Gemini 主窗口的协作提醒只附在工作中的新步骤，不单独要求续跑',async t=>{
  t.mock.timers.enable({apis:['Date'],now:Date.now()});
  const f=setup(t);f.join();await f.pre(0);
  f.store.updatePeer(f.peer.id,{effort:'low'});
  f.store.updatePeer(f.c.id,{state:'ready'});f.broker.communicationTips.cooperation.observe(f.peer);
  for(let i=0;i<15;i++){t.mock.timers.tick(60000);f.broker.communicationTips.cooperation.observe(f.peer);}
  assert.match((await f.pre(1)).inject_text!,/no contact 15m/);
  assert.deepEqual(await f.pre(1),{});
  assert.deepEqual(await f.stop(),{});
});

test('AGY 组房前和恢复首步都能注入规则，工具回显、截断正文或旧确认号均不能证明采用',async t=>{
  const f=setup(t);
  const first=(await f.hook('SessionStart')).inject_text!;
  assert.match(first,/协作规则全文/);
  assert.deepEqual(await f.hook('SessionStart'),{});
  f.append(1,first,'GENERIC','MODEL');
  f.append(2,first.replace('协作规则全文','错误正文'));
  f.append(2,first.replace(/member_rules_receipt=[^\]]+/, 'member_rules_receipt=旧回执'));
  const resumed=f.create();
  assert.equal((await resumed.pre(0,3)).inject_text,first);
  assert.equal(resumed.rules.adopted(f.peer),false);
  f.append(3,first);
  assert.equal(resumed.rules.adopted(f.peer),false);
  await resumed.hook('PostInvocation');
  assert.equal(resumed.rules.adopted(f.peer),true);
  assert.deepEqual(await resumed.pre(0,4),{});
});

test('AGY 首步只提示，后续调用按顺序领取原文，重放、禁用与超时不能抢领',async t=>{
  const f=setup(t);f.join();
  const first=f.send('原文一');
  const initial=await f.pre(0);
  assert.match(initial.inject_text!,/receive_messages/);
  assert.doesNotMatch(initial.inject_text!,/原文一/);
  assert.equal(first().attempts,0);
  assert.deepEqual(await f.stop(),{});
  const large=f.send('大'.repeat(25000));
  const midturn=await f.pre(1,3);
  assert.match(midturn.inject_text!,/原文一/);
  assert.match(midturn.inject_text!,/receive_messages/);
  assert.equal(first().state,'unknown');
  assert.equal(large().attempts,0);
  assert.deepEqual(await f.pre(1,3),{});
  f.append(3,midturn.inject_text!,'SYSTEM_MESSAGE','MODEL');
  await f.hook('PostInvocation');
  assert.equal(first().state,'unknown');
  f.append(4,midturn.inject_text!);
  const resumed=f.create();
  assert.match((await resumed.pre(2,5)).inject_text!,/receive_messages/);
  assert.equal(first().state,'contextObserved');
  assert.equal(large().attempts,0);
  const pickup=resumed.receive(6);
  assert.ok('room_receipt' in pickup&&pickup.room_receipt);
  assert.equal(large().attempts,1);
  const late=f.send('晚到消息');
  assert.deepEqual(await resumed.hook('PreInvocation',{invocation_num:3,started_at:Date.now()-6000}),{});
  assert.deepEqual(await resumed.hook('PreInvocation',{invocation_num:3},()=>false),{});
  f.store.updatePeer(f.peer.id,{enabled:false});
  assert.deepEqual(await resumed.pre(3),{});
  assert.equal(late().attempts,0);
});

test('AGY 前台按已核验的单调截止点认领，墙钟回拨不复活过期钩子，前拨不吞掉本次原文',async t=>{
  const f=setup(t);f.join();
  const pending=f.send('校时期间的原文');
  assert.deepEqual(await f.hook('PreInvocation',{invocation_num:1,started_at:Date.now()+60000,monotonic_start_ms:hookClockMs()-6000}),{});
  assert.equal(pending().attempts,0);
  const result=await f.hook('PreInvocation',{invocation_num:1,started_at:Date.now()-60000,monotonic_start_ms:hookClockMs()});
  assert.match(result.inject_text!,/校时期间的原文/);
  assert.equal(pending().attempts,1);
});

test('AGY 取件同一步重试复用原批次，跨步、乱序及失败记录不结算，排空重启后可补证',async t=>{
  const f=setup(t);f.join();
  const one=f.send('先'),two=f.send('后');
  assert.equal(f.runtime.received(f.actor,f.peer).status,'held');
  assert.equal(one().attempts,0);
  const result=f.receive(5);
  assert.ok('room_receipt' in result&&result.room_receipt);
  const late=f.send('新');
  assert.deepEqual(f.receive(5),result);
  assert.equal(one().attempts,1);
  assert.equal(two().state,'unknown');
  assert.equal(late().attempts,0);
  const packet=JSON.stringify(result);
  f.append(4,packet,'GENERIC','MODEL');
  f.append(5,packet,'GENERIC','MODEL','ERROR');
  f.append(5,JSON.stringify({...result,messages:result.messages.slice(0,1)}),'GENERIC','MODEL');
  f.append(5,JSON.stringify({...result,messages:result.messages.toReversed()}),'GENERIC','MODEL');
  f.append(5,packet,'PLANNER_RESPONSE','MODEL');
  await f.hook('PostInvocation');
  assert.equal(one().state,'unknown');
  assert.equal(two().state,'unknown');
  const resumed=f.create();
  assert.deepEqual(resumed.receive(5),result);
  resumed.runtime.drain(true);
  assert.equal(resumed.receive(6).status,'held');
  f.append(5,packet,'GENERIC','MODEL');
  assert.equal(one().state,'unknown');
  await resumed.stop();
  assert.equal(one().state,'contextObserved');
  assert.equal(two().state,'contextObserved');
  assert.equal(late().attempts,0);
});

test('AGY 巡检共用历史额度，跨轮续读 UTF-8 残行，前台钩子不被并发巡检挡住',async t=>{
  const f=setup(t);f.join();
  let now=0;t.mock.method(performance,'now',()=>now);
  const reads=f.ports.patrolReads=new PatrolReads(),limit=6*1024*1024;
  const one=f.send('深海🌊'),receipt=f.receive(5);
  const row=JSON.stringify({step_index:5,type:'GENERIC',source:'MODEL',status:'DONE',content:JSON.stringify(receipt)})+'\n';
  const bytes=Buffer.byteLength(row),cut=Buffer.byteLength(row.slice(0,row.indexOf('🌊')))+1;
  const chunk=1024*1024;
  assert.ok(cut>1&&cut<bytes);writeFileSync(f.transcriptPath,' '.repeat(chunk-1)+'\n'+row,'utf8');
  const claims=t.mock.method(reads,'claim'),patrol=()=>f.runtime.reconcile(f.peer);
  await patrol();assert.equal(one().state,'unknown');assert.equal(claims.mock.calls[0]?.result,chunk);
  reads.claim(limit-chunk-cut,'other',true);
  await patrol();assert.equal(one().state,'unknown');
  await patrol();assert.equal(one().state,'unknown');
  assert.deepEqual(claims.mock.calls.slice(-2).map(call=>[call.arguments[0],call.result]),[[bytes,cut],[bytes-cut,0]]);
  now+=5000;
  assert.equal(reads.claim(limit),limit-(bytes-cut),'同轮其他历史补读不能抢走已预约的尾部');
  await patrol();assert.equal(one().state,'contextObserved');
  const count=claims.mock.callCount();
  await patrol();assert.equal(claims.mock.callCount(),count);
  const two=f.send('迟到取件'),packet=JSON.stringify(f.receive(6));
  f.append(6,packet,'GENERIC','MODEL');
  f.runtime.poll({only:f.peer.id});await f.hook('PostInvocation');
  assert.equal(claims.mock.calls.at(-1)!.result,0);
  assert.equal(two().state,'contextObserved');assert.equal(two().attempts,1);
});

test('AGY 分批扫描遇到截断从头核对，标准文件追平后仍能发现新出现的完整转录',async t=>{
  const f=setup(t);f.join();
  const copy=f.send('等回执'),packet=JSON.stringify(f.receive(4));
  let now=0;t.mock.method(performance,'now',()=>now);
  const reads=f.ports.patrolReads=new PatrolReads(),patrol=()=>f.runtime.reconcile(f.peer);
  f.append(1,'x'.repeat(8192));reads.claim(6*1024*1024-20);
  await patrol();assert.equal(copy().state,'unknown');
  now+=5000;
  const row=JSON.stringify({step_index:4,type:'GENERIC',source:'MODEL',status:'DONE',content:packet})+'\n';
  writeFileSync(f.transcriptPath,row,'utf8');
  await patrol();assert.equal(copy().state,'contextObserved');
  const late=f.send('迟到'),next=JSON.stringify(f.receive(6));await patrol();
  assert.equal(late().state,'unknown');
  writeFileSync(path.join(path.dirname(f.transcriptPath),'transcript_full.jsonl'),
    JSON.stringify({step_index:6,type:'GENERIC',source:'MODEL',status:'DONE',content:next})+'\n','utf8');
  await patrol();assert.equal(late().state,'contextObserved');
});

test('AGY 转录只为已知回执留下有限拒绝类别，忽略残行、正文编号和无关元数据，截断时清空',t=>{
  const f=setup(t),cursor=createTranscriptCursor();
  const cases=['invalid_json','invalid_step','invalid_content','unexpected_type','unexpected_source','unexpected_status',
    'malformed_packet','step_mismatch','ordered_ids','anchor_mismatch'];
  const ids=Array.from({length:cases.length+1},()=>randomUUID()),message=randomUUID(),step=3;
  cursor.retainBatchIds=new Set(ids);
  cursor.rejections=new Map();
  cursor.pickupSteps=new Map(ids.map(id=>[id,{step,messages:[message]}]));
  const packet=(id:string,anchor:string=message)=>({room_receipt:{id,anchor},status:'received',messages:[{message_id:message,message:'私密原文'}]});
  const raw=(i:number)=>JSON.stringify(packet(ids[i]!));
  const base={step_index:step,type:'GENERIC',source:'MODEL',status:'DONE'};
  const line=(i:number,extra:object={})=>JSON.stringify({...base,content:raw(i),...extra});
  const last=ids.at(-1)!,trailing=line(cases.length);
  writeFileSync(f.transcriptPath,[
    line(0).slice(0,-1),line(1,{step_index:Number.MAX_SAFE_INTEGER+1}),line(2,{content:[{type:'tool_input',text:raw(2)}]}),
    line(3,{type:'私密类型'}),line(4,{source:'私密来源'}),line(5,{status:'私密状态'}),line(6,{content:raw(6).slice(0,-1)}),
    line(7,{step_index:step+1}),line(8,{content:JSON.stringify({...packet(ids[8]!),messages:[]})}),
    line(9,{content:JSON.stringify(packet(ids[9]!,'私密锚点'))}),line(0,{content:JSON.stringify(packet(randomUUID()))}),
    line(0,{content:'room_receipt '+last}),line(0,{content:[],metadata:packet(last)}),
    line(0,{content:JSON.stringify({message:raw(cases.length)})}),trailing.slice(0,-1),
  ].join('\n'));
  const scan=()=>scanAgyTranscriptBatches(f.transcriptPath,f.sessionId,cursor,f.transcriptRoot);
  assert.equal(scan().size,0);
  assert.deepEqual([...cursor.rejections.values()].map(value=>value.reason),cases);
  assert.equal(cursor.rejections.has(last),false);
  assert.doesNotMatch(JSON.stringify([...cursor.rejections]),/私密/);
  appendFileSync(f.transcriptPath,'}\n');
  assert.equal(scan().has(last),true);
  writeFileSync(f.transcriptPath,'');
  assert.equal(scan().size,0);
  assert.equal(cursor.rejections.size,0);
});

test('AGY 工具回执诊断只写一次固定字段，跨重启去重，迟到正证仍按原步骤结算',async t=>{
  const f=setup(t),room=f.join(),one=f.send('私密正文一'),two=f.send('私密正文二');
  const result=f.receive(4);
  assert.ok('room_receipt'in result&&result.room_receipt);
  const packet=JSON.stringify(result),batchId=result.room_receipt.id;
  f.append(6,packet,'MCP_TOOL','MODEL');
  assert.equal(await f.runtime.reconcile(f.peer),true);
  assert.equal(one().state,'unknown');
  assert.equal(two().state,'unknown');
  const event={roomId:room.id,memberId:f.peer.id,batchId,expectedKind:'pickup',expectedStep:4,
    actualKind:'pickup',actualStep:6,reason:'step_mismatch',transcript:'standard'};
  assert.deepEqual(f.rejected(),[event]);
  const restarted=f.create();
  f.append(6,packet,'MCP_TOOL','MODEL');
  await restarted.runtime.reconcile(f.peer);
  assert.deepEqual(f.rejected(),[event]);
  f.append(4,packet,'MCP_TOOL','私密来源');
  f.append(4,packet,'CALL_MCP_TOOL','MODEL');
  await restarted.runtime.reconcile(f.peer);
  assert.equal(one().state,'contextObserved');
  assert.equal(two().state,'contextObserved');
  assert.deepEqual(f.rejected(),[event]);
});

test('AGY 回执扫描结束前已替换的批次不能为新尝试留下诊断',async t=>{
  const f=setup(t);f.join();
  const copy=f.send('正文'),result=f.receive(2);
  assert.ok('room_receipt'in result&&result.room_receipt);
  f.append(3,JSON.stringify(result),'GENERIC','MODEL');
  const key='roomBatch:'+copy().messageId,{membershipId}=copy();
  const saved=f.store.setting<Record<string,BatchReceipt>>(key)!;
  const old=saved[membershipId]!;
  let checked=0;
  f.ports.agyActivePromptIds=()=>{
    if(++checked===2)f.store.setSetting(key,{[membershipId]:{...old,id:randomUUID()}});
    return undefined;
  };
  assert.equal(await f.runtime.reconcile(f.peer),false);
  assert.equal(checked,2);
  assert.equal(copy().state,'unknown');
  assert.deepEqual(f.rejected(),[]);
});

test('AGY 换会话且无转录来源时仍可去重报告',async t=>{
  const f=setup(t),room=f.join(),copy=f.send('私密正文');
  const result=f.receive(5);
  assert.ok('room_receipt'in result&&result.room_receipt);
  const peer=f.store.updatePeer(f.peer.id,{sessionId:randomUUID()});
  f.ports.agyTranscript=()=>undefined;
  const reads=t.mock.method(f.store,'roomBatches');
  await f.runtime.reconcile(peer);
  await f.runtime.reconcile(peer);
  assert.equal(reads.mock.callCount(),1);
  assert.equal(copy().state,'unknown');
  assert.deepEqual(f.rejected(),[{roomId:room.id,memberId:peer.id,batchId:result.room_receipt.id,
    expectedKind:'pickup',expectedStep:5,reason:'session_changed'}]);
});

test('AGY 错类、轮中步骤下界和提示编号顺序分别诊断，在途初始提示不报，记录失败不挡同轮正证',async t=>{
  const f=setup(t);f.join();
  const make=(kind:'prompt'|'midturn',active=false)=>{
    const copy=f.send('私密正文'),batchId=randomUUID(),anchor=copy().messageId;
    claimRoomBatch(f.store,{membershipId:copy().membershipId,sessionId:f.sessionId,epoch:randomUUID(),
      transport:'agy',agyKind:kind,agyStep:4},[copy()],{id:batchId,anchor});
    if(!active)f.store.rooms.transition(copy(),'unknown');
    return{copy,batchId,anchor,mid:JSON.stringify({midturn_batch:batchId,messages:[{message_id:anchor}]})};
  };
  const crossed=make('prompt'),early=make('midturn'),wrong=make('prompt'),pending=make('prompt',true);
  f.ports.agyActivePromptIds=()=>new Set([pending.anchor]);
  f.append(4,crossed.mid);
  f.append(3,early.mid);
  for(const item of [wrong,pending])f.append(4,JSON.stringify({room_id:'私密房间',prompt_batch:item.batchId,
    messages:[{message_id:randomUUID()}]}),'USER_INPUT','USER_EXPLICIT');
  await f.runtime.reconcile(f.peer);
  assert.equal(pending.copy().state,'sending');
  assert.deepEqual(f.rejected().map(value=>(value as {reason:string}).reason).sort(),['kind_mismatch','ordered_ids','step_mismatch']);
  for(const item of [crossed,early,wrong])assert.equal(item.copy().state,'unknown');
  f.store.rooms.transition(pending.copy(),'unknown');
  const valid=make('midturn');
  f.append(4,valid.mid);
  const failure=t.mock.method(f.store,'warnAgyReceipt',()=>{throw Error('诊断不可用');});
  assert.equal(await f.runtime.reconcile(f.peer),true);
  assert.equal(failure.mock.callCount(),1);
  assert.equal(pending.copy().state,'unknown');
  assert.equal(valid.copy().state,'contextObserved');
});

test('AGY 仅新点名可触发 Stop 续跑，宿主误报未续跑或协调器重启也不重复',async t=>{
  const f=setup(t);f.join();
  f.actor.turnId='user:1';
  await f.pre(0,2);
  assert.equal(f.store.peer(f.peer.id).state,'busy');
  f.send('旁观',false);
  assert.deepEqual(await f.stop(),{});
  assert.equal(f.store.peer(f.peer.id).state,'ready');
  f.send('本轮新消息');
  assert.deepEqual(await f.hook('Stop',{stop_reason:'CANCELLED'}),{});
  assert.match((await f.stop()).continue_reason!,/receive_messages/);
  const replay=f.create();
  assert.deepEqual(await replay.stop(),{});
  const resumed=f.create();
  delete f.actor.turnId;
  await resumed.pre(0,4);
  f.send('续跑中到达');
  assert.deepEqual(await resumed.stop(),{});
  f.actor.turnId='user:6';
  await resumed.pre(0,7);
  assert.deepEqual(await resumed.stop(),{});
  f.send('新一轮到达');
  assert.match((await resumed.stop()).continue_reason!,/receive_messages/);
});
