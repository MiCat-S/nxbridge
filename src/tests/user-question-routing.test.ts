import assert from 'node:assert/strict';
import test,{type TestContext} from 'node:test';
import {setImmediate,setTimeout as delay} from 'node:timers/promises';
import {writeFileSync} from 'node:fs';
import {randomUUID} from 'node:crypto';
import path from 'node:path';
import {codexRoomHookIdentities} from '../shared/codex-room-hook-frame.js';
import {AgyAdapter} from '../hosts/agy/adapter.js';
import {Broker} from '../broker/coordinator.js';
import {BridgeError} from '../shared/errors.js';
import {saveNativeOwnership} from '../process/owned-native.js';
import type {RoomServices} from '../broker/rooms/services.js';
import {observedUserOrigin} from '../broker/rooms/native-user.js';
import type {TurnEndEvidence} from '../broker/turn-end-evidence.js';
import type {Actor,Peer} from '../types.js';
import {fixture,lifecycle} from './support/broker-fixture.js';
import {modelTraces} from './support/model-traces.js';
import {registration} from './support/registration.js';
import {MOD_REVISION} from '../mod-revision.js';
import {ManagedRecovery,managedRecoveryKey} from '../broker/recovery/managed-recovery.js';

const choices=[{label:'甲',description:'第一种'},{label:'乙',description:'第二种'}];
const questions=[{id:'choice',header:'选择',question:'用户选择哪一种？',isOther:true,options:choices}];
const preview='预览内容：\n┌─ 用户选项 ─┐';
const claudeQuestions=[{header:'选择',question:'用户选择哪一种？',options:[{...choices[0]!,preview},choices[1]!],multiSelect:false}];

function setup(t:TestContext,userHost:'claude'|'codex'='claude',includeAgy=true){
  const f=fixture(t,{agyRooms:true});
  const x=registration('codex','x');
  f.store.adopt(f.x.id,{...x,endpoint:{...x.endpoint,configHome:f.x.cwd,mode:'embedded',processKind:'foreground',mcpForm:true}});
  f.broker.adapters.agy=new AgyAdapter(f.broker.home,{},async()=>{throw Error('本夹具不启动原生模型');});
  const g=f.store.register(registration('agy','g',{state:'busy'}));f.store.updatePeer(g.id,{owner:'nxbridge'});
  const user=userHost==='claude'?f.c:f.x;
  f.store.updatePeer(f.c.id,{owner:userHost==='claude'?'user':'nxbridge'});
  f.store.updatePeer(f.x.id,{owner:userHost==='codex'?'user':'nxbridge'});
  f.store.saveEndpoint({...f.store.endpoint(user.id)!,mcpForm:true,nativeSession:{interactive:true},...(userHost==='claude'?{modRevision:MOD_REVISION}:{})});
  const ports=f.broker as unknown as {modReads:{composer():boolean};turnEndEvidence:TurnEndEvidence};
  t.mock.method(ports.modReads,'composer',()=>true);
  f.broker.installRoomSupport();
  const room=f.store.rooms.create([f.c.id,f.x.id,...(includeAgy?[g.id]:[])]);
  const peers={claude:f.store.peer(f.c.id),codex:f.store.peer(f.x.id),agy:g};
  const actor=(peer:Peer,callId:string):Actor=>{
    const binding=f.store.bindings.current(peer.id);
    return{host:peer.host,memberId:peer.id,sessionId:peer.sessionId!,callId,turnId:'fixture:'+peer.id,...(binding?{binding:{key:binding.key,epoch:binding.epoch}}:{})};
  };
  const services=(f.broker as unknown as {roomServices:RoomServices}).roomServices;
  const task=(sender:Peer,receiver:Peer,replyRequired=true)=>{
    const accepted=f.store.rooms.accept({roomId:room.id,expectedRevision:room.revision,senderId:sender.id,callId:'task:'+receiver.id,
      body:'原始工作',addressees:[{peerId:receiver.id,replyRequired}]});
    services.remember(accepted.message,actor(sender,'task'));
    if(receiver.host==='codex'){
      const endpoint=f.store.endpoint(receiver.id)!,turnId=actor(receiver,'task').turnId!;
      ports.turnEndEvidence.partner(receiver,endpoint,turnId);
      ports.turnEndEvidence.observe(receiver,endpoint,{method:'turn/started',params:{turn:{id:turnId}}});
      ports.turnEndEvidence.observedMessage(receiver,endpoint,turnId,accepted.message.id);
    }
    if(receiver.host==='agy'){
      const origin=observedUserOrigin(f.store,sender.id,room.id);
      t.mock.method(services.agy,'activeTaskProvenance',()=>({messageIds:[accepted.message.id],user:origin?{kind:'unique',origin}:{kind:'none'}}));
    }
    return accepted.message.id;
  };
  return{...f,g,user,room,peers,actor,services,task,ports};
}

for(const answer of ['yes','no','stale','retry','expired'])test('停止卡住的 Claude 只接受原窗口当前确认一次：'+answer,async t=>{
  const f=setup(t,'codex'),engine=new ManagedRecovery(f.store);
  const peer=f.store.updatePeer(f.c.id,{state:'offline'}),incident=engine.observe(peer,f.store.cooperationFor(peer.id)!,f.store.endpoint(peer.id));
  f.store.deactivate(peer.id);
  engine.blocked(incident,Object.assign(Error('等待同一预约'),{code:'claude_native_recovery_waiting'}));
  let stops=0,checks=0;
  Object.assign(f.claude,{restartStopOffer:()=>({minutes:3,evidence_revision:'current'}),restartStopChanged:()=>false,
    stopStalledReservation:async(_peer:Peer,id:string,revision:string,commit:()=>void)=>{
      if((answer==='retry'||answer==='expired')&&++checks===1){
        if(answer==='expired'){
          const later=Date.now()+300001;
          t.mock.method(Date,'now',()=>later);
        }
        throw Object.assign(Error('清单暂时不可读'),{code:'claude_native_retirement_waiting'});
      }
      assert.equal(id,incident.id);assert.equal(revision,'current');commit();stops++;
    }});
  const actor=f.actor(f.user,'stop'),target_member_id=peer.id;
  const preview=await f.broker.dispatch('partner.recover',{actor,target_member_id}) as any;
  assert.equal(preview.recovery.confirmed_stop.evidence_revision,'current');
  const request={actor,target_member_id,action:'confirm_stop',incident_id:incident.id,evidence_revision:'current'};
  await assert.rejects(f.broker.dispatch('partner.recover',{...request,evidence_revision:'old'}),{code:'incident_changed'});
  const {confirmed_stop:{request_id}}=await f.broker.dispatch('partner.recover',request) as any;
  assert.ok(request_id);assert.equal(stops,0);
  await assert.rejects(f.broker.dispatch('native-user.claim',{actor:f.actor(f.g,'other'),request_id}));
  const {lease,message}=await f.broker.dispatch('native-user.claim',{actor,request_id}) as any;
  assert.match(message,/3 分钟/);
  if(answer==='stale')f.store.updatePeer(peer.id,{owner:'user'});
  const response={actor,request_id,lease,action:'accept',content:{choice:answer==='no'?'no':'yes'}};
  await f.broker.dispatch('native-user.answer',response);
  await assert.rejects(f.broker.dispatch('native-user.answer',response),{code:'native_request_expired'});
  await setImmediate();
  if(answer==='retry')for(let i=0;i<50&&!stops;i++)await delay(20);
  assert.equal(stops,answer==='yes'||answer==='retry'?1:0);
  if(answer!=='stale'){
    const repeated=await f.broker.dispatch('partner.recover',request) as any;
    assert.equal(repeated.confirmed_stop.status,answer==='no'?'declined':answer==='expired'?'expired':'submitted');
    if(answer==='expired')assert.match(repeated.confirmed_stop.message,/expired.*Keep waiting/);
    assert.equal(f.services.nativeUser.status(f.user.id).length,0);
  }
});

function stopScenario(t:TestContext,fromMember=false){
  let now=4_000_000,stops=0,revision='current',available=true,rebooted=false;
  let beforeCommit:()=>void|Promise<void>=()=>{},lastGuard:(()=>void)|undefined;
  t.mock.method(Date,'now',()=>now);
  const f=setup(t,'codex',fromMember),{store}=f;
  let broker=f.broker;
  if(fromMember)f.task(f.user,f.g);
  const peer=store.updatePeer(f.c.id,{state:'offline'}),actor=f.actor(f.user,'stop');
  const caller=fromMember?f.actor(f.g,'ask-stop'):actor;
  const incident=broker.managedRecovery.observe(peer,store.cooperationFor(peer.id)!,store.endpoint(peer.id));
  store.deactivate(peer.id);
  const current=()=>broker.managedRecovery.get(peer.id)!;
  const stall=()=>broker.managedRecovery.blocked(current(),new BridgeError('claude_native_recovery_waiting','核实原预约'));
  Object.assign(f.claude,{restartStopOffer:()=>available?{minutes:3,evidence_revision:revision}:undefined,
    restartStopChanged:()=>rebooted,
    stopStalledReservation:async(_peer:Peer,id:string,evidence:string,commit:()=>void,guard:()=>void)=>{
      assert.equal(id,incident.id);assert.equal(evidence,revision);
      lastGuard=guard;await beforeCommit();guard();commit();stops++;
    }});
  const restart=async(overlap=false)=>{
    if(!overlap)await broker.stop();
    broker=new Broker(store,broker.config,broker.adapters,broker.home);
    broker.installRoomSupport();
    await lifecycle(broker).reconcileMembersAtStartup(id=>store.endpoint(id));
  };
  const native=()=>(broker as unknown as {roomServices:RoomServices}).roomServices.nativeUser;
  const live=()=>native().snapshot(f.user.id);
  const ask=async()=>{
    const result=await broker.dispatch('partner.recover',{actor:caller,target_member_id:peer.id,action:'confirm_stop',
      incident_id:incident.id,evidence_revision:revision}) as any;
    return result.confirmed_stop;
  };
  const claim=async()=>{
    const request_id=live()[0]!.request_id;
    const {lease}=await broker.dispatch('native-user.claim',{actor,request_id}) as {lease:string};
    return{actor,request_id,lease};
  };
  const answer=async(form:Awaited<ReturnType<typeof claim>>,choice:string,recipient=broker)=>{
    await recipient.dispatch('native-user.answer',{...form,action:'accept',content:{choice}});
    await setImmediate();
  };
  const saveNativeStop=()=>{
    const home=broker.home,id=randomUUID(),sessionId=peer.sessionId!,handle='abc00001',native={pid:123,startedAt:'123'};
    saveNativeOwnership({version:1,id,home,configHome:home,peerId:peer.id,phase:'bound',createdAt:Date.now(),sessionId,handle,native,
      recoveryStop:{incidentId:incident.id,target:{launchId:id,sessionId,handle,configHome:home,native,supervisor:{pid:456,startedAt:'456'}}}});
  };
  return{...f,peer,incident,stall,ask,live,current,claim,answer,restart,native,saveNativeStop,active:()=>broker,stops:()=>stops,
    patrol:()=>lifecycle(broker).stopQuestions.reoffer(peer,current()),move:(at:number)=>{now=at;},
    guard:()=>lastGuard,offer:(ready:boolean)=>{available=ready;},reboot:(changed=true)=>{rebooted=changed;},
    changeEvidence:(value='different')=>{revision=value;},changeAtCommit:(action:()=>void|Promise<void>)=>{beforeCommit=action;}};
}

interface StopFrame {
  phase:string;stop:string;expires:number;retry:boolean;form:number;live:boolean;repeated:boolean;
  now:number;used:boolean;deadline:number;stops:number;
}
for(const [name,frames] of modelTraces<StopFrame>('managedRecovery'))if(frames[1]?.event==='stall')
test('Claude 停止确认轨迹 '+name,async t=>{
  const f=stopScenario(t),forms=new Map<number,Awaited<ReturnType<typeof f.claim>>>();
  const id=f.peer.id,authorization=f.active().managedRecovery.authorize(id,'确认停止前已收到的打开请求');
  const pause=()=>{(f.active() as unknown as {handoff?:'draining'}).handoff='draining';};
  let wake:(()=>void)|undefined,resume:(()=>void)|undefined,oldGuard:(()=>void)|undefined,paused=false;
  const release=async()=>{
    resume?.();resume=undefined;
    await setImmediate();
  };
  try{
    for(const {event,state} of frames){
      const life=lifecycle(f.active()),engine=f.active().managedRecovery;
      f.move(state.now*1000);
      switch(event){
        case'init':case'tick':case'fast':case'slow':case'deadline':break;
        case'stall':f.stall();break;
        case'ask':await f.ask();break;
        case'legacyAsk':case'legacyNoExpiry':
          f.store.setSetting(managedRecoveryKey(id),{...f.current(),claudeStop:'asked',
            ...(event==='legacyAsk'?{claudeStopExpiresAt:Date.now()+300000}:{})});break;
        case'shutdown':pause();paused=true;break;
        case'nativeSaved':

          f.saveNativeStop();pause();await release();break;
        case'restart':case'reboot':
          if(event==='reboot')f.reboot();
          oldGuard=f.guard();await f.restart();paused=false;break;
        case'evidenceChanged':f.changeEvidence();break;
        case'originChanged':f.store.updatePeer(f.user.id,{state:'offline'});break;
        case'restoreOriginal':
          f.store.updatePeer(f.user.id,{state:f.user.state});f.changeEvidence('current');f.offer(true);f.reboot(false);break;
        case'recoveredOffer':f.offer(true);break;
        case'offerUnavailable':f.offer(false);f.patrol();break;
        case'formUnavailable':
          f.offer(true);
          t.mock.method(f.native(),'present',()=>Promise.resolve(undefined),{times:1});
          f.patrol();await setImmediate();break;
        case'wakeStart':
          t.mock.timers.enable({apis:['setTimeout']});
          wake=life.beginRestart(id);f.offer(false);break;
        case'wakeEnd':
          wake!();wake=undefined;f.offer(true);break;
        case'patrol':life.stopQuestions.patrol(id);break;
        case'verifiedPatrol':f.offer(true);f.patrol();break;
        case'oldYes':case'oldNo':
          await assert.rejects(f.answer(forms.get(state.form-1)!,event==='oldYes'?'yes':'no'),{code:'native_request_expired'});break;
        case'yesPending':
          f.changeAtCommit(()=>new Promise<void>(resolve=>{resume=resolve;}));
          await f.answer(forms.get(state.form)!,'yes');
          assert.ok(resume);break;
        case'yes':case'no':{
          const form=forms.get(state.form)!;
          if(paused){
            await assert.rejects(f.answer(form,event),{code:'native_request_reattaching'});

            f.native().answer(form.actor,{...form,action:'accept',content:{choice:event}});
          }else await f.answer(form,event);
          break;
        }
        case'guard':
          if(resume)await release();
          else{
            t.mock.timers.tick(500);
            if(!wake)t.mock.timers.reset();
            await setImmediate();
          }
          break;
        case'oldGuard':assert.ok(oldGuard);assert.throws(oldGuard,BridgeError);break;
        case'attached':
          engine.settled(f.current());
          assert.equal(engine.canRetryIdle(f.peer,f.current().configHome),true);break;
        case'exit':engine.exited(f.current());break;
        case'auto':engine.claim(f.current());break;
        case'lost':engine.settled(f.current(),new Error('启动结果未知'),true);break;
        case'absent':engine.absent(f.current());break;
        case'retired':engine.retiredClaudeStop(id,f.incident.id);break;
        default:assert.fail(event);
      }
      const value=f.current(),live=f.live();
      assert.equal(value.id,f.incident.id,event);
      assert.deepEqual([value.state,value.claudeStop??'',value.claudeStopExpiresAt??0,!value.claudeStop&&!!value.claudeStopRequest,
        live.length,lifecycle(f.active()).stopQuestions.live(value),f.stops()],
        [state.phase,state.stop,state.expires*1000,state.retry,Number(state.live),state.live,state.stops],event);
      if(event!=='legacyAsk'&&event!=='legacyNoExpiry')assert.equal(!!value.claudeStopUsed,state.used,event);
      if(state.retry||state.used&&!state.stop&&state.deadline)assert.equal(value.claudeStopRetryUntil,state.deadline*1000,event);
      if(state.live){
        if(!forms.has(state.form))forms.set(state.form,await f.claim());
        assert.equal(live[0]!.request_id,forms.get(state.form)!.request_id);
        assert.notEqual(live[0]!.request_id,forms.get(state.form-1)?.request_id);
        assert.equal(live[0]!.expires_at,state.expires*1000);
        assert.equal(value.claudeStopRequest?.requestId,live[0]!.request_id);
        assert.equal(!!value.claudeStopRequest?.repeated,state.repeated);
      }
      if(state.stop==='submitted'){
        const current=f.active().managedRecovery;
        assert.ok(authorization);
        assert.equal(value.nextAt,0);
        assert.equal(value.claudeWaitSince,state.now*1000);
        assert.throws(()=>current.claim(value),{code:'recovery_uncertain'});
        assert.throws(()=>current.claimRetry(value,'搭档尝试接续'),{code:'recovery_uncertain'});
        assert.throws(()=>current.claim(value,undefined,authorization),{code:'recovery_uncertain'});
      }
    }
  }finally{t.mock.timers.reset();wake?.();if(resume){pause();await release();}await f.active().stop();}
});

