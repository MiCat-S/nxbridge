import assert from 'node:assert/strict';
import test,{type TestContext} from 'node:test';
import {CodexDirectDelivery} from '../hosts/codex/codex-direct.js';
import {pairCallId} from '../hosts/codex/pair-call.js';
import type {CodexAdapter} from '../hosts/codex/adapter.js';
import {peerAddress} from '../hosts/claude/claude-inbox.js';
import type {DeliveryMessage} from '../hosts/host-contract.js';
import {DeliveryError} from '../shared/errors.js';
import type {PairClaim} from '../storage/store.js';
import {fixture} from './support/broker-fixture.js';
import {modelTraces} from './support/model-traces.js';
import {registration} from './support/registration.js';

type State={phase:string;attempt:number;scope:string;waiting:boolean;past:boolean;due:boolean;senderOff:boolean;recipientOff:boolean};

function setup(t:TestContext,legacy=false){
  const f=fixture(t,{},undefined,legacy),{store,broker,c,x}=f,pair=store.pair(c.id,x.id);
  const endpoint=store.endpoint(x.id)!,message=store.accept(pair,c,'同一编号的原文','original');
  const actor={host:'codex' as const,sessionId:x.sessionId!,callId:'receiver'};
  const retry=()=>broker.dispatch('retry',{message_id:message.id});
  const read=()=>broker.dispatch('messages.read',{actor,message_ids:[message.id]});
  return{...f,pair,endpoint,message,actor,retry,read};
}

for(const legacy of [false,true])test('重启只看当前配对，未尝试的本地积压只阻止子代理：'+legacy,t=>{
  const {store,x,pair,message}=setup(t,legacy);
  assert.equal(store.refreshCopies(x).length,0);
  assert.equal(store.refreshCopies({...x,kind:'subagent'}).length,1);
  store.claim(message.id);store.transition(message.id,'unknown');
  assert.equal(store.restartUnsettled(x.id)?.id,message.id);
  assert.equal(store.partnerRestartUnsettled(pair.id,x.id)?.id,message.id);
  store.unpair(pair.id);
  assert.equal(store.restartUnsettled(x.id),undefined);assert.equal(store.partnerRestartUnsettled(pair.id,x.id),undefined);
  store.pair(store.register(registration('claude','replacement')).id,x.id);
  assert.equal(store.restartUnsettled(x.id),undefined);
  assert.equal(store.partnerRestartUnsettled(pair.id,x.id),undefined);
});

for(const consent of [false,true])test('同一毫秒的原生入队撤销旧投递证明：'+consent,t=>{
  t.mock.timers.enable({apis:['Date'],now:Date.now()});
  const {store,x,pair,message}=setup(t);
  store.claim(message.id);store.transition(message.id,'unknown');
  const member=store.cooperationFor(x.id)!,copy=store.rooms.deliveryFor(message.id,x.id)!;
  if(consent)store.acceptRefreshCopies(x,member.membershipId!,store.refreshCopies(x));
  else store.rooms.recordVerifiedRetirement(copy,{sessionId:x.sessionId!});
  assert.equal(store.refreshCopies(x).length,0);
  for(const pending of [store.restartUnsettled(x.id),store.partnerRestartUnsettled(pair.id,x.id)])
    assert.equal(pending?.state,consent?'unknown':undefined);
  store.transition(message.id,'runtimeQueued');store.transition(message.id,'unknown');
  assert.equal(store.refreshCopies(x)[0]?.id,message.id);
  assert.equal(store.partnerRestartUnsettled(pair.id,x.id)?.id,message.id);
});


