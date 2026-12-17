import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {claudeAutoHolds,claudeAutoKey,observeClaudeAuto,type ClaudeAutoFallback} from '../hosts/claude/claude-auto-mode.js';
import {contextKey,contextScope,custodyFor,holdKey,recordContextHold,type ContextResume} from '../storage/claude-resume-state.js';
import {claudeResumeGuidance} from '../broker/health/claude-resume-status.js';
import {saveNativeOwnership} from '../process/owned-native.js';
import {BridgeError} from '../shared/errors.js';
import {deliveryClockView} from '../integration/mcp/model-output.js';
import {memberOpenCommand} from '../integration/room-copy.js';
import {lifecycle} from './support/broker-fixture.js';
import {claudeResumeFixture} from './support/claude-resume-fixture.js';

test('旧字符串沿用最初故障时间，重复核验与重启不刷新，换资格后不再授权',async t=>{
  t.mock.timers.enable({apis:['Date'],now:3600000});
  const f=await claudeResumeFixture(t,{context:true}),{store,c,home}=f,id=c.id,binding=store.bindings.current(id)!;
  const scope=contextScope(store,c,binding),since=Date.now();
  store.setSetting(holdKey(id),scope);store.updatePeer(id,{state:'busy'});
  assert.equal(claudeAutoHolds(store,c),true);
  t.mock.timers.tick(299000);await f.sweep();
  assert.equal(store.setting<ContextResume>(contextKey(id))?.at,since);
  assert.equal(store.setting(holdKey(id)),scope);
  assert.deepEqual(claudeResumeGuidance(store,home,store.peer(id)),{});
  await f.restart();recordContextHold(store,c,binding);t.mock.timers.tick(1000);
  const view=claudeResumeGuidance(store,home,store.peer(id));
  assert.equal(store.setting<ContextResume>(contextKey(id))?.at,since);
  assert.ok(view.claude_context_hold?.zh.includes('nxbridge open claude --member '+id));
  assert.doesNotMatch(view.claude_context_hold!.zh,/--interrupt|unpair/);
  assert.equal(memberOpenCommand({...c,...view}),undefined);
  store.rooms.adoptPair(f.pair.id,store.rooms.room(f.pair.id)!.revision);
  assert.equal(claudeAutoHolds(store,c),false);
  assert.equal(store.setting(contextKey(id)),undefined);assert.equal(store.setting(holdKey(id)),undefined);
});

test('旧版尚未提交的接续遇到新端点时撤销原暂停，不再停掉新进程',async t=>{
  const f=await claudeResumeFixture(t,{context:true}),{store,c}=f,id=c.id;
  recordContextHold(store,c,store.bindings.current(id)!);
  const pending=store.setting<ContextResume>(contextKey(id))!;
  store.setSetting(contextKey(id),{...pending,route:undefined,source_epoch:randomUUID()});
  assert.equal(claudeAutoHolds(store,c),true);
  await f.sweep();
  assert.equal(claudeAutoHolds(store,c),false);
  assert.equal(store.setting(contextKey(id)),undefined);
  assert.equal(store.setting(holdKey(id)),undefined);
  assert.deepEqual(f.counts(),{stops:0,launches:0});
});

test('接回只在同一启动明确未提交后按托管额度重试，第二次仍未提交时停止',async t=>{
  t.mock.timers.enable({apis:['Date'],now:3600000});
  const f=await claudeResumeFixture(t,{context:true,room:true,exited:true}),{store,c,proof}=f,id=c.id;
  recordContextHold(store,c,store.bindings.current(id)!);
  const read=()=>store.setting<ContextResume>(contextKey(id))!;
  let count=0;
  (f.claude as any).wake=async(_peer:unknown,_ep:unknown,_signal:unknown,before:Function)=>{
    const attempt={...proof,id:randomUUID(),handle:undefined,native:undefined,phase:'intent' as const,
      submission:{stage:'prepared' as const,attempt:1 as const,cwd:c.cwd}};
    saveNativeOwnership(attempt);await before();count++;
    assert.equal(read().launch_id,attempt.id);
    saveNativeOwnership({...attempt,phase:'failed',submission:{...attempt.submission,stage:'absent'}});
    throw new BridgeError('claude_mode_pending','本次未提交');
  };
  await f.sweep();await f.sweep();assert.equal(count,1);assert.equal(read().phase,'pending');
  await f.sweep();assert.equal(count,1);
  t.mock.timers.tick(31000);await f.sweep();await f.sweep();
  assert.equal(count,2);assert.equal(read().phase,'failed');
  t.mock.timers.tick(3600000);await f.restart();await f.sweep();
  assert.equal(count,2);assert.equal(claudeAutoHolds(store,c),true);
  assert.ok(claudeResumeGuidance(store,f.home,c).claude_context_hold?.zh.includes('nxbridge room leave --room '+f.pair.id+' --member '+id));
});

