import assert from 'node:assert/strict';
import {mkdirSync,renameSync,symlinkSync,unlinkSync,writeFileSync} from 'node:fs';
import path from 'node:path';
import test,{type TestContext} from 'node:test';
import {Broker} from '../broker/coordinator.js';
import {projectStatus} from '../broker/health/status-projection.js';
import {managedRecoveryKey} from '../broker/recovery/managed-recovery.js';
import {sessionHistoryKey} from '../broker/recovery/session-history.js';
import {recoveredTranscript} from '../broker/recovery/takeover-transcript.js';
import {BridgeError} from '../shared/errors.js';
import {QUIET_MS} from '../shared/status-visibility.js';
import type {StatusProblem} from '../integration/room-copy.js';
import {formatGlobalStatus,formatStatus} from '../integration/mcp/presentation.js';
import {modelStatus} from '../integration/mcp/model-output.js';
import {modelTraces} from './support/model-traces.js';
import {fixture,lifecycle} from './support/broker-fixture.js';

function setup(t:TestContext,room=false,alias=false){
  t.mock.timers.enable({apis:['Date'],now:Date.now()});
  const f=fixture(t),{broker,store,c,x}=f,home=broker.home;
  const configHome=alias?path.join(home,'alias','config'):home;
  if(alias){
    const physical=path.join(home,'physical');
    mkdirSync(physical);
    symlinkSync(physical,path.dirname(configHome),process.platform==='win32'?'junction':'dir');
  }
  const projects=path.join(configHome,'projects'),dir=path.join(projects,'project'),file=path.join(dir,c.sessionId+'.jsonl');
  mkdirSync(dir,{recursive:true});
  broker.enableRooms();
  const group=room?store.rooms.create([c.id,x.id]):store.pair(c.id,x.id);
  const ep={...store.endpoint(c.id)!,configHome,managedSessionId:c.sessionId!,pid:2147483647,procStart:'original',
    ...(alias?{nativeSession:{transcriptPath:file}}:{})};
  store.saveEndpoint(ep);store.deactivate(c.id);
  store.setSetting('managedLaunchProof:'+c.id,{sessionId:c.sessionId,configHome,executable:process.execPath});
  const failure=new BridgeError('session_not_found','原配置中没有记录');
  const old=store.updatePeer(c.id,{owner:'nxbridge',state:'offline',launchFailure:{at:Date.now(),code:failure.code,message:failure.message}});
  const incident=broker.managedRecovery.observe(old,group,ep);
  broker.managedRecovery.blocked(incident,failure);
  store.deactivate(x.id);store.updatePeer(x.id,{state:'offline'});
  const restored=()=>writeFileSync(file,JSON.stringify({type:'user',sessionId:c.sessionId})+'\n','utf8');
  t.mock.timers.tick(600_000);
  return {...f,home,old,projects,dir,file,restored,group,ep};
}

test('配置上级目录使用别名时按原物理目录核验，链接改向不能认领其他库的同名会话或报告缺失',async t=>{
  const {broker,store,old,c,home,dir,restored}=setup(t,false,true);
  const history=broker.deletedSessions.availability;
  t.mock.method(lifecycle(broker),'nativeSessionState',async()=>'dead' as const);
  const review=async()=>{await history.review(old,undefined,true);return history.view(old)?.state;};
  assert.equal(history.held(c.id),true);
  assert.equal(await review(),'missing');
  const link=path.join(home,'alias');
  renameSync(link,link+'-original');
  const other=path.join(home,'other');
  mkdirSync(other);
  symlinkSync(other,link,process.platform==='win32'?'junction':'dir');
  mkdirSync(dir,{recursive:true});
  assert.equal(await review(),'unknown');
  restored();
  assert.equal(await review(),'unknown');
  renameSync(link,link+'-other');
  renameSync(link+'-original',link);
  restored();
  assert.equal(await review(),undefined);
  assert.equal(store.setting(sessionHistoryKey(c.id)),undefined);
});

