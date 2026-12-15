import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import test from 'node:test';
import {managedMarker} from '../install/installation.js';
import {runtimeFor,saveManagedRuntime} from '../hosts/managed-runtimes.js';
import {BridgeError,RuntimeRecoveryHold} from '../shared/errors.js';
import type {Message} from '../types.js';
import {fixture,lifecycle} from './support/broker-fixture.js';
import {modelTraces} from './support/model-traces.js';
import {registration} from './support/registration.js';

function barrier(){
  let open!:()=>void;
  const wait=new Promise<void>(resolve=>open=resolve);
  return {wait,open};
}

interface RouteState {gen:string;phase:string;mail:string;wake:boolean;paused:boolean}
for(const [name,frames] of modelTraces<RouteState>('routeRestore'))test('Quint 托管收件恢复 '+name,async t=>{
  const {broker,store,c,x,codex}=fixture(t),pair=store.pair(c.id,x.id),id=x.id;
  const original=store.endpoint(id)!,runtimeId=randomUUID(),member=lifecycle(broker);
  store.updatePeer(id,{owner:'nxbridge',state:'ready'});
  saveManagedRuntime(broker.home,{id:runtimeId,owner:managedMarker(broker.home),peerId:id,kind:'owned',state:'ready',
    sessionId:'x',endpoint:original.address,pid:original.pid!,procStart:original.procStart!,createdAt:Date.now()});
  const route=broker as unknown as {restoreOwnedCodexRoutes(ids?:string[],reason?:'startup'|'patrol'):Promise<void>;wakeScheduledDelivery(id:string,explicit?:boolean):void;
    runtimeHealth:{waitForIdle():Promise<void>};restoringRoutes:Set<string>};
  const wakes=t.mock.method(route,'wakeScheduledDelivery');
  t.mock.timers.enable({apis:['Date'],now:Date.now()});
  let message:Message|undefined,subscribed=false,starts=0,conflicts=0,expectedMigrations=0,completed=0,gen='A';
  let entered=barrier(),complete=barrier(),attempt:Promise<void>|undefined,result='';
  const migrating=barrier(),resuming=barrier();
  const response=async(options:{beforeColdResume?:()=>void})=>{
    await complete.wait;
    if(result==='unloaded'){
      assert.ok(options.beforeColdResume);
      options.beforeColdResume();
      complete=barrier();resuming.open();await complete.wait;
    }
    return result;
  };
  codex.hasSubscription=()=>subscribed;
  Object.assign(codex,{
    attach:async(_peer:unknown,_endpoint:unknown,options:Parameters<typeof response>[0])=>{
      starts++;entered.open();await response(options);
      if(result==='conflict'||result==='migrate')throw new BridgeError('codex_identity_conflict','原身份不兼容');
      if(result==='failed')throw new RuntimeRecoveryHold('owned_subscription_waiting','等待订阅');
      subscribed=true;return {request:async()=>({})};
    },
    restart:async(_peer:unknown,_endpoint:unknown,_guard:unknown,options:Parameters<typeof response>[0])=>{
      conflicts++;
      if(result==='migrate'){
        complete=barrier();migrating.open();
        if(await response(options)==='verified')return {endpoint:original.address,oldPid:1,pid:2,runtimeId:'other',procStart:'other'};
      }
      throw new BridgeError('session_busy','原会话仍忙碌');
    },
  });
  try{
    for(const {event,state} of frames){
      switch(event){
        case 'init':break;
        case 'mail':
          message=store.accept(pair,c,'只发送一次','route');
          if(subscribed)route.wakeScheduledDelivery(id,true);
          break;
        case 'pause':case 'resume':store.setPaused(event==='pause',pair.id);break;
        case 'restart':case 'replace':{
          gen='B';subscribed=false;
          const prior=runtimeFor(broker.home,{id:runtimeId})!.value;
          saveManagedRuntime(broker.home,{...prior,state:'failed',nativeExited:true});
          const next={...original,runtimeId:randomUUID(),procStart:'next'};
          store.saveEndpoint(next);
          saveManagedRuntime(broker.home,{id:next.runtimeId,owner:managedMarker(broker.home),peerId:id,kind:'owned',state:'ready',
            sessionId:'x',endpoint:next.address,pid:next.pid!,procStart:next.procStart,createdAt:Date.now()});
          break;
        }
        case 'startup':case 'restore':{
          if(event==='restore'&&!message||attempt||member.retryPending(id)){await route.restoreOwnedCodexRoutes();break;}
          entered=barrier();complete=barrier();
          attempt=route.restoreOwnedCodexRoutes(undefined,event==='startup'?'startup':'patrol');
          await Promise.race([entered.wait,attempt.then(()=>assert.fail('没有开始接回订阅'))]);
          break;
        }
        case 'register':
          codex.emit('register',registration('codex','x',{state:'ready',endpoint:{...original,epoch:original.address,runtimeId}}),id);
          break;
        case 'migrate':case 'migrateB':case 'unloaded':case 'unloadedB':
        case 'verified':case 'failed':case 'conflict':case 'conflictB':case 'failedB':case 'verifiedB':
          result=event.replace(/B$/,'');complete.open();
          if(state.phase==='migrating'||state.phase==='held')expectedMigrations++;
          if(state.phase==='migrating'||state.phase==='resuming'){
            const started=state.phase==='migrating'?migrating:resuming;
            await Promise.race([started.wait,attempt!.then(()=>assert.fail('预检提前结束'))]);
          }else{await attempt;attempt=undefined;completed++;}
          break;
        case 'claimed':assert.ok(store.claim(message!.id));break;
        case 'unknown':store.transition(message!.id,'unknown');break;
        case 'retry':t.mock.timers.tick(30001);break;
        case 'pump':

          if(attempt)await broker.pump();
          else await route.runtimeHealth.waitForIdle();
          break;
        default:assert.fail(event);
      }
      assert.equal(gen,state.gen,event);

      const inFlight=route.restoringRoutes.has(id);
      assert.equal(store.pairFor(id)?.paused,state.paused,event);
      assert.equal(inFlight,['attaching','resuming','migrating','draining'].includes(state.phase),event);
      assert.equal(starts,completed+Number(inFlight),event);
      assert.equal(member.retryPending(id),['held','delayed'].includes(state.phase),event);
      assert.equal(conflicts,expectedMigrations,event);
      assert.equal(!!store.setting('codexIdentity:'+id),state.phase==='held',event);
      const scheduled=wakes.mock.calls.filter(call=>call.arguments[0]===id&&call.arguments[1]===true);
      assert.equal(scheduled.length,Number(state.wake||state.mail==='sent'),event);
      if(message&&!state.wake){
        const stored=store.message(message.id);
        const expected=state.mail==='sent'?'contextObserved':state.mail==='pending'?'accepted':state.mail==='claimed'?'sending':state.mail;
        assert.equal(stored.state,expected,event);
        assert.equal(stored.attempts,Number(state.mail!=='pending'),event);
        assert.equal(codex.delivered.length,Number(state.mail==='sent'),event);
      }
    }
  }finally{complete.open();await attempt;}
});

