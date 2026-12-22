import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import test,{type TestContext} from 'node:test';
import {DeliveryHealth,type RetainedNoticeAttempts} from '../broker/health/delivery.js';
import {deliveryHealthKey,type RuntimeNotice} from '../broker/health/contracts.js';
import {AgyRoomCustody} from '../broker/rooms/agy-custody.js';
import {AGY_PROVIDER_REVIEW} from '../broker/rooms/agy-provider-state.js';
import {AgyRoomRuntime} from '../broker/rooms/agy-runtime.js';
import {RoomWakeAdmission} from '../broker/rooms/wake-admission.js';
import {DEFAULT_CONFIG} from '../config/defaults.js';
import {AgyAdapterCustody} from '../hosts/agy/adapter-custody.js';
import type {Runtime} from '../hosts/agy/adapter-runtime.js';
import type {AgyHostOps,AgyPromptInput,AgyPromptReceipt,AgyReattachOptions} from '../hosts/agy/contracts.js';
import {AgyHolderStream,type AgyHolderLease} from '../hosts/agy/holder-stream.js';
import type {AgyHolderWire} from '../hosts/agy/holder-wire.js';
import {closedClaimWaitMs} from '../storage/room-past-delivery.js';
import {Store} from '../storage/store.js';
import {modelTraces} from './support/model-traces.js';
import {registration} from './support/registration.js';
import {temporary} from './support/temporary.js';

interface View {
  stage:string;command:number;prompt:number;local:number;prefix:boolean;outcome:string;
  writes:number;effects:number;refunded:number;committed:boolean;noticeResult:string;
}



