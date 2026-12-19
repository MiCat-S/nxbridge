import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import test from 'node:test';
import {deliveryHealthKey,type RuntimeNotice} from '../broker/health/contracts.js';
import {AgyAdapter} from '../hosts/agy/adapter.js';
import {peerAddress} from '../hosts/claude/claude-inbox.js';
import type {DeliveryMessage} from '../hosts/host-contract.js';
import {MOD_REVISION} from '../mod-revision.js';
import {DeliveryError} from '../shared/errors.js';
import {fixture} from './support/broker-fixture.js';
import {modelTraces} from './support/model-traces.js';

interface Frame {a:string;b:string;notifyA:boolean;notifyB:boolean;notice:string}
for(const [name,steps] of modelTraces<Frame>('roomClaudeReceipt'))
test('Claude 房间信封逐帧核对原文、作者和同批通知 '+name,async t=>{
  const {broker,store,c,x,claude}=fixture(t),health=broker.deliveryHealth;
  t.mock.method(broker,'pump',async()=>{});
  broker.adapters.agy=new AgyAdapter(broker.home,{},async()=>assert.fail('夹具不启动原生后台'));
  broker.installRoomSupport();
  const runtime=broker['roomServices']!.runtime,ep=store.endpoint(c.id)!,binding=store.bindings.current(c.id)!;
  store.saveEndpoint({...ep,roomCapability:1,modRevision:MOD_REVISION});
  const room=store.rooms.create([x.id,c.id]),noticeId='随信通知';
  const send=(callId:string)=>store.rooms.accept({roomId:room.id,expectedRevision:room.revision,senderId:x.id,callId,
    body:callId,addressees:[{peerId:c.id,replyRequired:false}]}).message.id;
  const a=send('第一件'),b=send('第二件'),copy=(id:string)=>store.rooms.deliveryFor(id,c.id)!;

  assert.ok(store.rooms.claim(copy(b),ep.epoch));
  assert.ok(store.rooms.transition(copy(b),'accepted',{expected:copy(b)}));
  broker['enqueueRoomNotice'](c.id,noticeId,noticeId,'question_result',false);
  let finish!:(timeout:boolean)=>void,submitted!:(token:string)=>void;
  const write=new Promise<boolean>(resolve=>{finish=resolve;});
  const claimed=new Promise<string>(resolve=>{submitted=resolve;});
  claude.deliver=async(_peer,_endpoint,wire:DeliveryMessage)=>{
    assert.ok(await wire.beforeSubmit!());
    assert.ok(wire.nativeUuid);
    assert.match(wire.body,/随信通知/);
    submitted(wire.nativeUuid);
    if(await write)throw new DeliveryError('inbox_timeout','未确认写入',true);
    return{state:'unknown',evidence:'等待原生回执'};
  };
  runtime.poll({only:c.id});
  const job=runtime['jobs'].get(c.id)!;
  assert.ok(job);
  try{
    const token=await Promise.race([claimed,job.then(()=>assert.fail('未提交原生信封'))]);
    assert.deepEqual([copy(a).attempts,copy(b).attempts],[1,2]);
    const alerts=()=>store.setting<{notices:RuntimeNotice[]}>(deliveryHealthKey(room.id,x.id))?.notices
      .filter(n=>n.kind==='room:delivery_terminal'&&n.state==='pending')??[];
    let rejected:string|undefined;
    for(const [index,{event,state}] of steps.entries()){
      const where=name+' 第 '+index+' 帧 '+event;
      switch(event){
        case 'init':break;
        case 'written':case 'timeout':finish(event==='timeout');await job;break;
        case 'readA':case 'readB':
          await broker.dispatch('messages.read',{actor:{host:'claude',sessionId:c.sessionId!,memberId:c.id,callId:event,
            binding:{key:binding.key,epoch:binding.epoch}},message_ids:[event==='readA'?a:b]});
          break;
        case 'append':
          assert.ok(runtime.observed(c,{messageId:a,roomReceipt:{id:token,anchor:a},itemId:randomUUID()},
            {sessionId:c.sessionId!,epoch:ep.epoch,nativeAppend:true,wholeBatch:true,strictBatch:true,messageIds:[a,b]}),where);
          break;
        case 'leave':store.rooms.leave(room.id,x.id);break;
        case 'reroute':store.saveEndpoint({...store.endpoint(c.id)!,address:'另一路径'});break;
        default:{
          const status=['short','otherToken','otherFrom'].includes(event)?'refused':event;
          claude.emit('receipt',{type:'control',action:'peer_message_status',status,reason:'不可信的原生附言',
            orig_msg_id:event==='short'?token.slice(0,8):event==='otherToken'?randomUUID():token,
            from:peerAddress(event==='otherFrom'?'其他地址':ep.address)});
        }
      }
      const notices=alerts();
      const notice=health.submissionOpen(room.id,c.id)?'open':health.noticeState(room.id,c.id,noticeId);
      assert.deepEqual({a:copy(a).state,b:copy(b).state,notifyA:notices.some(n=>n.message.includes(a)),
        notifyB:notices.some(n=>n.message.includes(b)),notice},state,where);
      assert.equal(notices.length,Number(state.notifyA)+Number(state.notifyB),where);
      assert.doesNotMatch(JSON.stringify([copy(a),copy(b),notices]),/不可信的原生附言/,where);
      if(state.notifyB){
        rejected??=event;
        assert.match(notices.find(n=>n.message.includes(b))!.message,rejected==='expired'?/expired/:/refused/,where);
      }
      assert.equal(health.peek(room.id,c.id).some(n=>n.id===noticeId),false,where);
    }
  }finally{finish(false);await job;}
});