test('房间的回退查找也不能用恢复失败时的新目录覆盖原启动目录',async t=>{
  const {broker,store,old,c,home,ep,restored}=setup(t,true);
  restored();
  const search=()=>recoveredTranscript(store,old,ep,{});
  assert.ok((await search())?.());
  store.setSetting('managedLaunchProof:'+c.id,{sessionId:c.sessionId,configHome:home,configHomeKey:path.join(home,'old')});
  assert.equal(broker.deletedSessions.availability.view(old),undefined);
  assert.equal(await search(),undefined);
});

interface View {missing:boolean;held:boolean;row:string;retained:boolean;waiting:boolean;wakes:number}
interface Status {peers:{id:string;history_unavailable?:boolean;takeoverCommand?:string}[];problems:StatusProblem[]}
for(const [name,frames] of modelTraces<View>('historyAvailability'))test('旧托管会话可用性逐帧回放 '+name,async t=>{
  const restarted:Broker[]=[];

  t.after(async()=>{for(const instance of restarted)await instance.stop();});
  const {broker,store,c,x,home,group,ep,projects,restored,claude}=setup(t);
  let service=broker,task:string|undefined,review:Promise<void>|undefined,release:(()=>void)|undefined;
  for(const {event,state} of frames){
    const life=lifecycle(service);
    switch(event){
      case 'init':break;
      case 'almost':t.mock.timers.tick(299_999);break;
      case 'tick':t.mock.timers.tick(1);break;
      case 'begin':{
        let open!:()=>void,begin!:()=>void;
        const gate=new Promise<void>(resolve=>{open=resolve;}),started=new Promise<void>(resolve=>{begin=resolve;});
        const holder=t.mock.method(life,'nativeSessionState',async()=>{begin();await gate;return 'dead' as const;});
        release=()=>{holder.mock.restore();open();};
        review=service.deletedSessions.sweep(true);
        await Promise.race([started,review.then(()=>assert.fail('未检查原生持有者'))]);
        break;
      }
      case 'restart':{
        service=new Broker(store,broker.config,broker.adapters,home);
        service.enableRooms();
        restarted.push(service);
        break;
      }
      case 'send':task=store.accept(store.pairFor(c.id)!,x,'原任务','request',undefined,undefined,'explicit',true).id;break;
      case 'wake':assert.equal(await life.schedulePairedRecovery(c.id,true),false);break;
      case 'settled':store.transition(task!,'responded');break;
      case 'newRoute':
        store.saveEndpoint({...ep,epoch:'next',address:'other',active:false,seenAt:Date.now()});
        break;
      case 'directoryGone':case 'absent':case 'found':{
        if(event==='directoryGone')renameSync(projects,projects+'-old');
        if(event==='found')restored();
        release!();await review;
        if(event==='directoryGone')renameSync(projects+'-old',projects);
        break;
      }
      default:assert.fail(event);
    }
    const snapshot=service.status() as Status,peer=snapshot.peers.find(row=>row.id===c.id)!;
    const rows=snapshot.problems.filter(row=>row.member_id===c.id&&!row.quiet);
    const actual:View={missing:!!peer.history_unavailable,held:service.deletedSessions.availability.held(c.id),
      row:rows.some(row=>row.code==='history_unavailable')?'recover':rows.some(row=>row.code==='history_check')?'check':'',
      retained:!!task&&store.message(task).state==='accepted',waiting:store.expectedReplyFacts(group.id,c.id).length>0,wakes:claude.woken.length};
    assert.deepEqual(actual,state,event);
    if(state.held){
      assert.equal(peer.takeoverCommand,undefined);
      assert.deepEqual(rows.filter(row=>row.owner==='user'&&row.code!=='history_unavailable'),[]);
    }
    assert.equal(store.setting(sessionHistoryKey(c.id)),undefined);
    assert.equal(store.pairFor(c.id)?.id,group.id);
    assert.deepEqual(claude.created,[]);
  }
});

