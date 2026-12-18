import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { codexImageRejection, CodexModelRequests, modelRequestLog, providerBlocked, providerStatusCause, withModelRequest } from '../hosts/codex/codex-model-request.js';
import { temporary } from './support/temporary.js';
import { fixture } from './support/broker-fixture.js';
import { failureCause, pairIssues } from '../broker/pairing/pair-anomalies.js';
import { VERSION } from '../version.js';
import { MOD_REVISION } from '../mod-revision.js';
import {TurnHealthTracker} from '../broker/health/turn-health.js';

const row=(code=503,turn='turn',pid=42)=>({ts:1000,ts_nanos:125000000,target:'codex_http_client::client',process_uuid:`pid:${pid}:instance`,feedback_log_body:`turn{turn.id=${turn}}:model_client.stream_responses_api{api.path="/responses"}: Request completed method=POST url=https://secret.example/responses status=${code} Service headers={Authorization:secret} body=private`});
const terminal=(status:unknown=400,turn='turn',pid=42)=>({...row(200,turn,pid),target:'codex_core::session::turn',feedback_log_body:`turn{turn.id=${turn}}:session_task.run:run_turn: Turn error: ${JSON.stringify({type:'error',status,error:{type:'invalid_request_error',message:'private upstream response'}})}`});

test('失败的 HTTP 请求只附上本轮可核对的服务说明，原生终态和旧状态快照一致',()=>{
  const reason='加密历史含多个签发资源且无法安全重建, 请使用当前会话可恢复的历史或最新摘要';
  const json={status:503,error:{type:'server_error',code:'invalid_history',message:reason+' (trace_id: secret)'},
    headers:{Authorization:'secret'},body:'private response',url:'https://secret'};
  const modelRequest=modelRequestLog(terminal(503),'turn',42)!;
  for(const message of [
    'unexpected status 503 Service Unavailable: '+reason+' (cch_session_id: secret), url: https://secret',
    'unexpected status 503: '+JSON.stringify(json)+', url: https://secret',
    'unexpected status 503: upstream: '+JSON.stringify(json)+' (cch_session_id: private)',
    'API Error: 503 '+JSON.stringify(json)+', trace_id: private',
    JSON.stringify(json)+' (ray_id: private)',
    '服务：'+JSON.stringify(json),JSON.stringify({status:503,message:reason+'\nX-Request-ID: secret'}),
    JSON.stringify({error:{message:reason+' (ray_id: secret)'}}),
  ]){
    const tracker=new TurnHealthTracker(),turn={id:'turn',status:'failed',error:{message}};
    tracker.observe('app',{method:'turn/completed',params:{threadId:'session',turn}});
    const observed=tracker.read('app',{id:'session',turns:[{id:'turn',status:'failed'}]})!;
    assert.doesNotMatch(JSON.stringify(observed),/secret|private|headers|body|https:|session_id|trace_id|ray_id|Request-ID/i);
    if(message.includes('invalid_history'))assert.match(observed.error!,/server_error.*invalid_history/);
    for(const error of [message,observed.error]){
      const health={...observed,error,modelRequest};
      assert.deepEqual(providerStatusCause(health),{zh:'模型服务返回 503：'+reason,en:'model service returned 503: '+reason,failed:true});
      assert.equal(failureCause(health),'model service returned 503: '+reason);
      assert.equal(failureCause(health,true),'model service returned 503');
    }
  }
});

test('服务错误页、空原因、无效响应、其他请求及认证和限额不会被拼进失败详情',()=>{
  const response='unexpected status 503 Service Unavailable: ',request=modelRequestLog(terminal(503),'turn',42)!;
  for(const body of ['','Service Unavailable','<html><head>private</head></html>','{"message":"private"',
    'Authorization: Bearer private','Host: private','body=private','https://secret','[{"private":"response"}]',
    'proxy.internal.corp','a@internal.example','eyJfoo.eyJbar.sig','sk_private']){
    const cause=providerStatusCause({state:'failed',error:response+body,modelRequest:request});
    assert.deepEqual(cause,{zh:'模型服务返回 503',en:'model service returned 503',failed:true});
  }
  const error=response+'没有可恢复的会话历史。';
  const show=(status:number)=>providerStatusCause({state:'failed',error,modelRequest:modelRequestLog(terminal(status),'turn',42)})!.zh;
  assert.match(show(401),/登录.*401/);
  assert.match(show(429),/限流.*429/);
  assert.equal(show(502),'模型服务返回 502');
  assert.equal(providerStatusCause({state:'failed',error})!.zh,'模型服务返回 503：没有可恢复的会话历史。');
  assert.equal(providerStatusCause({state:'failed',error:JSON.stringify({error:{status:422,message:'  Invalid\n input\tformat, url: https://secret'}})})!.zh,
    '模型服务返回 422：Invalid input format');
  assert.equal(providerStatusCause({state:'failed',error:response+'原因'.repeat(100)})!.zh,'模型服务返回 503：'+'原因'.repeat(70));
  assert.equal(providerStatusCause({state:'failed',error:response+'Non-retryable: invalid session'})!.zh,
    '模型服务返回 503：Non-retryable: invalid session');
  assert.equal(providerStatusCause({state:'running',error,modelRequest:{...request,state:'retrying',blocking:true}})!.zh,'模型服务暂时不可用（返回 503）');
});

