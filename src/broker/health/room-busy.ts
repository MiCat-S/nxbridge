import {randomUUID} from 'node:crypto';
import type {Store} from '../../storage/store.js';
import {dutyKey} from '../../storage/room-busy.js';
import type {Peer} from '../../types.js';
import type {CooperationTips} from '../delivery/cooperation-tips.js';
import {roomAlias} from '../rooms/presentation.js';
import {deliveryHealthKey,type RuntimeNotice} from './contracts.js';
import type {DeliveryHealth} from './delivery.js';
import type {NoticeRef} from './group-health-notices.js';
import {busyReplyText} from './group-health-text.js';
import type {ApplyChange} from './refresh.js';

const kind='busy_unanswered';
const isBusyReply=(notice:RuntimeNotice)=>notice.kind==='room:health:'+notice.subjectId+':'+kind;


export function busyReplyResolved(store:Store,recipient:string){
  let open:Set<string>|undefined;
  return (notice:RuntimeNotice)=>isBusyReply(notice)&&
    !(open??=new Set(store.rooms.replyDuties({waitingMemberId:recipient}).map(dutyKey))).has(notice.factKey!);
}


export function projectBusyReplies(store:Store,delivery:DeliveryHealth,cooperation:CooperationTips,
  roomId:string,subject:Peer,peers:(include:(id:string)=>boolean)=>{peer:Peer;scope:string}[],
  previous:NoticeRef[],now:number,apply:ApplyChange):NoticeRef[]{
  const prior=new Map(previous.filter(n=>n.kind===kind).map(n=>[n.fact,n]));
  const waits=cooperation.roomWaits(store.peer(subject.id),prior.size>0,now);
  if(!waits.length)return[];
  const recipients=new Set(waits.flatMap(({tip,duty})=>tip?[duty.waitingMemberId]:[]));
  const scopes=new Map(recipients.size?peers(id=>recipients.has(id)).map(({peer,scope})=>[peer.id,scope]):[]);
  const notices:NoticeRef[]=[],saved=new Map<string,Map<string,RuntimeNotice>>();
  let alias:string|undefined;
  for(const {key,duty,tip} of waits){
    const target=duty.waitingMemberId,scope=scopes.get(target),old=prior.get(key);
    if(old){
      let records=saved.get(target);
      if(!records){
        const ledger=store.setting<{notices:RuntimeNotice[]}>(deliveryHealthKey(roomId,target));
        records=new Map(ledger?.notices.map(n=>[n.id,n]));saved.set(target,records);
      }
      const record=records.get(old.id);

      if(record?.admitted||record?.state==='denied'&&record.error!=='condition resolved before delivery'&&record.error!=='notice scope changed'){
        notices.push(old);continue;
      }
    }
    if(!scope||!tip)continue;
    if(alias===undefined){
      const name=roomAlias(store,roomId,subject.id);
      alias=Buffer.byteLength(name)<=64?name:subject.id;
    }
    const message=busyReplyText(alias,duty.messageId,duty.observedAt,now);
    const pending=old&&old.scope===scope&&delivery.get(roomId,target,old.id);
    if(old&&pending&&pending.issueKey===tip){
      notices.push(old);
      if(pending.message!==message)delivery.updatePending(roomId,target,old.id,message,scope,key,undefined,apply);
      continue;
    }
    const id='group-health:'+randomUUID();
    apply(()=>{
      const queued=delivery.enqueue(roomId,target,{id,kind:'room:health:'+subject.id+':'+kind,source:'pair_anomaly',
        state:'pending',scope,subjectId:subject.id,subjectSession:{id:subject.id,sessionId:subject.sessionId!},
        factKey:key,issueKey:tip,message,tier:3,wake:false,retainUntilReconciled:true});
      if(queued){
        notices.push({id,kind,target,scope,fact:key});
        store.event('health.group.alert',{groupId:roomId,memberId:subject.id,recipient:target,kind},[subject.id,target]);
      }
    });
  }
  return notices;
}


export function busyReplyView(store:Store,cooperation:CooperationTips,recipient:string){
  const bySubject=new Map<string,Map<string,string>>();
  return (notice:RuntimeNotice)=>{
    if(!isBusyReply(notice))return true;
    if(!notice.subjectId||!notice.factKey||!notice.issueKey||notice.admitted&&!notice.submissionOpen)return false;
    let active=bySubject.get(notice.subjectId);
    if(!active){
      const worker=store.getPeer(notice.subjectId);
      if(!worker)return false;
      active=new Map(cooperation.roomWaits(worker).flatMap(({key,tip,duty})=>
        tip&&duty.waitingMemberId===recipient?[[key,tip] as const]:[]));
      bySubject.set(notice.subjectId,active);
    }
    return active.get(notice.factKey)===notice.issueKey;
  };
}