test('控制不可用时原会话可继续投递，无工作时不提示，有积压才提示成员级打开',async t=>{
  t.mock.timers.enable({apis:['Date'],now:3600000});
  const f=await claudeResumeFixture(t),{store,c,x,pair}=f;
  (f.claude as any).release=async()=>{throw new BridgeError('claude_mode_pending','控制暂不可用');};
  const view=()=>claudeResumeGuidance(store,f.home,c);
  await f.sweep();
  assert.equal(claudeAutoHolds(store,c),false);assert.equal(lifecycle(f.broker).blocksDeliveryActivation(c.id),false);
  t.mock.timers.tick(300000);assert.deepEqual(view(),{});
  const accepted=store.accept(pair,x,'还没领取的消息',randomUUID());
  const text=view().claude_auto_mode?.status_text?.zh??'';
  assert.ok(text.includes('nxbridge open claude --member '+c.id));assert.doesNotMatch(text,/unpair|leave/);
  assert.equal(store.message(accepted.id).attempts,0);
});

test('启动过程中资格改变后只能核销原预约，候选转交用户时禁止认领和回收',async t=>{
  const f=await claudeResumeFixture(t),{store,c,home}=f;
  (f.claude as any).manualCopyRegistration=async()=>undefined;
  await f.sweep();
  const value=store.setting<ClaudeAutoFallback>(claudeAutoKey(c.id))!;
  assert.equal(value.phase,'binding');assert.ok(value.launch_id);
  const view=deliveryClockView({claude_auto_mode:value}).claude_auto_mode!;
  for(const key of ['source','route','group_kind','launch_id','receipt','stop_id','original','binding_key','membership_id'])
    assert.equal(Object.hasOwn(view,key),false,key);
  saveNativeOwnership({...f.targetProof(value.launch_id),releasedToUser:true});
  (f.claude as any).manualCopyRegistration=async()=>assert.fail('不得认领转交后的副本');
  await f.sweep();
  const status=claudeResumeGuidance(store,home,c);
  assert.ok(status.claude_auto_mode?.status_text?.zh.includes('nxbridge unpair --member '+c.id));
  await assert.rejects(lifecycle(f.broker).claudeResume.open(c),{code:'claude_start_pending'});
  store.unpair(f.pair.id);
  assert.equal(custodyFor(store,c.id)[0]?.launch_id,value.launch_id);
  let calls=0;(f.claude as any).release=async()=>{calls++;};
  await f.sweep();assert.equal(calls,0);assert.equal(store.peer(c.id).sessionId,c.sessionId);
});

test('旧配对留下的未知启动仅阻止相同会话，迟到的原始观察不能在新资格执行',async t=>{
  const f=await claudeResumeFixture(t),{store,c}=f,ep=store.endpoint(c.id)!;
  observeClaudeAuto(store,c,ep);
  const entry=store.setting<ClaudeAutoFallback>(claudeAutoKey(c.id))!;
  store.setSetting(claudeAutoKey(c.id),{...entry,phase:'launching',launch_id:randomUUID()});
  store.rooms.adoptPair(f.pair.id,store.rooms.room(f.pair.id)!.revision);
  assert.ok(claudeAutoHolds(store,c));assert.equal(claudeAutoHolds(store,{...c,sessionId:randomUUID()}),false);
  assert.equal(claudeAutoHolds(store,{...c,owner:'user'}),false);
  observeClaudeAuto(store,c,ep);await f.sweep();
  assert.deepEqual(f.counts(),{launches:0,stops:0});assert.equal(custodyFor(store,c.id).length,1);
});
