import assert from 'node:assert/strict';
import test,{type TestContext} from 'node:test';
import {roomNoticeScope,type RuntimeNotice} from '../broker/health/contracts.js';
import {RoomCompletionBudget} from '../broker/rooms/completion-budget.js';
import {currentRoomReplyNotices,RoomReplyDuties} from '../broker/rooms/reply-duties.js';
import {AgyAdapter} from '../hosts/agy/adapter.js';
import {RoomWakeAdmission,type RoomWakeGrant} from '../broker/rooms/wake-admission.js';
import type {RoomReplyPolicy,RoomSend} from '../shared/room-model.js';
import {fixture} from './support/broker-fixture.js';
import {modelTraces} from './support/model-traces.js';
import {registration} from './support/registration.js';

function setup(t:TestContext,policy:RoomReplyPolicy|'fyi'='named'){
  t.mock.timers.enable({apis:['Date'],now:1000000});
  const {store,broker,c,x}=fixture(t),third=store.register(registration('codex','third'));
  store.updatePeer(c.id,{state:'ready'});
  store.saveEndpoint({...store.endpoint(c.id)!,nativeSession:{interactive:true}});
  store.updatePeer(x.id,{owner:'nxbridge',kind:'root',state:'ready'});
  store.saveEndpoint({...store.endpoint(x.id)!,managedSessionId:x.sessionId!});
  const ledger=store.rooms,room=ledger.create([c.id,x.id,third.id]).id,health=broker.deliveryHealth;
  const scope=(id:string)=>{
    const endpoint=store.endpoint(id)!;
    return roomNoticeScope(room,ledger.membership(room,id)!.id,store.peer(id),endpoint.epoch,endpoint.bindingEpoch);
  };
  const open=()=>{
    const budget=new RoomCompletionBudget(store),admission=new RoomWakeAdmission(store,budget);
    const duties=new RoomReplyDuties(store,(peerId,id,message,roomCompletionTurn,subjectId)=>{
      health.enqueue(room,peerId,{id,message,roomCompletionTurn,subjectId,kind:'room:reply_owed',tier:3,
        wake:false,state:'pending',scope:scope(peerId),consumesNoticeCredit:false,retainUntilReconciled:true});
    });
    store.onPeerReady=peer=>duties.ready(peer);
    return{budget,admission,duties};
  };
  let runtime=open(),serial=0,step=1;
  const send=(senderId:string,to:string[],options:Pick<RoomSend,'replyPolicy'|'inReplyTo'|'topic'|'broadcast'>={})=>{
    const row=ledger.accept({roomId:room,expectedRevision:ledger.room(room)!.revision,senderId,callId:'call-'+(++serial),
      body:'原文 '+serial,addressees:to.map(peerId=>({peerId,replyRequired:!!options.replyPolicy})),...options});
    for(const copy of row.deliveries)if(copy.addressed){
      const endpoint=store.endpoint(copy.peerId)!;
      ledger.claim(copy,endpoint.bindingEpoch??endpoint.epoch);
      ledger.transition(copy,'contextObserved');
    }
    return row.message.id;
  };
  const topic='original',request=send(c.id,policy==='any'?[x.id,third.id]:[x.id],
    {replyPolicy:policy==='fyi'?undefined:policy,topic:{id:topic}});
  const id='reply-owed:'+ledger.membership(room,x.id)!.id+':'+request+':followup';
  const evidence={roomMessageIds:[request],sends:[] as {message_id:string;step:number}[],lastWorkStep:0};
  const reply=(sender=x.id)=>{
    const message_id=send(sender,[c.id],{inReplyTo:request,topic:{id:topic,expectedRevision:ledger.topic(topic)!.revision}});
    if(sender===x.id)evidence.sends.push({message_id,step});
    return message_id;
  };
  const report=(to:string[],broadcast=false)=>evidence.sends.push({message_id:send(x.id,to,{broadcast}),step});
  const changeTopic=(close:boolean)=>store.transaction(()=>ledger.topics.apply(room,
    {id:topic,expectedRevision:ledger.topic(topic)!.revision,close,reopen:!close},Date.now()));

  let frozen:typeof evidence|undefined;
  const end=(stop=false)=>runtime.duties.ended(store.peer(x.id),'turn',frozen??=structuredClone(evidence),stop);
  const active=()=>runtime.duties.currentNoticeIds(c.id).has(id);
  const offer=()=>{
    const notice=health.peek(room,c.id,false,n=>n.id===id)[0];
    return notice&&runtime.admission.present(store.peer(c.id),notice);
  };
  return{store,ledger,room,c,x,third,request,id,health,scope,send,reply,report,changeTopic,evidence,end,active,offer,
    next:()=>{step++;},work:()=>{evidence.lastWorkStep=step;},restart:()=>{runtime=open();},get runtime(){return runtime;}};
}

