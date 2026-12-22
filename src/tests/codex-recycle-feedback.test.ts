import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import path from 'node:path';
import test,{type TestContext} from 'node:test';
import {Broker,type Adapters} from '../broker/coordinator.js';
import {recycleRecipients,recycleFeedbackView} from '../broker/recovery/codex-recycle-feedback.js';
import type {CodexRecycleOperation} from '../broker/recovery/codex-recycle.js';
import {DEFAULT_CONFIG} from '../config/defaults.js';
import {AgyAdapter} from '../hosts/agy/adapter.js';
import {codexRestartProfilePath} from '../hosts/codex/codex-restart-profile.js';
import {codexRecycleRuntimeGeneration,inspectCodexRecycleLaunch} from '../hosts/codex/codex-recycle.js';
import {saveManagedRuntime,type ManagedRuntime} from '../hosts/managed-runtimes.js';
import {managedMarker} from '../install/installation.js';
import {generationFormat,processIdentity} from '../process/process.js';
import {atomicJson} from '../shared/files.js';
import {readModReadReceipt} from '../integration/mod/mod-read-receipt.js';
import {modelRecoveryResult,modelStatus} from '../integration/mcp/model-output.js';
import {memberRecoveryHostingLines,type StatusProblem} from '../integration/room-copy.js';
import {mod as runMod,type ModExecution} from '../integration/mod/mod-control.js';
import {Store} from '../storage/store.js';
import {pruneRecycleFeedback,type RecycleFeedback} from '../storage/recycle-feedback.js';
import type {Peer} from '../types.js';
import {lifecycle} from './support/broker-fixture.js';
import {composerAuthority} from './support/composer.js';
import {differentGeneration} from './support/process-generation.js';
import {FakeAdapter} from './support/fake-adapter.js';
import {harness} from './support/mod-harness.js';
import {modelTraces} from './support/model-traces.js';
import {registration} from './support/registration.js';
import {temporaryDirectory} from './support/temporary.js';

interface Display {stored:number[];feedback:number[];issued:number[];shown:number[];required:number[]}
interface View {native_feedback?:string[];stuck_session_result?:unknown;problems?:{code?:string;zh:string;en:string;message_ids?:string[]}[]}
interface Reply {user_text?:string;feedback_current?:boolean}

