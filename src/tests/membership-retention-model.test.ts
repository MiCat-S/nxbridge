import {claimDirectWindow} from './support/takeover-direct.js';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import path from 'node:path';
import test from 'node:test';
import {Takeovers} from '../broker/recovery/takeover.js';
import {agyStatusKey,hasAgyReceipt,restoreAgyReceipt,stageAgyReceipt} from '../broker/rooms/agy-receipt.js';
import {claimRoomBatch,observeRoomBatch} from '../broker/rooms/batch-receipt.js';
import {detachedFormationLaunch,finishDetachedFormationLaunch,formationActivation,reserveFormationActivation,
  updateFormationActivation} from '../broker/rooms/formation-activation.js';
import {Store} from '../storage/store.js';
import {modelTraces} from './support/model-traces.js';
import {registration} from './support/registration.js';
import {historicalMembership} from './support/takeover-membership.js';
import {temporaryDirectory} from './support/temporary.js';

interface History {
  phase:string;aged:boolean;late:boolean;delivery:boolean;question:boolean;takeover:boolean;
  restore:boolean;receipt:boolean;launch:boolean;ordinary:boolean;
}

for(const [name,frames] of modelTraces<History>('membershipRetention'))test('成员资格保留轨迹 '+name,async t=>{
  t.mock.timers.enable({apis:['Date'],now:100_000});
  const tmp=temporaryDirectory(),file=path.join(tmp.directory,'history.db');
  let store=new Store(file);
  t.after(async()=>{store.close();await tmp.cleanup();});
  const pair=frames.some(frame=>frame.event==='restore'),creation=frames.some(frame=>frame.event==='launch');
  const source=store.register(registration('claude','origin'));
  const peer=creation?store.placeholder('agy',tmp.directory):
    store.updatePeer(store.register(registration(pair?'codex':'agy','recipient')).id,{owner:'nxbridge'});
  const room=pair?store.rooms.room(store.pair(source.id,peer.id).id)!:store.rooms.create([source.id,peer.id]);
  const member=store.rooms.membership(room.id,peer.id)!,generation=randomUUID();
  const scope={roomId:room.id,memberId:peer.id,membershipId:member.id};
  const target={membershipId:member.id,sessionId:peer.sessionId!,epoch:generation,transport:'agy' as const,agyKind:'midturn' as const};
  const token={id:randomUUID(),anchor:''},request=randomUUID();
  const copy=()=>store.rooms.delivery({messageId:token.anchor,membershipId:member.id});
  const policy={historyMaxAgeMs:1000,maxMessages:10,maxQuestions:10};
  let processState:'unknown'|'dead'='unknown',restoreId:string|undefined,late=false;
  const takeovers=()=>new Takeovers(store,async identities=>identities.map(()=>processState),undefined,undefined,()=>false);
  const finishLaunch=()=>finishDetachedFormationLaunch(store,peer.id,detachedFormationLaunch(store,peer.id)!);
  const settleReceipt=()=>restoreAgyReceipt(store,{restoreReceipt:receipt=>{
    assert.equal(receipt.generation,generation);assert.equal(receipt.membershipId,member.id);
  }},scope);

  for(const {event,state} of frames){
    const why=name+' / '+event;
    switch(event){
      case 'init':break;
      case 'delivery':case 'ordinary':{
        const first=store.rooms.accept({roomId:room.id,expectedRevision:room.revision,senderId:source.id,body:'原文',
          callId:'send',addressees:[{peerId:peer.id,replyRequired:false}]}).deliveries[0]!;
        token.anchor=first.messageId;
        claimRoomBatch(store,target,[first],token);
        assert.ok(store.rooms.transition(first,event==='ordinary'?'unknown':'runtimeQueued',{expected:copy()}));
        break;
      }
      case 'question':
        store.saveQuestion({id:request,pairId:room.id,from:source.id,to:peer.id,format:source.host,actorKey:'question',
          original:[],items:[],createdAt:Date.now(),expiresAt:Date.now()+100,status:'pending',messageId:token.anchor});
        break;
      case 'answer':store.saveQuestion({...store.question(request),status:'answered'});break;
      case 'lateQueue':assert.ok(store.rooms.transition(copy()!,'runtimeQueued',{expected:copy()}));break;
      case 'wrongIdentity':{
        const next=store.cooperationFor(peer.id)!.membershipId!;
        assert.notEqual(next,member.id);
        assert.equal(observeRoomBatch(store,{...target,membershipId:next},token,[token.anchor],'另一资格'),false);
        break;
      }
      case 'lateProof':case 'settle':{
        const previous=copy();
        const reported=observeRoomBatch(store,target,token,[token.anchor],'原生整批证明');
        if(store.cooperationFor(peer.id)?.membershipId!==member.id)assert.equal(reported,false);
        if(event==='lateProof'&&previous?.state==='runtimeQueued'&&copy()?.state==='contextObserved')late=true;
        break;
      }
      case 'restore':restoreId=store.pairFor(peer.id)!.id;break;
      case 'takeover':{
        const lease=takeovers().begin(peer);
        claimDirectWindow(store,takeovers(),lease,{pid:31001,procStart:'initial'});
        break;
      }
      case 'missingFile':case 'exit':{
        processState=event==='exit'?'dead':'unknown';
        const leases=takeovers();
        assert.equal(await leases.returned(peer.id,leases.get(peer.id)!.id),event==='exit');
        break;
      }
      case 'launch':{
        reserveFormationActivation(store,{planId:randomUUID(),roomId:room.id,peer,member,kind:'new',
          origin:{host:source.host,sessionId:source.sessionId!,memberId:source.id,callId:'form'}});
        assert.ok(updateFormationActivation(store,peer.id,formationActivation(store,peer.id)!,'submitted',undefined,generation));
        break;
      }
      case 'receipt':
        store.setSetting(agyStatusKey(peer.id),{...scope,openingGeneration:generation});
        stageAgyReceipt(store,{...scope,generation,sessionId:'received',process:{pid:31002,startedAt:'opening'}});
        break;
      case 'rollback':
        assert.throws(()=>store.transaction(()=>{
          finishLaunch();settleReceipt();store.maintain(policy);
          throw Error('回滚原生核对');
        }),/回滚原生核对/);
        break;
      case 'launchEnd':finishLaunch();break;
      case 'reconcile':assert.equal(settleReceipt(),'received');break;
      case 'depart':
        if(restoreId)store.unpair(restoreId);
        else{
          const current=store.rooms.room(room.id)!;
          if(current.kind==='pair')store.rooms.adoptPair(current.id,current.revision);
          store.rooms.leave(room.id,peer.id);
        }
        break;
      case 'newMembership':
        if(restoreId)historicalMembership(store,peer.id,()=>store.rooms.create([peer.id]));
        else store.rooms.join(room.id,peer.id);
        break;
      case 'free':store.rooms.archive(store.cooperationFor(peer.id)!.id);break;
      case 'restorePair':
        if(restoreId&&!store.cooperationFor(peer.id)){
          assert.equal(historicalMembership(store,peer.id,()=>store.restorePair(restoreId!)).id,room.id);
          assert.equal(store.cooperationFor(peer.id)?.membershipId,member.id);restoreId=undefined;
        }else assert.throws(()=>store.restorePair(room.id),{code:restoreId?'pair_exists':'pair_restore_unavailable'});
        break;
      case 'age':t.mock.timers.tick(policy.historyMaxAgeMs+1);break;
      case 'collect':store.maintain(policy);break;
      case 'restart':store.close();store=new Store(file);break;
      default:assert.fail(event);
    }
    const old=store.rooms.members(room.id,true).find(row=>row.id===member.id),current=store.cooperationFor(peer.id);
    const original=store.rooms.room(room.id),delivery=copy(),status=delivery?.state;
    const phase=!old?'removed':current?.membershipId===member.id?'live':original?.archived&&current?'occupied':'left';
    const last=Math.max(old?.leftAt??0,original?.archivedAt??0,delivery?.updatedAt??0,
      store.setting<number>('membershipSettled:'+member.id)??0);
    const actual:History={phase,aged:phase==='removed'||phase!=='live'&&Date.now()-last>policy.historyMaxAgeMs,
      delivery:status==='runtimeQueued'||status==='held',ordinary:status==='unknown',late,
      question:store.questions().some(q=>q.id===request&&q.status==='pending'),
      takeover:takeovers().get(peer.id)?.membershipId===member.id,
      restore:!!restoreId&&!!store.pairById(restoreId),receipt:hasAgyReceipt(store,scope),
      launch:(formationActivation(store,peer.id)??detachedFormationLaunch(store,peer.id))?.state==='submitted'};
    assert.deepEqual(actual,state,why);
    if(phase==='removed')assert.equal(delivery,undefined,why);
    if(current&&current.membershipId!==member.id)assert.equal(store.rooms.deliveryFor(token.anchor,peer.id),undefined,why);
  }
});
