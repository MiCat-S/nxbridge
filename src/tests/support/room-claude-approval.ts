import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import type {TestContext} from 'node:test';
import {AgyAdapter} from '../../hosts/agy/adapter.js';
import {peerAddress} from '../../hosts/claude/claude-inbox.js';
import type {DeliveryMessage,RoomReceiptToken} from '../../hosts/host-contract.js';
import {openModReadReceipt} from '../../integration/mod/mod-read-receipt.js';
import {MOD_REVISION} from '../../mod-revision.js';
import type {Actor,NativeInbound,Peer} from '../../types.js';
import {fixture} from './broker-fixture.js';

export const oldMod='0000000000000000';
export const approvalKind='room:claude_approval_timeout';

export function approvalFixture(t:TestContext){
  const f=fixture(t),{store,broker,claude}=f;
  t.mock.method(broker,'pump',async()=>{});
  broker.adapters.agy=new AgyAdapter(broker.home,{},async()=>assert.fail('夹具不启动原生后台'));
  broker.installRoomSupport();
  const runtime=broker['roomServices']!.runtime;
  const x=store.updatePeer(f.x.id,{state:'ready',permission:'bypass'}),c=store.updatePeer(f.c.id,{state:'ready'});
  for(const peer of [x,c])store.saveEndpoint({...store.endpoint(peer.id)!,roomCapability:1});
  const room=store.rooms.create([x.id,c.id]),membershipId=store.rooms.membership(room.id,c.id)!.id;
  const actor=(peer:Peer,callId:string):Actor=>{
    const binding=store.bindings.current(peer.id);
    return{host:peer.host,sessionId:peer.sessionId!,memberId:peer.id,callId,
      ...(binding?{binding:{key:binding.key,epoch:binding.epoch}}:{})};
  };
  const send=(callId:string,to=c.id,replyRequired=false)=>store.rooms.accept({roomId:room.id,
    expectedRevision:store.rooms.room(room.id)!.revision,senderId:x.id,callId,body:callId,addressees:[{peerId:to,replyRequired}]}).message;
  const copy=(messageId:string)=>store.rooms.delivery({messageId,membershipId})!;
  const tracking=(id:string)=>!!store.setting<Record<string,unknown>>('roomClaudeApproval:'+id)?.[membershipId];
  const sweep=()=>broker['sweepRoomClaudeApprovals']();
  const inbound=(fields:Partial<NativeInbound>={})=>{
    const permission=fields.permission??'prompting',observedAt=Date.now();
    store.saveEndpoint({...store.endpoint(c.id)!,nativePermission:{permission,observedAt,modeObservedAt:observedAt},
      nativeInbound:{policy:'default',permission,observedAt,...fields}});
  };
  inbound();


  const submit=async(modRevision=MOD_REVISION,beforeSubmit?:()=>void):Promise<DeliveryMessage>=>{
    store.saveEndpoint({...store.endpoint(c.id)!,modRevision});
    const index=claude.delivered.length;
    claude.deliver=async(_peer,_endpoint,wire:DeliveryMessage)=>{
      beforeSubmit?.();
      const allowed=wire.beforeSubmit!();
      assert.ok(typeof allowed==='boolean'?allowed:await allowed);
      wire.senderSnapshot!();
      claude.delivered.push(wire);
      return{state:'unknown',evidence:'写出后等待原生回执'};
    };
    runtime.poll({only:c.id});
    await runtime['jobs'].get(c.id);
    const wire=claude.delivered[index];
    assert.ok(wire,'没有写出预期的 Claude 房间信封');
    return wire;
  };
  const unix=(tokenId:string,status:'held'|'delivered'|'refused'|'expired',from=peerAddress(store.endpoint(c.id)!.address))=>{
    claude.emit('receipt',{type:'control',action:'peer_message_status',orig_msg_id:tokenId,from,status});
  };
  const observe=async(ids:string[],held:boolean,token?:RoomReceiptToken)=>{
    const ep=store.endpoint(c.id)!;
    const credential=await openModReadReceipt(broker.home,broker.home,{pid:ep.pid!,
      record:{sessionId:c.sessionId!,cwd:c.cwd,procStart:ep.procStart!},
      native:{pid:ep.pid!,parentPid:1,name:'claude',startedAt:ep.procStart!}},ep.modRevision);
    const result=await broker.dispatch('observe',{actor:actor(c,randomUUID()),credential,message_id:ids.at(-1),
      message_ids:ids,state:'observed',...(held?{admission:'approval_required'}:{}),room_receipt:token}) as {recorded:boolean};
    return result.recorded;
  };
  return{...f,x,c,room,runtime,actor,send,copy,tracking,sweep,inbound,submit,unix,observe};
}
