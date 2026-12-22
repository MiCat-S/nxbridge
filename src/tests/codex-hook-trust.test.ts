import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { mkdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { CodexHookTrust, hookTrustFromList, hookTrustMessage, hookTrustReader, nativeHookErrorShape, nativeHookFailure, readCodexHookTrust } from '../hosts/codex/codex-hook-trust.js';
import {acquireHostControl} from '../hosts/host-control.js';
import { configHookTrustMessage } from '../hosts/codex/codex-hook-text.js';
import {DEFAULT_CONFIG} from '../config/defaults.js';
import { codexInitializeResult } from './support/registration.js';
import { fixture,seedPairIssues } from './support/broker-fixture.js';
import { temporary, temporaryAlias } from './support/temporary.js';
import { MOD_REVISION } from '../mod-revision.js';
import { sameDirectory } from '../shared/files.js';

const approval='plugin contents changed; hook approval required';

test('维护初筛复用同一项目的同步读取，授权前和异步返回后独立核对',async t=>{
  const home=temporary(t),trust=new CodexHookTrust(async()=>'trusted');
  const first=path.join(home,'first'),second=path.join(home,'second');
  for(const dir of [first,second]){
    mkdirSync(dir);
    assert.equal(await trust.check(home,dir),'trusted');
  }
  assert.equal(trust.screenMaintenance(home,first).trust,'trusted');
  writeFileSync(path.join(first,'config.toml'),'# 项目配置已变更');
  assert.equal(trust.screenMaintenance(home,second).trust,'trusted');
  assert.equal(trust.snapshot(home,first).trust,'unknown');
  assert.equal(trust.screenMaintenance(home,first).trust,'unknown','初筛不能恢复已撤销的信任');
  writeFileSync(path.join(second,'config.toml'),'# 另一个项目已变更');
  await Promise.resolve();
  assert.equal(trust.screenMaintenance(home,second).trust,'unknown');
});
const nativeHook=(trustStatus:string)=>({pluginId:'nxbridge@nxbridge-local',enabled:true,trustStatus,currentHash:'sha256:current/sha256:script'});

test('原生失败只从有限错误条目提取已知词、系统错误和退出码，额外线索不改判分类',()=>{
  const error=(text:string)=>({kind:'error',text});
  const entries=[{kind:'stdout',text:'spawn ENOENT exited with code 1'},null,error('invalid JSON: 用户原文 token=abc EFAKE'),error('json decode EPIPE C:\\private\\file')];
  assert.equal(nativeHookFailure(entries).cause,'unknown');
  assert.deepEqual(nativeHookErrorShape(entries),{sampledErrors:2,keywords:['decode','invalid','json'],errno:'EPIPE'});
  const execution=[...entries,error('exited with status: 127')];
  assert.equal(nativeHookFailure(execution).cause,'execution_failed');
  assert.equal(nativeHookErrorShape(execution).exitStatus,127);
  for(const value of ['256','123456','42secret','-1','3.14','12/private'])assert.equal(nativeHookErrorShape([error('exit code '+value)]).exitStatus,undefined);
  const long=' '.repeat(1012)+'exit code 12345 ENOENT';
  assert.deepEqual(nativeHookErrorShape([...Array(16).fill(error(long)),error('spawn EACCES')]),{sampledErrors:16,keywords:[]});
  assert.deepEqual(nativeHookErrorShape(undefined),{sampledErrors:0,keywords:[]});
});

test('当前磁盘信任按原生校验区分缺失、内容变更和已信任；未知结果不推断需要重启',()=>{
  for(const trust of ['untrusted','modified'])assert.equal(hookTrustFromList([nativeHook('trusted'),nativeHook(trust)]),'required');
  assert.equal(hookTrustFromList([nativeHook('trusted'),nativeHook('managed')]),'trusted');
  for(const hooks of [[],[nativeHook('unknown')],[{...nativeHook('trusted'),enabled:false}],[{...nativeHook('untrusted'),pluginId:'other@market'}]])assert.equal(hookTrustFromList(hooks),'unknown');
});

test('新控制进程只读取目标配置与 hooks 清单，不写入信任或创建工作线程',async t=>{
  const home=temporary(t),configHome=temporary(t),script=path.join(home,'hook-control.mjs'),calls=path.join(home,'calls.jsonl'),file=path.join(configHome,'config.toml'),before='[hooks.state]\n';
  writeFileSync(file,before,'utf8');
  writeFileSync(script,`import{createInterface}from'node:readline';import{appendFileSync}from'node:fs';createInterface({input:process.stdin}).on('line',line=>{const m=JSON.parse(line);appendFileSync(${JSON.stringify(calls)},JSON.stringify({method:m.method,params:m.params,configHome:process.env.CODEX_HOME,cwd:process.cwd()})+'\\n');if(m.id)console.log(JSON.stringify({id:m.id,result:m.method==='initialize'?${JSON.stringify(codexInitializeResult)}:m.method==='hooks/list'?{data:[{hooks:[${JSON.stringify(nativeHook('trusted'))}]}]}:{}}));});`,'utf8');
  assert.equal(await readCodexHookTrust({...DEFAULT_CONFIG,codexBinary:script},home,configHome,home),'trusted');
  const methods=readFileSync(calls,'utf8').trim().split('\n').map(line=>JSON.parse(line));
  assert.deepEqual(methods.map(row=>row.method),['initialize','initialized','hooks/list']);
  assert.deepEqual(methods[0].params.clientInfo,{name:'codex-backend',title:null,version:''});
  assert.ok(methods.every(row=>path.resolve(row.configHome)===path.resolve(configHome)));
  assert.ok(methods.every(row=>sameDirectory(row.cwd,home)));
  assert.deepEqual(methods.at(-1).params,{cwds:[home]});assert.equal(readFileSync(file,'utf8'),before);
});

test('八个同环境项目共用一次清单，乱序结果按项目匹配，漏项和重复项独立保留未知',async t=>{
  const home=temporary(t),configHome=temporary(t),script=path.join(home,'list.mjs'),calls=path.join(home,'calls');
  const projects=Array.from({length:8},(_,i)=>path.join(home,'project-'+i));
  for(const project of projects)mkdirSync(project);
  writeFileSync(script,`import{createInterface}from'node:readline';import{appendFileSync}from'node:fs';
    createInterface({input:process.stdin}).on('line',line=>{
      const m=JSON.parse(line);
      if(!m.id)return;
      let result=${JSON.stringify(codexInitializeResult)};
      if(m.method==='hooks/list'){
        appendFileSync(${JSON.stringify(calls)},JSON.stringify(m.params.cwds));
        const data=m.params.cwds.slice(0,-1).map((cwd,i)=>({cwd,hooks:[{pluginId:'nxbridge@nxbridge-local',trustStatus:i%2?'modified':'trusted'}]}));
        if(process.platform==='win32')data[0].cwd=data[0].cwd.toUpperCase().replaceAll('\\\\','/');
        result={data:[...data.reverse(),data[0]]};
      }
      console.log(JSON.stringify({id:m.id,result}));
    });`,'utf8');
  const controller=new AbortController(),read=hookTrustReader({...DEFAULT_CONFIG,codexBinary:script},home,()=>controller.signal);
  assert.deepEqual(await Promise.all(projects.map(cwd=>read(configHome,cwd))),['trusted','required','trusted','required','trusted','required','unknown','unknown']);
  assert.deepEqual(JSON.parse(readFileSync(calls,'utf8')),projects);
});

test('取消排队中的信任检查不越过原控制租约，退出后后续请求可继续',async()=>{
  const command=process.execPath,release=await acquireHostControl(command),controller=new AbortController();
  const pending=acquireHostControl(command,performance.now()+15000,controller.signal);
  let entered=false;
  const next=acquireHostControl(command).then(unlock=>{entered=true;unlock();});
  try{
    controller.abort();await assert.rejects(pending,{name:'AbortError'});
    assert.equal(entered,false);
  }finally{release();await next;}
  assert.ok(entered);
});

test('十小时项目轮换后只保留近期的闲置信任检查，活动窗口、在途检查和近期访问仍有效',async t=>{
  t.mock.timers.enable({apis:['Date'],now:1000000});
  const home=temporary(t),project=(index:number)=>path.join(home,'cwd-'+index);
  for(let i=0;i<135;i++)mkdirSync(project(i));
  let finish!:(result:'trusted')=>void;
  const gate=new Promise<'trusted'>(resolve=>{finish=resolve;});
  const trust=new CodexHookTrust(async(_home,cwd)=>cwd===project(0)?gate:cwd===project(1)?'required':'trusted');
  const pending=trust.check(home,project(0));
  for(let i=1;i<135;i++){
    await trust.check(home,project(i));
    t.mock.timers.tick(300000);
  }
  assert.equal(trust.current(home,project(2)),'trusted');
  trust.prune([{configHome:home,cwd:project(1)}]);
  assert.equal((trust as unknown as {checks:Map<string,unknown>}).checks.size,130);
  assert.equal(trust.check(home,project(0)),pending);
  assert.equal(trust.current(home,project(1)),'required');
  assert.equal(trust.current(home,project(2)),'trusted');
  assert.equal(trust.current(home,project(3)),'unknown');
  assert.equal(trust.current(home,project(134)),'trusted');
  finish('trusted');assert.equal(await pending,'trusted');
});

test('并发故障共用一次磁盘检查，人工信任或一分钟到期后刷新；检查中变化不采用旧结果',async t=>{
  t.mock.timers.enable({apis:['Date'],now:1000000});
  const home=temporary(t),file=path.join(home,'config.toml');writeFileSync(file,'before','utf8');
  let reads=0,release!:(value:'trusted'|'required')=>void;
  const checks=new CodexHookTrust(async()=>{reads++;return new Promise(resolve=>{release=resolve;});});
  const first=Array.from({length:20},()=>checks.check(home,home));await Promise.resolve();assert.equal(reads,1);
  assert.equal(checks.current(home,home),'unknown');
  writeFileSync(file,'user trusted the new hashes','utf8');assert.equal(checks.check(home,home),first[0]);release('required');
  assert.deepEqual(await Promise.all(first),Array(20).fill('unknown'));
  const trusted=checks.check(home,home);await Promise.resolve();assert.equal(reads,2);release('trusted');assert.equal(await trusted,'trusted');
  assert.equal(checks.current(home,home),'trusted');assert.equal(await checks.check(home,home),'trusted');assert.equal(reads,2);
  t.mock.timers.tick(60000);assert.equal(checks.current(home,home),'trusted');
  const expired=checks.check(home,home);await Promise.resolve();assert.equal(reads,3);assert.equal(checks.current(home,home),'unknown');release('required');assert.equal(await expired,'required');
  t.mock.timers.tick(60000);
  const pending=checks.check(home,home);await Promise.resolve();
  assert.equal(checks.current(home,home),'required');
  writeFileSync(file,'different','utf8');assert.equal(checks.current(home,home),'unknown');
  release('trusted');assert.equal(await pending,'unknown');
});

test('同一配置连续两次复查期间保留原信任提醒，批准后才撤销',async t=>{
  t.mock.timers.enable({apis:['Date'],now:Date.now()});
  const f=fixture(t),pair=f.store.pair(f.c.id,f.x.id),home=temporary(t);
  f.store.saveEndpoint({...f.store.endpoint(f.x.id)!,configHome:home});
  f.store.updatePeer(f.x.id,{cwd:home});
  const broker=f.broker as any,checks=broker.hookTrust as CodexHookTrust;
  let result:'required'|'trusted'='required',calls=0;
  t.mock.method(broker.hookTrust,'read',async()=>{calls++;return result;});
  const refresh=()=>broker.runtimeHealth.refreshNoticeConditions(pair,'periodic_pump');
  const events=()=>f.store.events(0,1000).filter(event=>event.type==='health.pair.alert'||event.type==='health.pair.cancel').map(event=>event.type);
  await checks.check(home,home);refresh();
  assert.deepEqual(events(),['health.pair.alert']);
  for(let round=0;round<2;round++){
    t.mock.timers.tick(60000);
    const pending=checks.check(home,home);refresh();
    assert.equal(checks.check(home,home),pending);
    await pending;refresh();
    assert.deepEqual(events(),['health.pair.alert']);
  }
  assert.equal(calls,3);
  result='trusted';t.mock.timers.tick(60000);
  await checks.check(home,home);refresh();
  assert.deepEqual(events(),['health.pair.alert','health.pair.cancel']);
});

test('维护检查即使元数据不变也每十五分钟重新确认原生信任',async t=>{
  t.mock.timers.enable({apis:['Date'],now:1000000});
  const home=temporary(t),file=path.join(home,'config.toml');writeFileSync(file,'原配置','utf8');let reads=0;
  const trust=new CodexHookTrust(async()=>{reads++;return'trusted';});
  await trust.check(home,home,{refreshExpired:false});
  for(let index=0;index<4;index++){t.mock.timers.tick(60000);assert.equal(await trust.check(home,home,{refreshExpired:false}),'trusted');}
  assert.equal(reads,1);t.mock.timers.tick(11*60000);await trust.check(home,home,{refreshExpired:false});assert.equal(reads,2);
  writeFileSync(file,'更新后的配置','utf8');await trust.check(home,home,{refreshExpired:false});assert.equal(reads,3);
});

test('未知信任逐次退避到十五分钟，配置变化立即探测并从一分钟重新起算',async t=>{
  t.mock.timers.enable({apis:['Date'],now:1000000});
  const home=temporary(t);let reads=0;
  const trust=new CodexHookTrust(async()=>{reads++;return'unknown';});
  const check=()=>trust.check(home,home,{refreshExpired:false});
  await check();
  for(const minutes of [1,2,4,8,15,15]){
    const before=reads;
    t.mock.timers.tick(minutes*60000-1);await check();assert.equal(reads,before);
    t.mock.timers.tick(1);await check();assert.equal(reads,before+1);
  }
  writeFileSync(path.join(home,'config.toml'),'更新','utf8');
  await check();assert.equal(reads,8);
  t.mock.timers.tick(60000);await check();assert.equal(reads,9);
});

test('Windows 同项目目录大小写别名共用信任证据，项目配置变动仍撤销缓存',{skip:process.platform!=='win32'},async t=>{
  const home=temporary(t),project=path.join(home,'MixedCaseProject'),alias=path.join(home,'mixedcaseproject');
  mkdirSync(project);const file=path.join(project,'config.toml');writeFileSync(file,'原配置','utf8');
  let reads=0;
  const trust=new CodexHookTrust(async()=>{reads++;return 'trusted';});
  const first=trust.check(home,project);
  assert.equal(trust.check(home,alias),first);
  assert.equal(await first,'trusted');
  assert.equal(trust.current(home,alias),'trusted');
  writeFileSync(file,'不同的配置','utf8');
  assert.equal(trust.current(home,alias),'unknown');
  assert.equal(await trust.check(home,alias),'trusted');
  assert.equal(reads,2);
});

test('插件完整安装目录及原生信任记录变更会立即撤销同配置目录的缓存',async t=>{
  const home=temporary(t),otherHome=temporary(t),project=temporary(t),otherProject=temporary(t);
  const versions=path.join(home,'plugins','cache','nxbridge-local','nxbridge');
  const guide=path.join(versions,'local','skills','member','references','collaboration.md');
  mkdirSync(path.dirname(guide),{recursive:true});writeFileSync(guide,'当前指南','utf8');
  const approvals=path.join(home,'.hook-trust'),approvalFile=path.join(approvals,'plugin-baseline');
  mkdirSync(approvals);writeFileSync(approvalFile,'sha256:old','utf8');
  let reads=0,trust:'trusted'|'required'='trusted';
  const checks=new CodexHookTrust(async()=>{reads++;return trust;});
  for(const [config,cwd] of [[home,project],[home,otherProject],[otherHome,project]] as const)assert.equal(await checks.check(config,cwd),'trusted');

  const unrelated=path.join(home,'sessions');mkdirSync(unrelated);writeFileSync(path.join(unrelated,'session.jsonl'),'{}','utf8');
  assert.equal(await checks.check(home,project),'trusted');assert.equal(reads,3);

  writeFileSync(guide,'更新后的指南','utf8');trust='required';
  assert.equal(checks.current(home,project),'unknown');assert.equal(checks.current(home,otherProject),'unknown');
  assert.equal(checks.current(otherHome,project),'trusted');assert.equal(await checks.check(home,project),'required');

  writeFileSync(approvalFile,'sha256:updated','utf8');trust='trusted';
  assert.equal(checks.current(home,project),'unknown');assert.equal(await checks.check(home,project),'trusted');

  const next=path.join(versions,'1.2.3');mkdirSync(next);
  assert.equal(checks.current(home,project),'unknown');assert.equal(await checks.check(home,project),'trusted');
  rmSync(next,{recursive:true});assert.equal(checks.current(home,project),'unknown');
  assert.equal(await checks.check(home,project),'trusted');assert.equal(reads,7);
});

test('项目配置变更只撤销其原生结果，读取输入失败后仍能恢复',async t=>{
  const home=temporary(t),project=temporary(t),otherProject=temporary(t),dotCodex=path.join(project,'.codex');
  const cwd=path.join(project,'subdir');mkdirSync(cwd);mkdirSync(dotCodex);
  let reads=0;
  const checks=new CodexHookTrust(async()=>{reads++;return 'trusted';});
  assert.equal(await checks.check(home,cwd),'trusted');assert.equal(await checks.check(home,otherProject),'trusted');
  writeFileSync(path.join(dotCodex,'config.toml'),'[features]\n','utf8');
  assert.equal(checks.current(home,cwd),'unknown');assert.equal(checks.current(home,otherProject),'trusted');
  assert.equal(await checks.check(home,cwd),'trusted');


  rmSync(cwd,{recursive:true});
  assert.equal(checks.current(home,cwd),'unknown');assert.equal(await checks.check(home,cwd),'unknown');assert.equal(reads,3);
  mkdirSync(cwd);assert.equal(await checks.check(home,cwd),'trusted');assert.equal(reads,4);
});

test('配置目录别名共享检查，项目链接保留原生上级配置作用域',async t=>{
  const homeAlias=temporaryAlias(t),home=realpathSync.native(homeAlias),cwd=temporary(t),logicalParent=temporary(t),cwdAlias=path.join(logicalParent,'project');
  symlinkSync(cwd,cwdAlias,process.platform==='win32'?'junction':'dir');
  writeFileSync(path.join(home,'config.toml'),'[hooks.state]\n','utf8');
  const reads:string[][]=[];
  const checks=new CodexHookTrust(async(...paths)=>{reads.push(paths);return paths[1]===cwdAlias?'unknown':'trusted';});
  const checking=checks.check(homeAlias,cwd);assert.equal(checks.check(home,cwd),checking);assert.equal(await checking,'trusted');
  if(process.platform==='win32')assert.equal(await checks.check(homeAlias.toUpperCase(),cwd),'trusted');
  assert.equal(await checks.check(homeAlias,cwdAlias),'unknown');assert.equal(checks.current(home,cwd),'trusted');assert.equal(checks.current(home,cwdAlias),'unknown');
  assert.equal(await checks.check(path.join(home,'missing'),cwd),'unknown');assert.deepEqual(reads,[[homeAlias,cwd],[homeAlias,cwdAlias]]);
  checks.launchChanged();
  assert.equal(checks.current(homeAlias,cwd),'unknown');
  assert.equal(await checks.check(home,cwd),'trusted');assert.deepEqual(reads.at(-1),[home,cwd]);
});

test('控制面不可读时保留未知诊断，后续检查仍可恢复',async t=>{
  t.mock.timers.enable({apis:['Date'],now:1000000});
  const home=temporary(t);let calls=0;
  const checks=new CodexHookTrust(async()=>{if(++calls===1)throw Error('原生控制面不可用');return'trusted';});
  assert.equal(await checks.check(home,home),'unknown');assert.equal(await checks.check(home,home),'unknown');assert.equal(calls,1);
  t.mock.timers.tick(60000);assert.equal(await checks.check(home,home),'trusted');
});

test('原生失败区分重新信任与旧会话重启，状态和通知包含精确操作，成功 hook 撤销故障',async t=>{
  const f=fixture(t),pair=f.store.pair(f.c.id,f.x.id),home=temporary(t);

  t.mock.method(f.broker,'codexHookAutoRefresh',()=>false);
  f.store.saveEndpoint({...f.store.endpoint(f.x.id)!,configHome:home});f.store.savePeer({...f.x,owner:'nxbridge'});
  let trust:'required'|'trusted'='required',checks=0;
  t.mock.method((f.broker as any).hookTrust,'checkAt',async()=>{checks++;return trust;});
  const emit=(status:string,error=approval)=>f.codex.emit('native',{address:f.store.endpoint(f.x.id)!.address,message:{method:'hook/completed',params:{threadId:'x',run:{source:'plugin',sourcePath:'nxbridge/hooks',eventName:'postToolUse',status,entries:[{kind:'error',text:error}]}}}});
  const settle=async()=>{await Promise.allSettled([(f.broker as any).runtimeHealth.waitForIdle()]);};
  emit('failed');await settle();
  let status:any=f.broker.status({host:'codex',sessionId:'x',callId:'check'});
  const issue=status.integrationIssues.find((row:any)=>row.code==='hooks_trust_required'&&row.peerId===f.x.id);
  assert.equal(issue.config_home,home);
  const problem=status.problems.find((row:any)=>row.code===issue.code&&row.member_id===f.x.id);
  assert.equal(problem.owner,'user');assert.ok(problem.zh.includes(home));
  assert.match(problem.zh,/\/hooks.*nxbridge/);assert.match(problem.en,/new Codex window.*nxbridge in \/hooks/);
  assert.equal(f.broker.pairAnomalies.hookTimings(f.x)?.failure?.cause,'hooks_trust_required');
  trust='trusted';(f.broker as any).runtimeHealth.refreshNoticeConditions(pair);await settle();
  status=f.broker.status({host:'codex',sessionId:'x',callId:'check2'});
  const restart=status.integrationIssues.find((issue:any)=>issue.code==='hooks_refresh_pending');assert.ok(restart);assert.equal(restart.owner,'nxbridge');
  assert.equal(f.broker.pairAnomalies.evidence(f.x).hookTrustIssue,'hooks_restart_required');
  assert.equal(f.broker.pairAnomalies.hookTimings(f.x)?.failure?.cause,'hooks_restart_required');
  assert.ok(['blocked','bootstrap_required'].includes(restart.state));assert.match(restart.retry_command,/^nxbridge (bootstrap|open codex --member)/);
  assert.match(hookTrustMessage({...f.x,owner:'nxbridge'},'hooks_restart_required',true),new RegExp('自动按原会话重启.*空闲.*--member '+f.x.id+'（不要在这个 Codex 里运行）'));
  assert.match(hookTrustMessage(f.x,'hooks_trust_required',true),/\/hooks.*nxbridge/);
  assert.ok(configHookTrustMessage(home,true).includes(`Codex 配置目录 ${home}`));
  assert.equal(configHookTrustMessage(home),hookTrustMessage(f.x,'hooks_trust_required'));
  assert.equal(status.integrationIssues.some((issue:any)=>issue.code==='hooks_trust_required'||issue.code==='hooks_blocked'),false);
  const notice=f.broker.deliveryHealth.peek(pair.id,f.c.id)[0]!;assert.match(notice.message,/bootstrap|not from that codex's own session/);
  emit('completed');await settle();assert.equal(f.broker.pairAnomalies.evidence(f.x).hookTrustIssue,undefined);assert.equal(f.broker.deliveryHealth.hasPending(pair.id,f.c.id),false);
  emit('failed','other hook failure');await settle();assert.equal(f.broker.pairAnomalies.evidence(f.x).hookTrustIssue,undefined);
  f.broker.pairAnomalies.observe(pair,f.x);assert.equal(f.broker.pairAnomalies.issues(f.x.id)[0]!.kind,'hooks_blocked');assert.equal(checks,2);
});

test('搭档关闭后，启用侧 hook 成功只撤下已恢复的信任提示，历史回执故障和冻结的投递保持不变',async t=>{
  const f=fixture(t),pair=f.store.pair(f.c.id,f.x.id),address=f.store.endpoint(f.x.id)!.address;
  const actor={host:'codex' as const,sessionId:'x',callId:'hook-recovery'};
  t.mock.method((f.broker as any).hookTrust,'checkAt',async()=>'required');
  const hook=async(status:'failed'|'completed')=>{
    const run={source:'plugin',sourcePath:'nxbridge/hooks',eventName:'postToolUse',status,durationMs:10,
      entries:status==='failed'?[{kind:'error',text:approval}]:[]};
    f.codex.emit('native',{address,message:{method:'hook/completed',params:{threadId:'x',run}}});
    await (f.broker as any).runtimeHealth.waitForIdle();
  };
  f.codex.emit('historyCompatibility',{address,sessionId:'x',status:'unsupported'});
  await hook('failed');
  const pending=f.store.accept(pair,f.x,'关闭前已排队','before-off');
  await f.broker.dispatch('member.switch',{actor,target:'partner',enabled:false,user_requested:true});
  const notices=()=>f.broker.deliveryHealth.recordedForSource(pair.id,f.c.id,'pair_anomaly');
  const frozen=notices(),before:any=f.broker.status(actor);
  assert.equal(before.partner.enabled,false);
  assert.ok(before.problems.some((row:any)=>row.member_id===f.x.id&&row.code==='hooks_trust_required'));

  await hook('completed');
  const scoped:any=f.broker.status(actor),all:any=f.broker.status();
  assert.equal(scoped.hookTimings.find((row:any)=>row.peerId===f.x.id).failure,undefined);
  for(const [issues,problems] of [[scoped.integrationIssues,scoped.problems],[all.capabilities.integrationIssues,all.problems]]){
    assert.ok(issues.some((row:any)=>row.peerId===f.x.id&&row.code==='history_receipt_unverified'));
    assert.equal(issues.some((row:any)=>row.peerId===f.x.id&&row.code==='hooks_trust_required'),false);
    assert.equal(problems.some((row:any)=>row.member_id===f.x.id&&row.code==='hooks_trust_required'),false);
  }
  assert.deepEqual(notices(),frozen);
  assert.deepEqual(f.store.message(pending.id),pending);
});

test('搭档停用时原生 hook 恢复不代替独立的配置目录信任，状态核对保留冻结快照',async t=>{
  t.mock.timers.enable({apis:['Date'],now:1000000});
  const f=fixture(t),pair=f.store.pair(f.c.id,f.x.id),home=temporary(t);
  f.store.saveEndpoint({...f.store.endpoint(f.x.id)!,configHome:home});
  const peer=f.store.updatePeer(f.x.id,{cwd:home}),checks=(f.broker as any).hookTrust as CodexHookTrust;
  let result:'required'|'trusted'='required';
  t.mock.method(checks as any,'read',async()=>result);
  await checks.check(home,home);
  const anomalies=f.broker.pairAnomalies;
  anomalies.integration(peer,{hookError:approval,hookTrustIssue:'hooks_trust_required'});
  anomalies.observe(pair,peer);
  f.store.updatePeer(f.c.id,{enabled:false});
  const saved=f.store.setting('pairIssues:'+peer.id);
  const trust=()=>anomalies.issues(peer.id).some(issue=>issue.kind==='hooks_trust_required');
  anomalies.integration(peer,{hook:true});
  assert.equal(trust(),true);
  result='trusted';t.mock.timers.tick(60000);
  await checks.check(home,home);
  assert.equal(trust(),false);
  assert.deepEqual(f.store.setting('pairIssues:'+peer.id),saved);
});

test('普通状态及 Mod 只读状态按故障成员的归属提供重启提示，其他告警不扩展归属字段',async t=>{
  const f=fixture(t);f.store.pair(f.c.id,f.x.id);
  const binding=f.store.bindings.activate({host:'claude',configHome:path.resolve('/owner-status'),pid:101,procStart:'native'},f.c.id,'c','verified');
  const endpoint={...f.store.endpoint(f.c.id)!,pid:binding.pid,procStart:binding.procStart,modRevision:MOD_REVISION};f.store.saveEndpoint(endpoint);
  const actor={host:'claude' as const,sessionId:'c',callId:'owner-status',binding:{key:binding.key,epoch:binding.epoch}},receipt={sessionId:'c',native:{pid:binding.pid,procStart:binding.procStart},revision:MOD_REVISION};
  const codes=['hooks_restart_required','contract_inactive','hooks_missing'];
  for(const owner of ['nxbridge','user'] as const){
    f.store.updatePeer(f.x.id,{owner});f.store.updatePeer(f.c.id,{owner:owner==='user'?'nxbridge':'user'});
    seedPairIssues(f.store,f.x.id,codes.map(kind=>({kind,message:kind})));
    const scoped:any=f.broker.status(actor),all:any=f.broker.status(),fast:any=await(f.broker as any).modRead(actor,'status',receipt,endpoint.epoch);
    for(const issues of [scoped.integrationIssues,all.capabilities.integrationIssues,fast.integrationIssues]){
      const partner=issues.filter((issue:any)=>issue.peerId===f.x.id);assert.equal(partner.length,3);
      for(const issue of partner)if(issue.code==='hooks_missing')assert.equal(Object.hasOwn(issue,'owner'),false);else assert.equal(issue.owner,owner);
    }
  }
});

test('人工窗口重启提示不指向托管重启；检查迟到不能覆盖成功或新原生代次',async t=>{
  for(const change of ['success','generation','user'] as const){
    const f=fixture(t),pair=f.store.pair(f.c.id,f.x.id),home=temporary(t);f.store.saveEndpoint({...f.store.endpoint(f.x.id)!,configHome:home});
    let release!:(trust:'trusted')=>void;t.mock.method((f.broker as any).hookTrust,'checkAt',()=>new Promise(resolve=>{release=resolve;}));
    const emit=(status:string)=>f.codex.emit('native',{address:f.store.endpoint(f.x.id)!.address,message:{method:'hook/completed',params:{threadId:'x',run:{source:'plugin',sourcePath:'nxbridge/hooks',status,entries:[{kind:'error',text:approval}]}}}});
    emit('failed');
    if(change==='success')emit('completed');
    if(change==='generation')f.store.saveEndpoint({...f.store.endpoint(f.x.id)!,procStart:'new-generation'});
    release('trusted');await Promise.allSettled([(f.broker as any).runtimeHealth.waitForIdle()]);
    if(change==='user'){
      f.broker.pairAnomalies.observe(pair,f.x);const issue=f.broker.pairAnomalies.issues(f.x.id).find(issue=>issue.kind==='hooks_restart_required')!;
      assert.match(issue.message,/same session id.*reopens/);assert.doesNotMatch(issue.message,/nxbridge restart codex/);
      assert.match(hookTrustMessage(f.x,'hooks_restart_required',true),/原会话 ID.*重新打开/);
    }else assert.equal(f.broker.pairAnomalies.evidence(f.x).hookTrustIssue,undefined,change);
  }
});