function injection(t:TestContext,f:ReturnType<typeof setup>){
  const {store,x,endpoint,codex}=f;
  let start!:()=>void,finish!:(uncertain:boolean)=>void;
  const started=new Promise<void>(resolve=>start=resolve),submitted=new Promise<boolean>(resolve=>finish=resolve);
  const read=codex.injectionState.bind(codex);
  let turn='idle',complete=true,attempts=0;
  codex.injectionState=async(...args)=>{
    const value=await read(...args),busy=turn==='inProgress';
    return{...value,history:{...value.history,complete},thread:{...value.thread,status:{type:busy?'active':'idle'},
      turns:turn==='idle'?[]:[{id:turn==='other'?'other':'concurrent',status:turn==='other'?'completed':turn}]}};
  };
  codex.inject=async()=>{attempts++;start();if(await submitted)throw new DeliveryError('broken','已写出但未收到确认',true);};
  const direct=new CodexDirectDelivery(store,codex);
  const run=(offer=false)=>direct.deliver(x,endpoint,offer?store.pending(x.id):[],
    async m=>JSON.stringify({messages:[{message_id:m.id,message:m.body}]}),()=>true,receipt=>store.transition(receipt.messageId,'contextObserved'));
  let work:Promise<void>|undefined;
  return{direct,run,attempts:()=>attempts,
    claim:async()=>{work=run(true);await Promise.race([started,work]);},
    submit:async(uncertain=false)=>{
      turn='inProgress';
      finish(uncertain);
      await work;
    },
    poll:async(event:string)=>{
      turn=event==='timeout'||event==='inTurn'?'inProgress':event==='wrongTurn'?'other':'completed';
      complete=event!=='incomplete';
      t.mock.timers.tick(10001);await run();
    },
  };
}

