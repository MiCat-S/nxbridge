import assert from 'node:assert/strict';
import test from 'node:test';
import type {RuntimeNotice} from '../broker/health/contracts.js';
import type {TurnHealth} from '../broker/health/turn-health.js';
import {fixture} from './support/broker-fixture.js';
import {modelTraces} from './support/model-traces.js';

interface Frame {held:boolean;available:boolean;claimed:boolean}
for(const [scenario,steps] of modelTraces<Frame>('roomNoticeRetry'))
for(const change of scenario==='invalidation'?['停用再启用','同代换线']:[''])
test('房间通知重试逐帧对照 Quint '+scenario+change,t=>{
  t.mock.timers.enable({apis:['Date'],now:10000000});
  const {broker,store,c,x}=fixture(t),health=broker.deliveryHealth,guard=broker.turnEnds;
  const group=store.rooms.create([c.id,x.id]).id,peer=scenario==='order'?c:x,recipient=peer.id,id='被动提醒';
  health.enqueue(group,recipient,{id,message:id,kind:'room:question_result',state:'pending',tier:3,wake:false,consumesNoticeCredit:false});
  let claim:RuntimeNotice|undefined,previous:RuntimeNotice|undefined,available=false;
  const acknowledge=(n:RuntimeNotice,outcome:RuntimeNotice['state'])=>
    health.acknowledge(group,recipient,id,outcome,undefined,n.attemptId);
  const native=(turnId:string,state:TurnHealth['state'],terminal=false)=>{
    const value:TurnHealth={turnId,turnSeq:turnId.charCodeAt(0),turnFloor:0,source:'native-mod',state,tools:[],
      lastProgressAt:Date.now(),lastEventAt:Date.now(),...(terminal?{terminal:true,completion:'completed'}:{})};
    guard.native(c,value);
  };
  for(const [index,{event,state}] of steps.entries()){
    const where=scenario+' 第 '+index+' 帧 '+event;
    if(event.startsWith('start')||event.startsWith('end')){
      const start=event.startsWith('start'),turn=event.slice(-1);
      if(peer===c)native(turn,start?'running':'ready',!start);
      else if(start)guard.begin(x,turn);
      else guard.stopped(x,turn);
    }else switch(event){
      case 'init':break;
      case 'other':guard.begin(c,'他人轮次');guard.stopped(c,'他人轮次');break;
      case 'timer':t.mock.timers.tick(600000);break;
      case 'ready':guard.native(x,{turnId:'A',state:'ready'});break;
      case 'approval':native('C','needsHuman');break;
      case 'streamError':native('C','failed');break;
      case 'invalidate':
        if(change==='同代换线')store.saveEndpoint({...store.endpoint(recipient)!,address:'unix://next'});
        else{store.updatePeer(recipient,{enabled:false});store.updatePeer(recipient,{enabled:true});}
        break;
      case 'claim':{
        const next=health.prepare(group,recipient,id);
        assert.equal(!!next?.attemptId,available,where);
        if(next){previous=claim;claim=next;}
        break;
      }
      case 'unsent':case 'sent':case 'unknown':
        assert.ok(claim,where);
        acknowledge(claim,event==='unsent'?'pending':event==='sent'?'submitted':'unknown');
        break;
      case 'oldReceipt':
        assert.ok(previous?.attemptId&&claim?.attemptId,where);
        assert.notEqual(previous.attemptId,claim.attemptId,where);
        assert.deepEqual(acknowledge(previous,'pending'),[],where);
        break;
      case 'retained':assert.ok(claim?.attemptId,where);health.restartNotices(group,recipient,claim);break;
      case 'restart':health.restartNotices(group,recipient);break;
      default:assert.fail(where);
    }
    available=health.peek(group,recipient).some(n=>n.id===id);
    const held=health.retryHold(group,recipient,id)==='notice_retry_held';
    const claimed=!!claim&&health.submissionCurrent(group,recipient,id,claim.attemptId);
    assert.deepEqual({held,available,claimed},state,where);
  }
});