test('原请求没有来源证明时只恢复成员入口，已有原生提交凭证时仅观察退出',async t=>{
  const f=stopScenario(t),{store,peer}=f;
  f.stall();
  store.setSetting(managedRecoveryKey(peer.id),{...f.current(),claudeStop:'asked',claudeStopExpiresAt:Date.now()+300000});
  try{
    await f.restart();f.patrol();
    assert.equal(f.live().length,0);assert.equal(f.current().claudeStopExpiresAt,undefined);
    assert.equal((await f.ask()).status,'asked');
    f.saveNativeStop();
    await f.restart();f.patrol();
    assert.equal(f.current().claudeStop,'submitted');assert.equal(f.live().length,0);assert.equal(f.stops(),0);
  }finally{await f.active().stop();}
});

for(const answer of ['yes','no'])test('交接期间原协调器迟到的答复不能影响新表单 '+answer,async t=>{
  const f=stopScenario(t);f.stall();await f.ask();const old=await f.claim();
  try{
    await f.restart(true);f.patrol();
    const fresh=await f.claim();
    await f.answer(old,answer,f.broker);
    assert.equal(f.current().claudeStopRequest?.requestId,fresh.request_id);assert.equal(f.stops(),0);
    await f.answer(fresh,'no');assert.equal(f.current().claudeStop,'declined');
  }finally{await f.active().stop();}
});

for(const change of ['leave','user','expired'])test('停止表单在目标失去资格或到期时释放原窗口 '+change,async t=>{
  const f=stopScenario(t);f.stall();await f.ask();
  assert.equal(f.live().length,1);
  if(change==='expired'){
    f.move(f.current().claudeStopExpiresAt!);
    assert.equal((await f.ask()).status,'expired');
  }else{
    if(change==='leave')f.store.rooms.leave(f.room.id,f.peer.id);
    else f.store.updatePeer(f.peer.id,{owner:'user'});
    const jobs=lifecycle(f.broker).schedulePairedRecoveries();
    assert.equal(jobs.has(f.peer.id),false);
    await Promise.all(jobs.values());
  }
  assert.equal(f.live().length,0);assert.equal(f.stops(),0);
});

for(const change of ['origin','caller','target','evidence','expired','beforeCommit'])test('不能复用已经失效的 Claude 停止确认 '+change,async t=>{
  const f=stopScenario(t,change==='caller');f.stall();await f.ask();
  try{
    if(change==='beforeCommit'){
      f.changeAtCommit(()=>f.store.deactivate(f.user.id));
      await f.answer(await f.claim(),'yes');
      assert.equal(f.current().claudeStop,'changed');
    }else{
      if(change==='expired')f.move(f.current().claudeStopExpiresAt!);
      await f.restart();
      if(change==='origin')f.store.deactivate(f.user.id);
      if(change==='caller')f.store.updatePeer(f.g.id,{enabled:false});
      if(change==='target')f.store.updatePeer(f.c.id,{owner:'user'});
      if(change==='evidence')f.changeEvidence();
      f.patrol();
      assert.equal(f.current().claudeStop,change==='expired'?'expired':'changed');
      if(change==='evidence')assert.equal((await f.ask()).status,'changed');
    }
    assert.equal(f.current().claudeStopRequest,undefined);assert.equal(f.live().length,0);assert.equal(f.stops(),0);
  }finally{await f.active().stop();}
});

test('停止确认的界面无法渲染时保留原生表单，拒绝在返回前生效',async t=>{
  const f=stopScenario(t);f.stall();await f.ask();
  const form=await f.claim();
  await f.broker.dispatch('native-user.release',{...form,reason:'unrenderable'});
  assert.equal(f.live()[0]?.native_form_required,true);
  const next=await f.claim();
  assert.equal(form.request_id,next.request_id);assert.notEqual(form.lease,next.lease);
  f.services.nativeUser.answer(next.actor,{...next,action:'decline'});
  assert.equal(f.current().claudeStop,'declined');assert.equal(f.stops(),0);
});

test('无消息时自动复核原预约，临时等待不会补问，核实后只补问一次',async t=>{
  const f=stopScenario(t);f.stall();await f.ask();
  try{
    await f.restart();
    let checks=0;
    const life=lifecycle(f.active());
    t.mock.method(life,'prepare',async()=>{throw new BridgeError(++checks===1?'claude_start_pending':'claude_native_recovery_waiting','核实原预约');});

    t.mock.method(f.native(),'present',()=>{throw new BridgeError('native_request_unavailable','原窗口正在接回');},{times:1});
    for(const expected of [0,0,1,1]){
      f.move(f.current().nextAt);
      await life.schedulePairedRecovery(f.peer.id,false);
      assert.equal(f.live().length,expected);assert.equal(f.current().preconditionCode,'claude_native_recovery_waiting');
    }
    assert.equal(checks,4);assert.equal(f.stops(),0);
  }finally{await f.active().stop();}
});

test('停止答复到达时缓存暂缺，重新核实原预约修订后才能提交',async t=>{
  const f=stopScenario(t);f.stall();await f.ask();
  f.offer(false);
  lifecycle(f.active()).stopQuestions.patrol(f.peer.id);
  assert.equal(f.live().length,1);
  f.changeAtCommit(()=>f.offer(true));
  await f.answer(await f.claim(),'yes');
  assert.equal(f.current().claudeStop,'submitted');assert.equal(f.stops(),1);
});

test('停止检查中的交接回滚也不能沿用批准，重新核实后补问原窗口',async t=>{
  const f=stopScenario(t);f.stall();await f.ask();
  const first=await f.claim(),broker=f.active() as unknown as {handoff?:'draining'};
  f.changeAtCommit(()=>{broker.handoff='draining';});
  await f.answer(first,'yes');
  assert.equal(f.current().claudeStop,'asked');assert.equal(f.stops(),0);
  broker.handoff=undefined;
  lifecycle(f.active()).stopQuestions.patrol(f.peer.id);
  f.patrol();
  const next=await f.claim();
  assert.notEqual(first.request_id,next.request_id);
  assert.throws(f.guard()!,{code:'incident_changed'});
  assert.equal(f.current().claudeStopRequest?.requestId,next.request_id);
  await f.answer(next,'no');
  assert.equal(f.current().claudeStop,'declined');assert.equal(f.stops(),0);
});

test('只有需要回复的当前任务才能成为默认提问对象，旁观通知不能覆盖交接人',async t=>{
  const f=setup(t),taskId=f.task(f.user,f.x);
  f.task(f.g,f.x,false);
  const made=await f.broker.dispatch('question.peer',{actor:f.actor(f.x,'task-default'),questions}) as any;
  assert.equal(f.store.question(made.request_id).to,f.user.id);
  assert.equal(f.store.question(made.request_id).taskMessageId,taskId);
});

test('首次采样后点名工程成员提问也保留真实任务的用户来源',async t=>{
  const f=setup(t),actor=f.actor(f.x,'explicit-after-sample'),turnId=actor.turnId!;
  f.store.updatePeer(f.x.id,{owner:'user',state:'busy'});
  await f.broker.dispatch('hook',{actor,session_id:f.x.sessionId,hook_event_name:'UserPromptSubmit',turn_id:turnId,prompt:'继续处理当前工作'});
  const original=f.store.rooms.accept({roomId:f.room.id,expectedRevision:f.room.revision,senderId:f.user.id,callId:'sampled-task',
    body:'用户交办的原始工作',addressees:[{peerId:f.x.id,replyRequired:true}]}).message;
  f.services.remember(original,f.actor(f.user,'sampled-task'));
  const context=f.services.runtime.codexHookOriginals(f.x,{turnId,toolUseId:'first-tool',carrier:'mcp'},2500,()=>true,true)!;
  assert.ok([...codexRoomHookIdentities(context)].length);
  const file=path.join(f.broker.home,'explicit-task.jsonl'),timestamp=new Date().toISOString();
  writeFileSync(file,[
    {type:'session_meta',payload:{id:f.x.sessionId}},
    {type:'event_msg',timestamp,payload:{type:'task_started',turn_id:turnId}},
    {type:'response_item',timestamp,payload:{type:'message',role:'developer',id:'sampled-original',content:[{type:'input_text',text:context}],
      internal_chat_message_metadata_passthrough:{turn_id:turnId,content_item_kinds:['hooks.additional_context'],
        content_item_metadata:[{provenance:{type:'tool'}}]}},metadata:{history_sequence:8}},
    {type:'response_item',timestamp,payload:{type:'reasoning',internal_chat_message_metadata_passthrough:{turn_id:turnId}},
      metadata:{history_sequence:10,sampled_through_sequence:9}},
  ].map(row=>JSON.stringify(row)).join('\n')+'\n','utf8');
  f.store.saveEndpoint({...f.store.endpoint(f.x.id)!,nativeSession:{transcriptPath:file}});
  const made=await f.broker.dispatch('question.peer',{actor,to:f.g.id,questions}) as any;
  const saved=f.store.question(made.request_id);
  assert.equal(saved.to,f.g.id);assert.equal(saved.taskMessageId,original.id);
  assert.equal(saved.taskUser?.kind,'unique');assert.equal(saved.userOrigin?.peerId,f.user.id);
  assert.equal(f.store.rooms.deliveryFor(original.id,f.x.id)?.state,'contextObserved');
});

test('本轮仅有通知时须点名负责成员，不能把通知发送人当成任务交接人',async t=>{
  const f=setup(t);f.task(f.user,f.x,false);
  await assert.rejects(f.broker.dispatch('question.peer',{actor:f.actor(f.x,'fyi-default'),questions}),{code:'room_respondent_required'});
  const named=await f.broker.dispatch('question.peer',{actor:f.actor(f.x,'fyi-named'),to:f.g.id,questions}) as any;
  assert.equal(f.store.question(named.request_id).to,f.g.id);
});

test('两成员房间可默认提问，当前通知不会写入任务或用户来源',async t=>{
  const f=setup(t,'claude',false),fyi=f.task(f.user,f.x,false);
  assert.equal(f.store.setting<{peerId:string}>('agyOrigin:'+fyi)?.peerId,f.user.id);
  const made=await f.broker.dispatch('question.peer',{actor:f.actor(f.x,'sole-other'),questions}) as any;
  assert.equal(made.status,'pending');
  const saved=f.store.question(made.request_id);
  assert.equal(saved.to,f.user.id);
  assert.equal(saved.taskMessageId,undefined);
  assert.equal(saved.taskUser?.kind,'none');
  assert.equal(saved.userOrigin,undefined);
  const answered=await f.broker.dispatch('question.answer',{actor:f.actor(f.user,'answer-sole-other'),input:{request_id:saved.id,
    answers:{[questions[0]!.question]:'甲'},rationale:'成员答复。'}}) as any;
  assert.equal(answered.source.kind,'partner');
});

test('唯一可用答题方按当前开关计算，已核验任务交办人关闭时不会改问其他成员',async t=>{
  const f=setup(t);
  f.store.updatePeer(f.c.id,{enabled:false});f.store.updatePeer(f.g.id,{enabled:false});
  const ask=(callId:string,to?:string)=>f.broker.dispatch('question.peer',{actor:f.actor(f.x,callId),questions,to}) as Promise<{request_id:string}>;
  await assert.rejects(ask('none-enabled'),{code:'room_respondent_required'});
  f.store.updatePeer(f.g.id,{enabled:true});
  const saved=f.store.question((await ask('only-enabled')).request_id);
  assert.equal(saved.to,f.g.id);assert.equal(saved.userOrigin,undefined);
  await f.broker.dispatch('question.cancel',{actor:f.actor(f.x,'cancel'),request_id:saved.id});
  f.task(f.user,f.x);
  await assert.rejects(ask('disabled-giver'),{code:'member_disabled'});
  await assert.rejects(ask('disabled-named',f.c.id),{code:'member_disabled'});
  assert.equal(f.store.question((await ask('enabled-named',f.g.id)).request_id).to,f.g.id);
});

