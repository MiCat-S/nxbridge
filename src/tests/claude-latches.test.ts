import test,{type TestContext} from 'node:test';
import assert from 'node:assert/strict';
import {Broker,type Adapters} from '../broker/coordinator.js';
import {AgyAdapter} from '../hosts/agy/adapter.js';
import {mod,type ModExecution} from '../integration/mod/mod-control.js';
import {fixture} from './support/broker-fixture.js';
import {FakeAdapter} from './support/fake-adapter.js';
import {harness} from './support/mod-harness.js';
import {modelTraces} from './support/model-traces.js';
import {registration} from './support/registration.js';

type Frame={peer:string;reason:string;turn:number;retry:boolean};
const runs=new Map(modelTraces<Frame>('memberLatches'));
const text='只进宿主的本人输入';
const prompt={origin:{kind:'composer'},text};
const fold={door:'delivery',origin:prompt.origin,message:{type:'attachment',name:'queued_command',
  content:[{type:'text',text:'while you were working:\n'+text+'\n\nThis is how Claude Code surfaces'}]}};

function deferred<T=void>(){
  let resolve!:(value:T)=>void;
  const promise=new Promise<T>(done=>{resolve=done;});
  return{promise,resolve};
}


async function session(t:TestContext){
  const f=fixture(t),{c,x,store}=f,home=f.broker.home,memory=new Map<string,any>();
  const pair=store.pair(c.id,x.id);
  let broker=f.broker;
  const install=()=>{
    broker.adapters.agy=new AgyAdapter(home,{},async()=>{throw Error('禁止启动原生后台');});
    broker.installRoomSupport();
  };
  install();
  const now=Date.now()+50;t.mock.method(Date,'now',()=>now);
  const record={sessionId:c.sessionId!,cwd:c.cwd,procStart:'test'};
  const actor=()=>{
    const {key,epoch}=store.bindings.current(c.id)!;
    return{host:'claude' as const,sessionId:record.sessionId,callId:'latch',binding:{key,epoch}};
  };
  const saved=()=>memory.get('native-turn:'+actor().binding.epoch);
  const faults={pausePrompt:false,resetLost:false};
  const wires:any[]=[],submissions:any[]=[];
  const execution:ModExecution={home,configHome:home,identity:{record,pid:process.pid,
    native:{pid:process.pid,parentPid:process.ppid,name:'claude',startedAt:'test'}},
    request:async<T>(method:string,params:any)=>{
      if(method==='peer.prompt')submissions.push(params);
      if(method==='peer.state'&&params.state==='busy'&&faults.resetLost){
        faults.resetLost=false;
        throw Error('已登记，恢复工作状态丢失');
      }
      return broker.dispatch(method,params) as Promise<T>;
    }};
  const execute=(input:any)=>mod(input,execution);
  const entered=deferred(),release=deferred<boolean>();
  async function load(disconnected=false){
    const h=await harness({store:memory});h.session(record.sessionId);
    h.response('monitor',{notices:[]});
    h.response('context-end',()=>broker.dispatch('context.end',{actor:actor(),reason:'switch'}));
    for(const op of ['context-start','register','prompt','state','status'])h.response(op,async(input:any)=>{
      wires.push(input);
      if(disconnected&&op==='context-start')throw Error('首个登记丢失');
      if(op==='prompt'&&faults.pausePrompt){
        faults.pausePrompt=false;entered.resolve();
        if(await release.promise)await execute(input);
        throw Error('本人输入回执丢失');
      }
      return execute(input);
    });
    await h.run('session.start',{});
    return h;
  }
  const peer=()=>store.peer(c.id);
  const restart=async()=>{
    await broker.stop();
    broker=new Broker(store,f.broker.config,{claude:new FakeAdapter(),codex:new FakeAdapter()} as unknown as Adapters,home);
    install();
  };
  const finish=async()=>{if(broker!==f.broker)await broker.stop();};
  const promote=()=>store.rooms.promotePair(pair.id,store.register(registration('agy','g')).id,store.rooms.room(pair.id)!.revision);
  const enable=(enabled:boolean)=>broker.dispatch('member.switch',{actor:{host:'codex',sessionId:x.sessionId,callId:'switch'},
    enabled,user_requested:true,origin:'composer',target:'partner'});
  return{load,execute,peer,store,wires,submissions,faults,actor,entered,release,saved,restart,finish,promote,enable,
    dispatch:(method:string,payload:unknown)=>broker.dispatch(method,payload)};
}