async function setup(t:TestContext,room:boolean){
  const tmp=temporaryDirectory(),home=tmp.directory;
  const open=()=>{
    const codex=Object.assign(new FakeAdapter(),{recycleHost:()=>({})});
    const agy=new AgyAdapter(home,{},async()=>{throw Error('测试不启动宿主');});
    const service=new Broker(new Store(path.join(home,'feedback.db')),{...DEFAULT_CONFIG,implicit:'never',
      claudeHome:home,codexHome:home,claudeBinary:process.execPath,codexBinary:process.execPath},
      {codex,claude:new FakeAdapter(),agy} as unknown as Adapters,home);
    service.installRoomSupport();return service;
  };
  let broker=open(),store=broker.store;
  const close=async()=>{await broker.stop();store.close();};
  t.after(async()=>{await close();await tmp.cleanup();});
  const input=registration('claude','c');
  Object.assign(input.endpoint,{configHome:home,nativeSession:{interactive:true}});
  const c=store.register(input),target=store.register(registration('codex','x'));
  const x=store.updatePeer(target.id,{owner:'nxbridge',state:'ready'});
  const fresh={runtimeId:randomUUID(),endpoint:'ws://127.0.0.1:12346',pid:222,procStart:'replacement'};
  store.saveEndpoint({...store.endpoint(x.id)!,...fresh,address:fresh.endpoint,configHome:home});
  const group=room?store.rooms.create([c.id,x.id]):store.pair(c.id,x.id);
  const key='codexRecycleFeedback:'+c.id,legacy='codexRecycleUserLine:'+c.id;
  const rows=()=>store.setting<RecycleFeedback[]>(key)??[];
  const authorize=()=>composerAuthority(broker,{host:'claude',sessionId:store.peer(c.id).sessionId!,callId:randomUUID()});
  let authority=await authorize();
  const issued:number[]=[],shown:number[]=[],ids=new Map<number,string>(),messages=new Map<number,string>();
  const incidents=new Map<string,number>();
  const actor=()=>authority.actor;
  const other=()=>{
    const agy=store.register(registration('agy','other'));
    store.rooms.join(group.id,agy.id);
    return agy;
  };
  const post=(sender:Peer)=>{
    const message=store.rooms.accept({roomId:group.id,senderId:sender.id,callId:randomUUID(),body:'核对过再补发',
      expectedRevision:store.rooms.room(group.id)!.revision,addressees:[{peerId:x.id,replyRequired:false}]}).message;
    const copy=store.rooms.deliveryFor(message.id,x.id)!;
    assert.ok(store.rooms.claim(copy,'original',0));
    assert.ok(store.rooms.transition(copy,'unknown',{expected:{attempts:1,epoch:'original'}}));
    return message.id;
  };
  const resolve=(id:number)=>{
    const copy=store.rooms.deliveryFor(messages.get(id)!,x.id)!;
    assert.ok(store.rooms.transition(copy,'contextObserved',{expected:copy}));
  };

  async function finish(id:number,by:'user'|'auto'|'partner',sender?:Peer){
    const engine=broker.managedRecovery,control=lifecycle(broker).codexRecycle;
    if([...incidents.values()].includes(id)){await control.advance(x);return;}
    const incident=engine.observe(x,store.cooperationFor(x.id)!,store.endpoint(x.id));
    incidents.set(incident.id,id);
    const at=Date.now(),revision=randomUUID();
    const acceptance=by==='auto'?undefined:{by,incidentId:incident.id,evidenceRevision:revision,reason:'已确认'};
    const uncertain=sender?[{id:post(sender),senderId:sender.id,attempts:1}]:[];
    if(uncertain.length)messages.set(id,uncertain[0]!.id);
    const ready:CodexRecycleOperation={phase:'ready',finalized:false,step:randomUUID(),trigger:'native_thread_wedged',fresh,
      attempt:{id:randomUUID(),at,stopDeadline:at,acceptance,old:{...fresh,runtimeId:randomUUID(),pid:111},
        profile:{sourceId:'old',sessionId:x.sessionId!,file:'fixture',settingsKey:'original'},
        decision:{revision,facts:'confirmed',work:{activeTurnIds:[],progress:'idle',unresolved:[],roles:[]},
          since:at,noticeId:randomUUID(),autoEligible:!acceptance},
        ledger:{held:[],uncertain,recipients:recycleRecipients(store,group.id,x.id,store.cooperationMembers(group.id).map(id=>store.peer(id)))}}};
    engine.updateRecycle(incident,undefined,ready);
    await control.advance(x,acceptance);
    const stage=engine.get(x.id)?.recycle;
    assert.ok(stage?.phase==='ready'&&stage.finalized,JSON.stringify(stage));
    const toast=rows().find(row=>row.incidentId===incident.id)?.toast;
    if(toast)ids.set(id,toast.id);
  }
  const dispatch=(input:object)=>broker.dispatch('native-user.status',{actor:actor(),source:'mod',
    credential:authority.composer_credential,...input}) as Promise<Reply>;
  const take=(id:number,input:object={})=>dispatch({feedback_id:ids.get(id)??randomUUID(),...input});
  const status=()=>broker.status(actor()) as View;
  const modRead=async(operation:'status'|'monitor'='status')=>broker['modRead'](actor(),operation,
    readModReadReceipt(home,authority.composer_credential),store.endpoint(c.id)!.epoch) as Promise<View>;
  const loadMod=async()=>{
    const mod=await harness();
    mod.response('control-open',{credential:authority.composer_credential,composer:true});
    mod.response('context-start',{registered:true,owner:'user'});
    await mod.run('session.start',{isInteractive:true});
    return mod;
  };
  let mod=await loadMod(),flight:((lost:boolean)=>Promise<void>)|undefined;

  async function claim(id:number,old=false){
    const feedback_id=ids.get(id);
    if(!feedback_id||flight||!status().native_feedback?.includes(feedback_id)){
      assert.equal((await take(id)).user_text,undefined);return;
    }
    const before=mod.toasts.length;
    let ready!:()=>void,release!:(lost:boolean)=>void;
    const received=new Promise<void>(resolve=>{ready=resolve;});
    const held=new Promise<boolean>(resolve=>{release=resolve;});
    mod.response('status',{paired:true,partner:{state:'ready'},native_feedback:[feedback_id]});
    mod.response('native-user-status',async(input:{feedback_id?:string;feedback_check?:string;read_credential:unknown})=>{
      const value=await dispatch({credential:input.read_credential,feedback_id:input.feedback_id,feedback_check:input.feedback_check});
      if(input.feedback_check)return value;
      assert.equal(input.feedback_id,feedback_id);assert.ok(value.user_text);
      issued.push(id);ready();
      if(await held)return{};

      return old?{user_text:value.user_text}:value;
    });
    const tick=mod.tick('status');
    await Promise.race([received,tick.then(()=>assert.fail('Mod 未领取反馈 '+JSON.stringify(mod.logs)))]);
    flight=async lost=>{
      release(lost);await tick;
      for(const line of mod.toasts.slice(before)){assert.match(line,/恢复/);shown.push(id);}
      flight=undefined;
    };
  }
  const number=(id:string)=>[...ids].find(([,value])=>id===value)?.[0];
  const checkRead=(view:View)=>{
    assert.equal(view.stuck_session_result,undefined);
    assert.deepEqual(view.native_feedback??[],recycleFeedbackView(store,store.peer(c.id)).ids);
  };
  const display=()=>{
    const view=recycleFeedbackView(store,store.peer(c.id));
    const pending=rows().flatMap(row=>row.toast?.line?[number(row.toast.id)]:[]);
    const required=view.checks.map(check=>[...messages].find(([,message])=>check.messageIds.includes(message))?.[0]);
    if(store.peer(c.id).sessionId===c.sessionId){
      const own=status();checkRead(own);
      const checks=own.problems?.filter(row=>row.code==='codex_recycle_delivery')??[];
      assert.equal(checks.length,required.length?1:0,'同一发件人只显示一条核对提醒');
      assert.deepEqual(checks.flatMap(row=>row.message_ids??[]).sort(),view.checks.flatMap(row=>row.messageIds).sort());
      for(const id of required){
        const message=messages.get(id!)!;
        assert.ok(checks.some(row=>row.en.includes(message)&&row.message_ids?.includes(message)));
        assert.ok(checks.every(row=>!row.zh.includes(message)));
      }
    }
    return{issued,shown,feedback:view.ids.map(number),required,stored:store.setting(legacy)?[1]:pending};
  };
  return{get store(){return store;},get broker(){return broker;},home,c,x,group,key,legacy,actor,ids,finish,resolve,take,rows,display,modRead,checkRead,status,
    async modFeedback(fields:object){
      const endpoint=store.endpoint(c.id)!,pid=endpoint.pid!,procStart=endpoint.procStart!;
      const execution:ModExecution={home,configHome:home,identity:{pid,native:{pid,parentPid:1,name:'claude',startedAt:procStart},
        record:{sessionId:c.sessionId!,cwd:home,procStart}},request:broker.dispatch.bind(broker) as ModExecution['request']};
      const result=await runMod({operation:'native-user-status',inbox:endpoint.address,sessionId:c.sessionId,
        binding:actor().binding,mod_revision:endpoint.modRevision,read_credential:authority.composer_credential,
        nativeSession:endpoint.nativeSession,...fields},execution) as {value:Reply};
      return result.value;
    },
    async apply(event:string){
      switch(event){
        case'pairWindow':case'roomWindow':break;
        case'user':case'second':await finish(event==='user'?1:2,'user');break;
        case'auto':await finish(1,'auto');break;
        case'attention':await finish(1,'auto',c);break;
        case'secondAttention':await finish(2,'partner',c);break;
        case'otherRecipient':await finish(1,'auto',other());break;
        case'unrelated':other();break;
        case'legacy':store.setSetting(legacy,{pairId:group.id,incidentId:randomUUID(),line:'旧反馈'});break;
        case'admit':{
          const id=status().native_feedback?.[0];if(id)await claim(number(id)!);break;
        }
        case'claimFirst':case'oldClaim':case'claimSecond':await claim(event==='claimSecond'?2:1,event==='oldClaim');break;
        case'toast':case'lostReply':await flight?.(event==='lostReply');break;
        case'reload':await flight?.(true);authority=await authorize();mod=await loadMod();break;
        case'restart':await close();broker=open();store=broker.store;pruneRecycleFeedback(store);break;
        case'patrol':pruneRecycleFeedback(store);break;
        case'status':checkRead(status());break;
        case'oldModRead':case'modRead':checkRead(await modRead());break;
        case'mcp':assert.equal((await take(1,{source:'mcp',credential:undefined})).user_text,undefined);break;
        case'disabled':
          store.updatePeer(c.id,{enabled:false});assert.equal((await take(1)).user_text,undefined);
          store.updatePeer(c.id,{enabled:true});break;
        case'staleRecipient':
          await assert.rejects(take(1,{actor:{...actor(),binding:{...actor().binding,epoch:randomUUID()}}}),{code:'stale_context'});break;
        case'rollback':{
          const save=store.setSetting.bind(store);
          const injected=t.mock.method(store,'setSetting',(k:string,value:unknown)=>{save(k,value);if(k===key)throw Error('中断领取事务');});
          try{await assert.rejects(take(1),/中断领取事务/);}finally{injected.mock.restore();}
          break;
        }
        case'promote':store.rooms.adoptPair(group.id,store.rooms.room(group.id)!.revision);break;
        case'leave':store.rooms.leave(group.id,c.id);break;
        case'rejoin':store.rooms.join(group.id,c.id);break;
        case'replace':store.rooms.leave(group.id,x.id);store.rooms.join(group.id,x.id);break;
        case'session':assert.equal(store.register({...input,sessionId:'another',contextStart:true,contextReason:'switch'}).id,c.id);break;
        case'resolved':case'resolvedSecond':resolve(event==='resolved'?1:2);break;
        default:assert.fail('未处理的回放事件 '+event);
      }
    }};
}