test('AGY 只有通知时可问唯一启用成员，工程回执不继承通知里的用户来源',async t=>{
  const f=setup(t),fyi=f.task(f.user,f.g,false);
  assert.equal(f.services.agy.activeTaskProvenance(f.g.id)?.user.kind,'unique');
  f.store.updatePeer(f.x.id,{enabled:false});
  const made=await f.broker.dispatch('question.peer',{actor:f.actor(f.g,'agy-sole-other'),questions}) as any;
  const saved=f.store.question(made.request_id);
  assert.equal(saved.to,f.user.id);assert.equal(saved.taskMessageId,undefined);
  assert.equal(saved.taskUser?.kind,'none');assert.equal(saved.userOrigin,undefined);
  assert.equal(f.store.setting<{peerId:string}>('agyOrigin:'+fyi)?.peerId,f.user.id);
});

test('旧配对成员提问可使用现有搭档，未组队时不隐式创建',async t=>{
  const f=fixture(t,{implicit:'on-demand'}),actor={host:'claude',sessionId:f.c.sessionId,callId:'ask-legacy'};
  const ask=()=>f.broker.dispatch('question.peer',{actor,questions:claudeQuestions}) as Promise<{request_id:string}>;
  await assert.rejects(ask(),{code:'room_respondent_required'});
  assert.equal(f.store.pairFor(f.c.id),undefined);
  assert.equal(f.codex.created.length,0);assert.equal(f.claude.created.length,0);
  f.store.pair(f.c.id,f.x.id);
  const saved=f.store.question((await ask()).request_id);
  assert.equal(saved.to,f.x.id);assert.equal(saved.taskMessageId,undefined);
  assert.equal(saved.userOrigin,undefined);
});

test('Claude 三成员房间只使用当前原生轮次已核验的交办人',async t=>{
  const f=setup(t,'codex'),actor=f.actor(f.c,'claude-peer'),now=Date.now();
  const task_message_id=f.task(f.user,f.c),task_message_ids=[task_message_id];
  f.store.saveEndpoint({...f.store.endpoint(f.c.id)!,nativeHealth:{state:'ready',turnId:actor.turnId!,lastProgressAt:now,lastEventAt:now,tools:[]}});
  const ask=(asker:Actor)=>f.broker.dispatch('question.peer',{actor:asker,task_message_id,task_message_ids,questions:claudeQuestions}) as Promise<{request_id:string}>;
  await assert.rejects(ask({...actor,turnId:'old-turn'}),{code:'room_respondent_required'});
  const saved=f.store.question((await ask(actor)).request_id);
  assert.equal(saved.to,f.user.id);assert.equal(saved.taskMessageId,task_message_id);
  assert.equal(saved.taskUser?.kind,'unique');assert.equal(saved.userOrigin?.peerId,f.user.id);
});

test('当前轮次有两位任务交接人时必须点名或指定任务，不能使用最后发送人',async t=>{
  const f=setup(t),first=f.task(f.user,f.x);f.task(f.g,f.x);
  await assert.rejects(f.broker.dispatch('question.peer',{actor:f.actor(f.x,'two-default'),questions}),{code:'room_respondent_required'});
  const explicit=await f.broker.dispatch('question.peer',{actor:f.actor(f.x,'two-explicit'),task_message_id:first,questions}) as any;
  assert.equal(f.store.question(explicit.request_id).to,f.user.id);
});

test('同轮压缩保留已核验任务交接人，后续轮次不会沿用旧交接人',async t=>{
  const f=setup(t);f.task(f.user,f.x);
  const endpoint=f.store.endpoint(f.x.id)!,actor=f.actor(f.x,'compacted-source');
  f.ports.turnEndEvidence.observe(f.x,endpoint,{method:'item/completed',params:{turnId:actor.turnId,item:{id:'compact',type:'contextCompaction'}}});
  const made=await f.broker.dispatch('question.peer',{actor,questions}) as any;
  assert.equal(f.store.question(made.request_id).to,f.user.id);
  const turnId='new-native-turn';
  f.ports.turnEndEvidence.startedFromHook(f.x,endpoint,turnId);
  await assert.rejects(f.broker.dispatch('question.peer',{actor:{...actor,callId:'after-turn',turnId},questions}),{code:'room_respondent_required'});
});

async function waitFor(condition:()=>boolean){
  for(let index=0;index<100;index++){if(condition())return;await setImmediate();}
  assert.fail('问答的异步原生表单未完成');
}

test('显式后台用户问题先交付给用户窗口成员，原生答案持久化后通知两方',async t=>{
  const f=setup(t),taskId=f.task(f.user,f.x);
  const input={actor:f.actor(f.x,'audience-forward'),version:1,task_message_id:taskId,questions};
  const received=await f.broker.dispatch('question.user',input) as any;
  assert.equal(received.status,'pending');
  assert.equal(received.forwarding_member_id,f.user.id);
  assert.equal(received.inline_form,undefined);
  assert.equal(f.services.nativeUser.status(f.user.id).length,0);
  assert.equal((await f.broker.dispatch('question.user',input) as any).request_id,received.request_id);
  const saved=f.store.question(received.request_id);
  const notice=JSON.parse(f.store.rooms.message(saved.messageId)!.body);
  assert.equal(notice.audience,'user');
  assert.equal(notice.task_message_id,taskId);
  await f.broker.dispatch('question.user',{actor:f.actor(f.x,'no-bypass'),request_id:saved.id,questions});
  assert.equal(f.services.nativeUser.status(f.user.id).length,0);
  const forwarded=await f.broker.dispatch('question.answer',{actor:f.actor(f.user,'needs-user'),
    input:{request_id:saved.id,action:'needs_user',rationale:'需要用户确认最终选择。'}}) as any;
  assert.equal(forwarded.user_routed,true);
  assert.equal((await f.broker.dispatch('question.wait',{actor:f.actor(f.x,'wait'),request_id:saved.id,stop_on_user_routing:true}) as any).status,'awaiting_user');
  await waitFor(()=>f.services.nativeUser.status(f.user.id).length===1);
  const request_id=f.services.nativeUser.status(f.user.id)[0]!.request_id,actor=f.actor(f.user,'native-answer');
  const form=await f.broker.dispatch('native-user.claim',{actor,request_id}) as any;
  assert.match(form.question_intro,/需要你决定：选择/);
  assert.match(form.question_intro,/（.+补充：需要用户确认最终选择。\）/);
  assert.equal(form.question_items[0].id,'choice');
  const answer={actor,request_id,lease:form.lease,action:'accept',content:{choice:'乙',metadata:'只用于显示'}};
  assert.ok(form.expires_at>Date.now()+60_000);
  const enqueue=f.broker.deliveryHealth.enqueue.bind(f.broker.deliveryHealth);
  const failure=t.mock.method(f.broker.deliveryHealth,'enqueue',(...args:Parameters<typeof enqueue>)=>{
    if(args[2].id==='question-result:'+saved.id)throw Error('通知写入失败');
    return enqueue(...args);
  });
  await assert.rejects(f.broker.dispatch('native-user.answer',answer),/通知写入失败/);
  assert.equal(f.store.question(saved.id).status,'awaiting_user');
  assert.equal(f.store.rooms.history(f.room.id).filter(row=>row.callId==='question-result:'+saved.id).length,0);
  failure.mock.restore();
  await f.broker.dispatch('native-user.answer',answer);
  assert.equal(f.store.question(saved.id).status,'answered','原生回执返回前已经保存终态');
  const messages=f.store.rooms.history(f.room.id);
  assert.equal(messages.filter(row=>row.callId==='question-result:'+saved.id).length,1);
  assert.ok(f.broker.deliveryHealth.get(f.room.id,f.user.id,'question-result:'+saved.id));
});

test('用户窗口成员可以转述已有决定，回执保留成员来源',async t=>{
  const f=setup(t),taskId=f.task(f.user,f.x);
  const request=await f.broker.dispatch('question.user',{actor:f.actor(f.x,'ask'),version:1,task_message_id:taskId,questions}) as any;
  const result=await f.broker.dispatch('question.answer',{actor:f.actor(f.user,'relay'),
    input:{request_id:request.request_id,answers:{'用户选择哪一种？':'乙'},rationale:'用户在当前窗口已明确选择乙。'}}) as any;
  assert.equal(result.status,'answered');
  assert.equal(result.source.kind,'partner');
  assert.equal(f.services.nativeUser.status(f.user.id).length,0);
});

test('旧配对中的后台 Claude 和前台 Codex 都得到转交问题的终态回执',async t=>{
  const f=fixture(t,{agyRooms:true});
  f.broker.adapters.agy=new AgyAdapter(f.broker.home,{},async()=>{throw Error('本夹具不启动原生模型');});
  const x=registration('codex','x');
  f.store.adopt(f.x.id,{...x,endpoint:{...x.endpoint,configHome:f.x.cwd,mode:'embedded',processKind:'foreground'}});
  f.store.updatePeer(f.c.id,{owner:'nxbridge'});
  f.broker.installRoomSupport();
  const pair=f.store.pair(f.c.id,f.x.id);
  const actor=(peer:Peer,callId:string):Actor=>{
    const binding=f.store.bindings.current(peer.id);
    return{host:peer.host,sessionId:peer.sessionId!,memberId:peer.id,callId,...(binding?{binding:{key:binding.key,epoch:binding.epoch}}:{})};
  };
  const request=await f.broker.dispatch('question.user',{actor:actor(f.c,'legacy-pair-ask'),version:1,questions:claudeQuestions}) as any;
  assert.equal(request.status,'pending');assert.equal(request.forwarding_member_id,f.x.id);
  const result=await f.broker.dispatch('question.answer',{actor:actor(f.x,'legacy-pair-answer'),input:{
    request_id:request.request_id,answers:{q1:{answers:['乙']}},rationale:'用户已明确选择乙。'}}) as any;
  assert.equal(result.status,'answered');assert.equal(result.source.kind,'partner');
  const id='question-result:'+request.request_id;
  assert.ok(f.store.messages(100).some(message=>message.callId===id&&message.to===f.c.id));
  assert.ok(f.broker.deliveryHealth.get(pair.id,f.x.id,id));
});

test('显式前台提问只在本人原生轮次发放一次租约，旧轮次不能提交',async t=>{
  const f=setup(t,'codex'),binding=f.store.bindings.current(f.user.id)!;
  const actor={...f.actor(f.user,'inline'),turnId:'native-user-turn'};
  const context_key=`${binding.pid}:${binding.procStart}:${actor.sessionId}`;
  f.store.setSetting('hookContext:'+context_key,actor.sessionId);
  const prompt=()=>f.broker.dispatch('hook',{actor,session_id:actor.sessionId,hook_event_name:'UserPromptSubmit',
    turn_id:actor.turnId,context_key,prompt:'用户自己的输入',nxbridge_rule_output_started_at:Date.now()});
  await prompt();
  const proofKey='questionHumanTurn:'+f.user.id,proof=f.store.setting<{origin:NonNullable<ReturnType<typeof observedUserOrigin>>;turnId:string;at:number}>(proofKey)!;
  f.store.setSetting(proofKey,{...proof,origin:{...proof.origin,membershipId:undefined}});
  const input={actor,version:1,form_supported:true,questions:[{id:'choice',header:'选择',question:'需要哪个？',metadata:'扩展',
    options:[{label:'甲',preview,icon:'扩展'},{label:'乙'}]}]};
  f.store.updatePeer(f.user.id,{state:'ready'});
  const issued=await f.broker.dispatch('question.user',input) as any;
  assert.equal(issued.status,'awaiting_user');
  assert.ok(issued.inline_form.lease);
  assert.equal(issued.inline_form.expires_at,Date.parse(issued.expires_at));
  assert.deepEqual(issued.inline_form.requested_schema.properties.choice.enum,['甲','乙']);
  assert.ok(issued.inline_form.requested_schema.properties.choice.description.includes(preview));
  assert.deepEqual(f.store.question(issued.request_id).items[0]?.options?.[0],{label:'甲',description:'',preview});
  assert.equal(f.services.nativeUser.status(f.user.id).length,0);
  assert.equal((await f.broker.dispatch('question.user',input) as any).inline_form,undefined);
  const answer={actor:{...actor,callId:'native-submit'},request_id:issued.request_id,lease:issued.inline_form.lease,action:'accept',content:{choice:'甲',metadata:'客户端字段'}};
  await assert.rejects(f.broker.dispatch('question.user.submit',{...answer,actor:{...answer.actor,turnId:'another-turn'}}),{code:'obsolete_form'});
  await assert.rejects(f.broker.dispatch('question.user.submit',{...answer,lease:'00000000-0000-4000-8000-000000000000'}),{code:'obsolete_form'});
  const original=f.store.question(issued.request_id);
  f.store.saveQuestion({...original,userOrigin:{...original.userOrigin!,membershipId:'old-membership'}});
  await assert.rejects(f.broker.dispatch('question.user.submit',answer),{code:'obsolete_form'});
  f.store.saveQuestion(original);
  f.store.setSetting(proofKey,{...proof,turnId:'another-turn'});
  await assert.rejects(f.broker.dispatch('question.user.submit',{...answer,content:{choice:'非法选项'}}),{code:'invalid_choice'});
  const result=await f.broker.dispatch('question.user.submit',answer) as any;
  assert.equal(result.status,'answered');
  assert.deepEqual(result.answers,{choice:{answers:['甲']}});
  f.store.setSetting(proofKey,proof);
  assert.equal(result.source.kind,'user_via_native');
  assert.deepEqual(await f.broker.dispatch('question.user.submit',answer),result);
  const unsupported=await f.broker.dispatch('question.user',{...input,actor:{...actor,callId:'inline-render-failed'}}) as any;
  const cancelled=await f.broker.dispatch('question.user.submit',{actor:{...actor,callId:'inline-render-cancel'},
    request_id:unsupported.request_id,lease:unsupported.inline_form.lease,action:'cancel',reason:'form_shape_unsupported'}) as any;
  assert.equal(cancelled.status,'cancelled');assert.equal(cancelled.reason,'form_shape_unsupported');
  assert.equal(f.store.question(unsupported.request_id).userRouting?.reason,'form_shape_unsupported');
  const unavailable=await f.broker.dispatch('question.user',{...input,actor:{...actor,callId:'inline-open-failed'}}) as any;
  const fallback=await f.broker.dispatch('question.user.submit',{actor:{...actor,callId:'inline-open-cancel'},
    request_id:unavailable.request_id,lease:unavailable.inline_form.lease,action:'cancel',reason:'window_form_unavailable'}) as any;
  assert.equal(fallback.status,'cancelled');assert.match(fallback.model_text,/ask the user in plain text/);
  assert.doesNotMatch(fallback.model_text,/resumes|reload|answer arrives/);
  assert.ok(!f.store.questions(true).some(q=>q.id===unavailable.request_id));
  const delayed=await f.broker.dispatch('question.user',{...input,actor:{...actor,callId:'inline-delayed'}}) as any;
  const held=await f.broker.dispatch('question.user',{...input,actor:{...actor,callId:'member-woke',turnId:'unproven'}}) as any;
  assert.equal(held.reason,'user_turn_unverified');
  assert.equal(held.inline_form,undefined);
  t.mock.method(Date,'now',()=>delayed.inline_form.expires_at+1);
  const late=await f.broker.dispatch('question.user.submit',{...answer,request_id:delayed.request_id,lease:delayed.inline_form.lease}) as any;
  assert.equal(late.status,'timed_out');assert.equal(late.applied,false);
  assert.deepEqual(late.late_user_answer.answers,{choice:{answers:['甲']}});
  assert.equal(f.broker.deliveryHealth.get(f.room.id,f.user.id,'question-late:'+delayed.request_id),undefined);
  assert.ok(!f.broker.deliveryHealth.peek(f.room.id,f.user.id).some(n=>n.id==='question-result:'+delayed.request_id));
});

