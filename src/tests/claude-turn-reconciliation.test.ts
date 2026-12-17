import assert from 'node:assert/strict';
import {appendFileSync,mkdirSync,readFileSync,writeFileSync} from 'node:fs';
import path from 'node:path';
import test,{type TestContext} from 'node:test';
import {reloadWindowBusy} from '../broker/health/mod-inbox.js';
import {SILENCE_MS,type TurnHealth} from '../broker/health/turn-health.js';
import {claudeChildFile,type ClaudeChildRecord} from '../hosts/claude/claude-child.js';
import {ClaudeStreamHealth} from '../hosts/claude/claude-stream.js';
import {atomicJson} from '../shared/files.js';
import {readBytesByFamily} from '../shared/workload.js';
import {fixture} from './support/broker-fixture.js';
import {modelTraces} from './support/model-traces.js';
import {registration} from './support/registration.js';

const traces=new Map(modelTraces<{health:string;bar:string}>('statusClearance'));
const begin=1_800_000_000_000;
type View={problems:{zh:string;quiet?:boolean}[];status_bar:{info?:string}};

function session(t:TestContext,worker=false,room=true){
  t.mock.timers.enable({apis:['Date'],now:begin});
  const {broker,store,c,x}=fixture(t),id=c.id,home=broker.home,runtime=broker['runtimeHealth'],turns=runtime.claudeTurns;
  if(worker)store.updatePeer(id,{owner:'nxbridge'});
  if(room)broker.enableRooms();
  const group=room?store.rooms.create([id,x.id,store.register(registration('codex','y')).id]):store.pair(id,x.id);
  const file=path.join(home,'projects','test','c.jsonl'),childFile=claudeChildFile(home,id);
  mkdirSync(path.dirname(file),{recursive:true});mkdirSync(path.dirname(childFile),{recursive:true});
  const official=(status:string,extra:object={})=>atomicJson(path.join(home,'sessions',process.pid+'.json'),
    {sessionId:'c',pid:process.pid,procStart:'test',status,...extra});
  const endpoint=()=>store.endpoint(id)!;
  store.saveEndpoint({...endpoint(),nativeSession:{transcriptPath:file}});
  const child:ClaudeChildRecord={version:1,peerId:id,sessionId:'c',cwd:home,configHome:home,phase:'active',address:'test-worker',
    launchId:'launch',hasSession:true,updatedAt:Date.now(),worker:{name:'worker',pid:2,parentPid:1,startedAt:'worker'},
    native:{name:'claude',pid:process.pid,parentPid:2,startedAt:'test'}};
  const row=(value:object,at=Date.now())=>JSON.stringify({sessionId:'c',timestamp:new Date(at).toISOString(),...value})+'\n';
  const final=(at=Date.now(),extra:object={})=>row({type:'system',subtype:'turn_duration',durationMs:100,...extra},at);
  let seq=0,stream=new ClaudeStreamHealth(),wrong=false,delay:Promise<void>|undefined,calls=0;
  turns['processes']=async records=>{calls++;await delay;return records.map(()=>'alive');};
  turns['status']=async source=>({...source,updatedAt:Date.now(),health:stream.get(),...(wrong?{launchId:'other'}:{})});
  const start=()=>{
    const at=Date.now(),turnId='turn-'+(++seq);
    official('busy');writeFileSync(file,row({type:'user',turnId}));
    store.updatePeer(id,{state:'busy'});store.setSetting('claudeTurnStart:'+id,at);
    if(worker){
      stream=new ClaudeStreamHealth();stream.observe({type:'system',subtype:'status',status:'requesting',uuid:turnId});
      atomicJson(childFile,{...child,health:stream.get(),updatedAt:at});
    }else{
      const health:TurnHealth={turnId,turnSeq:seq,turnFloor:0,state:'running',source:'native-mod',tools:[],
        lastProgressAt:at,lastEventAt:at,deliveryTurn:{kind:'working',at}};
      store.saveEndpoint({...endpoint(),nativeHealth:health});
    }
  };
  const lostStop=()=>{
    official('idle');
    appendFileSync(file,final(Math.max(begin+1,Date.now())));
    if(worker)stream.observe({type:'result',subtype:'success',is_error:false});
  };
  const observe=()=>{
    let release!:()=>void;
    delay=new Promise<void>(resolve=>{release=resolve;});
    runtime.resetTurnCheck();
    const work=runtime.checkTurnHealth();
    return async()=>{release();await work;delay=undefined;};
  };
  const project=()=>{
    const result=broker.status({host:'codex',sessionId:'x',callId:'health'}) as View;
    const classify=(text:string)=>text.includes('没有新进展')?'silent':text.includes('暂时看不到最新进度')?'progressUnobserved':'';
    const rows=result.problems.filter(r=>!r.quiet&&classify(r.zh));
    assert.ok(rows.length<=1);
    return{health:classify(rows[0]?.zh??''),bar:classify(result.status_bar.info??'')?'info':''};
  };
  return{broker,store,id,group,turns,runtime,endpoint,childFile,file,row,final,official,start,lostStop,observe,project,
    state:()=>store.peer(id).state,health:()=>runtime.peerHealth(store.peer(id)),calls:()=>calls,
    wrong:(value:boolean)=>{wrong=value;},progress:()=>stream.observe({type:'stream_event',event:{type:'content_block_delta'}})};
}