for(const phase of ['preflight','launch_requested','verifying','submitted','ready'] as const)
test('升房或归档后重开账本，回收仅核销旧操作，不重发原请求 '+phase,async t=>{
  let now=Date.now();t.mock.method(Date,'now',()=>now);
  const f=await setup(t,false),{home,x,group,store}=f,ep=store.endpoint(x.id)!;
  const engine=f.broker.managedRecovery,incident=engine.observe(x,store.cooperationFor(x.id)!,ep);
  const old={runtimeId:ep.runtimeId!,endpoint:ep.address,pid:ep.pid!,procStart:ep.procStart!};
  const attempt={at:now,stopDeadline:now+15000,id:randomUUID(),old,ledger:{held:[],uncertain:[]},
    profile:{sourceId:old.runtimeId,sessionId:x.sessionId!,file:'original',settingsKey:'original'},
    decision:{revision:randomUUID(),noticeId:randomUUID(),facts:'original',work:{activeTurnIds:[],progress:'idle' as const,roles:[],unresolved:[]},since:now,autoEligible:true}};
  const launch={runtimeId:randomUUID()},owner=managedMarker(home);
  const current=(await processIdentity(process.pid)).startedAt;
  const runtime:ManagedRuntime={id:launch.runtimeId,endpoint:'ws://127.0.0.1:12347',peerId:x.id,sessionId:x.sessionId!,
    owner,kind:'owned',configHome:home,state:'ready',dedicated:true,createdAt:now,launchSettled:false,
    pid:process.pid,procStart:differentGeneration(current),generationFormat};
  saveManagedRuntime(home,runtime);
  const fresh=codexRecycleRuntimeGeneration(runtime);
  const step={step:randomUUID(),trigger:'native_thread_wedged' as const};
  const stage:CodexRecycleOperation=phase==='preflight'?{...step,phase,basis:attempt}:
    phase==='ready'?{...step,phase,attempt,fresh,finalized:false}:
    phase==='launch_requested'?{...step,phase,attempt,launch}:
    {...step,phase:'verifying',attempt,fresh,launch,resumeSubmitted:phase==='submitted'};
  if(phase==='verifying')engine.claim(incident);
  engine.updateRecycle(incident,undefined,stage);
  if(phase==='submitted'||phase==='preflight'){
    store.unpair(group.id);store.restorePair(group.id);
  }else store.rooms.adoptPair(group.id,store.rooms.room(group.id)!.revision);
  await f.apply('restart');
  const {broker}=f,control=lifecycle(broker).codexRecycle;
  assert.ok(broker.managedRecovery.get(x.id)?.detached);
  assert.equal(lifecycle(broker).recoveryStatus(x),undefined);
  const reserved=phase!=='preflight'&&phase!=='ready';
  assert.equal(control.fenced(x.id),reserved);
  if(!reserved){
    assert.equal(broker.managedRecovery.get(x.id)?.state,'closed');
    return;
  }
  const tick=async()=>{now+=5000;await lifecycle(broker).schedulePairedRecovery(x.id,false);};
  Object.assign(broker.adapters.codex,{recycleHost:()=>assert.fail('不得沿用旧资格'),
    inspectRecycleLaunch:async()=>({kind:'matched',fresh,sourceId:old.runtimeId})});
  await tick();
  assert.ok(control.fenced(x.id),'仅有活进程，缺失档案不能移交');
  atomicJson(codexRestartProfilePath(home,x.id),{version:1,owner,peerId:x.id});
  await tick();assert.ok(control.fenced(x.id),'档案损坏时继续保管原预约');
  atomicJson(codexRestartProfilePath(home,x.id),{version:1,owner,peerId:x.id,sourceId:old.runtimeId,pid:old.pid,procStart:old.procStart,
    configHome:home,recycle:true,profile:{sessionId:x.sessionId,verified:true,complete:true,settings:{}}});
  await tick();
  if(phase==='submitted'){
    assert.ok(control.fenced(x.id),'已提交的恢复不能交给普通启动');
    Object.assign(broker.adapters.codex,{inspectRecycleLaunch:inspectCodexRecycleLaunch.bind(undefined,home)});
    saveManagedRuntime(home,{...runtime,pid:undefined,procStart:undefined});
    await tick();assert.ok(control.fenced(x.id),'无代次、无容器退出证明');
    saveManagedRuntime(home,{...runtime,endpoint:'ws://127.0.0.1:12348',launchSettled:true});
    await tick();assert.ok(control.fenced(x.id),'其他代次已退出不能解除原预约');
    saveManagedRuntime(home,{...runtime,wrapperPid:process.pid,wrapperProcStart:current,wrapperGenerationFormat:generationFormat});
    await tick();assert.ok(control.fenced(x.id),'监督进程还在');
    saveManagedRuntime(home,{...runtime,wrapperPid:process.pid,wrapperProcStart:runtime.procStart,wrapperGenerationFormat:generationFormat});
    await tick();
  }
  assert.equal(control.fenced(x.id),false);
  if(phase==='verifying'){
    const pending=broker.managedRecovery.get(x.id)!;
    assert.equal(pending.state,'unknown');assert.equal(pending.recycle,undefined);
    const next=broker.managedRecovery.observe(x,f.store.cooperationFor(x.id)!,f.store.endpoint(x.id));
    assert.notEqual(next.id,incident.id);assert.equal(next.state,'unknown');
    assert.equal(next.attempts.at(-1)?.id,incident.attempts.at(-1)?.id);
    assert.equal(broker.managedRecovery.due(next),true,'新范围允许复核原尝试');
    assert.throws(()=>broker.managedRecovery.claim(next),{code:'recovery_uncertain'});
  }else assert.equal(broker.managedRecovery.get(x.id)?.state,'closed');
  assert.equal(f.store.endpoint(x.id)?.runtimeId,old.runtimeId,'核销旧操作不替新范围接入');
  assert.deepEqual(f.rows(),[]);
});

