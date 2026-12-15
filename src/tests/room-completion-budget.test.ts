import assert from 'node:assert/strict';
import {appendFileSync,writeFileSync} from 'node:fs';
import path from 'node:path';
import test,{type TestContext} from 'node:test';
import type {Budget} from '../broker/health/completion-wake-budget.js';
import {roomNoticeScope} from '../broker/health/contracts.js';
import {DeliveryHealth} from '../broker/health/delivery.js';
import {TurnEndCoordinator} from '../broker/turn-end.js';
import {TurnEndEvidence,type TurnEndStats} from '../broker/turn-end-evidence.js';
import {writeConfiguration} from '../config/configuration.js';
import {Store} from '../storage/store.js';
import type {Peer} from '../types.js';
import {fixture} from './support/broker-fixture.js';
import {composerAuthority} from './support/composer.js';
import {modelTraces} from './support/model-traces.js';
import {registration} from './support/registration.js';
import {temporary} from './support/temporary.js';

const idle=():TurnEndStats=>({startedAt:Date.now(),actions:0,workTools:0,covered:true});
function scope(store:Store,peer:Peer){
  const room=store.cooperationFor(peer.id)!;
  return roomNoticeScope(room.id,room.membershipId,peer,store.endpoint(peer.id)?.epoch,store.bindings.current(peer.id)?.epoch);
}
function setup(t:TestContext,file?:string){
  t.mock.timers.enable({apis:['Date'],now:1000000});
  const store=new Store(':memory:');t.after(()=>store.close());
  const register=(name:string,host:'claude'|'codex')=>{
    const input=registration(host,name,{state:'ready'});
    Object.assign(input.endpoint,{configHome:input.cwd,nativeSession:{interactive:true},address:name,
      ...(host==='codex'?{mode:'embedded',processKind:'foreground'}:{})});
    return store.register(input);
  };
  const c=register('claude','claude'),x=register('codex','codex'),room=store.rooms.create([x.id,c.id]).id;
  const options={owned:()=>false,source:()=>file,stats:()=>undefined,gate:()=>undefined};
  let config=4;
  const open=()=>new TurnEndCoordinator(store,new DeliveryHealth(store),options,()=>config);
  let turns=open();
  const configure=(limit:number)=>{config=limit;turns.roomBudget.configure();};
  const admit=(id:string,peer=c)=>turns.roomBudget.admit(room,id,scope(store,peer),peer.id);
  return{store,c,x,room,configure,admit,get turns(){return turns;},get budget(){return turns.roomBudget;},
    get config(){return config;},restart:()=>{turns=open();},tick:()=>t.mock.timers.tick(10)};
}

interface Slot {phase:string;b:{cap:number;config:number;used:number;lease:string;current:boolean}}
for(const [name,frames] of modelTraces<Slot>('roomCompletion')){
  test('Quint roomCompletion 房间共享额度回放 '+name,t=>{
    const f=setup(t),{store,c,x,room}=f,id='reply-owed',target=scope(store,c);
    const initial=Date.now();let other=0;
    for(const [index,{event,state}] of frames.entries()){
      f.tick();

      const phase=frames[index-1]?.state.phase;
      switch(event){
        case 'zero':f.configure(0);break;
        case 'lower':f.configure(2);break;
        case 'raise':f.configure(4);break;
        case 'reserve':if(phase==='due')f.admit(id);break;
        case 'other':f.admit('other-'+(++other),x);break;
        case 'submit':case 'uncertain':
          if(f.budget.reservedAllowed(room,id,target)){
            if(event==='submit')f.budget.started(room,id,target,'turn');
            else f.budget.retire(room,id,target);
          }else if(phase==='held')f.budget.beforeSubmitFailed(room,id,target);
          break;
        case 'knownUnsent':case 'busy':case 'append':case 'left':case 'closed':case 'settled':
          f.budget.beforeSubmitFailed(room,id,target);break;
        case 'restart':f.restart();break;
        case 'oldHuman':f.turns.human(x,'old',initial-1);break;
        case 'lateHuman':f.turns.human(x,'late',initial+1);break;
        case 'human':
          if(phase==='held')f.budget.beforeSubmitFailed(room,id,target);
          f.turns.human(x,'fresh',Date.now());break;
        case 'inert':case 'worked':case 'staleReceipt':
          f.turns.complete(c,{turnId:event==='staleReceipt'?'stale':'turn',completedAt:Date.now(),
            stats:{...idle(),actions:event==='worked'?1:0},interventions:[{id,inert:event!=='worked'}]});break;
      }
      const value=store.setting<Budget>('roomCompletionBudget:'+room)!;
      const entry=value.reservations.find(row=>row.id===id),status=f.budget.status(room);
      const lease=entry?.state==='reserved'?'held':entry?.state==='started'||entry?.state==='unproven'?entry.state:'none';
      assert.deepEqual({cap:status.limit,config:f.config,used:status.used,lease,current:lease!=='none'&&entry?.epoch===value.epoch},
        state.b,name+' 第 '+index+' 步 '+event);
    }
  });
}

