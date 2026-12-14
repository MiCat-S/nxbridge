import assert from 'node:assert/strict';
import path from 'node:path';
import test,{type TestContext} from 'node:test';
import {Store} from '../storage/store.js';
import {RoomPassiveWake,roomNeedsTurn,roomPickupWork,type PassiveWakeBatch} from '../broker/rooms/wake-policy.js';
import {registration} from './support/registration.js';
import {temporaryDirectory} from './support/temporary.js';
import {modelTraces} from './support/model-traces.js';

function inbox(t:TestContext,file=':memory:',host:'codex'|'claude'|'agy'='codex'){
  let store=new Store(file),wake=new RoomPassiveWake(store);
  t.after(()=>store.close());
  const sender=store.register(registration('claude','sender')),target=store.register(registration('agy','target'));
  const peer=store.register(registration(host,'observer',{state:'ready'}));
  const room=store.rooms.create([sender.id,target.id,peer.id]),membership=store.rooms.membership(room.id,peer.id)!;
  const work=()=>store.rooms.pendingGroupActivity(peer.id);
  let serial=0;
  const send=(hold=false,direct=false,at=Date.now())=>store.rooms.accept({roomId:room.id,
    expectedRevision:store.rooms.room(room.id)!.revision,senderId:sender.id,callId:String(++serial),body:'原件 '+serial,
    addressees:[{peerId:direct?peer.id:target.id,replyRequired:false}],
    ...(hold?{topic:{id:'held-'+serial},deferredMembershipIds:[membership.id]}:{})},at).message;
  const release=(id:string)=>store.rooms.joinTopic(store.rooms.message(id)!.topicId!,membership.id);
  const observe=(messageId:string)=>{
    const key={messageId,membershipId:membership.id};
    if(store.rooms.delivery(key)?.state==='accepted')assert.ok(store.rooms.claim(key,'observer'));
    assert.ok(store.rooms.transition(key,'contextObserved'));
  };
  const restart=()=>{store.close();store=new Store(file);wake=new RoomPassiveWake(store);};
  return{get store(){return store;},get wake(){return wake;},peer,room,membership,work,send,observe,release,restart};
}

type Frame={i:{gate:string;n:number;batch:boolean;held:boolean;age:number;covered:number},
  c:{early:string;body:string;tail:string;firstToken:boolean}};
