import assert from 'node:assert/strict';
import test from 'node:test';
import {buildDoctorVerdict} from '../app/commands/doctor-verdict.js';
import {probePeerRuntime} from '../broker/health/probe.js';
import {projectStatus} from '../broker/health/status-projection.js';
import {modelStatus} from '../integration/mcp/model-output.js';
import {formatGlobalStatus,formatStatus} from '../integration/mcp/presentation.js';
import type {StatusProblem} from '../integration/room-copy.js';
import {QUIET_MS} from '../shared/status-visibility.js';
import {fixture} from './support/broker-fixture.js';
import {registration} from './support/registration.js';

const now=1_800_000_000_000,old=now-3*86_400_000;
const room={id:'room',kind:'room',paused:false} as const;
const member={member_id:'c',name:'Claude',address:'c',host:'claude',owner:'nxbridge',state:'offline',enabled:true} as const;

test('原登录变化时说明保留工作和恢复方法，只在组队已安排复查时提示自动重试',()=>{
  for(const next_at of [undefined,Number.MAX_SAFE_INTEGER,now+30000]){
    const {problems}=projectStatus({room,members:[{...member,launch_failure:{code:'original_home_changed',at:now,next_at}}]},now);
    const row=problems.find(problem=>problem.code==='launch_failure');
    assert.ok(row);
    assert.match(row.zh,/配置目录.*保留.*恢复.*Claude 或 Codex.*打开/);
    assert.match(row.en,/saved.*Restore.*reopen/);
    const retry=next_at===now+30000;
    assert.equal(row.zh.includes('自动重试'),retry);
    assert.equal(row.en.includes('retries automatically'),retry);
  }
});

test('已到诊断时刻的创建回执无需二次静默，状态只计算可证实的等待时间',()=>{
  for(const code of ['claude_creation_no_receipt','claude_creation_unverified']){
    const project=(at?:number)=>projectStatus({room,members:[{...member,launch_work:true,launch_failure:{code,at}}]},now);
    for(const at of [now,now-QUIET_MS+1,undefined]){
      const {status_bar,problems}=project(at);
      assert.equal(status_bar.user,undefined);
      assert.match(status_bar.info!,/启动确认.*不会重复启动/);
      assert.doesNotMatch(problems[0]!.zh+problems[0]!.en,/已持续|ongoing|5 分钟|five minutes|nxbridge (open|unpair|room leave)/i);
    }
    const boundary=project(now-QUIET_MS);
    assert.equal(boundary.status_bar.user,undefined);
    assert.match(boundary.status_bar.info!,/可能已经在运行.*不用重发消息.*nxbridge room leave --room room --member c/);
    const [row]=project(old).problems;
    assert.equal(row?.since,old);
    assert.match(row!.zh,/已持续 3 天/);
    assert.match(row!.en,/late confirmation.*ongoing for 3 d/);
  }
});

test('长期未确认的创建只给当前后台成员提供退出步骤，不能从缺失的协作类型推测命令',()=>{
  const pending={...member,launch_work:true,launch_failure:{code:'claude_creation_no_receipt',at:old}};
  for(const input of [{members:[pending]},{room:{id:'legacy',paused:false},members:[pending]},
    {room,members:[{...pending,in_foreground:true}]},{room,members:[{...pending,launch_work:false}]}]){
    const [row]=projectStatus(input,now).problems;
    assert.doesNotMatch(row!.zh+row!.en,/nxbridge (room leave|unpair|open)/);
  }
});