for(const room of [false,true])test((room?'房间':'配对')+' 同组端点歧义不会打断历史核验，也不作为有人工作的证据',async t=>{
  const {broker,store,c,x}=setup(t,room);
  t.mock.method(lifecycle(broker),'nativeSessionState',async()=>'dead' as const);
  await broker.deletedSessions.sweep(true);
  const endpoint={...store.endpoints(x.id)[0]!,active:true};
  store.updatePeer(x.id,{state:'ready'});
  store.saveEndpoint(endpoint);store.saveEndpoint({...endpoint,epoch:'另一个窗口'});
  assert.throws(()=>store.endpoint(x.id),{code:'ambiguous_endpoint'});
  const snapshot=()=>broker.status() as Status,view=snapshot();
  const visible=(status:Status)=>status.problems.some(row=>row.member_id===c.id&&row.code==='history_unavailable'&&!row.quiet);
  assert.ok(view.peers.find(row=>row.id===c.id)?.history_unavailable);
  assert.equal(visible(view),false);
  store.deactivate(x.id,'另一个窗口');
  assert.equal(visible(snapshot()),true,'下一次读取可确认用户窗口，显示原成员的恢复步骤');
});

test('配对无工作时静默已关闭的窗口，保留明确待办和待送消息',()=>{
  const pair={id:'pair',kind:'pair',paused:false} as const;
  const closed={member_id:'x',address:'x',name:'Codex',host:'codex',state:'offline',enabled:true} as const;
  const missing={...closed,member_id:'c',address:'c',name:'Claude',host:'claude',
    history:{state:'missing',since:1,active:false}} as const;
  const visible=(extra:object)=>projectStatus({room:pair,members:[missing,
    {...closed,hosting:{phase:'window_closed',...extra}}]}).problems.some(p=>p.member_id==='x'&&p.code==='window_closed'&&!p.quiet);
  assert.equal(visible({}),false);
  assert.equal(visible({user_step:'请打开原窗口'}),true);
  assert.equal(visible({held_unsent:1}),true);
});

const historyCheck=(broker:Broker,id:string)=>(broker.status() as Status).problems.find(row=>row.member_id===id&&row.code==='history_check');

test('重启后首次核验受阻满五分钟才自动提示，找回原记录后解除',async t=>{
  let service:Broker|undefined;
  t.after(async()=>{await service?.stop();});
  const {broker,store,c,old,home,restored}=setup(t);
  assert.equal(broker.deletedSessions.availability.held(c.id),true);
  t.mock.timers.tick(3*86_400_000);
  service=new Broker(store,broker.config,broker.adapters,home);
  service.enableRooms();
  const life=lifecycle(service),history=service.deletedSessions.availability,since=Date.now();
  const blocker=t.mock.method(life,'isPreparing',(id:string)=>id===c.id);
  const holder=t.mock.method(life,'nativeSessionState',async()=>'dead' as const);
  assert.equal(history.held(c.id),true);
  t.mock.timers.tick(QUIET_MS-1);
  await history.review(old);
  assert.equal(holder.mock.callCount(),0);
  assert.equal(historyCheck(service,c.id)?.quiet,true);
  t.mock.timers.tick(1);
  const row=historyCheck(service,c.id);
  assert.partialDeepStrictEqual(row,{owner:'auto',quiet:false,since});
  assert.match(row!.zh,/已持续 5 分钟/);
  blocker.mock.restore();restored();
  await history.review(old);
  assert.equal(historyCheck(service,c.id),undefined);
  assert.equal(history.held(c.id),false);
});