const due=({gate,n,age}:Frame['i'])=>gate==='ready'&&n>0&&(n>=7||age>=30);
const traces=modelTraces<Frame>('roomWake');
for(const [name,frames] of traces){
  if(!frames.some(step=>step.event==='wake'))continue;
  test('旁观兜底回放 Quint 的 '+name+' 轨迹',t=>{
    t.mock.timers.enable({apis:['Date'],now:10_000_000});
    const tmp=temporaryDirectory(),f=inbox(t,path.join(tmp.directory,'replay.db'));
    t.after(()=>tmp.cleanup());
    const {peer}=f;
    let previous=frames[0]!.state.i,batch:PassiveWakeBatch|undefined,held:string|undefined;
    const covered=new Set<string>();
    for(const [index,{event,state:{i}}] of frames.entries()){
      const where=name+' #'+index+' '+event;
      switch(event){
        case 'init':break;
        case 'one':f.send();break;
        case 'six':for(let j=0;j<6;j++)f.send();break;
        case 'hold':held=f.send(true).id;break;
        case 'release':f.release(held!);break;
        case 'age29':case 'age30':t.mock.timers.tick((Number(event.slice(3))-previous.age)*60_000);break;
        case 'busy':f.store.updatePeer(peer.id,{state:'busy'});break;
        case 'ready':f.store.updatePeer(peer.id,{state:'ready'});f.store.rooms.setPaused(f.room.id,false);break;
        case 'legacyLimitZero':f.store.setSetting('completionWakeBudget:'+peer.id,{limit:0});break;
        case 'claim':{
          const {delivery,message}=f.work()[0]!;
          assert.ok(f.store.rooms.claim(delivery,'observer'));
          batch={injecting:true,epoch:'observer',claims:[{id:message.id,attempts:delivery.attempts+1}]};
          break;
        }
        case 'duplicateClaim':batch={...batch!,claims:[...batch!.claims,...batch!.claims]};break;
        case 'knownUnsent':{
          const token=f.wake.admit(peer,[],undefined,batch);
          assert.ok(token);f.wake.unsent(peer,token);
          for(const claim of batch!.claims)
            assert.ok(f.store.rooms.transition({messageId:claim.id,membershipId:f.membership.id},'accepted'));
          batch=undefined;

          f.store.rooms.setPaused(f.room.id,true);
          break;
        }
        case 'firstOnly':{
          const first=f.work()[0]!.message;
          assert.ok(f.wake.admit(peer,[first.id]),where);
          covered.add(first.id);
          break;
        }
        case 'readOne':f.observe([...covered][0]!);covered.clear();break;
        case 'wake':{
          const result=f.wake.admit(peer,[],undefined,batch);
          assert.equal(!!result,due(previous),where);
          if(result){
            for(const {message} of f.work())covered.add(message.id);
            for(const claim of batch?.claims??[])covered.add(claim.id);
            batch=undefined;
          }
          break;
        }
        case 'restart':f.restart();break;
        case 'partial':
          if(previous.covered>1){
            for(const id of [...covered].slice(0,-1))f.observe(id);
            covered.clear();
          }
          break;
        case 'drain':for(const id of covered)f.observe(id);covered.clear();break;
        case 'leave':f.store.rooms.leave(f.room.id,peer.id);break;
        default:assert.fail(where);
      }
      if(held&&event!=='leave')assert.equal(f.store.rooms.deliveryFor(held,peer.id)?.eligibility==='deferred',i.held,where);
      const work=f.work(),claim=batch?.claims[0];
      const eligible=claim?roomNeedsTurn(f.store,{message:f.store.rooms.message(claim.id)!,
        delivery:f.store.rooms.deliveryFor(claim.id,peer.id)!},work,undefined,batch):f.wake.eligible(work).length>0;
      assert.equal(eligible,due(i),where);
      previous=i;
    }
  });
}