async function fixture(t:TestContext,kind:string){
  const home=temporary(t),store=new Store(':memory:'),health=new DeliveryHealth(store);
  t.after(()=>store.close());
  const sender=store.register(registration('claude','原件发送方',{cwd:home}));
  const memberId=store.placeholder('agy',home).id,sessionId='原会话',generation=randomUUID();
  store.updatePeer(memberId,{sessionId,state:'ready'});
  const room=store.rooms.create([sender.id,memberId]),roomId=room.id,membershipId=store.rooms.membership(roomId,memberId)!.id;
  const scope={roomId,memberId,membershipId},route={...scope,generation,sessionId};
  const send=(body:string)=>store.rooms.accept({roomId,expectedRevision:room.revision,senderId:sender.id,
    callId:randomUUID(),body,addressees:[{peerId:memberId,replyRequired:false}]}).message.id;
  const messageId=kind==='notice'?undefined:send('原文');
  const copy=()=>store.rooms.delivery({messageId:messageId!,membershipId})!;
  const notices=kind==='message'||kind==='review'?[]:['提醒','合并分量'];
  for(const id of notices)assert.ok(health.enqueue(roomId,memberId,{id,kind:'room:question_result',state:'pending',message:id,
    consumesNoticeCredit:false}));
  const ledger=()=>store.setting<{notices:RuntimeNotice[]}>(deliveryHealthKey(roomId,memberId))?.notices??[];
  const prepare=()=>health.prepare(roomId,memberId,notices[0]!)!;
  const outcomes:string[]=[],held:string[]=[];
  const admission=new RoomWakeAdmission(store),grantKey='roomPassiveWake:'+memberId;

  if(kind!=='review')t.mock.method(admission,'admit',()=>{
    const id=randomUUID();
    store.setSetting(grantKey,{id,membershipId,batch:[1],pending:[],groups:[{id,size:1}]});
    return{reservation:{kind:'passive',id}};
  });
  const grants=t.mock.method(admission,'settleRecovered');
  const stream=new AgyHolderStream<AgyPromptReceipt>(generation);
  let lease:AgyHolderLease=stream.state,oldLease:AgyHolderLease|undefined;
  let local:AgyAdapterCustody|undefined,previous:AgyAdapterCustody|undefined,options:AgyReattachOptions|undefined;
  let entered!:(input:AgyPromptInput)=>void,finish:((result:AgyPromptReceipt)=>void)|undefined,job:Promise<void>|undefined;
  let receipt:AgyPromptInput['receipt']|undefined,completed=0,writes=0,ack=false,prefix=0;
  const start=()=>{
    const custody=new AgyRoomCustody(store);
    const adapter:Partial<AgyHostOps>={
      async reattachOwned(host,reattach){
        const snapshot=stream.attach(lease,reattach.access)!;
        lease=snapshot;
        const wire={snapshot,detach:()=>stream.detach(snapshot)} as unknown as AgyHolderWire;
        const native={record:{scope,generation,sessionId},native:new Map(),options:[],contextPreferences:{}} as unknown as Runtime;
        local=new AgyAdapterCustody(wire,native,runtime.events.custody!,()=>{},()=>{},host);
        options=reattach;receipt=reattach.receipt;ack=false;
        return{route,state:'ready',permission:'bypass',capabilities:{protocolVersion:1,images:false,loadSession:true,resumeSession:true,closeSession:true}};
      },
      activateOwned:()=>{},ownedSession:()=>sessionId,turnProgress:()=>undefined,contextRecoveryNeeded:()=>undefined,compactIdle:async()=>undefined,
      sendOwned:async(_route,input)=>{
        entered(input);
        return new Promise<AgyPromptReceipt>(resolve=>{finish=resolve;});
      },
    };
    const runtime=new AgyRoomRuntime(store,DEFAULT_CONFIG,adapter as AgyHostOps,{
      custody,wakeAdmission:admission,wake:()=>{},wakeWork:work=>work,
      render:async(_opened,rows,_context,_batch,review)=>({
        content:[{type:'text',text:[review,...rows.map(row=>row.message.body)].filter(Boolean).join('\n')}],count:rows.length}),
      prepareWorkNotice:()=>notices.length?prepare():undefined,
      wakeNotice:(_peer,_max,admit)=>admit?prepare():health.peek(roomId,memberId)[0],
      workNoticeOutcome:(peer,id,state,group,attemptId)=>{
        outcomes.push(state);
        const changed=health.acknowledge(group,peer.id,id,state,undefined,attemptId);
        assert.deepEqual(changed.map(n=>n.id),notices);
      },
      completed:()=>{completed++;},
      deliveryHeld:(_message,_copy,code)=>{held.push(code);},
    });
    runtime['selectLaunch']=()=>({executable:'隔离',args:[],prefix:[],launchKey:'隔离',customLaunch:true});
    return{runtime,custody};
  };
  let {runtime,custody}=start();
  const read=()=>custody.read(generation)!;
  const command=()=>custody.command(generation);
  const restore=()=>runtime['restoreHolder'](read());
  custody.begin(scope,{token:'隔离',launchKey:'隔离'});
  custody.save({scope,generation,sessionId,ack:0,requests:[],options:[]});
  custody.end(scope);
  await restore();
  const claim=async(poll=false)=>{
    const offered=new Promise<AgyPromptInput>(resolve=>{entered=resolve;});
    if(poll){
      runtime.poll();
      job=runtime['jobs'].get(roomId);
      assert.ok(job,'到期时未启动核对');
    }else{
      const member=runtime['find'](scope)!,live=runtime['live'].get(roomId)!;
      job=messageId?runtime['prepareAndDeliver'](member,live,false):runtime['runWakeNotice'](member,live);
    }
    const input=await Promise.race([offered,job.then(()=>assert.fail('未进入提示认领'))]);
    assert.ok(await input.beforeSubmit(stream.state.lastCommand+1));
    receipt=input.receipt;
    assert.ok(command());
    if(notices.length)assert.ok(ledger().every(n=>n.submissionOpen&&n.batchId===notices[0]));
    return input;
  };
  const endJob=async(result:AgyPromptReceipt)=>{
    if(!finish)return;
    finish(result);finish=undefined;
    await job;
  };
  const cut=async()=>{
    runtime.detachHolders();
    oldLease=lease;previous=local;local=undefined;receipt=undefined;options=undefined;
    if(stream.state.attached)assert.ok(stream.detach(lease));
    await endJob({state:'unknown',code:'agy_holder_detached'});
    ({runtime,custody}=start());
  };
  const recover=async()=>{
    const retained:RetainedNoticeAttempts=new Map(),snapshot=store.interruptedDeliverySnapshot();
    store.recover(runtime.recoverableClaims(retained));
    await health.reconcileAtStartup(store,snapshot,retained);
  };
  const settle=async(value:AgyPromptReceipt)=>{
    await local!.commit(command()!.commandId,true,()=>receipt!(value));
    await endJob(value);
  };
  const confirm=(seq:number)=>{
    while(stream.state.ack<seq)assert.ok(stream.acknowledge(lease,stream.state.ack+1));
  };
  const step=async(event:string)=>{
    switch(event){
      case 'message':case 'mixed':case 'notice':break;
      case 'claim':await claim();break;
      case 'inbound':
        prefix=stream.inbound({state:'submitted'})!;
        local!.save(prefix);
        assert.equal(read().host.ack,prefix);
        break;
      case 'resumeTask':
        local!.prompt=read().host.prompt;
        local!.save();
        break;
      case 'send':{
        if(!local?.prompt)break;

        if(prefix)confirm(prefix);
        const proof=stream.query(lease,local.prompt.id);
        assert.equal(proof.state,'not_received');
        assert.ok(stream.begin(proof,{kind:'prompt'}));
        writes++;
        local.track(proof.id);
        assert.ok(stream.written(proof.id));
        await local.commit(proof.id,false,()=>receipt!({state:'submitted'}));
        break;
      }
      case 'confirmPrefix':confirm(prefix);prefix=0;break;
      case 'blocked':await settle({state:'not_submitted',code:'agy_submit_fenced'});break;
      case 'terminal':assert.ok(stream.complete(command()!.commandId,{state:'observed',stopReason:'end_turn',producedOutput:true}));break;
      case 'providerError':
        assert.ok(stream.complete(command()!.commandId,{state:'unknown',code:'agy_provider_error',producedOutput:true,
          providerError:{code:'agy_provider_error',httpStatus:503},retryReady:true}));
        break;
      case 'reboot':stream.exit({state:'unknown',code:'agy_disconnected'});await cut();break;
      case 'saveFailed':{
        const write=t.mock.method(custody,'save',()=>{throw new Error('快照写入失败');});
        assert.throws(()=>local!.save(stream.state.issued),{code:'agy_holder_detached'});
        write.mock.restore();
        assert.ok(!stream.state.attached&&stream.state.ack<stream.state.issued);
        await cut();break;
      }
      case 'handoff':case 'crash':case 'upgrade':await cut();break;
      case 'legacyGap':case 'legacyNotice':case 'foreignPrompt':case 'foreignCommand':{
        await cut();
        const row=read(),pending=command()!;
        if(event==='foreignCommand')pending.route.generation='别代';
        else if(event==='foreignPrompt')row.host.prompt!.origin!.senderSessionId='别的原文会话';
        else delete row.host.prompt;
        if(event==='legacyNotice')delete pending.noticeAttemptId;
        store.setSetting('agyCustody:'+generation,row);
        store.setSetting('agyPromptCommand:'+generation,pending);
        break;
      }
      case 'newNotice':{
        const first=ledger()[0]!;
        health.acknowledge(roomId,memberId,first.id,'pending',undefined,first.attemptId);
        assert.equal(prepare().attempts,2);
        break;
      }
      case 'oldSave':assert.throws(()=>previous!.save(),{code:'agy_holder_detached'});break;
      case 'oldWrite':assert.equal(stream.query(oldLease!,command()!.commandId).state,'stale');break;
      case 'pendingQuery':assert.equal(stream.query(lease,command()!.commandId).state,'submitted');break;
      case 'expire':runtime['expireAttempt'](generation);break;
      case 'lostClaim':store.recover();break;
      case 'recover':await recover();break;
      case 'restore':
        try{await restore();}
        catch(error){assert.equal((error as {code?:string}).code,'agy_room_changed');assert.ok(!local);}
        break;
      case 'notReceived':
        if(local?.prompt&&stream.query(lease,local.prompt.id).state==='not_received')
          await settle({state:'not_submitted',code:'agy_not_received'});
        break;
      case 'commit':{
        const proof=stream.query(lease,command()!.commandId);
        if(proof.state==='unknown'||proof.state==='terminal'){
          assert.ok('value'in proof.event);
          await settle(proof.event.value);
        }
        break;
      }
      case 'ack':
        local!.save(stream.state.issued);
        confirm(stream.state.issued);ack=true;
        break;
      default:assert.fail('未覆盖的回放事件 '+event);
    }
  };
  const view=():View=>{
    const row=command(),committed=!!row?.committed;
    const stage=!local?'detached':committed?ack?'done':'committed':options?.commandId?'rechecking':
      stream.state.lastCommand?'submitted':local.prompt?'prepared':row?'reserved':'ready';

    const noticeResult=committed?outcomes.at(-1)??'':'';
    const outcome=!row?'':messageId?copy().state:!committed?'sending':noticeResult==='pending'?'accepted':
      noticeResult==='submitted'?'contextObserved':'unknown';
    const refunded=grants.mock.calls.filter(call=>call.arguments[2]).length;
    if(row)assert.equal(!!store.setting(grantKey),kind!=='review'&&!refunded);
    return{stage,command:row?.commandId??0,prompt:read().host.prompt?.id??0,local:local?.prompt?.id??0,
      prefix:!!prefix,outcome,writes,effects:messageId?completed:outcomes.filter(s=>s==='submitted').length,
      refunded,committed,noticeResult};
  };
  const run=async(...events:string[])=>{for(const event of events)await step(event);};
  return{run,step,view,read,store,command,route,ledger,outcomes,held,copy,send,claim,get custody(){return custody;},get runtime(){return runtime;}};
}