test('房间成员竞争同一份额度，未知提交不重放，不阻断独立预约和其他房间',t=>{
  const f=setup(t),{room,store,c,x}=f,target=scope(store,c);
  assert.ok(f.admit('unknown'));f.budget.retire(room,'unknown',target);
  assert.equal(f.budget.reservedAllowed(room,'unknown',target),false);
  assert.equal(f.admit('unknown'),undefined);
  assert.ok(f.admit('second'));assert.ok(f.admit('third',x));assert.ok(f.admit('fourth',x));
  assert.equal(f.budget.acceptedId(room,['other','unknown'],target),'unknown');
  assert.equal(f.budget.acceptedId(room,['second','unknown'],target),undefined);
  assert.equal(f.budget.acceptedId(room,['second','third'],scope(store,x)),'third');
  for(let i=0;i<20;i++)assert.equal(f.admit('extra-'+i,i%2?x:c),undefined);
  const peer=store.register(registration('codex','elsewhere',{state:'ready'})),separate=store.rooms.create([peer.id,store.placeholder('agy',peer.cwd).id]);
  assert.equal(f.admit('cross',peer),undefined);
  assert.ok(f.budget.admit(separate.id,'unknown',scope(store,peer),peer.id));
  assert.equal(f.budget.status(separate.id).used,1);
  assert.equal(f.budget.beforeSubmitFailed(room,'unknown',scope(store,x)),false);
  assert.ok(f.budget.beforeSubmitFailed(room,'unknown',target));
  assert.equal(f.budget.beforeSubmitFailed(room,'unknown',target),false);
  assert.equal(f.budget.status(room).used,3);
  assert.ok(f.admit('unknown'));assert.equal(f.budget.status(room).used,4);
});

test('多次调额和重启保留执行顺序，迟到输入只兑现已生效的上限和输入前的扣费',t=>{
  const f=setup(t),{x,room}=f;
  f.configure(0);f.tick();f.configure(2);
  const raised=Date.now();f.tick();assert.equal(f.admit('blocked'),undefined);
  f.configure(6);f.tick();f.configure(4);f.restart();
  f.turns.human(x,'ambiguous',raised);
  assert.equal(f.budget.status(room).limit,0,'同毫秒的提额没有严格早于输入');
  f.turns.human(x,'after-first',raised+1);assert.equal(f.budget.status(room).limit,2);
  f.tick();assert.ok(f.admit('first'));const between=Date.now()+1;
  f.tick();assert.ok(f.admit('second'));f.tick();
  f.turns.human(x,'after-both',between);
  assert.equal(f.budget.status(room).limit,4);assert.equal(f.budget.status(room).used,1);
  f.turns.human(x,'after-both',Date.now());f.turns.human(x,'older',between-1);
  assert.equal(f.budget.status(room).used,1);
});

test('尚未触发提醒的房间经配置重载先关闭再提额，仍要等下一次人工输入',async t=>{
  const {broker,store,c,x}=fixture(t),room=store.rooms.create([x.id,c.id]).id;
  const reload=async (value:number)=>{
    writeConfiguration(broker.home,[{key:'collaboration.completion_wake_limit',value}],'terminal');
    await broker.dispatch('reload',{});
  };
  await reload(0);await reload(4);
  assert.equal(broker.turnEnds.roomBudget.status(room).limit,0);
  assert.equal(broker.turnEnds.roomBudget.admit(room,'fresh',scope(store,c),c.id),undefined);
});

