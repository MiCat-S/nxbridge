import assert from 'node:assert/strict';
import crypto,{randomUUID} from 'node:crypto';
import {syncBuiltinESMExports} from 'node:module';
import test,{type TestContext} from 'node:test';
import {setImmediate} from 'node:timers/promises';
import {RoomRuntime,type NativeRoomContext} from '../broker/rooms/runtime.js';
import {batchKey,claimRoomBatch,resolveRoomReceiptByToken,withdrawRoomBatch,
  type BatchReceipt,type RoomBatchTarget} from '../broker/rooms/batch-receipt.js';
import type {RoomReceiptToken} from '../hosts/host-contract.js';
import {codexRoomHookIdentities} from '../shared/codex-room-hook-frame.js';
import {DeliveryError} from '../shared/errors.js';
import {Store} from '../storage/store.js';
import {modelTraces} from './support/model-traces.js';
import {registration} from './support/registration.js';

interface Frame {
  channel:'codex'|'hook'|'claude'|'legacy'|'agy';
  route:string;
  ledger:{first:string;second:string;other:string;token:string;attempt:number};
}

const first='deadbeef-1111-4000-8000-000000000001',second='deadbeef-2222-4000-8000-000000000002';
const hook={toolUseId:'tool',turnId:'turn',carrier:'mcp' as const};
function setup(t:TestContext,channel:Frame['channel']){
  const store=new Store(':memory:');
  t.after(()=>store.close());
  const host=channel==='hook'?'codex':channel==='legacy'?'claude':channel;
  const sender=store.register(registration('codex','sender')),other=store.register(registration('codex','other'));
  const peer=store.register(registration(host,'member',{state:'ready'}));
  const room=store.rooms.create([sender.id,peer.id,other.id]),endpoint=store.endpoint(peer.id)!;
  const membershipId=store.rooms.membership(room.id,peer.id)!.id,otherId=store.rooms.membership(room.id,other.id)!.id;
  const target:RoomBatchTarget={membershipId,sessionId:peer.sessionId!,transport:host,epoch:endpoint.epoch,
    bindingEpoch:endpoint.bindingEpoch,agyKind:host==='agy'?'prompt':undefined};

  for(const id of [first,second]){
    const stub=t.mock.method(crypto,'randomUUID',()=>id);
    syncBuiltinESMExports();
    try{
      const {message}=store.rooms.accept({roomId:room.id,senderId:sender.id,expectedRevision:room.revision,callId:id,body:'原文',
        addressees:[{peerId:peer.id,replyRequired:false}]});
      assert.equal(message.id,id);
    }finally{stub.mock.restore();syncBuiltinESMExports();}
  }
  const copy=(messageId:string,member=membershipId)=>store.rooms.delivery({messageId,membershipId:member})!;
  const claim=(anchor:string)=>{
    const token={id:randomUUID(),anchor};
    claimRoomBatch(store,target,anchor===first?[copy(first),copy(second)]:[copy(second)],token);
    return token;
  };
  const issued=(anchor:string,member=membershipId)=>store.setting<Record<string,BatchReceipt>>(batchKey(anchor))?.[member];

  let finish!:()=>void;
  const waiting=new Promise<void>(resolve=>{finish=resolve;});
  const runtime=new RoomRuntime(store,{deliver:async(_peer,_endpoint,wire)=>{
    assert.ok(await wire.beforeSubmit!());
    await waiting;
    return{state:'expired',evidence:'提交前过期'};
  }},{allowed:()=>true,recover:async()=>{},body:m=>m.body,wake:()=>{},wakeCodex:async()=>false,codexDirectCapable:()=>true,
    codexTransport:()=>({
      injectionState:async()=>({thread:{id:target.sessionId,cwd:peer.cwd,status:{type:'idle'},turns:[]},
        history:{status:'supported',complete:true,receipts:[],calls:[]}}),
      inject:async()=>{await waiting;throw new DeliveryError('room_turn_unneeded','提交前取消');},
      continueInjected:async()=>assert.fail('未提交不能启动原生续跑'),
    })});
  const begin=async()=>{
    runtime.poll({only:peer.id});
    while(!issued(first)&&!runtime.handoffReady())await setImmediate();
    return{id:issued(first)!.id,anchor:first};
  };
  const rollback=async()=>{
    finish();
    while(!runtime.handoffReady())await setImmediate();
  };
  return{store,room,peer,runtime,endpoint,target,other,otherId,membershipId,copy,claim,issued,begin,rollback};
}