const decision=(id:string,config=false)=>({to:'collector',event:'tool_decision',
  attributes:{tool_use_id:id,decision:'accept',source:config?'config':'user_temporary'}});
const permission=(id:string)=>({session_id:'c',tool_name:'Bash',tool_use_id:id});

for(const name of ['prompt','fold','ack','earlyTerminal','epoch','promptRotation','overlap','waitRace','waits','lostWait','disabled']){
  test('Claude 本人输入与原生审批轨迹 '+name,async t=>{
    const s=await session(t),frames=runs.get(name)!;
    let h=await s.load(),turnId='',submitted:Promise<unknown>|undefined,pending:Promise<unknown>|undefined;
    const gate=deferred(),submitting=deferred();
    const open=deferred(),close=deferred(),controller=new AbortController();
    let asking:Promise<unknown>|undefined;
    const latest=(op:string)=>s.wires.findLast(entry=>entry.operation===op);
    for(const [i,{event,state}] of frames.entries()){
      const point=name+' '+event;
      switch(event){
        case'window':break;
        case'queue':await h.run('prompt.submit',{...prompt,turnId});break;
        case'begin':{
          turnId='root-'+state.turn;

          if(frames[i+1]?.event==='consume')break;
          const ask=name==='waits'||name==='waitRace';
          if(ask)await h.run('prompt.submit',{origin:{kind:'bridge'},text});
          await h.run('turn.start',{turnId,text:submitted||ask?text:'原生工作'});break;
        }
        case'submitBegin':
          submitted=h.run('prompt.submit',{...prompt,turnId},async()=>{submitting.resolve();await gate.promise;return{text};});
          await submitting.promise;break;
        case'consume':case'fold':case'submitAccepted':
          s.faults.pausePrompt=true;
          if(event==='submitAccepted'){pending=submitted;gate.resolve();}
          else pending=event==='fold'?h.run('session.append',fold):h.run('turn.start',{turnId,text});
          await s.entered.promise;
          assert.ok(latest('prompt').turnScope,point);
          assert.ok(!JSON.stringify(s.saved()).includes(text),point);
          if(event==='fold')assert.equal(latest('prompt').human_turn_id,undefined,'合并输入只恢复投递');
          break;
        case'drop':case'ackLost':s.release.resolve(event==='ackLost');await pending;break;
        case'terminal':case'completed':case'interrupted':await h.run('turn.complete',{turnId,isAborted:event==='interrupted'});break;
        case'permission':case'permissionB':await h.run('classic.PermissionRequest',permission(event==='permission'?'a':'b'));break;
        case'form':
          asking=h.run('tool.call',{tool:'AskUserQuestion',tool_use_id:'form'},async()=>{
            open.resolve();await close.promise;return{result:{answers:{}}};
          },controller.signal);
          await open.promise;break;
        case'abortForm':controller.abort();close.resolve();await asking;break;
        case'allow':case'allowB':case'config':case'otherConfig':case'resetLost':
          s.faults.resetLost=event==='resetLost';
          await h.run('telemetry.log',decision(event==='otherConfig'?'other':event==='allowB'?'b':'a',event==='config'||event==='otherConfig'));
          assert.equal(s.faults.resetLost,false,point);break;
        case'modReload':case'sameEpoch':h=await s.load();break;
        case'brokerRestart':case'handoff':await s.restart();break;
        case'disabled':case'enabled':await s.enable(event==='enabled');await h.tick('status');break;
        case'promote':s.promote();break;
        case'sessionEnd':
          await h.run('session.end',{reason:'resume'});
          s.release.resolve(false);await pending;
          assert.equal(s.saved(),undefined,point);break;
        case'latePrompt':await s.execute(latest('prompt'));break;
        case'lateReady':{
          const first=s.wires.find(w=>w.operation==='state'&&w.turnId==='root-1');
          await s.execute({...first,state:'ready',nativeHealth:{...first.nativeHealth,state:'ready',completion:'completed',terminal:true}});
          break;
        }
        case'check':case'liveWait':case'unknown':await h.tick('status');break;

        case'lostStop':case'fiveMinutes':case'before':case'ms':break;
        case'retry':case'retryReset':case'working':
          await h.tick('monitor');
          if(event==='retry'){
            const retry=latest('prompt');
            if(s.wires.filter(w=>w.operation==='prompt').length>1)
              assert.equal(retry.human_origin??retry.human_input_at??retry.human_turn_id,undefined,'恢复不重复发放补额');
          }
          break;
        default:assert.fail('未回放的事件 '+point);
      }
      assert.deepEqual([s.peer().state,s.peer().pauseReason??''],[state.peer,state.reason],point);

      if(!['promote','disabled','enabled'].includes(event)&&s.peer().enabled!==false)
        assert.equal(!!(s.saved()?.receipts?.prompt||s.saved()?.receipts?.wait),state.retry,point);
    }
    await s.finish();
  });
}

