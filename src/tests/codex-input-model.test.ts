import assert from 'node:assert/strict';
import {appendFileSync} from 'node:fs';
import path from 'node:path';
import {test,type TestContext} from 'node:test';
import {Broker,type Adapters} from '../broker/coordinator.js';
import {codexInputScope} from '../broker/health/codex-input.js';
import {carrierActions} from '../broker/health/status-carrier.js';
import {projectStatus} from '../broker/health/status-projection.js';
import {DEFAULT_CONFIG} from '../config/defaults.js';
import {CodexAdapter} from '../hosts/codex/adapter.js';
import {Store} from '../storage/store.js';
import {HEALTH_WAKE_NOTICE,type Endpoint} from '../types.js';
import {FakeAdapter} from './support/fake-adapter.js';
import {modelTraces} from './support/model-traces.js';
import {registration} from './support/registration.js';
import {temporaryDirectory} from './support/temporary.js';

type Mode='app-server'|'embedded'|'daemon';
interface Frame {
  host:'codex';owner:'nxbridge'|'user';kind:'pair'|'room';peer:string;reason:string;turn:number;fenced:boolean;step:string;
}

function setup(t:TestContext,mode:Mode,kind:Frame['kind']){
  t.mock.timers.enable({apis:['Date'],now:Date.now()});
  const tmp=temporaryDirectory(),home=tmp.directory,file=path.join(home,'rollout-x.jsonl'),db=path.join(home,'test.db');
  function open(){
    const store=new Store(db),codex=new FakeAdapter(),claude=new FakeAdapter();
    const broker=new Broker(store,{...DEFAULT_CONFIG,implicit:'never',codexHome:home,claudeHome:home},
      {codex,claude} as unknown as Adapters,home);

    t.mock.method(broker,'pump',async()=>{});
    return{store,broker,codex};
  }
  let active=open();
  async function close(){await active.broker.stop();active.store.close();}
  t.after(async()=>{await close();await tmp.cleanup();});
  const registrationX=registration('codex','x'),app=mode==='app-server';
  Object.assign(registrationX.endpoint,{mode:app?'app-server':'embedded',nativeSession:{transcriptPath:file},
    ...(app?{runtimeId:'server'}:{}),...(mode==='daemon'?{daemon:{address:'daemon'}}:{})});
  const {store}=active,x=store.register(registrationX),id=x.id,c=store.register(registration('claude','c'));
  store.updatePeer(id,{owner:app?'nxbridge':'user',state:'ready'});
  const pair=store.pair(c.id,id);
  if(kind==='room')store.rooms.promotePair(pair.id,store.register(registration('agy','g')).id,store.rooms.room(pair.id)!.revision);
  const peer=()=>active.store.peer(id),endpoint=()=>active.store.endpoint(id)!;
  function row(type:string,payload:unknown,metadata?:unknown){
    appendFileSync(file,JSON.stringify({timestamp:new Date().toISOString(),type,payload,metadata})+'\n');
  }
  row('session_meta',{id:'x'});
  row('turn_context',{approval_policy:'on-request',approvals_reviewer:'user',sandbox_policy:{type:'workspace_write'}});
  let turn=0;
  const turnId=()=>'T'+turn;
  function hook(event:string,overrides:Record<string,unknown>={}){
    const e=endpoint();
    return active.broker.dispatch('hook',{hook_event_name:event,session_id:'x',context_key:e.pid+':'+e.procStart+':x',
      nxbridge_rule_output_started_at:Date.now(),turn_id:turnId(),transcript_path:file,...overrides});
  }
  function image(){
    row('response_item',{type:'message',role:'user',content:[{type:'input_image',image_url:'data:image/png;base64,AQ=='}]});
  }
  function native(method:string,status?:string,sender=endpoint(),id=turnId()){
    active.codex.emit('native',{address:sender.address,sender,message:{method,params:{threadId:'x',turn:{id,status}}}});
  }
  function interrupt(sender=endpoint(),id=turnId()){
    active.codex.emit('interrupted','x',sender.address,id,sender);
  }
  async function begin(event='begin'){
    const e=endpoint();turn++;
    row('event_msg',{type:'task_started',turn_id:turnId(),turn_attribution:{turn_id:turnId(),turn_trigger:'user'}});
    if(app){
      native('turn/started');
      active.codex.emit('turnStarted','x',e.address,turnId(),e);
    }else{
      if(event==='image')image();
      await hook('UserPromptSubmit',{prompt:event==='image'||event==='checkingImage'?'':'继续'});
    }
  }
  function stage(phase:string){
    const {store,broker}=active,e=endpoint();
    const incident=phase==='requestStop'?broker.managedRecovery.observe(peer(),store.cooperationFor(id)!,e):broker.managedRecovery.get(id)!;
    const old={runtimeId:e.runtimeId,endpoint:e.address,pid:e.pid,procStart:e.procStart};
    const attempt={old,decision:{work:{activeTurnIds:[turnId()]}},interruptScope:codexInputScope(store,peer(),e)};
    const stop={phase:'stop_requested',signal:phase==='requestStop'?'unsubmitted':'possibly_submitted',attempt};
    const recycle=phase==='holdStop'?{phase:'held',paused:stop}:phase==='stopped'?{phase:'stopped',attempt,drainUntil:Date.now()}:stop;
    store.setSetting('managedRecovery:'+id,{...incident,recycle});
  }
  const check=()=>active.broker['observeCodexHistory'](peer());
  const wait=()=>active.broker['codexInput'].status(peer());
  function send(reply=false){
    const {store}=active;
    if(kind==='pair')return store.accept(pair,c,'待收消息','待收',undefined,undefined,'explicit',reply).id;
    return store.rooms.accept({roomId:pair.id,senderId:c.id,callId:'待收',body:'待收消息',
      expectedRevision:store.rooms.room(pair.id)!.revision,addressees:[{peerId:id,replyRequired:reply}]}).message.id;
  }
  function read():Frame{
    const {store}=active,member=store.cooperationFor(id)!,p=peer(),pending=wait();
    const {problems}=projectStatus({room:member,members:[{...p,enabled:true,member_id:id,address:id,codex_input_wait:pending}]});
    const steps=problems.filter(p=>p.code==='codex_interrupt_unverified'||p.code==='codex_input_unverified');
    assert.ok(steps.length<=1&&steps.every(p=>p.owner==='user'&&p.member_id===id));
    const saved=store.setting<{turnId:string}>('codexInput:'+id);
    return{host:p.host as 'codex',owner:p.owner,kind:member.kind,peer:p.state,reason:p.pauseReason??'',
      turn:Number(saved?.turnId.slice(1)??0),fenced:!!pending,
      step:steps.length?(steps[0]!.code==='codex_input_unverified'?'resumeHere':'checkWindow'):''};
  }
  function change(patch:Partial<Endpoint>){active.store.saveEndpoint({...endpoint()??active.store.endpoints(id)[0]!,...patch});}
  async function step(event:string){
    switch(event){
      case 'embedded':case 'daemon':case 'app-server':return;
      case 'text':case 'image':case 'checkingImage':case 'begin':return begin(event);
      case 'blank':return hook('UserPromptSubmit',{prompt:'',turn_id:undefined});
      case 'synthetic':return hook('UserPromptSubmit',{prompt:HEALTH_WAKE_NOTICE});
      case 'subagent':return hook('UserPromptSubmit',{agent_id:'child',prompt:'继续'});
      case 'retryImage':return hook('UserPromptSubmit',{prompt:''});
      case 'completed':return hook('Stop');
      case 'lostStop':return;
      case 'terminal':
        row('event_msg',{type:'task_complete',turn_id:turnId()});
        return active.broker['runtimeHealth'].refreshCodexPermission(peer(),file,'patrol');
      case 'imageFound':image();return check();
      case 'imageAbsent':row('event_msg',{type:'task_complete',turn_id:turnId()});return check();
      case 'lateImage':row('event_msg',{type:'user_message',turn_id:'T2',images:['旧图']});return check();
      case 'check':return check();
      case 'endpoint':return change({address:'new'});
      case 'newProcess':return change({procStart:'replacement'});
      case 'verifiedHook':return hook('Interrupt');
      case 'ambiguousHook':return hook('Interrupt',{context_key:undefined});
      case 'requestStop':case 'signal':case 'holdStop':case 'stopped':return stage(event);
      case 'brokerRestart':await close();active=open();return;
      case 'adapter':return interrupt();
      case 'interrupted':native('turn/completed','interrupted');return interrupt();
      case 'lateStop':return interrupt(endpoint(),'T1');
      case 'before':return t.mock.timers.tick(299999);
      case 'ms':return t.mock.timers.tick(1);
      case 'fiveMinutes':return t.mock.timers.tick(300000);
      default:assert.fail('未覆盖事件 '+event);
    }
  }
  return{step,read,peer,endpoint,change,hook,interrupt,native,row,image,check,wait,send,active,file};
}

