import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import test from 'node:test';
import {deliveryHealthKey,type RuntimeNotice} from '../broker/health/contracts.js';
import {RoomWakeAdmission,type RoomWakeGrant} from '../broker/rooms/wake-admission.js';
import {isRetryPickup} from '../broker/rooms/retry.js';
import {fixture} from './support/broker-fixture.js';
import {modelTraces} from './support/model-traces.js';
import {registration} from './support/registration.js';

type Frame={copy:{transport:string;gate:string;pair:boolean;paused:boolean;disabled:boolean;notice:string};wake:string};
for(const [name,trace] of modelTraces<Frame>('roomRetry'))test('房间人工重试逐帧回放 Quint '+name,async t=>{
  const {broker,store,c,x}=fixture(t),ledger=store.rooms,health=broker.deliveryHealth;
  broker.enableRooms();
  t.mock.method(broker,'pump',async()=>{});
  const first=trace[0]!.state.copy,topic=randomUUID();
  const room=first.pair?store.pair(c.id,x.id):ledger.create([c.id,x.id]);
  const message=first.pair?store.accept(store.pairFor(c.id)!,c,'原文','initial'):
    ledger.accept({roomId:room.id,expectedRevision:ledger.room(room.id)!.revision,senderId:c.id,body:'原文',
      callId:'initial',addressees:[{peerId:x.id,replyRequired:false}],topic:{id:topic}}).message;
  const copy=ledger.deliveryFor(message.id,x.id)!;
  if(first.pair){
    assert.ok(store.claim(message.id));
    store.transition(message.id,'unknown');
  }else{
    assert.ok(ledger.claim(copy,store.endpoint(x.id)!.epoch));
    assert.ok(ledger.transition(copy,first.transport==='refused'?'refused':'unknown'));
  }
  const peer=()=>store.peer(x.id);
  const record=()=>store.setting<{notices:RuntimeNotice[]}>(deliveryHealthKey(room.id,x.id))?.notices.find(isRetryPickup);
  const offered=()=>broker['roomNotices'](peer()).find(n=>n.componentIds?.includes(record()?.id??''));
  const actor=()=>({host:'codex',sessionId:x.sessionId,memberId:x.id,callId:randomUUID()});
  let admission=new RoomWakeAdmission(store),claim:RuntimeNotice|undefined,grant:RoomWakeGrant|undefined;
  let direct=false;
  for(const {event,state} of trace){
    const before=ledger.delivery(copy)!;
    switch(event){
      case 'init':break;
      case 'manual':{
        const result=await broker.dispatch('retry',{message_id:message.id}) as {recipients:{member_id:string}[]};
        assert.deepEqual(result.recipients.map(r=>r.member_id),[x.id]);
        assert.deepEqual(ledger.delivery(copy),before);
        break;
      }
      case 'pause':case 'resume':ledger.setPaused(room.id,event==='pause');break;
      case 'disable':case 'enable':store.updatePeer(x.id,{enabled:event==='enable'});break;
      case 'promote':ledger.join(room.id,store.register(registration('codex','later')).id);break;
      case 'late':ledger.transition(copy,'contextObserved',{historyOnly:true});break;
      case 'lateQueued':ledger.transition(copy,'runtimeQueued');break;
      case 'lateHeld':ledger.transition(copy,'held');break;
      case 'lateRefused':ledger.transition(copy,'refused');break;
      case 'read':{
        const read=broker.dispatch('messages.read',{actor:actor(),message_ids:[message.id]});
        if(peer().enabled===false)assert.equal((await read as {code:string}).code,'member_disabled');
        else await read;
        break;
      }
      case 'closed':{

        ledger.topics.apply(room.id,{id:topic,expectedRevision:ledger.topic(topic)!.revision,close:true},Date.now());
        ledger.topics.apply(room.id,{id:topic,expectedRevision:ledger.topic(topic)!.revision,reopen:true},Date.now());
        break;
      }
      case 'reserve':{
        const next=broker['prepareRoomNotice'](peer(),record()?.id??'absent',true);
        if(next)claim=next;
        break;
      }
      case 'unsent':case 'uncertain':case 'submitted':case 'injected':{
        assert.ok(claim);
        health.acknowledge(room.id,x.id,claim.id,event==='unsent'?'pending':event==='uncertain'?'unknown':'submitted',
          undefined,claim.attemptId);
        if(event==='injected')direct=true;
        break;
      }
      case 'pointer':{
        const signal=offered();
        if(signal){
          const presented=admission.present(peer(),signal);
          if(presented.wake)grant=admission.admit(peer(),[],[presented]);
          assert.equal(admission.present(peer(),signal,true).wake,true);
        }
        break;
      }
      case 'continue':{
        assert.ok(claim);
        if(direct)grant=admission.reservePickup(peer(),[claim.id],new Map([[claim.id,claim.attemptId]]));
        break;
      }
      case 'signalUnsent':case 'signalUnknown':{
        assert.ok(grant);
        if(event==='signalUnsent')grant.unsent!();else grant.sent!();
        grant=undefined;break;
      }
      case 'restart':{
        health.restartNotices(room.id,x.id);
        admission=new RoomWakeAdmission(store);
        grant=undefined;break;
      }
      default:assert.fail(event);
    }
    const note=offered(),saved=record(),original=ledger.delivery(copy)!;
    const wake:string=saved?.retryWake?grant?direct?'continuing':'signalling':'spent':direct?'direct':'free';
    const phase=saved?.submissionOpen?'reserved':saved?.state??'none';
    assert.equal(phase,state.copy.notice,event);
    assert.equal(wake,state.wake,event);
    assert.equal(original.state,state.copy.transport,event);
    assert.equal(original.attempts,1,event);
    assert.equal(ledger.room(room.id)!.kind==='pair',state.copy.pair,event);
    assert.equal(ledger.room(room.id)!.paused,state.copy.paused,event);
    assert.equal(peer().enabled===false,state.copy.disabled,event);
    assert.equal(!!note,phase==='pending'&&!state.copy.disabled&&!state.copy.paused,event);
  }
});
