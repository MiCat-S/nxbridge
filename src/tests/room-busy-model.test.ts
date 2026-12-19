import assert from 'node:assert/strict';
import test from 'node:test';
import type {RuntimeNotice} from '../broker/health/contracts.js';
import {AgyAdapter} from '../hosts/agy/adapter.js';
import type {Peer} from '../types.js';
import {fixture} from './support/broker-fixture.js';
import {modelTraces} from './support/model-traces.js';
import {registration} from './support/registration.js';

interface Frame {pending:boolean;current:boolean}
for(const [scenario,steps] of modelTraces<Frame>('roomBusy'))
test('房间忙碌未回复提醒逐帧对照 Quint '+scenario,t=>{
  t.mock.timers.enable({apis:['Date'],now:10000000});
  const {broker,store,c:other,x}=fixture(t,{syncTipMinutes:30});
  t.mock.method(broker,'pump',async()=>{});
  Object.assign(broker.adapters,{agy:new AgyAdapter(broker.home,{},async()=>{throw new Error('不启动原生宿主');})});
  broker.installRoomSupport();
  const author=store.register(registration('codex','author'));
  for(const peer of [author,x,other])store.updatePeer(peer.id,{state:'ready',owner:'nxbridge'});
  const ledger=store.rooms,room=ledger.create([author.id,x.id,other.id]),rooms=broker.enableRooms();
  const actor=(peer:Peer,callId:string)=>({host:peer.host,sessionId:peer.sessionId!,memberId:peer.id,callId,
    binding:store.bindings.current(peer.id)});
  const task=rooms.send({actor:actor(author,'request'),to:x.id,message:'请核验',reply_expected:true}).message;
  store.updatePeer(x.id,{state:'busy',effort:'low'});
  const worker=()=>store.peer(x.id),address=store.endpoint(x.id)!.address;
  const tips=broker.communicationTips,coop=tips.cooperation,health=broker.deliveryHealth;
  const runtime=broker['roomServices']!.runtime;
  const busy=(n:RuntimeNotice)=>n.kind==='room:health:'+x.id+':busy_unanswered';
  const offered=()=>health.peek(room.id,author.id,false,busy)[0];
  const settle=(claim:RuntimeNotice,state:'pending'|'unknown')=>
    health.acknowledge(room.id,author.id,claim.id,state,undefined,claim.attemptId);
  let stopped=false,claim:RuntimeNotice|undefined,previous:RuntimeNotice|undefined;
  for(const [index,{event,state}] of steps.entries()){
    const where=scenario+' 第 '+index+' 帧 '+event;
    switch(event){
      case 'init':break;
      case 'read':assert.ok(ledger.transition(ledger.deliveryFor(task.id,x.id)!,'contextObserved'),where);break;
      case 'work15':

        for(let i=0;i<15;i++){
          t.mock.timers.tick(60000);
          if(stopped)continue;
          broker.health.observe(address,{method:'item/agentMessage/delta',params:{threadId:x.sessionId,turnId:'work'}});
          coop.observe(worker());
        }
        break;
      case 'silence':assert.ok(tips.syncTip(worker(),broker.config.syncTipMinutes),where);break;
      case 'compact':coop.compacted(worker(),'原生压缩');break;
      case 'longer':case 'shorter':store.updatePeer(x.id,{effort:event==='longer'?'xhigh':'low'});break;
      case 'toOther':case 'addressed':
        rooms.send({actor:actor(x,event),to:event==='toOther'?other.id:author.id,intent:'progress',message:'核验中'});
        break;
      case 'restart':stopped=true;coop.restarted();health.restartNotices(room.id,author.id);break;
      case 'pause':ledger.setPaused(room.id,true);coop.changed(worker());break;
      case 'disable':store.updatePeer(x.id,{enabled:false});break;
      case 'ready':store.updatePeer(x.id,{state:'ready'});break;
      case 'resume':
        if(stopped){stopped=false;coop.observe(worker());}
        else if(ledger.room(room.id)!.paused){ledger.setPaused(room.id,false);coop.changed(worker());}
        else store.updatePeer(x.id,{state:'busy',enabled:true});
        break;
      case 'withdraw':rooms.resolveOnly({actor:actor(author,event),message:'',resolves:[task.id]});break;
      case 'closeReopen':

        for(const action of ['close','reopen'])rooms.send({actor:actor(author,action),to:'all',
          in_reply_to:task.id,close_topic:action==='close',message:action==='close'?'结案':'继续核验'});
        assert.ok(ledger.replyDuties({owingMemberId:x.id}).some(d=>d.messageId===task.id&&d.closure>0),where);
        break;
      case 'claim':{
        const offer=offered(),id=offer?.id??claim?.id;
        assert.ok(id,where);
        const next=broker['prepareRoomNotice'](store.peer(author.id),id,false,busy);
        if(!offer){assert.equal(next,undefined,where);break;}
        assert.ok(next?.attemptId&&next.message.includes(task.id),where);
        previous=claim;claim=next;
        break;
      }
      case 'unsent':case 'unknown':
        assert.ok(claim,where);
        settle(claim,event==='unsent'?'pending':'unknown');
        break;
      case 'oldReceipt':
        assert.ok(previous?.attemptId&&claim?.attemptId,where);
        assert.notEqual(previous.attemptId,claim.attemptId,where);
        assert.deepEqual(settle(previous,'pending'),[],where);
        break;
      default:assert.fail(where);
    }
    if(!stopped)broker['runtimeHealth'].refreshRoomNotices();
    const current=!!claim&&runtime['ports'].noticeCurrent!(room.id,author.id,claim.id,claim.attemptId,'submit');
    assert.deepEqual({pending:!!offered(),current},state,where);
  }
});