test('同轮旧的审批结束重报不能清除较新审批，空闲时重载仍能按工具编号核销',async t=>{
  const s=await session(t);let h=await s.load();
  await h.run('turn.start',{turnId:'root'});
  await h.run('classic.PermissionRequest',permission('first'));
  s.faults.resetLost=true;
  await h.run('telemetry.log',decision('first'));
  const reset=s.wires.findLast(w=>w.state==='busy');
  assert.ok(reset.turnScope&&reset.nativeHealth.waitRevision);
  await h.run('classic.PermissionRequest',permission('second'));
  await s.execute({...reset,nativeHealth:{...reset.nativeHealth,lastEventAt:Date.now()+5000}});
  assert.equal(s.peer().state,'needsHuman');
  await h.run('tool.call',{tool:'Bash',tool_use_id:'other'},async()=>({result:'并行的另一个工具完成'}));
  await h.tick('status');
  assert.equal(s.store.endpoint(s.peer().id)?.nativeHealth?.state,'needsHuman');
  h=await s.load();
  await h.run('tool.call',{tool:'Bash',tool_use_id:'next'},async()=>{
    await h.run('classic.PermissionRequest',permission('next'));
    assert.deepEqual(s.saved().receipts.waits,['tool:second','tool:next']);
    return{result:'重载后的工具结果'};
  });
  assert.deepEqual(s.saved().receipts.waits,['tool:second']);
  await h.run('telemetry.log',decision('first',true));
  assert.equal(s.peer().state,'needsHuman');
  await h.run('telemetry.log',decision('second',true));
  assert.equal(s.peer().state,'busy');
});

test('首次登记断线后，补回绑定并确认的本人输入不会再次提交',async t=>{
  const s=await session(t),h=await s.load(true);
  await h.run('prompt.submit',{origin:{kind:'bridge'},text});
  await h.run('turn.start',{turnId:'bound',text});
  assert.ok(s.submissions[0]?.turnScope);
  assert.equal(s.saved().receipts,undefined);
  await h.tick('monitor');
  assert.equal(s.submissions.length,1);
});

test('首次登记断线后只用补回的绑定保存未确认的本人输入',async t=>{
  const s=await session(t),h=await s.load(true);
  s.store.updatePeer(s.peer().id,{state:'paused',pauseReason:'interrupted'});
  s.faults.pausePrompt=true;
  await h.run('prompt.submit',{origin:{kind:'bridge'},text});
  const start=h.run('turn.start',{turnId:'bound',text});
  await s.entered.promise;
  const first=s.wires.find(w=>w.operation==='prompt');
  assert.ok(first.turnScope);
  assert.equal(first.turnScope,s.saved().receipts.scope);
  s.release.resolve(false);await start;
  assert.equal(s.peer().state,'paused');
  const next=await s.load();await next.tick('monitor');
  assert.equal(s.peer().state,'busy');
  assert.equal(s.saved().receipts,undefined);
});