type Reservation=NonNullable<ReturnType<RoomPassiveWake['admit']>>;
for(const [name,frames] of traces){
  if(!frames.some(step=>step.event==='bodyArrives'||step.event==='earlyArrives'))continue;
  test('按实际提交范围回放 Quint 的 '+name+' 轨迹',t=>{
    t.mock.timers.enable({apis:['Date'],now:10_000_000});
    const tmp=temporaryDirectory(),f=inbox(t,path.join(tmp.directory,'replay.db'));
    t.after(()=>tmp.cleanup());
    const {peer}=f,keys=['early','body','tail'] as const;
    const ids:Partial<Record<typeof keys[number],string>>={};
    const batches:Partial<Record<'early'|'body',PassiveWakeBatch>>={};
    let early:Reservation|undefined,body:Reservation|undefined,first:Reservation|undefined;
    let previous=frames[0]!.state.c;
    for(const [index,{event,state:{c}}] of frames.entries()){
      const where=name+' #'+index+' '+event;
      switch(event){
        case 'init':break;
        case 'earlyArrives':case 'bodyArrives':case 'tailArrives':{
          const key=event==='earlyArrives'?'early':event==='bodyArrives'?'body':'tail';
          ids[key]=f.send(false,false,Date.now()-30*60_000).id;break;
        }
        case 'notifyEarly':case 'notifyTail':{
          const key=event==='notifyEarly'?'early':'tail';
          const grant=f.wake.admit(peer,[ids[key]!]);
          assert.equal(!!grant,previous[key]==='ready',where);
          if(grant&&key==='early')early=grant;
          break;
        }
        case 'injectBody':case 'injectEarly':{
          const key=event==='injectBody'?'body':'early',id=ids[key]!;
          f.observe(id);
          batches[key]={epoch:'observer',injecting:false,claims:[{id,attempts:1}]};
          f.store.setSetting('codexDirect:'+peer.id,{attempts:[],continuation:{sources:[{id}]}});
          break;
        }
        case 'prefix':case 'continueBody':{
          const grant=f.wake.admit(peer,[ids.body!],undefined,event==='continueBody'?batches.body:undefined);
          assert.equal(!!grant,previous.body===(event==='prefix'?'ready':'injected'),where);
          if(grant){body=grant;first??=grant;}
          break;
        }
        case 'staleContinuation':{
          const stale={...batches.body!,claims:[{id:ids.body!,attempts:2}]};
          assert.equal(f.wake.admit(peer,[ids.body!,ids.tail!],undefined,stale),undefined,where);
          break;
        }
        case 'continueEarly':
          assert.equal(f.wake.admit(peer,[ids.early!,ids.tail!],undefined,batches.early),undefined,where);break;
        case 'cancelEarly':f.wake.unsent(peer,early!);break;
        case 'cancelBody':f.wake.unsent(peer,body!);break;
        case 'cancelFirst':f.wake.unsent(peer,first!);break;
        case 'unknownBody':case 'refusedBody':case 'expiredBody':case 'observedBody':{
          f.wake.sent(body!);
          if(previous.body==='offered'){
            const key={messageId:ids.body!,membershipId:f.membership.id};
            if(event==='observedBody')f.observe(ids.body!);
            else{
              if(event==='unknownBody')assert.ok(f.store.rooms.claim(key,'observer'),where);
              const state=event==='unknownBody'?'unknown':event==='refusedBody'?'refused':'expired';
              assert.ok(f.store.rooms.transition(key,state),where);
            }
          }
          break;
        }
        case 'restart':f.restart();break;
        default:assert.fail(where);
      }
      const work=f.work();
      assert.deepEqual(f.wake.eligible(work).map(({message})=>message.id),keys.filter(key=>c[key]==='ready').map(key=>ids[key]),where);
      for(const key of ['early','body'] as const)if(batches[key]){
        const id=ids[key]!,activity={message:f.store.rooms.message(id)!,delivery:f.store.rooms.deliveryFor(id,peer.id)!};
        assert.equal(roomNeedsTurn(f.store,activity,work,undefined,batches[key]),c[key]==='injected',where);
      }
      previous=c;
    }
  });
}

test('领取批次去重，仅正确代次和尝试可以凑够门槛，已知未提交允许重新核验',t=>{
  const f=inbox(t),{peer}=f;
  const first=f.send();
  for(let i=0;i<5;i++)f.send();
  assert.ok(f.store.rooms.claim(f.work()[0]!.delivery,'observer'));
  const claim={id:first.id,attempts:1},batch={epoch:'observer',injecting:true,claims:[claim,claim]};
  const attempt=(current:PassiveWakeBatch)=>f.wake.admit(peer,[first.id],undefined,current);
  assert.equal(attempt(batch),undefined);
  f.send();
  assert.equal(attempt({...batch,epoch:'old'}),undefined);
  assert.equal(attempt({...batch,claims:[{...claim,attempts:2}]}),undefined);
  assert.equal(attempt({...batch,injecting:false}),undefined);
  f.observe(first.id);
  const observed={...batch,injecting:false};
  const firstTry=attempt(observed);assert.ok(firstTry);
  f.wake.unsent(peer,firstTry);
  const secondTry=attempt(observed);assert.ok(secondTry);
  f.wake.unsent(peer,firstTry);
  assert.equal(attempt(observed),undefined);
});