test('房间的首次核验迟迟没有返回，中途受阻不重置持续等待的起点',async t=>{
  const {broker,old,c}=setup(t,true),life=lifecycle(broker),history=broker.deletedSessions.availability;
  let release!:()=>void;
  const gate=new Promise<void>(resolve=>{release=resolve;});
  const holder=t.mock.method(life,'nativeSessionState',async()=>{await gate;return 'dead' as const;});
  let blocked=true;
  t.mock.method(life,'isPreparing',(id:string)=>blocked&&id===c.id);
  const since=Date.now();
  await broker.deletedSessions.sweep(true);
  t.mock.timers.tick(QUIET_MS/2);
  blocked=false;
  const review=history.review(old);
  assert.equal(holder.mock.callCount(),1);
  t.mock.timers.tick(QUIET_MS/2);
  blocked=true;
  try{assert.partialDeepStrictEqual(historyCheck(broker,c.id),{owner:'auto',since,quiet:false});}
  finally{release();await review;}
  assert.equal(historyCheck(broker,c.id)?.since,since);
  blocked=false;
  await history.review(old);
  assert.equal(history.view(old)?.state,'missing');
  assert.equal(historyCheck(broker,c.id),undefined);
});

test('历史核验期间只在主动恢复预览中说明如何找回原会话',async t=>{
  const {broker,c,x,old}=setup(t,true);
  const actor={host:x.host,memberId:x.id,sessionId:x.sessionId!,callId:'恢复预览'};
  const preview=await broker.dispatch('partner.recover',{actor,target_member_id:c.id,action:'preview'}) as {recovery:{user_step:string}};
  assert.match(preview.recovery.user_step,/找回会话.*历史记录.*确实找不回/);
  const passive=lifecycle(broker).recoveryStatus(old);
  assert.equal(passive?.precondition,'session_not_found');
  assert.equal(passive?.user_step,undefined);
  assert.equal(broker.deletedSessions.availability.held(c.id),true);
});

