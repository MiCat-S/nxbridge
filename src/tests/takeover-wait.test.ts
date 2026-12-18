import assert from 'node:assert/strict';
import test from 'node:test';
import {buildDoctorVerdict} from '../app/commands/doctor-verdict.js';
import {detachedTakeoverProblem,projectStatus,roomStatusLines,type TakeoverWait} from '../broker/health/status-projection.js';
import {takeoverAcquisitionError,takeoverCommandDomain,takeoverWindowIdentity} from '../broker/health/takeover-wait.js';
import type {Takeover} from '../broker/recovery/takeover.js';
import {modelStatus} from '../integration/mcp/model-output.js';
import {formatGlobalStatus,formatStatus} from '../integration/mcp/presentation.js';
import {QUIET_MS} from '../shared/status-visibility.js';

const since=1800000000000,room={id:'r',kind:'room',paused:false} as const;
const member={member_id:'m',name:'小青',address:'green',host:'codex',state:'offline',stateSince:since-3600000,
  enabled:true,owner:'nxbridge',takeoverCommand:'nxbridge open codex --member m'} as const;
const wait:TakeoverWait={reason:'distro',domain:'WSL Ubuntu',since,token:'13eb8cc5-24b8-45d0-8326-e356feaaa95f'};
const command='nxbridge confirm-closed --member m --lease '+wait.token;