test('原生身份核验按当前复核计划给出可选退出步骤，独立的审批仍需用户处理',()=>{
  for(const code of ['claude_start_pending','claude_launch_unverified','process_identity_unknown']){
    const view=(at:number,next_at?:number)=>projectStatus({room,members:[{...member,launch_work:true,launch_failure:{code,at,next_at}}]},now);
    assert.deepEqual(view(now-QUIET_MS+1,now+1).status_bar,{});
    const active=view(now-QUIET_MS,now+1);
    assert.equal(active.status_bar.user,undefined);
    assert.match(active.status_bar.info!,/nxbridge room leave --room room --member c/);
    assert.match(active.problems[0]!.en,/Next eligible check/);
    for(const stopped of [undefined,Number.MAX_SAFE_INTEGER])
      assert.match(view(now,stopped).status_bar.user!,/nxbridge room leave/);
    const creating=projectStatus({room:{...room,kind:'pair'},members:[{...member,sessionId:null,launch_work:true,
      launchFailure:{code,at:now}}]},now);
    assert.equal(creating.problems[0]?.owner,'auto');
    assert.deepEqual(creating.status_bar,{});
    const legacy=(sessionId:string|null,next_at?:number)=>formatStatus({paired:true,pending:0,questions:[],
      self:{id:'x',host:'codex',name:'Codex',state:'ready'},
      partner:{...member,id:'c',sessionId,launchFailure:{code},launch_failure:{code,next_at}}});
    assert.doesNotMatch(legacy(null)+legacy('old',now+1),/nxbridge (unpair|open)/);
    assert.match(legacy('old'),/nxbridge unpair --member c/);
  }
  const status=projectStatus({room,members:[{...member,launch_work:false,launch_failure:{code:'claude_creation_no_receipt',at:old}}],
    inboundHeld:new Map([['c',1]])},now);
  assert.match(status.status_bar.user!,/来信等你审核/);
  assert.equal(status.status_bar.info,undefined);
  assert.deepEqual(status.problems.map(row=>row.code),['inbound_held','launch_pending']);
});

test('诊断只报告一次同一成员的启动等待，旧版失败文字不再升级为人工错误',()=>{
  const failure={code:'claude_creation_no_receipt',at:old,message:'旧版固定时长'};
  const peer={...member,id:'c',launchFailure:failure},processes={native:[{phase:'intent',peerId:'c'}]};
  for(const problems of [undefined,[{member_id:'c',owner:'user',code:'launch_failure',zh:failure.message,en:'Launch failed.'}]]){
    const {issues}=buildDoctorVerdict({bridge:{peers:[peer],problems},processes});
    assert.equal(issues.length,1);
    assert.equal(issues[0]?.severity,'info');
    assert.match(issues[0]!.zh,/晚到的确认/);
    assert.doesNotMatch(issues[0]!.zh+issues[0]!.en,/旧版固定时长|Launch failed/);
  }
  const quiet=projectStatus({room,members:[{...peer,launch_work:false}]},now);
  assert.deepEqual(buildDoctorVerdict({bridge:{peers:[peer],...quiet},processes}).issues,[]);
});

