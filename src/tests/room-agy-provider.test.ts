import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdirSync,writeFileSync} from 'node:fs';
import path from 'node:path';
import test,{type TestContext} from 'node:test';
import {AgyRoomCustody} from '../broker/rooms/agy-custody.js';
import {AGY_PROVIDER_REVIEW} from '../broker/rooms/agy-provider-state.js';
import {AgyRoomRuntime} from '../broker/rooms/agy-runtime.js';
import {DEFAULT_CONFIG} from '../config/defaults.js';
import {AgyAdapter} from '../hosts/agy/adapter.js';
import type {AgyHostOps,AgyPromptInput,AgyPromptReceipt,AgyReattachOptions} from '../hosts/agy/contracts.js';
import {pinAgyTranscriptRoot} from '../hosts/agy/hook-bundle.js';
import type {Peer} from '../types.js';
import {fixture as brokerFixture} from './support/broker-fixture.js';
import {modelTraces} from './support/model-traces.js';
import {temporaryAlias} from './support/temporary.js';

type View={kind:string;turn:number};
type Signals={providerSignal(peer:Peer,scope:string,turn:string,kind:'failure'|'output'):void};
const answer={state:'observed',stopReason:'end_turn',producedOutput:true,modelResponse:true} as const;

function terminal(event:string):AgyPromptReceipt{
  switch(event){
    case 'rpc503':case 'partial503':
      return{state:'unknown',code:'agy_provider_error',retryReady:true,producedOutput:event==='partial503',
        providerError:{code:'agy_provider_error',httpStatus:503}};
    case 'log503':case 'reply':return answer;
    case 'toolOnly':case 'legacy':return{state:'observed',stopReason:'end_turn',producedOutput:true};
    case 'noOutput':return{state:'observed',stopReason:'end_turn',producedOutput:false};
    case 'cancelled':case 'refusal':return{...answer,stopReason:event};
    case 'maxTokens':return{...answer,stopReason:'max_tokens'};
    case 'maxRequests':return{...answer,stopReason:'max_turn_requests'};
    default:assert.fail('未知的房间回执 '+event);
  }
}


