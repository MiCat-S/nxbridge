

const hostUpdate='host_update_unverified';
const hostText='Claude 程序在本窗口运行期间已更新，nxbridge 无法核验本窗口身份，请关闭并重新打开本窗口（/resume 可回到原会话）。重新加载插件无效。';
const transportText='消息回执连续失败，搭档可能以为你没看到它的消息，消息保留原状态。';
export class ReceiptHealth {
  constructor(pending=()=>false){
    this.pending=pending;
    this.failures=this.revision=this.fault=0;
    this.observeRetries=[];
    this.active=new Set();
  }

  snapshot(){return this.cause;}
  restore(cause){
    if(!cause||this.failures||this.retired)return;
    if(cause==='host_update')this.failed({code:hostUpdate});
    else if(cause==='receipts'){this.failures=2;this.failed({});}
  }
  get cause(){return this.code===hostUpdate?'host_update':this.failures>=3?'receipts':undefined;}
  get outstanding(){return this.observeRetries.length+this.active.size+Number(this.pending());}
  begin(kind='inFlight'){
    const ticket={fault:this.fault,kind};
    this.active.add(ticket);this.revision++;
    return ticket;
  }
  finish(ticket,ok){
    if(!this.active.delete(ticket))return;
    this.revision++;
    if(ok&&ticket.fault===this.fault)this.recovered(this.revision);
  }
  failed(error){
    this.lastError=error;this.failures++;this.fault++;this.revision++;
    if(this.code!==hostUpdate){
      this.code=error?.code;
      if(this.cause)this.text=this.code===hostUpdate?hostText:error?.user_text??transportText;
    }
    this.changed?.();
  }
  recovered(revision){
    if(this.retired||this.code===hostUpdate||revision!==this.revision||this.outstanding)return;
    this.failures=0;this.code=this.text=this.told=this.lastError=undefined;
    this.changed?.();
  }
  queue(payloads,now=Date.now()){
    this.revision++;
    for(const payload of payloads)this.observeRetries.push({payload,at:now});
    if(this.observeRetries.length>32)this.observeRetries.splice(0,this.observeRetries.length-32);
  }
  expire(now=Date.now()){
    const kept=this.observeRetries.filter(item=>now-item.at<=600_000);
    if(kept.length!==this.observeRetries.length){this.observeRetries=kept;this.revision++;}
  }
  take(now=Date.now()){
    this.expire(now);
    const items=this.observeRetries.splice(0);
    if(items.length)this.revision++;
    return items.map(({payload})=>({payload,ticket:this.begin()}));
  }
  rebind(changed){
    this.revision++;
    this.observeRetries=[];
    for(const entry of this.active)if(changed||!['terminal','inFlight'].includes(entry.kind))this.active.delete(entry);
  }
}


export class NoticeFault {
  fail(id,text,denied=false){this.current={id,text,denied};}
  submitted(fault,id){if(fault===this.current&&fault?.id===id)this.current=undefined;}
  reconcile(fault,notices){
    if(!Array.isArray(notices)||notices.some(row=>!row?.id))return;
    const ids=new Set(notices.map(row=>row.id));
    if(fault===this.current&&fault&&!ids.has(fault.id))this.current=undefined;
    return ids;
  }
}

export class StatusPoll {
  strikes=0;
  start(health){
    return {health,revision:health.outstanding?undefined:health.revision};
  }
  settle(ticket,status){
    if(ticket.health.retired||ticket.revision!==undefined&&ticket.health.revision!==ticket.revision)return;
    if(typeof status?.paired!=='boolean'&&status?.room===undefined&&status?.disabled!==true){this.strikes++;return;}
    this.strikes=0;

    if(status.self&&!status.disabled)ticket.health.recovered(ticket.revision);
  }
}

export function localStatus({off,native,user,context,receipt,notice,unreachable,info}){
  return off??native??user??context??receipt??(!notice?.denied?notice?.text:undefined)??unreachable??info??notice?.text;
}