for(const room of [false,true])test((room?'房间':'配对')+' 原历史核实缺失后发信立即告知未送达，重试不产生新投递，找回后释放',async t=>{
  const {broker,store,c,x,group,restored,claude}=setup(t,room);
  const life=lifecycle(broker),review=()=>broker.deletedSessions.sweep(true);
  t.mock.method(life,'nativeSessionState',async()=>'dead' as const);
  await review();
  assert.ok((broker.status() as Status).peers.find(p=>p.id===c.id)?.history_unavailable);
  assert.doesNotMatch(formatGlobalStatus(broker.status()),new RegExp('nxbridge open claude|'+c.id));
  const candidates=async()=>(await broker.dispatch('open.candidates',{host:'claude',cwd:c.cwd,include_all:true}) as
    {candidates:{member_id:string}[]}).candidates.map(row=>row.member_id);
  assert.deepEqual(await candidates(),[]);
  await assert.rejects(broker.dispatch('open',{host:'claude',peer_id:c.id}),{code:'history_unavailable'});
  const actor={host:x.host,memberId:x.id,sessionId:x.sessionId!,callId:'request'};
  const request={actor,message:'原任务',reply_expected:true,...(room?{to:c.name}:{})};
  const send=()=>broker.dispatch('send',request) as Promise<{message_id:string;model_text?:string;message?:string;holding_reason?:string}>;
  const sent=await send();
  assert.match(sent.model_text??sent.message??'',/history is missing.*Don't wait.*resend/i);
  if(!room)assert.equal(sent.holding_reason,'history_unavailable');
  assert.equal((await send()).message_id,sent.message_id);
  const delivery=store.rooms.deliveryFor(sent.message_id,c.id)!;
  assert.partialDeepStrictEqual(delivery,{state:'accepted',attempts:0,replyRequired:true});
  const outbound=store.rooms.outboundFacts(group.id,store.rooms.membership(group.id,x.id)!.id);
  assert.equal(outbound.totals.some(row=>row.bucket==='awaiting_reply'),false);
  const snapshot=broker.status(actor) as {problems:StatusProblem[];lines?:string[]};
  assert.deepEqual(snapshot.problems.filter(p=>p.member_id===c.id&&!p.quiet).map(p=>p.code),['history_unavailable']);
  assert.match(formatStatus(snapshot),room?/nxbridge room leave --room/:/nxbridge unpair --member/);
  assert.doesNotMatch(formatStatus(snapshot),/nxbridge open claude/);
  assert.match(JSON.stringify(modelStatus(snapshot)),/"history_unavailable":true/);
  assert.equal(await life.schedulePairedRecovery(c.id,true),false);
  assert.deepEqual(claude.woken,[]);
  t.mock.timers.tick(300_001);
  assert.doesNotMatch(JSON.stringify((broker.status(actor) as {notes?:unknown}).notes??[]),/Delivery is still unconfirmed/);
  restored();await review();
  assert.equal(life.deliveryActivationHold(c.id),undefined);
  assert.deepEqual(await candidates(),[c.id]);
  assert.equal(store.cooperationFor(c.id)?.id,group.id);
  assert.deepEqual(store.rooms.deliveryFor(sent.message_id,c.id),delivery);
  assert.equal(store.setting(sessionHistoryKey(c.id)),undefined);
});

for(const room of [false,true])test((room?'房间':'配对')+' 首轮核验前发信只报告核验中，不误称已丢失',async t=>{
  const {broker,store,x,c}=setup(t,room);
  const actor={host:x.host,memberId:x.id,sessionId:x.sessionId!,callId:'before-check'};
  const sent=await broker.dispatch('send',{actor,message:'请求核对',reply_expected:true,...(room?{to:c.name}:{})}) as
    {message_id:string;model_text?:string;message?:string};
  assert.match(sent.model_text??sent.message??'',/Checking the original.*Don't wait.*resend/);
  assert.partialDeepStrictEqual(store.rooms.deliveryFor(sent.message_id,c.id),{state:'accepted',attempts:0});
});

test('重启前的旧启动提醒不再唤醒，独立通知仍可领取',async t=>{
  const {broker,c,x,group}=setup(t),notices=broker.deliveryHealth;
  const alert={id:'old',kind:'managed_recovery:'+c.id,subjectId:c.id,source:'managed_recovery',tier:4,state:'pending',message:'原启动错误'} as const;
  notices.enqueue(group.id,x.id,alert);
  notices.enqueue(group.id,x.id,{...alert,id:'keep',kind:'explicit_recovery',message:'用户明确要求'});
  assert.equal(notices.canWake(x.id,alert),false);
  assert.equal(notices.eligible(group.id,x.id,'old'),false);
  assert.equal(notices.eligible(group.id,x.id,'keep'),true);
  await broker.deletedSessions.sweep(true);
  assert.equal(notices.eligible(group.id,x.id,'old'),false);
});

test('同名异会话和库内损坏记录只允许继续核对，失效的故障与原生删除事件不沿用缺失结论',async t=>{
  const {broker,store,c,file,dir,ep}=setup(t);
  const available=broker.deletedSessions.availability,review=()=>broker.deletedSessions.sweep(true);
  t.mock.method(lifecycle(broker),'nativeSessionState',async()=>'dead' as const);
  for(const [p,content] of [[file,JSON.stringify({sessionId:'other',type:'user'})],[path.join(dir,'broken.jsonl'),'{']] as const){
    writeFileSync(p,content+'\n');await review();
    assert.equal(available.view(store.peer(c.id))?.state,'unknown');
    unlinkSync(p);
  }
  await review();assert.equal(available.view(store.peer(c.id))?.state,'missing');
  broker.deletedSessions.deleted(store.peer(c.id),ep);
  assert.equal(available.view(store.peer(c.id)),undefined);
  store.deleteSetting('sessionDeleted:'+c.id);store.deleteSetting(managedRecoveryKey(c.id));
  store.updatePeer(c.id,{launchFailure:undefined});
  assert.equal(available.held(c.id),false);
});
