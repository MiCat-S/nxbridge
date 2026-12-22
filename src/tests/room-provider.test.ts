import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import test,{type TestContext} from 'node:test';
import {Broker,type Adapters} from '../broker/coordinator.js';
import {providerRetryInfo} from '../broker/health/turn-health.js';
import {DEFAULT_CONFIG} from '../config/defaults.js';
import {AgyAdapter} from '../hosts/agy/adapter.js';
import {Store} from '../storage/store.js';
import type {Actor,Peer} from '../types.js';
import {FakeAdapter} from './support/fake-adapter.js';
import {modelTraces} from './support/model-traces.js';
import {registration} from './support/registration.js';
import {temporary} from './support/temporary.js';

function setup(t:TestContext){
  const home=temporary(t),store=new Store(':memory:');
  const config={...DEFAULT_CONFIG,implicit:'never' as const,codexHome:home,claudeHome:home,
    codexBinary:process.execPath,claudeBinary:process.execPath};
  const start=()=>{
    const codex=new FakeAdapter(),claude=new FakeAdapter(),subscription={};
    const agy=new AgyAdapter(home,{},async()=>{throw Error('不运行原生宿主');});
    codex.deliveryTurnSubscription=()=>subscription;
    const broker=new Broker(store,config,{codex,claude,agy} as unknown as Adapters,home);
    t.mock.method(broker,'pump',async()=>{});
    broker.installRoomSupport();
    return{broker,codex,claude,subscription};
  };
  let {broker,codex,claude,subscription}=start();
  t.after(async()=>{await broker.stop();store.close();});
  const add=(host:'claude'|'codex',name:string)=>{
    const input=registration(host,name,{state:'ready'});
    input.endpoint.configHome=home;
    input.endpoint.roomCapability=1;
    return store.register(input);
  };
  const x=add('codex','source'),a=add('codex','reader'),b=add('claude','other');
  const ledger=store.rooms,room=ledger.create([x.id,a.id,b.id]);
  const actor=(peer:Peer):Actor=>({host:peer.host,memberId:peer.id,sessionId:peer.sessionId!,callId:randomUUID(),
    binding:store.bindings.current(peer.id)});
  const endpoint=()=>store.endpoint(x.id)!;
  const configEvent=(budget:object)=>codex.emit('providerRetries',{address:endpoint().address,budget});
  const budget=providerRetryInfo({model_provider:'one'});
  configEvent(budget);
  const native=(method:string,params:object,stale=false)=>{
    const sender=endpoint();
    codex.emit('native',{address:sender.address,sender,subscription:stale?{}:subscription,
      message:{method,params:{threadId:x.sessionId,...params}}});
  };
  const status=async(peer:Peer,extra:object={},caller=actor(peer))=>{
    const result=await broker.dispatch('status',{actor:caller,model_view:true,provider_notes:true,...extra}) as {notes?:{text:string}[]};
    const notices=result.notes?.filter(note=>note.text.includes('produced new model output'))??[];
    assert.ok(notices.length<=1);
    if(notices.length){
      assert.match(notices[0]!.text,/source .*same session/);
      assert.doesNotMatch(notices[0]!.text,/native-|原始故障|秘密正文|unix:|requestMaxRetries/);
    }
    return notices.length===1;
  };
  let index=0;
  const id=()=> 'native-'+index;
  const begin=(turn=id(),stale=false)=>native('turn/started',{turn:{id:turn,status:'inProgress',items:[]}},stale);
  const done=(status:string,turn=id(),stale=false)=>native('turn/completed',{turn:{id:turn,status,items:[]}},stale);
  const text=(turnId=id(),text='秘密正文',stale=false)=>native('item/completed',{turnId,item:{type:'agentMessage',text}},stale);
  const step=async(event:string)=>{
    switch(event){
      case 'init':break;
      case 'start':index++;begin();break;
      case 'duplicateStart':begin();break;
      case 'oldStart':begin('native-1');break;
      case 'retry':native('error',{turnId:id(),willRetry:true,error:{message:'原始故障'}});break;
      case 'failed':done('failed');break;
      case 'wrongTurnFailed':done('failed','other-turn');break;
      case 'wrongSubscriptionFailed':done('failed',id(),true);break;
      case 'end':done('completed');break;
      case 'text':text();break;
      case 'empty':text(id(),'  \t\n');break;
      case 'tool':native('item/completed',{turnId:id(),item:{type:'commandExecution',text:'工具输出'}});break;
      case 'oldText':text('native-1');break;
      case 'wrongTurn':text('other-turn');break;
      case 'wrongSubscription':text(id(),'秘密正文',true);break;
      case 'probe':await codex.probe(x);break;
      case 'provider':configEvent(providerRetryInfo({model_provider:'two'}));configEvent(budget);break;
      case 'rebind':{
        const ep=endpoint();
        store.deactivate(x.id,ep.epoch);
        store.saveEndpoint({...ep,active:true});
        assert.notEqual(endpoint().deliveryRevision,ep.deliveryRevision);
        break;
      }
      case 'disableEnable':
        store.updatePeer(x.id,{enabled:false});store.updatePeer(x.id,{enabled:true});break;
      case 'subjectRejoin':case 'rejoinA':{
        const peer=event==='rejoinA'?a:x;
        ledger.leave(room.id,peer.id);ledger.join(room.id,peer.id);
        break;
      }
      case 'restart':
        await broker.stop();
        ({broker,codex,claude,subscription}=start());
        break;
      case 'statusA':return status(a);
      case 'statusB':return status(b,{}, {...actor(b),memberId:undefined});
      case 'self':return status(x);
      case 'other':{
        const other=add('codex','late-reader');
        ledger.join(room.id,other.id);
        return status(other);
      }
      case 'heartbeat':return status(a,{heartbeat:true});
      case 'preview':return status(a,{model_view:false});
      case 'shortened':{
        const mock=t.mock.method(broker['roomServices']!.instructions,'codexStatus',()=>({room_id:room.id}));
        try{return await status(a);}finally{mock.mock.restore();}
      }
      case 'noSpace':{
        const mock=t.mock.method(broker['runtimeHealth'],'incidentNotes',()=>Array.from({length:3},()=>({text:'其他提醒'})));
        try{return await status(a);}finally{mock.mock.restore();}
      }
      default:assert.fail('未知事件 '+event);
    }
    return false;
  };
  const quiet=()=>{
    assert.equal(ledger.history(room.id).length,0);
    assert.equal(codex.woken.length+claude.woken.length,0);
    assert.equal(store.rawSetting('providerRecovery:'+x.id),undefined);
    assert.doesNotMatch(store.rawSetting('roomProvider:'+x.id)??'',/原始故障|秘密正文/);
  };
  return{step,status,actor,a,b,x,begin,native,text,id,configEvent,budget,quiet,store,broker,codex,endpoint,room};
}