test('房间巡检可补做尚未落盘的降额，不在只读事务中嵌套写锁',async t=>{
  const {broker,store,c,x}=fixture(t,{completionWakeLimit:4});
  const room=store.rooms.create([x.id,c.id]).id;
  broker.turnEnds.roomBudget.initialize(room);
  broker.config.completionWakeLimit=0;
  await (broker as unknown as {pumpRooms():Promise<void>}).pumpRooms();
  assert.equal(store.setting<{limit:number}>('roomCompletionBudget:'+room)?.limit,0);
});

test('只有成员、代次和轮次匹配的完整无动作回执才能退款',t=>{
  const f=setup(t),{c,x,room,store}=f,target=scope(store,c);
  const finish=(peer:Peer,turnId:string,stats:TurnEndStats,interventions?:{id:string;inert:boolean}[])=>
    f.turns.complete(peer,{turnId,completedAt:Date.now(),stats,interventions});
  assert.ok(f.admit('late'));f.restart();
  finish(c,'unrelated',idle());finish(x,'same',idle(),[{id:'late',inert:true}]);
  assert.equal(f.budget.status(room).used,1);
  finish(c,'late-receipt',idle(),[{id:'late',inert:true}]);assert.equal(f.budget.status(room).used,0);
  assert.ok(f.admit('bound'));assert.ok(f.budget.started(room,'bound',target,'native'));
  assert.equal(f.budget.reservedAllowed(room,'bound',target),false);
  assert.equal(f.budget.beforeSubmitFailed(room,'bound',target,'other'),false);
  finish(c,'different',idle(),[{id:'bound',inert:true}]);finish(c,'native',{...idle(),covered:false});
  finish(c,'late-receipt',idle(),[{id:'late',inert:true}]);assert.equal(f.budget.status(room).used,1);
  finish(c,'native',idle());assert.equal(f.budget.status(room).used,0);
  for(const [index,stats] of [{...idle(),actions:1},{...idle(),workTools:1},idle()].entries()){
    const id='acted-'+index;assert.ok(f.admit(id));assert.ok(f.budget.started(room,id,target,id));
    finish(c,id,stats,[{id,inert:index!==2}]);finish(c,id,idle());
    assert.equal(f.budget.status(room).used,index+1);
  }
  assert.ok(f.admit('old'));assert.ok(f.budget.started(room,'old',target,'old'));
  f.tick();store.rooms.leave(room,c.id);f.tick();store.rooms.join(room,c.id);
  finish(c,'old',idle());f.turns.human(c,'before-rejoin',Date.now()-1);
  assert.equal(f.budget.status(room).used,4);
  f.turns.human(c,'current',Date.now());
  assert.equal(f.budget.admit(room,'stale',target,c.id),undefined);
  assert.ok(f.admit('new'));finish(c,'old',idle());assert.equal(f.budget.status(room).used,1);
});

test('Codex 完成广播早于提交响应时只按同一轮的完整统计退款',t=>{
  const {broker,store,c,x,codex}=fixture(t),room=store.rooms.create([x.id,c.id]).id;
  const budget=broker.turnEnds.roomBudget,target=scope(store,x),endpoint=store.endpoint(x.id)!;
  for(const [index,result] of ['failed','interrupted','completed'].entries()){
    const id='early-'+index,turnId='native-'+index;
    assert.ok(budget.admit(room,id,target,x.id));
    for(const [method,status] of [['turn/started','inProgress'],['turn/completed',result]])
      codex.emit('native',{address:endpoint.address,message:{method,params:{threadId:x.sessionId,turn:{id:turnId,status}}}});
    assert.equal(budget.status(room).used,index+1);
    assert.ok(budget.started(room,id,target,turnId));
    assert.equal(budget.status(room).used,result==='completed'?index:index+1);
  }
});