const cases=['image','delayedImage','imageBoundary','twoImages','recycle','recycleIdentity','ordinaryInterrupt','delayedInterrupt'];
for(const [name,frames] of modelTraces<Frame>('memberLatches')){
  if(!cases.includes(name))continue;
  test('Codex 根轮次按 Quint 回放 '+name,async t=>{
    const first=frames[0]!,f=setup(t,first.event as Mode,first.state.kind);
    if(name==='recycleIdentity')f.send();
    for(const {event,state} of frames){
      if(['text','image','begin'].includes(event)||event==='checkingImage'&&!f.wait())t.mock.timers.tick(1);
      await f.step(event);
      const {host,owner,kind,peer,reason,turn,fenced,step}=state;
      assert.deepEqual(f.read(),{host,owner,kind,peer,reason,turn,fenced,step},event);
    }
  });
}

test('图片补证越过读取边界时，后来开轮的文本和审批保持优先',async t=>{
  const f=setup(t,'embedded','pair');
  await f.step('begin');await f.step('verifiedHook');
  t.mock.timers.tick(1);
  await f.step('checkingImage');f.image();
  const receipt=f.check();
  t.mock.timers.tick(1);
  await f.step('text');await f.hook('PermissionRequest',{tool_use_id:'approval'});
  await receipt;
  assert.equal(f.peer().state,'needsHuman');
  assert.equal(f.read().turn,3);
  await f.hook('Interrupt',{turn_id:'T2'});
  await f.hook('Stop',{turn_id:'T2'});
  assert.equal(f.peer().state,'needsHuman');
  await f.step('verifiedHook');
  t.mock.timers.tick(1);
  await f.step('checkingImage');await f.hook('PermissionRequest',{tool_use_id:'waiting'});
  await f.step('imageFound');
  assert.equal(f.peer().state,'needsHuman');
  assert.equal(f.wait(),undefined);
});

