import assert from 'node:assert/strict';
import test from 'node:test';
import {buildDoctorVerdict} from '../app/commands/doctor-verdict.js';
import {codexDeliveryHoldText} from '../broker/delivery/codex-delivery-hold-text.js';
import {detachedPermissionProblem,projectStatus,roomStatusLines} from '../broker/health/status-projection.js';
import {takeoverPermissionResult,takeoverPermissionStatus} from '../broker/recovery/takeover-permission-copy.js';
import {changeView} from '../broker/recovery/takeover-permission-state.js';
import type {TakeoverPermissionHold,TakeoverPermissionView} from '../hosts/takeover-permission.js';
import {modelStatus,modelToolResult} from '../integration/mcp/model-output.js';
import {formatGlobalStatus} from '../integration/mcp/presentation.js';
import {statusProblemLines} from '../integration/room-copy.js';
import {QUIET_MS} from '../shared/status-visibility.js';
import {permissionReplay} from './support/permission-replay.js';

const at=Date.parse('2026-12-16T10:00:00.987Z'),hour=3600000;
const member={member_id:'m',name:'小青',address:'green',host:'codex',state:'ready',enabled:true,owner:'nxbridge'} as const;
const room={id:'r',kind:'room',paused:false} as const;
const change:TakeoverPermissionView={change_id:'new',state:'pending',restore_available:true,first_seen_at:at,at:at+2000,
  changed_fields:[{field:'approval_policy',before:'never',after:'on-request'}]};
const hold:TakeoverPermissionHold={at,overlap:false,detached:false,changed_fields:[{field:'approvals_reviewer',before:'user',after:'auto_review'}]};
const code='permission_restore_unverified';
const hosting={phase:'background',held_unsent:2,delivery_hold:{code,since:at,...codexDeliveryHoldText(code)}};
const withText=(view:TakeoverPermissionView)=>({...view,status_text:takeoverPermissionStatus(view,member)});

test('信息行只显示一小时，配对与房间以及模型设置查询仍保留带时钟的完整选择',()=>{
  for(const available of [true,false]){
    const view=available?change:{...change,restore_available:false,restore_unavailable_reason:'policy_changed' as const};
    const target={...member,permission_change:withText(view)},members=[target];
    const before=projectStatus({members},at+hour-1);
    assert.doesNotMatch(before.status_bar.info!,/已持续|待你决定/);
    assert.match(before.status_bar.info!,available?/跟 AI 说一声/:/自己设置/);
    const status=projectStatus({members},at+hour);
    assert.deepEqual(status.status_bar,{});
    assert.doesNotMatch(status.problems[0]!.zh,/已持续/);
    const raw={room,members,...status,lines:roomStatusLines(room,'self',members,status.problems)};
    const saved=structuredClone(raw);
    const group=modelStatus(raw) as any,pair=modelStatus({paired:true,self:{id:'self'},partner:{...target,id:'m'},...status}) as any;
    const profile=modelToolResult('partner_profile',{member_id:'m',permission_change:target.permission_change}) as any;
    for(const choice of [group.members[0].permission_change,pair.partner.permission_change,profile.permission_change])
      assert.deepEqual(choice,{...view,at:'2026-12-16T10:00:02Z',first_seen_at:'2026-12-16T10:00:00Z'});
    for(const result of [pair,group]){
      assert.deepEqual(result.problems,[]);
      assert.doesNotMatch(JSON.stringify(result),/你在接手窗口/);
    }
    assert.deepEqual(raw,saved);
  }
});

test('排队按本次授权计时，重试保留失败原因，不再询问或重新静默',()=>{
  const queued={...change,state:'restore_pending' as const,at:at+hour};
  const show=(view:TakeoverPermissionView,now:number)=>projectStatus({members:[{...member,permission_change:withText(view)}]},now);
  assert.deepEqual(show(queued,queued.at+QUIET_MS-1).status_bar,{});
  assert.match(show(queued,queued.at+QUIET_MS).status_bar.info!,/已持续 5 分钟/);
  for(const state of ['restore_pending','restoring'] as const){
    const row=show({...queued,state,error_code:'policy_unverified',retrying:true},queued.at).problems[0]!;
    assert.equal(row.owner,'user');assert.equal(row.quiet,false);assert.equal(row.since,queued.at);
    assert.match(row.zh,/暂时没法核对.*(重新排队|正在重试)/);
    assert.doesNotMatch(row.zh,/跟 AI 说|要保留|nxbridge open/);
    assert.match(row.en,/No new answer needed/);
  }
  for(const error_code of ['policy_changed','restore_not_applied','future_code']){
    const row=show({...change,state:'failed',error_code},at+24*hour).problems[0]!;
    assert.match(row.zh,error_code==='restore_not_applied'?/再试一次改回/:/nxbridge open codex --member m/);
    assert.doesNotMatch(row.zh,/future_code/);
    assert.match(row.en,/change_id=new/);
  }
});

