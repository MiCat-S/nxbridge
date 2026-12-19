import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import test,{type TestContext} from 'node:test';
import {setImmediate} from 'node:timers/promises';
import {shortRoomMessageId} from '../broker/rooms/message-ids.js';
import {currentUserMembership,observedUserOrigin} from '../broker/rooms/native-user.js';
import type {Actor} from '../types.js';
import {fixture} from './support/broker-fixture.js';
import {modelTraces} from './support/model-traces.js';
import {registration} from './support/registration.js';

type Viewer='A'|'B'|'C'|'pair';
interface View {
  viewer:Viewer;
  groups:{role:'asked'|'respondent';total:number;more:number;items:{request_id:string;status:string;user:boolean}[]}[];
  owed:boolean;
  pairPending:number;
}

function setup(t:TestContext){
  t.mock.timers.enable({apis:['Date'],now:Date.parse('2026-12-19T00:00:00Z')});
  const {broker,store,c,x,codex,claude}=fixture(t,{questionTimeoutMs:60_000});
  const rooms=broker.enableRooms(),engine=broker.questions;

  const pump=t.mock.method(broker,'pump',async()=>{}),sweep=t.mock.method(engine,'sweep');
  const enqueue=t.mock.method(broker.deliveryHealth,'enqueue');
  function foreground(name:string,pid:number){
    const input=registration('codex',name);
    return store.register({...input,endpoint:{...input.endpoint,mode:'embedded',configHome:broker.home,
      pid,processKind:'foreground',mcpForm:true}}).id;
  }
  store.saveEndpoint({...store.endpoint(c.id)!,nativeSession:{interactive:true},questionSupport:true});
  const ids={A:foreground('author',101),B:c.id,C:foreground('third',303),pair:x.id};
  const roomId=store.rooms.create([ids.A,ids.B,ids.C]).id;
  const room=()=>store.rooms.room(roomId)!;
  const actor=(who:Viewer):Actor=>{
    const peer=store.peer(ids[who]),binding=store.bindings.current(peer.id);
    return{host:peer.host,memberId:peer.id,sessionId:peer.sessionId!,callId:randomUUID(),
      ...(binding?{binding:{key:binding.key,epoch:binding.epoch}}:{})};
  };
  function origin(who:Viewer){
    const value=observedUserOrigin(store,ids[who],roomId);
    assert.ok(value);return value;
  }
  const requests:string[]=[];
  let ordinary:string|undefined,interrupt:(()=>void)|undefined,forms=0,notices=0;
  const first=()=>store.question(requests[0]!);
  function ask(event:string){
    const author=event==='askCA'?'C':event==='askBC'?'B':'A';
    const target=event==='askCA'||event==='selfA'||event==='holdA'?'A':event==='askBC'?'C':'B';
    const route={room:room(),respondentId:ids[target]},peer=store.peer(ids[author]),caller=actor(author);
    const questions=Array.from({length:event==='multiAB'?3:1},(_,i)=>({
      id:'field'+i,header:'私密标题'+i,question:'私密题干'+i,
      ...(peer.host==='claude'?{options:[{label:'甲'},{label:'乙'}],multiSelect:false}:{isOther:true}),
    }));

    const result=event==='forwardAB'?engine.requestUser(route,peer,caller,{questions},{mode:'forward',origin:origin('B')}):
      event==='selfA'?engine.requestUser(route,peer,caller,{questions},{mode:'inline',origin:origin('A')}):
      event==='holdA'?engine.requestUser(route,peer,caller,{questions},{mode:'held',reason:'user_window_unavailable'}):
      engine.create(route,peer,caller,{questions,task_user:{kind:'unique',origin:origin('C')}});
    requests.push(String(result.request_id));
  }
  function rotate(who:'A'|'B'|'C',event:string){
    const id=ids[who],old=store.bindings.current(id)!,endpoint=store.endpoint(id)!;
    const sessionId=event.startsWith('epoch')?old.sessionId:randomUUID();
    const epoch=event.startsWith('session')?old.epoch:randomUUID();
    store.transaction(()=>{
      store.updatePeer(id,{sessionId});
      store.bindings.save({...old,sessionId,epoch});
      store.saveEndpoint({...endpoint,bindingEpoch:epoch});

      if(event==='continueB')store.rotateContext(id,old,'fork',{continuation:true});
    });
  }
  function apply(event:string){
    switch(event){
      case'init':case'seeA':case'seeB':case'seeC':case'compact':case'resume':break;
      case'askAB':case'askCA':case'askBC':case'multiAB':case'forwardAB':case'selfA':case'holdA':ask(event);break;
      case'seePair':{
        const partner=store.register(registration('claude','old-pair'));
        const pair=store.pair(partner.id,x.id);
        engine.create(pair,x,actor('pair'),{questions:[{id:'other',header:'旧配对',question:'旧配对题干'}]});
        break;
      }
      case'answer':{
        const q=first();
        engine.answer(store.peer(ids.B),actor('B'),{request_id:q.id,
          answers:Object.fromEntries(q.items.map(item=>[item.question,'私密回答']))});
        break;
      }
      case'cancel':engine.cancel(store.peer(ids.A),first().id);break;
      case'fallback':
        engine.answer(store.peer(ids.B),actor('B'),{request_id:first().id,action:'needs_user'});
        assert.equal(first().userRouting,undefined);
        break;
      case'routeC':

        engine.configureUserRouting({
          capture:()=>undefined,resolve:q=>q.userOrigin,presentation:()=>({surface:'mcp'}),
          current:(_,window,settling)=>!!currentUserMembership(store,window,roomId,settling),
          present:({signal})=>new Promise<undefined>(resolve=>{
            forms++;interrupt=()=>resolve(undefined);
            signal.addEventListener('abort',interrupt,{once:true});
          }),
          notify:()=>{notices++;},
        });
        engine.answer(store.peer(ids.B),actor('B'),{request_id:first().id,action:'needs_user'});
        break;
      case'holdC':assert.ok(interrupt);interrupt();break;
      case'loseWindowC':store.updatePeer(ids.C,{owner:'nxbridge'});break;
      case'continueB':
        rotate('B',event);assert.ok(first().userRouting);assert.equal(first().userAudience,undefined);break;
      case'epochA':case'sessionA':rotate('A',event);break;
      case'epochB':case'sessionB':rotate('B',event);break;
      case'epochC':rotate('C',event);break;
      case'rejoinA':case'rejoinB':{
        const id=event==='rejoinA'?ids.A:ids.B;
        store.rooms.leave(roomId,id);store.rooms.join(roomId,id);break;
      }
      case'before':t.mock.timers.tick(59_000);break;
      case'tick':t.mock.timers.tick(1_000);break;
      case'ordinaryA':
        ordinary=rooms.send({actor:actor('C'),to:ids.A,message:'独立普通任务',reply_expected:true}).message.id;
        break;
      case'settleA':rooms.send({actor:actor('A'),to:ids.C,in_reply_to:ordinary,message:'普通任务已完成'});break;
      default:assert.fail('未知恢复事件 '+event);
    }
  }
  function snapshot(){
    const messages=store.rooms.history(roomId);
    return{questions:store.questions(),messages,deliveries:messages.flatMap(m=>store.rooms.deliveries(m.id)),
      pair:store.messages(),forms,notices,enqueue:enqueue.mock.callCount(),pump:pump.mock.callCount(),
      woken:[codex.woken.length,claude.woken.length]};
  }
  async function read(viewer:Viewer,compact=false){
    await setImmediate();
    const before=snapshot(),sweeps=sweep.mock.callCount();
    const result=await broker.dispatch('recovery.facts',{actor:actor(viewer),include_messages:compact,
      ...(compact?{message_ids:ordinary&&viewer==='A'?[ordinary]:[]}:{}),
    }) as {text:string};
    await setImmediate();
    assert.deepEqual(snapshot(),before,'恢复不得结算问题、改动通知、重开表单或唤醒成员');
    if(viewer!=='pair')assert.equal(sweep.mock.callCount(),sweeps,'房间恢复不得触发全库问题巡检');
    return result.text;
  }
  function expected(state:View){
    return state.groups.map(group=>{
      const entries=group.items.map(({request_id,status,user})=>{

        const id=requests[0xe - Number.parseInt(request_id.slice(-12),16)];
        assert.ok(id,request_id);
        const msg=group.role==='respondent'&&status==='pending'&&!user
          ?' msg='+shortRoomMessageId(store,roomId,store.question(id).messageId):'';
        return id+' ['+status+(user?', user':'')+']'+msg;
      });
      return 'questions '+group.role+' ('+group.total+'): '+entries.join(', ')+(group.more?' (+'+group.more+' more)':'');
    });
  }
  const owed=()=>ordinary&&'owed: '+shortRoomMessageId(store,roomId,ordinary);
  return{apply,read,expected,owed,first,actor,store,broker,roomId};
}