test('图片核验跨协调器重启可续读，半行、工具、插件和旧图片不能解锁',async t=>{
  const f=setup(t,'daemon','room');
  await f.step('begin');await f.step('verifiedHook');
  t.mock.timers.tick(1);
  await f.hook('UserPromptSubmit',{source:'plugin',prompt:'继续',turn_id:'T2'});
  await f.hook('UserPromptSubmit',{prompt:'',turn_id:'T2',transcript_path:f.file+'.other'});
  assert.equal(f.wait(),undefined);assert.equal(f.peer().state,'paused');
  await f.step('checkingImage');
  const url='data:image/png;base64,AQ==',item={type:'message',role:'user',content:[{type:'input_image',image_url:url}]};
  f.row('response_item',{...item,role:'tool'});
  f.row('response_item',{...item,turn_id:'T1'});
  f.row('response_item',{...item,internal_chat_message_metadata_passthrough:{content_item_metadata:[{provenance:{type:'harness'}}]}});
  f.row('response_item',item,{retained_source:{id:{turn_id:'T1'}}});
  f.row('event_msg',{type:'user_message',images:[url],source:'plugin'});
  f.row('event_msg',{type:'user_message',images:[url],thread_id:'child'});
  const line=JSON.stringify({type:'event_msg',payload:{type:'user_message',local_images:['本机图片']}});
  appendFileSync(f.file,line.slice(0,-2));await f.check();
  assert.equal(f.peer().state,'paused');assert.equal(f.wait()?.kind,'image');
  await f.step('brokerRestart');
  appendFileSync(f.file,line.slice(-2)+'\n');await f.check();
  assert.equal(f.peer().state,'busy');assert.equal(f.wait(),undefined);
});