for(const name of ['foreground','child','offline'])test('statusClearance 生产巡检回放 '+name,async t=>{
  const f=session(t,name!=='foreground');
  let finish:(()=>Promise<void>)|undefined;
  for(const {event,state} of traces.get(name)!){
    switch(event){
      case'child':case'claude-inbox':break;
      case'start':f.start();break;
      case'lostStop':f.lostStop();break;
      case'almostTen':t.mock.timers.tick(SILENCE_MS-1);break;
      case'ms':t.mock.timers.tick(1);break;
      case'ten':t.mock.timers.tick(SILENCE_MS);break;
      case'day':t.mock.timers.tick(86400000);break;
      case'observe':finish=f.observe();break;
      case'handoff':{
        const controls=f.broker['nativeControls'];
        assert.ok(controls.tryDrain());controls.rollback();break;
      }
      case'offline':f.store.updatePeer(f.id,{state:'offline'});break;
      case'resume':f.store.updatePeer(f.id,{state:'busy'});break;
      case'binding':{
        const {host,configHome,pid,procStart}=f.store.bindings.current(f.id)!;
        const binding=f.store.bindings.activate({host,configHome,pid,procStart},f.id,'c','换绑');
        f.store.saveEndpoint({...f.endpoint(),bindingEpoch:binding.epoch});break;
      }
      case'progressProof':case'wrongProof':case'idleProof':case'unreadable':{
        if(event==='progressProof')f.progress();
        if(event==='unreadable')appendFileSync(f.file,'{');
        f.wrong(event==='wrongProof');
        await finish!();finish=undefined;f.wrong(false);
        if(event==='unreadable')writeFileSync(f.file,f.final());
        break;
      }
      default:assert.fail(event);
    }
    assert.deepEqual(f.project(),{health:state.health,bar:state.bar},name+' '+event);
  }
  assert.equal(f.state(),name==='offline'?'busy':'ready');
  assert.equal(f.endpoint().claudeTurnSettled,undefined);
  assert.equal(f.endpoint().nativeHealth?.terminal,undefined);
});

test('配对巡检只读有限尾部，未变化的无效尾行不重复读，空闲不冒充完成或插件重载资格',async t=>{
  const f=session(t,false,false);
  f.start();f.official('idle');
  const raw=f.endpoint().nativeHealth,bytes=()=>readBytesByFamily.sessionHistory,initial=bytes();
  const completed=t.mock.method(f.broker['modOperations'],'completed');
  writeFileSync(f.file,f.row({type:'user',text:'保密正文'.repeat(120000)})+f.final(begin+3)+f.row({type:'user'},begin+4));
  t.mock.timers.tick(SILENCE_MS-30000);
  f.project();await f.runtime.checkTurnHealth();assert.equal(f.calls(),0);
  t.mock.timers.tick(30000);f.project();assert.equal(bytes(),initial);
  await f.runtime.checkTurnHealth();assert.equal(f.state(),'busy');
  assert.equal(bytes()-initial,64*1024);
  await f.runtime.checkTurnHealth();assert.equal(f.calls(),1);
  t.mock.timers.tick(30000);await f.runtime.checkTurnHealth();assert.equal(bytes()-initial,64*1024);
  appendFileSync(f.file,f.row({type:'assistant',message:{role:'assistant',content:[{type:'text',text:'保密正文'}],stop_reason:'end_turn'}}));
  t.mock.timers.tick(30000);await f.runtime.checkTurnHealth();
  assert.equal(f.state(),'ready');assert.equal(f.health(),undefined);
  assert.deepEqual(f.endpoint().nativeHealth,raw);
  assert.ok(reloadWindowBusy(f.endpoint()));assert.equal(completed.mock.callCount(),0);
  assert.doesNotMatch(f.store.rawSetting('claudeTurnObservation:'+f.id)!,/保密正文/);
  f.start();assert.equal(f.health()?.state,'running');
  f.store.unpair(f.group.id);assert.equal(f.store.rawSetting('claudeTurnObservation:'+f.id),undefined);
});

