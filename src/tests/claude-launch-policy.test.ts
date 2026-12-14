import assert from 'node:assert/strict';
import test,{type TestContext} from 'node:test';
import {randomUUID} from 'node:crypto';
import {setImmediate as turn} from 'node:timers/promises';
import {Broker} from '../broker/coordinator.js';
import {projectStatus} from '../broker/health/status-projection.js';
import {claudeLaunchProof,type OwnedClaudePolicy} from '../broker/lifecycle/claude-launch-policy.js';
import {PartnerProfiles} from '../broker/profiles/partner-profile.js';
import {RoomFormationHosts} from '../broker/rooms/formation-hosts.js';
import {formationActivation,recordFormationFailure,type FormationActivation} from '../broker/rooms/formation-activation.js';
import {RoomRuntime} from '../broker/rooms/runtime.js';
import {formationActivationKey} from '../storage/settings.js';
import {BridgeError} from '../shared/errors.js';
import type {RoomDelivery} from '../shared/room-model.js';
import type {Peer,RegisterInput} from '../types.js';
import {fixture,lifecycle} from './support/broker-fixture.js';
import {registration} from './support/registration.js';
import {modelTraces} from './support/model-traces.js';

type Frame={phase:string;proof:string;age:number;gate:string;rearmed:boolean};
function setup(t:TestContext){
  const f=fixture(t,{partnerProfiles:{claude:{source:'host'},codex:{source:'host'},agy:{source:'host'}}});
  const {store,broker,x,c}=f,home=broker.home,config=broker.config;
  let life=lifecycle(broker),now=Date.now(),clock=0;
  t.mock.method(Date,'now',()=>now);
  const profiles=new PartnerProfiles(store,home,config);
  const hosts=new RoomFormationHosts({store,config,home,profiles,agy:{previousProcessState:async()=> 'dead' as const},
    prepareMember:peer=>life.prepareRoomMember(peer),launchHeld:(peer,entry)=>life.roomLaunchHeld(peer,entry),
    activateAgy:()=>{},wake:()=>{}});
  const room=store.rooms.create([x.id,c.id]);
  const member=store.rooms.membership(room.id,c.id)!;
  const peer=()=>store.peer(c.id),endpoint=()=>store.endpoint(c.id)!,entry=()=>formationActivation(store,c.id);
  const key='ownedClaudePolicy:'+c.id,policy=()=>store.setting<OwnedClaudePolicy>(key)!;
  const reservation=()=>({planId:'plan',roomId:room.id,kind:'new',state:'submitted',membershipId:member.id,
    source:{peerId:x.id,membershipId:store.rooms.membership(room.id,x.id)!.id,sessionId:x.sessionId},
    permission:'prompting',sessionId:null} satisfies FormationActivation);
  const reset=async(fresh:boolean)=>{
    store.updatePeer(c.id,{owner:'nxbridge',launchFailure:undefined});
    store.setSetting(formationActivationKey(c.id),reservation());
    if(fresh)store.setSetting(key,{sessionId:c.sessionId,inboundAccept:true,reservation:randomUUID()});
    try{await life.verifyOwnedClaudeLaunch(c.id,false);assert.fail('缺少启动证据');}
    catch(error){
      assert.equal((error as BridgeError).code,'claude_policy_unverified');
      recordFormationFailure(store,peer(),entry()!,error,now+600_000);
    }
    return entry()!;
  };
  function incoming(proof:string):RegisterInput{
    const {epoch,pid,procStart,address,configHome}=endpoint(),binding=store.bindings.current(c.id)!;
    const observedAt=proof==='oldGrant'?clock-1:++clock;
    return registration('claude',c.sessionId!,{expectedBinding:{key:binding.key,epoch:binding.epoch},
      endpoint:{epoch,pid,procStart,address,configHome,mode:'claude-inbox',modRevision:'test',
        ...(proof==='permission'?{}:{nativeDecision:{bash:proof==='denied'?'deny':'allow',observedAt}}),
        ...(proof==='inbound'||proof==='permission'?{}:{nativeInbound:{policy:proof==='restricted'?'hold':'accept',observedAt}})}});
  }
  const poll=async()=>{hosts.poll();await hosts.drain();};
  return {...f,peer,room,entry,endpoint,reset,policy,key,hosts,poll,incoming,life:()=>life,
    move:(at:number)=>{now=at;},restart:()=>{

      const next=new Broker(store,config,broker.adapters,home);
      life=lifecycle(next);
      return next;
    }};
}