interface View {answered:boolean;notice:boolean;wake:boolean}
for(const [scenario,steps] of modelTraces<View>('roomFollowup'))
test('已答后的工作提醒逐帧回放 Quint '+scenario,t=>{
  const f=setup(t),{store,ledger,room,c,x,third,request,id,health}=f;
  let first:string|null=null,grant:RoomWakeGrant|undefined,prepared:RuntimeNotice|undefined;
  for(const [index,{event,state}] of steps.entries()){
    t.mock.timers.tick(10);
    const label=scenario+' '+index+' '+event;
    switch(event){
      case'init':break;
      case'answer':first=f.reply();break;
      case'nextModel':f.next();break;
      case'work':f.work();break;
      case'lateTool':break;
      case'third':f.report([third.id]);break;
      case'report':f.report([c.id]);break;
      case'everyone':f.report([c.id,third.id],true);break;
      case'ambiguous':f.evidence.roomMessageIds.push(f.send(third.id,[x.id],{replyPolicy:'named'}));break;
      case'stop':f.end(true);break;
      case'success':f.end();break;
      case'newRequest':f.send(c.id,[x.id],{replyPolicy:'named'});break;
      case'human':assert.ok(f.runtime.budget.recordHuman(store.peer(c.id),'manual',Date.now()),label);break;
      case'rotate':{
        const endpoint=store.endpoint(c.id)!;
        store.deactivate(c.id);store.saveEndpoint({...endpoint,epoch:'next'});break;
      }
      case'close':case'reopen':f.changeTopic(event==='close');break;
      case'workerBusy':store.updatePeer(x.id,{state:'busy'});break;
      case'authorBusy':case'authorIdle':store.updatePeer(c.id,{state:event==='authorBusy'?'busy':'ready'});break;
      case'reserve':{
        const {admission}=f.runtime;
        prepared=health.prepare(room,c.id,id,f.scope(c.id),false,false,true);
        assert.ok(prepared,label);
        grant=admission.admit(c,[],[admission.present(c,prepared)]);
        assert.ok(grant?.valid?.(),label);
        break;
      }
      case'unsent':
        assert.ok(grant?.unsent,label);
        grant.unsent();
        assert.equal(grant.valid?.(),false,label);
        assert.equal(f.runtime.budget.status(room).used,0,label);
        break;
      case'newAdmission':
        assert.ok(prepared,label);
        health.outcome(room,c.id,prepared.id,'pending');
        prepared=undefined;grant=undefined;
        break;
      case'unknown':
        assert.ok(prepared&&grant?.sent,label);
        grant.sent();
        health.outcome(room,c.id,prepared.id,'unknown');
        break;
      case'restart':f.restart();assert.equal(f.runtime.budget.status(room).used,1,label);break;
      default:assert.fail(label);
    }
    const copy=ledger.deliveryFor(request,x.id)!;
    assert.equal(copy.replyMessageId,first,label);
    assert.deepEqual({answered:ledger.replyResolution(copy)==='answered',notice:f.active(),wake:!!f.offer()?.wake},state,label);
    if(state.notice)assert.equal(health.noticeState(room,c.id,id),prepared?'unknown':'pending',label);
    for(const peer of [x,third])assert.equal([...f.runtime.duties.currentNoticeIds(peer.id)].some(key=>key.endsWith(':followup')),false,label);
  }
});

for(const kind of ['仅答复','定向知会','他人先答','本人先答'] as const)
test('只有首答者继续工作才提醒原作者（'+kind+'）',t=>{
  const f=setup(t,kind==='仅答复'?'named':kind==='定向知会'?'fyi':'any');
  if(kind==='他人先答')f.reply(f.third.id);
  const first=f.reply();
  if(kind==='本人先答')f.reply(f.third.id);
  if(kind!=='仅答复'){f.next();f.work();}
  f.end();
  const copy=f.ledger.deliveryFor(f.request,f.x.id)!;
  assert.equal(copy.replyMessageId,kind==='定向知会'||kind==='他人先答'?null:first);
  assert.equal(f.active(),kind==='本人先答');
});

