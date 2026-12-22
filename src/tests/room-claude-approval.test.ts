import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import test from 'node:test';
import type {RuntimeNotice} from '../broker/health/contracts.js';
import {GroupHealthNotices} from '../broker/health/group-health-notices.js';
import {DELIVERY_GRACE_MS} from '../broker/pairing/pair-anomalies.js';
import {roomInboxReceipt} from '../broker/rooms/presentation.js';
import {peerAddress} from '../hosts/claude/claude-inbox.js';
import type {RoomReceiptToken} from '../hosts/host-contract.js';
import type {RoomDeliveryState} from '../shared/room-model.js';
import {modelTraces} from './support/model-traces.js';
import {approvalFixture,approvalKind,oldMod} from './support/room-claude-approval.js';

interface Frame {tracking:boolean;visible:boolean;issued:number;covered:boolean}

for(const [name,steps] of modelTraces<Frame>('roomClaudeApproval'))
test('Claude 房间审批未决提醒逐帧对照 Quint '+name,async t=>{
  t.mock.timers.enable({apis:['Date'],now:Date.now()});
  const f=approvalFixture(t),{store,broker,x,c,room,runtime}=f,health=broker.deliveryHealth;
  const enqueue=t.mock.method(health,'enqueue'),topic=steps.some(step=>step.event==='topicClose')?randomUUID():undefined;
  const {message:{id}}=store.rooms.accept({roomId:room.id,expectedRevision:room.revision,senderId:x.id,
    callId:'核对',body:'核对这封房间原文',addressees:[{peerId:c.id,replyRequired:false}],topic:topic?{id:topic}:undefined});
  let envelope:string|undefined,inline:RoomReceiptToken|undefined,delivery:RoomDeliveryState='accepted';
  let claim:RuntimeNotice|undefined,noticeId:string|undefined,admitted=false;
  for(const [index,{event,state}] of steps.entries()){
    const where=name+' 第 '+index+' 帧 '+event;
    switch(event){
      case 'init':break;
      case 'seconds':f.inbound({dialogExpiry:'60s'});break;
      case 'immediate':f.inbound({dialogExpiry:'0s'});break;
      case 'override':f.inbound({dialogExpiry:'never',dialogTimeoutMs:1});break;
      case 'hold':f.inbound({policy:'hold'});break;
      case 'default':f.inbound();break;
      case 'inline':case 'envelope':{
        const wire=await f.submit(event==='inline'?oldMod:undefined);
        assert.equal(wire.id,id,where);
        envelope=wire.nativeUuid;
        inline=roomInboxReceipt(wire.roomHeader!)?.roomReceipt;
        assert.equal(!!envelope,event==='envelope',where);
        assert.equal(inline?.anchor,event==='inline'?id:undefined,where);
        delivery='unknown';
        break;
      }
      case 'diagnostic':
        assert.equal(await f.observe([id.slice(0,8)],true),false,where);
        assert.ok(store.events(0).some(e=>e.type==='room.inbound.approval_required'),where);
        break;
      case 'oldToken':f.unix(randomUUID(),'held');break;
      case 'wrongRoute':f.unix(envelope!,'held',peerAddress('other-inbox'));break;
      case 'held':case 'queued':
        if(inline)assert.ok(await f.observe([id],event==='held',inline),where);
        else f.unix(envelope!,event==='held'?'held':'delivered');

        delivery=event==='held'?'held':'runtimeQueued';
        break;
      case 'expired':case 'refused':f.unix(envelope!,event);delivery='refused';break;
      case 'context':
        await broker.dispatch('messages.read',{actor:f.actor(c,'补读'),message_ids:[id]});
        delivery='contextObserved';
        break;
      case 'reply':
        store.rooms.accept({roomId:room.id,expectedRevision:store.rooms.room(room.id)!.revision,
          topic:topic?{id:topic,expectedRevision:store.rooms.topic(topic)!.revision}:undefined,
          senderId:c.id,callId:'答复',inReplyTo:id,body:'已经核对',addressees:[{peerId:x.id,replyRequired:false}]});
        assert.ok(store.rooms.pickupFacts(f.copy(id))?.linked,where);
        break;
      case 'moveBack':{
        const ep=store.endpoint(c.id)!;
        store.saveEndpoint({...ep,address:'other-inbox'});
        store.saveEndpoint(ep);
        break;
      }
      case 'senderSwitch':store.updatePeer(x.id,{sessionId:'新作者会话'});break;
      case 'pause':case 'resume':store.rooms.setPaused(room.id,event==='pause');break;
      case 'topicClose':case 'topicOpen':{
        assert.ok(topic,where);
        const close=event==='topicClose';
        store.transaction(()=>store.rooms.topics.apply(room.id,
          {id:topic,expectedRevision:store.rooms.topic(topic)!.revision,close,reopen:!close},Date.now()));
        break;
      }

      case 'authorOff':case 'authorOn':broker.config.enabledHosts={...broker.config.enabledHosts,codex:event==='authorOn'};break;
      case 'claudeOff':case 'claudeOn':broker.config.enabledHosts={...broker.config.enabledHosts,claude:event==='claudeOn'};break;
      case 'restart':health.restartNotices(room.id,x.id);break;
      case 'admit':{
        assert.ok(noticeId,where);
        const next=broker['passiveRoomNotices'](x,true,noticeId)[0];
        assert.ok(next?.attemptId&&next.id===noticeId,where);
        assert.notEqual(next.attemptId,claim?.attemptId,where);
        claim=next;admitted=true;
        break;
      }
      case 'unwritten':case 'submit':
        assert.ok(claim,where);
        health.acknowledge(room.id,x.id,claim.id,event==='submit'?'submitted':'pending',undefined,claim.attemptId);
        admitted=false;
        break;
      case 'prune':
        assert.ok(claim,where);
        assert.ok(broker['enqueueRoomNotice'](x.id,'后续通知','另一件结果','question_result',false),where);
        assert.equal(health.noticeState(room.id,x.id,claim.id),undefined,where);
        break;
      case 'tick':t.mock.timers.tick(1);break;
      case 'minute':t.mock.timers.tick(60000);break;
      case 'lastMs':t.mock.timers.tick(299999);break;
      case 'fiveMinutes':t.mock.timers.tick(300000);break;
      default:assert.fail(where);
    }
    f.sweep();

    const issued=enqueue.mock.calls.filter(call=>call.result&&call.arguments[2].kind===approvalKind);
    if(!noticeId&&issued[0]){
      const [group,author,notice]=issued[0].arguments;
      noticeId=notice.id;
      assert.deepEqual([group,author,notice.subjectId,notice.tier,notice.wake],[room.id,x.id,c.id,3,false],where);
      assert.ok(notice.message.includes(id),where);
      assert.equal(health.canWake(x.id,notice),false,where);

      for(const peer of [x,c]){
        runtime.poll({only:peer.id});
        assert.equal(runtime.delivering(peer.id),false,where);
      }
    }
    const pending=broker['passiveRoomNotices'](store.peer(x.id)).some(n=>noticeId&&n.componentIds?.includes(noticeId));
    const current=!!claim&&runtime['ports'].noticeCurrent!(room.id,x.id,claim.id,claim.attemptId,'submit');
    const copy=f.copy(id),attempts=Number(!!(envelope||inline));
    const covered=store.setting<Record<string,number>>('roomApprovalAttempt:'+id)?.[copy.membershipId]===copy.attempts;
    assert.deepEqual({tracking:f.tracking(id),visible:pending||current,issued:issued.length,covered},state,where);
    if(state.visible)assert.equal(current,admitted,where);
    assert.deepEqual([copy.state,copy.eligibility,copy.attempts,f.claude.delivered.length],[delivery,'ready',attempts,attempts],where);
  }

  const copy=f.copy(id),last=steps.at(-1)!.state;
  if(copy.state==='held'&&!last.tracking){
    const author=store.peer(x.id);
    new GroupHealthNotices(store,health).refresh({id:room.id,kind:'room',subject:c,membershipId:copy.membershipId,
      peers:()=>[{peer:author,scope:broker['roomNoticeScope'](author)}],
      issues:[{kind:'delivery_held',firstSeenAt:copy.updatedAt+DELIVERY_GRACE_MS,message:'暂缓'}]},
      Math.max(Date.now(),copy.updatedAt+300000));
    const ordinary=enqueue.mock.calls.some(call=>call.result&&call.arguments[2].kind==='room:health:'+c.id+':delivery_held');
    const confirmed=steps.some(({event})=>event==='queued'||event==='reply');
    assert.equal(ordinary,!last.covered&&!confirmed,name+' 普通暂缓提醒');
  }
});