test('多位成员可分别转交用户问题，同时继续独立的工程问答',async t=>{
  const f=setup(t);
  f.task(f.user,f.g);
  const ask=(peer:Peer)=>f.broker.dispatch('question.user',{actor:f.actor(peer,'to-user'),version:1,questions}) as Promise<any>;
  const first=await ask(f.x),second=await ask(f.g);
  assert.equal(first.status,'pending');assert.equal(second.status,'pending');
  assert.notEqual(first.request_id,second.request_id);
  const input={request_id:first.request_id,action:'needs_user'};
  await assert.rejects(f.broker.dispatch('question.answer',{actor:f.actor(f.user,'invalid'),input:{...input,answers:{choice:'甲'}}}),{code:'invalid_upgrade'});
  const forwarded=await f.broker.dispatch('question.answer',{actor:f.actor(f.user,'relay'),input:{...input,answers:{}}}) as any;
  assert.equal(forwarded.status,'awaiting_user');
  const peer=await f.broker.dispatch('question.peer',{actor:f.actor(f.x,'engineering'),to:f.user.id,questions}) as any;
  assert.equal(peer.status,'pending');assert.equal(f.store.question(second.request_id).status,'pending');
});

test('显式用户问题缺少唯一窗口时保存，工程问题缺少来源时须指明负责成员',async t=>{
  const f=setup(t);
  f.store.saveEndpoint({...f.store.endpoint(f.user.id)!,nativeSession:{interactive:false}});
  const held=await f.broker.dispatch('question.user',{actor:f.actor(f.x,'hold'),version:1,questions}) as any;
  assert.equal(held.reason,'user_window_unavailable');
  f.store.saveEndpoint({...f.store.endpoint(f.user.id)!,nativeSession:{interactive:true}});
  f.broker.questions.sweep();
  assert.equal(f.store.question(held.request_id).status,'needs_user');
  assert.equal(f.services.nativeUser.status(f.user.id).length,0);
  await assert.rejects(f.broker.dispatch('question.peer',{actor:f.actor(f.x,'unknown'),questions}),{code:'room_respondent_required'});
  const task_message_id=f.task(f.user,f.x);
  await assert.rejects(f.broker.dispatch('question.peer',{actor:{...f.actor(f.x,'old-task'),turnId:'old-turn'},
    task_message_id,questions}),{code:'room_respondent_required'});
  const peer=await f.broker.dispatch('question.peer',{actor:f.actor(f.x,'from-task'),task_message_id,questions}) as any;
  assert.equal(f.store.question(peer.request_id).to,f.user.id);
});

test('用户窗口处理成员来信时，显式用户问题交回已核验的独立原窗口',async t=>{
  const f=setup(t);
  f.store.updatePeer(f.x.id,{owner:'user'});
  f.store.saveEndpoint({...f.store.endpoint(f.x.id)!,nativeSession:{interactive:true}});
  const task_message_id=f.task(f.user,f.x);
  const input={actor:f.actor(f.x,'member-local'),version:1,questions,task_message_id,form_supported:true};
  const local=await f.broker.dispatch('question.user',{...input,local_only:true}) as any;
  assert.equal(local.reason,'user_turn_unverified');assert.equal(local.inline_form,undefined);
  const result=await f.broker.dispatch('question.user',{...input,actor:f.actor(f.x,'member-forward')}) as any;
  assert.equal(result.status,'pending');assert.equal(result.forwarding_member_id,f.c.id);assert.equal(result.inline_form,undefined);
  assert.deepEqual(f.services.nativeUser.status(f.x.id),[]);
});

test('原生表单必须保留选项与自由填写；窗口不支持时返回明确原因',async t=>{
  const f=setup(t),fixed=questions.map(question=>({...question,isOther:false}));
  const request=await f.broker.dispatch('question.user',{actor:f.actor(f.x,'fixed-ask'),version:1,questions:fixed}) as any;
  assert.equal(request.reason,'form_shape_unsupported');assert.equal(request.status,'needs_user');
  assert.equal(request.user_routing.plain_text_relay,undefined);
  assert.match(request.model_text,/refit the question/);assert.equal(f.services.nativeUser.status(f.c.id).length,0);
  assert.equal(f.store.question(request.request_id).messageId,'');
});

test('版本不同但能核验人工票据的交互窗口仍可领取完整表单快照',async t=>{
  const f=setup(t);
  f.store.saveEndpoint({...f.store.endpoint(f.c.id)!,modRevision:'0000000000000000'});
  const ask=await f.broker.dispatch('question.user',{actor:f.actor(f.x,'old-mod'),version:1,questions}) as any;
  assert.equal(ask.status,'pending');assert.equal(ask.forwarding_member_id,f.c.id);
  await f.broker.dispatch('question.answer',{actor:f.actor(f.c,'forward-stale'),input:{
    request_id:ask.request_id,action:'needs_user',rationale:'需要用户确认。'}});
  await waitFor(()=>f.services.nativeUser.status(f.c.id).length===1);
});

test('原窗口未加载 Mod 时保留转交，能力恢复后自动展示同一个问题',async t=>{
  const f=setup(t),task_message_id=f.task(f.user,f.x),endpoint=f.store.endpoint(f.c.id)!;
  f.store.saveEndpoint({...endpoint,questionSupport:false,modRevision:undefined});
  const held=await f.broker.dispatch('question.user',{actor:f.actor(f.x,'missing-mod'),version:1,questions,task_message_id}) as any;
  assert.equal(held.status,'needs_user');assert.equal(held.reason,'window_form_unavailable');
  const saved=f.store.question(held.request_id),lease=saved.userRouting!.lease;
  assert.equal(saved.userAudience,'forward');assert.equal(saved.userOrigin?.peerId,f.c.id);
  assert.equal(saved.messageId,'');assert.deepEqual(f.services.nativeUser.status(f.c.id),[]);
  f.broker.questions.sweep();f.broker.questions.sweep();
  assert.equal(f.store.question(saved.id).userRouting?.lease,lease);
  assert.deepEqual(f.services.nativeUser.status(f.c.id),[]);
  f.store.saveEndpoint({...f.store.endpoint(f.c.id)!,questionSupport:true,modRevision:MOD_REVISION});
  f.broker.questions.sweep();
  await waitFor(()=>f.services.nativeUser.status(f.c.id).length===1);
  const reopened=f.store.question(saved.id),pending=f.services.nativeUser.status(f.c.id)[0]!;
  assert.equal(reopened.expiresAt,saved.expiresAt);assert.equal(reopened.userAudience,'forward');
  assert.deepEqual(f.broker.questions.forwardedForms(observedUserOrigin(f.store,f.c.id,f.room.id)!),[{request_id:saved.id,form_id:pending.request_id}]);
  f.broker.questions.sweep();assert.equal(f.services.nativeUser.status(f.c.id).length,1);
  const actor=f.actor(f.c,'answer-reloaded-mod');
  const claim=await f.broker.dispatch('native-user.claim',{actor,request_id:pending.request_id}) as any;
  await f.broker.dispatch('native-user.answer',{actor,request_id:pending.request_id,lease:claim.lease,action:'accept',content:{choice:'乙'}});
  const answered=await f.broker.dispatch('question.get',{actor:f.actor(f.x,'read-reloaded-answer'),request_id:saved.id}) as any;
  assert.equal(answered.status,'answered');assert.deepEqual(answered.answers.choice.answers,['乙']);
});

test('等待表单能力期间原窗口端点改变时，不向新窗口重开旧问题',async t=>{
  const f=setup(t),task_message_id=f.task(f.user,f.x),endpoint=f.store.endpoint(f.c.id)!;
  f.store.saveEndpoint({...endpoint,questionSupport:false,modRevision:undefined});
  const held=await f.broker.dispatch('question.user',{actor:f.actor(f.x,'old-window'),version:1,questions,task_message_id}) as any;
  const saved=f.store.question(held.request_id);
  assert.equal(saved.userOrigin?.endpointEpoch,endpoint.epoch);
  f.store.saveEndpoint({...f.store.endpoint(f.c.id)!,epoch:endpoint.epoch+':replaced',questionSupport:true,modRevision:MOD_REVISION});
  f.broker.questions.sweep();await setImmediate();
  assert.equal(f.store.question(saved.id).status,'needs_user');
  assert.deepEqual(f.services.nativeUser.status(f.c.id),[]);
});

test('表单仍在等待时仅更新插件原因，不换租约也不重复通知提问方',async t=>{
  const f=setup(t),endpoint=f.store.endpoint(f.c.id)!;
  f.store.saveEndpoint({...endpoint,questionSupport:false,modRevision:undefined,manualReload:false});
  const made=await f.broker.dispatch('question.user',{actor:f.actor(f.x,'mod-cause'),version:1,questions}) as any;
  assert.equal(made.user_routing.mod,'missing');
  assert.equal(made.user_routing.manual_reload,false);
  assert.doesNotMatch(made.user_text,/reload-plugins|重开/);
  const saved=f.store.question(made.request_id),lease=saved.userRouting!.lease,count=f.store.rooms.history(f.room.id).length;
  const blocked=t.mock.method(f.ports.modReads,'composer',()=>false);
  f.store.saveEndpoint({...endpoint,questionSupport:false,modRevision:undefined,manualReload:true});
  f.broker.questions.sweep();assert.equal(f.store.question(saved.id).userRouting?.manualReload,true);
  f.store.saveEndpoint({...endpoint,questionSupport:true,modRevision:'0000000000000000'});
  f.broker.questions.sweep();assert.equal(f.store.question(saved.id).userRouting?.mod,'stale');
  assert.equal(f.store.question(saved.id).userRouting?.manualReload,undefined);
  f.store.saveEndpoint({...endpoint,questionSupport:true,modRevision:MOD_REVISION});
  f.broker.questions.sweep();f.broker.questions.sweep();
  const held=f.store.question(saved.id);
  assert.equal(held.userRouting?.mod,'loaded');assert.equal(held.userRouting?.lease,lease);
  assert.equal(f.store.rooms.history(f.room.id).length,count);
  blocked.mock.restore();f.broker.questions.sweep();
  await waitFor(()=>f.services.nativeUser.status(f.c.id).length===1);
});

test('本人 Claude 窗口暂时缺少 Mod 时，重载后接续原来的本地问题',async t=>{
  const f=setup(t),actor=f.actor(f.c,'local-mod-missing'),now=Date.now();
  f.store.updatePeer(f.c.id,{state:'busy'});
  f.store.saveEndpoint({...f.store.endpoint(f.c.id)!,questionSupport:false,modRevision:undefined,
    nativeHealth:{state:'running',turnId:actor.turnId!,lastProgressAt:now,lastEventAt:now,tools:[]}});
  const origin=observedUserOrigin(f.store,f.c.id,f.room.id)!;
  f.store.setSetting('questionHumanTurn:'+f.c.id,{origin,turnId:actor.turnId,at:now});
  const held=await f.broker.dispatch('question.user',{actor,version:1,questions:claudeQuestions,form_supported:false}) as any;
  assert.equal(held.status,'needs_user');assert.equal(held.reason,'window_form_unavailable');
  const saved=f.store.question(held.request_id);
  assert.equal(saved.userOnly,true);assert.equal(saved.from,saved.to);assert.equal(saved.userAudience,'forward');
  f.store.saveEndpoint({...f.store.endpoint(f.c.id)!,questionSupport:true,modRevision:MOD_REVISION});
  f.broker.questions.sweep();await waitFor(()=>f.services.nativeUser.status(f.c.id).length===1);
  assert.equal(f.broker.questions.forwardedForms(origin)[0]?.request_id,saved.id);
  assert.equal(f.store.question(saved.id).expiresAt,saved.expiresAt);
});

function sdkWindow(t:TestContext){
  const f=setup(t);
  t.mock.method(f.ports.modReads,'composer',()=>false);
  const endpoint=f.store.endpoint(f.c.id)!;
  f.store.saveEndpoint({...endpoint,nativeSession:{interactive:false,sdkUserPrompt:true}});
  assert.equal(observedUserOrigin(f.store,f.c.id,f.room.id)?.peerId,f.c.id);
  return f;
}

for(const direct of [true,false])test('Claude SDK 用户窗口收到待转交的问题并可传回答案，直接面向用户：'+direct,async t=>{
  const f=sdkWindow(t),actor=f.actor(f.x,'sdk-ask');
  const made=direct?await f.broker.dispatch('question.user',{actor,version:1,questions}) as any:
    await f.broker.dispatch('question.peer',{actor,to:f.c.id,questions}) as any;
  const request_id=made.request_id;
  const routed=direct?made:await f.broker.dispatch('question.answer',{actor:f.actor(f.c,'escalate'),input:{request_id,action:'needs_user'}}) as any;
  assert.equal(routed.user_routing.member_id,f.c.id);
  assert.equal(routed.user_routing.plain_text_relay,true);
  f.broker.questions.sweep();
  const notice=f.broker.deliveryHealth.get(f.room.id,f.c.id,'question-relay:'+request_id)!;
  assert.match(notice.message,/AskUserQuestion/);
  assert.deepEqual(f.services.nativeUser.status(f.c.id),[]);
  const answer=await f.broker.dispatch('question.answer',{actor:f.actor(f.c,'relay'),input:{request_id,answers:{[questions[0]!.question]:'乙'}}}) as any;
  assert.equal(answer.status,'answered');assert.deepEqual(answer.answers.choice.answers,['乙']);
});