test('批量诊断隔离每个会话，其他进程和非请求日志也占用最近 256 条的额度',t=>{
  const home=temporary(t),db=new DatabaseSync(path.join(home,'logs_2.sqlite'));
  try{
    db.exec('CREATE TABLE logs(id INTEGER PRIMARY KEY,thread_id TEXT,target TEXT,ts INTEGER,ts_nanos INTEGER,process_uuid TEXT,feedback_log_body TEXT)');
    const add=db.prepare('INSERT INTO logs(thread_id,target,ts,ts_nanos,process_uuid,feedback_log_body) VALUES(?,?,1,0,?,?)');
    const recent=row(200),old=row(503);
    add.run('a',old.target,old.process_uuid,old.feedback_log_body);
    add.run('b',recent.target,recent.process_uuid,recent.feedback_log_body);
    for(let i=0;i<256;i++)add.run('a',i%2?recent.target:'other',i%2?'pid:420:other':recent.process_uuid,recent.feedback_log_body);
    const logs=new CodexModelRequests();
    logs.batch(()=>{
      assert.equal(logs.read(home,'a','turn',42),undefined);
      assert.equal(logs.read(home,'b','turn',42)?.statusCode,200);
    });
  }finally{db.close();}
});
test('空闲巡检不查原生日志，状态保留已结束请求，运行和失败仍读取诊断',t=>{
  const {store,broker,c,x}=fixture(t),endpoint={...store.endpoint(x.id)!,configHome:broker.home};
  store.saveEndpoint(endpoint);store.pair(c.id,x.id);
  const runtime=(broker as any).runtimeHealth,tracker=(broker as any).health as TurnHealthTracker;
  const log=t.mock.method(CodexModelRequests.prototype,'read',()=>modelRequestLog(row(200),'turn',42));
  const observe=(method:string,status?:string)=>tracker.observe(endpoint.address,{method,params:{threadId:x.sessionId,turnId:'turn',turn:{id:'turn',status}}});
  observe('turn/started');observe('turn/completed','completed');
  assert.equal(runtime.peerHealth(x).state,'ready');assert.equal(log.mock.callCount(),0);
  const status=broker.status({host:'claude',sessionId:c.sessionId!,callId:'status'}) as any;
  assert.equal(status.partner.health.modelRequest.statusCode,200);
  assert.equal(status.partner.health.modelRequest.blocking,false);
  log.mock.resetCalls();
  tracker.forget(endpoint.address);observe('turn/started');runtime.peerHealth(x);
  observe('turn/completed','failed');runtime.peerHealth(x);
  assert.equal(log.mock.callCount(),2);
  assert.equal(log.mock.calls.at(-1)!.arguments[4],runtime.peerHealth(x).lastEventAt);
});

