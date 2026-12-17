import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import path from 'node:path';
import test from 'node:test';
import {Store} from '../storage/store.js';
import {reconcileRuntimeIncident} from '../storage/effect-scope.js';
import {RuntimeIncidents} from '../broker/health/runtime-incidents.js';
import type {BrokerHealthCoordinator} from '../broker/health/coordinator.js';
import type {GroupHealthNotices} from '../broker/health/group-health-notices.js';
import {claimRoomBatch,observeBatchClaims} from '../broker/rooms/batch-receipt.js';
import {RoomRuntime} from '../broker/rooms/runtime.js';
import {DeliveryError} from '../shared/errors.js';
import {fixture} from './support/broker-fixture.js';
import {registration} from './support/registration.js';
import {modelTraces} from './support/model-traces.js';

interface View {
  now:number;stored:boolean;id:number;phase:string;code:string;since:number;lastFailureAt:number;
  attempts:number;retryAt:number;group:string;contact:number;
}
for(const [name,frames] of modelTraces<View>('runtimeIncidents'))test('收件线路故障与 Quint 逐步对照 '+name,t=>{
  t.mock.timers.enable({apis:['Date'],now:10000000});
  const {store,broker,c,x,claude}=fixture(t,{},undefined,false,'disk');
  const [peer,sender]=name==='codexPath'?[x,c] as const:[c,x] as const;
  const third=store.register(registration('codex','third')),id=peer.id,key='runtimeIncident:'+id;
  const health=(broker as unknown as {runtimeHealth:BrokerHealthCoordinator}).runtimeHealth;
  const notices=(health as unknown as {groupNotices:GroupHealthNotices}).groupNotices;
  let group='';
  t.mock.method(notices,'refresh',(input:Parameters<GroupHealthNotices['refresh']>[0])=>{
    if(input.subject.id===id)group=input.incident?.code??'';
  });
  const runtime=new RoomRuntime(store,claude,{incidents:broker.incidents,allowed:()=>true,recover:async()=>{},
    body:m=>m.body,codexDirectCapable:()=>false,codexTransport:()=>{throw Error('回放无需连接宿主');},wakeCodex:async()=>false,wake:()=>{}});
  let ledger=broker.incidents;
  let active:ReturnType<RuntimeIncidents['beginProbe']>,older:typeof active;
  const begin=()=>{
    const ep=store.endpoint(id);
    older=active;active=ledger.beginProbe(peer,ep,ledger.scope(peer,ep));
  };
  const ids:string[]=[];
  const actual=():View=>{
    const saved=store.setting<{id:string}>(key);
    if(saved&&!ids.includes(saved.id))ids.push(saved.id);
    const row=store.withObservation(()=>ledger.current(store.peer(id),store.endpoint(id)));
    group='';
    const member=store.cooperationFor(id);
    if(member?.kind==='room')health.recheckRoomHealthNotices(member.id,sender,new Set([id]));
    return{now:Date.now(),stored:!!saved,id:row?ids.indexOf(row.id)+1:0,phase:row?.state??'closed',
      code:row?.code??'',since:row?.since??-1,lastFailureAt:row?.lastFailureAt??-1,attempts:row?.attempts??0,
      retryAt:row?.retryAt??-1,group,contact:store.setting<number>('functionalDelivery:'+id)??-1};
  };
  const accept=()=>{
    const pair=store.pairFor(id);
    if(pair)return store.accept(pair,sender,'原文',randomUUID()).id;
    const roomId=store.cooperationFor(id)!.id;
    return store.rooms.accept({roomId,expectedRevision:store.rooms.room(roomId)!.revision,senderId:sender.id,body:'原文',
      callId:randomUUID(),addressees:[{peerId:id,replyRequired:false}]}).message.id;
  };
  let original=store.endpoint(id)!,roomId='',other='',settle:(state:'contextObserved'|'runtimeQueued')=>void;
  for(const {event,state} of frames){
    const ep=store.endpoint(id),member=store.cooperationFor(id);
    switch(event){
      case'initPair':roomId=store.pair(c.id,x.id).id;break;
      case'initRoom':roomId=store.rooms.create([c.id,x.id,third.id]).id;break;
      case'ms':case'before':case'stable':case'clockBack':
        t.mock.timers.setTime(Date.now()+({ms:1,before:29999,stable:30000,clockBack:-600000})[event]);break;
      case'legacy':case'legacyClosed':
        store.setSetting(key,{id:randomUUID(),peerId:id,closed:event==='legacyClosed',state:'observing',code:'timeout',
          attempts:1,lastFailureAt:Date.now(),since:Date.now(),scope:event==='legacy'?JSON.stringify([peer.sessionId,ep!.epoch]):ledger.scope(peer,ep)});break;
      case'probe':begin();break;
      case'inboxGone':case'socketGone':
        ledger.finishProbe(peer,active,event==='inboxGone'?'claude_inbox_missing':'codex_socket_target_missing');break;
      case'reachable':case'unverified':case'threadOnly':ledger.finishProbe(peer,active,undefined,event==='reachable');break;
      case'oldReachable':ledger.finishProbe(peer,older,undefined,true);break;
      case'oldMissing':ledger.finishProbe(peer,older,'claude_inbox_missing');break;
      case'patrol':case'repair':
        store.transaction(()=>reconcileRuntimeIncident(store,id));
        if(event==='patrol'&&ep&&ledger.canProbe(peer,ep))begin();
        break;
      case'restart':case'handoff':{

        const reopened=new Store(path.join(broker.home,'nxbridge.db'));
        reopened.close();ledger=new RuntimeIncidents(store);break;
      }
      case'timeout':case'authentication_failed':case'reply_socket_conflict':{
        const error=new DeliveryError(event,'回放故障',false);
        if(member?.kind==='room')runtime['failed'](peer,error,member.membershipId!,ep);
        else ledger.failed(peer,ep,error);
        break;
      }
      case'enqueue':other=accept();break;
      case'drain':store.transition(other,'expired');break;
      case'autoClaim':case'claim':{
        if(event==='autoClaim'){
          if(member?.kind==='room')assert.ok((runtime['retryStatus'](peer,member.membershipId!,ep)?.nextAt??0)<=Date.now());
          else assert.ok(ledger.canAttempt(peer,ep));
        }
        const message=accept();
        if(member?.kind==='room'){
          const membershipId=member.membershipId!;
          const claims=claimRoomBatch(store,{membershipId,sessionId:peer.sessionId!,epoch:ep!.epoch,bindingEpoch:ep!.bindingEpoch,
            transport:'claude'},[store.rooms.deliveryFor(message,id)!],{id:randomUUID(),anchor:message});
          settle=phase=>store.transaction(()=>observeBatchClaims(store,membershipId,claims,phase,'原生回执'));
        }else{
          const claim=store.claimPair(message,0,ep);assert.ok(claim);
          settle=phase=>store.settlePairAttempt(message,claim,phase,'原生回执');
        }
        break;
      }
      case'rollback':assert.throws(()=>store.transaction(()=>{settle('runtimeQueued');throw Error('撤销');}),/撤销/);break;
      case'queued':case'observed':settle!(event==='queued'?'runtimeQueued':'contextObserved');break;
      case'pauseSender':store.rooms.setPaused(roomId,true);break;
      case'rotateSender':store.saveEndpoint({...store.endpoint(sender.id)!,runtimeId:'新进程'});break;
      case'unrelated':case'rejoinSender':{
        const who=event==='unrelated'?third.id:sender.id;
        store.rooms.leave(roomId,who);store.rooms.join(roomId,who);break;
      }
      case'promote':store.rooms.adoptPair(roomId,store.rooms.room(roomId)!.revision);break;
      case'leave':store.rooms.leave(roomId,id);break;
      case'rejoin':store.rooms.join(roomId,id);break;
      case'inactive':original=ep!;store.deactivate(id);break;
      case'reactivate':store.saveEndpoint(original);break;
      case'address':store.saveEndpoint({...ep!,address:'新地址'});break;
      case'endpoint':store.deactivate(id);store.saveEndpoint({...original,epoch:'新端点'});break;
      case'binding':store.saveEndpoint({...ep!,bindingEpoch:'新绑定'});break;
      case'current':case'withObservation':case'status':case'doctor':case'handshake':{
        const before=store.rawSetting(key);
        store.withObservation(()=>{health.incidentViews([id]);ledger.current(peer,ep);});
        assert.equal(store.rawSetting(key),before);break;
      }
      default:assert.fail(event);
    }
    assert.deepEqual(actual(),state,event);
  }
});