test('用户提交跨过两次开轮，后来的同文输入无权开启投递',async t=>{
  const s=await session(t),h=await s.load();
  await h.run('turn.start',{turnId:'before'});
  await h.run('prompt.submit',prompt,async()=>{
    await h.run('turn.complete',{turnId:'before',isAborted:true});
    for(const id of ['first','second'])await h.run('turn.start',{turnId:id,text});
    return{text};
  });
  assert.equal(s.peer().pauseReason,'interrupted');
  assert.equal(s.submissions.length,0);
});

for(const boundary of ['升房','关闭后重新启用'])test('登记后'+boundary+'，旧输入与审批结束均不能借用新资格',async t=>{
  const s=await session(t),h=await s.load();
  await h.run('prompt.submit',prompt);
  await h.run('turn.start',{turnId:'first',text});
  const original=s.submissions.at(-1);
  assert.ok(original.turnScope);
  await h.run('classic.PermissionRequest',permission('active'));
  s.faults.resetLost=true;
  await h.run('telemetry.log',decision('active'));
  assert.equal(s.faults.resetLost,false);
  const reset=s.wires.findLast(w=>w.state==='busy');
  if(boundary==='升房')s.promote();
  else{await s.enable(false);await s.enable(true);}
  await h.tick('monitor');
  assert.equal(s.peer().state,'needsHuman');
  await s.execute(reset);
  assert.equal(s.peer().state,'needsHuman');
  const peer=s.peer();
  s.store.updatePeer(peer.id,{state:'paused',pauseReason:'interrupted'});
  assert.deepEqual(await s.dispatch('peer.prompt',original),{resumed:false,stale:true});
  assert.equal(s.peer().state,'paused');
});

for(const name of ['priorMod','legacyMod'])test('未重载的 Claude Mod 按原有轮序和下界结算 '+name,async t=>{
  const s=await session(t);await s.load();
  const original=s.wires.find(w=>w.operation==='context-start');
  const at=Date.now(),binding=s.actor().binding;
  let seq=0,turnId='',completion='';
  async function send(operation:string,state?:string){
    const terminal=!!completion;
    const turnFloor=s.store.endpoint(s.peer().id)?.claudeTurnFloor??0;
    return s.execute({...original,operation,binding,latchProtocol:undefined,contextStart:false,turnSeq:seq,turnId,state,
      nativeHealth:{turnId,turnSeq:seq,turnFloor,lastProgressAt:at,lastEventAt:at,
        state:terminal?'ready':'running',tools:[],...(terminal?{terminal,completion}:{})}});
  }
  for(const {event,state} of runs.get(name)!){
    switch(event){

      case'window':case'oldMod':case'queue':case'consume':case'drop':case'retry':case'before':case'fold':
      case'ms':case'submitBegin':case'submitAccepted':case'unknown':case'check':break;
      case'heartbeat':await s.dispatch('status',{actor:s.actor(),heartbeat:true});break;
      case'brokerRestart':await s.restart();break;
      case'legacyBegin':await s.dispatch('peer.state',{actor:s.actor(),state:'busy'});break;
      case'legacyPrompt':await s.dispatch('peer.prompt',{actor:s.actor()});break;
      case'lateReady':await s.dispatch('peer.state',{actor:{...s.actor(),turnId:'old-1'},state:'ready',turnSeq:1,turnFloor:0});break;
      case'begin':
        seq=Math.max(seq,s.store.endpoint(s.peer().id)?.claudeTurnFloor??0)+1;
        turnId='old-'+seq;completion='';await send('state','busy');break;
      case'interrupted':case'completed':
        completion=event;await send('state',event==='interrupted'?'paused':'ready');break;
      case'send':{
        const updates=t.mock.method(s.store,'updatePeer');
        await send('prompt');
        assert.ok(!updates.mock.calls.some(c=>c.arguments[1]?.state==='busy'),'不能短暂进入 busy');
        break;
      }
      default:assert.fail('未回放的事件 '+event);
    }
    assert.deepEqual([s.peer().state,s.peer().pauseReason??''],[state.peer,state.reason],event);
  }
  await s.finish();
});