test('原生开轮的同步通知不冷读模型日志，首次巡检仍能发现同轮服务错误',t=>{
  t.mock.timers.enable({apis:['Date'],now:1_000_000});
  const {store,broker,c,x,codex}=fixture(t),sender={...store.endpoint(x.id)!,configHome:broker.home};
  store.saveEndpoint(sender);store.pair(c.id,x.id);
  const db=new DatabaseSync(path.join(broker.home,'logs_2.sqlite'));
  try{
    db.exec('CREATE TABLE logs(id INTEGER PRIMARY KEY,thread_id TEXT,target TEXT,ts INTEGER,ts_nanos INTEGER,process_uuid TEXT,feedback_log_body TEXT)');
    const {address}=sender,threadId=x.sessionId!,turnId='turn';
    const prepare=t.mock.method(DatabaseSync.prototype,'prepare');
    const queries=()=>prepare.mock.calls.filter(call=>call.arguments[0].includes('FROM logs')).length;
    codex.emit('native',{address,sender,message:{method:'turn/started',params:{threadId,turn:{id:turnId,status:'inProgress'}}}});
    codex.emit('turnStarted',threadId,address,turnId,sender);
    assert.equal(store.peer(x.id).state,'busy');
    assert.equal(broker.health.get(address,threadId)?.progressEvidence,undefined);
    assert.equal(queries(),0);
    const r=row(503,turnId,sender.pid!);
    db.prepare('INSERT INTO logs(thread_id,target,ts,ts_nanos,process_uuid,feedback_log_body) VALUES(?,?,?,?,?,?)')
      .run(threadId,r.target,r.ts,r.ts_nanos,r.process_uuid,r.feedback_log_body);
    const runtime=broker['runtimeHealth'];
    assert.equal(runtime.peerHealth(x)?.modelRequest?.blocking,true);
    assert.equal(runtime.peerHealth(x,'cooperation')?.modelRequest?.blocking,true);
    assert.equal(queries(),1);
    broker.health.observe(address,{method:'error',params:{threadId,turnId,willRetry:true}});
    assert.equal(runtime.peerHealth(x,'cooperation')?.modelRequest?.blocking,true);
    assert.equal(queries(),2,'重试应立即重新取证');
    broker.health.observe(address,{method:'turn/completed',params:{threadId,turn:{id:turnId,status:'failed'}}});
    assert.equal(runtime.peerHealth(x,'cooperation')?.modelRequest?.state,'failed');
    assert.equal(queries(),3,'快速失败应立即重新取证');
    broker.health.observe(address,{method:'turn/started',params:{threadId,turn:{id:'next'}}});
    assert.equal(runtime.peerHealth(x,'cooperation')?.modelRequest,undefined);
    assert.equal(queries(),3);
    t.mock.timers.tick(5000);
    runtime.peerHealth(x,'cooperation');
    assert.equal(queries(),4,'无首条进展也按期查库');
  }finally{db.close();}
});

test('确认等待工具时巡检和紧凑状态不查库，手动诊断、重试、工具退出和失败仍取证',t=>{
  const {store,broker,x}=fixture(t),endpoint={...store.endpoint(x.id)!,configHome:broker.home,pid:42};
  const runtime=(broker as any).runtimeHealth,health={turnId:'turn',state:'waitingTool',tools:['tool'],lastProgressAt:Date.now()-60000};
  const log=t.mock.method(CodexModelRequests.prototype,'read',()=>modelRequestLog(row(503),'turn',42));
  const read=(patch:object={},mode:boolean|'compact'=false)=>runtime.modelRequestHealth(x,endpoint,{...health,...patch},mode);
  assert.equal(read().state,'waitingTool');
  assert.equal(read({},'compact').modelRequest,undefined);
  assert.equal(log.mock.callCount(),0);
  assert.equal(read({},true).modelRequest.blocking,false);
  read({retry:{since:Date.now()}});
  read({state:'silent',tools:[]});
  read({state:'failed'});
  assert.equal(log.mock.callCount(),4);
});

