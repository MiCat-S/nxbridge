import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import test from 'node:test';
import {managedMarker} from '../install/installation.js';
import {runtimeFor,saveManagedRuntime} from '../hosts/managed-runtimes.js';
import {BridgeError,RuntimeRecoveryHold} from '../shared/errors.js';
import {identityHold,type CodexIdentities} from '../broker/lifecycle/codex-identity.js';
import {codexWakeScope} from '../hosts/codex/codex-wake.js';
import type {Message} from '../types.js';
import {fixture,lifecycle} from './support/broker-fixture.js';
import {modelTraces} from './support/model-traces.js';
import {registration} from './support/registration.js';

function barrier(){
  let open!:()=>void;
  const wait=new Promise<void>(resolve=>open=resolve);
  return {wait,open};
}

for(const gate of ['profile','restarting','busy'] as const)test('启动身份冲突遇到互斥或忙碌仍挂起，来信消失后只读核验 '+gate,async t=>{
  const {broker,store,c,x,codex}=fixture(t),id=x.id,pair=store.pair(c.id,id),endpoint=store.endpoint(id)!;
  const peer=store.updatePeer(id,{owner:'nxbridge',state:'ready'}),member=lifecycle(broker);
  saveManagedRuntime(broker.home,{id:randomUUID(),owner:managedMarker(broker.home),peerId:id,kind:'owned',state:'ready',
    sessionId:peer.sessionId!,endpoint:endpoint.address,pid:endpoint.pid!,procStart:endpoint.procStart!,createdAt:Date.now()});
  const route=broker as unknown as {restoreOwnedCodexRoutes(ids:string[],reason:'startup'):Promise<void>;checkCodexIdentities():Promise<void>};
  const mail=store.accept(pair,c,'只在有来信时恢复','startup'),conflict=new BridgeError('codex_identity_conflict','旧连接身份');
  t.mock.timers.enable({apis:['Date'],now:Date.now()});
  let release:(()=>void)|undefined,attaches=0,restarts=0,reads=0;
  codex.hasSubscription=()=>false;
  codex.attach=async()=>{
    attaches++;
    if(gate==='profile')release=member.beginProfileChange(id);
    if(gate==='restarting')release=member.beginRestart(id);
    throw conflict;
  };
  Object.assign(codex,{restart:async()=>{restarts++;throw new BridgeError('session_busy','正在工作');}});
  try{await route.restoreOwnedCodexRoutes([id],'startup');}finally{release?.();}
  const held=identityHold(store,peer);
  assert.equal(held?.code,conflict.code);
  assert.equal(member.retryPending(id),true);
  assert.ok(!(broker.status() as any).capabilities.startupRoutes.some((row:any)=>row.memberId===id&&row.phase==='subscription_pending'),
    '身份冲突按原握手核对，不计为启动订阅重连');
  assert.deepEqual(store.faults.status(),[]);
  assert.ok(store.claim(mail.id));store.transition(mail.id,'unknown');
  codex.connect=async()=>{if(++reads===1)throw conflict;return{request:async()=>({})};};
  t.mock.timers.tick(30001);await route.checkCodexIdentities();
  assert.equal(identityHold(store,peer)?.since,held!.since);
  t.mock.timers.tick(30001);await route.checkCodexIdentities();
  assert.equal(identityHold(store,peer),undefined);
  await route.checkCodexIdentities();
  assert.equal(attaches,1);assert.equal(reads,2);assert.equal(restarts,Number(gate==='busy'));
  assert.equal(store.message(mail.id).state,'unknown');
});

