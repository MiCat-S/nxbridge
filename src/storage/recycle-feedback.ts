import type {Store} from './store.js';
import type {Peer} from '../types.js';
import {effectReader,type EffectScope} from './effect-scope.js';
import {PASSIVE_ROOM_COPY_SQL} from '../shared/room-model.js';
import {visibleDelivery} from './room-past-delivery.js';
import {statement} from './sql-statements.js';

const family='codexRecycleFeedback';
const key=(recipientId:string)=>family+':'+recipientId;
export const recycleFeedbackLifetime=5*60_000;



export interface RecycleFeedback {
  incidentId:string;
  groupId:string;
  scope:EffectScope;
  uncertain:{id:string;attempts:number}[];
  toast?:{id:string;at:number;line?:string};
}


export function unconfirmedRecycleMessages(store:Store,groupId:string,recipientId:string,subjectId:string,
  original:readonly {id:string;attempts?:number}[]):RecycleFeedback['uncertain']{
  if(!original.length)return [];
  const sender=store.cooperationFor(recipientId),target=store.cooperationFor(subjectId);
  if(sender?.id!==groupId||target?.id!==groupId)return [];
  const pending=target.membershipId?store.readSnapshot(db=>statement(db,`SELECT d.message_id AS id,d.attempts FROM json_each(?) wanted
      CROSS JOIN message_recipients d ON d.message_id=wanted.value->>'id' AND d.membership_id=?
      JOIN room_messages m ON m.id=d.message_id AND m.sender_membership_id=?
      WHERE d.eligibility='ready' AND d.state IN ('sending','runtimeQueued','unknown')
        AND NOT (${PASSIVE_ROOM_COPY_SQL}) AND ${visibleDelivery}`)
      .all(JSON.stringify(original),target.membershipId,sender.membershipId)):
    store.recycleDeliveryFacts(groupId,subjectId).filter(row=>row.from===recipientId&&['sending','runtimeQueued','unknown'].includes(row.state));
  const attempts=new Map(pending.map(row=>[String(row.id),Number(row.attempts)]));
  return original.flatMap(row=>{
    const current=attempts.get(row.id);
    return current!==undefined&&(row.attempts===undefined||row.attempts===current)?[{id:row.id,attempts:current}]:[];
  });
}

function currentRows(store:Store,recipientId:string,now:number){
  const saved=store.setting<RecycleFeedback[]>(key(recipientId))??[];
  const rows:RecycleFeedback[]=[],visible:RecycleFeedback[]=[];
  for(const row of saved){
    const state=effectReader(store,row.groupId,recipientId).status(row.scope);
    if(state==='cancelled')continue;
    const uncertain=unconfirmedRecycleMessages(store,row.groupId,recipientId,row.scope.subjectId,row.uncertain);
    if(row.uncertain.length&&!uncertain.length)continue;
    const toast=row.toast&&row.toast.at<=now&&now-row.toast.at<recycleFeedbackLifetime?row.toast:undefined;
    if(!toast&&!uncertain.length)continue;
    const current=uncertain.length===row.uncertain.length&&toast===row.toast?row:{...row,uncertain,toast};
    rows.push(current);
    if(state==='ready')visible.push(current);
  }
  return{rows,saved,visible};
}

export function recycleFeedback(store:Store,recipientId:string,now=Date.now()){
  return currentRows(store,recipientId,now).visible;
}
function saveRecycleFeedback(store:Store,recipientId:string,rows:RecycleFeedback[]){
  if(rows.length)store.setSetting(key(recipientId),rows);
  else store.deleteSetting(key(recipientId));
}


export function appendRecycleFeedback(store:Store,recipientId:string,row:RecycleFeedback){
  const {rows}=currentRows(store,recipientId,Date.now());
  if(!rows.some(r=>r.incidentId===row.incidentId))saveRecycleFeedback(store,recipientId,[...rows,row]);
}


export function consumeRecycleFeedback(store:Store,recipientId:string,id:string,now=Date.now()){
  const {rows,visible}=currentRows(store,recipientId,now);
  const row=visible.find(row=>row.toast?.id===id),toast=row?.toast;
  if(!row||!toast?.line)return;
  rows[rows.indexOf(row)]={...row,toast:{id,at:toast.at}};
  saveRecycleFeedback(store,recipientId,rows);
  return{user_text:toast.line,feedback_check:{id,at:toast.at,issued_at:now,expires_at:toast.at+recycleFeedbackLifetime}};
}


export function reconcileRecycleFeedback(store:Store,recipientId:string,now=Date.now()){
  const {rows,saved}=currentRows(store,recipientId,now);
  if(rows.length!==saved.length||rows.some((row,i)=>row!==saved[i]))saveRecycleFeedback(store,recipientId,rows);
}


export function forgetRecycleFeedback(store:Store,peer:Peer){
  store.deleteSetting(key(peer.id));
  const room=peer.host==='codex'&&store.cooperationFor(peer.id);
  if(!room)return;
  for(const id of store.cooperationMembers(room.id)){
    const saved=store.setting<RecycleFeedback[]>(key(id));
    if(saved?.some(r=>r.scope.subjectId===peer.id))saveRecycleFeedback(store,id,saved.filter(r=>r.scope.subjectId!==peer.id));
  }
}

export function pruneRecycleFeedback(store:Store,now=Date.now()){
  const legacy=store.settingKeys('codexRecycleUserLine'),keys=store.settingKeys(family);
  if(!legacy.length&&!keys.length)return;
  store.transaction(()=>{
    for(const old of legacy){

      const raw=store.rawSetting(old);
      let at:number|undefined;
      try{at=raw?JSON.parse(raw)?.at:undefined;}catch{                 }
      if(typeof at!=='number')at=store.settingUpdatedAt(old);
      if(at!==undefined&&at<=now&&now-at<recycleFeedbackLifetime)
        store.event('codex.recycle.feedback_unverified',{at,recipientId:old.slice('codexRecycleUserLine:'.length)});
      store.deleteSetting(old);
    }
    for(const name of keys)reconcileRecycleFeedback(store,name.slice(family.length+1),now);
  },true);
}
