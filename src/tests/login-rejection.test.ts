import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdirSync} from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import {nativeHealthSchema} from '../broker/health/foreground-health.js';
import {projectStatus} from '../broker/health/status-projection.js';
import {TurnHealthTracker,type TurnHealth} from '../broker/health/turn-health.js';
import {claudeChildFile,type ClaudeChildRecord} from '../hosts/claude/claude-child.js';
import {ClaudeStreamHealth} from '../hosts/claude/claude-stream.js';
import {withModelRequest} from '../hosts/codex/codex-model-request.js';
import {modelStatus} from '../integration/mcp/model-output.js';
import {formatGlobalStatus,formatStatus} from '../integration/mcp/presentation.js';
import {saveNativeOwnership} from '../process/owned-native.js';
import {atomicJson} from '../shared/files.js';
import {QUIET_MS} from '../shared/status-visibility.js';
import {conditionFixture} from './support/condition-clock.js';
import {fixture} from './support/broker-fixture.js';
import {harness} from './support/mod-harness.js';

type Projection=ReturnType<typeof projectStatus>;
const row=(view:Projection)=>view.problems.find(item=>item.code==='background_login_required');
const now=1_800_000_000_000;
const credentials={executable:'/private launch/entry',configHome:'/exact spelling/link/../home/'};

for(const kind of ['pair','room'] as const)test(kind+' 后台登录拒绝立即给用户原启动设置，模型只获继续步骤',t=>{
  const {broker,store,x,c}=fixture(t,{claudeCommand:['later-configuration'],codexCommand:['later-configuration']});
  if(kind==='pair')store.pair(c.id,x.id);
  else{broker.enableRooms();store.rooms.create([c.id,x.id]);}
  const view=()=>broker.status({host:'codex',sessionId:x.sessionId!,callId:'status',binding:store.bindings.current(x.id)}) as Projection;
  store.updatePeer(c.id,{owner:'nxbridge',state:'ready'});
  const file=claudeChildFile(broker.home,c.id);
  mkdirSync(path.dirname(file),{recursive:true});

  const health:TurnHealth={turnId:'old-worker',state:'failed',completion:'failed',error:'Claude API 请求失败（HTTP 401）',lastProgressAt:now,lastEventAt:now,tools:[]};
  const child={version:1,peerId:c.id,sessionId:c.sessionId!,cwd:c.cwd,address:'fixture',phase:'active',hasSession:true,updatedAt:now,
    ...credentials,configHomeExplicit:false,health} satisfies ClaudeChildRecord;
  atomicJson(file,child);
  const claude=view(),problem=row(claude)!;
  assert.equal(problem.owner,'user');assert.notEqual(problem.quiet,true);
  assert.match(claude.status_bar.user!,/Claude「.+」 的登录已失效，发给它的消息先留着。.*未设置 CLAUDE_CONFIG_DIR.*\/login.*登录好后跟 AI 说一声/);
  assert.ok(problem.zh.includes(credentials.executable)&&problem.zh.includes(credentials.configHome));
  assert.doesNotMatch(problem.zh,/later-configuration|自动重试|原因不明/);
  assert.match(formatStatus(claude),/登录已失效/);assert.match(formatGlobalStatus(broker.status()),/登录已失效/);
  assert.match(problem.en,/After the user confirms login.*check its last turn and continue.*Nothing is replayed/);
  assert.doesNotMatch(JSON.stringify(modelStatus(claude)),/private launch|exact spelling/);
  atomicJson(file,{...child,sessionId:'another-session'});assert.equal(row(view()),undefined);
  atomicJson(file,{...child,health:{...health,turnId:'new',state:'ready',completion:'success'}});
  assert.equal(row(view()),undefined);

  store.updatePeer(c.id,{owner:'user'});store.updatePeer(x.id,{owner:'nxbridge',state:'ready'});
  const endpoint={...store.endpoint(x.id)!,runtimeId:randomUUID()},origin={runtimeId:endpoint.runtimeId,pid:endpoint.pid,procStart:endpoint.procStart};
  store.saveEndpoint(endpoint);
  const proof={...credentials,...origin,sessionId:x.sessionId,endpoint:endpoint.address,configHomeExplicit:true,env:'private-value',args:['private-value']};
  store.setSetting('managedLaunchProof:'+x.id,proof);
  const codexView=()=>broker.status({host:'claude',sessionId:c.sessionId!,callId:'status',binding:store.bindings.current(c.id)}) as Projection;
  const error={codexErrorInfo:{httpConnectionFailed:{httpStatusCode:401}},message:'private-value',additionalDetails:'private-value'};
  broker.health.observe(endpoint.address,{method:'turn/completed',params:{threadId:x.sessionId,turn:{id:'failed',status:'failed',error}}},undefined,origin);
  const codex=codexView();
  assert.match(codex.status_bar.user!,/Codex「.+」 的登录已失效，发给它的消息先留着。.*codex login/);
  assert.ok(row(codex)!.zh.includes('CODEX_HOME='+credentials.configHome));
  assert.doesNotMatch(JSON.stringify(row(codex)),/later-configuration|private-value/);
  assert.doesNotMatch(JSON.stringify(modelStatus(codex)),/private-value|private launch|exact spelling/);
  store.setSetting('managedLaunchProof:'+x.id,{...proof,runtimeId:'new',executable:'/later-configuration'});
  assert.doesNotMatch(row(codexView())!.zh,/启动程序|配置目录|CODEX_HOME|later-configuration/);
  store.saveEndpoint({...endpoint,runtimeId:'new'});assert.equal(row(codexView()),undefined);
});

