import type {Store} from '../../storage/store.js';
import type {Room,RoomDelivery} from '../../shared/room-model.js';
import type {Peer} from '../../types.js';
import type {DeliveryHealth} from '../health/delivery.js';
import type {RuntimeNotice} from '../health/contracts.js';
import {currentMemberEndpoint,memberToolName} from './member-facts.js';
import {roomAlias} from './presentation.js';

export const isRetryPickup=(notice:RuntimeNotice)=>notice.kind==='room:retry_pickup';
export const retryPrefix='retry-pickup:';
const noticeId=(copy:RoomDelivery)=>retryPrefix+copy.membershipId+':'+copy.messageId;
const pickupText=(store:Store,peer:Peer,id:string)=>
  `Message ${id} may not have reached you. Read it with ${memberToolName(store,peer,'read_messages')} (message_ids=["${id}"]).`;

type Status='registered'|'already_registered'|'already_delivered'|'unavailable';
const unavailable=(message:string)=>({status:'unavailable' as const,message});
const delivered=(message:string)=>({status:'already_delivered' as const,message});


function settled(store:Store,copy:RoomDelivery,existing=false){
  if(copy.state==='contextObserved')return delivered('已确认读到原文，无需提醒。');
  if(copy.state==='responded'||copy.repliedAt!==null)return delivered('已答复，无需提醒。');
  if(!copy.addressed||copy.eligibility!=='ready'||copy.state==='expired')
    return unavailable('原件未向该成员发布、已取消或已过期，请向原发件人核对。');
  const facts=store.rooms.pickupFacts(copy);
  if(!facts||facts.missing)return unavailable('原文或引用快照已不可用，请向原发件人核对。');
  if(facts.linked)return delivered('已关联答复，无需提醒。');
  if(facts.resolution||!facts.open)return unavailable('原任务已结清或话题已关闭，请核对房间历史。');
  if(facts.registered===false||existing&&!facts.registered)
    return unavailable('此前的提醒已经撤销，请与原收件人手动核对。');
  if(copy.state!=='unknown'&&copy.state!=='refused')
    return unavailable('原件正在投递、排队或等待放行，请用 nxbridge status 查看进度。');
  return facts.registered?'registered':undefined;
}


export function currentRetryText(store:Store,peer:Peer,membershipId:string,id:string):string|undefined{
  const prefix=retryPrefix+membershipId+':';
  if(!id.startsWith(prefix))return;
  const messageId=id.slice(prefix.length);
  const copy=store.rooms.deliveryFor(messageId,peer.id);
  if(!copy||copy.membershipId!==membershipId||settled(store,copy,true)!=='registered')return;
  return pickupText(store,peer,messageId);
}

export function retryRoom(store:Store,health:DeliveryHealth,room:Room,messageId:string,enabled:(id:string)=>boolean,
  held:(peer:Peer)=>boolean,enqueue:(peer:Peer,id:string,message:string)=>boolean){
  const recipients=store.rooms.deliveries(messageId).filter(copy=>copy.addressed).map(copy=>{
    const member_id=copy.peerId,peer=store.getPeer(member_id);
    const current=store.cooperationFor(member_id);
    const same=current?.id===room.id&&current.membershipId===copy.membershipId;
    const label=peer&&same?roomAlias(store,room.id,member_id):member_id;
    const result=(status:Status,message:string)=>({member_id,status,message:label+'　'+message});
    const done=settled(store,copy);
    if(done&&done!=='registered')return result(done.status,done.message);
    if(!same||!peer||!['root','fork'].includes(peer.kind))
      return result('unavailable','原收件人已离房或身份已变，请与原收件人手动核对。');
    if(room.paused)return result('unavailable',`房间已暂停。请先运行 nxbridge room resume --room ${room.id}，再运行 nxbridge retry ${messageId}。`);
    if(!enabled(member_id))return result('unavailable','该成员或宿主已停用，请在原窗口重新启用后再试。');
    const endpoint=currentMemberEndpoint(store,peer);
    if(!endpoint||held(peer))return result('unavailable','原窗口暂不可用，请用 nxbridge status 核对连接和暂停状态，恢复后再试。');
    const id=noticeId(copy),previous=health.noticeState(room.id,member_id,id);
    const hint=peer.host==='codex'&&endpoint.daemon?'如未收到，请在原 Codex 窗口输入 nxbridge pickup。':
      `如未收到，请在原窗口用 ${memberToolName(store,peer,'read_messages')} 读取 ${messageId}。`;
    if(previous==='denied'||!previous&&done==='registered')return result('unavailable','此前的提醒已失效或被拒收。'+hint);
    if(previous)return result('already_registered','已登记过按编号读取的提醒，未重复发送。'+hint);
    if(!enqueue(peer,id,pickupText(store,peer,messageId)))return result('unavailable','未能登记提醒。'+hint);
    store.rooms.registerPickup(copy);
    return result('registered','已登记按编号读取的提醒，尚未确认已读。'+hint);
  });
  return{room_id:room.id,message_id:messageId,recipients};
}
