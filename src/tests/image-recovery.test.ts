import assert from 'node:assert/strict';
import test,{type TestContext} from 'node:test';
import {DatabaseSync} from 'node:sqlite';
import path from 'node:path';
import {imageInputRejected,imagePauseKey,imageRejections} from '../broker/rooms/image-pauses.js';
import {codexImageEvidence} from '../broker/rooms/image-evidence.js';
import {AgyAdapter} from '../hosts/agy/adapter.js';
import {CodexModelRequests} from '../hosts/codex/codex-model-request.js';
import {imageScopeOf} from '../media/read-grant.js';
import {fixture} from './support/broker-fixture.js';
import {registration} from './support/registration.js';
import {modelTraces} from './support/model-traces.js';

const generic={message:'invalid tool input'};
const badRequest={message:'Invalid image in your last message. Please remove it and try again.',codexErrorInfo:'badRequest'};
const unsupported={message:'Unsupported image format (PRIVATE)',codexErrorInfo:{httpConnectionFailed:{httpStatusCode:415}}};
const model='gpt-6.2-sol',providerId='openai',turnId='image-turn';

function setup(t:TestContext){
  const f=fixture(t);
  Object.assign(f.broker.adapters,{agy:new AgyAdapter(f.broker.home,{},async()=>{throw Error('不能启动真实宿主');})});
  f.broker.installRoomSupport();
  return f;
}

function logDatabase(home:string){
  const db=new DatabaseSync(path.join(home,'logs_2.sqlite'));
  db.exec('CREATE TABLE logs(id INTEGER PRIMARY KEY,thread_id TEXT,target TEXT,ts INTEGER,ts_nanos INTEGER,process_uuid TEXT,feedback_log_body TEXT)');
  return db;
}

function refusalLog(db:DatabaseSync,session:string,pid:number){
  db.prepare('INSERT INTO logs(thread_id,target,ts,ts_nanos,process_uuid,feedback_log_body) VALUES(?,?,?,0,?,?)')
    .run(session,'codex_core::session::turn',Math.floor(Date.now()/1000),'pid:'+pid+':fixture',
      'turn{turn.id='+turnId+'}: Turn error: {"type":"error","status":422,"error":{"message":"Invalid image data PRIVATE"}}');
}