test('旧原件迟放仍可触发，消费已入队唤醒不受防重记录阻挡，主动原件独立送达',t=>{
  t.mock.timers.enable({apis:['Date'],now:10_000_000});
  const f=inbox(t),{peer}=f;
  const deferred=f.send(true);
  for(let i=0;i<7;i++)f.send();
  const originals=f.work();
  assert.equal(f.wake.admit(peer,[deferred.id]),undefined);
  assert.ok(f.wake.admit(peer,[]));
  assert.deepEqual(f.wake.eligible(f.work()),[]);
  assert.deepEqual(roomPickupWork(f.store,f.work()),originals);
  t.mock.timers.tick(30*60_000);
  assert.equal(f.wake.admit(peer,[]),undefined);
  f.release(deferred.id);
  assert.deepEqual(f.wake.eligible(f.work()).map(item=>item.message.id),[deferred.id]);
  const next=f.wake.admit(peer,[deferred.id]);assert.ok(next);
  f.wake.unsent(peer,next);
  assert.deepEqual(f.wake.eligible(f.work()).map(item=>item.message.id),[deferred.id]);
  assert.ok(f.wake.admit(peer,[deferred.id]));
  const direct=f.send(false,true);
  assert.deepEqual(f.wake.eligible(f.work()).map(item=>item.message.id),[direct.id]);
  assert.equal(f.wake.admit(peer,[direct.id]),undefined);
});

test('已通知单件被领取后，迟到的原生批次凭据不能为同一件再次开轮',t=>{
  const f=inbox(t),{peer}=f,first=f.send(),policy={passiveWakeMessages:1,passiveWakeMinutes:30};
  assert.ok(f.wake.admit(peer,[first.id],policy));
  f.observe(first.id);
  const batch={epoch:'observer',injecting:false,claims:[{id:first.id,attempts:1}]};
  assert.equal(f.wake.admit(peer,[first.id],policy,batch),undefined);
  const next=f.send();
  assert.equal(f.wake.admit(peer,[next.id],policy,batch),undefined);
  assert.ok(f.wake.admit(peer,[next.id],policy));
});

test('被动积压的领取与拒收都不算已读，只延续仍可补证的原件',t=>{
  const f=inbox(t),{peer}=f,policy={passiveWakeMessages:1,passiveWakeMinutes:30};
  f.send();
  const claimed=f.send(),remaining=f.send();
  assert.ok(f.wake.admit(peer,[],policy));
  const [expired,unknown]=f.work();
  assert.ok(f.store.rooms.transition(expired!.delivery,'refused'));
  assert.ok(f.store.rooms.claim(unknown!.delivery,'observer'));
  assert.ok(f.store.rooms.transition(unknown!.delivery,'unknown'));
  assert.equal(f.wake.admit(peer,[],policy),undefined);
  const next=f.send();
  assert.ok(f.wake.admit(peer,[next.id],policy));
  const coverage=f.store.setting<{pending:number[];batch:number[]}>('roomPassiveWake:'+peer.id)!;
  assert.deepEqual(new Set([...coverage.pending,...coverage.batch]),new Set([claimed.order,remaining.order,next.order]));
  f.observe(claimed.id);
  assert.deepEqual(f.wake.eligible(f.work(),policy).map(item=>item.message.id),[remaining.id]);
});

const single={passiveWakeMessages:1,passiveWakeMinutes:30};
type Legacy={id:string;membershipId:string;pending:number[];batch:number[]};

