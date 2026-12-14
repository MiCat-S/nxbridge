import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
import {PACKAGE_ROOT} from '../shared/package-location.js';
import {mod,type ModExecution} from '../integration/mod/mod-control.js';
import {AgyAdapter} from '../hosts/agy/adapter.js';
import {fixture} from './support/broker-fixture.js';
import {harness} from './support/mod-harness.js';
import {modelTraces} from './support/model-traces.js';

type Snapshot={peer:string;seq:number;proof:string;seen:boolean;known:boolean;pending:boolean;blocked:boolean;closed:boolean};
const hooks=(name:string)=>import(pathToFileURL(path.join(PACKAGE_ROOT,'plugins/claude/hooks',name+'.js')).href);

test('Claude 流失败时本人提交才返回，须等原生证实停止后才能报空闲',async()=>{
  const h=await harness();await h.run('session.start',{});
  await h.run('prompt.submit',{origin:{kind:'composer'},text:'任务'},async()=>{
    await h.run('turn.start',{turnId:'pending',text:'任务'});
    const stream=h.run('turn.step',{model:'model'},async function*(){throw Error('流中断');});
    await assert.rejects(async()=>{for await(const _ of stream){}},/流中断/);
    return {text:'任务'};
  });
  assert.ok(h.calls.some(x=>x.operation==='prompt'));
  assert.ok(!h.calls.some(x=>x.operation==='state'&&x.state==='ready'));
  await h.run('turn.complete',{turnId:'pending'});
  const last=h.calls.findLast(x=>x.operation==='state');
  assert.equal(last.nativeHealth.terminal,true);assert.equal(last.nativeHealth.completion,'failed');assert.equal(last.state,'ready');
});

test('Claude 状态排队期间换轮，旧中断不能借用新轮的原生身份',async()=>{
  const h=await harness();await h.run('session.start',{});await h.run('turn.start',{turnId:'old'});
  const {captureContext,call}=await hooks('mod-control'),context=await captureContext(h.$);
  let release!:()=>void,enter!:()=>void;
  const gate=new Promise<void>(resolve=>{release=resolve;}),entered=new Promise<void>(resolve=>{enter=resolve;});
  h.response('state',async()=>{enter();await gate;return{};});
  const first=call(h.$,'state',{context,state:'busy'});
  await entered;
  const queued=call(h.$,'state',{context,state:'paused'});
  const {startRootProgress}=await hooks('turn-state');
  await startRootProgress(h.$,context,'new');
  release();await Promise.all([first,queued]);
  assert.equal(h.calls.some(x=>x.operation==='state'&&x.state==='paused'),false);
});

test('Claude 重载首轮登记失败后从常规心跳取得绑定，下一次只带同一代的原生终态',async()=>{
  const memory=new Map<string,unknown>(),binding={key:'verified-window',epoch:'verified-epoch'};
  const result={context:{sessionId:'session',binding},value:{registered:true}};
  let h=await harness({store:memory});h.response('context-start',result);await h.run('session.start',{});
  await h.run('turn.start',{turnId:'old'});
  h.error('state',{code:'timeout',uncertain:true});await h.run('turn.complete',{turnId:'old',isAborted:true});
  h=await harness({store:memory});h.error('context-start',{code:'timeout',uncertain:true});
  h.response('status',result);await h.run('session.start',{});await h.tick('status');await h.tick('status');
  const statuses=h.calls.filter(x=>x.operation==='status');
  assert.equal(statuses[0].nativeHealth,undefined);
  assert.equal(statuses[1].nativeHealth.completion,'interrupted');
  assert.equal(statuses[1].nativeHealth.terminal,true);
  assert.equal(h.calls.some(x=>x.operation==='turn-completed'),false);
  h=await harness({store:memory});
  h.response('context-start',{...result,context:{sessionId:'session',binding:{...binding,epoch:'other-epoch'}}});
  await h.run('session.start',{});await h.tick('status');
  assert.equal(h.calls.find(x=>x.operation==='status').nativeHealth,undefined,'相同会话的另一窗口不能继承暂停');
});

