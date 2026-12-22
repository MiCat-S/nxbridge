import assert from 'node:assert/strict';
import test from 'node:test';
import {deliveryHealthKey,type RuntimeNotice} from '../broker/health/contracts.js';
import {GroupHealthNotices} from '../broker/health/group-health-notices.js';
import {roomInboxReceipt} from '../broker/rooms/presentation.js';
import type {RoomReceiveResult} from '../broker/rooms/runtime.js';
import {openModReadReceipt} from '../integration/mod/mod-read-receipt.js';
import {registration} from './support/registration.js';
import {approvalFixture,approvalKind,oldMod} from './support/room-claude-approval.js';

for(const [initial,sent,expected] of [
  ['prompting','bypass',true],['bypass','prompting',false],['bypass','unknown',false],
] as const)test('Claude 审批取写出时的发件权限，连接期间 '+initial+' 变为 '+sent,async t=>{
  const {store,x,send,submit,unix,copy,tracking}=approvalFixture(t);
  store.updatePeer(x.id,{permission:initial});
  const {id}=send('权限变化');
  const wire=await submit(undefined,()=>store.updatePeer(x.id,{permission:sent}));
  store.updatePeer(x.id,{permission:initial});
  unix(wire.nativeUuid!,'held');
  assert.equal(copy(id).state,'held');
  assert.equal(tracking(id),expected);
});

for(const [reason,inbound,mode] of [
  ['策略早于绑定',{observedAt:0},{}],
  ['模式早于绑定',{},{modeObservedAt:0}],
  ['未来的模式观察',{},{modeObservedAt:Number.MAX_SAFE_INTEGER}],
  ['权限冲突',{},{permission:'bypass'}],
  ['收件权限未知',{permission:'unknown'},{permission:'unknown'}],
  ['显式放行',{policy:'accept'},{}],
  ['没有期限',{dialogExpiry:'never'},{}],
  ['期限无法验证',{dialogExpiry:'5min'},{}],
] as const)test('Claude 保留 held 回执但不计审批期限，'+reason,async t=>{
  const {store,c,send,submit,unix,copy,tracking}=approvalFixture(t);
  const {id}=send('核验收件证据'),wire=await submit(),ep=store.endpoint(c.id)!;
  store.saveEndpoint({...ep,nativeInbound:{...ep.nativeInbound!,...inbound},nativePermission:{...ep.nativePermission!,...mode}});
  unix(wire.nativeUuid!,'held');
  assert.equal(copy(id).state,'held');
  assert.equal(tracking(id),false);
});

test('Claude 工具取件的有效回执仍可记为 held，但不产生 inbox 审批提醒',async t=>{
  const {broker,c,actor,send,observe,copy,tracking}=approvalFixture(t);
  const {id}=send('主动取件');
  const packet=await broker.dispatch('receive',actor(c,'取件')) as RoomReceiveResult;
  assert.ok(packet.room_receipt);
  assert.ok(await observe([id],true,packet.room_receipt));
  assert.equal(copy(id).state,'held');
  assert.equal(tracking(id),false);
});

test('Claude 原生信封令牌经内联回执传回不能启动审批计时',async t=>{
  const {send,submit,observe,tracking,unix}=approvalFixture(t);
  const {id}=send('信封'),wire=await submit();
  assert.ok(wire.nativeUuid);
  assert.equal(await observe([id],true,{id:wire.nativeUuid,anchor:id}),false);
  assert.equal(tracking(id),false);
  unix(wire.nativeUuid,'held');
  assert.ok(tracking(id));
});

for(const change of ['收件人关联答复','作者停用后启用','旧 Mod 入队后迟报 held'])
test('Claude 审批到期后'+change+'，普通暂缓提醒只保留同批未答原件',async t=>{
  t.mock.timers.enable({apis:['Date'],now:Date.now()});
  const {store,broker,room,c,x,send,submit,unix,observe,copy,sweep,tracking}=approvalFixture(t);
  const approval=send('等审批').id,inline=change==='旧 Mod 入队后迟报 held';
  const wire=await submit(inline?oldMod:undefined),since=Date.now();
  const token=inline?roomInboxReceipt(wire.roomHeader!)!.roomReceipt:undefined;
  if(token)assert.ok(await observe([approval],true,token));
  else unix(wire.nativeUuid!,'held');
  const answered=send('一般暂缓待答').id,other=send('一般暂缓').id,ids=[approval,answered,other];
  for(const id of [answered,other])assert.ok(store.rooms.transition(copy(id),'held'));
  const group=new GroupHealthNotices(store,broker.deliveryHealth);
  const refresh=(expected:string[])=>{
    sweep();
    group.refresh({id:room.id,kind:'room',subject:c,membershipId:copy(other).membershipId,
      peers:()=>[{peer:x,scope:broker['roomNoticeScope'](x)}],
      issues:[{kind:'delivery_held',firstSeenAt:since+120000,message:'暂缓'}]});
    const notices=store.setting<{notices:RuntimeNotice[]}>(deliveryHealthKey(room.id,x.id))!.notices.filter(n=>n.state==='pending');
    const ordinary=notices.filter(n=>n.kind==='room:health:'+c.id+':delivery_held');
    assert.equal(ordinary.length,1);
    assert.deepEqual(ids.filter(id=>ordinary[0]!.message.includes(id)),expected);
    return notices.filter(n=>n.kind===approvalKind);
  };
  t.mock.timers.tick(300000);
  const specific=refresh([answered,other]);
  assert.equal(specific.length,1);
  assert.deepEqual(ids.filter(id=>specific[0]!.message.includes(id)),[approval]);

  const reply=(id:string)=>store.rooms.accept({roomId:room.id,expectedRevision:store.rooms.room(room.id)!.revision,
    senderId:c.id,callId:'答复'+id,body:'已处理',inReplyTo:id,addressees:[{peerId:x.id,replyRequired:false}]});
  reply(answered);
  if(token){
    assert.ok(await observe([approval],false,token));
    assert.equal(copy(approval).state,'runtimeQueued');
    sweep();
    assert.ok(await observe([approval],true,token));
  }else if(change==='收件人关联答复')reply(approval);
  else{
    store.updatePeer(x.id,{enabled:false});
    store.updatePeer(x.id,{enabled:true});
  }
  sweep();
  assert.equal(tracking(approval),false);

  t.mock.timers.tick(300000);
  assert.deepEqual(refresh([other]),[]);
  assert.deepEqual(store.deliveryIssueFacts(room.id,c.id).filter(row=>row.state==='held').map(row=>row.id),ids);
});