test('前台心跳、过时或异属结尾、截断与未完成工具都不能清忙，只有新进展会重置等待',async t=>{
  const f=session(t);
  f.start();t.mock.timers.tick(SILENCE_MS);
  const run=async(value:string)=>{writeFileSync(f.file,value);await f.observe()();assert.equal(f.state(),'busy');};
  f.official('busy');await run(f.final());
  f.official('idle',{pid:process.pid+1});await run(f.final());
  f.official('idle');
  for(const text of [f.final(begin),f.final(Date.now()+1),f.final(Date.now(),{isSidechain:true}),
    f.final(Date.now(),{sessionId:'另一个会话'}),f.final(Date.now(),{turnId:'旧轮次'}),
    f.row({type:'assistant',message:{role:'assistant',content:[{type:'tool_use',id:'call'}],stop_reason:'end_turn'}}),
    f.final()+f.row({type:'user',message:{content:[{type:'tool_result'}]}}),f.final()+'{"type":'])await run(text);
  assert.equal(f.health()?.progressEvidence,false);
  assert.equal(f.health()?.lastProgressAt,begin);
  f.official('busy');
  await run(f.row({type:'assistant',message:{role:'assistant',content:[{type:'thinking',thinking:'推理内容'}],stop_reason:null}}));
  assert.equal(f.health()?.state,'running');assert.equal(f.health()?.lastProgressAt,Date.now());
  t.mock.timers.tick(SILENCE_MS);assert.equal(f.health()?.state,'silent');
  f.official('idle');writeFileSync(f.file,f.final());
  await f.observe()();assert.equal(f.state(),'ready');
});

test('worker 文件保留原观察，实时工作进展、转入审批和进程换代优先于旧回执',async t=>{
  const f=session(t,true,false);
  f.start();t.mock.timers.tick(SILENCE_MS);f.lostStop();
  const file=readFileSync(f.childFile,'utf8'),record=JSON.parse(file) as ClaudeChildRecord;
  const finish=f.observe();
  atomicJson(f.childFile,{...record,human:{kind:'question',tool:'AskUserQuestion'}});
  await finish();assert.equal(f.state(),'busy');
  atomicJson(f.childFile,record);
  const second=f.observe();
  atomicJson(f.childFile,{...record,launchId:'新代次'});
  await second();assert.equal(f.state(),'busy');
  atomicJson(f.childFile,record);
  const third=f.observe();f.store.setPaused(true,f.group.id);f.store.setPaused(false,f.group.id);
  await third();assert.equal(f.state(),'busy');
  const fourth=f.observe();
  f.store.saveEndpoint({...f.endpoint(),nativeHealth:{turnId:'另一轮',source:'native-mod',turnSeq:1,state:'running',
    lastEventAt:Date.now(),lastProgressAt:Date.now(),tools:[]}});
  await fourth();assert.equal(f.state(),'busy');assert.equal(f.health()?.turnId,'另一轮');
  f.store.saveEndpoint({...f.endpoint(),nativeHealth:undefined});
  await f.observe()();assert.equal(f.state(),'ready');
  assert.equal(readFileSync(f.childFile,'utf8'),file);
  assert.equal(f.health(),undefined);
});