test('巡检只重读新增及候选日志，乱序请求仍按完整窗口取舍，失败后能发现迟到的登录拒绝',t=>{
  t.mock.timers.enable({apis:['Date'],now:1_100_000});
  const home=temporary(t),logs=new CodexModelRequests(),db=new DatabaseSync(path.join(home,'logs_2.sqlite'));
  try{

    db.exec(`PRAGMA journal_mode=WAL;
      CREATE TABLE events(id INTEGER PRIMARY KEY,thread_id TEXT,target TEXT,ts INTEGER,ts_nanos INTEGER,process_uuid TEXT,feedback_log_body TEXT);
      CREATE INDEX by_thread ON events(thread_id,ts DESC,ts_nanos DESC,id DESC);
      CREATE VIEW logs AS SELECT id,thread_id,target,ts,ts_nanos,process_uuid,touch(id,feedback_log_body) AS feedback_log_body FROM events;`);
    const add=db.prepare('INSERT INTO events(thread_id,target,ts,ts_nanos,process_uuid,feedback_log_body) VALUES(?,?,1000,?,?,?)');
    const append=(r:ReturnType<typeof row>,ns:number)=>add.run('session',r.target,ns,r.process_uuid,r.feedback_log_body);
    const old=row(200,'other');
    for(let i=0;i<256;i++)append(old,i*1000000);
    const touched=new Set<number>(),prepare=DatabaseSync.prototype.prepare;
    t.mock.method(DatabaseSync.prototype,'prepare',function(this:DatabaseSync,sql:string){
      if(this!==db)this.function('touch',(id,body)=>{touched.add(Number(id));return body;});
      return prepare.call(this,sql);
    });
    const read=(probe:'diagnostic'|'retry'|'failed'='diagnostic',explicit=false)=>{
      touched.clear();
      return logs.read(home,'session','turn',42,undefined,probe,explicit)?.statusCode;
    };
    assert.equal(read(),undefined);assert.equal(touched.size,256);
    t.mock.timers.tick(5000);
    assert.equal(read(),undefined);assert.equal(touched.size,1);
    append(row(503),500000);
    t.mock.timers.tick(5000);
    assert.equal(read(),503,'第 256 条仍在窗口内');assert.equal(touched.size,2);
    append(old,300000000);
    t.mock.timers.tick(5000);
    assert.equal(read(),undefined,'已经移出窗口的请求不能继续阻塞');
    const replace=db.prepare('UPDATE events SET feedback_log_body=? WHERE id=?');
    replace.run(row(401).feedback_log_body,251);
    assert.equal(read('diagnostic',true),401,'手动诊断应重新核对旧行');
    replace.run(row(429).feedback_log_body,252);
    assert.equal(read('retry'),429);
    assert.equal(read('failed'),429);
    t.mock.timers.tick(5000);
    assert.equal(read('failed'),429);assert.equal(touched.size,2);
    append(terminal(401),253000000);
    t.mock.timers.tick(5000);
    assert.equal(read('failed'),401);assert.equal(touched.size,2);
    replace.run(row(200).feedback_log_body,256);
    t.mock.timers.tick(30000);
    assert.equal(read('failed'),200,'定期复查兼容非追加式改写');
  }finally{db.close();}
});

test('真实增量省略轮询查库，同轮较新的重试、停滞、终态和手动查询仍有独立证据',t=>{
  const {store,broker,c,x}=fixture(t),endpoint={...store.endpoint(x.id)!,configHome:broker.home,pid:42};
  store.saveEndpoint(endpoint);store.pair(c.id,x.id);
  t.mock.timers.enable({apis:['Date'],now:1_000_000});
  const db=new DatabaseSync(path.join(broker.home,'logs_2.sqlite'));
  try{
    db.exec('PRAGMA journal_mode=WAL; CREATE TABLE logs(id INTEGER PRIMARY KEY,thread_id TEXT,target TEXT,ts INTEGER,ts_nanos INTEGER,process_uuid TEXT,feedback_log_body TEXT)');
    const add=db.prepare('INSERT INTO logs(thread_id,target,ts,ts_nanos,process_uuid,feedback_log_body) VALUES(?,?,?,?,?,?)');
    const append=(r:ReturnType<typeof row>)=>add.run(x.sessionId,r.target,r.ts,r.ts_nanos,r.process_uuid,r.feedback_log_body);
    const runtime=(broker as any).runtimeHealth;
    const health={turnId:'turn',state:'running',lastProgressAt:Date.now(),observedProgressAt:Date.now(),progressEvidence:true,tools:[]};
    const read=(patch:object={},explicit=false)=>runtime.modelRequestHealth(x,endpoint,{...health,...patch},explicit)?.modelRequest;
    append(row(503));
    const prepare=t.mock.method(DatabaseSync.prototype,'prepare');
    const queries=()=>prepare.mock.calls.filter(call=>call.arguments[0].includes('FROM logs')).length;
    assert.equal(read(),undefined);assert.equal(queries(),0);
    assert.equal(read({},true)?.blocking,true);
    assert.equal(read()?.blocking,true);
    t.mock.timers.tick(5000);
    assert.equal(read()?.blocking,true);assert.equal(queries(),2);
    Object.assign(health,{lastProgressAt:Date.now(),observedProgressAt:Date.now()});
    assert.equal(read(),undefined);
    append({...row(401),ts:1006});
    t.mock.timers.tick(5000);
    assert.equal(read()?.statusCode,401,'缺少主动重试事件，进展停止后仍应按常规周期发现登录错误');
    assert.equal(read({state:'networkRetrying'})?.statusCode,401);
    append({...terminal(400),ts:1007});
    assert.equal(read({state:'failed'})?.statusCode,400);
    t.mock.timers.tick(30000);
    assert.equal(read()?.statusCode,400);
    assert.equal(queries(),6);
  }finally{db.close();}
});