test('旧写入超过五分钟时优先展示原值，只给绑定窗口提示关窗，模型保留独立选择',()=>{
  const window={opened_at:new Date(2026,11,16,9,8).getTime(),origin:'WSL Ubuntu'};
  for(const overlap of [true,false]){
    const members=[{...member,hosting,permission_change:withText({...change,first_seen_at:at+QUIET_MS}),
      permission_hold:{...hold,overlap,window}}];
    const status=projectStatus({room,members},at+QUIET_MS);
    assert.equal(status.problems.length,1);
    const row=status.problems[0]!;
    assert.equal(row.owner,'user');assert.equal(row.since,at);
    assert.match(row.zh,/审批人.*user.*由你审批.*消息都还在.*原来的进程退出后.*自动继续/);
    assert.doesNotMatch(row.zh,/nxbridge open|消息暂缓|确认关闭/);
    if(overlap){
      assert.match(row.zh,/上一次的设置改动还没确认生效：审批人（原为 .+）。新开的窗口/);
      assert.match(row.zh,/新开的窗口/);assert.doesNotMatch(row.zh,/关掉|09:08|Ubuntu/);
      assert.doesNotMatch(row.en,/may close|09:08|Ubuntu/);
    }else{
      assert.match(row.zh,/^发给 小青（Codex）的设置改动还没确认生效：审批人（原为 `user`，由你审批）。原来的会话/);
      assert.match(row.zh,/设置顺序.*用完的话关掉你 09:08 打开的 小青 窗口（在 WSL Ubuntu），它退出后会自动重新核对/);
      assert.match(row.en,/User may close the "小青" window opened at 09:08 on WSL Ubuntu when done/);
    }
    const doctor=buildDoctorVerdict({geminiInUse:false,bridge:{problems:status.problems,peers:members}});
    assert.equal(doctor.ok,false);
    for(const line of [status.status_bar.user!,statusProblemLines(status.problems,members)[0]!,doctor.issues.find(i=>i.code==='member_problem')!.zh])
      assert.equal(line.split(member.name).length,overlap?2:3,'成员标识一次，绑定窗口识别信息至多一次');
    const shown=modelStatus({room,members,...status}) as any;
    assert.equal(shown.members[0].permission_change.change_id,'new');
    assert.equal(shown.members[0].hosting.delivery_hold.code,code);
    assert.match(shown.problems[0].en,/approvals_reviewer originally user.*old runtime exit/);
    assert.doesNotMatch(JSON.stringify(shown),/permission_hold|opened_at|权限改回结果|你在接手窗口/);
  }
});

test('同一个后台的另一个前台进程或后继接管都不能冒充原写入窗口',async t=>{
  const f=permissionReplay(t);
  await f.change();f.decide('restore');await f.submit();
  const state=f.saved()!,flight=state.inFlight!,{id}=f;
  const scope={domain:'linux' as const,machine:'a'.repeat(64),bootId:'b22c61c3-ffe2-4a07-822a-ba06836cb59d'};
  const native={pid:14,procStart:'原进程'},writer={...native,runtimeId:'r',scope,connection:'秘密连接'};
  flight.intent.writer=writer;f.store.setSetting(f.key,state);
  const startedAt=flight.intent.at-5000,lease={peerId:id,sessionId:flight.intent.before.sessionId,startedAt,
    endpoint:{runtimeId:writer.runtimeId},window:{scope,protocol:'gated',natives:[native]}};
  const read=(value:unknown)=>{f.store.setSetting('takeover:'+id,value);return f.hold()!;};
  assert.equal(read({...lease,sessionId:'另一个会话'}).window,undefined);
  assert.equal(read({...lease,window:{...lease.window,natives:[{...native,procStart:'新进程'}]}}).window,undefined);
  assert.equal(read({...lease,window:{...lease.window,scope:{...scope,machine:'b'.repeat(64)}}}).window,undefined);
  const matched=read(lease);
  assert.equal(matched.window?.opened_at,startedAt);
  assert.doesNotMatch(JSON.stringify(matched),/秘密连接|原进程|aaaaaa/);
  flight.crossed=true;f.store.setSetting(f.key,state);
  assert.equal(f.hold()!.window,undefined);
});