test('Claude 旧版内联令牌只上报 held，缺少审批依据时只更新投递状态',async t=>{
  const {store,broker,c,actor,send,submit,copy,tracking}=approvalFixture(t);
  const {id}=send('暂扣'),wire=await submit(oldMod),ep=store.endpoint(c.id)!;
  const credential=await openModReadReceipt(broker.home,broker.home,{pid:ep.pid!,
    record:{sessionId:c.sessionId!,cwd:c.cwd,procStart:ep.procStart!},
    native:{pid:ep.pid!,parentPid:1,name:'claude',startedAt:ep.procStart!}},ep.modRevision);
  const result=await broker.dispatch('observe',{actor:actor(c,'暂扣回执'),credential,message_id:id,message_ids:[id],
    state:'held',room_receipt:roomInboxReceipt(wire.roomHeader!)!.roomReceipt});
  assert.deepEqual(result,{recorded:true});
  assert.equal(copy(id).state,'held');
  assert.equal(tracking(id),false);
});

test('Claude 同批点名件按各自尝试计时，旁听件不提醒，必答件回复只撤销自身提醒',async t=>{
  t.mock.timers.enable({apis:['Date'],now:Date.now()});
  const {store,room,broker,x,c,inbound,send,submit,unix,observe,copy,tracking,sweep}=approvalFixture(t);
  const y=store.register(registration('codex','另一收件人',{state:'ready'}));
  store.rooms.join(room.id,y.id);
  inbound({dialogExpiry:'never',dialogTimeoutMs:20});
  const a=send('知会').id,b=send('必答',c.id,true).id,passive=send('旁听',y.id).id,ids=[a,b,passive];
  assert.ok(store.rooms.claim(copy(b),store.endpoint(c.id)!.epoch));
  assert.ok(store.rooms.transition(copy(b),'accepted',{expected:copy(b)}));
  const wire=await submit(oldMod),token=roomInboxReceipt(wire.roomHeader!.split('\n').at(-1)!)!.roomReceipt;
  assert.deepEqual(ids.map(id=>copy(id).attempts),[1,2,1]);
  unix(token.id,'held');
  assert.deepEqual(ids.map(tracking),[false,false,false]);
  assert.ok(await observe(ids,true,token));
  assert.deepEqual(ids.map(id=>copy(id).state),['held','held','held']);
  assert.deepEqual(ids.map(tracking),[true,true,false]);
  const pending=(peerId:string)=>store.setting<{notices:RuntimeNotice[]}>(deliveryHealthKey(room.id,peerId))
    ?.notices.filter(n=>n.kind===approvalKind&&n.state==='pending')??[];
  t.mock.timers.tick(19);sweep();
  assert.deepEqual(pending(x.id),[]);
  t.mock.timers.tick(1);sweep();
  const alerts=pending(x.id);
  assert.equal(alerts.length,2);
  assert.ok(alerts.every(n=>n.wake===false&&n.tier===3&&!n.message.includes(passive)));
  for(const id of [a,b])assert.equal(alerts.filter(n=>n.message.includes(id)).length,1);
  assert.deepEqual([...pending(c.id),...pending(y.id)],[]);
  const answer=store.rooms.accept({roomId:room.id,expectedRevision:store.rooms.room(room.id)!.revision,
    senderId:c.id,callId:'回复',body:'已处理',inReplyTo:b,addressees:[{peerId:x.id,replyRequired:false}]}).message;
  assert.equal(copy(b).replyMessageId,answer.id);
  sweep();
  assert.deepEqual(ids.map(tracking),[true,false,false]);
  const visible=broker.deliveryHealth.peek(room.id,x.id,false,n=>n.kind===approvalKind);
  assert.deepEqual(visible.flatMap(n=>n.componentIds),[alerts.find(n=>n.message.includes(a))!.id]);
});

for(const change of ['收件人离房重入','作者停用后启用'])test('Claude 审批提醒准入后'+change+'，旧提交立即失效',async t=>{
  const {store,broker,room,runtime,x,c,inbound,send,submit,unix,sweep,tracking}=approvalFixture(t);
  inbound({dialogExpiry:'0s'});
  const {id}=send('原资格'),wire=await submit();
  unix(wire.nativeUuid!,'held');sweep();
  const [notice]=broker.deliveryHealth.peek(room.id,x.id,false,n=>n.kind===approvalKind);
  assert.ok(notice);
  const claim=broker['prepareRoomNotice'](x,notice.id);
  assert.ok(claim);
  const current=()=>runtime['ports'].noticeCurrent!(room.id,x.id,claim.id,claim.attemptId,'submit');
  assert.ok(current());
  if(change==='收件人离房重入'){
    store.rooms.leave(room.id,c.id);
    store.rooms.join(room.id,c.id);
  }else{
    store.updatePeer(x.id,{enabled:false});
    store.updatePeer(x.id,{enabled:true});
  }
  assert.equal(current(),false);
  sweep();
  assert.equal(tracking(id),false);
});