test('worker 流若连 result 也丢失，只有同代原生登记和本轮完整记录才能补证',async t=>{
  const f=session(t,true);
  f.start();t.mock.timers.tick(SILENCE_MS);f.official('idle');
  writeFileSync(f.file,f.final());
  const status=f.turns['status'];
  for(const change of [{turnId:'旧一轮'},{state:'running'},{tools:['未完成']},{state:'failed'},{retry:{message:'重试',since:begin}}]){
    f.turns['status']=async child=>{
      const current=await status(child);
      return{...current,health:{...current.health!,...change} as TurnHealth};
    };
    await f.observe()();assert.equal(f.state(),'busy');
  }
  f.turns['status']=status;
  await f.observe()();assert.equal(f.state(),'ready');assert.equal(f.health(),undefined);
  const worker=JSON.parse(readFileSync(f.childFile,'utf8')) as ClaudeChildRecord;
  atomicJson(f.childFile,{...worker,health:{...worker.health!,turnId:'下一轮',lastProgressAt:Date.now(),lastEventAt:Date.now()}});
  assert.equal(f.health()?.turnId,'下一轮');
});

test('读取之后仍要核对最新文件、官方登记和进程代次，成员离开即撤掉补查记录',async t=>{
  const f=session(t);
  f.start();t.mock.timers.tick(SILENCE_MS);f.lostStop();
  const processes=f.turns['processes'],tail=f.turns['tail'],read=tail.read.bind(tail);
  f.turns['processes']=async()=>['unknown'];
  await f.observe()();assert.equal(f.health()?.progressEvidence,false);
  f.turns['processes']=async()=>['dead'];
  await f.observe()();assert.equal(f.state(),'busy');
  f.turns['processes']=processes;
  const pending=f.observe();
  f.store.updatePeer(f.id,{state:'offline'});f.store.updatePeer(f.id,{state:'busy'});
  await pending();assert.equal(f.state(),'busy');
  const endpoint=f.endpoint();
  f.store.saveEndpoint({...endpoint,native:{pid:process.pid+1,procStart:'test'}});
  const calls=f.calls();await f.observe()();assert.equal(f.calls(),calls);
  f.store.saveEndpoint(endpoint);
  for(const change of [()=>f.official('busy'),()=>appendFileSync(f.file,f.row({type:'user'}))]){
    f.official('idle');
    tail.read=async(...args)=>{const result=await read(...args);change();return result;};
    await f.observe()();assert.equal(f.state(),'busy');
  }
  tail.read=read;
  appendFileSync(f.file,f.final());await f.observe()();assert.equal(f.state(),'ready');
  assert.ok(f.store.rawSetting('claudeTurnObservation:'+f.id));
  f.store.rooms.leave(f.group.id,f.id);assert.equal(f.store.rawSetting('claudeTurnObservation:'+f.id),undefined);
});

test('补查资料不完整时保留真实静默，早于会话切换的静默和网络重试均不可见',t=>{
  const f=session(t);
  f.start();
  const peer=f.store.peer(f.id),ep=f.endpoint(),raw:TurnHealth={...ep.nativeHealth!,state:'silent'};
  f.store.saveEndpoint({...ep,configHome:undefined});
  assert.equal(f.turns.view(peer,raw),raw);
  f.store.bindings.save({...f.store.bindings.current(f.id)!,contextFirstStartedAt:raw.lastEventAt+1});
  assert.equal(f.turns.view(peer,raw),undefined);
  assert.equal(f.turns.view(peer,{...raw,state:'networkRetrying'}),undefined);
});

test('worker 同轮已落盘的真实结束只核对成员状态，未核实的插件新轮次不受影响',async t=>{
  const f=session(t,true);
  f.start();
  t.mock.timers.tick(50);f.lostStop();
  const original=JSON.parse(readFileSync(f.childFile,'utf8')) as ClaudeChildRecord;
  const status=await f.turns['status'](original);
  atomicJson(f.childFile,status);
  t.mock.timers.tick(1);
  const mod:TurnHealth={source:'native-mod',turnSeq:1,turnId:'本机新一轮',state:'running',
    tools:[],lastProgressAt:Date.now(),lastEventAt:Date.now()};
  f.store.saveEndpoint({...f.endpoint(),nativeHealth:mod});
  t.mock.timers.tick(SILENCE_MS);
  await f.observe()();assert.equal(f.state(),'busy');assert.equal(f.health()?.turnId,mod.turnId);
  f.store.saveEndpoint({...f.endpoint(),nativeHealth:undefined});
  await f.observe()();assert.equal(f.state(),'ready');
  assert.deepEqual(f.health(),status.health);
});