test('原生 Claude 只上报根轮次的结构化拒绝，保留登录分类并排除错误正文',async t=>{
  const h=await harness();await h.run('session.start',{});
  const failure=async(turnId:string,event:object)=>{
    await h.run('turn.start',{turnId});
    await h.run('classic.StopFailure',{session_id:'session',error_details:'HTTP 401 private-body',...event});
    await h.run('turn.complete',{turnId});
    return nativeHealthSchema.parse(h.calls.findLast(call=>call.operation==='state').nativeHealth);
  };
  const auth=await failure('auth',{error:'authentication_failed'});
  assert.equal(auth.loginRejection,'authentication_failed');assert.equal(auth.terminal,true);
  assert.equal(auth.error,'authentication_failed');assert.doesNotMatch(JSON.stringify(auth),/private-body/);
  assert.equal((await failure('http',{error:'unknown',api_error_status:401})).loginRejection,401);
  assert.equal((await failure('permission',{error:'authentication_failed',api_error_status:403})).loginRejection,403);
  assert.equal((await failure('unknown',{error:'unknown',last_assistant_message:'HTTP 401'})).loginRejection,undefined);
  assert.equal((await failure('agent',{error:'authentication_failed',agent_id:'child'})).loginRejection,undefined);
  assert.equal((await failure('current',{error:'authentication_failed',turn_id:'previous'})).loginRejection,undefined);

  const {broker,store,c,x}=fixture(t);store.pair(c.id,x.id);store.updatePeer(c.id,{owner:'nxbridge',state:'ready'});
  const endpoint=store.endpoint(c.id)!;
  store.saveEndpoint({...endpoint,nativeHealth:auth});
  const status=()=>broker.status({host:'codex',sessionId:x.sessionId!,callId:'status'}) as Projection;
  assert.match(row(status())!.zh,/登录已失效，发给它的消息先留着。请在终端/);
  saveNativeOwnership({version:1,id:randomUUID(),home:broker.home,peerId:c.id,sessionId:c.sessionId!,phase:'bound',createdAt:now,
    native:{pid:endpoint.pid!,startedAt:endpoint.procStart!},...credentials,configHomeExplicit:true});
  assert.ok(row(status())!.zh.includes('CLAUDE_CONFIG_DIR='+credentials.configHome));
  store.saveEndpoint({...endpoint,nativeHealth:{...auth,turnId:'next',state:'ready',completion:'completed'}});
  assert.equal(row(status()),undefined);
});