for(const [name,frames] of modelTraces<Frame>('claudeLaunchPolicy'))test('Claude 启动策略轨迹 '+name,async t=>{
  const f=setup(t),{store,c,peer,entry,endpoint,policy,life}=f,successors:Broker[]=[];
  const original=await f.reset(true);
  let identity=false,eligible=false,uncertain:RoomDelivery|undefined;
  try{
    for(const {event,state} of frames){
      if(event==='restart')successors.push(f.restart());
      if(event==='init'||event==='restart'){
        const checks=(successors.at(-1)??f.broker) as unknown as {hookIdentityChecks:{recent:()=>boolean}};
        t.mock.method(checks.hookIdentityChecks,'recent',()=>identity);
        t.mock.method(life(),'claudePolicyRestartEligible',()=>eligible&&!!life().claudeMissingPolicy(peer()));
      }
      if(event==='poll')await f.poll();
      else if(event==='deadline')f.move(entry()!.nextAt!);
      else if(event==='five'||event==='thirty'){
        const until=policy().failure!.at+state.age*60_000;
        while(entry()?.nextAt&&entry()!.nextAt!<=until){
          const at=entry()!.nextAt!;f.move(at);await f.poll();
          assert.ok(!entry()||entry()!.nextAt!>at,'正常复核必须向前推进');
        }
        f.move(until);
      }else if(event==='newGeneration'||event==='newReservation'){
        if(event==='newGeneration'){
          store.deactivate(c.id);
          const old=store.bindings.current(c.id)!;
          store.bindings.save({...old,active:false});
          const change=registration('claude',c.sessionId!);
          store.adopt(c.id,{...change,endpoint:{...change.endpoint,configHome:f.broker.home,procStart:'next',epoch:'next'}});
        }else store.saveEndpoint({...endpoint(),modRevision:undefined,nativeInbound:undefined,nativeDecision:undefined});
        await f.reset(event==='newReservation');
      }else if(['grant','persistGrant','oldGrant','permission','inbound','denied','restricted'].includes(event)){
        identity=false;
        const input=f.incoming(event);
        store.register(input);
        if(event!=='persistGrant')life().rearmClaudePolicy(peer(),undefined,input);
      }else if(event==='identity')identity=true;
      else if(event==='uncertain'){
        uncertain=store.rooms.accept({roomId:f.room.id,senderId:f.x.id,callId:'uncertain',body:'等待回执',
          expectedRevision:f.room.revision,addressees:[{peerId:c.id,replyRequired:false}]}).deliveries[0]!;
        assert.equal(store.rooms.claim(uncertain,endpoint().epoch),true);
        store.rooms.recoverRoomDeliveries();
        assert.equal(store.rooms.delivery(uncertain)?.state,'unknown');
      }else if(event==='safe'){
        if(uncertain){store.rooms.transition(uncertain,'contextObserved');uncertain=undefined;}
        eligible=state.gate==='open';
      }
      else if(event==='delayedFailure')recordFormationFailure(store,peer(),original,
        new BridgeError('claude_policy_unverified','迟到的回调'),Date.now()+600_000);
      else if(event==='leave')store.rooms.leave(f.room.id,c.id,f.room.revision);
      else if(['off','paused','otherHold','takeover','resume'].includes(event)){
        store.updatePeer(c.id,{enabled:event!=='off',state:event==='paused'?'paused':'ready'});
        store.setSetting('takeover:'+c.id,event==='takeover'?{id:'test'}:null);
        store.setSetting('managedSessionConflict:'+c.id,event==='otherHold'?{id:'test'}:null);
      }else if(['oldSession','oldLease','oldPid','oldReservation'].includes(event)){
        const input=f.incoming('grant');
        if(event==='oldSession')input.sessionId='other';
        if(event==='oldLease')input.expectedBinding!.epoch='stale';
        if(event==='oldPid')input.endpoint.procStart='stale';
        const activation=entry()!;
        if(event==='oldReservation')activation.policyReservation='stale';
        assert.equal(life().rearmClaudePolicy(peer(),activation,input),false);
      }
      const current=entry(),expected=policy(),ep=endpoint();
      const phase=!store.cooperationFor(c.id)?'gone':expected.verified?'ready':
        (current?.nextAt??0)>Date.now()?'waiting':'due';
      assert.equal(phase,state.phase,event);
      assert.equal(identity?'identity':claudeLaunchProof(expected,ep),state.proof,event);
      assert.equal(expected.rearmed===JSON.stringify([expected.reservation,c.sessionId,ep.pid,ep.procStart]),state.rearmed,event);
      if(phase==='ready'){assert.equal(current,undefined);assert.equal(expected.failure,undefined);}
      else if(phase!=='gone'){
        const failure=life().ownedClaudeLaunchFailure(peer())!;
        const minutes=(Date.now()-failure.at)/60_000;
        assert.equal(minutes>=30?30:minutes>=5?5:0,state.age,event);
        if(state.gate==='open'){
          const row=projectStatus({members:[{member_id:c.id,host:'claude',name:'成员',address:'claude',enabled:true,
            state:peer().state,launchFailure:failure}]}).problems[0]!;
          const denied=['denied','restricted'].includes(state.proof);
          const offer:boolean=eligible&&state.age===30&&!denied&&state.proof!=='identity'&&state.proof!=='grant';
          assert.equal(row.owner,denied?'user':offer?'ai':'auto',event);
          assert.equal(!!row.quiet,!denied&&state.age<5,event);
          if(state.proof==='identity')assert.equal(failure.claude?.missing,'identity');
          if(state.age===30&&!denied&&state.proof!=='grant')assert.equal(failure.claude?.recovery==='eligible',offer);
          if(event==='uncertain')assert.equal(failure.claude?.recovery,'unsettled');
          if(offer)assert.match(row.zh,/后台成员「成员」.*30 多分钟.*原会话.*一次/);
        }
      }
      assert.equal(f.claude.woken.length+f.claude.created.length+f.claude.released.length,0,event);
    }
  }finally{for(const next of successors)await next.stop();}
});