for(const [name,trace] of modelTraces<State>('pairDelivery'))for(const legacy of [false,true]){
  if(legacy&&trace.some(frame=>frame.event==='promote'||frame.event==='closed'||frame.event==='retirementProof'))continue;
  test('配对投递 Quint 轨迹 '+name+' / '+(legacy?'旧账本':'配对视图'),async t=>{
    t.mock.timers.enable({apis:['Date'],now:1000000});
    const f=setup(t,legacy),{store,broker,x,c,message,pair,actor,endpoint}=f,id=message.id;
    const membership=legacy?undefined:store.rooms.membership(pair.id,x.id)!.id;
    const direct=trace.some(frame=>frame.event==='inTurn')?injection(t,f):undefined;
    const claims:PairClaim[]=[];
    let joined:string|undefined;
    for(const {event,state} of trace){
      const last=claims.at(-1)!;
      switch(event){
        case 'init':break;
        case 'claim':{
          if(direct&&!last)await direct.claim();
          else if(!store.claim(id))break;
          claims.push(store.pairAttempt(id)!);break;
        }
        case 'disable':case 'enable':
          store.updatePeer(x.id,{enabled:event==='enable'});break;
        case 'disableSender':case 'enableSender':
          store.updatePeer(c.id,{enabled:event==='enableSender'});break;
        case 'closed':
          store.deactivate(x.id);store.rooms.recordClosedGeneration(membership!,x.id,last.epoch!);break;
        case 'deadline':t.mock.timers.tick(30_000);store.rooms.expireClosedClaims();break;
        case 'lateUnsent':t.mock.timers.tick(30_000);store.settlePairAttempt(id,last,'accepted');break;
        case 'retain':
          t.mock.timers.tick(1_001);
          store.maintain({historyMaxAgeMs:1_000,maxArchivedPairs:0,maxMessages:0});break;
        case 'restart':store.recover();break;
        case 'archive':store.unpair(pair.id);break;
        case 'restore':store.restorePair(pair.id);break;
        case 'promote':{
          joined=store.register(registration('codex','later')).id;
          store.rooms.join(pair.id,joined);break;
        }
        case 'manual':
          if(joined){
            const result=await f.retry() as {recipients:{member_id:string;status:string}[]};
            assert.deepEqual(result.recipients.map(r=>[r.member_id,r.status]),[[x.id,'registered']]);
            const [notice]=broker.deliveryHealth.peek(pair.id,x.id,false,n=>n.kind==='room:retry_pickup');
            assert.ok(notice?.message.includes(id)&&!notice.message.includes(message.body));
            assert.deepEqual(broker.deliveryHealth.peek(pair.id,joined,false,n=>n.kind==='room:retry_pickup'),[]);
          }else if(state.phase==='accepted')assert.deepEqual(await f.retry(),{queued:true});
          else await assert.rejects(f.retry(),{code:state.phase==='unknown'?'pair_unavailable':'not_uncertain'});
          break;
        case 'unsent':store.settlePairAttempt(id,last,'accepted');break;
        case 'ambiguous':
          if(direct)await direct.submit(true);else store.settlePairAttempt(id,last,'unknown');
          break;
        case 'inTurn':
          if(store.message(id).state==='sending')await direct!.submit();else await direct!.poll(event);
          break;
        case 'incomplete':case 'timeout':case 'wrongTurn':case 'absent':
          if(direct)await direct.poll(event);
          else assert.equal(store.settlePairAttempt(id,last,'dropped'),false);
          break;
        case 'wrongAttempt':assert.equal(store.settlePairAttempt(id,claims[0]!,'contextObserved'),false);break;
        case 'wrongEpoch':assert.equal(store.settlePairAttempt(id,{...last,epoch:'other'},'contextObserved'),false);break;
        case 'otherRecipient':assert.equal(store.rooms.observeLegacyCodexDelivery(joined!,x.sessionId!,id,'其他成员',last),false);break;
        case 'proof':
          if(joined)assert.ok(store.rooms.observeLegacyCodexDelivery(x.id,x.sessionId!,id,'原会话回执',last));
          else store.settlePairAttempt(id,last,'contextObserved');
          break;
        case 'read':await f.read();break;
        case 'reply':store.accept(pair,x,'已回复','reply',id);break;
        case 'retireQueue':store.retireQueuedDelivery(store.pairAttempt(id)!,'原生队列已核验为空');break;
        case 'retirementProof':
          store.recordLegacyCodexRetirement(store.updatePeer(x.id,{owner:'nxbridge'}),endpoint,new Map([[id,store.pairAttempt(id)!]]));break;
        case 'held':case 'queued':case 'refused':{
          const stage=event==='queued'?'runtimeQueued':event;
          if(store.endpoint(x.id))await broker.dispatch('observe',{actor,message_id:id,receipt_token:pairCallId(id,last.attempts),state:stage});
          else store.settlePairAttempt(id,last,stage);
          break;
        }
        default:assert.fail('未处理的模型事件 '+event);
      }
      const copy=joined?store.rooms.deliveryFor(id,x.id)!:store.pairAttempt(id)!;
      const scope=joined?'promoted':store.pairById(pair.id)!.archived?'archived':'active';
      const past=!!store.setting<Record<string,unknown>>('roomPastDelivery:'+id)?.[membership!];
      const deadline=legacy?undefined:store.rooms.closedDeadline(id,membership);
      assert.deepEqual({phase:copy.state,attempt:copy.attempts,scope,waiting:!!direct?.direct.status(x.id)?.attempts[0]?.waitingTurn,
        past,due:deadline!==undefined&&deadline<=Date.now(),senderOff:store.peer(c.id).enabled===false,
        recipientOff:store.peer(x.id).enabled===false},state,event);
      if(!legacy)assert.equal(store.rooms.membership(pair.id,x.id)?.id,membership,event);
      if(joined)assert.equal(store.rooms.deliveryFor(id,joined),undefined);
    }
    assert.equal(f.codex.woken.length,0);
    if(direct)assert.equal(direct.attempts(),1);
    if(trace.some(frame=>frame.event==='retain')){
      assert.equal(store.message(id).state,'contextObserved');
      store.unpair(pair.id);
      t.mock.timers.tick(1_001);
      store.maintain({historyMaxAgeMs:1_000,maxArchivedPairs:0,maxMessages:0});
      assert.equal(store.getMessage(id),undefined);
    }
  });
}