for(const third of [false,true])test('工程问题升级给 SDK 用户时发回原题，只有原答题成员可以提交答案，第三方窗口：'+third,async t=>{
  const f=sdkWindow(t),sender=third?f.x:f.c;
  const made=await f.broker.dispatch('question.peer',{actor:f.actor(sender,'engineering'),to:f.g.id,questions:third?questions:claudeQuestions}) as any;
  const request_id=made.request_id;
  const routed=await f.broker.dispatch('question.answer',{actor:f.actor(f.g,'needs-user'),input:{request_id,action:'needs_user'}}) as any;
  assert.equal(routed.status,'needs_user');assert.equal(routed.user_routing.member_id,f.c.id);
  assert.match(routed.message,/AskUserQuestion/);
  assert.deepEqual(routed.questions,f.store.question(request_id).items);
  if(third)assert.match(f.broker.deliveryHealth.get(f.room.id,f.c.id,'question-result:'+request_id)!.message,/AskUserQuestion/);
  await assert.rejects(f.broker.dispatch('question.answer',{actor:f.actor(f.c,'self-answer'),input:{request_id,answers:{}}}));
  assert.deepEqual(f.services.nativeUser.status(f.c.id),[]);
});

test('MCP 用户窗口没有表单能力时只转交一次文字问题，并接续真实答案',async t=>{
  const f=setup(t,'codex'),task_message_id=f.task(f.user,f.g);
  f.store.saveEndpoint({...f.store.endpoint(f.user.id)!,mcpForm:false});
  const freeText=[{id:'text',header:'说明',question:'你希望采用什么方式？',isOther:true}];
  const made=await f.broker.dispatch('question.user',{actor:f.actor(f.g,'mcp-text-relay'),version:1,questions:freeText,task_message_id}) as any;
  assert.equal(made.status,'pending');assert.equal(made.reason,'window_form_unavailable');
  assert.equal(made.user_routing.plain_text_relay,true);
  const saved=f.store.question(made.request_id),lease=saved.userRouting?.lease;
  assert.equal(saved.messageId,'');
  const relay=f.broker.deliveryHealth.get(f.room.id,f.user.id,'question-relay:'+saved.id)!;
  assert.equal(relay.wake,false);assert.equal(relay.tier,3);
  assert.deepEqual(JSON.parse(relay.message).questions,saved.items);
  assert.match(JSON.parse(relay.message).model_text,/next input.*answer_question/);
  const again=await f.broker.dispatch('question.answer',{actor:f.actor(f.user,'relay-needs-user'),input:{request_id:saved.id,
    action:'needs_user',rationale:'仍然需要用户决定。'}}) as any;
  assert.equal(again.status,'pending');assert.equal(f.store.question(saved.id).userRouting?.lease,lease);
  f.broker.questions.sweep();f.broker.questions.sweep();
  assert.equal(f.store.question(saved.id).userRouting?.lease,lease);
  assert.deepEqual(f.services.nativeUser.status(f.user.id),[]);
  const result=await f.broker.dispatch('question.answer',{actor:f.actor(f.user,'relay-text-answer'),input:{request_id:saved.id,
    answers:{text:{answers:['按步骤说明']}},rationale:'用户已在这个窗口说明采用按步骤说明。'}}) as any;
  assert.equal(result.status,'answered');assert.deepEqual(result.answers.text.answers,['按步骤说明']);
  const roomNotices=f.broker as unknown as {roomNotices(peer:Peer):{id:string}[]};
  assert.ok(!roomNotices.roomNotices(f.user).some(notice=>notice.id==='question-relay:'+saved.id));
  assert.equal(f.broker.deliveryHealth.get(f.room.id,f.user.id,'question-result:'+saved.id)?.wake,false);
});

for(const self of [true,false])test(`无成员通知的普通表单中断后沿用原窗口和问题恢复：${self?'本人':'外部转交'}`,async t=>{
  const f=setup(t),origin=observedUserOrigin(f.store,f.c.id,f.room.id)!,now=Date.now();
  const plainOptions=choices.map(option=>({...option,description:''}));
  const actor=f.actor(f.c,'plain-local');
  f.store.updatePeer(f.c.id,{state:'busy'});
  f.store.saveEndpoint({...f.store.endpoint(f.c.id)!,questionSupport:false,modRevision:undefined,
    nativeHealth:{state:'running',turnId:actor.turnId!,lastProgressAt:now,lastEventAt:now,tools:[]}});
  f.store.setSetting('questionHumanTurn:'+f.c.id,{origin,turnId:actor.turnId,at:now});
  const made=await f.broker.dispatch('question.user',self?{actor,version:1,form_supported:false,
    questions:[{header:'选择',question:'选择哪一种？',options:plainOptions,multiSelect:false}]}:
    {actor:f.actor(f.x,'plain-external'),version:1,questions:questions.map(q=>({...q,options:plainOptions}))}) as any;
  const saved=f.store.question(made.request_id);
  assert.equal(saved.messageId,'');assert.equal(saved.userRouting?.toolOnly,undefined);
  f.store.saveEndpoint({...f.store.endpoint(f.c.id)!,questionSupport:true,modRevision:MOD_REVISION});
  f.broker.questions.sweep();await waitFor(()=>f.services.nativeUser.status(f.c.id).length===1);
  f.broker.questions.markHandoff('test','plain-no-notice');f.broker.questions.recoverAfterStart();
  assert.equal(f.store.question(saved.id).userRouting?.reason,'native_form_interrupted');
  f.broker.questions.freshUserBoundary(origin,Date.now()+1);
  await waitFor(()=>f.services.nativeUser.status(f.c.id).length===1);
  const fresh=f.store.question(saved.id),pending=f.services.nativeUser.status(f.c.id)[0]!;
  assert.equal(fresh.status,'awaiting_user');assert.equal(fresh.messageId,'');assert.equal(fresh.expiresAt,saved.expiresAt);
  const answerActor=f.actor(f.c,'plain-resumed-answer');
  const claim=await f.broker.dispatch('native-user.claim',{actor:answerActor,request_id:pending.request_id}) as any;
  await f.broker.dispatch('native-user.answer',{actor:answerActor,request_id:pending.request_id,lease:claim.lease,
    action:'accept',content:{[saved.items[0]!.id]:'乙'}});
  assert.equal(f.store.question(saved.id).status,'answered');
  assert.equal(f.store.rooms.history(f.room.id).filter(row=>row.callId==='question-result:'+saved.id).length,self?0:1);
});

test('旧配对的成员问题已由用户领取，停用期间重启后仍可在原窗口交回原表单',async t=>{
  const {broker,store,c,x}=fixture(t,{agyRooms:true});
  broker.adapters.agy=new AgyAdapter(broker.home,{},async()=>assert.fail('测试不启动原生模型'));
  store.updatePeer(x.id,{owner:'nxbridge'});
  store.saveEndpoint({...store.endpoint(c.id)!,questionSupport:true,modRevision:MOD_REVISION,nativeSession:{interactive:true}});
  t.mock.method((broker as unknown as {modReads:{composer():boolean}}).modReads,'composer',()=>true);
  broker.installRoomSupport();
  const pair=store.pair(c.id,x.id),origin=observedUserOrigin(store,c.id,pair.id)!;
  const actor:Actor={host:c.host,sessionId:c.sessionId!,callId:'pair-respond'};
  const binding=store.bindings.current(c.id);
  if(binding)actor.binding={key:binding.key,epoch:binding.epoch};
  const made=broker.questions.create(pair,x,{host:x.host,sessionId:x.sessionId!,callId:'pair-ask'},
    {questions,task_user:{kind:'unique',origin}});
  const id=String(made.request_id);
  broker.questions.answer(c,actor,{request_id:id,action:'needs_user'});
  await setImmediate();
  const before=store.question(id),request_id=before.userRouting!.lease;
  assert.equal(before.userAudience,undefined);
  const {lease}=await broker.dispatch('native-user.claim',{actor,request_id}) as {lease:string};
  store.updatePeer(x.id,{enabled:false});
  broker.questions.stopWaiters();broker.questions.recoverAfterStart();
  const held=store.question(id);
  assert.equal(held.userRouting?.reason,'native_form_interrupted');
  assert.equal(held.claimedForm?.id,lease);assert.equal(held.expiresAt,before.expiresAt);
  store.updatePeer(x.id,{enabled:true});broker.questions.sweep();
  assert.deepEqual(await broker.dispatch('native-user.answer',{actor,request_id,lease,action:'accept',content:{choice:'乙'}}),{applied:true});
  assert.deepEqual(store.question(id).answers?.choice?.answers,['乙']);
});

test('旧配对的能力挂起问题没有原通知也会把原生答案送回提问方',async t=>{
  const f=fixture(t,{agyRooms:true});
  f.broker.adapters.agy=new AgyAdapter(f.broker.home,{},async()=>{throw Error('本夹具不启动原生模型');});
  f.store.updatePeer(f.x.id,{owner:'nxbridge'});
  f.store.saveEndpoint({...f.store.endpoint(f.c.id)!,questionSupport:false,modRevision:undefined,nativeSession:{interactive:true}});
  t.mock.method((f.broker as unknown as {modReads:{composer():boolean}}).modReads,'composer',()=>true);
  f.broker.installRoomSupport();const pair=f.store.pair(f.c.id,f.x.id);
  const actor=(peer:Peer,callId:string):Actor=>{const binding=f.store.bindings.current(peer.id);
    return{host:peer.host,sessionId:peer.sessionId!,callId,...(binding?{binding:{key:binding.key,epoch:binding.epoch}}:{})};};
  const made=await f.broker.dispatch('question.user',{actor:actor(f.x,'pair-held'),version:1,questions}) as any;
  const saved=f.store.question(made.request_id);assert.equal(saved.messageId,'');assert.equal(made.status,'needs_user');
  f.store.saveEndpoint({...f.store.endpoint(f.c.id)!,questionSupport:true,modRevision:MOD_REVISION});
  f.broker.questions.sweep();
  const services=(f.broker as unknown as {roomServices:RoomServices}).roomServices;
  await waitFor(()=>services.nativeUser.status(f.c.id).length===1);
  const request_id=services.nativeUser.status(f.c.id)[0]!.request_id,answerActor=actor(f.c,'pair-native-answer');
  const claim=await f.broker.dispatch('native-user.claim',{actor:answerActor,request_id}) as any;
  await f.broker.dispatch('native-user.answer',{actor:answerActor,request_id,lease:claim.lease,action:'accept',content:{choice:'乙'}});
  assert.ok(f.store.messages(100).some(row=>row.to===f.x.id&&row.callId==='question-result:'+saved.id&&
    JSON.parse(row.body).answers.choice.answers[0]==='乙'));
  assert.equal(f.store.question(saved.id).pairId,pair.id);
});

for(const respondentIsUser of [true,false])test(`工程问题升级时格式不兼容不能变成成员代答：${respondentIsUser?'用户窗口':'背景回答方'}`,async t=>{
  const f=setup(t),task_message_id=f.task(f.user,f.x);
  const made=await f.broker.dispatch('question.peer',{actor:f.actor(f.x,'peer-fixed'),to:respondentIsUser?f.c.id:f.g.id,
    task_message_id,questions:questions.map(q=>({...q,isOther:false}))}) as any;
  const respondent=respondentIsUser?f.c:f.g;
  const held=await f.broker.dispatch('question.answer',{actor:f.actor(respondent,'peer-fixed-escalate'),input:{request_id:made.request_id,
    action:'needs_user',rationale:'需要用户选择。'}}) as any;
  assert.equal(held.status,'needs_user');assert.equal(held.reason,'form_shape_unsupported');
  assert.equal(held.user_routing.plain_text_relay,undefined);
  await assert.rejects(f.broker.dispatch('question.answer',{actor:f.actor(respondent,'peer-fixed-guess'),input:{request_id:made.request_id,
    answers:respondentIsUser?{[questions[0]!.question]:'甲'}:{choice:{answers:['甲']}},rationale:'模型猜测。'}}),{code:'question_expired'});
});

test('旧格式能力挂起反复重试也只使用已保存的原窗口',async t=>{
  const f=setup(t),origin=observedUserOrigin(f.store,f.c.id,f.room.id)!;
  const made=await f.broker.dispatch('question.peer',{actor:f.actor(f.x,'legacy-held'),to:f.g.id,questions}) as any;
  const saved=f.store.question(made.request_id);
  saved.taskUser=undefined;saved.userOrigin=origin;saved.status='needs_user';
  saved.userRouting={state:'held',lease:'legacy',origin,reason:'native_form_unavailable'};f.store.saveQuestion(saved);
  f.store.updatePeer(f.x.id,{owner:'user'});
  f.store.saveEndpoint({...f.store.endpoint(f.c.id)!,modRevision:undefined,questionSupport:false});
  f.broker.questions.sweep();f.broker.questions.sweep();
  assert.equal(f.store.question(saved.id).userRouting?.origin?.peerId,f.c.id);
  assert.equal(f.store.question(saved.id).status,'needs_user');assert.deepEqual(f.services.nativeUser.status(f.x.id),[]);
  const originalEndpoint=f.store.endpoint(f.c.id)!;
  f.store.deactivate(f.c.id,originalEndpoint.epoch);
  f.store.saveEndpoint({...originalEndpoint,epoch:originalEndpoint.epoch+':stale'});
  f.broker.questions.sweep();f.broker.questions.sweep();
  assert.equal(f.store.question(saved.id).userRouting?.origin?.peerId,f.c.id);
  assert.equal(f.store.question(saved.id).status,'needs_user');assert.deepEqual(f.services.nativeUser.status(f.x.id),[]);
  f.store.deactivate(f.c.id,originalEndpoint.epoch+':stale');
  f.store.saveEndpoint({...originalEndpoint,modRevision:MOD_REVISION,questionSupport:true});
  f.broker.questions.sweep();await waitFor(()=>f.services.nativeUser.status(f.c.id).length===1);
});

