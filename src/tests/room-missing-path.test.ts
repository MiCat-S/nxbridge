import assert from 'node:assert/strict';
import test,{type TestContext} from 'node:test';
import {fixture} from './support/broker-fixture.js';
import {registration} from './support/registration.js';
import {modelTraces} from './support/model-traces.js';
import type {Peer} from '../types.js';
import type {RoomDelivery} from '../shared/room-model.js';
import type {BrokerHealthCoordinator} from '../broker/health/coordinator.js';
import type {ProviderPause} from '../broker/health/provider-pause.js';
import {roomNoticeScope,type RuntimeNotice} from '../broker/health/contracts.js';
import {managedRecoveryKey} from '../broker/recovery/managed-recovery.js';

function setup(t:TestContext,host:'claude'|'codex',owned=false){
  t.mock.timers.enable({apis:['Date'],now:10000000});
  const {store,broker,c,x,codex,claude}=fixture(t);
  const a=host==='claude'?x:c,b=store.register(registration('codex','author-b'));
  const observer=store.register(registration('codex','observer'));
  const subject=store.register(registration(host,'private-session',{name:'Target',state:'ready'}));
  for(const peer of [a,b,observer,subject])store.updatePeer(peer.id,{state:'ready',owner:peer===subject&&owned?'nxbridge':'user'});
  const room=store.rooms.create([a.id,b.id,subject.id,observer.id]).id,peer=()=>store.peer(subject.id);
  const endpoint=()=>store.endpoint(subject.id)!;
  const runtime=(broker as unknown as {runtimeHealth:BrokerHealthCoordinator}).runtimeHealth;
  const code=host==='claude'?'claude_inbox_missing':'codex_socket_target_missing',kind='room:health:'+subject.id+':delivery_'+code;
  const missing=()=>broker.incidents.failed(peer(),endpoint(),Object.assign(new Error('private-error'),{code}),[],'probe');
  const send=(from:Peer,callId:string,replyRequired=false)=>{
    const message=store.rooms.accept({roomId:room,expectedRevision:store.rooms.room(room)!.revision,senderId:from.id,
      callId,body:'private-body',addressees:[{peerId:subject.id,replyRequired}]}).message;
    return store.rooms.deliveryFor(message.id,subject.id)!;
  };
  const delivery=broker.deliveryHealth;
  const peek=(who:Peer)=>delivery.peek(room,who.id,false,n=>n.kind===kind)[0];
  const scope=(who:Peer)=>roomNoticeScope(room,store.rooms.membership(room,who.id)!.id,store.peer(who.id),
    store.endpoint(who.id)?.epoch,store.bindings.current(who.id)?.epoch);
  const connections=new Set<string>();
  Object.assign(codex,{subscriptionAddresses:()=>connections});
  const probe=t.mock.method(host==='claude'?claude:codex,'probe');
  const refresh=()=>runtime.recheckRoomHealthNotices(room,store.peer(a.id),new Set([subject.id]));
  return {a,b,subject,observer,room,store,broker,peer,endpoint,send,peek,scope,missing,connections,probe,delivery,refresh,runtime};
}

