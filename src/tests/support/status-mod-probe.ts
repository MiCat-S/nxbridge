import type {DeliveryHealth} from '../../broker/health/delivery.js';
import {modIntegrationIssue,staleModStatus} from '../../broker/health/mod-status.js';
import {reloadAction,recordReloadAttempt,reloadStatusView,type ModReloadEvidence} from '../../integration/mod/mod-reload.js';
import {observeReloadEligibility,type ModReloadRecord} from '../../integration/mod/mod-reload-ledger.js';
import {MOD_REVISION} from '../../mod-revision.js';
import type {Store} from '../../storage/store.js';
import type {Peer} from '../../types.js';

const turns:Record<string,string>={dirtyTurn:'one',cleanTurn:'one',secondTurn:'two',thirdTurn:'three'};


export class StatusModProbe {
  private evidence?:ModReloadEvidence;
  private closed=false;
  private busy=false;
  private blocked=false;
  private legacy=false;
  private explicit=false;
  private key='modReload:2';
  restart?:number;
  constructor(private store:Store,private notices:DeliveryHealth){}
  reset(){
    this.store.deleteSetting(this.key);
    this.evidence=this.restart=undefined;
    this.busy=this.blocked=this.closed=this.legacy=this.explicit=false;
  }
  private offer(){
    return reloadAction(this.store,'2',this.evidence,MOD_REVISION);
  }
  private result(kind:'manual_required'|'unavailable'){
    const id=this.offer()?.attemptId;
    if(!id)return;
    const at=Date.now();
    for(const action of ['reserve',kind] as const)
      recordReloadAttempt(this.store,'2',id,MOD_REVISION,this.evidence,at,{kind:action,completed_at:at});
  }
  observe(event:string,paused:boolean,managed:boolean){
    const now=Date.now(),turnId=turns[event];
    switch(event){
      case'mod_stale':

        this.evidence??={since:now-30000,scope:'window',legacyOnly:this.legacy};break;
      case'noSelfReload':case'noReload':
        this.legacy=true;
        if(this.evidence){
          this.store.deleteSetting(this.key);

          if(event==='noReload'){
            this.evidence.legacyOnly=false;this.result('unavailable');
          }
          this.evidence.legacyOnly=true;
        }
        break;
      case'mod_action':this.explicit=true;break;
      case'pluginLoaded':{
        const busy=this.busy;this.reset();this.busy=busy;break;
      }
      case'pluginBusy':this.busy=true;break;
      case'verifiedIdle':this.busy=false;if(this.blocked)this.result('manual_required');break;
      case'closeGate':case'openGate':this.closed=event==='closeGate';break;
      case'pluginBlocked':
        this.blocked=true;
        if(!this.busy)this.result('manual_required');
        break;
      case'modOffer':this.offer();break;
      case'managedRestart':if(managed)this.restart=now;break;
    }
    if(!this.evidence)return;
    if(turnId&&event!=='dirtyTurn')this.busy=false;
    const record=this.store.setting<ModReloadRecord>(this.key);
    if(record&&!this.legacy)observeReloadEligibility(this.store,'2',record,now,this.evidence,
      this.closed||paused?undefined:0,this.busy,turnId?{turnId,completedAt:now}:undefined);
  }
  read(peer:Peer,paused:boolean){
    const held=this.closed||this.busy||paused,now=Date.now();
    const wire=reloadStatusView(this.store,peer,this.evidence,MOD_REVISION,false,now,held);
    const issues=[];
    if(this.evidence){
      const {row}=staleModStatus(this.store,this.notices,peer,this.evidence,now,()=>held);
      issues.push(modIntegrationIssue(peer,'mod_stale',row,false,now));
      if(this.explicit)issues.push(modIntegrationIssue(peer,'mod_action',row,false,now));
    }
    return{wire,issues};
  }
}