for(const [name,frames] of modelTraces<Frame>('deliveryBatch'))test('房间批次回执轨迹 '+name,async t=>{
  const {channel}=frames[0]!.state;
  const {store,room,peer,runtime,endpoint,target,other,otherId,membershipId,copy,claim,issued,begin,rollback}=setup(t,channel);
  const frame=channel==='hook'?[...codexRoomHookIdentities(runtime.codexHookOriginals(peer,hook,8192,()=>true,true)!)][0]:undefined;
  const original=frame?.token??(frames.some(f=>f.event==='cancel'||f.event==='unsent')?await begin():claim(first));
  let route='active',next:RoomReceiptToken|undefined;
  const receipt=(event:string)=>{
    const fresh=event==='fresh',token=fresh?next!:original;
    const ids=token.anchor===second?[second]:[first,second];
    const common=first.slice(0,8);
    const variants:Record<string,string[]>={partial:[first],reverse:[second,first],duplicate:[common,common],
      ambiguous:[common,second],tooShort:[first.slice(0,7),second],short:ids.map(id=>id.slice(0,10))};
    const messageId=event==='tail'||event==='historyTail'?second:token.anchor;
    const proof={turnId:hook.turnId,itemId:'item',messageId,roomReceipt:event==='wrongToken'?{...token,id:token.id.slice(0,8)}:
      event==='wrongAnchor'?{...token,anchor:second}:token};
    const history=event==='history'||event==='historyTail';
    const context:NativeRoomContext={sessionId:event==='wrongSession'?'wrong':target.sessionId,
      epoch:event==='wrongEpoch'?'different':endpoint.epoch,wholeBatch:true,messageIds:variants[event]??ids,
      durable:history||channel==='agy'||channel==='hook'};
    if(channel==='hook'){
      if(event!=='wrongKind')context.hookFrame={...frame!,carrier:hook.carrier};
      if(!history)context.currentTask=true;
    }
    if(channel==='agy')context.agyKind=event==='wrongKind'?'midturn':'prompt';
    if(channel==='agy'||channel==='claude')context.strictBatch=true;
    if(event==='wrongBinding')store.saveEndpoint({...endpoint,bindingEpoch:'foreign'});
    const result=runtime.observed(event==='wrongMember'?other:event==='wrongHost'?{...peer,host:'claude'}:peer,proof,context);
    if(event==='wrongBinding')store.saveEndpoint(endpoint);
    if(event.startsWith('wrong')||route==='rejoined'||!fresh&&next)assert.equal(result,false,event);
  };
  for(const {event,state} of frames){
    switch(event){
      case 'init':break;
      case 'claimOther':
        claimRoomBatch(store,{membershipId:otherId,transport:'codex',epoch:other.sessionId!,sessionId:other.sessionId!},
          [copy(first,otherId)],{id:randomUUID(),anchor:first});
        break;
      case 'readOther':store.rooms.transition(copy(first,otherId),'contextObserved');break;
      case 'readFirst':store.rooms.transition(copy(first),'contextObserved');break;
      case 'queueSecond':store.rooms.transition(copy(second),'runtimeQueued',{expected:copy(second)});break;
      case 'lost':
        for(const id of [first,second])if(copy(id).state==='sending')store.rooms.transition(copy(id),'unknown',{expected:copy(id)});
        break;
      case 'rotate':store.deactivate(peer.id);store.saveEndpoint({...endpoint,epoch:'next'});route='rotated';break;
      case 'rebind':store.saveEndpoint({...endpoint,bindingEpoch:'replacement'});route='rebound';break;
      case 'rejoin':
        store.rooms.leave(room.id,peer.id);store.rooms.join(room.id,peer.id);route='rejoined';
        assert.notEqual(store.rooms.membership(room.id,peer.id)?.id,membershipId);
        break;
      case 'cancel':case 'unsent':
        if(next)assert.equal(store.transaction(()=>withdrawRoomBatch(store,membershipId,original)),false);
        else await rollback();
        if(channel==='claude')assert.deepEqual(resolveRoomReceiptByToken(store,original.id,membershipId),
          state.ledger.token==='T1'?original:undefined);
        break;
      case 'expire':store.rooms.transition(copy(second),'expired',{expected:copy(second)});break;
      case 'retrySame':next=claim(first);break;
      case 'retryTail':next=claim(second);break;
      default:receipt(event);
    }
    const a=issued(first),b=issued(second);
    const token=a?.id===original.id?'T1':a?'T2A':b?'T2B':'none';
    if(state.ledger.other==='sending')assert.ok(issued(first,otherId));
    assert.deepEqual({channel,route,ledger:{first:copy(first).state,second:copy(second).state,
      other:copy(first,otherId).state,attempt:copy(second).attempts,token}},state,event);
  }
});