for(const sender of [true,false])test('关闭根窗口后冻结受控配对，不反复结算到期领取，恢复时只转未知，发送端='+sender,t=>{
  t.mock.timers.enable({apis:['Date'],now:1000000});
  const {store,c,x,message,pair}=setup(t),root=store.register(registration('codex','root'));
  store.updatePeer(sender?c.id:x.id,{rootPeerId:root.id});
  const claim=store.claimPair(message.id);
  assert.ok(claim);
  store.deactivate(x.id);
  store.rooms.recordClosedGeneration(store.rooms.membership(pair.id,x.id)!.id,x.id,claim.epoch!);
  store.updatePeer(root.id,{enabled:false});
  t.mock.timers.tick(30_000);
  const selected=t.mock.method(store,'pairAttempt');
  store.rooms.expireClosedClaims();
  assert.equal(selected.mock.callCount(),0);
  assert.equal(store.message(message.id).state,'sending');
  store.updatePeer(root.id,{enabled:true});
  assert.equal(store.message(message.id).state,'unknown');
  assert.equal(store.claim(message.id),false);
});

test('旧预约等待期间人工重试后真实取件，旧缺席和旧正向回执都不能改写新领取',async t=>{
  t.mock.timers.enable({apis:['Date'],now:1000000});
  const f=setup(t),{store,broker,x,actor,message}=f,wire=injection(t,f);
  await wire.claim();await wire.submit();await wire.poll('timeout');
  const old=wire.direct.status(x.id)!.attempts[0]!;
  await f.retry();broker.receive(actor);
  const current=store.message(message.id);
  assert.equal(current.attempts,2);assert.equal(current.state,'unknown');
  await wire.poll('absent');
  f.codex.reconcile=async()=>[{messageId:message.id,callId:old.callId,itemId:'old',turnId:'old'}];
  await broker.reconcile(x.id);
  assert.deepEqual(store.message(message.id),current);
  assert.equal(wire.direct.status(x.id)!.attempts.length,0);
  assert.equal(wire.attempts(),1);assert.equal(f.codex.woken.length,0);
});

test('历史读取期间人工重试并再次取件，先前发起的核对只作用于原尝试',async t=>{
  const f=setup(t),{store,broker,message,x}=f;
  store.claim(message.id);store.transition(message.id,'unknown');
  f.codex.reconcile=async()=>{
    await f.retry();broker.receive(f.actor);
    return[{messageId:message.id,itemId:'first',turnId:'first'}];
  };
  await broker.reconcile(x.id);
  assert.equal(store.message(message.id).state,'unknown');assert.equal(store.message(message.id).attempts,2);
  assert.equal(store.setting('functionalDelivery:'+x.id),undefined);
});

test('停机核验只允许使用属于当前待核验尝试的游标，人工重试后改为完整扫描',async t=>{
  t.mock.timers.enable({apis:['Date'],now:1000000});
  const f=setup(t),{store,x,broker}=f,wire=injection(t,f);
  await wire.claim();await wire.submit();await wire.poll('timeout');
  const cursor=()=>wire.direct.pairRestartCursor(x.id,new Map(store.reconcilable(x.id,true).map(attempt=>[attempt.id,attempt])));
  assert.deepEqual(cursor(),wire.direct.status(x.id)!.attempts[0]!.historyCursor);
  await f.retry();broker.receive(f.actor);
  assert.equal(cursor(),undefined);
});

for(const legacy of [false,true])test('空回执的整批对账只查一次领取元数据，无须逐条重读或解码正文，旧账本='+legacy,async t=>{
  const {store,c,pair,x,message,broker}=setup(t,legacy);
  for(const m of [message,store.accept(pair,c,'另一条','second')]){
    store.claim(m.id);store.transition(m.id,'unknown');
  }
  const bulk=t.mock.method(store,'reconcilable'),single=t.mock.method(store,'pairAttempt'),body=t.mock.method(store,'message');
  assert.equal(await broker.reconcile(x.id),true);
  assert.equal(bulk.mock.callCount(),1);
  assert.equal(single.mock.callCount(),0);
  assert.equal(body.mock.callCount(),0);
});