for(const currentIssue of [false,true])for(const success of [false,true])test('身份迁移结果不改变同地址同 epoch 新路由的状态 '+currentIssue+'/'+success,async t=>{
  const {store,broker,c,x,codex}=fixture(t),id=x.id,source=store.endpoint(id)!;
  store.pair(c.id,id);store.updatePeer(id,{owner:'nxbridge',state:'ready'});
  saveManagedRuntime(broker.home,{id:randomUUID(),owner:managedMarker(broker.home),peerId:id,kind:'owned',state:'ready',
    sessionId:'x',endpoint:source.address,pid:source.pid!,procStart:source.procStart!,createdAt:Date.now()});
  const member=lifecycle(broker),key='codexIdentity:'+id,issue={message:'替代进程仍待核对'};
  const next={...source,runtimeId:randomUUID(),procStart:'next'};
  let started=false;
  Object.assign(codex,{restart:async()=>{
    started=true;store.saveEndpoint(next);
    if(currentIssue){store.setSetting(key,issue);member.delayRetry(id,60000,next);}
    if(success)return{endpoint:source.address,pid:next.pid,oldPid:1,runtimeId:randomUUID(),procStart:'other'};
    throw new BridgeError('restart_incomplete','旧会话失败');
  }});
  await assert.rejects((broker as any).migrateCodexIdentity(store.peer(id),source,new BridgeError('codex_identity_conflict','原身份')));
  assert.ok(started);assert.equal(store.peer(id).state,'ready');assert.equal(member.retryPending(id),currentIssue);
  assert.deepEqual(store.setting(key),currentIssue?issue:undefined);
  assert.deepEqual(store.endpoint(id),next);
});

for(const failed of [false,true])test('同地址重新登记后，旧握手不能更改当前身份或重启：'+failed,async t=>{
  const {store,broker,c,x,codex}=fixture(t),id=x.id,source=store.endpoint(id)!;
  store.pair(c.id,id);store.updatePeer(id,{owner:'nxbridge',state:'ready'});
  const wait=barrier(),entered=barrier(),identity='codexIdentity:'+id,issue={message:'当前代次身份等待核对'};
  let restarts=0;
  codex.connect=async()=>{
    entered.open();await wait.wait;
    if(failed)throw new BridgeError('codex_identity_conflict','原身份');
    return {request:async()=>({})};
  };
  Object.assign(codex,{restart:async()=>{restarts++;}});
  const checking=(broker as any).checkCodexIdentities();
  try{
    await entered.wait;
    const endpoint={...source,runtimeId:randomUUID(),procStart:'new'};
    store.saveEndpoint(endpoint);
    saveManagedRuntime(broker.home,{id:endpoint.runtimeId,owner:managedMarker(broker.home),peerId:id,kind:'owned',state:'ready',
      sessionId:'x',endpoint:endpoint.address,pid:endpoint.pid!,procStart:endpoint.procStart,createdAt:Date.now()});
    if(!failed)store.setSetting(identity,issue);
  }finally{wait.open();await checking;}
  assert.deepEqual(store.setting(identity),failed?undefined:issue);
  assert.equal(restarts,0);assert.equal(lifecycle(broker).retryPending(id),false);
});