for(const [name,frames] of modelTraces<View>('agyCustodyPrompt'))test('接管提示逐帧核对 '+name,async t=>{
  const f=await fixture(t,frames[0]!.event);
  for(const {event,state} of frames){
    await f.step(event);
    assert.deepEqual(f.view(),state,event);
  }
});


async function reviewFixture(t:TestContext,withMessage=false){
  const f=await fixture(t,'review'),status=()=>f.runtime.status(f.route.roomId)!;
  let now=Date.now();
  t.mock.method(Date,'now',()=>now);
  await f.run('claim','resumeTask','send','providerError','commit','ack');
  const original=f.copy(),pause=status().providerPause!;
  assert.equal(original.state,'unknown');
  assert.equal(status().providerReviewPending,true);
  assert.equal(pause.resumeAt,now+60000);
  now=pause.resumeAt!;
  const added=withMessage?f.send('新任务'):undefined;
  const input=await f.claim(true),command=f.command()!;
  assert.equal(command.commandId,2);
  assert.equal(command.active?.providerReview?.turnId,pause.failureTurnId);
  assert.equal(command.active?.providerReview?.sessionId,f.route.sessionId);
  assert.equal(status().providerReviewPending,undefined);
  if(!added){
    assert.equal(input.noticeOnly,true);
    assert.deepEqual(input.content,[{type:'text',text:AGY_PROVIDER_REVIEW}]);
    assert.equal(command.origin,undefined);
    assert.equal(command.noticeId,undefined);
    assert.equal(command.active?.promptToken,undefined);
    assert.deepEqual(command.active?.initialClaims,[]);
  }
  return{f,status,original,pause,added,setTime:(at:number)=>{now=at;}};
}