test('时钟回拨后重新取证，已完成的历史记录不会挤掉同轮重试',t=>{
  t.mock.timers.enable({apis:['Date'],now:1100000});
  const home=temporary(t),logs=new CodexModelRequests(),db=new DatabaseSync(path.join(home,'logs_2.sqlite'));
  try{
    db.exec('CREATE TABLE logs(id INTEGER PRIMARY KEY,thread_id TEXT,target TEXT,ts INTEGER,ts_nanos INTEGER,process_uuid TEXT,feedback_log_body TEXT)');
    const append=(r:ReturnType<typeof row>)=>db.prepare('INSERT INTO logs(thread_id,target,ts,ts_nanos,process_uuid,feedback_log_body) VALUES(?,?,?,?,?,?)')
      .run('session',r.target,r.ts,r.ts_nanos,r.process_uuid,r.feedback_log_body);
    const passive=()=>logs.read(home,'session','turn',42,undefined,'passive');
    append(row(200));assert.equal(passive()?.statusCode,200);
    t.mock.timers.setTime(1050000);
    append(row(503));assert.equal(passive()?.statusCode,503);
    logs.batch(()=>{for(let i=0;i<70;i++)logs.read(home,'session','old-'+i,42,900000);});
    assert.equal(logs.read(home,'session','turn',42,undefined,{progressAt:1000000})?.statusCode,503);
  }finally{db.close();}
});

test('结束后留出日志写入时间，缺库不固化，稳定结果隔离轮次和进程',t=>{
  t.mock.timers.enable({apis:['Date'],now:1000000});
  const home=temporary(t),logs=new CodexModelRequests();
  const read=(completedAt?:number,pid=42,turn='turn')=>logs.read(home,'session',turn,pid,completedAt)?.statusCode;
  assert.equal(read(900000),undefined);
  const db=new DatabaseSync(path.join(home,'logs_2.sqlite'));
  try{
    db.exec('CREATE TABLE logs(id INTEGER PRIMARY KEY,thread_id TEXT,target TEXT,ts INTEGER,ts_nanos INTEGER,process_uuid TEXT,feedback_log_body TEXT)');
    const add=(code:number,turn='turn',pid=42)=>{
      const r=row(code,turn,pid);
      db.prepare('INSERT INTO logs(thread_id,target,ts,ts_nanos,process_uuid,feedback_log_body) VALUES(?,?,?,?,?,?)')
        .run('session',r.target,r.ts,r.ts_nanos,r.process_uuid,r.feedback_log_body);
    };
    add(503);t.mock.timers.tick(5000);assert.equal(read(900000),503);
    const ended=Date.now();assert.equal(read(ended),503);
    add(200);t.mock.timers.tick(5000);assert.equal(read(ended),200);
    const prepare=t.mock.method(DatabaseSync.prototype,'prepare');
    t.mock.timers.tick(60000);assert.equal(read(ended),200);assert.equal(prepare.mock.callCount(),0);
    add(429,'next');add(403,'turn',43);
    assert.equal(read(ended,42,'next'),429);assert.equal(read(ended,43),403);
    add(502);assert.equal(read(),502);
  }finally{db.close();}
});