test('Claude 干净结算后重载，启动失败时只按补回的同代读取持久下界',async t=>{
  const now=Date.now();t.mock.method(Date,'now',()=>now);
  const memory=new Map<string,unknown>(),binding={key:'window',epoch:'epoch'};
  const reply={context:{sessionId:'session',binding},value:{registered:true}};
  let h=await harness({store:memory});h.response('context-start',{...reply,turnFloor:5});
  await h.run('session.start',{});await h.run('turn.start',{turnId:'first'});await h.run('turn.complete',{turnId:'first'});
  assert.deepEqual(memory.get('native-turn:epoch'),{sessionId:'session',seq:now,turnFloor:5});

  h=await harness({store:memory});h.error('context-start',{code:'timeout'});h.response('register',{...reply,turnFloor:8});
  await h.run('session.start',{});await h.run('turn.start',{turnId:'after-reload'});
  const busy=h.calls.find(x=>x.operation==='state');
  assert.equal(busy.turnSeq,now+1);assert.equal(busy.nativeHealth.turnFloor,5,'不能借用本轮开始后才观察到的下界');
  await h.run('turn.complete',{turnId:'after-reload',isAborted:true});
  assert.equal(h.calls.findLast(x=>x.operation==='state').nativeHealth.turnFloor,5);
  h.response('status',reply);await h.snapshot();
  await h.run('turn.start',{turnId:'next'});
  assert.equal(h.calls.findLast(x=>x.operation==='state').nativeHealth.turnFloor,8,'老后台的无下界应答不能抹掉已有观察');

  h=await harness({store:memory});h.error('context-start',{code:'timeout'});
  h.response('register',{...reply,context:{...reply.context,binding:{...binding,epoch:'second'}}});
  await h.run('session.start',{});await h.run('turn.start',{turnId:'another-window'});
  assert.equal(h.calls.findLast(x=>x.operation==='state').nativeHealth.turnFloor,0);
});

test('Claude 启动和补登记均掉线，恢复后同代原生中断可从监测重报',async()=>{
  const binding={key:'window',epoch:'epoch'},memory=new Map<string,unknown>([['native-turn:epoch',{sessionId:'session',seq:50,turnFloor:10}]]);
  const h=await harness({store:memory});h.error('context-start',{code:'timeout'});h.error('register',{code:'timeout'});
  h.response('status',{context:{sessionId:'session',binding},value:{paired:false},turnFloor:10});h.response('monitor',{notices:[]});
  await h.run('session.start',{});await h.run('turn.start',{turnId:'disconnected'});await h.run('turn.complete',{turnId:'disconnected',isAborted:true});
  await h.tick('status');
  const saved=memory.get('native-turn:epoch') as {turnFloor:number;terminal:{completion:string}};
  assert.equal(saved.turnFloor,10);assert.equal(saved.terminal.completion,'interrupted');
  await h.tick('monitor');
  const receipt=h.calls.findLast(x=>x.operation==='state');
  assert.equal(receipt.state,'paused');assert.equal(receipt.nativeHealth.turnFloor,10);
  assert.equal(receipt.nativeHealth.turnId,'disconnected');assert.equal(receipt.nativeHealth.terminal,true);
});

test('Claude 开轮首次异步核验期间收到新下界，只在下一轮采用',async()=>{
  const h=await harness(),reply={context:{sessionId:'session',binding:{key:'window',epoch:'epoch'}},value:{registered:true}};
  h.response('context-start',{...reply,turnFloor:4});h.response('status',{...reply,turnFloor:7});await h.run('session.start',{});
  const id=h.$.session.id;
  let release!:()=>void;
  const gate=new Promise<void>(resolve=>{release=resolve;});
  h.$.session.id=async()=>{h.$.session.id=id;await gate;return id();};
  const opening=h.run('turn.start',{turnId:'before'});
  await h.snapshot();release();await opening;
  assert.equal(h.calls.findLast(x=>x.operation==='state').nativeHealth.turnFloor,4);
  await h.run('turn.start',{turnId:'after'});
  assert.equal(h.calls.findLast(x=>x.operation==='state').nativeHealth.turnFloor,7);
});