test('独立核对跨交接保留同号命令和空来源，终态提交后丢失确认也只完成一次',async t=>{
  const {f,status,original}=await reviewFixture(t);
  await f.run('inbound','resumeTask','send','handoff','recover','restore','oldWrite','pendingQuery');
  assert.equal(f.read().host.prompt?.noticeOnly,true);
  assert.equal(f.view().local,2);
  assert.deepEqual(f.command()?.active?.confirmedMessageIds,[]);
  assert.throws(()=>f.runtime.pickup(f.store.peer(f.route.memberId),{id:randomUUID(),anchor:original.messageId},1,
    ()=>assert.fail('独立核对不能借用旧原件取件')),{code:'agy_room_changed'});
  await f.run('terminal','commit','crash','recover','restore','commit','ack');
  assert.equal(f.view().effects,1);
  assert.equal(f.view().writes,2);
  assert.equal(status().providerPause,undefined);
  assert.equal(status().providerReviewPending,undefined);
  assert.deepEqual(f.copy(),original);
});

test('独立核对不能混入其他会话的资格或旧原件的认领和令牌',async t=>{
  const {f,original,pause}=await reviewFixture(t);
  await f.run('handoff');
  const command=f.command()!,active=command.active!;
  for(const conflict of [
    {providerReview:{...active.providerReview!,sessionId:'其他会话'}},
    {initialClaims:[{messageId:original.messageId,attempts:original.attempts,epoch:f.route.generation}]},
    {promptToken:{id:pause.failureTurnId,anchor:original.messageId}},
  ]){
    f.store.setSetting('agyPromptCommand:'+f.route.generation,{...command,active:{...active,...conflict}});
    assert.equal(f.custody.restore(f.read()),undefined);
  }
  assert.deepEqual(f.copy(),original);
});