function fixture(t:TestContext){
  const {broker,store,c:sender,x}=brokerFixture(t),home=broker.home,transcriptRoot=pinAgyTranscriptRoot(temporaryAlias(t));

  t.mock.method(broker,'pump',async()=>{});
  broker.adapters.agy=new AgyAdapter(home,{},async()=>assert.fail('夹具不启动原生后台'));
  broker.installRoomSupport();
  let now=Date.now();
  t.mock.method(Date,'now',()=>now);
  const memberId=store.placeholder('agy',home).id,sessionId='saved-field-session';
  store.updatePeer(memberId,{sessionId,state:'ready',model:'gemini-a'});
  const room=store.rooms.create([sender.id,memberId]),roomId=room.id;
  const scope={roomId,memberId,membershipId:store.rooms.membership(roomId,memberId)!.id};
  const turns:string[]=[];
  let generation=randomUUID(),commandId=0,reviewFor:string|undefined;
  let entered!:(input:AgyPromptInput)=>void,finish!:(receipt:AgyPromptReceipt)=>void;
  let job:Promise<void>,input:AgyPromptInput,attached:AgyReattachOptions;
  let text=false,sealed:'reply'|'noOutput'|'partial503'|'rpc503'|undefined,nativeModel:string|undefined;
  const start=()=>{
    const custody=new AgyRoomCustody(store);
    const adapter:Partial<AgyHostOps>={
      modelProfile:peer=>({model:nativeModel??peer.model}),
      async reattachOwned(host,options){
        attached=options;
        return{route:{...scope,generation:host.generation,sessionId},state:'ready',permission:'bypass',transcriptRoot,
          capabilities:{protocolVersion:1,images:false,loadSession:true,resumeSession:true,closeSession:true}};
      },
      activateOwned:()=>{},ownedSession:()=>sessionId,turnProgress:()=>undefined,contextRecoveryNeeded:()=>undefined,
      compactIdle:async()=>undefined,
      sendOwned:(_route,prompt)=>new Promise<AgyPromptReceipt>(resolve=>{finish=resolve;entered(prompt);}),
    };
    const runtime=new AgyRoomRuntime(store,DEFAULT_CONFIG,adapter as AgyHostOps,{
      custody,wake:()=>{},wakeWork:work=>work,
      registered:({route:{generation}},peer)=>store.saveEndpoint({peerId:peer.id,mode:'agy-acp',address:'agy:'+generation,
        epoch:generation,runtimeId:generation,pid:null,procStart:null,seenAt:Date.now(),active:true,roomCapability:1}),
      render:async(_open,rows,_context,_batch,review)=>({
        content:[{type:'text',text:[review,...rows.map(row=>row.message.body)].filter(Boolean).join('\n')}],count:rows.length}),
    });
    runtime['selectLaunch']=()=>({executable:'隔离',args:[],prefix:[],launchKey:'隔离',customLaunch:true});
    return{runtime,custody};
  };
  let {runtime,custody}=start();

  const observeModel=(model:string,notify=true)=>{
    nativeModel=model;
    if(notify)runtime.events.providerInvalidated?.({...scope,generation,sessionId});
  };
  const status=async(viewer=sender)=>{
    const actor={host:viewer.host,memberId:viewer.id,sessionId:viewer.sessionId!,callId:randomUUID(),binding:store.bindings.current(viewer.id)};
    const view=await broker.dispatch('status',{actor,model_view:true,provider_notes:true}) as {room_id:string;notes?:{text:string}[]};
    assert.equal(view.room_id,roomId);
    return view.notes?.filter(note=>note.text.includes('produced new model output')).map(note=>note.text)??[];
  };
  const joinLater=()=>{store.rooms.join(roomId,x.id);return x;};
  const open=async()=>{
    custody.begin(scope,{token:'隔离',launchKey:'隔离'});
    custody.save({scope,generation,sessionId,ack:0,requests:[],options:[]});
    custody.end(scope);
    await runtime['restoreHolder'](custody.read(generation)!);
  };
  const claim=async(work:boolean)=>{
    now=Math.max(now,runtime.status(roomId)?.providerPause?.resumeAt??now);
    const body='任务 '+(turns.length+1);
    const messageId=work?store.rooms.accept({roomId,senderId:sender.id,expectedRevision:room.revision,callId:randomUUID(),
      body,addressees:[{peerId:memberId,replyRequired:false}]}).message.id:undefined;
    const offered=new Promise<AgyPromptInput>(resolve=>{entered=resolve;});
    runtime.poll();
    const running=runtime['jobs'].get(roomId);
    assert.ok(running,'未调度本轮提示');
    job=running;
    input=await Promise.race([offered,job.then(()=>assert.fail('未进入提示认领'))]);
    assert.ok(await input.beforeSubmit(++commandId));
    const active=custody.command(generation)!.active!;
    assert.equal(input.origin?.messageId,messageId);
    assert.equal(active.providerReview?.turnId,reviewFor);
    assert.deepEqual(active.initialClaims.map(row=>row.messageId),messageId?[messageId]:[]);
    if(!work){
      assert.ok(reviewFor);
      assert.equal(input.noticeOnly,true);
      assert.equal(active.promptToken,undefined);
    }
    const expected=[reviewFor&&AGY_PROVIDER_REVIEW,work&&body].filter(Boolean).join('\n');
    assert.deepEqual(input.content,[{type:'text',text:expected}]);

    const turn=work?active.promptToken!.id:active.originMessageId;
    assert.ok(turn&&!turns.includes(turn));
    turns.push(turn);
    text=false;sealed=undefined;
    await input.receipt({state:'submitted'});
  };
  const settled=(event:string)=>{
    const interruptedReview=event==='rpc503'&&!!reviewFor;
    reviewFor=event==='partial503'||event==='log503'||interruptedReview?turns.at(-1):undefined;
  };
  const transcript=(content:'503'|'503残行'|'残行')=>{
    const dir=path.join(transcriptRoot.rawRoot,'brain',sessionId,'.system_generated','logs');
    mkdirSync(dir,{recursive:true});
    const error=JSON.stringify({step_index:1,type:'ERROR_MESSAGE',source:'SYSTEM',
      status:'DONE',error:JSON.stringify({error:{code:503,status:'UNAVAILABLE'}})})+'\n';
    writeFileSync(path.join(dir,'transcript.jsonl'),(content==='残行'?'':error)+(content==='503'?'':'{"step_index":2,'),'utf8');
  };
  const step=async(event:string)=>{
    now++;
    switch(event){
      case 'room':return open();
      case 'work':case 'review':return claim(event==='work');
      case 'disableEnable':
        store.updatePeer(memberId,{enabled:false});
        store.updatePeer(memberId,{enabled:true});
        return;
      case 'newSid':store.updatePeer(memberId,{sessionId:'another-session'});return;
      case 'provider':
        store.updatePeer(memberId,{model:'gemini-b'});
        runtime.launchInputsChanged();
        return;
      case 'reopen':
        store.deactivate(memberId,generation);
        custody.retire(generation);
        runtime.detachHolders();
        generation=randomUUID();commandId=0;
        ({runtime,custody}=start());
        return open();
      case 'detach':
        runtime.detachHolders();
        finish({state:'unknown',code:'agy_holder_detached'});
        await job;
        ({runtime,custody}=start());
        return;
      case 'text':text=true;return;
      case 'end':sealed=text?'reply':'noOutput';return;
      case 'end503':sealed=text?'partial503':'rpc503';return;
      case 'attach':
        runtime.recoverHolders();
        await runtime['attaching'].get(generation);
        assert.equal(attached.commandId,commandId);
        return;
      case 'drain':

        assert.ok(sealed);
        await attached.receipt(terminal(sealed));
        assert.equal(custody.command(generation)?.committed,true);
        assert.ok(runtime['disconnected'].has(generation));
        runtime.events.custody!.recovered!(scope,generation);
        settled(sealed);
        return;
    }
    if(event==='log503')transcript('503');
    const receipt=terminal(event);
    await input.receipt(receipt);
    finish(receipt);
    await job;
    settled(event);
  };
  return{step,turns,memberId,observeModel,status,joinLater,transcript,
    pause:(paused:boolean)=>store.rooms.setPaused(roomId,paused),
    currentScope:()=>custody.command(generation)?.active?.providerScope,
    access:()=>attached.access};
}