for(const room of [false,true])test('重开协调器只核验原停止，等待提示随积压出现，信号和启动均不重放 '+room,async t=>{
  let now=Date.now();t.mock.method(Date,'now',()=>now);
  const f=await setup(t,room),{x,c,group}=f,ep=f.store.endpoint(x.id)!;
  const engine=f.broker.managedRecovery,incident=engine.observe(x,f.store.cooperationFor(x.id)!,ep);
  const old={runtimeId:ep.runtimeId!,endpoint:ep.address,pid:ep.pid!,procStart:ep.procStart!};
  const start=now;
  engine.updateRecycle(incident,undefined,{phase:'stop_requested',step:randomUUID(),trigger:'native_thread_wedged',signal:'possibly_submitted',
    attempt:{at:now,stopDeadline:now+15000,id:randomUUID(),old,ledger:{held:[],uncertain:[]},
      profile:{sourceId:old.runtimeId,sessionId:x.sessionId!,file:'original',settingsKey:'original'},
      decision:{revision:randomUUID(),noticeId:randomUUID(),facts:'original',work:{activeTurnIds:[],progress:'idle',roles:[],unresolved:[]},since:now,autoEligible:true}}});
  await f.apply('restart');
  const {broker,store}=f,members=lifecycle(broker);
  let calls=0,dead=false;
  Object.assign(broker.adapters.codex,{recycleHost:()=>({
    inspectOld:async(proof:typeof old)=>{assert.deepEqual(proof,old);calls++;return dead?'dead':'unknown';},
    stop:async()=>assert.fail('重放停止'),retireOld:async()=>{},
    prepareLaunch:async()=>({runtimeId:'next'}),inspectLaunch:async()=>({kind:'unknown'}),
    launch:async()=>assert.fail('重复启动'),
  })});
  const tick=async()=>{assert.equal(await members.schedulePairedRecovery(x.id,false),true);};
  const status=()=>members.recoveryStatus(x)!;
  const rows=()=>((broker.status(f.actor()) as {problems:StatusProblem[]}).problems)
    .filter(r=>r.member_id===x.id&&r.code==='codex_recycle_waiting');
  now+=299999;await tick();
  assert.equal(calls,1);assert.ok(rows()[0]?.quiet);
  assert.throws(()=>members.assertOpenAllowed(x),{code:'restart_in_progress'});
  now++;assert.equal(status().user_step,undefined);
  if(room)store.rooms.accept({roomId:group.id,senderId:c.id,callId:randomUUID(),body:'暂存消息',
    expectedRevision:store.rooms.room(group.id)!.revision,addressees:[{peerId:x.id,replyRequired:false}]});
  else store.accept(store.pairFor(c.id)!,c,'暂存消息','pending');
  const exit=room?'nxbridge room leave --room '+group.id+' --member '+x.id:'nxbridge unpair --member '+x.id;
  for(const [elapsed,age] of [[300000,'5 分钟'],[3600000,'1 小时'],[172799999,'47 小时'],[172800000,'2 天']] as const){
    now=start+elapsed;await tick();
    const view=status(),lines=rows();
    assert.equal(lines.length,1);assert.equal(lines[0]!.quiet,false);
    assert.equal(lines[0]!.since,start);assert.ok(lines[0]!.zh.includes(age));
    assert.ok(view.user_step?.includes(exit));assert.ok(lines[0]!.en.includes(exit));
    assert.doesNotMatch(JSON.stringify(modelRecoveryResult({recovery:view})),/先不重开|已等|另开|codex resume/);
    assert.doesNotMatch(JSON.stringify(modelStatus(broker.status(f.actor()))),/先不重开|已等|另开|codex resume/);
    assert.deepEqual(memberRecoveryHostingLines({host:x.host,owner:x.owner,recovery:view}),[view.user_step]);
  }
  now+=5000;dead=true;await tick();
  assert.equal(broker.managedRecovery.get(x.id)?.recycle?.phase,'held');
  assert.equal(rows()[0]?.since,now);assert.ok(rows()[0]?.quiet);
  assert.equal(status().user_step,undefined);
  const notices=()=>broker.deliveryHealth.peek(group.id,c.id).filter(row=>row.kind?.includes('codex_recycle_held:'));
  assert.deepEqual(notices(),[]);
  now+=300000;await tick();
  const [notice]=notices();
  assert.ok(notice);assert.equal(notice.wake,false);assert.equal(notice.wakeWhenIdle,undefined);
  assert.doesNotMatch(notice.message,/User action needed|tell the user|codex resume|nxbridge open/i);
});