test('跨预约改按时间读取时，即便历史完整也不能借用另一条的游标重投',async t=>{
  t.mock.timers.enable({apis:['Date'],now:1000000});
  const f=setup(t),{store,x,message}=f,wire=injection(t,f);
  await wire.claim();await wire.submit();await wire.poll('timeout');
  const key='codexDirect:'+x.id,saved=wire.direct.status(x.id)!;
  saved.attempts.push({id:'notice-without-cursor',callId:'nxbridge-notice-without-cursor',notice:true,at:Date.now()});
  store.setSetting(key,saved);
  const read=t.mock.method(f.codex,'injectionState');
  await wire.poll('absent');
  assert.ok('since' in (read.mock.calls[0]!.arguments as unknown as Parameters<CodexAdapter['injectionState']>)[2]!);
  assert.equal(store.message(message.id).state,'unknown');
  assert.equal(wire.attempts(),1);
});

test('同批两条消息共用落盘游标，仍有调用记录的首条不阻塞第二条结算',async t=>{
  t.mock.timers.enable({apis:['Date'],now:1000000});
  const f=setup(t),{store,x,c,message,pair,codex}=f,wire=injection(t,f);
  const later=store.accept(pair,c,'同批第二条','also');
  await wire.claim();await wire.submit();await wire.poll('timeout');
  const [first,second]=wire.direct.status(x.id)!.attempts;
  assert.deepEqual(first!.historyCursor,second!.historyCursor);
  assert.notEqual(first!.historyCursor,second!.historyCursor);
  const read=codex.injectionState.bind(codex);
  codex.injectionState=async(...args)=>{
    const value=await read(...args);
    return{...value,history:{...value.history,calls:[first!.callId]}};
  };
  await wire.poll('absent');
  assert.equal(store.message(message.id).state,'unknown');
  assert.equal(store.message(later.id).state,'accepted');
  assert.equal(wire.attempts(),2);
});

for(const legacy of [false,true])test('关闭时手动归档冻结原领取，启用后才结算，旧账本='+legacy,t=>{
  const {store,pair,message,c}=setup(t,legacy);
  assert.ok(store.claim(message.id));store.updatePeer(c.id,{enabled:false});
  const original=store.message(message.id);
  store.unpair(pair.id);store.recover();
  assert.equal(store.pairById(pair.id)?.archived,true);
  assert.deepEqual(store.message(message.id),original);
  store.updatePeer(c.id,{enabled:true});
  assert.equal(store.message(message.id).state,'unknown');
});

test('已有等待轮次的预约在配对归档期间不清空，恢复后仍可核验',async t=>{
  t.mock.timers.enable({apis:['Date'],now:1000000});
  const f=setup(t),{store,x,pair,message}=f,wire=injection(t,f);
  await wire.claim();await wire.submit();
  const saved=wire.direct.status(x.id);
  store.unpair(pair.id);await wire.poll('absent');
  assert.deepEqual(wire.direct.status(x.id),saved);
  store.restorePair(pair.id);await wire.poll('absent');
  assert.equal(store.message(message.id).state,'accepted');
});