for(const [name,trace] of modelTraces<View>('roomAgyProvider').filter(([name])=>name.startsWith('room')))
test('Gemini 房间服务信号回放 '+name,async t=>{
  const signals=t.mock.method(AgyRoomRuntime.prototype as unknown as Signals,'providerSignal');
  const f=fixture(t);
  let previousScope:string|undefined,changed=false;
  for(const [index,{event,state}] of trace.entries()){
    const why=name+' #'+index+' '+event,first=signals.mock.callCount();
    await f.step(event);
    if(event==='provider'||event==='reopen')changed=true;
    const actual=signals.mock.calls.slice(first).map(({arguments:[peer,scope,turn,kind]})=>{
      assert.equal(peer.id,f.memberId,why);
      assert.ok(scope,why);
      if(previousScope!==undefined)assert.equal(scope!==previousScope,changed,why);
      previousScope=scope;changed=false;
      return{kind,turn:f.turns.indexOf(turn)+1};
    });
    assert.deepEqual(actual,state.kind?[state]:[],why);
  }
});

test('Gemini 完整故障日志与后续核对正文只让原查看者领取一次恢复摘要',async t=>{
  const f=fixture(t);
  for(const event of ['room','work','log503','review','reply'])await f.step(event);
  assert.deepEqual(await f.status(f.joinLater()),[]);
  const notes=await f.status();
  assert.equal(notes.length,1);
  assert.match(notes[0]!,/Gemini .*same session/);
  assert.deepEqual(await f.status(),[]);
});