for(const room of [false,true])test('原窗口回收确认遇到进程清单缺失，状态随原期限由静默转为自动检查再转为手动操作 '+room,async t=>{
  let now=Date.now();t.mock.method(Date,'now',()=>now);
  const f=await setup(t,room),{broker,x,store}=f;
  const engine=broker.managedRecovery,ep=store.endpoint(x.id)!;
  const incident=engine.observe(x,store.cooperationFor(x.id)!,ep),revision=randomUUID();
  engine.updateRecycle(incident,undefined,{phase:'awaiting_partner',step:randomUUID(),trigger:'native_thread_wedged',basis:{
    old:{runtimeId:ep.runtimeId!,endpoint:ep.address,pid:ep.pid!,procStart:ep.procStart!},
    profile:{sourceId:ep.runtimeId!,sessionId:x.sessionId!,file:'original',settingsKey:'original'},
    decision:{revision,noticeId:randomUUID(),facts:'original',work:{activeTurnIds:['turn'],progress:'stalled',roles:[],unresolved:[]},
      since:now-600000,autoEligible:false,noticePosted:true}}});
  Object.assign(broker.adapters.codex,{recycleHost:()=>({observe:async()=>({kind:'held',code:'process_census_incomplete',reason:'清单暂缺'})})});
  const result=await broker.dispatch('partner.recover',{actor:f.actor(),target_member_id:x.id,action:'recycle',
    incident_id:incident.id,evidence_revision:revision,reason:'approved'}) as {incident?:unknown;message?:string};
  assert.match(result.message??'',/accepted/);
  assert.doesNotMatch(JSON.stringify(result.incident),/requester/);
  const saved=engine.get(x.id)?.recycle;
  assert.ok(saved?.phase==='awaiting_partner');
  assert.equal(saved.basis.acceptance?.requester?.sessionId,f.c.sessionId);
  const since=now;
  for(const elapsed of [299999,300000,1799999,1800000]){
    now=since+elapsed;
    const raw=broker.status(f.actor()) as {problems:StatusProblem[]};
    const rows=raw.problems.filter(row=>row.member_id===x.id&&row.code?.startsWith('codex_recycle_census'));
    assert.equal(rows.length,1);
    const expired=elapsed>=1800000,quiet=elapsed<300000;
    assert.equal(rows[0]!.owner,expired?'user':'auto');
    assert.equal(!!rows[0]!.quiet,quiet);
    const recovery=lifecycle(broker).recoveryStatus(x)!;
    assert.ok('recycle' in recovery&&recovery.recycle);
    assert.equal(recovery.since,since);assert.equal(recovery.recycle?.action,undefined);
    const lines=memberRecoveryHostingLines({host:x.host,owner:x.owner,recovery});
    assert.equal(lines.length,quiet?0:1);
    if(!quiet)assert.ok(lines[0]!.includes(expired?'nxbridge open codex --member '+x.id:'自动重查'));
    const model=JSON.stringify(modelStatus(raw));
    assert.doesNotMatch(model,/查清|自动重查|作废/);
    const preview=modelRecoveryResult({recovery});
    assert.match(preview.recovery!.user_step!,expired?/consent expired/:/incomplete process list/);
    assert.doesNotMatch(JSON.stringify(preview),/查清|自动重查|作废/);
  }
  assert.deepEqual(engine.get(x.id)?.recycle,saved);
  const {basis,trigger,observationGap}=saved;
  const attempt={...basis,id:randomUUID(),at:now,stopDeadline:now+15000,ledger:{held:[],uncertain:[]}};
  engine.updateRecycle(incident,saved,{phase:'stop_requested',step:randomUUID(),trigger,signal:'unsubmitted',attempt,observationGap});
  assert.throws(()=>lifecycle(broker).assertOpenAllowed(x),{code:'restart_in_progress'});
  const blocked=lifecycle(broker).recoveryStatus(x)!;
  assert.equal(blocked.user_step,undefined);
  assert.ok('status_text' in blocked&&blocked.status_text);
  assert.match(blocked.status_text.en,/consent expired/);
  assert.doesNotMatch(JSON.stringify(blocked),/nxbridge open/);
});