test('房间真实发信即使没有原生工具计数也不能按无动作退款',async t=>{
  const {broker,store,c,x}=fixture(t);broker.enableRooms();
  const room=store.rooms.create([x.id,c.id]).id,budget=broker.turnEnds.roomBudget,target=scope(store,x);
  assert.ok(budget.admit(room,'wake',target,x.id));assert.ok(budget.started(room,'wake',target,'send'));
  await broker.dispatch('room.send',{actor:{host:x.host,sessionId:x.sessionId,memberId:x.id,turnId:'send',callId:'call'},message:'已收悉',to:c.id});
  broker.turnEnds.complete(x,{turnId:'send',completedAt:Date.now(),stats:idle()});
  assert.equal(budget.status(room).used,1);
});

test('Claude 房间只有当前原生窗口的输入凭据补额，普通 prompt 和旧窗口不能补额',async t=>{
  const {broker,store,c,x}=fixture(t),room=store.rooms.create([x.id,c.id]).id;
  const budget=broker.turnEnds.roomBudget,actor={host:'claude' as const,sessionId:c.sessionId!,callId:'native'};
  store.saveEndpoint({...store.endpoint(c.id)!,nativeSession:{interactive:true}});
  const authority=await composerAuthority(broker,actor);
  const human={human_origin:'composer',human_turn_id:'human',human_input_at:Date.now()};
  await broker.dispatch('peer.prompt',{actor,...human});assert.equal(budget.humanInputAt(room),undefined);
  await broker.dispatch('peer.prompt',{...authority,...human});assert.equal(budget.humanInputAt(room),human.human_input_at);
  assert.ok(budget.admit(room,'wake',scope(store,x),x.id));
  await broker.dispatch('peer.prompt',{...authority,...human});
  store.saveEndpoint({...store.endpoint(c.id)!,nativeSession:{interactive:false}});
  assert.equal(budget.recordHuman(c,'background',Date.now()),false);
  assert.equal(budget.status(room).used,1);
});

test('Codex 房间按原生轮次来源补额，排队、自唤醒和无窗口记录均无效，断流不能证明无动作',async t=>{
  const file=path.join(temporary(t),'native.jsonl'),f=setup(t,file),{x,room,store}=f;
  const own=await f.turns.origin(x,'queue');
  writeFileSync(file,JSON.stringify({type:'session_meta',payload:{id:x.sessionId}})+'\n','utf8');
  const append=async (turn:string,source:string,id:string)=>{
    f.tick();
    const row=(payload:object)=>JSON.stringify({timestamp:new Date().toISOString(),type:'event_msg',payload})+'\n';
    appendFileSync(file,row({type:'task_started',turn_id:turn,turn_attribution:{turn_id:turn,turn_trigger:source}})+
      row({type:'item_completed',turn_id:turn,thread_id:x.sessionId,item:{type:'UserMessage',client_id:id}})+
      row({type:'task_complete',turn_id:turn}),'utf8');
    await f.turns.scan(x);
  };
  assert.ok(f.admit('initial'));await append('own','user',own.clientUserMessageId);await append('queued','queue','native');
  assert.equal(f.budget.status(room).used,1);
  const endpoint=store.endpoint(x.id)!;
  store.saveEndpoint({...endpoint,nativeSession:{},processKind:undefined});
  await append('no-window','user','ui-1');assert.equal(f.budget.status(room).used,1);
  store.saveEndpoint(endpoint);await append('real','user','ui-2');assert.equal(f.budget.status(room).used,0);
  const evidence=new TurnEndEvidence();
  for(const turn of ['lost','complete']){
    assert.ok(f.admit(turn,x));assert.ok(f.budget.started(room,turn,scope(store,x),turn));
    evidence.observe(x,endpoint,{method:'turn/started',params:{turn:{id:turn}}});
    if(turn==='lost')evidence.disconnected(endpoint.address,[x],()=>endpoint);
    evidence.observe(x,endpoint,{method:'turn/completed',params:{turn:{id:turn,status:'completed'}}});
    f.turns.complete(x,{turnId:turn,completedAt:Date.now(),stats:evidence.get(x,endpoint,turn,true)});
    assert.equal(f.budget.status(room).used,1);
  }
});