for(const change of ['read','disable','archive','reclaim'] as const)test('Codex 异步准备后写出前复核 '+change,async t=>{
  const f=setup(t),{broker,store,message,pair,x,c}=f;
  let writes=0,entered=0;
  t.mock.method(f.codex,'inject',async(...args:Parameters<CodexAdapter['inject']>)=>{
    entered++;
    if(change==='read')await f.read();
    if(change==='disable')store.updatePeer(c.id,{enabled:false});
    if(change==='archive')store.unpair(pair.id);
    if(change==='reclaim'){
      store.transition(message.id,'unknown');await f.retry();broker.receive(f.actor);
    }
    args[4]?.();writes++;
  });
  await broker.pump();
  assert.equal(entered,1);assert.equal(writes,0);assert.equal(f.codex.woken.length,0);
  const current=store.message(message.id);
  assert.equal(current.state,change==='read'?'contextObserved':change==='disable'?'accepted':'unknown');
  assert.equal(current.attempts,change==='reclaim'?2:1);
  assert.equal(store.setting<{attempts:unknown[]}>('codexDirect:'+x.id)?.attempts.length??0,0);
  assert.equal(broker.incidents.current(x,store.endpoint(x.id)),undefined);
});

test('原配对在历史核验期间升级，正向回执只结清原副本',async t=>{
  const f=setup(t),{store,broker,x,pair,message}=f;
  const added=store.register(registration('codex','newcomer'));
  store.claim(message.id);store.transition(message.id,'unknown');
  f.codex.reconcile=async()=>{
    store.rooms.join(pair.id,added.id);
    return[{messageId:message.id,itemId:'original',turnId:'before-join'}];
  };
  await broker.reconcile(x.id);
  assert.equal(store.rooms.deliveryFor(message.id,x.id)?.state,'contextObserved');
  assert.equal(store.rooms.deliveryFor(message.id,added.id),undefined);
  assert.equal(store.setting('functionalDelivery:'+x.id),undefined);
  assert.equal(f.codex.woken.length,0);
});

test('无窗口租约的 app-server 复用地址换会话，升级只保留领取时的原生来源',t=>{
  const {store,x,endpoint,message,pair}=setup(t);
  const claim=store.claimPair(message.id,0,endpoint);
  assert.ok(claim);assert.equal(claim.epoch,endpoint.epoch);
  store.transition(message.id,'unknown');
  store.updatePeer(x.id,{sessionId:'reused-address'});
  store.rooms.join(pair.id,store.register(registration('codex','after-reuse')).id);
  assert.equal(store.rooms.observeLegacyCodexDelivery(x.id,'reused-address',message.id,'错误来源',claim),false);
  assert.equal(store.rooms.observeLegacyCodexDelivery(x.id,x.sessionId!,message.id,'原生历史',claim),true);
});

test('无窗口租约时核对同一地址的其他线程，旧原文和当前功能状态均不改变',async t=>{
  const {store,x,message,broker,codex,endpoint}=setup(t);
  assert.equal(store.claimPair(message.id,0,{...endpoint,epoch:''}),false);
  assert.ok(store.claimPair(message.id,0,endpoint));
  store.transition(message.id,'unknown');
  const current=store.updatePeer(x.id,{sessionId:'reused-address',owner:'nxbridge'});
  const original=store.rooms.deliveryFor(message.id,x.id)!;
  codex.reconcile=async()=>[{messageId:message.id,itemId:'wrong',turnId:'wrong'}];
  await broker.reconcile(x.id);
  assert.deepEqual(await broker.dispatch('observe',{actor:{host:'codex',sessionId:current.sessionId,callId:'old-thread'},
    message_id:message.id,state:'contextObserved'}),{recorded:false});
  store.recordLegacyCodexRetirement(current,endpoint,new Map([[message.id,original]]));
  assert.equal(store.rooms.isRetiredUnknown(original,current.sessionId),false);
  assert.deepEqual(store.rooms.deliveryFor(message.id,x.id),original);
  assert.equal(store.setting('functionalDelivery:'+x.id),undefined);
});