for(const [name,frames] of modelTraces<Snapshot>('claudeTerminal'))test('Claude 原生终态轨迹 '+name,async t=>{
  const {broker,c,store}=fixture(t),home=broker.home,memory=new Map<string,unknown>();
  broker.adapters.agy=new AgyAdapter(home,{},async()=>{throw Error('不启动原生后台');});
  broker.installRoomSupport();
  const at=Date.now()+10;t.mock.method(Date,'now',()=>at);
  const {captureContext}=await hooks('mod-control'),{pendingTerminal}=await hooks('turn-state');
  const record={sessionId:c.sessionId!,cwd:c.cwd,procStart:'test'};
  let drop:'before'|'after'|undefined;
  const execution:ModExecution={home,configHome:home,identity:{record,pid:process.pid,
    native:{pid:process.pid,parentPid:process.ppid,name:'claude',startedAt:'test'}},
    request:async<T>(method:string,params:unknown)=>{
      if(drop==='after'&&method==='peer.state'){drop=undefined;throw Error('登记已提交，状态请求丢失');}
      return broker.dispatch(method,params) as Promise<T>;
    }};
  const actor=()=>{
    const {key,epoch}=store.bindings.current(c.id)!;
    return {host:'claude',sessionId:record.sessionId,callId:'trace',binding:{key,epoch}};
  };
  const load=async()=>{
    const h=await harness({store:memory});
    h.session(record.sessionId);
    h.response('monitor',{notices:[]});
    h.response('context-end',()=>broker.dispatch('context.end',{actor:actor(),reason:'switch'}));
    for(const op of ['context-start','prompt','state','status'])h.response(op,(input:unknown)=>{
      if(drop==='before'&&op==='state'){drop=undefined;throw Error('登记前断线');}
      return mod(input,execution);
    });
    await h.run('session.start',{});
    return h;
  };
  let h=await load(),turnId='';
  const turns:{turnId:string;turnSeq?:number;turnFloor:number;terminal?:true}[]=[];
  let reading:{release:()=>void;started:Promise<unknown>}|undefined;
  const delayed:any[]=[];
  for(const {event,state} of frames){
    const point=name+' '+event;
    switch(event){
      case'init':break;
      case'start':case'human':case'lostStart':case'reading':{
        turnId='root-'+(turns.length+1);
        if(event==='human')await h.run('prompt.submit',{origin:{kind:'composer'},text:turnId});
        if(event==='reading'){
          const get=h.$.store.get;
          let release!:()=>void,enter!:()=>void;
          const gate=new Promise<void>(resolve=>{release=resolve;}),entered=new Promise<void>(resolve=>{enter=resolve;});
          h.$.store.get=async key=>{
            if(key.startsWith('native-turn:')){enter();await gate;}
            return get(key);
          };
          reading={release,started:h.run('turn.start',{turnId,text:turnId})};
          await entered;
        }else{
          if(event==='lostStart')drop='before';
          await h.run('turn.start',{turnId,text:turnId});
          assert.equal(drop,undefined,point);
        }
        const current=(await captureContext(h.$)).nativeHealth,previous=turns.at(-1);
        if(!reading&&previous&&current.turnFloor===previous.turnFloor)assert.ok(current.turnSeq>previous.turnSeq!,'同毫秒的下一轮也必须递增');
        turns.push(current);break;
      }
      case'legacyPrompt':await broker.dispatch('peer.prompt',{actor:actor()});break;
      case'legacyBusy':case'legacyWait':
        await broker.dispatch('peer.state',{actor:actor(),state:event==='legacyBusy'?'busy':'needsHuman'});break;
      case'stepError':{
        const stream=h.run('turn.step',{model:'model'},async function*(){throw Error('流中断');});
        await assert.rejects(async()=>{for await(const _ of stream){}},/流中断/);break;
      }
      case'fail':case'abort':case'complete':case'registered':case'registeredAbort':{
        drop=event.startsWith('registered')?'after':'before';
        const finish=['fail','registered'].includes(event)?
          h.run('classic.StopFailure',{session_id:record.sessionId,error:'rate_limit',error_details:'不保存在插件里的原始错误'}):
          h.run('turn.complete',{turnId,isAborted:event!=='complete'});
        if(reading){
          await new Promise<void>(resolve=>setImmediate(resolve));
          assert.equal(turns.at(-1)?.terminal,true,'终态确实先于轮序分配');
          assert.equal(turns.at(-1)?.turnSeq,undefined);
          assert.equal(h.calls.some(x=>x.operation==='state'),false,'分配完成前不得降级成无序状态');
          reading.release();await reading.started;reading=undefined;
        }
        await finish;
        assert.equal(drop,undefined,point);
        const request=h.calls.findLast(x=>x.operation==='state');
        assert.ok(request.turnSeq>0&&request.turnSeq===request.nativeHealth.turnSeq,point);
        delayed.push(request);break;
      }
      case'heartbeat':await h.tick('status');break;
      case'retry':await h.tick('monitor');break;
      case'reload':case'reopen':h=await load();break;
      case'end':await h.run('session.end',{reason:'resume'});break;
      case'switch':record.sessionId='next-session';turns.length=0;h=await load();break;
      case'lateReady':case'latePaused':case'lateClosed':{
        const request=delayed[0];
        assert.equal(request.state,event==='lateReady'?'ready':'paused');
        await mod({...request,nativeHealth:{...request.nativeHealth,lastEventAt:at+1000}},execution);
        break;
      }
      case'oldEpoch':case'oldSession':case'wrongProof':{
        const sender={...actor(),turnId};
        if(event==='oldEpoch')sender.binding.epoch='expired';
        if(event==='oldSession')sender.sessionId='expired';
        const attempt=broker.dispatch('peer.state',{actor:sender,turnSeq:turns.at(-1)?.turnSeq,turnFloor:turns.at(-1)?.turnFloor,state:'ready'});
        if(event==='wrongProof')await attempt;
        else await assert.rejects(attempt,{code:'stale_context'});
        break;
      }
      default:assert.fail('未回放的模型事件 '+event);
    }
    const context=await captureContext(h.$),endpoint=store.endpoint(c.id)!,health=endpoint.nativeHealth;
    const binding=store.bindings.current(c.id)!,closed=!!binding.transitioning;
    const saved=memory.get('native-turn:'+binding.epoch) as {turnFloor?:number;terminal?:{completion:string}}|undefined;
    assert.ok(!JSON.stringify(saved)?.includes('原始错误'),point);
    const proof=context.nativeHealth?.terminal?context.nativeHealth.completion:saved?.terminal?.completion;
    const local=turns.at(-1),seen=!!local?.turnSeq&&health?.turnSeq===local.turnSeq&&health.turnId===local.turnId&&health.turnFloor===local.turnFloor;
    if(saved?.terminal)assert.equal(saved.turnFloor,local?.turnFloor,point);
    const actual:Snapshot={peer:store.peer(c.id).state,seq:turns.length,seen,
      proof:closed?'':proof??'',known:!closed&&seen&&!!health?.terminal,pending:!!pendingTerminal(context),
      blocked:!!local&&local.turnFloor<(endpoint.claudeTurnFloor??0),closed};
    assert.deepEqual(actual,state,point);
    assert.equal(h.calls.some(x=>x.operation==='turn-completed'),false,point);
    if(closed)assert.equal(saved,undefined,point);
  }
});