interface Frame {a:boolean;b:boolean;c:boolean}
for(const [scenario,steps] of modelTraces<Frame>('roomMissingPath')){
  const owned=['managed','blockers','origin'].includes(scenario);
  const hosts:('claude'|'codex')[]=scenario==='authors'?['claude','codex']:scenario==='credit'||scenario==='origin'?['claude']:['codex'];
  for(const host of hosts)test('房间收件路径失效逐帧对照 Quint '+host+' '+scenario,t=>{
    const {a,b,subject,observer,room,store,broker,peer,endpoint,send,peek,scope,missing,connections,probe,delivery,refresh}=setup(t,host,owned);
    const rows:Partial<Record<keyof Frame,RoomDelivery>>={};
    let claim:RuntimeNotice|undefined,pause:ProviderPause|undefined;
    t.mock.method(broker.providerPauses,'effective',(who:Peer)=>who.id===subject.id?pause:undefined);
    const recovery=()=>broker.managedRecovery.observe(peer(),store.cooperationFor(subject.id)!,endpoint());
    const block=(code:string)=>broker.managedRecovery.blocked(recovery(),Object.assign(new Error('private-error'),{code}));
    const managed=(who:Peer,tier:1|3|4,old=false)=>{
      const current=recovery();
      delivery.enqueue(room,who.id,{scope:scope(who),id:current.noticeId,source:'managed_recovery',kind:'room:managed_recovery:'+subject.id,
        incidentId:old?'earlier':current.id,subjectId:subject.id,tier,wake:tier===4,message:'恢复提醒',state:'pending'});
    };
    for(const [index,{event,state}] of steps.entries()){
      const where=scenario+' 第 '+index+' 帧 '+event;
      switch(event){
        case 'init':case 'refresh':break;
        case 'missing':missing();break;
        case 'recovering':case 'clear':broker.incidents.succeeded(peer(),endpoint());break;
        case 'live':connections.add(endpoint().address);break;
        case 'direct':connections.clear();break;
        case 'daemon':store.saveEndpoint({...endpoint(),daemon:{address:endpoint().address}});break;
        case 'changed':store.saveEndpoint({...endpoint(),address:'unix://private-next'});break;
        case 'addA':rows.a=send(a,event);break;
        case 'addC':rows.c=send(a,event);break;
        case 'addB':rows.b=send(b,event);break;
        case 'queueA':assert.ok(store.rooms.transition(rows.a!,'runtimeQueued'));break;
        case 'unknownCopy':case 'queuedCopy':case 'owing':
          assert.ok(store.rooms.transition(send(a,event,event==='owing'),event==='owing'?'contextObserved':event==='unknownCopy'?'unknown':'runtimeQueued'));break;
        case 'readA':case 'readB':store.rooms.transition(event==='readA'?rows.a!:rows.b!,'contextObserved');break;
        case 'leaveA':store.rooms.leave(room,a.id);store.rooms.join(room,a.id);break;
        case 'active':recovery();break;
        case 'open':pause=undefined;block('owner_unverified');break;
        case 'paused':pause={kind:'quota',observedAt:Date.now(),attempts:1,configFingerprint:'private'};break;
        case 'busy':block('session_busy');break;
        case 'settings':block('restart_profile_unverified');break;
        case 'status':managed(a,1);break;
        case 'otherIncident':managed(a,4,true);break;
        case 'queued':if(!broker.managedRecovery.get(subject.id))block('owner_unverified');managed(a,4);break;
        case 'queuedB':managed(b,3);break;
        case 'reported':{
          const id=recovery().noticeId;
          assert.ok(delivery.prepare(room,a.id,id,scope(a)));
          delivery.outcome(room,a.id,id,'submitted');
          delivery.enqueue(room,a.id,{id:'other',state:'pending',scope:scope(a),message:'另一项',tier:1});
          break;
        }
        case 'denied':delivery.outcome(room,a.id,recovery().noticeId,'denied');break;
        case 'newRecovery':store.setSetting(managedRecoveryKey(subject.id),{...recovery(),state:'closed'});block('owner_unverified');break;
        case 'claimA':claim=delivery.prepare(room,a.id,peek(a)!.id,scope(a));assert.ok(claim);break;
        case 'submitB':{
          const notice=delivery.prepare(room,b.id,peek(b)!.id,scope(b))!;
          delivery.outcome(room,b.id,notice.id,'submitted',undefined,notice.attemptId);break;
        }
        case 'uncertainA':case 'submittedA':case 'unsentA':
          delivery.outcome(room,a.id,claim!.id,event==='submittedA'?'submitted':event==='uncertainA'?'unknown':'pending',undefined,claim!.attemptId);break;
        default:assert.fail(where);
      }

      t.mock.timers.tick(601000);refresh();
      for(const who of [a,b,observer,subject]){
        const notice=peek(who),ids=(Object.keys(rows) as (keyof Frame)[])
          .filter(key=>state[key]&&(key==='b'?b:a)===who).map(key=>rows[key]!.messageId);
        assert.deepEqual(notice?JSON.parse(notice.factKey!):[],ids,where+' '+who.name);
        if(!notice)continue;
        assert.equal(notice.tier,3,where);assert.equal(notice.wake,false,where);
        assert.match(notice.message,/Target/);assert.doesNotMatch(notice.message,/private-|test-inbox|test-server|partner|Next check/);
        if(!owned)assert.match(notice.message,/idle.*original session.*original directory.*exact command.*own window/);
        for(const row of Object.values(rows))assert.equal(notice.message.includes(row.messageId),ids.includes(row.messageId),where);
      }
    }
    assert.equal(probe.mock.callCount(),0);
  });
}

test('原文按作者只列最后五件，保留其他状态提醒，提交前复核清除已解决的缺路径',t=>{
  const {a,b,store,broker,peer,endpoint,send,peek,missing,room,delivery,refresh,runtime}=setup(t,'claude');
  const ids=Array.from({length:7},(_,i)=>send(a,'消息'+i).messageId);
  const other=send(b,'其他作者'),unknown=send(a,'提交不明');
  store.rooms.transition(unknown,'unknown');missing();runtime.refreshRoomNotices();
  t.mock.timers.tick(610000);refresh();t.mock.timers.tick(610000);refresh();
  const notice=peek(a)!;
  assert.deepEqual(JSON.parse(notice.factKey!),ids);
  for(const [index,id] of ids.entries())assert.equal(notice.message.includes(id),index>=2);
  assert.equal(notice.message.includes(other.messageId),false);
  assert.equal(runtime.staleDeliveryFact(a)?.id,unknown.messageId);
  assert.equal(runtime.staleDeliveryFact(b),undefined);
  const all=delivery.peek(room,a.id)[0]!;
  assert.ok(all.message.includes(unknown.messageId));
  assert.equal(all.message.split(ids.at(-1)!).length,2);
  broker.incidents.succeeded(peer(),endpoint());refresh();
  assert.equal(delivery.prepare(room,a.id,notice.id,notice.scope),undefined);
  assert.equal(peek(b),undefined);
});
