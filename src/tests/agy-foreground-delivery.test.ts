import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {appendFileSync,mkdirSync} from 'node:fs';
import path from 'node:path';
import test,{type TestContext} from 'node:test';
import type {AgyForegroundContext} from '../broker/rooms/agy-foreground.js';
import {AgyForegroundDelivery} from '../broker/rooms/agy-foreground-delivery.js';
import {RoomInstructions} from '../broker/rooms/instructions.js';
import {RoomRuntime,type RoomRuntimePorts} from '../broker/rooms/runtime.js';
import {roomWakeWork} from '../broker/rooms/wake-policy.js';
import {pinAgyTranscriptRoot} from '../hosts/agy/hook-bundle.js';
import {neutralRuleCapability} from '../shared/member-rule-capability.js';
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
    const foreground=new AgyForegroundDelivery(store,rules,runtime,{...ports,wakeWork:work=>roomWakeWork(store,work)});
    const hook=(event:AgyForegroundContext['input']['event'],fields:Partial<AgyForegroundContext['input']>={},connected?:()=>boolean)=>
      foreground.hookEvent({peer,endpoint,actor,transcriptRoot,input:{event,conversation_id:sessionId,hook_pid:process.pid,
        started_at:Date.now(),cwd,transcript_path:transcriptPath,...fields}},connected);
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
  return{peer,actor,append,join,send,create,store,...create()};
}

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
  await resumed.hook('PostToolUse');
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
  await resumed.hook('PostToolUse');
  assert.equal(one().state,'unknown');
  await resumed.stop();
  assert.equal(one().state,'contextObserved');
  assert.equal(two().state,'contextObserved');
  assert.equal(late().attempts,0);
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
