import assert from 'node:assert/strict';
import test,{type TestContext} from 'node:test';
import {roomInboxReceipt} from '../broker/rooms/presentation.js';
import type {RoomReceiveResult} from '../broker/rooms/runtime.js';
import {AgyAdapter} from '../hosts/agy/adapter.js';
import {peerAddress} from '../hosts/claude/claude-inbox.js';
import type {DeliveryMessage} from '../hosts/host-contract.js';
import {MOD_REVISION} from '../mod-revision.js';
import type {Peer} from '../types.js';
import {fixture} from './support/broker-fixture.js';
import {registration} from './support/registration.js';

const oldMod='0000000000000000';

function setup(t:TestContext,initialMod:string=MOD_REVISION){
  const {store,broker,claude,codex,c,x}=fixture(t);
  t.mock.method(broker,'pump',async()=>{});
  broker.adapters.agy=new AgyAdapter(broker.home,{},async()=>assert.fail('夹具不启动原生后台'));
  broker.installRoomSupport();
  for(const peer of [c,x])store.updatePeer(peer.id,{state:'ready'});
  const setMod=(modRevision:string)=>store.saveEndpoint({...store.endpoint(c.id)!,roomCapability:1,modRevision});
  setMod(initialMod);
  const from=peerAddress(store.endpoint(c.id)!.address);
  const room=store.rooms.create([x.id,c.id]);
  const {message}=store.rooms.accept({roomId:room.id,expectedRevision:room.revision,senderId:x.id,
    callId:'原文',body:'请核对收件结果',addressees:[{peerId:c.id,replyRequired:false}]});
  const actor=(peer:Peer,callId:string)=>{
    const binding=store.bindings.current(peer.id);
    return{host:peer.host,sessionId:peer.sessionId!,memberId:peer.id,callId,
      ...(binding?{binding:{key:binding.key,epoch:binding.epoch}}:{})};
  };
  const copy=(id=message.id)=>store.rooms.deliveryFor(id,c.id)!;
  const terminal=()=>broker.deliveryHealth.peek(room.id,x.id,false,n=>n.kind==='room:delivery_terminal');
  const receipt=(id:string,status:'delivered'|'refused')=>
    claude.emit('receipt',{type:'control',action:'peer_message_status',orig_msg_id:id,from,status});
  const delivered=(id:string)=>receipt(id,'delivered');
  const refuse=(wire:DeliveryMessage)=>{
    assert.ok(wire.nativeUuid);
    receipt(wire.nativeUuid,'refused');
  };
  const submit=async(writeMod=initialMod)=>{
    claude.deliver=async(_peer,_endpoint,wire:DeliveryMessage)=>{

      if(writeMod!==initialMod)setMod(writeMod);
      assert.ok(await wire.beforeSubmit!());
      claude.delivered.push(wire);
      return{state:'unknown',evidence:'已写出，等待原生回执'};
    };
    const runtime=broker['roomServices']!.runtime;
    runtime.poll({only:c.id});
    await runtime['jobs'].get(c.id);
    const wire:DeliveryMessage|undefined=claude.delivered[0];
    assert.ok(wire,'房间原文应已通过写前领取');
    assert.equal(wire.id,message.id);
    assert.equal(copy().state,'unknown');
    return wire;
  };
  return{store,broker,codex,c,x,actor,message,copy,terminal,delivered,refuse,setMod,submit};
}

test('Claude 写出时使用旧 Mod，升级后正文内联令牌仍不能冒充原生信封',async t=>{
  const {submit,setMod,delivered,copy}=setup(t);
  const wire=await submit(oldMod);
  assert.equal(wire.nativeUuid,undefined);
  const inline=roomInboxReceipt(wire.roomHeader!);
  assert.ok(inline);
  setMod(MOD_REVISION);
  delivered(inline.roomReceipt.id);
  assert.equal(copy().state,'unknown');
});

test('Claude 工具取件令牌不能充当原生信封回执',async t=>{
  const {broker,c,actor,message,copy,delivered}=setup(t);
  const result=await broker.dispatch('receive',actor(c,'取件')) as RoomReceiveResult;
  assert.equal(result.room_receipt?.anchor,message.id);
  assert.equal(copy().state,'sending');
  delivered(result.room_receipt!.id);
  assert.equal(copy().state,'sending');
});

test('Claude 写出时签发的原生信封令牌在 Mod 降级后仍可确认入队',async t=>{
  const {store,submit,setMod,delivered,copy}=setup(t,oldMod);
  const wire=await submit(MOD_REVISION);
  assert.ok(wire.nativeUuid);
  store.rooms.registerPickup(copy());
  setMod(oldMod);
  delivered(wire.id);
  assert.equal(copy().state,'unknown');
  assert.equal(store.rooms.pickupFacts(copy())?.registered,true);
  delivered(wire.nativeUuid);
  assert.equal(copy().state,'runtimeQueued');
  assert.equal(store.rooms.pickupFacts(copy())?.registered,false);
});