test('重登记后旧身份与普通投递退避不能拦截新路由的订阅修复',async t=>{
  const {broker,store,c,x,codex}=fixture(t),id=x.id,old=store.endpoint(id)!,member=lifecycle(broker);
  store.pair(c.id,id);store.updatePeer(id,{owner:'nxbridge',state:'ready'});
  codex.connect=async()=>{throw new BridgeError('codex_identity_unknown','旧路由待核验');};
  await (broker as unknown as {checkCodexIdentities():Promise<void>}).checkCodexIdentities();
  assert.ok(identityHold(store,store.peer(id)));
  member.delayRetry(id,30000);
  const next={...old,procStart:'新代次'};
  store.saveEndpoint(next);
  assert.equal(identityHold(store,store.peer(id)),undefined);assert.equal(member.retryPending(id),true);
  let repaired:string|undefined;
  Object.assign(codex,{reconcileOwnedRoute:async({endpoint}:{endpoint:typeof next})=>{repaired=endpoint.procStart;}});
  await member.schedulePairedRecovery(id,true);
  assert.equal(repaired,next.procStart);
});

for(const pending of ['wake','continuation','notice'] as const)test('身份迁移停止前出现新的未决请求时保留原进程和预约 '+pending,async t=>{
  const {broker,store,c,x,codex}=fixture(t),id=x.id,pair=store.pair(c.id,id),endpoint=store.endpoint(id)!;
  const peer=store.updatePeer(id,{owner:'nxbridge',state:'ready'});
  saveManagedRuntime(broker.home,{id:randomUUID(),owner:managedMarker(broker.home),peerId:id,kind:'owned',state:'ready',
    sessionId:peer.sessionId!,endpoint:endpoint.address,pid:endpoint.pid!,procStart:endpoint.procStart!,createdAt:Date.now()});
  const key=(pending==='wake'?'codexWake:':'codexDirect:')+id;
  const scope=JSON.stringify([pair.id,JSON.stringify([peer.sessionId,endpoint.epoch])]);
  const request={anchor:'request',at:Date.now(),attempts:1};
  const reservation=pending==='wake'?{...request,scope:codexWakeScope(peer,endpoint,pair)}:
    pending==='continuation'?{scope,attempts:[],continuation:{...request,uncertain:true}}:
    {scope,attempts:[{id:request.anchor,callId:'call',notice:true}]};
  let stopped=false;
  codex.connect=async()=>{throw new BridgeError('codex_identity_conflict','原身份不符');};
  Object.assign(codex,{restart:async(_peer:unknown,_endpoint:unknown,guard:()=>void)=>{
    store.setSetting(key,reservation);
    guard();stopped=true;
  }});
  await (broker as unknown as {checkCodexIdentities():Promise<void>}).checkCodexIdentities();
  assert.equal(stopped,false);assert.deepEqual(store.setting(key),reservation);
  const hold=identityHold(store,peer)!;
  assert.equal(hold.delivery,pending);
  assert.match(hold.message,/还没确认是否送到.*没有重启后台 Codex/);
  assert.deepEqual(store.faults.status(),[]);
});

test('启动修复遇到活动端点冲突时保留原阻挡，绝不选择其中一个核验',async t=>{
  const {broker,store,c,x,codex}=fixture(t),id=x.id,endpoint=store.endpoint(id)!;
  const route=broker as unknown as {identities:CodexIdentities;checkCodexIdentities():Promise<void>};
  store.pair(c.id,id);
  const peer=store.updatePeer(id,{owner:'nxbridge',state:'ready'});
  const check=route.identities.begin(peer,endpoint)!;
  const hold=route.identities.hold(check,'codex_identity_conflict','原路由');
  assert.ok(hold);
  store.saveEndpoint({...endpoint,epoch:'另一个活动端点'});
  Object.assign(broker,{hookIdentity:{prepare:async()=>{},close(){}}});
  await broker.start();
  assert.ok(store.faults.status().some(fault=>fault.stage==='startup_completion:'+id));
  await route.checkCodexIdentities();
  assert.equal(route.identities.current(check),false);
  assert.equal(identityHold(store,peer),undefined);
  assert.deepEqual(codex.connected,[]);
  store.deactivate(id,'另一个活动端点');
  assert.deepEqual(identityHold(store,peer),hold);
  await route.checkCodexIdentities();
  assert.deepEqual(codex.connected,[endpoint.address]);
  assert.equal(identityHold(store,peer),undefined);
});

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
  await assert.rejects((broker as any).identityFailure(store.peer(id),source,new BridgeError('codex_identity_conflict','原身份')));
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