test('仅原生 inbox 的后台多次等待后保留登记，30 分钟不自动重启',async t=>{
  const f=setup(t),{store,hosts}=f;
  const target=store.placeholder('claude',f.x.cwd),member=store.rooms.join(f.room.id,target.id,f.room.revision);
  hosts.reserve({planId:'second',roomId:f.room.id,peer:target,member,origin:{host:'codex',sessionId:f.x.sessionId!,memberId:f.x.id,callId:'second'},kind:'new'});
  f.claude.discover=async sessionId=>{
    const input=registration('claude',sessionId);
    return {...input,endpoint:{...input.endpoint,procStart:'native-only',configHome:f.broker.home}};
  };
  const life=f.life(),verify=life.verifyOwnedClaudeLaunch.bind(life);

  t.mock.method(life,'verifyOwnedClaudeLaunch',(id:string)=>verify(id,false));
  await f.poll();
  const current=()=>store.peer(target.id);
  assert.equal(current().launchFailure?.claude?.missing,'mod');
  const at=current().launchFailure!.at;
  for(const minutes of [1,5,15,25,30]){
    f.move(at+minutes*60_000);await f.poll();
    assert.equal(current().state,'ready');
    assert.equal(life.ownedClaudeLaunchFailure(current())?.at,at);
    assert.equal(!!life.claudeMissingPolicy(current()),minutes===30);
  }
  assert.equal(f.claude.created.length,1);assert.deepEqual(f.claude.woken,[]);assert.deepEqual(f.claude.released,[]);
});