test('旧版整队通知继续防重，旧续跑误记的未注入尾件单独开放',t=>{
  const f=inbox(t),{peer}=f,old=f.send(),direct=f.send(),tail=f.send();
  f.observe(direct.id);
  const key='roomPassiveWake:'+peer.id,membershipId=f.membership.id;
  const previous:Legacy={id:'queue',membershipId,pending:[old.order],batch:[]};
  f.store.setSetting(key,previous);
  assert.deepEqual(f.wake.eligible(f.work(),single).map(item=>item.message.id),[tail.id]);
  f.store.setSetting(key,{id:'direct',membershipId,pending:[old.order,tail.order],batch:[direct.order],previous});
  const batch={epoch:'observer',injecting:false,claims:[{id:direct.id,attempts:1}]};
  assert.equal(f.wake.admit(peer,[direct.id],single,batch),undefined);
  assert.deepEqual(f.wake.eligible(f.work(),single).map(item=>item.message.id),[tail.id]);
  assert.ok(f.wake.admit(peer,[tail.id],single));

  const saved=f.store.setting<Legacy>(key)!;
  assert.deepEqual(saved.pending,[]);
  assert.deepEqual(saved.batch,[old.order,tail.order]);
  f.observe(tail.id);
  f.store.setSetting(key,{id:saved.id,membershipId,pending:saved.pending,batch:saved.batch});
  assert.deepEqual(f.wake.eligible(f.work(),single),[]);
});

for(const host of ['claude','agy'] as const)test(host+' 旧版只认领首件后结果不明，未认领的尾件仍可提交',t=>{
  const f=inbox(t,':memory:',host),{peer}=f,first=f.send(),tail=f.send();
  const key={messageId:first.id,membershipId:f.membership.id};
  assert.ok(f.store.rooms.claim(key,'observer'));
  assert.ok(f.store.rooms.transition(key,'unknown'));
  f.store.setSetting('roomPassiveWake:'+peer.id,{id:'old',membershipId:f.membership.id,
    pending:[first.order,tail.order],batch:[]} satisfies Legacy);
  assert.deepEqual(f.wake.eligible(f.work(),single).map(item=>item.message.id),[tail.id]);
  assert.ok(f.wake.admit(peer,[tail.id],single));
  assert.deepEqual(f.wake.eligible(f.work(),single),[]);
});

test('确认部分取件后，临时认领又退回的同组余件不被后续预约锁住',t=>{
  const f=inbox(t),{peer}=f,first=f.send(),second=f.send();
  assert.ok(f.wake.admit(peer,[],single));
  const key={messageId:second.id,membershipId:f.membership.id};
  assert.ok(f.store.rooms.claim(key,'observer'));
  f.observe(first.id);
  const next=f.send();
  assert.ok(f.wake.admit(peer,[next.id],single));
  assert.ok(f.store.rooms.transition(key,'accepted'));
  assert.deepEqual(f.wake.eligible(f.work(),single).map(item=>item.message.id),[second.id]);
});

test('连续预约只保留未结原件和仍能重试的注入凭据，巡检不遍历已结算单件',t=>{
  const f=inbox(t),{peer}=f,first=f.send(),active=f.send(),key='roomPassiveWake:'+peer.id;
  assert.ok(f.wake.admit(peer,[first.id],single));
  f.observe(active.id);
  const batch={epoch:'observer',injecting:false,claims:[{id:active.id,attempts:1}]};
  assert.ok(f.wake.admit(peer,[active.id],single,batch));
  f.store.setSetting('codexDirect:'+peer.id,{attempts:[],continuation:{sources:[{id:active.id}]}});
  const progress=t.mock.method(f.store.rooms,'passiveWakeProgress');
  for(let i=0;i<8;i++){
    const next=f.send();
    progress.mock.resetCalls();
    assert.deepEqual(f.wake.eligible(f.work(),single).map(item=>item.message.id),[next.id]);
    assert.equal(progress.mock.callCount(),0);
    assert.ok(f.wake.admit(peer,[next.id],single));
    assert.equal(f.wake.admit(peer,[active.id],single,batch),undefined);
    assert.deepEqual(f.store.setting<Legacy>(key)!.batch,[first.order,active.order,next.order]);
    f.observe(next.id);
  }
  f.store.setSetting('codexDirect:'+peer.id,null);
  const last=f.send();
  assert.ok(f.wake.admit(peer,[last.id],single));
  assert.deepEqual(f.store.setting<Legacy>(key)!.batch,[first.order,last.order]);
});