for(const [name,trace] of modelTraces<{shown:boolean}>('roomProvider'))
test('房间模型恢复逐帧回放 '+name,async t=>{
  const f=setup(t);
  for(const [index,{event,state}] of trace.entries()){
    assert.equal(await f.step(event),state.shown,name+' #'+index+' '+event);
  }
  f.quiet();
});

test('供应商不变的重试预算调整不打断事故，错订阅、空编号与矛盾编号不参与证明',async t=>{
  const f=setup(t);
  for(const event of ['start','retry','failed','start'])await f.step(event);
  f.begin('unrelated',true);
  f.native('item/completed',{turnId:f.id(),turn:{id:'other'},item:{type:'agentMessage',text:'矛盾'}});
  f.text(' ');
  assert.equal(await f.status(f.a),false);
  f.configEvent({...f.budget,requestMaxRetries:25});
  f.text();
  assert.equal(await f.status(f.a,{}, {...f.actor(f.a),memberId:undefined}),false);
  assert.equal(await f.status(f.a),true);
  f.quiet();
});

test('提供商指纹未登记，或原查看者换会话，不以同名或成员号沿用证明',async t=>{
  const f=setup(t);
  f.configEvent({provider:'one'});
  for(const event of ['start','retry','failed'])await f.step(event);
  f.configEvent(f.budget);
  for(const event of ['start','text'])await f.step(event);
  assert.equal(await f.status(f.a),false);
  for(const event of ['retry','failed','start','text'])await f.step(event);
  const changed=f.store.updatePeer(f.a.id,{sessionId:'same-member-new-session'});
  assert.equal(await f.status(changed),false);
  assert.equal(await f.status(f.b),true);
  f.quiet();
});

test('房间暂停不能用投递许可拦截原生终态',async t=>{
  const f=setup(t);
  await f.step('start');
  f.store.rooms.setPaused(f.room.id,true);
  f.codex.deliveryTurnSubscription=()=>undefined;
  const ended=t.mock.method(f.broker['roomServices']!.replyDuties,'ended');
  await f.step('end');
  assert.equal(f.store.setting<{terminal:string}>('codexInput:'+f.x.id)?.terminal,'ready');
  assert.equal(f.broker.health.get(f.endpoint().address,f.x.sessionId!)?.completion,'completed');
  assert.equal(ended.mock.calls[0]?.arguments[1],f.id());
  f.quiet();
});

test('断线重连只延续原轮次，重复开轮和重试不能让旧轮在新线路上作证',async t=>{
  const f=setup(t),input=f.broker['codexInput'];
  await f.step('start');
  await f.step('retry');
  input.disconnected(f.x,f.endpoint());
  await f.step('rebind');
  input.reconnected(f.x,f.endpoint());
  assert.equal(input.observing(f.x,f.endpoint(),true),true);
  for(const event of ['duplicateStart','retry','failed','start','text'])await f.step(event);
  assert.equal(await f.status(f.a),false);
  for(const event of ['retry','failed','start','text'])await f.step(event);
  assert.equal(await f.status(f.a),true);
  f.quiet();
});

test('旧版 Mod 普通名册和缺少绑定的查询不消耗原成员的摘要',async t=>{
  const f=setup(t),actor=f.actor(f.b);
  for(const event of ['start','retry','failed','start','text'])await f.step(event);
  assert.ok(actor.binding);
  assert.equal(await f.status(f.b,{provider_notes:undefined},actor),false);
  await assert.rejects(f.status(f.b,{}, {...actor,binding:undefined}),{code:'stale_context'});
  await assert.rejects(f.status(f.b,{}, {...actor,via:'child'}),{code:'subagent_denied'});
  assert.equal(await f.status(f.b,{}, {...actor,memberId:undefined}),true);
  assert.equal(await f.status(f.b),false);
  f.quiet();
});