test('原生审批反馈和回收提示共用入口，已领取或过期的编号不能领取另一条',async t=>{
  const f=await setup(t,true);
  await f.apply('user');
  const id=randomUUID(),sessionId=f.c.sessionId,membershipId=f.store.cooperationFor(f.c.id)!.membershipId;
  f.store.setSetting('nativeFeedback:'+f.c.id,[{id,sessionId,membershipId,until:Date.now()+60_000,text:'审批已结束'}]);
  const feedback_id=f.ids.get(1)!;
  const ids=[id,feedback_id];
  assert.deepEqual((await f.modRead()).native_feedback,ids);
  assert.deepEqual(f.status().native_feedback,ids);
  assert.equal((await f.modRead('monitor')).native_feedback,undefined);
  assert.equal((f.broker.status() as View).native_feedback,undefined);
  assert.deepEqual(f.status().native_feedback,ids);
  await assert.rejects(f.take(1,{credential:undefined}),{code:'composer_unverified'});
  await assert.rejects(f.modFeedback({feedback_id,agentId:'child'}),{code:'subagent_denied'});
  assert.equal((await f.modFeedback({feedback_check:feedback_id})).feedback_current,false);
  const grant=await f.modFeedback({feedback_id});
  assert.match(grant.user_text!,/按你的要求/);
  assert.equal((await f.modFeedback({feedback_id})).user_text,undefined);
  assert.equal((await f.modFeedback({feedback_check:feedback_id})).feedback_current,true);
  assert.deepEqual(f.status().native_feedback,[id]);
  assert.equal((await f.modFeedback({feedback_id:id})).user_text,'审批已结束');
  assert.equal(f.status().native_feedback,undefined);
});