test('独立核对的旧快照缺提示，原租约失效后凭未受理证明退回核对，重启不提前重试',async t=>{
  const {f,status,original,setTime}=await reviewFixture(t);
  const pending=f.command()!;
  await f.run('legacyGap','recover','restore','oldWrite');
  assert.deepEqual(f.read().host.prompt,{id:2,noticeOnly:true,startedAt:pending.active!.submittedAt});
  await f.run('notReceived','ack');
  const waiting=status();
  assert.equal(waiting.providerReviewPending,true);
  assert.ok(waiting.nextAt!==undefined&&waiting.nextAt>Date.now());
  assert.equal(f.view().writes,1);
  setTime(waiting.nextAt-1);
  await f.run('handoff','recover','restore');
  assert.equal(status().nextAt,waiting.nextAt);
  assert.equal(status().failures,waiting.failures);
  f.runtime.poll();
  assert.ok(!f.runtime['jobs'].has(f.route.roomId));
  setTime(waiting.nextAt);
  const retry=await f.claim(true);
  assert.equal(retry.noticeOnly,true);
  assert.equal(f.command()?.commandId,2);
  assert.deepEqual(f.command()?.active?.providerReview,pending.active!.providerReview);
  await f.run('resumeTask','send','terminal','commit','ack');
  assert.equal(f.view().writes,2);
  assert.equal(status().providerReviewPending,undefined);
  assert.deepEqual(f.copy(),original);
});

for(const result of ['terminal','providerError'])test('超期合批核对的迟到终态只补历史，不改暂停或触发下一轮 '+result,async t=>{
  const {f,status,original,added,pause,setTime}=await reviewFixture(t,true);
  const copy=()=>f.store.rooms.delivery({messageId:added!,membershipId:f.route.membershipId})!;
  assert.equal(f.command()?.origin?.messageId,added);
  await f.run('resumeTask','send','handoff','recover');
  assert.equal(copy().state,'sending');
  setTime(Date.now()+closedClaimWaitMs+1);
  f.runtime.recoverHolders();
  await f.runtime['attaching'].get(f.route.generation);
  assert.ok(f.command()?.expired);
  assert.equal(copy().state,'unknown');
  const held=f.held.slice();
  await f.run(result,'commit','ack');
  assert.equal(copy().state,result==='terminal'?'contextObserved':'unknown');
  assert.deepEqual(f.held,held);
  assert.deepEqual(status().providerPause,pause);
  assert.equal(status().providerReviewPending,undefined);
  assert.equal(f.view().effects,0);
  assert.deepEqual(f.copy(),original);
});

test('同一会话交给用户后再接管，迟到的未受理证明不能复活已撤销的独立核对',async t=>{
  const {f,status,original}=await reviewFixture(t);
  const key='takeover:'+f.route.memberId;
  f.store.setSetting(key,{peerId:f.route.memberId,sessionId:f.route.sessionId});
  f.runtime.poll();
  assert.ok(f.command()?.reviewRevoked);
  f.store.deleteSetting(key);
  await f.run('handoff','recover','restore','notReceived','ack');
  assert.ok(f.command()?.committed);
  assert.equal(status().providerReviewPending,undefined);
  assert.equal(f.view().writes,1);
  assert.deepEqual(f.copy(),original);
});

test('已提交后同号压缩不属于原文命令，接班保留它的上下文标记',async t=>{
  const f=await fixture(t,'message');
  await f.run('claim','resumeTask','blocked','ack');
  const compact={id:1,startedAt:Date.now(),priorContextRecovery:true as const};
  f.custody.save({...f.read().host,prompt:compact});
  await f.run('upgrade','recover','restore');
  assert.deepEqual(f.read().host.prompt,compact);
  assert.equal(f.view().local,1);
});