test('HTTP 诊断仅认模型请求的同进程同轮次，输出不含地址、请求头或正文',()=>{
  const value=modelRequestLog(row(),'turn',42)!;
  assert.deepEqual(value,{state:'retrying',kind:'http',statusCode:503,at:1000125,source:'native-log'});
  assert.equal(modelRequestLog(row(),'other',42),undefined);assert.equal(modelRequestLog(row(),'turn',43),undefined);
  assert.equal(modelRequestLog({...row(),feedback_log_body:row().feedback_log_body.replace('/responses','/models')},'turn',42),undefined);
  assert.doesNotMatch(JSON.stringify(value),/secret|private|Authorization/);
  assert.equal(modelRequestLog(row(429),'turn',42)?.kind,'quota');assert.equal(modelRequestLog(row(401),'turn',42)?.kind,'auth');
});
test('诊断数据库只读兼容；新的成功请求、实际进展和正常结束解除故障归因',t=>{
  const home=temporary(t),db=new DatabaseSync(path.join(home,'logs_2.sqlite'));
  db.exec('CREATE TABLE logs(id INTEGER PRIMARY KEY,thread_id TEXT,target TEXT,ts INTEGER,ts_nanos INTEGER,process_uuid TEXT,feedback_log_body TEXT); CREATE INDEX another_native_index ON logs(thread_id,ts DESC,ts_nanos DESC,id DESC)');
  const insert=db.prepare('INSERT INTO logs(thread_id,target,ts,ts_nanos,process_uuid,feedback_log_body) VALUES(?,?,?,?,?,?)');
  for(const [session,code] of [['other',200],['session',503]] as const){const r=row(code);insert.run(session,'codex_http_client::client',r.ts,r.ts_nanos,r.process_uuid,r.feedback_log_body);}
  const request=new CodexModelRequests().read(home,'session','turn',42)!;assert.equal(request.statusCode,503);
  const health={turnId:'turn',state:'silent' as const,lastProgressAt:1000000,lastEventAt:1100000,tools:[]};
  assert.ok(providerBlocked(withModelRequest(health,request)));
  assert.equal(providerBlocked(withModelRequest({...health,lastProgressAt:1100000},request)),false);
  assert.equal(providerBlocked(withModelRequest({...health,state:'ready'},request)),false);
  assert.equal(providerBlocked(withModelRequest({...health,state:'failed'},request)),false,'失败轮次不能永久屏蔽其他告警');
  const success=row(200);insert.run('session','codex_http_client::client',success.ts+1,0,success.process_uuid,success.feedback_log_body);
  assert.equal(providerBlocked(withModelRequest(health,new CodexModelRequests().read(home,'session','turn',42))),false);
  db.close();assert.equal(new CodexModelRequests().read(temporary(t),'session','turn',42),undefined);
});

test('未细分的原生请求失败仍覆盖旧 HTTP 结果，不泄漏原始错误',()=>{
  const value=modelRequestLog({...row(),feedback_log_body:row().feedback_log_body.replace(/Request completed.*/, 'Request failed is_timeout=false is_connect=false error=private')},'turn',42);
  assert.equal(value?.kind,'request');assert.equal(value?.state,'retrying');assert.doesNotMatch(JSON.stringify(value),/private/);
});

test('原生结构化终止错误只取可信目标、进程与轮次，不复制错误正文',()=>{
  for(const status of [400,401,403,429,503]){
    const value=modelRequestLog(terminal(status),'turn',42);
    assert.deepEqual(value,{state:'failed',kind:[401,403].includes(status)?'auth':status===429?'quota':'http',statusCode:status,at:1000125,source:'native-log'});
    assert.doesNotMatch(JSON.stringify(value),/private|upstream|invalid_request_error/);
  }
  assert.equal(modelRequestLog(terminal(),'other',42),undefined);
  assert.equal(modelRequestLog(terminal(),'turn',43),undefined);
  assert.equal(modelRequestLog({...terminal(),target:'codex_core::tools'},'turn',42),undefined);
  assert.equal(modelRequestLog({...terminal(),feedback_log_body:terminal().feedback_log_body.replace('turn.id=turn','turn.id=other')},'turn',42),undefined);
  for(const status of [200,399,600,'400',null])assert.equal(modelRequestLog(terminal(status),'turn',42),undefined);
  for(const text of ['Turn error: {invalid','Turn error: {"type":"message","status":400,"error":{}}','Turn error: {"type":"error","status":400}','tool output: {"type":"error","status":400,"error":{}}']){
    assert.equal(modelRequestLog({...terminal(),feedback_log_body:`turn{turn.id=turn}: ${text}`},'turn',42),undefined);
  }
});