test('同一结果只发给有凭据的原生用户窗口，收件人重入及后台活动都不能冒领',async t=>{
  const f=await setup(t,true);
  await f.apply('attention');
  const ep=f.store.endpoint(f.c.id)!;
  f.store.saveEndpoint({...ep,nativeSession:{interactive:false}});
  assert.equal(f.status().native_feedback,undefined);assert.equal((await f.take(1)).user_text,undefined);
  f.store.saveEndpoint(ep);
  const outcomes=await Promise.all([f.take(1),f.take(1)]);
  assert.equal(outcomes.filter(r=>r.user_text).length,1);
  const global=f.broker.status() as View;
  assert.equal(global.problems?.filter(r=>r.code==='codex_recycle_delivery').length,1);
  const partner=f.broker.status({host:'codex',sessionId:f.x.sessionId!,callId:randomUUID()}) as View;
  assert.equal(partner.problems?.some(r=>r.code==='codex_recycle_delivery'),false);
  f.store.saveEndpoint({...ep,nativeSession:{interactive:false}});
  await f.apply('second');
  assert.equal(f.rows().length,1);
  f.store.saveEndpoint(ep);
  await f.apply('leave');await f.apply('rejoin');
  assert.deepEqual(f.rows(),[]);
});

test('回收反馈在墙钟回拨、投递结算、归档恢复和后台会话往返后均不能复活',async t=>{
  let now=Date.now();t.mock.method(Date,'now',()=>now);
  const f=await setup(t,false);
  await f.apply('user');await f.apply('status');
  now-=1000;
  assert.equal((await f.take(1)).user_text,undefined);
  pruneRecycleFeedback(f.store);now+=1000;
  assert.equal(f.status().native_feedback,undefined);
  await f.apply('second');
  f.store.unpair(f.group.id);f.store.restorePair(f.group.id);
  assert.deepEqual(f.rows(),[]);
  now+=5000;
  await f.finish(3,'auto',f.c);f.resolve(3);
  assert.equal(f.status().native_feedback,undefined);assert.equal((await f.take(3)).user_text,undefined);
  await f.finish(4,'user');assert.ok(f.ids.has(4));
  f.store.updatePeer(f.x.id,{sessionId:'changed'});f.store.updatePeer(f.x.id,{sessionId:f.x.sessionId});
  assert.deepEqual(f.rows(),[]);
});