for(const change of ['同代次换地址再换回','成员停用再启用'])test('Claude '+change+'后旧原生回执失效',async t=>{
  const {store,c,submit,delivered,copy}=setup(t);
  const wire=await submit();
  assert.ok(wire.nativeUuid);
  if(change==='同代次换地址再换回'){
    const original=store.endpoint(c.id)!;
    store.saveEndpoint({...original,address:'另一收件地址'});
    store.saveEndpoint(original);
  }else{
    store.updatePeer(c.id,{enabled:false});
    store.updatePeer(c.id,{enabled:true});
  }
  delivered(wire.nativeUuid);
  assert.equal(copy().state,'unknown');
});

test('Claude 原生拒收仍结算原件，同一成员换会话后不向新作者窗口发提示',async t=>{
  const {store,x,submit,refuse,copy,terminal}=setup(t);
  const wire=await submit();
  store.updatePeer(x.id,{sessionId:'新作者会话'});
  refuse(wire);
  assert.equal(copy().state,'refused');
  assert.deepEqual(terminal(),[]);
});

test('Claude 同批拒收点名件和旁观件，只向作者报告点名件的完整编号',async t=>{
  const {store,x,message,submit,refuse,copy,terminal}=setup(t);
  const y=store.register(registration('codex','另一收件人',{state:'ready'}));
  store.rooms.join(message.roomId,y.id);
  const passive=store.rooms.accept({roomId:message.roomId,expectedRevision:store.rooms.room(message.roomId)!.revision,
    senderId:x.id,callId:'另发',body:'仅供旁观',addressees:[{peerId:y.id,replyRequired:false}]}).message;
  const wire=await submit();
  assert.equal(copy(passive.id).state,'unknown');
  refuse(wire);
  assert.equal(copy().state,'refused');
  assert.equal(copy(passive.id).state,'refused');
  const text=terminal().map(n=>n.message).join('\n');
  assert.ok(text.includes(message.id));
  assert.ok(!text.includes(passive.id));
});

test('Claude 原生拒收已单独提醒后，同一作者的其他拒收仍能触发延时提醒',async t=>{
  t.mock.timers.enable({apis:['Date'],now:Date.now()});
  const {store,broker,c,x,message,submit,refuse}=setup(t);
  refuse(await submit());
  const room=store.rooms.room(message.roomId)!;
  const other=store.rooms.accept({roomId:room.id,expectedRevision:room.revision,senderId:x.id,
    callId:'普通拒收',body:'另一件',addressees:[{peerId:c.id,replyRequired:false}]}).message;
  store.rooms.transition(store.rooms.deliveryFor(other.id,c.id)!,'refused');
  t.mock.timers.tick(120000);
  broker['runtimeHealth'].refreshRoomNotices();
  const delayed=broker.deliveryHealth.peek(room.id,x.id,false,n=>n.kind?.endsWith(':delivery_refused')===true);
  assert.equal(delayed.length,1);
  assert.ok(delayed[0]!.message.includes(other.id));
  assert.ok(!delayed[0]!.message.includes(message.id));
});

test('作者已领取 Claude 拒收提示，收件人补读后同一取件调用不再重播旧提示',async t=>{
  const {store,broker,codex,c,x,actor,message,copy,submit,refuse}=setup(t);
  const wire=await submit();
  refuse(wire);
  const request=actor(x,'作者取件');
  const pickup=()=>broker.dispatch('receive',request) as Promise<RoomReceiveResult>;
  const first=await pickup(),notice=first.notices?.find(n=>n.message.includes(message.id));
  assert.ok(notice&&first.room_receipt);

  const endpoint=store.endpoint(x.id)!;
  codex.emit('contextObserved',{sessionId:x.sessionId,address:endpoint.address,runtime:endpoint,
    roomReceipt:first.room_receipt,messageId:notice.notice_id,turnId:'领取轮次',itemId:'取件输出'});
  assert.equal(broker.deliveryHealth.noticeState(message.roomId,x.id,notice.notice_id),'submitted');
  assert.ok((await pickup()).notices?.some(n=>n.notice_id===notice.notice_id));
  await broker.dispatch('messages.read',{actor:actor(c,'补读'),message_ids:[message.id]});
  refuse(wire);
  assert.equal(copy().state,'contextObserved');
  const replay=await pickup();
  assert.ok(!replay.notices?.some(n=>n.notice_id===notice.notice_id));
});