test('只有同一宿主轮次的图片请求终态产生最小拒绝事实',()=>{
  const tracker=new TurnHealthTracker(), address='runtime', threadId='session', turnId='turn';
  tracker.observe(address,{method:'turn/started',params:{threadId,turn:{id:turnId}}});
  const error={message:'Invalid image_url: private upstream detail',codexErrorInfo:{responseStreamConnectionFailed:{httpStatusCode:415}}};
  tracker.observe(address,{method:'error',params:{threadId,turnId,error,willRetry:true}});
  assert.equal(tracker.get(address,threadId)?.imageRejection,undefined);
  tracker.observe(address,{method:'turn/completed',params:{threadId,turn:{id:'older',status:'failed',error}}});
  assert.equal(tracker.get(address,threadId)?.imageRejection,undefined);
  tracker.observe(address,{method:'turn/completed',params:{threadId,turn:{id:turnId,status:'failed',error}}});
  const health=tracker.get(address,threadId)!;
  assert.deepEqual(health.imageRejection,{status:415});
  const request=modelRequestLog({...terminal(422),feedback_log_body:terminal(422).feedback_log_body.replace('private upstream response','image unsupported private upstream response')},turnId,42);
  assert.deepEqual(request?.imageRejection,{status:422});
  assert.doesNotMatch(JSON.stringify(request),/private|unsupported/);
  assert.deepEqual(withModelRequest({...health,imageRejection:undefined},request).imageRejection,{status:422});
  assert.equal(withModelRequest({...health,state:'ready',imageRejection:undefined},request).imageRejection,undefined);
  const login=withModelRequest({...health,bridgeImagesPaused:true},modelRequestLog(terminal(401),turnId,42));
  assert.equal(login.loginRejection,401);
  assert.equal(login.imageRejection,undefined);
  assert.equal(login.bridgeImagesPaused,undefined);
  assert.equal(withModelRequest({...health,imageRejection:undefined,loginRejection:401},request).imageRejection,undefined);
  tracker.observe(address,{method:'turn/completed',params:{threadId,turn:{status:'failed',error}}});
  assert.equal(tracker.get(address,threadId)?.imageRejection,undefined,'未绑定轮次的回执不能归因于当前图片');
});

test('Codex 固定拒图与上游明确错误可以识别，错误类型和元数据不能拼成拒图证据',()=>{
  const image='Invalid image in your last message. Please remove it and try again.';
  const provider=(message:string,code?:string,status?:number)=>JSON.stringify({status,error:{type:'invalid_request_error',code,message}});
  for(const [status,error] of [
    [400,{message:image,codexErrorInfo:'badRequest'}],
    [400,{message:'This model does not support vision.',codexErrorInfo:'badRequest'}],
    [400,{message:provider('Could not process image'),codexErrorInfo:'badRequest'}],
    [400,{message:'Invalid content type. image_url is only supported by certain models.',codexErrorInfo:'badRequest'}],
    [415,{message:'{"error":"Could not process image","status":415}',codexErrorInfo:'badRequest'}],
    [422,{message:'{"detail":"Could not process image"}',codexErrorInfo:{httpConnectionFailed:{httpStatusCode:422}}}],
    [400,{message:provider('Cannot decode','invalid_image_format'),codexErrorInfo:'other'}],
    [400,{message:provider('This model does not support image inputs.'),codexErrorInfo:'other'}],
    [400,{message:provider("Invalid value: 'input_image'. Supported values are 'input_text'."),codexErrorInfo:'other'}],
    [415,{message:'unexpected status 415 Unsupported Media Type: '+provider('Invalid image_url')+', url: https://example.invalid/'}],
    [422,{message:provider('input_image format not supported',undefined,422),codexErrorInfo:'other'}],
    [422,{message:'Request failed',additionalDetails:'image data is invalid',codexErrorInfo:{httpConnectionFailed:{httpStatusCode:422}}}],
  ] as const)assert.deepEqual(codexImageRejection(error),{status},error.message);
  for(const error of [
    {message:image,codexErrorInfo:'other'},
    {message:'This model does not support vision generation.',codexErrorInfo:'badRequest'},
    {message:'Could not process image generation tool',codexErrorInfo:'badRequest'},
    {message:'{"detail":[{"input":"Invalid image"}]}',codexErrorInfo:'badRequest'},
    {message:'{"data":{"error":"Invalid image"}}',codexErrorInfo:'badRequest'},
    {message:'{"error":"Invalid image","status":400}',codexErrorInfo:'unauthorized'},
    {message:provider('Invalid image',undefined,401),codexErrorInfo:'badRequest'},
    {message:'Invalid image',additionalDetails:provider('Invalid image',undefined,429),codexErrorInfo:'badRequest'},
    {message:'unexpected status 500: Invalid image',codexErrorInfo:'badRequest'},
    {message:'invalid tool argument',codexErrorInfo:'badRequest'},
    {message:provider("Invalid value: 'input_text'. Supported values are 'input_image' and 'input_file'."),codexErrorInfo:'other'},
    {message:'unexpected status 400 Bad Request: invalid API key, url: https://image.test/unsupported'},
    {message:'unexpected status 415: invalid tool, auth error: unsupported image'},
    {message:'invalid image data',codexErrorInfo:{httpConnectionFailed:{httpStatusCode:'415'}}},
    {message:'unexpected status 415: invalid tool',additionalDetails:'image'},
    {message:'unexpected status 415: unsupported image generation tool'},
    {message:'unexpected status 500: '+provider('image format unsupported',undefined,400)},
    {message:'unexpected status 415: {"error":{"message":"input_image unsupported"'},
    {message:provider('Invalid image',undefined,429),codexErrorInfo:'other'},
    {message:'Input image failed',codexErrorInfo:{httpConnectionFailed:{httpStatusCode:415}}},
  ])assert.equal(codexImageRejection(error),undefined,error.message);
  for(const cause of [{detail:'Could not process image'},{error:'This model does not support vision.'}]){
    const feedback_log_body='turn{turn.id=turn}: Turn error: '+JSON.stringify({type:'error',status:422,...cause});
    assert.deepEqual(modelRequestLog({...terminal(),feedback_log_body},'turn',42)?.imageRejection,{status:422});
  }
});