for(const delivered of [false,true])test('协调器接续后只在原窗口恢复未答转交或采纳仍有效的回答：'+delivered,async t=>{
  const f=setup(t),origin=observedUserOrigin(f.store,f.c.id,f.room.id)!;
  const request=await f.broker.dispatch('question.user',{actor:f.actor(f.x,'before-restart'),version:1,questions}) as any;
  await f.broker.dispatch('question.answer',{actor:f.actor(f.c,'forward-before-restart'),input:{
    request_id:request.request_id,action:'needs_user',rationale:'需要用户确认。'}});
  await waitFor(()=>f.services.nativeUser.status(f.c.id).length===1);
  const old=f.services.nativeUser.status(f.c.id)[0]!,actor=f.actor(f.c,'old-form');
  const claim=await f.broker.dispatch('native-user.claim',{actor,request_id:old.request_id}) as any;
  f.broker.questions.markHandoff('test','recovery');
  f.broker.questions.recoverAfterStart();
  const held=f.store.question(request.request_id);
  assert.equal(held.status,'needs_user');assert.equal(held.expiresAt,Date.parse(request.expires_at));
  const submit=()=>f.broker.dispatch('native-user.answer',{actor,request_id:old.request_id,lease:claim.lease,action:'accept',content:{choice:'乙'}});
  if(delivered){
    assert.deepEqual(await submit(),{applied:true});
    assert.equal(f.store.question(request.request_id).answers?.choice?.answers[0],'乙');
    f.broker.questions.freshUserBoundary(origin,Date.now()+1);
    assert.equal(f.services.nativeUser.status(f.c.id).length,0);
    return;
  }
  f.broker.questions.freshUserBoundary(origin,Date.now()+1);
  await waitFor(()=>f.services.nativeUser.status(f.c.id).length===1);
  assert.notEqual(f.services.nativeUser.status(f.c.id)[0]!.request_id,old.request_id);
  await assert.rejects(submit(),{code:'native_request_expired'});
  assert.equal(f.store.question(request.request_id).expiresAt,held.expiresAt);
});

test('完整转交表单关闭和协调器接续后，只在原窗口的新用户轮次重开原问题',async t=>{
  const f=setup(t),origin=observedUserOrigin(f.store,f.c.id,f.room.id)!;
  t.mock.method(f.broker as unknown as {composerVerified():boolean},'composerVerified',()=>true);
  const request=await f.broker.dispatch('question.user',{actor:f.actor(f.x,'full-form'),version:1,questions}) as any;
  const input={request_id:request.request_id,action:'needs_user',rationale:'原始补充说明。'};
  const turn=(turnId:string,human:boolean)=>{
    const actor={...f.actor(f.c,turnId),turnId},now=Date.now();
    f.store.updatePeer(f.c.id,{state:'busy'});
    f.store.saveEndpoint({...f.store.endpoint(f.c.id)!,nativeHealth:{state:'running',turnId,lastProgressAt:now,lastEventAt:now,tools:[]}});
    if(human)f.store.setSetting('questionHumanTurn:'+f.c.id,{origin,turnId,at:now});
    return actor;
  };
  const first=turn('first-forward',false);
  const offered=await f.broker.dispatch('question.answer',{actor:first,tool_form:true,input}) as any;
  assert.equal(offered.status,'awaiting_user');
  assert.equal(offered.native_request_id,undefined,'首次成员唤醒轮次只能保存转交，不能领取表单');
  await waitFor(()=>f.services.nativeUser.status(f.c.id).length===1);
  const reserved=f.services.nativeUser.status(f.c.id)[0]!;
  const status=()=>f.broker.dispatch('native-user.status',{actor:first,source:'mod'}) as Promise<any>;
  assert.equal(reserved.tool_only,true);assert.equal(reserved.claimed,false);
  assert.deepEqual((await status()).forwarded_forms,[request.request_id]);
  const human=turn('first-human',true);
  const opened=await f.broker.dispatch('question.answer',{actor:human,tool_form:true,input}) as any;
  assert.equal(opened.native_request_id,reserved.request_id);
  const claim=await f.broker.dispatch('native-user.claim',{actor:human,request_id:opened.native_request_id}) as any;
  assert.equal((await status()).forwarded_forms,undefined,'占用中的表单不提示重开');
  await f.broker.dispatch('native-user.release',{actor:human,request_id:opened.native_request_id,lease:claim.lease});
  assert.deepEqual((await status()).forwarded_forms,[request.request_id]);
  await assert.rejects(f.broker.dispatch('question.answer',{actor:turn('partner-wake',false),tool_form:true,input}),{code:'awaiting_user'});
  const second=turn('human-continue',true);
  const reopened=await f.broker.dispatch('question.answer',{actor:second,tool_form:true,input}) as any;
  assert.equal(reopened.native_request_id,reserved.request_id);
  await assert.rejects(f.broker.dispatch('question.answer',{actor:{...second,callId:'same-turn-again'},tool_form:true,input}),{code:'awaiting_user'});
  f.broker.questions.markHandoff('test','full-form-recovery');f.broker.questions.recoverAfterStart();
  assert.deepEqual((await status()).forwarded_forms,[request.request_id]);
  f.broker.questions.freshUserBoundary(origin,Date.now()+1);
  await waitFor(()=>f.services.nativeUser.status(f.c.id).length===1);
  const next=turn('human-after-restart',true);
  const resumed=await f.broker.dispatch('question.answer',{actor:next,tool_form:true,input}) as any;
  assert.notEqual(resumed.native_request_id,reserved.request_id);
  assert.equal(resumed.expires_at,request.expires_at);
  const reissued=await f.broker.dispatch('native-user.claim',{actor:next,request_id:resumed.native_request_id}) as any;
  await f.broker.dispatch('native-user.answer',{actor:next,request_id:resumed.native_request_id,lease:reissued.lease,action:'accept',content:{choice:'Seattle, WA'}});
  assert.deepEqual(f.store.question(request.request_id).answers,{choice:{answers:['Seattle, WA']}});
  assert.equal((await status()).forwarded_forms,undefined);
});

for(const [askHost,answerHost] of [
  ['claude','codex'],['claude','agy'],['codex','claude'],['codex','agy'],['agy','claude'],['agy','codex'],
] as const)test(`${askHost} 向 ${answerHost} 提问后可结构化交给用户，不能用普通答案冒充`,async t=>{
  const f=setup(t),asker=f.peers[askHost],respondent=f.peers[answerHost];
  const taskId=f.task(askHost==='claude'?f.x:f.user,asker);
  const made=await f.broker.dispatch('question.create',{actor:f.actor(asker,'ask'),to:respondent.id,task_message_id:taskId,
    questions:askHost==='claude'?claudeQuestions:questions}) as any;
  const input={request_id:made.request_id,action:'needs_user',rationale:'这项选择由用户决定。'};
  const receipt=await f.broker.dispatch('question.answer',{actor:f.actor(respondent,'escalate'),input}) as any;
  assert.equal(receipt.status,'awaiting_user');assert.equal(receipt.user_routed,true);
  assert.equal(receipt.user_routing.member_id,f.user.id);assert.equal(receipt.form_lease,undefined);
  assert.equal((await f.broker.dispatch('question.answer',{actor:f.actor(respondent,'escalate'),input}) as any).replayed,true);
  await assert.rejects(f.broker.dispatch('question.answer',{actor:f.actor(respondent,'model-answer'),input:{
    request_id:made.request_id,answers:answerHost==='claude'?{'用户选择哪一种？':'甲'}:{choice:{answers:['甲']}},rationale:'模型猜测。'}}),{code:'awaiting_user'});
  await waitFor(()=>f.services.nativeUser.status(f.user.id).length===1);
  const nativeId=f.services.nativeUser.status(f.user.id)[0]!.request_id,userActor=f.actor(f.user,'user');
  const form=await f.broker.dispatch('native-user.claim',{actor:userActor,request_id:nativeId}) as any;
  const item=f.store.question(made.request_id).items[0]!;
  if(askHost==='claude'){
    assert.equal(form.question_items[0].options[0].preview,preview);
    await assert.rejects(f.broker.dispatch('native-user.answer',{actor:userActor,request_id:nativeId,lease:form.lease,
      action:'accept',content:{[item.id]:''}}),{code:'agy_invalid_native_decision'});
  }
  if(askHost!=='claude')await assert.rejects(f.broker.dispatch('native-user.answer',{actor:userActor,request_id:nativeId,lease:form.lease,
    action:'accept',content:{}}),{code:'agy_invalid_native_decision'});
  await f.broker.dispatch('native-user.answer',{actor:userActor,request_id:nativeId,lease:form.lease,action:'accept',content:{[item.id]:'乙'}});
  await waitFor(()=>f.store.question(made.request_id).status==='answered');
  const saved=f.store.question(made.request_id);
  assert.deepEqual(saved.answers,{[item.id]:{answers:['乙']}});
  assert.deepEqual(saved.source,{kind:'user_via_native',host:f.user.host});
  assert.equal(saved.rationale,undefined);
  assert.equal(f.store.rooms.history(f.room.id).filter(row=>row.callId==='question-result:'+made.request_id).length,1);
});

test('缓存中的旧 Mod 新建后台问题只保存快照，不能开启原生表单',async t=>{
  const f=setup(t),taskId=f.task(f.user,f.x);
  const input={actor:f.actor(f.x,'direct'),task_message_id:taskId,questions};
  const held=await f.broker.dispatch('question.user',input) as any;
  assert.equal(held.status,'needs_user');assert.equal(held.reason,'question_upgrade_required');
  assert.deepEqual(f.store.question(held.request_id).original,questions);
  const replay=await f.broker.dispatch('question.user',input) as any;
  assert.deepEqual(replay,held);
  assert.deepEqual(f.services.nativeUser.status(f.user.id),[]);
  const pending=await f.broker.dispatch('question.create',{actor:f.actor(f.x,'peer-old'),to:f.c.id,questions}) as any;
  const old=await f.broker.dispatch('question.user',{actor:f.actor(f.x,'upgrade-old'),questions,request_id:pending.request_id}) as any;
  assert.equal(old.reason,'question_upgrade_required');assert.equal(f.store.question(pending.request_id).status,'pending');
  assert.deepEqual(f.services.nativeUser.status(f.user.id),[]);
});

test('已知原窗口等待新的用户输入，沿用原问题与期限，旧表单不能跨窗口作答',async t=>{
  const f=setup(t),task_message_id=f.task(f.user,f.x),endpoint=f.store.endpoint(f.c.id)!;
  const origin=observedUserOrigin(f.store,f.c.id,f.room.id)!;
  f.store.saveEndpoint({...endpoint,nativeSession:{interactive:false}});
  const held=await f.broker.dispatch('question.user',{actor:f.actor(f.x,'held'),version:1,questions,task_message_id}) as any;
  assert.equal(held.status,'needs_user');assert.equal(held.user_routing.reason,'user_window_unavailable');
  assert.equal(held.user_routing.same_window,true);assert.match(held.model_text,/shown in that window/);
  const status=await f.broker.dispatch('status',{actor:f.actor(f.x,'status'),model_view:true}) as any;
  assert.equal(status.questions[0].user_routing.state,'held');assert.equal(status.questions[0].questions,undefined);
  const global=await f.broker.dispatch('status',{}) as any;
  assert.equal(global.rooms.find((room:any)=>room.id===f.room.id).questions[0].userRouting.state,'held');
  const count=f.store.rooms.history(f.room.id).length;
  f.broker.questions.sweep();f.broker.questions.sweep();
  assert.equal(f.store.rooms.history(f.room.id).length,count);
  f.store.saveEndpoint(endpoint);
  f.broker.questions.sweep();
  assert.equal(f.store.question(held.request_id).status,'needs_user');
  f.broker.questions.freshUserBoundary({...origin,sessionId:'different'},Date.now()+1);
  assert.equal(f.store.question(held.request_id).status,'needs_user');
  f.broker.questions.freshUserBoundary(origin,Date.now()+1);
  const pending=f.store.question(held.request_id);
  assert.equal(pending.status,'pending');assert.equal(new Date(pending.expiresAt).toISOString(),held.expires_at);
  assert.equal(f.store.rooms.history(f.room.id).filter(row=>row.callId==='question:'+pending.id).length,1);
  await f.broker.dispatch('question.answer',{actor:f.actor(f.c,'resume-escalation'),input:{request_id:pending.id,action:'needs_user',rationale:'需要用户决定。'}});
  await waitFor(()=>f.services.nativeUser.status(f.c.id).length===1);
  const oldId=f.services.nativeUser.status(f.c.id)[0]!.request_id,oldActor=f.actor(f.c,'old');
  const old=await f.broker.dispatch('native-user.claim',{actor:oldActor,request_id:oldId}) as any;
  f.store.updatePeer(f.c.id,{state:'offline'});f.store.updatePeer(f.x.id,{owner:'user'});
  f.store.saveEndpoint({...f.store.endpoint(f.x.id)!,nativeSession:{interactive:true}});
  f.broker.questions.sweep();
  await assert.rejects(f.broker.dispatch('native-user.answer',{actor:oldActor,request_id:oldId,lease:old.lease,action:'accept',content:{choice:'甲'}}),{code:'native_request_expired'});
  assert.equal(f.services.nativeUser.status(f.x.id).length,0);
  assert.equal(f.store.question(held.request_id).answers,undefined);
});

test('AGY 任务标签不能覆盖失效或混合的原生来源，工程问题可以明确指定成员',async t=>{
  const f=setup(t),taskId=f.task(f.user,f.g);
  const origin=observedUserOrigin(f.store,f.c.id,f.room.id)!;
  f.store.updatePeer(f.x.id,{owner:'user'});f.store.saveEndpoint({...f.store.endpoint(f.x.id)!,nativeSession:{interactive:true}});
  const other=observedUserOrigin(f.store,f.x.id,f.room.id)!;
  let user:NonNullable<ReturnType<typeof f.services.agy.activeTaskProvenance>>['user']={kind:'ambiguous',origins:[origin,other]};
  t.mock.method(f.services.agy,'activeTaskProvenance',()=>({messageIds:[taskId],user}));
  for(const kind of ['ambiguous','stale'] as const){
    if(kind==='stale')user={kind:'stale'};
    const held=await f.broker.dispatch('question.user',{actor:f.actor(f.g,kind),version:1,questions,task_message_id:taskId}) as any;
    assert.equal(held.status,'needs_user');assert.match(held.model_text,/^not sent:/);
    assert.equal(held.forwarding_member_id,undefined);
  }
  const engineering=await f.broker.dispatch('question.peer',{actor:f.actor(f.g,'named'),to:f.x.id,questions}) as any;
  assert.equal(f.store.question(engineering.request_id).to,f.x.id);
});