interface Frame {route:string;turn:string;pixels:string;paused:boolean;claimed:boolean;notices:number;continuation:string;logs:string}
for(const [name,frames] of modelTraces<Frame>('imageRecovery'))test('拒图处理回放 '+name,async t=>{
  t.mock.timers.enable({apis:['Date'],now:1_000_000});
  const {broker,store,x,c,codex}=setup(t);
  const group=frames.some(frame=>frame.event==='pausedLog')?store.rooms.create([c.id,x.id,store.register(registration('codex','third')).id]):undefined;
  const pair=group?undefined:store.pair(c.id,x.id),images=broker['roomServices']!.images,tracker=broker.health;
  const runtime=broker['runtimeHealth'],delivery=broker.deliveryHealth;
  using db=group||frames.some(frame=>frame.event==='archivedLog')?logDatabase(broker.home):undefined;
  if(db)store.saveEndpoint({...store.endpoint(x.id)!,configHome:broker.home});
  const queries=db?t.mock.method(DatabaseSync.prototype,'prepare'):undefined;
  const lookups=()=>queries?.mock.calls.filter(call=>call.arguments[0].includes('FROM logs')).length??0;
  const original=store.endpoint(x.id)!,threadId=x.sessionId!,direct=broker['codexDirect'];
  const evidence=await codexImageEvidence(x,original,'mcp',{sessionId:threadId,model,providerId,config:{},inputModalities:['image']},true);
  assert.ok(evidence);
  const scope=(renderer:'mcp'|'codex-function',name=model)=>JSON.stringify(imageScopeOf({...evidence,renderer,model:name}));
  let endpoint=original,peer=x,admissions=0,notices=0,readError:object=generic;
  const observe=(method:string,params:object)=>tracker.observe(endpoint.address,{method,params:{threadId,...params}});
  const fail=(error:object,id=turnId)=>{
    observe('turn/completed',{turn:{id,status:'failed',error}});
    broker['observeCodexImageFailure'](peer,endpoint,id);
  };
  t.mock.method(codex,'connect',async(address:string)=>{
    assert.equal(address,endpoint.address);
    return{request:async(method:string)=>method==='thread/read'?{thread:{id:threadId,status:{type:'idle'}}}:
      {data:[{id:turnId,status:'failed',items:[],error:readError}]}};
  });
  const submit=()=>store.setSetting('codexDirect:'+x.id,{scope:JSON.stringify([pair!.id,JSON.stringify([x.sessionId,original.epoch])]),
    attempts:[],continuation:{anchor:'nxbridge-image',notice:true,sources:[{id:'image',notice:true}],baseline:'previous',attempts:1,
      at:Date.now(),uncertain:true,imageScopes:[scope('codex-function')]}});
  const refresh=()=>{
    if(pair&&store.pairFor(x.id))runtime.refreshNoticeConditions(pair,'image_recovery');
    else runtime.refreshRoomNotices();
  };
  for(const {event,state} of frames){
    switch(event){
      case 'init':observe('turn/started',{turn:{id:turnId}});break;
      case 'submit':submit();break;
      case 'cancel':
        await direct.deliver(x,endpoint,[],async()=>assert.fail('不能重新注入'),()=>true,()=>{},()=>false);
        assert.equal(direct.pending(x.id),false);
        break;
      case 'injected':{
        if(!direct.status(x.id)?.imageReceipt&&!direct.status(x.id)?.continuation)submit();
        broker['continuedCodexImages'](x,original,turnId);
        break;
      }
      case 'mcp':images.exposed(x,original,turnId,[scope('mcp')]);break;
      case 'foreignScope':images.exposed(x,original,turnId,[JSON.stringify(imageScopeOf({...evidence,nativeSessionId:'other'}))]);break;
      case 'mixedScope':images.exposed(x,original,turnId,[scope('mcp','other-model')]);break;
      case 'references':case 'disconnected':images.exposed(x,original,turnId,[]);break;
      case 'wrongTurn':fail(unsupported,'older');break;
      case 'badRequest':fail(badRequest);break;
      case 'unsupported':fail(unsupported);break;
      case 'generic':fail(generic);break;
      case 'silence':t.mock.timers.tick(db?21_000:601_000);break;
      case 'retrying':observe('error',{turnId,error:unsupported,willRetry:true});break;
      case 'restart':
        tracker.forget(endpoint.address);
        runtime['modelRequests']=new CodexModelRequests();
        break;
      case 'readRefusal':case 'readFailure':
        if(db&&event==='readFailure')t.mock.timers.tick(20_000);
        readError=event==='readRefusal'?badRequest:generic;
        await runtime.probeTurnHealth(peer,endpoint);
        break;
      case 'pausedLog':case 'archivedLog':{
        if(group)store.rooms.setPaused(group.id,true);
        else store.unpair(pair!.id);
        const before=lookups();
        refusalLog(db!,threadId,endpoint.pid!);
        t.mock.timers.tick(6000);
        runtime.refreshRoomNotices();
        assert.equal(lookups()>before,state.logs!=='expired','按首次失败时间限制实际日志读取');
        assert.equal(codex.woken.length,0);
        break;
      }
      case 'reconnect':
        store.deactivate(x.id,original.epoch);
        endpoint={...original,address:'unix://another',epoch:'reconnected'};store.saveEndpoint(endpoint);
        break;
      case 'newSession':peer=store.updatePeer(x.id,{sessionId:'new-session'});break;
      case 'next':observe('turn/started',{turn:{id:'next'}});break;
      case 'admit':case 'uncertain':case 'preSubmit':{
        t.mock.timers.tick(601_000);
        refresh();assert.ok(pair);
        const notice=delivery.peek(pair.id,c.id).find(n=>n.kind?.endsWith(':turn_failed'));
        const batch=notice&&delivery.prepare(pair.id,c.id,notice.id,notice.scope);
        if(!batch)break;
        assert.doesNotMatch(batch.message,/PRIVATE/);
        delivery.outcome(pair.id,c.id,batch.id,event==='preSubmit'?'pending':event==='admit'?'submitted':'unknown');
        if(event!=='preSubmit'){
          admissions++;
          if(batch.message.includes('paused new inline images'))notices++;
        }
        break;
      }
      default:assert.fail(event);
    }
    refresh();
    const health=runtime.peerHealth(peer);
    const active:typeof evidence={...evidence,nativeSessionId:peer.sessionId!,routeGeneration:JSON.stringify([endpoint.epoch,endpoint.bindingEpoch,endpoint.runtimeId,null,null])};
    const rejected=imageRejections(peer,store.setting(imagePauseKey(peer)));
    assert.equal(imageInputRejected(rejected,active,peer.host),state.paused,event);
    assert.equal(imageInputRejected(rejected,{...active,model:'different'},peer.host),false,event);
    assert.equal(imageInputRejected(rejected,{...active,provider:{...active.provider,scope:'other'}},peer.host),false,event);
    assert.equal(images.hasExposure(x,original,turnId),state.pixels!=='none',event);
    const reservation=direct.status(x.id);
    assert.equal(reservation?.imageReceipt?'cancelled':reservation?.continuation?'submitted':'none',state.continuation,event);
    assert.equal(codex.continuations.length+codex.injected.length,0,event);
    if(state.turn!=='retired'){
      assert.equal(health?.state==='failed'?(health.imageRejection?'refused':'failed'):'observing',state.turn,event);
      assert.equal(!!health?.bridgeImagesPaused,state.paused&&state.turn==='refused',event);
    }
    assert.deepEqual({admissions,notices},{admissions:Number(state.claimed),notices:state.notices},event);
  }
});