test('请求已答后主动撤回只取消后续提醒，重复完成不改写首答',t=>{
  const f=setup(t),{ledger,room,c,x,request}=f;
  const first=f.reply();f.next();f.work();f.end();
  assert.ok(f.active());
  const result=ledger.resolveOnly(room,ledger.membership(room,c.id)!,'withdraw','','withdraw','withdraw',()=>[request]);
  assert.equal(result[0]?.status,'already_resolved');
  f.restart();f.end();
  assert.equal(f.active(),false);
  assert.equal(ledger.deliveryFor(request,x.id)?.replyMessageId,first);
});

test('Stop 后重启不能只凭旧回调确认工作已成功结束',t=>{
  const f=setup(t);
  f.reply();f.next();f.work();f.end(true);f.restart();f.end();
  assert.ok(!f.active()&&!f.offer());
});

test('同轮迟到的另一件任务撤销已排队的提醒',t=>{
  const f=setup(t),{store,room,c,x,third,runtime,id}=f,worker=store.peer(x.id);
  f.reply();f.next();f.work();f.end();
  assert.ok(f.active()&&f.offer()?.wake);
  const notices=()=>currentRoomReplyNotices(store,c,room,store.cooperationFor(c.id)!.membershipId!);
  assert.match(notices().get(id)!,/used tools after its last message/);
  runtime.duties.observed(worker,'turn',[f.request,'member-facts:notice']);
  assert.ok(f.active());
  const second=f.send(third.id,[x.id]);
  runtime.duties.observed(worker,'turn',[second]);
  assert.ok(!notices().has(id)&&!f.offer()?.wake);
});

test('真人输入撤销已预约的工作提醒，旧成功和旧预约都不能恢复',t=>{
  const f=setup(t),{runtime,c,room,id,store}=f;
  f.reply();f.next();f.work();f.end();
  const grant=runtime.admission.reserve(c,[id]);
  assert.ok(grant?.valid?.());
  t.mock.timers.tick(1);
  assert.ok(runtime.budget.recordHuman(store.peer(c.id),'human',Date.now()));
  assert.equal(grant?.valid?.(),false);
  f.end();f.restart();
  assert.ok(!f.active()&&!f.offer()?.wake);
  assert.equal(f.runtime.budget.status(room).used,0);
});

test('Claude 原生完成按唯一短编号核实原件，步骤零有效，混合通知和同一件重读不算第二件',async t=>{
  const {broker,store,c,x}=fixture(t);
  t.mock.method(broker,'pump',async()=>{});
  Object.assign(broker.adapters,{agy:new AgyAdapter(broker.home,{},async()=>{throw new Error('不启动原生宿主');})});
  const worker=store.updatePeer(c.id,{owner:'nxbridge',state:'ready'}),author=store.updatePeer(x.id,{state:'ready'});
  const ledger=store.rooms,room=ledger.create([x.id,c.id]);
  broker.installRoomSupport();
  const endpoint=store.endpoint(c.id)!;
  store.saveEndpoint({...endpoint,managedSessionId:c.sessionId!,nativeHealth:{
    turnId:'native',state:'ready',completion:'completed',lastEventAt:Date.now()} as typeof endpoint.nativeHealth});
  const request=ledger.accept({roomId:room.id,expectedRevision:room.revision,senderId:x.id,callId:'q',body:'检查',
    addressees:[{peerId:c.id,replyRequired:true}]}).message.id;
  ledger.transition(ledger.deliveryFor(request,c.id)!,'contextObserved');
  const answer=ledger.accept({roomId:room.id,expectedRevision:room.revision,senderId:c.id,callId:'a',body:'已收到',
    inReplyTo:request,addressees:[{peerId:x.id,replyRequired:false}]}).message.id;
  ledger.transition(ledger.deliveryFor(answer,x.id)!,'contextObserved');
  const stats={startedAt:Date.now()-1000,covered:true,actions:2,workTools:1,lastWorkStep:1,
    roomMessageIds:[request.slice(0,8),'member-facts:notice',request],sends:[{message_id:answer,step:0}]};
  const params={actor:{host:'claude',sessionId:worker.sessionId,memberId:c.id,callId:'completed'},turn_id:'native',
    completed_at:Date.now(),stats,background:{tasks:0,crons:0},interventions:[]};
  const notices=()=>currentRoomReplyNotices(store,author,room.id,ledger.membership(room.id,x.id)!.id);
  await broker.dispatch('peer.turn.completed',{...params,background:{tasks:1,crons:0}});
  assert.equal(notices().size,0);
  await broker.dispatch('peer.turn.completed',params);
  assert.equal(notices().size,1);
  assert.match([...notices().values()][0]!,new RegExp(request));
  store.saveEndpoint({...store.endpoint(c.id)!,epoch:'rotated'});
  assert.equal(notices().size,0);
});