test('Codex 阻塞的 401 和 403 立即提示，恢复重试后沿用同一轮静默起点',t=>{
  const member={member_id:'x',name:'Codex',address:'x',host:'codex',enabled:true,owner:'nxbridge',state:'busy'} as const;
  const clock=conditionFixture(t,now),health:TurnHealth={turnId:'turn',state:'running',lastProgressAt:now,lastEventAt:now,tools:[]};
  const status=(statusCode:number,at:number,patch:Partial<TurnHealth>={})=>{
    const value=withModelRequest({...health,...patch},{state:'retrying',statusCode,kind:statusCode===503?'http':'auth',at,source:'native-log'});
    return projectStatus({members:[{...member,health:value,conditionSince:clock.observe(at,value)}]},at);
  };
  assert.equal(status(503,now).problems[0]?.quiet,true);
  const login=status(401,now+1);
  assert.equal(login.problems.length,1);assert.equal(row(login)?.owner,'user');
  assert.match(login.status_bar.user!,/登录已失效，.*codex login.*登录后会自动接着送/);assert.doesNotMatch(login.status_bar.user!,/跟 AI 说一声|CODEX_HOME/);
  const denied=status(403,now+2);
  assert.equal(denied.problems[0]?.owner,'user');assert.equal(denied.problems[0]?.code,'denied');
  assert.match(denied.status_bar.user!,/没有访问权限/);assert.doesNotMatch(denied.status_bar.user!,/login|登录/);
  const resumed=status(503,now+QUIET_MS);
  assert.equal(resumed.problems[0]?.since,now);assert.equal(resumed.problems[0]?.quiet,false);
  assert.equal(row(status(401,now+QUIET_MS+1,{state:'ready'})),undefined);
  assert.equal(row(status(401,now+QUIET_MS+2,{lastProgressAt:now+QUIET_MS+3})),undefined);
});

test('宿主登录状态按轮次清除，普通错误、403 和用户窗口不产生后台登录指引',()=>{
  const stream=new ClaudeStreamHealth();
  for(const [api_error_status,expected] of [[undefined,'authentication_failed'],[403,403],['401',undefined]] as const){
    stream.observe({type:'result',api_error_type:'authentication_error',api_error_status});
    assert.equal(stream.get()?.loginRejection,expected);
  }
  const tracker=new TurnHealthTracker(),threadId='session',turnId='turn';
  const observe=(method:string,params:object)=>tracker.observe('addr',{method,params:{threadId,turnId,...params}});
  observe('turn/started',{});
  observe('error',{willRetry:true,error:{codexErrorInfo:'unauthorized',message:'private-body'}});
  assert.equal(tracker.get('addr',threadId)?.retry?.loginRejection,'authentication_failed');
  observe('item/agentMessage/delta',{});assert.equal(tracker.get('addr',threadId)?.retry,undefined);
  for(const codexErrorInfo of ['other',{responseStreamDisconnected:{httpStatusCode:403}},'unauthorized']){
    observe('turn/completed',{turn:{id:turnId,status:'failed',error:{message:'HTTP 401',codexErrorInfo}}});
    assert.equal(tracker.get('addr',threadId)?.loginRejection,codexErrorInfo==='unauthorized'?'authentication_failed':typeof codexErrorInfo==='object'?403:undefined);
  }
  const member={member_id:'x',name:'Codex',address:'x',host:'codex',enabled:true,owner:'nxbridge',state:'ready',health:tracker.get('addr',threadId)} as const;
  for(const patch of [{owner:'user'},{in_foreground:true}] as const){
    const project=(session_verified:boolean)=>projectStatus({members:[{...member,...patch,session_verified}]});
    assert.equal(row(project(true)),undefined);
    assert.equal(project(true).problems[0]?.code,'login');
    assert.match(project(true).status_bar.user!,/codex login/);
    assert.doesNotMatch(project(false).status_bar.user!,/codex login/);
  }
  assert.equal(row(projectStatus({members:[{...member,enabled:false}]})),undefined);
  observe('turn/started',{turnId:'new'});assert.equal(tracker.get('addr',threadId)?.loginRejection,undefined);
});