test('重试只接受当前信封的传输状态，同一上下文核验原文不依赖传输状态',async t=>{
  const {store,broker,c,x}=fixture(t),pair=store.pair(c.id,x.id),message=store.accept(pair,x,'重试原文','old-transport');
  const base={actor:{host:'claude',sessionId:c.sessionId,callId:'observe'},message_id:message.id};
  store.claim(message.id);store.transition(message.id,'unknown');
  await broker.dispatch('retry',{message_id:message.id});
  assert.deepEqual(await broker.dispatch('observe',{...base,state:'runtimeQueued'}),{recorded:false});
  const claim=store.claimPair(message.id,1,store.endpoint(c.id));assert.ok(claim);
  for(const receipt_token of [undefined,message.id])for(const state of ['held','refused','runtimeQueued','observed'])
    assert.deepEqual(await broker.dispatch('observe',{...base,receipt_token,state,admission:'approval_required'}),{recorded:false});
  assert.equal(store.message(message.id).state,'sending');
  assert.equal(store.inboundApprovals().length,0);
  assert.deepEqual(await broker.dispatch('observe',{...base,receipt_token:message.id,state:'contextObserved'}),{recorded:false});
  assert.deepEqual(await broker.dispatch('observe',{...base,receipt_token:claim.nativeUuid,state:'runtimeQueued'}),{recorded:true});
  assert.equal(store.message(message.id).state,'runtimeQueued');
  assert.deepEqual(await broker.dispatch('observe',{...base,state:'contextObserved'}),{recorded:true});
  assert.equal(store.message(message.id).state,'contextObserved');
});

test('原配对已归档时同一收件线程只能补正向观察，不能更新当前配对状态',async t=>{
  const {store,broker,c,x}=fixture(t),pair=store.pair(c.id,x.id),message=store.accept(pair,x,'原配对来信','prior');
  assert.ok(store.claim(message.id));
  store.unpair(pair.id);store.pair(c.id,store.register(registration('codex','later')).id);
  const base={actor:{host:'claude',sessionId:c.sessionId,callId:'old-claim'},message_id:message.id};
  assert.deepEqual(await broker.dispatch('observe',{...base,state:'runtimeQueued'}),{recorded:false});
  assert.equal(store.message(message.id).state,'unknown');
  assert.deepEqual(await broker.dispatch('observe',{...base,state:'contextObserved'}),{recorded:true});
  assert.equal(store.message(message.id).state,'contextObserved');
  assert.equal(store.setting('functionalDelivery:'+c.id),undefined);
});

for(const change of ['archive','promote'] as const)test('注入后核对期间配对变化只补原副本，不触碰后继预约 '+change,async t=>{
  const {store,broker,codex,pair,message,x}=setup(t);
  const read=codex.injectionState.bind(codex),key='codexDirect:'+x.id;
  const original=store.rooms.deliveryFor(message.id,x.id)!;
  const successor={scope:'successor',attempts:[]};
  codex.injectionState=async(...args)=>{
    const value=await read(...args);
    if(value.history.receipts.length){
      if(change==='archive')store.unpair(pair.id);
      else{
        store.transition(message.id,'unknown');
        store.rooms.join(pair.id,store.register(registration('codex','after-injection')).id);
      }
      store.setSetting(key,successor);
    }
    return value;
  };
  await broker.pump();
  assert.equal(store.rooms.delivery(original)?.state,'contextObserved');
  assert.deepEqual(store.setting(key),successor);
  assert.equal(store.setting('functionalDelivery:'+x.id),undefined);
  assert.equal(codex.woken.length,0);
});