test('直注图片的原生续跑与预约同批结算，登记中断不丢失图片证据',async t=>{
  const {store,x,c,broker}=setup(t);
  const pair=store.pair(c.id,x.id),endpoint=store.endpoint(x.id)!,images=broker['roomServices']!.images;
  const evidence=await codexImageEvidence(x,endpoint,'codex-function',{sessionId:x.sessionId!,model,providerId,config:{},inputModalities:['image']},true);
  store.setSetting('codexDirect:'+x.id,{scope:JSON.stringify([pair.id,JSON.stringify([x.sessionId,endpoint.epoch])]),
    attempts:[],continuation:{anchor:'nxbridge-image',baseline:'previous',attempts:1,at:Date.now(),imageScopes:[JSON.stringify(imageScopeOf(evidence!))]}});
  const consume=(id:string)=>broker['continuedCodexImages'](x,endpoint,id);
  consume('previous');
  assert.equal(images.hasExposure(x,endpoint,'previous'),false);
  broker.health.observe(endpoint.address,{method:'turn/completed',params:{threadId:x.sessionId,turn:{id:turnId,status:'failed',error:badRequest}}});
  const failure=t.mock.method(images,'exposed',()=>{throw Error('写入被中断');});
  assert.throws(()=>consume(turnId),/写入被中断/);
  failure.mock.restore();
  consume(turnId);
  assert.ok(images.hasExposure(x,endpoint,turnId));
  assert.deepEqual(images.codexExposure(x,endpoint,turnId)?.rejection,{status:400},'先到达的失败在续跑回执返回时一并结算');
  consume('next');
  assert.equal(images.hasExposure(x,endpoint,'next'),false);
});

for(const mixed of [false,true])test('接管先合并原轮次直注与取件证据，再判定图片失败，跨模型='+mixed,async t=>{
  const {store,x,c,broker,codex}=setup(t);
  const peer=store.updatePeer(x.id,{owner:'nxbridge'}),pair=store.pair(c.id,x.id);
  const endpoint=store.endpoint(x.id)!,images=broker['roomServices']!.images;
  const evidence=await codexImageEvidence(peer,endpoint,'codex-function',{sessionId:peer.sessionId!,model,providerId,config:{},inputModalities:['image']},true);
  assert.ok(evidence);
  store.setSetting('codexDirect:'+peer.id,{scope:JSON.stringify([pair.id,JSON.stringify([peer.sessionId,endpoint.epoch])]),
    attempts:[],continuation:{anchor:'nxbridge-image',baseline:'previous',attempts:1,at:Date.now(),uncertain:true,imageScopes:[JSON.stringify(imageScopeOf(evidence))]}});
  if(mixed)images.exposed(peer,endpoint,turnId,[JSON.stringify(imageScopeOf({...evidence,renderer:'mcp',model:'different'}))]);
  t.mock.method(broker['runtimeHealth'],'probeTurnHealth',async()=>broker.health.read(endpoint.address,{
    id:peer.sessionId,status:{type:'idle'},turns:[{id:turnId,status:'failed',items:[],error:badRequest}]}));
  broker['startupRoutes'].begin([peer.id]);
  await broker['catchUpOwnedRoutes']([peer.id]);
  assert.equal(broker['startupRoutes'].blocked(peer.id),false);
  assert.equal(broker['codexDirect'].status(peer.id)?.continuation,undefined);
  assert.equal(images.hasExposure(peer,endpoint,turnId),true);
  assert.equal(!!images.codexExposure(peer,endpoint,turnId)?.rejection,!mixed);
  assert.equal(images.status(peer).rejected_scopes.length,mixed?0:1);
  assert.equal(codex.injected.length+codex.continuations.length,0);
});