test('同址更换进程、失活和换址重连后，适配器旧通知不能影响现任',async t=>{
  const f=setup(t,'app-server','room');
  await f.step('begin');await f.step('requestStop');await f.step('signal');
  const old=f.endpoint();
  f.change({procStart:'replacement'});
  const replacement=f.endpoint();
  f.active.codex.emit('state','x','offline',old.address,old);
  f.interrupt(old);f.native('turn/completed','interrupted',old);
  assert.equal(f.peer().state,'busy');
  f.change({active:false});
  f.interrupt(replacement);
  f.active.codex.emit('state','x','ready',old.address,replacement);
  assert.equal(f.peer().state,'busy');
  f.change({active:true,address:'unix://other'});
  f.interrupt(replacement);
  f.change({address:old.address});
  f.interrupt(replacement);
  f.active.codex.emit('interrupted','x',old.address,'T1');
  assert.equal(f.peer().state,'busy');
  f.interrupt();
  assert.equal(f.peer().pauseReason,'interrupted');
});

test('停用、临时接管或同房重入期间读到的图片不能恢复原会话',async t=>{
  const f=setup(t,'daemon','room');
  await f.step('begin');await f.step('verifiedHook');
  const {store,broker}=f.active,id=f.peer().id,room=store.cooperationFor(id)!;
  for(const operation of ['disable','takeover','rejoin']){
    t.mock.timers.tick(1);
    await f.step('checkingImage');assert.equal(f.wait()?.kind,'image');
    f.image();
    const receipt=f.check();
    if(operation==='disable'){
      store.updatePeer(id,{enabled:false});store.updatePeer(id,{enabled:true});
    }else if(operation==='takeover'){
      const lease=broker['takeovers'].begin(f.peer(),f.endpoint());
      broker['takeovers']['discharge'](lease,'alive');
    }else{
      store.rooms.leave(room.id,id);store.rooms.join(room.id,id);
    }
    await receipt;await f.check();
    assert.equal(f.peer().pauseReason,'interrupted',operation);
    assert.equal(f.wait(),undefined,operation);
  }
});

test('重启未完成的暂停不能被新提示、原生终态或中断事件改写',async t=>{
  const f=setup(t,'app-server','room');
  await f.step('begin');
  f.active.store.updatePeer(f.peer().id,{state:'paused',pauseReason:'restart_incomplete'});
  f.interrupt();
  await f.hook('UserPromptSubmit',{turn_id:'T2',prompt:'继续'});
  await f.step('verifiedHook');
  assert.equal(f.peer().pauseReason,'restart_incomplete');
});

test('超大图片行跨巡检额度读取，只接受归属本人的根轮图片',async t=>{
  const f=setup(t,'embedded','pair');
  await f.step('begin');await f.step('verifiedHook');
  t.mock.timers.tick(1);await f.step('checkingImage');
  const payload={type:'message',role:'user',content:[{type:'input_image',image_url:'data:image/png;base64,'+'A'.repeat(4*1024*1024)}]};
  f.row('response_item',{...payload,internal_chat_message_metadata_passthrough:{turn_id:'T2',content_item_kinds:['user.image'],
    content_item_metadata:[{provenance:{type:'user'}}]}});
  for(let pass=0;pass<16&&f.wait();pass++)await f.check();
  assert.equal(f.peer().state,'busy');
  assert.equal(f.wait(),undefined);
});

for(const kind of ['pair','room'] as const)for(const reply of [false,true])test(
  '无法归因的中断只在影响来信或待回复任务时提醒，后继证据自动撤下 '+kind+' / '+reply,async t=>{
    const f=setup(t,'app-server',kind),{store,broker}=f.active,id=f.peer().id;
    for(const event of ['begin','requestStop','signal','ambiguousHook','fiveMinutes'])await f.step(event);
    assert.equal(f.read().step,'');
    const message=f.send(reply);
    assert.equal(f.read().step,'checkWindow');
    assert.equal(f.wait()?.work,'message');
    const before=store.rawSetting('codexInput:'+id);
    const room=store.cooperationFor(id)!;
    const hint=(blocked:boolean)=>projectStatus({room,members:[{...f.peer(),enabled:true,member_id:id,address:id,
      ...carrierActions(f.peer(),room,f.endpoint(),'background',false,blocked),codex_input_wait:f.wait()}]})
      .problems.find(p=>p.code==='codex_interrupt_unverified')!;

    const pending=hint(true),ready=hint(false);
    assert.match(pending.zh,/在它的窗口输入「继续」/);
    assert.doesNotMatch(pending.zh+pending.en,/nxbridge open/);
    for(const text of [ready.zh,ready.en])assert.ok(text.includes('nxbridge open codex --member '+id));
    assert.equal(store.rawSetting('codexInput:'+id),before);
    if(kind==='room')store.rooms.transition(store.rooms.deliveryFor(message,id)!,'contextObserved');
    else store.transition(message,'contextObserved');
    assert.equal(f.wait()?.work,reply?'reply':undefined);
    if(reply){
      t.mock.timers.tick(1);
      broker.health.read(f.endpoint().address,{id:'x',status:{type:'idle'},turns:[{id:'T1',status:'interrupted',items:[]}]});
      await f.check();
      assert.equal(f.peer().state,'busy');
    }else await f.step('begin');
    assert.equal(f.wait(),undefined);
    assert.equal(store.setting<{wait?:unknown}>('codexInput:'+id)?.wait,undefined);
  });