test('已结算的选择与独立旧写入并存时，暂缓原因不能越过五分钟静默期',()=>{
  for(const state of ['kept','restored','superseded'] as const){
    const members=[{...member,hosting,permission_change:withText({...change,state}),permission_hold:{...hold,detached:true,at:at+hour}}];
    const before=projectStatus({members},at+hour+QUIET_MS-1);
    assert.deepEqual(before.status_bar,{});assert.equal(before.problems.length,0);
    const after=projectStatus({members},at+hour+QUIET_MS);
    assert.equal(after.problems.length,1);assert.match(after.status_bar.user!,/设置顺序/);
    assert.doesNotMatch(JSON.stringify(after.problems),/Delivery held|消息暂缓/);
  }
});

test('协议未核验时区分尚未写入和已提交的设置，两种情况都不提示重试',()=>{
  const error_code='permission_order_unsupported' as const,failed={...change,state:'failed' as const,error_code,restore_available:false};
  const row=projectStatus({members:[{...member,permission_change:failed}]},at).problems[0]!;
  assert.match(row.zh,/生效顺序.*没有提交改动.*核对权限/);
  assert.match(row.en,/Restore not attempted.*No retry/);
  assert.doesNotMatch(row.zh,/再试|仍按/);
  for(const overlap of [true,false]){
    const members=[{...member,hosting,permission_hold:{...hold,overlap,order_unavailable:error_code}}];
    assert.deepEqual(projectStatus({members},at+QUIET_MS-1).status_bar,{});
    const problem=projectStatus({members},at+QUIET_MS).problems[0]!;
    assert.match(problem.zh,/原为 .*消息都还在.*生效顺序.*不要重复提交.*原来的进程退出/);
    assert.doesNotMatch(problem.zh,/没有提交改动|再试|nxbridge open/);
    assert.match(problem.en,/Do not resubmit.*old runtime exit/);
  }
});

test('原生拒绝只展示安全的错误分类，未知错误内容不进入状态或通知',t=>{
  const f=permissionReplay(t);
  const choice={id:'choice',state:'failed' as const,error:'native_error',original:f.current(),final:f.update('B')};
  for(const [nativeCode,summary,model] of [
    ['-32600','设置请求无效，错误码 -32600',/Codex rejected the settings request/],
    ['-32601','不支持这项设置操作，错误码 -32601',/Codex does not support/],
    ['-32602','设置参数无效，错误码 -32602',/Codex rejected the settings parameters/],
    ['-32603','内部错误，错误码 -32603',/Codex internal error/],
    ['-32001','未接受这次设置请求',/Codex rejected/],
    ['/private/path\nBearer secret','未接受这次设置请求',/Codex rejected/],
  ] as const){
    const view=changeView({...choice,nativeCode});
    assert.equal(view.native_code,nativeCode.startsWith('-')?nativeCode:undefined);
    const row=projectStatus({members:[{...member,permission_change:view}]},at).problems[0]!;
    const notice=takeoverPermissionResult(view,member);
    assert.ok(row.zh.includes('没能改回原设置（Codex 返回了错误：'+summary+'）'));
    assert.match(row.en,model);assert.match(notice!,model);
    assert.doesNotMatch(JSON.stringify({row,notice,view}),/private|Bearer|secret|仍按|再试/);
  }
});

test('离房的未决写入只在全局达到五分钟后提示一次，禁用成员也不能掩盖它',()=>{
  const peer={id:member.member_id,name:member.name,host:member.host},detached={...hold,detached:true};
  const before=detachedPermissionProblem(peer,detached,at+QUIET_MS-1)!;
  assert.equal(before.quiet,true);
  assert.doesNotMatch(formatGlobalStatus({peers:[peer],problems:[before]}),/已经不在房间里/);
  const row=detachedPermissionProblem(peer,detached,at+QUIET_MS)!;
  assert.equal(row.owner,'user');assert.equal(row.member_id,peer.id);
  assert.match(row.zh,/^小青（Codex）已经不在房间里，设置改动还没确认生效：审批人.*消息都还在.*自动继续/);
  const global=formatGlobalStatus({peers:[peer],problems:[row]});
  assert.equal(global.split(member.name).length,2);
  const off=projectStatus({members:[{...member,enabled:false,permission_hold:detached}]},at+QUIET_MS);
  assert.deepEqual(off.problems.map(row=>row.code),['disabled','detached_permission_hold']);
  assert.match(off.problems[1]!.zh,/设置顺序/);assert.match(off.status_bar.user!,/另有 1 项/);
});

test('没有对应权限问题时保留独立的投递暂缓原因',()=>{
  const projected=projectStatus({members:[{...member,hosting}]},at+QUIET_MS);
  assert.match(projected.status_bar.info!,/消息暂缓.*权限改回结果/);
});