for(const [name,frames] of modelTraces<View>('roomRecoveryQuestions'))test('压缩后房间未决请求逐帧回放 '+name,async t=>{
  const f=setup(t);
  for(const [index,{event,state}] of frames.entries()){
    const why=name+' '+index+' '+event;
    f.apply(event);
    const text=await f.read(state.viewer,event==='compact'),lines=text.split('\n');
    const expected=f.expected(state),requestIds=/q-[0-9a-f-]{36}/g;
    assert.deepEqual(lines.filter(line=>line.startsWith('questions ')),expected,why);
    assert.deepEqual(text.match(requestIds),expected.join('\n').match(requestIds),why);
    assert.deepEqual(lines.filter(line=>line.startsWith('owed: ')),state.owed?[f.owed()]:[],why);
    assert.equal(Number(text.match(/pending questions: (\d+)/)?.[1]??-1),state.pairPending,why);
    assert.doesNotMatch(text,/私密标题|私密题干|私密回答|旧配对题干|answer_question/,why);
    if(event==='compact'&&state.owed)assert.match(text,/独立普通任务/,why);
  }
});

test('答题方可用摘要短号主动取回原题，重入前的旧原件不可作为新请求的指针',async t=>{
  const f=setup(t);
  f.apply('askAB');
  const q=f.first(),text=await f.read('B'),ref=text.match(/\] msg=(\S+)/)?.[1];
  assert.ok(ref&&ref.length<q.messageId.length&&q.messageId.startsWith(ref));
  const get=()=>f.broker.dispatch('messages.read',{actor:f.actor('B'),message_ids:[ref]});
  const read=await get() as {messages:{id:string;body:string}[]};
  assert.equal(read.messages[0]!.id,q.messageId);
  const body=JSON.parse(read.messages[0]!.body);
  assert.equal(body.request_id,q.id);assert.deepEqual(body.questions,q.items);
  f.apply('rejoinB');
  await assert.rejects(get(),{code:'message_unavailable'});
  f.apply('askAB');

  const current=f.store.pendingQuestionsInRoom(f.roomId).find(row=>row.id!==q.id)!;
  f.store.saveQuestion({...current,messageId:q.messageId});
  const recovered=await f.read('B');
  assert.deepEqual(recovered.split('\n').filter(line=>line.startsWith('questions ')),
    ['questions respondent (1): '+current.id+' [pending]']);
});