test('原信重新投递不能让上一轮回收提醒和核对步骤重新出现',async t=>{
  const f=await setup(t,false);
  await f.apply('attention');
  const original=f.rows()[0]!.uncertain[0]!;
  f.store.retryPair(original.id);
  assert.ok(f.store.claim(original.id));
  assert.equal(f.store.message(original.id).attempts,original.attempts+1);
  assert.deepEqual(f.display().required,[]);
  assert.equal(f.status().native_feedback,undefined);assert.equal((await f.take(1)).user_text,undefined);
  await f.apply('patrol');assert.deepEqual(f.rows(),[]);
});

test('旧反馈按原写入时刻判龄，升级不会重置过期时间或猜测尚未展示',async t=>{
  let now=Date.now();t.mock.method(Date,'now',()=>now);
  const f=await setup(t,false);
  await f.apply('legacy');
  now+=300000;
  const recent='codexRecycleUserLine:'+f.x.id;
  f.store.setSetting(recent,{line:'近期旧反馈'});
  const unverified=()=>f.store.events().filter(event=>event.type==='codex.recycle.feedback_unverified').map(event=>event.data);
  await f.apply('patrol');await f.apply('patrol');
  assert.deepEqual(unverified(),[{at:now,recipientId:f.x.id}]);
  assert.deepEqual(f.store.settingKeys('codexRecycleUserLine'),[]);
  assert.equal(f.status().native_feedback,undefined);
});

test('Mod 在墙钟回到原值后仍按实际经过时间拒绝迟到的领取回包',async t=>{
  let elapsed=0;t.mock.method(performance,'now',()=>elapsed);
  const f=await setup(t,false);
  await f.apply('user');await f.apply('admit');
  elapsed+=300000;
  await f.apply('toast');
  assert.deepEqual(f.display(),{stored:[],feedback:[],issued:[1],shown:[],required:[]});
});

const times=new Map<string,number>([['before',299999],['ms',1],['delay',300000],['rewind',-600000]]);
for(const [name,frames] of modelTraces<{notice:Display[]}>('recycleWorkload')){
  if(!frames[0]!.state.notice.length)continue;
  test('Quint 回放回收反馈 '+name,async t=>{
    let now=Date.now(),elapsed=0;
    t.mock.method(Date,'now',()=>now);t.mock.method(performance,'now',()=>elapsed);
    const f=await setup(t,frames[0]!.event==='roomWindow');
    for(const [index,{event,state}] of frames.entries()){
      const dt=times.get(event);
      if(dt){now+=dt;elapsed+=Math.max(0,dt);}
      else await f.apply(event);
      assert.deepEqual(f.display(),state.notice[0],name+' '+index+' '+event);
    }
  });
}