test('流式请求的终止失败覆盖旧 HTTP 200，排除其他目标或轮次，后续成功仍可恢复',t=>{
  const home=temporary(t),db=new DatabaseSync(path.join(home,'logs_2.sqlite'));
  try{
    db.exec('CREATE TABLE logs(id INTEGER PRIMARY KEY,thread_id TEXT,target TEXT,ts INTEGER,ts_nanos INTEGER,process_uuid TEXT,feedback_log_body TEXT)');
    const insert=db.prepare('INSERT INTO logs(thread_id,target,ts,ts_nanos,process_uuid,feedback_log_body) VALUES(?,?,?,?,?,?)');
    const add=(value:ReturnType<typeof row>,ts:number,session='session')=>insert.run(session,value.target,ts,value.ts_nanos,value.process_uuid,value.feedback_log_body);
    add(row(200),1000);add(terminal(),1100);
    add(terminal(429,'other'),1101);add(terminal(503,'turn',43),1102);add({...terminal(401),target:'codex_core::tools'},1103);add(terminal(403),1104,'other');
    const request=new CodexModelRequests().read(home,'session','turn',42)!;
    assert.equal(request.state,'failed');assert.equal(request.statusCode,400);assert.equal(request.at,1100125);
    for(const state of ['running','ready','failed'] as const){
      const health=withModelRequest({turnId:'turn',state,lastProgressAt:1000000,lastEventAt:1200000,tools:[]},request);
      assert.equal(health.modelRequest?.state,'failed','确定的原生终止错误不能变回重试中');
      assert.equal(providerBlocked(health),false);
    }
    add(row(200),1200);
    assert.equal(new CodexModelRequests().read(home,'session','turn',42)?.state,'succeeded');
    add(row(200,'next'),1201);
    assert.equal(new CodexModelRequests().read(home,'session','next',42)?.statusCode,200,'新轮次不继承旧轮次错误');
  }finally{db.close();}
});
test('供应商故障聚合派生告警，只保留具体原因且不唤醒或附加恢复指令',t=>{
  const {store,c,x}=fixture(t),pair=store.pair(c.id,x.id),health=withModelRequest({turnId:'turn',state:'silent',lastProgressAt:1,lastEventAt:1000125,tools:[]},modelRequestLog(row(),'turn',42));
  const issues=pairIssues({pair,peer:{...x,state:'busy'},endpoint:store.endpoint(x.id),now:2000000,health,version:VERSION,modRevision:MOD_REVISION,integration:{scope:'scope',since:1,turnsWithoutHook:3,lastTurnAt:1},messages:[{...store.accept(pair,c,'任务','call'),updatedAt:1}],replyContractActive:false,transitioning:false,questionPending:false});
  assert.deepEqual(issues.map(issue=>issue.kind),['provider_retry']);assert.match(issues[0]!.message,/503/);assert.doesNotMatch(issues[0]!.message,/recover|resume|hook|doctor|status|继续指令/);
});