test('失败轮次重复读取与重启都不续期，到期后巡检停止查询原生日志',async t=>{
  t.mock.timers.enable({apis:['Date'],now:2_000_000});
  const {store,x,c,broker}=setup(t),pair=store.pair(c.id,x.id),endpoint={...store.endpoint(x.id)!,configHome:broker.home};
  store.saveEndpoint(endpoint);
  using db=logDatabase(broker.home);
  const images=broker['roomServices']!.images,runtime=broker['runtimeHealth'];
  const evidence=await codexImageEvidence(x,endpoint,'mcp',{sessionId:x.sessionId!,model,providerId,config:{},inputModalities:['image']},true);
  images.exposed(x,endpoint,turnId,[JSON.stringify(imageScopeOf(evidence!))]);
  const prepare=t.mock.method(DatabaseSync.prototype,'prepare');
  const queries=()=>prepare.mock.calls.filter(call=>call.arguments[0].includes('FROM logs')).length;
  const check=(error:object=generic)=>{
    broker.health.read(endpoint.address,{id:x.sessionId,status:{type:'idle'},turns:[{id:turnId,status:'failed',items:[],error}]});
    runtime.refreshNoticeConditions(pair,'image_recovery');
    runtime.refreshRoomNotices();
  };
  check();t.mock.timers.tick(40_000);check();
  assert.ok(queries()>=2);
  broker.health.forget(endpoint.address);
  runtime['modelRequests']=new CodexModelRequests();
  t.mock.timers.tick(21_000);
  refusalLog(db,x.sessionId!,endpoint.pid!);
  const cutoff=queries();
  for(const elapsed of [0,5000,30_000,600_000]){
    t.mock.timers.tick(elapsed);check();
    assert.equal(queries(),cutoff);
    assert.equal(images.status(x).rejected_scopes.length,0);
  }
  assert.deepEqual(store.settingKeys('roomImageLog'),[]);
  check(badRequest);
  assert.deepEqual(images.codexExposure(x,endpoint,turnId)?.rejection,{status:400},'明确的宿主证据不依赖日志轮询');
});

test('同轮稍后出现的模型服务日志可结算已登记的图片，原生历史仍留在原会话',async t=>{
  t.mock.timers.enable({apis:['Date'],now:2_000_000});
  const {store,x,c,broker}=setup(t);
  const pair=store.pair(c.id,x.id),endpoint={...store.endpoint(x.id)!,configHome:broker.home};
  store.saveEndpoint(endpoint);
  using db=logDatabase(broker.home);
  const images=broker['roomServices']!.images,evidence=await codexImageEvidence(x,endpoint,'mcp',{
    sessionId:x.sessionId!,model,providerId,config:{},inputModalities:['image']},true);
  images.exposed(x,endpoint,turnId,[JSON.stringify(imageScopeOf(evidence!)),JSON.stringify(imageScopeOf({...evidence!,renderer:'codex-function'}))]);
  const runtime=broker['runtimeHealth'];
  broker.health.observe(endpoint.address,{method:'turn/completed',params:{threadId:x.sessionId,turn:{id:turnId,status:'failed',error:generic}}});
  runtime.refreshNoticeConditions(pair,'image_recovery');
  t.mock.timers.tick(6000);
  runtime.refreshNoticeConditions(pair,'image_recovery');
  assert.equal(images.status(x).rejected_scopes.length,0);
  refusalLog(db,x.sessionId!,endpoint.pid!);
  t.mock.timers.tick(6000);
  const viewed=runtime.peerHealth(x,true);
  assert.deepEqual(viewed?.imageRejection,{status:422},'普通失败的日志缓存稳定后仍能补证');
  assert.equal(viewed?.bridgeImagesPaused,undefined);
  assert.equal(images.status(x).rejected_scopes.length,0,'纯状态查询不写暂停');
  runtime.refreshNoticeConditions(pair,'image_recovery');
  assert.equal(runtime.peerHealth(x)?.bridgeImagesPaused,true);
  assert.equal(images.status(x).rejected_scopes.length,1);
  assert.equal(store.peer(x.id).sessionId,x.sessionId);
  assert.equal(store.events(0).filter(row=>row.type==='room.image.paused').length,1);
  assert.doesNotMatch(JSON.stringify(store.events(0)),/PRIVATE/);
});
