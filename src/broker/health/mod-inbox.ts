import {holdReloadClock,holdsInbox,reloadRecord,type SettingStore} from '../../integration/mod/mod-reload-ledger.js';
import {BridgeError} from '../../shared/errors.js';
import type {Store} from '../../storage/store.js';
import type {Endpoint,Peer} from '../../types.js';
import type {DeliveryHealth} from './delivery.js';

export const compactKey=(id:string)=>'modCompact:'+id;
type Native=Pick<Endpoint,'pid'|'procStart'>;
export class ModMergeBusy extends BridgeError {
  readonly model_message:string;
  constructor(name:string){
    super('peer_releasing',name+'（Claude）还有一项正在进行的操作（比如插件重载或压缩上下文）没结束，这次先不合并，以免打断它。一两分钟后再试一次就行。');
    this.model_message='Merge refused for '+name+' (Claude). Plugin reload or compaction is still in progress. Retry in 1-2 min.';
  }
}
const markerKey=(id:string)=>'modMarkerUntil:'+id;
const nativeKey=(native?:Native)=>native?.pid&&native.procStart?'modInboxUntil:'+JSON.stringify([native.pid,native.procStart]):undefined;
export function markerUntil(store:SettingStore,id:string,native?:Native){
  const key=nativeKey(native);
  return Math.max(store.setting<number>(markerKey(id))??0,key?store.setting<number>(key)??0:0);
}
export const modDeliveryHeld=(store:SettingStore,id:string)=>!!store.setting(compactKey(id))||holdsInbox(reloadRecord(store,id,Date.now()));



export function holdMarkerWrite(store:SettingStore&Pick<Store,'bindings'>,id:string,deadline:number,native?:Native){
  const now=Date.now(),until=now+Math.ceil(deadline-performance.now())+200;
  for(const key of [markerKey(id),nativeKey(native)])if(key&&(store.setting<number>(key)??0)<until)store.setSetting(key,until);
  holdReloadClock(store,id,now,until);
  if(native?.pid&&native.procStart)for(const other of store.bindings.activePeerIds('claude')){
    if(other===id)continue;
    const binding=store.bindings.current(other);
    if(binding?.pid===native.pid&&binding.procStart===native.procStart)holdReloadClock(store,other,now,until);
  }
}



class InboxWrites {
  gateChanged?:()=>void;
  private readonly active=new Set<{id:string;native:Native;deadline:number}>();
  private readonly revisions=new Map<string,number>();
  constructor(private store:Store){}
  revision(id:string){
    if(!this.revisions.has(id))this.revisions.set(id,0);
    return this.revisions.get(id)+':'+markerUntil(this.store,id,this.store.bindings.current(id));
  }
  changed(id:string){
    const n=this.revisions.get(id);
    if(n!==undefined)this.revisions.set(id,n+1);
  }
  submit({peerId:id,pid,procStart}:Endpoint,deadline=performance.now()+3000){
    const write={id,native:{pid,procStart},deadline};
    this.active.add(write);
    this.changed(id);
    this.gateChanged?.();
    return ()=>{if(this.active.delete(write))this.gateChanged?.();};
  }
  held(id:string,native?:Native){
    return markerUntil(this.store,id,native)>Date.now()||this.writing(id,native);
  }
  writing(id:string,native?:Native){
    for(const write of this.active){
      if(native?.pid&&native.procStart&&write.native.pid&&write.native.procStart
        ?native.pid===write.native.pid&&native.procStart===write.native.procStart:write.id===id)return true;
    }
    return false;
  }
  merge(from:string,to:string){
    const until=markerUntil(this.store,from);
    if(until>Date.now()&&until>markerUntil(this.store,to))this.store.setSetting(markerKey(to),until);
    this.store.afterCommit('mod_inbox_merge',()=>{
      for(const write of this.active)if(write.id===from)write.id=to;
      this.changed(from);this.changed(to);
    });
  }
  handoff(){
    if(this.active.size)this.store.transaction(()=>{
      for(const {id,native,deadline} of this.active)holdMarkerWrite(this.store,id,deadline,native);
    });
  }
}
const writers=new WeakMap<Store,InboxWrites>();
export function inboxWrites(store:Store){
  let writes=writers.get(store);
  if(!writes)writers.set(store,writes=new InboxWrites(store));
  return writes;
}



export function reloadInboxHeld(store:Store,notices:DeliveryHealth,peer:Peer,endpoint:Endpoint|undefined){
  if(inboxWrites(store).writing(peer.id,endpoint))return true;
  const group=store.cooperationFor(peer.id);
  return !!group&&(group.paused||store.hasSendingDelivery(peer.id,group)||notices.submissionOpen(group.id,peer.id)||
    store.hasReadyDelivery(peer.id,group));
}

export function reloadWindowBusy(endpoint:Endpoint|undefined,legacyOnly=false){
  const health=endpoint?.nativeHealth;

  return !!(!legacyOnly&&(endpoint?.nativeBackground?.tasks||endpoint?.nativeBackground?.crons)||health&&
    (!['ready','failed'].includes(health.state)||health.tools.length||health.humanRequests?.length));
}