test('接管未核验前五分钟静默，与同源离线、暂缓和恢复只显示一行',()=>{
  const code='takeover_unverified',members=[{...member,takeover_wait:wait,recovery:{state:'blocked',precondition:code,since:member.stateSince},
    hosting:{phase:'foreground',held_unsent:1,delivery_hold:{code,since:member.stateSince,status:'旧暂缓文案'}}}];
  const project=(elapsed:number)=>projectStatus({room,members},since+elapsed);
  const quiet=project(QUIET_MS-1);
  assert.deepEqual(quiet.status_bar,{});assert.equal(quiet.problems.length,1);
  assert.equal(buildDoctorVerdict({geminiInUse:false,bridge:quiet}).ok,true);
  assert.doesNotMatch(JSON.stringify(modelStatus({room,members,...quiet})),/confirm-closed|13eb8cc5|旧暂缓文案|nxbridge open/);
  const shown=project(QUIET_MS),row=shown.problems[0]!;
  assert.equal(shown.problems.length,1);assert.equal(row.owner,'user');assert.equal(row.since,since);
  assert.equal(shown.status_bar.user,row.zh);assert.equal(buildDoctorVerdict({geminiInUse:false,bridge:shown}).ok,false);
  assert.match(row.zh,/小青（Codex）.*另一个 WSL 发行版.*不会重发.*WSL Ubuntu 上运行/);
  assert.ok(row.zh.includes(command));assert.ok(row.en.includes(command));assert.match(row.en,/user confirms.*AI may run it for the user/);
  assert.match(row.zh,/只有确认窗口已经关掉时再运行.*上运行 nxbridge confirm-closed/);
  const raw={room,members,...shown,lines:roomStatusLines(room,'self',members,shown.problems)};
  const global=formatGlobalStatus({rooms:[{...room,members:[member],...shown}],peers:[{...members[0],id:'m'}]});
  assert.ok(global.includes(command));assert.ok(formatStatus(raw).includes(command));
  const pair=modelStatus({paired:true,self:{id:'self'},partner:{...members[0],id:'m',backgroundMode:'child'},...shown});
  for(const output of [formatStatus(raw),global,JSON.stringify(modelStatus(raw)),JSON.stringify(pair)])
    assert.doesNotMatch(output,/takeover_wait":|旧暂缓文案|nxbridge open/);
});

test('缺少窗口身份时不建议关窗，等待多久都不能凭时钟自行提供确认命令',()=>{
  for(const [reason,copy] of [['missing',/退出记录/],['opaque',/包装脚本/],['cross-machine',/另一台机器/],
    ['distro',/另一个 WSL 发行版/],['legacy',/旧版 nxbridge/],['stopping',/不重复停止.*回报已停下或进程退出/],
    ['settleFailed',/交还后台.*自动重试/]] as const){
    const members=[{...member,host:reason==='stopping'?'claude' as const:member.host,takeover_wait:{since,reason,domain:'Windows'}}];
    const {problems,status_bar}=projectStatus({members},since+24*3600000);
    assert.equal(problems.length,1);assert.match(status_bar.user!,copy);
    assert.match(status_bar.user!,/消息都还在.*不会重发/);
    assert.doesNotMatch(JSON.stringify(problems),/confirm-closed|用完的话关掉|User may close|nxbridge (open|status|doctor)/);
  }
});

test('已登记的开窗时间与原域只用于识别窗口，保留等待原因和确认命令所在系统',()=>{
  const startedAt=new Date(2026,11,16,7,5).getTime(),entry={pid:123,procStart:'原进程'};
  const local={domain:'wsl2',machine:'a'.repeat(64),distro:'Ubuntu',bootId:'cbf799da-55e3-4106-abbc-83f9be835e90'} as const;
  const lease={startedAt,window:{protocol:'gated' as const,entry,natives:[],scope:local}};
  const identity=takeoverWindowIdentity(lease,local);
  assert.deepEqual(identity,{opened_at:startedAt});
  for(const input of [{startedAt},{...lease,startedAt:NaN},{...lease,adopted:{}},
    {...lease,window:{...lease.window,entry:undefined}},{...lease,window:{...lease.window,notStarted:true as const}}])
    assert.equal(takeoverWindowIdentity(input,local),undefined);
  const remote=takeoverWindowIdentity(lease,{...local,distro:'Debian'});
  const foreign=takeoverWindowIdentity(lease,{...local,machine:'b'.repeat(64)});
  const invalid=takeoverWindowIdentity({...lease,window:{...lease.window,scope:{...local,distro:'unsafe\n--token /secret'}}},local);
  assert.deepEqual(invalid,{opened_at:startedAt,origin:'WSL'});
  for(const [reason,window,match] of [['missing',identity,/退出记录.*07:05 打开的 小青 窗口，/],
    ['distro',remote,/另一个 WSL 发行版.*07:05 打开的 小青 窗口（在 WSL Ubuntu）/],
    ['cross-machine',foreign,/另一台机器.*07:05 打开的 小青 窗口（在 另一台 WSL Ubuntu 机器）/]] as const){
    const takeover_wait={...wait,reason,window,domain:'Windows'};
    const {problems:[row]}=projectStatus({members:[{...member,takeover_wait}]},since+QUIET_MS);
    assert.match(row!.zh,match);assert.match(row!.zh,/用完的话关掉你 .*退出后会自动重新核对.*Windows 上运行/);
    assert.match(row!.en,/User may close the "小青" window opened at 07:05.*when done. Rechecks on exit.*confirm-closed.* on Windows/);
    assert.doesNotMatch(JSON.stringify(row),/确认已退出|已经恢复|原进程|aaaaaa|cbf799da/);
  }
});

test('接管等待和未决写入同时存在时，只展示已到时限的一行，旧写入优先',()=>{
  const permission_hold={at:since+1,overlap:true,detached:true,changed_fields:[{field:'approval_policy' as const,before:'never',after:'on-request'}]};
  const members=[{...member,permission_hold,takeover_wait:{...wait,token:undefined}}];
  const before=projectStatus({members},since+QUIET_MS),after=projectStatus({members},since+QUIET_MS+1);
  assert.equal(before.problems.length,1);assert.match(before.status_bar.user!,/接管窗口/);
  assert.equal(after.problems.length,1);assert.match(after.status_bar.user!,/原为.*never.*原来的进程退出/);
});

test('本人已确认关窗后保留原时钟，解释接续条件，不重复提示关窗或运行命令',()=>{
  const window={opened_at:new Date(2026,11,16,7,5).getTime(),origin:'WSL Debian'};
  for(const [readiness,copy] of [['active',/仍有活动/],['unreadable',/暂时读不到/],['observing',/连续观察 2 分钟/],
    ['blocked',/身份或未决操作/],[undefined,/核实原会话能否接续/]] as const){
    const takeover_wait={...wait,reason:'asserted' as const,window,readiness};
    const members=[{...member,takeover_wait}];
    assert.deepEqual(projectStatus({members},since+QUIET_MS-1).status_bar,{});
    const {problems,status_bar}=projectStatus({members},since+QUIET_MS),row=problems[0]!;
    assert.equal(problems.length,1);assert.equal(row.since,since);assert.equal(status_bar.user,row.zh);
    assert.match(row.zh,/已收到你的关窗确认.*07:05 打开的 小青 窗口（在 WSL Debian）.*小青（Codex）/);
    assert.match(row.zh,copy);assert.match(row.zh,/可以安全接续（.+），所以先不启动，会话和消息都还在，不会重发.*自动定期重新核对.*核实后自动继续.*不用再操作/);
    assert.match(row.en,/user reported.*without replay.*automatically after verification.*No further user action/);
    assert.doesNotMatch(JSON.stringify(row),/13eb8cc5|nxbridge (confirm-closed|open|status|doctor)|关掉|已恢复|User may close/);
  }
});

test('包装器无法补齐退出证据时，已签发的确认步骤立即显示，不被上次权限失败盖住',()=>{
  const takeover_wait={...wait,reason:'opaque' as const};
  const previous={change_id:'older',state:'failed' as const,error_code:'policy_changed',restore_available:false,changed_fields:[]};
  const {problems,status_bar}=projectStatus({members:[{...member,takeover_wait,permission_change:previous}]},since);
  assert.equal(problems.length,1);assert.ok(status_bar.user?.includes(command));
  assert.equal(problems[0]?.quiet,false);
});

test('外部窗口重新登记时立即保留一行，优先于旧权限失败，只暂停自己的发送',()=>{
  const takeover_wait={...wait,reason:'foreign' as const,token:undefined};
  const code='takeover_unverified',members=[{...member,takeover_wait,recovery:{state:'blocked',precondition:code,since},
    hosting:{phase:'foreground',held_unsent:1,delivery_hold:{code,since,status:'重复暂缓'}},
    permission_change:{change_id:'older',state:'failed' as const,error_code:'policy_changed',restore_available:false,changed_fields:[]}}];
  for(const now of [since,since+24*3600000]){
    const {problems,status_bar}=projectStatus({members},now),row=problems[0]!;
    assert.equal(problems.length,1);assert.equal(status_bar.user,row.zh);assert.equal(row.quiet,false);
    assert.match(row.zh,/小青（Codex）.*又在原来的窗口里打开了.*已停下后台这边.*避免两边同时写.*关掉那个窗口后会自动接着处理/);
    assert.match(row.en,/external window registered.*paused its own sends.*without replay.*Close that window/);
    assert.doesNotMatch(JSON.stringify(row),/13eb8cc5|nxbridge (confirm-closed|open|status|doctor)|无需你操作|重复暂缓|改回|结束进程/);
  }
  const detached=detachedTakeoverProblem({...member,id:member.member_id},takeover_wait,since,true);
  assert.equal(detached.quiet,false);assert.match(detached.zh,/之前离开过房间.*又在原来的窗口里打开了/);
});

test('外窗确认区分原窗、后来窗口和失效的原成员授权',()=>{
  const window={opened_at:new Date(2026,11,16,7,5).getTime()};
  const row=(data:Partial<TakeoverWait>)=>projectStatus({members:[{...member,takeover_wait:{...wait,window,reason:'foreign',...data}}]},since+QUIET_MS).problems[0]!;
  assert.match(row({includeOriginal:true}).zh,/如果你 07:05 打开的 小青 窗口和后来又打开的窗口都已经关了.*上运行 nxbridge confirm-closed.*2 分钟/);
  assert.match(row({}).zh,/关掉那个窗口后会自动接着处理.*如果后来打开的那个窗口已经关了/);
  assert.match(row({foreignCount:2}).zh,/关掉这些窗口.*后来打开的窗口都已经关了/);
  assert.match(row({}).en,/user confirms.*run nxbridge confirm-closed.*AI may run it for the user/);
  const revoked=row({reason:'asserted',readiness:'revoked'});
  assert.match(revoked.zh,/确认已经失效.*独立核实/);
  assert.doesNotMatch(revoked.zh,/自动继续|confirm-closed/);
  assert.match(row({reason:'asserted',readiness:'window'}).zh,/关掉原来的窗口/);
  const paused=row({reason:'asserted',readiness:'paused',cause:'space',failures:3});
  assert.match(paused.zh,/小青（Codex）已暂停，恢复后会接着核对/);
  assert.doesNotMatch(paused.zh,/不用再操作|磁盘空间/);
  assert.match(row({reason:'asserted',readiness:'observing',cause:'space',failures:3}).zh,/磁盘空间不足.*已自动重试 3 次/);
});

test('交还后台至少失败三次且等待满五分钟才按核实的原因提示，始终自动重试',()=>{
  const show=(elapsed:number,failures:number,cause:TakeoverWait['cause'])=>{
    const takeover_wait={...wait,reason:'settleFailed' as const,failures,cause};
    return projectStatus({members:[{...member,takeover_wait}]},since+elapsed);
  };
  const early=show(QUIET_MS-1,5,'access'),few=show(24*3600000,2,'access');
  assert.deepEqual(early.status_bar,{});assert.match(few.status_bar.user!,/会话记录暂时无法读取或核对不上.*自动重试/);
  assert.doesNotMatch(JSON.stringify([early.problems,few.problems]),/访问权限|access|nxbridge doctor/i);
  for(const [cause,copy] of [['access',/恢复你对这个目录的读写权限/],['space',/磁盘空间不足.*腾出/],
    ['mismatch',/交还记录和实际会话对不上.*nxbridge 自己的问题.*不用改任何文件/],['unknown',/未查明原因.*会继续自动重试/]] as const){
    const {status_bar,problems}=show(QUIET_MS,3,cause),row=problems[0]!;
    assert.equal(problems.length,1);assert.equal(status_bar.user,row.zh);assert.match(row.zh,copy);
    assert.match(row.zh,/原会话交还后台：.+。已自动重试 3 次，消息都还在，不会重发。/);
    const step=cause==='access'||cause==='space';
    assert.match(row.zh,step?/不会重发。请.+，之后会自动接着处理。$/:/不会重发。会继续自动重试。$/);
    assert.doesNotMatch(row.zh,/nxbridge (confirm-closed|doctor|open|status)|13eb8cc5|[/\\]/);
    assert.match(row.en,/without replay.*Retrying automatically/);
    assert.match(row.en,step?/User step: .*Run nxbridge doctor if unclear/:/Run nxbridge doctor/);
    if(cause!=='access')assert.doesNotMatch(row.zh,/访问权限|无权访问/);
  }
});

test('权限恢复失败或正在重试时优先展示这一行，普通信息则让位给已过静默期的接管等待',()=>{
  const projection=(state:'failed'|'restoring'|'pending')=>projectStatus({members:[{...member,takeover_wait:wait,
    permission_change:{change_id:'choice',state,retrying:state==='restoring'||undefined,restore_available:true,
      error_code:state==='pending'?undefined:'policy_unverified',at:since,changed_fields:[]}}]},since+QUIET_MS);
  for(const state of ['failed','restoring'] as const){
    const status=projection(state);
    assert.equal(status.problems.length,1);assert.match(status.status_bar.user!,/暂时没法核对/);
    assert.match(status.problems[0]!.en,/change_id=choice/);
    assert.doesNotMatch(status.status_bar.user!,/confirm-closed/);
  }
  assert.ok(projection('pending').status_bar.user!.includes(command));
});

test('旧库已重入时沿用原显示时钟，离房和重入都不能从状态取得旧确认命令',()=>{
  const peer={...member,id:member.member_id,departed:true};
  const show=(ms:number)=>formatGlobalStatus({peers:[peer],problems:[detachedTakeoverProblem(peer,wait,since+ms,true)]});
  assert.doesNotMatch(show(QUIET_MS-1),/之前离开过房间|confirm-closed/);
  const text=show(QUIET_MS);
  assert.match(text,/小青（Codex）之前离开过房间，没能确认.*另一个 WSL 发行版/);
  assert.equal(text.split(member.name).length,2);
  const foreign=detachedTakeoverProblem(peer,{...wait,reason:'foreign'},since);
  assert.match(foreign.zh,/已经不在房间里.*关掉那个窗口.*重新核对/);
  const confirmed=detachedTakeoverProblem(peer,{...wait,reason:'asserted',readiness:'observing'},since+QUIET_MS,true);
  assert.match(confirmed.zh,/原来的确认已经失效/);
  assert.doesNotMatch(text+JSON.stringify([foreign,confirmed]),/confirm-closed|13eb8cc5|自动接着处理|自动继续|continues automatically/);
});

test('重入被拒绝时只给本人本次确认命令，核对中只说明进度',()=>{
  const peer={...member,id:member.member_id};
  const lease:Takeover={id:'原租约',kind:'remote',peerId:peer.id,pairId:'旧配对',sessionId:'原会话',
    startedAt:new Date(2026,11,16,7,5).getTime(),foreground:{pid:303,procStart:'原进程'}};
  const offer=takeoverAcquisitionError(peer,lease,{token:wait.token,notify:true});
  assert.equal(offer.message,offer.user_text);
  assert.match(offer.user_text,/07:05 打开的 小青 窗口.*不能重新加入、配对或切换会话.*上运行 nxbridge confirm-closed.*2 分钟.*可.*重试.*通知/);
  assert.match(offer.model_message,/opened at 07:05.*AI may run it for the user.*same request/);
  for(const text of [offer.user_text,offer.model_message]){
    assert.equal(text.split(command).length,2);
    assert.ok(text.includes(takeoverCommandDomain()));
    assert.doesNotMatch(text,/原租约|旧配对|原进程|自动恢复|自动加入/);
  }
  const both=takeoverAcquisitionError(peer,{...lease,assertedAt:since,resumeRevoked:true,
    foreign:[{pid:401,procStart:'后来的进程'}]},{token:wait.token});
  assert.match(both.user_text,/07:05.*和后来打开的 1 个窗口.*这些窗口都已经关了/);
  assert.doesNotMatch(both.user_text,/通知/);
  const observing=takeoverAcquisitionError(peer,lease,{observing:true,token:wait.token});
  assert.match(observing.message,/已收到关窗确认.*2 分钟.*请勿重复确认/);
  assert.doesNotMatch(JSON.stringify(observing),/confirm-closed|13eb8cc5|自动恢复|自动加入/);
});