test('同进程换租约不沿用未通过核验的授权，也不重置等待时间或受控重启记录',async t=>{
  const f=setup(t),{store,c,life,peer,policy,key}=f;
  await f.reset(true);
  const started=policy().failure!.at,old=store.bindings.current(c.id)!;
  const grant=f.incoming('grant');
  store.register(grant);
  const idleRestart={attemptId:randomUUID(),incidentId:randomUUID(),evidenceRevision:'once'};
  store.setSetting(key,{...policy(),idleRestart});
  f.move(started+30*60_000);
  store.bindings.save({...old,active:false});
  const empty=registration('claude',c.sessionId!);
  store.adopt(c.id,{...empty,endpoint:{...empty.endpoint,configHome:f.broker.home,modRevision:'new'}});
  assert.notEqual(store.bindings.current(c.id)!.epoch,old.epoch);
  assert.equal(f.endpoint().nativeDecision,undefined);assert.equal(f.endpoint().nativeInbound,undefined);
  await assert.rejects(life().verifyOwnedClaudeLaunch(c.id,false),{code:'claude_policy_unverified'});
  assert.equal(policy().failure?.at,started);
  assert.equal(life().claudeMissingPolicy(peer()),undefined);
  assert.deepEqual(policy().idleRestart,idleRestart);
  assert.throws(()=>store.register(grant),{code:'stale_context'});
  store.register(f.incoming('grant'));
  await life().verifyOwnedClaudeLaunch(c.id,false);
  assert.deepEqual(policy().idleRestart,idleRestart);
});

test('原生设置按各自的观察时间合并，旧心跳和读失败不能解除新拒绝',async t=>{
  const f=setup(t),{store,c,life,peer}=f;
  await f.reset(true);
  const report=(mode:string,modeObservedAt:number,observedAt:number)=>{
    const input=f.incoming('grant');
    input.endpoint.nativePermission={permission:mode==='bypassPermissions'?'bypass':'prompting',mode,modeObservedAt,observedAt};
    store.register(input);
  };
  report('default',5,5);report('bypassPermissions',4,7);report('unknown',6,8);
  assert.equal(f.endpoint().nativePermission?.mode,'default');
  await assert.rejects(life().verifyOwnedClaudeLaunch(c.id,false),{code:'claude_bypass_disabled'});
  report('bypassPermissions',10,10);
  assert.equal(life().rearmClaudePolicy(peer()),true);
  await f.poll();assert.equal(f.policy().verified,true);
});

test('正在等待的旧核验不采纳后继租约的授权',async t=>{
  const f=setup(t),{store,c,life}=f;
  await f.reset(true);
  const waiting=life().verifyOwnedClaudeLaunch(c.id),old=store.bindings.current(c.id)!;
  const input=f.incoming('grant');
  delete input.expectedBinding;
  store.bindings.save({...old,active:false});
  store.adopt(c.id,input);
  await assert.rejects(waiting,{code:'session_changed'});
  assert.equal(f.policy().verified,false);
  await life().verifyOwnedClaudeLaunch(c.id,false);
  assert.equal(f.policy().verified,true);
});

