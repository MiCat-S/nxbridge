import assert from 'node:assert/strict';
import test from 'node:test';
import {FaultBoundary} from '../broker/fault-boundary.js';
import type {RuntimeNotice} from '../broker/health/contracts.js';
import {fixture} from './support/broker-fixture.js';
import {modelTraces} from './support/model-traces.js';

type Frame={a:boolean;b:boolean;current:boolean;claimed:boolean};
for(const [name,trace] of modelTraces<Frame>('roomDegraded'))
test('协调器降级按房间成员被动附加 '+name,t=>{
  let now=Date.now();
  t.mock.method(Date,'now',()=>now);
  const {broker,store,x,c}=fixture(t);
  broker.enableRooms();
  const room=store.rooms.create([x.id,c.id]),delivery=broker.deliveryHealth;
  const a=store.updatePeer(x.id,{state:'ready'}),b=store.updatePeer(c.id,{state:'ready'});
  const one='record:private-id',two='wake_completion:private-id';
  const observe=(step:number)=>{
    now+=step;
    store.faults.ready(one);store.faults.ready(two);
  };
  let held:RuntimeNotice|undefined,first:string|undefined;
  const receipt=(peer:typeof a,n:RuntimeNotice,state:RuntimeNotice['state'])=>
    delivery.acknowledge(room.id,peer.id,n.id,state,undefined,n.attemptId);
  const peek=(peer:typeof a)=>{
    const view=broker['roomNoticeView'](peer,false)!;
    if(view.room.paused)return;
    const offer=delivery.peek(room.id,peer.id,false,n=>n.kind==='room:broker_degraded'&&view.visible(n))[0];
    if(offer){
      assert.equal(offer.wake,false);
      assert.equal(offer.tier,3);
      assert.match(offer.message,/coordinator degraded/);
      assert.doesNotMatch(offer.message,/private-id|sensitive/);
      assert.equal(delivery.prepare(room.id,peer.id,offer.id,view.scope,false,true,false,view.visible),undefined);
      first??=offer.id;
    }
    return offer;
  };
  for(const {event,state} of trace){
    let claimed=false;
    switch(event){
      case 'init':case 'peek':break;
      case 'fail1':case 'fail2':store.faults.failed(event==='fail1'?one:two,Error('sensitive'));break;
      case 'ok1':case 'ok2':store.faults.recovered(event==='ok1'?one:two);break;
      case 'restart':Object.assign(store,{faults:new FaultBoundary(()=>{})});break;
      case 'pause':case 'resume':store.rooms.setPaused(room.id,event==='pause');break;
      case 'refresh':broker['runtimeHealth'].refreshRoomNotices();break;
      case 'tick':observe(300000);observe(300000);break;
      case 'minute':observe(60000);break;
      case 'boundary':now+=300000;break;
      case 'expiry':now++;break;
      case 'keep2':now+=300000;store.faults.ready(two);now++;break;
      case 'other':{
        const id='other',scope=broker['roomNoticeScope'](a);
        assert.ok(delivery.enqueue(room.id,a.id,{id,scope,kind:'room:other',message:'other',state:'pending'}));
        const n=delivery.prepare(room.id,a.id,id,scope)!;
        assert.ok(n);receipt(a,n,'submitted');break;
      }
      case 'claim':case 'takeA':case 'takeB':case 'oldB':{
        const peer=event==='takeB'||event==='oldB'?b:a;
        const id=event==='oldB'?first:peek(peer)?.id??first;
        const n=broker['passiveRoomNotices'](peer,true,id)[0];
        claimed=!!n;
        if(n){
          assert.equal(n.source,'broker_degraded');
          if(event==='claim')held=n;
          else receipt(peer,n,'submitted');
        }
        break;
      }
      case 'commit':case 'return':case 'lateReturn':
        assert.ok(held);receipt(a,held,event==='commit'?'submitted':'pending');held=undefined;break;
      default:assert.fail(event);
    }
    const view=broker['roomNoticeView'](a,false)!;
    const current=!!held&&delivery.submissionCurrent(room.id,a.id,held.id,held.attemptId,'submit',view.visible);
    assert.deepEqual({a:!!peek(a),b:!!peek(b),current,claimed},state,event);
  }
});