test('冲突的入站保存不能改动认领或推进水位，空保存保留完整提示',async t=>{
  const f=await fixture(t,'message');
  await f.run('claim','resumeTask');
  const host=f.read().host,prompt={...host.prompt!,submitted:true as const,contextRecovery:true as const};
  f.custody.save({...host,prompt});
  for(const patch of [{sessionId:'别的会话'},{prompt:{...prompt,id:2}},{prompt:{...prompt,noticeOnly:true as const}},
    {scope:{...host.scope,membershipId:'别的资格'}}]){
    assert.throws(()=>f.custody.save({...host,...patch,ack:1}),{code:'agy_holder_detached'});
  }
  assert.equal(f.read().host.ack,0);
  f.custody.save({...host,prompt:undefined,ack:1});
  assert.deepEqual(f.read().host.prompt,prompt);
  assert.throws(()=>f.custody.save(host),{code:'agy_holder_detached'});
  await f.run('crash');
});

test('旧快照缺提示又缺原批次，启动不补写，不放行通知和原件',async t=>{
  const f=await fixture(t,'mixed');
  await f.run('claim','legacyGap');
  f.store.deleteSetting('roomBatch:'+f.copy().messageId);
  await f.run('recover','restore');
  assert.equal(f.view().stage,'detached');
  assert.equal(f.view().prompt,0);
  assert.equal(f.copy().state,'unknown');
  assert.ok(f.ledger().every(n=>!n.submissionOpen));
});

test('第二次尝试不能替没有尝试号的纯通知旧快照补证',async t=>{
  const f=await fixture(t,'notice');
  await f.run('claim','legacyNotice','newNotice','recover','restore');
  assert.equal(f.view().stage,'detached');
  assert.ok(f.ledger().every(n=>n.attempts===2&&!n.submissionOpen));
  assert.deepEqual(f.outcomes,[]);
});

for(const kind of ['notice','mixed'])test('迟到未受理不能退回后续通知的预算 '+kind,async t=>{
  const f=await fixture(t,kind);
  await f.run('claim','handoff','newNotice','restore','notReceived','ack');
  assert.equal(f.view().refunded,0);
  assert.deepEqual(f.outcomes,[]);
  assert.ok(f.ledger().every(n=>n.attempts===2&&n.submissionOpen));
  if(kind==='mixed')assert.equal(f.copy().state,'unknown');
});

test('启动保留通知后接管失败，过期关闭整组预留，原生正向凭据仅补历史',async t=>{
  const f=await fixture(t,'mixed');
  await f.run('claim','resumeTask','send','handoff','recover');
  const adapter=f.runtime['adapter'],attach=adapter.reattachOwned;
  adapter.reattachOwned=async()=>{throw new Error('尚未接回');};
  f.runtime.recoverHolders();
  await f.runtime['attaching'].get(f.route.generation);
  assert.ok(f.runtime['retries'].has(f.route.generation));
  adapter.reattachOwned=attach;
  assert.ok(f.ledger().every(n=>n.submissionOpen));
  const now=Date.now()+closedClaimWaitMs+1;
  t.mock.method(Date,'now',()=>now);
  f.runtime.recoverHolders();
  await f.runtime['attaching'].get(f.route.generation);
  assert.ok(f.command()?.expired);
  assert.ok(f.ledger().every(n=>!n.submissionOpen&&n.state==='unknown'));
  await f.run('terminal','commit','ack');
  assert.equal(f.copy().state,'contextObserved');
  assert.equal(f.view().effects,0);
  assert.equal(f.view().refunded,0);
  assert.deepEqual(f.outcomes,['unknown','submitted']);
});

test('保留的纯通知在持有端退役时结清预留，无退款或重发',async t=>{
  const f=await fixture(t,'notice');
  await f.run('claim','handoff','recover');
  assert.ok(f.ledger().every(n=>n.submissionOpen));
  f.runtime.events.custody!.retired(f.route,f.route.generation);
  assert.ok(f.ledger().every(n=>!n.submissionOpen&&n.state==='unknown'));
  assert.deepEqual(f.outcomes,['unknown']);
  assert.equal(f.command(),undefined);
});

test('启动前有分量资格被撤销，整批关闭提交预留，未受理也不能退款',async t=>{
  const f=await fixture(t,'notice');
  await f.run('claim','handoff');
  const notices=f.ledger();
  notices[1]!.effect!.recipient='旧资格';
  f.store.setSetting(deliveryHealthKey(f.route.roomId,f.route.memberId),{notices});
  await f.run('recover','restore','notReceived','ack');
  assert.ok(f.ledger().every(n=>!n.submissionOpen&&n.state==='unknown'));
  assert.equal(f.view().refunded,0);
  assert.deepEqual(f.outcomes,[]);
});