for(const rich of [true,false])test(`有 Mod 的桌面转交只在原窗口用户输入后打开原生工具：${rich?'完整题目':'普通题目'}`,async t=>{
  const f=setup(t);
  f.store.saveEndpoint({...f.store.endpoint(f.c.id)!,nativeSession:{interactive:false,userSurface:'desktop'},mcpForm:false,questionSupport:true});
  f.store.updatePeer(f.x.id,{owner:'user'});
  const origin=observedUserOrigin(f.store,f.c.id,f.room.id)!,taskId=f.task(f.user,f.g);
  t.mock.method(f.services.agy,'activeTaskProvenance',()=>({messageIds:[taskId],user:{kind:'unique',origin}}));
  t.mock.method(f.broker as unknown as {composerVerified():boolean},'composerVerified',()=>true);
  const routed=await f.broker.dispatch('question.user',{actor:f.actor(f.g,'desktop-fallback'),version:1,
    questions:rich?questions:questions.map(q=>({...q,options:choices.map(o=>({...o,description:''}))})),task_message_id:taskId}) as any;
  assert.equal(routed.status,'needs_user');assert.equal(routed.forwarding_member_id,f.c.id);
  assert.equal(routed.user_routing.same_window,true);assert.equal(routed.user_routing.tool_only,true);
  assert.equal(f.store.question(routed.request_id).messageId,'');
  assert.deepEqual(f.services.nativeUser.status(f.c.id),[]);
  assert.deepEqual(f.services.nativeUser.status(f.x.id),[]);
  assert.deepEqual(f.broker.questions.forwardedForms(origin),[{request_id:routed.request_id}]);
  f.broker.questions.freshUserBoundary(origin,Date.now()+1);
  await waitFor(()=>f.services.nativeUser.status(f.c.id).length===1);
  const pending=f.services.nativeUser.status(f.c.id)[0]!;
  assert.equal(pending.tool_only,true);
  assert.equal(f.broker.deliveryHealth.get(f.room.id,f.c.id,pending.request_id),undefined);
  const actor=f.actor(f.c,'desktop-human'),now=Date.now();
  f.store.updatePeer(f.c.id,{state:'busy'});
  f.store.saveEndpoint({...f.store.endpoint(f.c.id)!,nativeHealth:undefined});
  f.store.setSetting('questionHumanTurn:'+f.c.id,{origin,turnId:actor.turnId,at:now});
  const offered=await f.broker.dispatch('question.answer',{actor,tool_form:true,input:{request_id:routed.request_id,
    action:'needs_user',rationale:'用户在当前窗口决定。'}}) as any;
  assert.equal(offered.native_request_id,pending.request_id);
  const claim=await f.broker.dispatch('native-user.claim',{actor,request_id:pending.request_id}) as any;
  await f.broker.dispatch('native-user.answer',{actor,request_id:pending.request_id,lease:claim.lease,action:'accept',content:{choice:'乙'}});
  assert.equal(f.store.question(routed.request_id).status,'answered');
});

test('Codex 向没有回答工具的 Claude 桌面转交问题时不声称已发文字问题',async t=>{
  const f=setup(t),task_message_id=f.task(f.user,f.x);
  f.store.saveEndpoint({...f.store.endpoint(f.c.id)!,nativeSession:{interactive:false,userSurface:'desktop'},
    questionSupport:false,modRevision:undefined,mcpForm:false});
  const made=await f.broker.dispatch('question.user',{actor:f.actor(f.x,'codex-to-desktop'),version:1,task_message_id,
    questions}) as any;
  assert.equal(made.status,'needs_user');assert.equal(made.reason,'window_form_unavailable');
  assert.equal(made.user_routing.plain_text_relay,undefined);assert.equal(f.store.question(made.request_id).messageId,'');
  assert.equal(f.broker.deliveryHealth.get(f.room.id,f.c.id,'question-relay:'+made.request_id),undefined);
});

test('旧配对的文字转交在取消后不能从底层通知取件或重新准入',async t=>{
  const f=fixture(t,{agyRooms:true});
  f.broker.adapters.agy=new AgyAdapter(f.broker.home,{},async()=>{throw Error('本夹具不启动原生模型');});
  const x=registration('codex','x');
  f.store.adopt(f.x.id,{...x,endpoint:{...x.endpoint,configHome:f.x.cwd,mode:'embedded',processKind:'foreground',mcpForm:false}});
  f.store.updatePeer(f.c.id,{owner:'nxbridge'});f.broker.installRoomSupport();const pair=f.store.pair(f.c.id,f.x.id);
  const actor=(peer:Peer,callId:string):Actor=>{const binding=f.store.bindings.current(peer.id);
    return{host:peer.host,sessionId:peer.sessionId!,callId,...(binding?{binding:{key:binding.key,epoch:binding.epoch}}:{})};};
  const made=await f.broker.dispatch('question.user',{actor:actor(f.c,'pair-text'),version:1,questions:claudeQuestions}) as any;
  const id='question-relay:'+made.request_id,notice=f.broker.deliveryHealth.get(pair.id,f.x.id,id)!;
  assert.ok(notice);assert.equal(notice.wake,false);
  await f.broker.dispatch('question.cancel',{actor:actor(f.c,'pair-text-cancel'),request_id:made.request_id});
  assert.equal(f.broker.deliveryHealth.get(pair.id,f.x.id,id),undefined);
  assert.ok(!f.broker.deliveryHealth.peek(pair.id,f.x.id).some(n=>n.componentIds?.includes(id)));
  assert.equal(f.broker.deliveryHealth.prepare(pair.id,f.x.id,id,notice.scope),undefined);
});

test('升级不提醒旧版过期题，原窗口只收到最近一批未解决问题的返回提示',async t=>{
  const f=setup(t),origin=observedUserOrigin(f.store,f.user.id,f.room.id)!;
  const input={actor:f.actor(f.x,'pre-upgrade'),version:1,questions};
  const first=await f.broker.dispatch('question.user',input) as any;
  const old=f.store.question(first.request_id);
  const now=old.expiresAt+1;
  t.mock.method(Date,'now',()=>now);
  f.store.saveQuestion({...old,status:'timed_out',terminalReason:'user_routing_timed_out'});
  f.broker.questions.userReturned(origin,now);
  assert.deepEqual(f.broker.questions.expiredStatus(f.room.id,f.x.id),{});
  assert.equal(f.store.question(old.id).returnedAt,undefined);
  await assert.rejects(f.broker.dispatch('question.user',{...input,version:2,replaces_request_id:old.id}),{code:'question_not_expired'});
  for(let i=0;i<20;i++){
    const made=await f.broker.dispatch('question.user',{...input,actor:f.actor(f.x,'after-'+i)}) as any;
    f.store.saveQuestion({...f.store.question(made.request_id),expiresAt:now-1});
  }
  f.broker.questions.userReturned(origin,now);
  assert.equal(f.broker.questions.expiredStatus(f.room.id,f.x.id).expired_user_questions?.length,16);
  assert.equal(f.store.timedOutUserQuestions(f.room.id,origin.peerId).length,0);
  assert.equal(f.store.questions().filter(q=>q.returnedAt).length,16);
});

test('用户回来后仅提示一次，只有原提问方能确认重提，第二次超时只显示状态',async t=>{
  const f=setup(t),origin=observedUserOrigin(f.store,f.user.id,f.room.id)!;
  const first=await f.broker.dispatch('question.user',{actor:f.actor(f.x,'original'),version:1,questions}) as any;
  const old=f.store.question(first.request_id);
  let now=old.expiresAt+10;
  t.mock.method(Date,'now',()=>now);
  const replace=(extra:object={})=>f.broker.dispatch('question.user',{actor:f.actor(f.x,'confirm'),version:2,
    replaces_request_id:old.id,questions:[{...questions[0],question:'现在需要哪一种？'}],...extra}) as Promise<any>;
  f.broker.questions.userReturned({...origin,sessionId:'other'},now);
  f.broker.questions.userReturned(origin,old.expiresAt-1);
  await assert.rejects(replace(),{code:'user_return_unverified'});
  const notice='question-return:'+old.id;
  assert.equal(f.broker.deliveryHealth.get(f.room.id,f.x.id,notice),undefined);
  f.broker.questions.freshUserBoundary(origin,now);
  assert.equal(f.broker.deliveryHealth.get(f.room.id,f.user.id,notice)?.wake,false);
  assert.ok(f.broker.deliveryHealth.get(f.room.id,f.x.id,notice)?.wake);
  f.broker.questions.recoverAfterStart();
  f.broker.questions.freshUserBoundary(origin,now+1);
  assert.equal(f.store.question(old.id).returnedAt,now);
  assert.equal(f.store.questions().length,1);
  const modelStatus=(peer:Peer)=>f.broker.dispatch('status',{actor:f.actor(peer,'status'),model_view:true}) as Promise<any>;
  assert.equal((await modelStatus(f.x)).expired_user_questions[0].request_id,old.id);
  assert.equal((await modelStatus(f.user)).expired_user_questions,undefined);
  await assert.rejects(replace({actor:f.actor(f.user,'wrong')}),{code:'not_question_origin'});
  await assert.rejects(replace({version:1}),{code:'invalid_question'});
  const next=await replace();
  assert.equal(next.replaces_request_id,old.id);
  assert.equal(f.store.question(next.request_id).items[0]!.question,'现在需要哪一种？');
  assert.equal((await replace()).request_id,next.request_id);
  await assert.rejects(replace({questions}),{code:'idempotency_conflict'});
  await assert.rejects(replace({withdraw:true,questions:undefined}),{code:'question_not_expired'});
  assert.equal(f.store.questions().length,2);
  assert.equal(f.broker.deliveryHealth.get(f.room.id,f.x.id,notice),undefined);
  assert.equal(next.user_routing.tool_only,true);
  assert.equal(f.services.nativeUser.status(f.user.id).length,0);
  f.broker.questions.freshUserBoundary(origin,++now);
  await waitFor(()=>f.services.nativeUser.status(f.user.id).length===1);
  const request_id=f.services.nativeUser.status(f.user.id)[0]!.request_id;
  const form=await f.broker.dispatch('native-user.claim',{actor:f.actor(f.user,'form'),request_id}) as any;
  assert.match(form.question_intro,/问过你/);
  now=f.store.question(next.request_id).expiresAt+10;
  f.broker.questions.userReturned(origin,now);
  assert.equal(f.store.question(next.request_id).returnedAt,undefined);
  await assert.rejects(replace({replaces_request_id:next.request_id}),{code:'question_already_replaced'});
  assert.match((await replace()).message,/No more re-offers/);
  const notices=()=>f.broker.questions.expiredStatus(f.room.id,f.user.id).expired_question_notices;
  assert.equal(notices(),undefined);
  now=f.store.question(next.request_id).expiresAt+300000;
  assert.equal(notices()?.length,1);
  assert.equal((await replace({questions:undefined,withdraw:true})).withdrawn,true);
  assert.deepEqual(f.broker.questions.expiredStatus(f.room.id,f.user.id),{});
});

test('Claude 本窗口重提普通问题交给空闲弹窗队列，不在原工具调用中打开',async t=>{
  const f=setup(t),origin=observedUserOrigin(f.store,f.c.id,f.room.id)!;
  const actor=f.actor(f.c,'local'),now=Date.now();
  f.store.setSetting('questionHumanTurn:'+f.c.id,{origin,turnId:actor.turnId,at:now});
  const input={actor,version:1,form_supported:true,questions:[{header:'选择',question:'选择哪一种？',
    options:[{label:'甲'},{label:'乙'}],multiSelect:false}]};
  const first=await f.broker.dispatch('question.user',input) as any;
  const old=f.store.question(first.request_id);
  t.mock.method(Date,'now',()=>old.expiresAt+10);
  f.broker.questions.freshUserBoundary(origin,Date.now());
  const back={...actor,turnId:'back',callId:'local-repeat'};
  f.store.setSetting('questionHumanTurn:'+f.c.id,{origin,turnId:back.turnId,at:Date.now()});
  const next=await f.broker.dispatch('question.user',{...input,actor:back,version:2,replaces_request_id:old.id}) as any;
  assert.equal(next.inline_form,undefined);
  assert.equal(f.store.question(next.request_id).messageId,'');
  await waitFor(()=>f.services.nativeUser.status(f.c.id).length===1);
  const pending=f.services.nativeUser.status(f.c.id)[0]!;
  assert.ok(!pending.tool_only);
  const form=await f.broker.dispatch('native-user.claim',{actor:back,request_id:pending.request_id}) as any;
  assert.match(form.question_intro,/问过你/);
});

test('原窗口回答其他表单才提醒过期题，撤回后不会因下一次输入再次提醒',async t=>{
  const f=setup(t),origin=observedUserOrigin(f.store,f.user.id,f.room.id)!;
  const initial=await f.broker.dispatch('question.user',{actor:f.actor(f.x,'first'),version:1,questions}) as any;
  const old=f.store.question(initial.request_id);
  t.mock.method(Date,'now',()=>old.expiresAt+100);
  const actor=f.actor(f.user,'new-form');
  const current=await f.broker.dispatch('question.user',{actor:f.actor(f.x,'second'),version:1,questions}) as any;
  await f.broker.dispatch('question.answer',{actor,input:{request_id:current.request_id,action:'needs_user'}});
  await waitFor(()=>f.services.nativeUser.status(f.user.id).length===1);
  const request_id=f.services.nativeUser.status(f.user.id)[0]!.request_id;
  const form=await f.broker.dispatch('native-user.claim',{actor,request_id}) as any;
  assert.equal(f.store.question(old.id).returnedAt,undefined);
  await f.broker.dispatch('native-user.answer',{actor,request_id,lease:form.lease,action:'accept',content:{choice:'甲'}});
  assert.equal(f.store.question(old.id).returnedAt,Date.now());
  const input={actor:f.actor(f.x,'withdraw'),version:2,withdraw:true,replaces_request_id:old.id};
  assert.equal((await f.broker.dispatch('question.user',input) as any).withdrawn,true);
  f.broker.questions.userReturned(origin,Date.now()+1);
  assert.equal(f.broker.deliveryHealth.get(f.room.id,f.x.id,'question-return:'+old.id),undefined);
  const replay=await f.broker.dispatch('question.user',{...input,withdraw:false,questions}) as any;
  assert.equal(replay.withdrawn,true);
  assert.equal(f.store.questions().length,2);
});