test('房间名册使用持久化的核验起点，缺少的两项设置和明确拒绝各有对应说明',async t=>{
  const f=setup(t),{store,c,room,broker}=f;
  await f.reset(true);
  const members=broker.enableRooms();
  const view=()=>{
    const row=members.memberViews(room.id).find(value=>value.member_id===c.id)!;
    const {member_id,name,address,host,state,enabled,launch_failure}=row;
    const status=projectStatus({members:[{member_id,name,address,host,state,enabled,launch_failure}]});
    return {row,status};
  };
  const at=f.policy().failure!.at;
  store.updatePeer(c.id,{launchFailure:undefined});
  f.move(at+299_999);
  assert.equal(view().row.launch_failure?.claude?.missing,'mod');
  assert.equal(view().status.status_bar.info,undefined);
  store.register(f.incoming('permission'));
  f.move(at+300_000);
  assert.match(view().status.status_bar.info!,/免确认的权限设置、接收其他会话消息的设置/);
  store.register(f.incoming('denied'));
  assert.match(view().status.status_bar.user!,/拒绝了命令执行.*管理员/);
  store.register(f.incoming('restricted'));
  assert.match(view().status.status_bar.user!,/crossSessionInbound=hold/);
  assert.equal(view().row.launch_failure?.at,at);
});

test('仅当前预约和租约能提前核验，原消息和同房其他收件人各投递一次',async t=>{
  const f=setup(t),{store,peer,room,life,c}=f;
  await f.reset(true);
  const other=store.register(registration('claude','other',{endpoint:{mode:'claude-inbox',address:'other',epoch:'other',pid:process.pid,procStart:'other'}}));
  store.rooms.join(room.id,other.id,room.revision);
  const send=(recipient:Peer)=>store.rooms.accept({roomId:room.id,senderId:f.x.id,callId:recipient.id,body:'原任务',
    expectedRevision:store.rooms.room(room.id)!.revision,addressees:[{peerId:recipient.id,replyRequired:false}]}).deliveries.find(copy=>copy.peerId===recipient.id)!;
  const target=send(c),sibling=send(other);
  const runtime=new RoomRuntime(store,f.claude,{allowed:member=>life().ownedClaudeLaunchReady(member),
    recover:member=>life().prepareRoomMember(member),launchHeld:member=>life().roomLaunchHeld(member),
    body:message=>message.body,wake:()=>{},codexDirectCapable:()=>false,codexTransport:()=>{throw Error('非 Codex');},wakeCodex:async()=>false});
  const deliver=async()=>{
    runtime.poll();
    while(!runtime.handoffReady())await turn();
  };
  await deliver();
  assert.equal(store.rooms.delivery(sibling)?.attempts,1);assert.equal(store.rooms.delivery(target)?.attempts,0);
  const valid=f.incoming('grant');
  store.register(valid);
  const stale=[{...valid,sessionId:'stale'},{...valid,expectedBinding:{key:'old',epoch:'old'}},
    ...['epoch','procStart'].map(field=>({...valid,endpoint:{...valid.endpoint,[field]:'stale'}}))];
  for(const input of stale)assert.equal(life().rearmClaudePolicy(peer(),undefined,input),false);
  assert.equal(life().rearmClaudePolicy(peer(),{...f.entry()!,policyReservation:'old'},valid),false);
  assert.equal(life().rearmClaudePolicy(peer(),{...f.entry()!,verificationCode:'profile_verification_failed'},valid),false);
  assert.equal(life().rearmClaudePolicy(peer(),{...f.entry()!,state:'blocked'},valid),false);
  assert.equal(life().rearmClaudePolicy(peer(),{...f.entry()!,launchPark:{code:'other',fingerprint:'other'}},valid),false);
  assert.ok(f.entry()!.nextAt!>Date.now());
  await f.broker.dispatch('register',valid);
  assert.equal(f.entry()?.nextAt,undefined);
  await f.poll();await deliver();await deliver();
  assert.equal(f.policy().verified,true);assert.equal(store.rooms.delivery(target)?.attempts,1);
  assert.equal(f.claude.delivered.length,2);assert.equal(f.claude.created.length+f.claude.woken.length,0);
  await runtime.stop();
});