test('Gemini 恢复后切换原生模型再切回，未领取的旧摘要失效',async t=>{
  const f=fixture(t);
  for(const event of ['room','work','partial503','review','reply'])await f.step(event);

  f.observeModel('gemini-b');
  f.observeModel('gemini-a');
  assert.deepEqual(await f.status(),[]);
});

test('只读重接时模型切换仍撤销旧摘要和持有端在途证明',async t=>{
  const f=fixture(t);
  for(const event of ['room','work','rpc503','work','reply','work','detach','text','end'])await f.step(event);
  f.pause(true);
  await f.step('attach');
  assert.equal(f.access(),'evidence');
  assert.ok(f.currentScope());
  f.observeModel('gemini-b');
  f.observeModel('gemini-a');
  assert.equal(f.currentScope(),undefined);
  await f.step('drain');
  f.pause(false);
  assert.deepEqual(await f.status(),[]);
});

test('Gemini 新一轮明确拒绝后不再展示尚未领取的恢复摘要',async t=>{
  const f=fixture(t);
  for(const event of ['room','work','rpc503','work','reply','work','refusal'])await f.step(event);
  assert.deepEqual(await f.status(),[]);
});

for(const result of ['reply','noOutput'])
test('Gemini 完整 503 记录之后还有残行，'+(result==='reply'?'有正文':'空回执')+'都不能用日志证明故障或恢复',async t=>{
  const signals=t.mock.method(AgyRoomRuntime.prototype as unknown as Signals,'providerSignal');
  const f=fixture(t);
  await f.step('room');await f.step('work');
  f.transcript('503残行');
  await f.step(result);
  assert.equal(signals.mock.callCount(),0);
});

test('Gemini 日志仅有残行时原生 RPC 503 仍能证明故障',async t=>{
  const f=fixture(t);
  await f.step('room');await f.step('work');
  f.transcript('残行');
  await f.step('rpc503');
  assert.deepEqual(await f.status(),[]);
  await f.step('work');await f.step('reply');
  assert.equal((await f.status()).length,1);
});

test('Gemini 故障后本轮有模型正文但日志仅有残行，等后续完整轮次再报告恢复',async t=>{
  const f=fixture(t);
  for(const event of ['room','work','rpc503','work'])await f.step(event);
  f.transcript('残行');
  await f.step('reply');
  assert.deepEqual(await f.status(),[]);
  await f.step('work');await f.step('reply');
  assert.equal((await f.status()).length,1);
});

for(const roundTrip of [false,true])for(const failure of [false,true])
test('Gemini 同代重接'+(roundTrip?'切换模型再切回':'原生模型领先于登记')+
  (failure?'，旧故障不发信号且仍可核对':'，旧输出不发信号'),async t=>{
  const signals=t.mock.method(AgyRoomRuntime.prototype as unknown as Signals,'providerSignal');
  const f=fixture(t);
  for(const event of ['room','work','detach','text',failure?'end503':'end','attach'])await f.step(event);

  if(roundTrip){
    f.observeModel('gemini-b');
    f.observeModel('gemini-a');
  }else f.observeModel('gemini-b',false);
  await f.step('drain');
  assert.equal(signals.mock.callCount(),0);
  if(!roundTrip)f.observeModel('gemini-a');

  await f.step(failure?'review':'work');
  await f.step('reply');
  assert.deepEqual(signals.mock.calls.map(({arguments:[,,turn,kind]})=>[turn,kind]),[[f.turns[1],'output']]);
});