test('Codex 本窗口重提不在当前轮次弹窗，重启后仍需下一次本人输入才能领取原生请求',async t=>{
  const f=setup(t,'codex'),binding=f.store.bindings.current(f.user.id)!;
  const context_key=`${binding.pid}:${binding.procStart}:${f.user.sessionId}`;
  f.store.setSetting('hookContext:'+context_key,f.user.sessionId);
  const prompt=async(turnId:string)=>{
    const actor={...f.actor(f.user,'prompt-'+turnId),turnId};
    await f.broker.dispatch('hook',{actor,session_id:actor.sessionId,hook_event_name:'UserPromptSubmit',
      turn_id:turnId,context_key,prompt:'用户输入',nxbridge_rule_output_started_at:Date.now()});
    return actor;
  };
  const formInput={form_supported:true,questions:questions.map(item=>({...item,isOther:false}))};
  const first=await f.broker.dispatch('question.user',{version:1,actor:await prompt('initial'),...formInput}) as any;
  assert.ok(first.inline_form.lease);
  const old=f.store.question(first.request_id);
  let now=old.expiresAt+10;
  t.mock.method(Date,'now',()=>now);
  f.store.updatePeer(f.user.id,{state:'ready'});
  const back=await prompt('back');
  const next=await f.broker.dispatch('question.user',{actor:back,version:2,replaces_request_id:old.id,...formInput}) as any;
  assert.equal(next.inline_form,undefined);
  assert.equal(next.user_routing.same_window,true);
  f.broker.questions.recoverAfterStart();
  const origin=observedUserOrigin(f.store,f.user.id,f.room.id)!;
  f.broker.questions.freshUserBoundary({...origin,endpointEpoch:'other'},now+1);
  assert.equal(f.services.nativeUser.status(f.user.id).length,0);
  now+=100;
  f.store.updatePeer(f.user.id,{state:'ready'});
  const actor=await prompt('next');
  await waitFor(()=>f.services.nativeUser.status(f.user.id).length===1);
  const request_id=f.services.nativeUser.status(f.user.id)[0]!.request_id;
  const form=await f.broker.dispatch('native-user.claim',{actor,request_id}) as any;
  assert.match(form.message,/问过你/);
  await f.broker.dispatch('native-user.answer',{actor,request_id,lease:form.lease,action:'accept',content:{choice:'乙'}});
  assert.equal(f.store.question(next.request_id).status,'answered');
  assert.deepEqual(f.broker.questions.expiredStatus(f.room.id,f.user.id),{});
});

test('原生迟到意见终止已重提的未回答问题，不能让旧答案代答新问题',async t=>{
  const f=setup(t),origin=observedUserOrigin(f.store,f.user.id,f.room.id)!;
  const actor=f.actor(f.user,'late-answer');
  const original=await f.broker.dispatch('question.user',{actor:f.actor(f.x,'initial'),version:1,questions}) as any;
  await f.broker.dispatch('question.answer',{actor,input:{request_id:original.request_id,action:'needs_user'}});
  await waitFor(()=>f.services.nativeUser.status(f.user.id).length===1);
  const request_id=f.services.nativeUser.status(f.user.id)[0]!.request_id;
  const form=await f.broker.dispatch('native-user.claim',{actor,request_id}) as any;
  const old=f.store.question(original.request_id);
  t.mock.method(Date,'now',()=>old.expiresAt+1);
  f.broker.questions.userReturned(origin,Date.now());
  const replace=()=>f.broker.dispatch('question.user',{actor:f.actor(f.x,'replacement'),version:2,replaces_request_id:old.id,questions}) as Promise<any>;
  const next=await replace();
  await f.broker.dispatch('native-user.answer',{actor,request_id,lease:form.lease,action:'accept',content:{choice:'甲'}});
  assert.equal(f.store.question(next.request_id).status,'cancelled');
  assert.equal(f.store.question(next.request_id).answers,undefined);
  assert.deepEqual((await replace()).late_user_answer.answers.choice.answers,['甲']);
  assert.equal(f.store.questions().length,2);
});

test('问题到期后仅保留原窗口最后一份租约的用户意见，不变更终态或重复通知',async t=>{
  const f=setup(t),made=await f.broker.dispatch('question.user',{actor:f.actor(f.x,'deadline'),version:1,questions}) as any;
  await f.broker.dispatch('question.answer',{actor:f.actor(f.c,'deadline-forward'),input:{request_id:made.request_id,action:'needs_user',rationale:'请用户决定。'}});
  await waitFor(()=>f.services.nativeUser.status(f.user.id).length===1);
  const id=f.services.nativeUser.status(f.user.id)[0]!.request_id,actor=f.actor(f.user,'late');
  const form=await f.broker.dispatch('native-user.claim',{actor,request_id:id}) as any;
  const saved=f.store.question(made.request_id);t.mock.method(Date,'now',()=>saved.expiresAt+1);
  f.broker.questions.sweep();assert.equal(f.store.question(saved.id).status,'timed_out');
  const expired=await f.broker.dispatch('question.get',{actor:f.actor(f.x,'expired'),request_id:saved.id}) as any;
  assert.equal(expired.reason,'user_routing_timed_out');assert.match(expired.message,/^no user answer in time/);
  const answer={actor,request_id:id,lease:form.lease,action:'accept',content:{choice:'甲'}};
  for(const changed of [{actor:f.actor(f.x,'other')},{lease:'00000000-0000-4000-8000-000000000000'}])
    await assert.rejects(f.broker.dispatch('native-user.answer',{...answer,...changed}),{code:'native_request_expired'});
  for(let i=0;i<2;i++)assert.deepEqual(await f.broker.dispatch('native-user.answer',answer),{applied:false,recorded:true});
  await assert.rejects(f.broker.dispatch('native-user.answer',{...answer,content:{choice:'乙'}}),{code:'idempotency_conflict'});
  const late=f.store.question(saved.id);
  assert.equal(late.status,'timed_out');assert.equal(late.answers,undefined);
  const notice=f.broker.deliveryHealth.get(f.room.id,f.x.id,'question-late:'+saved.id)!;
  assert.deepEqual(JSON.parse(notice.message).late_user_answer.answers.choice.answers,['甲']);
  assert.equal(f.services.nativeUser.status(f.user.id).length,0);
  const next=await f.broker.dispatch('question.user',{actor:f.actor(f.x,'deadline:user'),version:1,questions}) as any;
  assert.notEqual(next.request_id,saved.id);assert.equal(next.status,'pending');
  assert.deepEqual(f.store.question(next.request_id).original,saved.original);
});

test('用户表单释放后旧租约不能补交意见，只有新租约能在表单过期后留下原话',async t=>{
  const f=setup(t),made=await f.broker.dispatch('question.user',{actor:f.actor(f.x,'ask-form'),version:1,questions}) as any;
  await f.broker.dispatch('question.answer',{actor:f.actor(f.c,'relay-form'),input:{request_id:made.request_id,action:'needs_user'}});
  await waitFor(()=>f.services.nativeUser.status(f.user.id).length===1);
  const request_id=f.services.nativeUser.status(f.user.id)[0]!.request_id,actor=f.actor(f.user,'answer-form');
  const old=await f.broker.dispatch('native-user.claim',{actor,request_id}) as any;
  await f.broker.dispatch('native-user.release',{actor,request_id,lease:old.lease});
  const fresh=await f.broker.dispatch('native-user.claim',{actor,request_id}) as any;
  assert.ok(fresh.expires_at<Date.parse(made.expires_at));
  t.mock.method(Date,'now',()=>fresh.expires_at+1);
  const submit=(lease:string)=>f.broker.dispatch('native-user.answer',{actor,request_id,lease,action:'accept',content:{choice:'用户补充'}});
  await assert.rejects(submit(old.lease),{code:'native_request_expired'});
  assert.deepEqual(await submit(fresh.lease),{applied:true});
  assert.equal(f.store.question(made.request_id).status,'answered');
  assert.equal(f.services.nativeUser.status(f.user.id).length,0);
});

test('提问人禁用期间已打开的用户表单仍结算一次，重新启用后可取回答',async t=>{
  const f=setup(t),made=await f.broker.dispatch('question.user',{actor:f.actor(f.x,'before-disable'),version:1,questions}) as any;
  await f.broker.dispatch('question.answer',{actor:f.actor(f.c,'forward'),input:{request_id:made.request_id,action:'needs_user'}});
  await waitFor(()=>f.services.nativeUser.status(f.user.id).length===1);
  const request_id=f.services.nativeUser.status(f.user.id)[0]!.request_id,actor=f.actor(f.user,'answer');
  const form=await f.broker.dispatch('native-user.claim',{actor,request_id}) as any;
  f.store.updatePeer(f.x.id,{enabled:false});
  await f.broker.dispatch('native-user.answer',{actor,request_id,lease:form.lease,action:'accept',content:{choice:'乙'}});
  f.store.updatePeer(f.x.id,{enabled:true});f.broker.questions.sweep();
  const q=f.store.question(made.request_id);
  assert.equal(q.status,'answered');assert.deepEqual(q.answers?.choice?.answers,['乙']);
  const results=f.store.rooms.pendingGroup(f.x.id).filter(copy=>{
    const message=f.store.rooms.message(copy.messageId)!;
    return message.callId==='question-result:'+q.id;
  });
  assert.equal(results.length,1);
});

test('旧问题的已批准转交可以继续，旧客户端读取现有回执',async t=>{
  const f=setup(t),endpoint=f.store.endpoint(f.c.id)!;
  f.store.saveEndpoint({...endpoint,nativeSession:{interactive:false}});
  const made=await f.broker.dispatch('question.create',{actor:f.actor(f.x,'held-peer'),to:f.g.id,questions}) as any;
  const held=await f.broker.dispatch('question.answer',{actor:f.actor(f.g,'escalate-held'),
    input:{request_id:made.request_id,action:'needs_user',rationale:'用户决定。'}}) as any;
  assert.equal(held.status,'needs_user');assert.equal(held.user_routing.state,'held');
  f.store.maintain({maxQuestions:0,maxMessages:0});
  assert.equal(f.store.question(made.request_id).status,'needs_user');
  f.store.saveEndpoint({...endpoint,nativeSession:{interactive:true}});
  f.broker.questions.sweep();
  const routed=await f.broker.dispatch('question.user',{actor:f.actor(f.x,'held-peer:user'),request_id:made.request_id,questions}) as any;
  assert.equal(routed.request_id,made.request_id);assert.equal(routed.status,'awaiting_user');
  assert.equal(routed.user_routing.member_id,f.c.id);
});

for(const status of ['cancelled','timed_out','expired'] as const)test(`已交给用户的成员问题关闭后，迟到的原生升级调用不能重新提问：${status}`,async t=>{
  const f=setup(t),taskId=f.task(f.user,f.x);
  const made=await f.broker.dispatch('question.create',{actor:f.actor(f.x,'native-ask'),to:f.g.id,
    task_message_id:taskId,tool_use_id:'native-ask',questions}) as any;
  await f.broker.dispatch('question.answer',{actor:f.actor(f.g,'escalate'),
    input:{request_id:made.request_id,action:'needs_user',rationale:'用户决定。'}});
  assert.equal(f.store.question(made.request_id).status,'awaiting_user');
  if(status==='cancelled')await f.broker.dispatch('question.cancel',{actor:f.actor(f.g,'cancel'),request_id:made.request_id});
  else if(status==='timed_out'){
    const saved=f.store.question(made.request_id);t.mock.method(Date,'now',()=>saved.expiresAt+1);f.broker.questions.sweep();
  }else f.broker.questions.recover();
  const count=f.store.questions().length;
  const result=await f.broker.dispatch('question.user',{actor:f.actor(f.x,'native-ask:user'),request_id:made.request_id,
    tool_use_id:'native-ask',questions}) as any;
  assert.equal(result.request_id,made.request_id);assert.equal(result.status,status);
  assert.equal(f.store.questions().length,count);assert.equal(f.store.question(made.request_id).answers,undefined);
});

test('未启用原生路由的后台也不能把升级回执变成自己的用户表单',async t=>{
  const f=fixture(t);f.store.pair(f.c.id,f.x.id);f.store.updatePeer(f.c.id,{owner:'nxbridge'});
  const made=await f.broker.dispatch('question.create',{actor:{host:'codex',sessionId:'x',callId:'bg'},questions}) as any;
  const result=await f.broker.dispatch('question.answer',{actor:{host:'claude',sessionId:'c',callId:'bg-answer'},
    input:{request_id:made.request_id,action:'ask_user'}}) as any;
  assert.equal(result.status,'needs_user');assert.equal(result.user_routed,false);assert.equal(result.form_lease,undefined);
});

test('没有用户窗口的问题到期时说明用户路由未完成，不提示成员重新答题',async t=>{
  const f=setup(t);f.store.saveEndpoint({...f.store.endpoint(f.c.id)!,nativeSession:{interactive:false}});
  const made=await f.broker.dispatch('question.user',{actor:f.actor(f.x,'held-deadline'),questions}) as any;
  assert.equal(made.status,'needs_user');
  const saved=f.store.question(made.request_id);t.mock.method(Date,'now',()=>saved.expiresAt+1);
  const result=await f.broker.dispatch('question.get',{actor:f.actor(f.x,'expired'),request_id:saved.id}) as any;
  assert.equal(result.status,'timed_out');assert.equal(result.reason,'user_routing_timed_out');
  assert.match(result.message,/^no user answer in time/);assert.doesNotMatch(result.message,/partner answer|re-ask claude/);
});

test('旧 Claude 桌面 Mod 的真实用户轮次保留内建提问，后台轮次与旧证明不能借用',async t=>{
  const f=setup(t),actor=f.actor(f.c,'desktop'),endpoint=f.store.endpoint(f.c.id)!;
  f.store.updatePeer(f.c.id,{state:'busy'});
  f.store.saveEndpoint({...endpoint,nativeSession:{interactive:false,userSurface:'desktop'},
    nativeHealth:{state:'running',turnId:actor.turnId!,lastProgressAt:Date.now(),lastEventAt:Date.now(),tools:[]}});
  const origin=observedUserOrigin(f.store,f.c.id,f.room.id)!;
  f.store.setSetting('questionHumanTurn:'+f.c.id,{origin,turnId:actor.turnId,at:Date.now()});
  assert.deepEqual(await f.broker.dispatch('question.user',{actor,questions:claudeQuestions}),{native_allowed:true});
  const linked=await f.broker.dispatch('question.user',{actor:{...actor,turnId:'old',callId:'desktop:stale'},questions:claudeQuestions}) as any;
  assert.equal(linked.native_allowed,undefined);assert.equal(linked.status,'needs_user');
  f.store.updatePeer(f.c.id,{owner:'nxbridge'});
  const background=await f.broker.dispatch('question.user',{actor:{...actor,callId:'desktop:background'},questions:claudeQuestions}) as any;
  assert.equal(background.native_allowed,undefined);assert.equal(background.status,'needs_user');
});

test('旧配对的前台升级也复用用户原生绑定，不要求桌面窗口伪装成交互终端',async t=>{
  const f=fixture(t);f.store.pair(f.c.id,f.x.id);
  f.store.saveEndpoint({...f.store.endpoint(f.c.id)!,nativeSession:{interactive:false}});
  const q=await f.broker.dispatch('question.create',{actor:{host:'codex',sessionId:'x',callId:'legacy-desktop'},questions}) as any;
  const result=await f.broker.dispatch('question.answer',{actor:{host:'claude',sessionId:'c',callId:'legacy-desktop-answer'},
    input:{request_id:q.request_id,action:'needs_user',rationale:'请用户决定。'}}) as any;
  assert.equal(result.status,'awaiting_user');assert.equal(typeof result.form_lease,'string');assert.equal(result.user_routed,undefined);
});