for(const [host,code] of [['claude','claude_creation_no_receipt'],['codex','creation_evidence_missing'],['agy','session_unverified']] as const)
  test(host+' 房间后台没有工作时只保留诊断，待送消息让启动等待变得可见',async t=>{
    const {store,broker,x}=fixture(t);
    broker.enableRooms();
    const peer=store.placeholder(host,x.cwd),group=store.rooms.create([x.id,peer.id]);
    const launchFailure={code,at:Date.now()-3*86_400_000,message:'旧版误报启动失败'};
    const target=store.updatePeer(peer.id,{state:'offline',launchFailure});
    const child=host==='codex'?store.register(registration('codex','未绑定的子任务',{kind:'subagent',state:'busy'})):undefined;
    const snapshot=()=>broker.status({host:'codex',sessionId:x.sessionId!,callId:'status'}) as {problems:StatusProblem[]};
    const problem=(view:{problems:StatusProblem[]})=>view.problems.find(row=>row.member_id===peer.id&&row.code==='launch_pending');
    const idle=snapshot();
    assert.equal(problem(idle)?.quiet,true);
    assert.doesNotMatch(formatStatus(idle)+formatGlobalStatus(broker.status()),/已持续 3 天|旧版误报/);
    assert.doesNotMatch(JSON.stringify(modelStatus(idle)),/ongoing for 3 d|旧版误报/);
    const probe=await probePeerRuntime(target,undefined);
    assert.equal(probe.state,'blocked');
    assert.match(probe.reasons.join(' '),/launch unconfirmed/);
    const delivery=store.rooms.accept({roomId:group.id,senderId:x.id,expectedRevision:group.revision,
      callId:'wait',body:'保留这条原文',addressees:[{peerId:peer.id,replyRequired:false}]}).deliveries[0]!;
    const active=snapshot();
    assert.equal(problem(active)?.owner,'auto');
    assert.equal(problem(active)?.quiet,false);
    const local=formatStatus(active),global=formatGlobalStatus(broker.status()),model=JSON.stringify(modelStatus(active));
    assert.match(local,/已持续 3 天/);
    assert.match(global,/已持续 3 天/);
    assert.match(model,/ongoing for 3 d/);
    if(host==='claude'){
      const exit='nxbridge room leave --room '+group.id+' --member '+peer.id;
      for(const text of [local,global,model])assert.ok(text.includes(exit));
      assert.match(local,/还没发给它的消息会取消.*正在发的.*未确认.*消息记录都保留.*不会被强行停止/);
      assert.match(model,/Only if the user asks.*In-flight messages are marked unknown/);
    }
    assert.equal(store.rooms.delivery(delivery)?.attempts,0);
    assert.ok(store.rooms.transition(delivery,'contextObserved'));
    assert.equal(problem(snapshot())?.quiet,true);
    if(child){
      store.updatePeer(child.id,{rootPeerId:peer.id});
      assert.equal(problem(snapshot())?.quiet,false,'没有会话 ID 时仍承认明确绑定的子任务');
    }
    assert.deepEqual(store.peer(peer.id).launchFailure,launchFailure);
  });

test('配对仅向持续等待的搭档提供一次被动说明，确认后撤回，无事可做不派发',t=>{
  t.mock.timers.enable({apis:['Date'],now});
  const {store,broker,x}=fixture(t),peer=store.placeholder('claude',x.cwd),pair=store.pair(peer.id,x.id);
  store.updatePeer(peer.id,{state:'offline',launchFailure:{code:'claude_creation_unverified',at:old,message:'旧版原文'}});
  const pending=()=>{
    broker.pairAnomalies.observe(pair,store.peer(peer.id));
    return broker.deliveryHealth.recordedForSource(pair.id,x.id,'pair_anomaly')
      .filter(n=>n.state==='pending'&&(n.kind?.endsWith(':launch_pending')||n.kind?.endsWith(':launch_failed')));
  };
  const launch=()=>(broker.status() as {problems:StatusProblem[]}).problems.find(row=>row.member_id===peer.id&&row.code==='launch_pending');
  assert.deepEqual(pending(),[]);assert.equal(launch()?.quiet,true);
  const task=store.accept(pair,x,'等待确认','task');
  const active=launch()!;
  assert.equal(active.quiet,false);
  assert.ok(active.zh.includes('nxbridge unpair --member '+peer.id));
  assert.match(active.zh,/解除配对.*双方还没发出的消息会取消.*消息记录都保留/);
  assert.match(active.en,/Only if the user asks.*to unpair.*both directions/);
  assert.doesNotMatch(active.zh+active.en,/nxbridge (room leave|open)/);
  t.mock.timers.tick(QUIET_MS-1);assert.deepEqual(pending(),[]);
  t.mock.timers.tick(1);
  const [notice]=pending();
  assert.equal(notice?.tier,3);
  assert.match(notice!.message,/launch unconfirmed.*Do not start another session or resend/);
  assert.doesNotMatch(notice!.message,/unpair/);
  assert.deepEqual(pending().map(row=>row.id),[notice!.id]);
  store.transition(task.id,'contextObserved');
  assert.deepEqual(pending(),[]);assert.equal(launch()?.quiet,true);
  store.updatePeer(peer.id,{launchFailure:undefined});
  assert.equal(launch(),undefined);
});