test('同址同进程收到旧轮的终态、状态和 Hook，后继任务仍在工作',async t=>{
  const f=setup(t,'app-server','room');
  await f.step('begin');await f.step('requestStop');await f.step('signal');
  const sender=f.endpoint();
  t.mock.timers.tick(1);await f.step('begin');
  await f.hook('Interrupt',{turn_id:'T1'});
  await f.hook('Stop',{turn_id:'T1'});
  f.native('turn/completed','interrupted',sender,'T1');f.interrupt(sender,'T1');
  f.active.codex.emit('state','x','ready',sender.address,sender,'T1');
  assert.equal(f.peer().state,'busy');
  assert.equal(f.read().turn,2);
  f.interrupt(sender);
  assert.equal(f.peer().pauseReason,'interrupted');
});

test('真实适配器的过期中断不能通过登记缓存将后继轮次改为暂停',t=>{
  const f=setup(t,'app-server','pair'),sender=f.endpoint(),{address}=sender;
  const adapter=new CodexAdapter(DEFAULT_CONFIG,f.active.broker.home);
  t.after(()=>adapter.close());
  for(const event of ['native','turnStarted','interrupted','state'])adapter.on(event,(...args)=>f.active.codex.emit(event,...args));
  const notify=(method:string,turn:object)=>adapter['notify'](address,{method,params:{threadId:'x',turn}},undefined,sender);
  notify('turn/started',{id:'A'});notify('turn/started',{id:'B'});
  notify('turn/completed',{id:'A',status:'interrupted'});
  assert.equal(adapter['nativeStates'].get(address+'|x')?.state,'busy');
  assert.equal(f.peer().state,'busy');
  notify('turn/completed',{id:'B',status:'interrupted'});
  assert.equal(f.peer().pauseReason,'interrupted');
});

for(const end of ['Stop','Interrupt'])test('内嵌房间收到同轮 '+end+' 才解除通知重试限制',async t=>{
  const f=setup(t,'embedded','room'),{store,broker}=f.active;
  const recipient=f.peer().id,room=store.cooperationFor(recipient)!.id,health=broker.deliveryHealth,id='内嵌通知';
  health.enqueue(room,recipient,{id,kind:'room:question_result',state:'pending',message:id,consumesNoticeCredit:false});
  for(let i=0;i<2;i++){
    const offer=health.prepare(room,recipient,id)!;
    health.acknowledge(room,recipient,id,'pending',undefined,offer.attemptId);
  }
  await f.step('begin');
  await f.hook(end,{turn_id:'旧轮'});
  assert.equal(health.retryHold(room,recipient,id),'notice_retry_held');
  await f.hook(end);
  assert.ok(health.prepare(room,recipient,id));
});

test('宿主上传取得文件编号的图片也能恢复，只有同轮完成才能空闲',async t=>{
  const f=setup(t,'embedded','room');
  await f.step('begin');await f.step('verifiedHook');
  t.mock.timers.tick(1);await f.step('checkingImage');
  f.row('response_item',{type:'message',role:'user',content:[{type:'input_image',file_id:'native-upload'}]});
  await f.check();
  assert.equal(f.peer().state,'busy');
  await f.step('completed');
  assert.equal(f.peer().state,'ready');
});