test('Claude 人工重试复用原文编号，已淘汰的原生信封不能确认、拒收或撤回后来尝试',async t=>{
  const {store,broker,c,x,claude}=fixture(t),pair=store.pair(c.id,x.id),message=store.accept(pair,x,'原编号','retry-envelope');
  const state=()=>store.message(message.id).state,from=peerAddress(store.endpoint(c.id)!.address);
  const submit=(orig_msg_id:string,status:string)=>claude.emit('receipt',{orig_msg_id,status,from});
  t.mock.method(claude,'deliver',async(...args:Parameters<typeof claude.deliver>)=>{
    const wire:DeliveryMessage=args[2];assert.equal(wire.id,message.id);
    assert.ok(wire.nativeUuid);assert.notEqual(wire.nativeUuid,message.id);
    assert.ok(await wire.beforeSubmit?.());
    for(const status of ['refused','held','delivered'])submit(message.id,status);
    assert.equal(state(),'sending');
    submit(wire.nativeUuid,'delivered');
    return{state:'unknown',evidence:'旧传输完成'};
  });
  store.claim(message.id);store.transition(message.id,'unknown');
  await broker.dispatch('retry',{message_id:message.id});
  submit(message.id,'refused');assert.equal(state(),'accepted');
  await broker.pump();assert.equal(state(),'runtimeQueued');
  submit(message.id,'expired');assert.equal(state(),'runtimeQueued');
  store.transition(message.id,'contextObserved');
  store.maintain({maxMessages:0,historyMaxAgeMs:1},Date.now()+60000);
  assert.equal(store.setting('pairEnvelope:'+message.id),undefined);
});

test('配对借宿主准备续跑期间归档，已注入原文不重发，也不再启动模型',async t=>{
  const f=setup(t),{store,broker,codex,pair,message}=f;
  let checked=0,started=0;
  t.mock.method(codex,'continueInjected',async(...args:Parameters<CodexAdapter['continueInjected']>)=>{
    checked++;store.unpair(pair.id);args[3]?.();started++;return 'stale';
  });
  await broker.pump();
  assert.equal(checked,1);assert.equal(started,0);assert.equal(codex.injected.length,1);
  assert.equal(store.message(message.id).state,'contextObserved');
});

test('重试后的配对注入使用新的原生调用编号，旧调用的回执不触发续跑',async t=>{
  const f=setup(t),{store,broker,x,message}=f;
  const [first,second]=['nxbridge-'+message.id,'nxbridge-'+message.id+'.2'];
  const old={messageId:message.id,callId:first!,turnId:'old',itemId:'old'};
  const read=f.codex.injectionState.bind(f.codex);
  let direct=0;
  f.codex.injectionState=async(...args)=>{
    const state=await read(...args);
    return{...state,history:{...state.history,receipts:[old],calls:[first!]}};
  };
  f.codex.inject=async(_peer,_ep,callId)=>{direct++;assert.equal(callId,second);};
  store.claim(message.id);store.transition(message.id,'unknown');await f.retry();
  await broker.pump();assert.equal(direct,1);
  assert.equal(store.message(message.id).state,'sending');
  assert.equal(f.codex.woken.length,0);
  f.codex.emit('contextObserved',{...old,sessionId:x.sessionId,address:f.endpoint.address});
  assert.equal(store.message(message.id).state,'sending');
  f.codex.emit('contextObserved',{...old,callId:second,sessionId:x.sessionId,address:f.endpoint.address});
  assert.equal(store.message(message.id).state,'contextObserved');
});

for(const late of ['failed','queued','expired'] as const)test('Claude 旧发送返回 '+late+' 时不得覆盖新领取或发布成功',async t=>{
  const {store,broker,x,c,claude}=fixture(t),pair=store.pair(c.id,x.id),message=store.accept(pair,x,'迟到返回','old');
  t.mock.method(claude,'deliver',async(...args:Parameters<typeof claude.deliver>)=>{
    store.transition(message.id,'unknown');await broker.dispatch('retry',{message_id:message.id});
    assert.ok(store.claim(message.id));
    assert.equal(await args[2].beforeSubmit?.(),false);
    if(late==='failed')throw new DeliveryError('prepare','旧发送确认未提交',false);
    return{state:late==='queued'?'runtimeQueued':'expired',evidence:'旧发送结果'};
  });
  await broker.pump();
  assert.equal(store.message(message.id).state,'sending');assert.equal(store.message(message.id).attempts,2);
  assert.equal(store.setting('functionalDelivery:'+c.id),undefined);assert.equal(broker.incidents.current(c,store.endpoint(c.id)),undefined);
});