test('Gemini 只接受已核实的本轮 MCP 步骤，新的规划必须晚于最后一次向原作者发信',t=>{
  const {store,c}=fixture(t),ledger=store.rooms;
  const input=registration('agy','agy-worker',{state:'ready'});
  input.endpoint.mode='agy-acp';
  const worker=store.updatePeer(store.register(input).id,{owner:'nxbridge'}),room=ledger.create([c.id,worker.id]);
  const request=ledger.accept({roomId:room.id,expectedRevision:room.revision,senderId:c.id,callId:'ask',
    body:'检查',addressees:[{peerId:worker.id,replyRequired:true}]}).message.id;
  ledger.transition(ledger.deliveryFor(request,worker.id)!,'contextObserved');
  for(const step of [3,6])ledger.accept({roomId:room.id,expectedRevision:room.revision,senderId:worker.id,callId:'agy:'+step,
    body:'进度',inReplyTo:step===3?request:undefined,addressees:[{peerId:c.id,replyRequired:false}]});
  const results:string[]=[],duties=new RoomReplyDuties(store,(_peer,id)=>results.push(id));
  const evidence={roomMessageIds:[request],promptStep:1,mcpSteps:[3,6],lastWorkStep:7};
  duties.ended(worker,'parallel',{...evidence,lastWorkStep:5});
  duties.ended(worker,'unproved',{...evidence,mcpSteps:[3]});
  duties.ended(worker,'previous',{...evidence,promptStep:4});
  assert.deepEqual(results,[]);
  duties.ended(worker,'later',evidence);
  assert.equal(results.length,1);
});

test('首答前被清理的新信仍撤销旧任务提醒，原答复照常结算',t=>{
  const f=setup(t),{ledger,store,c,x,third,request}=f;
  const newer=f.send(c.id,[x.id]);
  ledger.transition(ledger.deliveryFor(newer,third.id)!,'contextObserved');
  store.maintain({maxMessages:0});
  assert.equal(ledger.message(newer),undefined);
  f.restart();
  const first=f.reply();f.next();f.work();f.end();
  assert.equal(ledger.deliveryFor(request,x.id)?.replyMessageId,first);
  assert.ok(!f.active()&&!f.offer());
});

test('作者同一会话同一代次重连后，旧任务不唤醒新窗口',t=>{
  const f=setup(t),{store,c}=f;
  f.reply();f.next();f.work();
  const endpoint=store.endpoint(c.id)!;
  store.deactivate(c.id);store.saveEndpoint(endpoint);
  f.end();
  assert.ok(!f.active()&&!f.offer());
});

test('回答另一位作者不覆盖本轮最后给原作者的报告',t=>{
  const f=setup(t),{third,x}=f;
  const other=f.send(third.id,[x.id],{replyPolicy:'named'});
  f.reply();f.next();f.work();
  f.send(x.id,[third.id],{inReplyTo:other});
  f.end();
  assert.ok(f.active()&&f.offer()?.wake);
});

test('原作者另发定向消息撤销提醒，联系旁人不影响，后续消息清理和重启后也不会复活',t=>{
  const f=setup(t),{ledger,store,c,x,third,request}=f;
  const first=f.reply();f.next();f.work();f.end();
  f.send(c.id,[third.id]);f.restart();
  assert.ok(f.active()&&f.offer()?.wake);
  const contact=f.send(c.id,[x.id]);

  ledger.transition(ledger.deliveryFor(contact,third.id)!,'contextObserved');
  store.maintain({maxMessages:0});
  assert.equal(ledger.message(contact),undefined);
  assert.equal(ledger.deliveryFor(request,x.id)?.replyMessageId,first);
  assert.ok(ledger.message(first));
  f.restart();f.end();
  assert.equal(f.active(),false);assert.ok(!f.offer()?.wake);
});
