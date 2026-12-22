import {serviceTierNotice} from '../../hosts/codex/codex-service-tier.js';
import {QUIET_MS} from '../../shared/status-visibility.js';
import type {Peer} from '../../types.js';
import type {PartnerProfileIntent} from './partner-profile.js';


export interface TierReport {
  since?:number;
  saved?:string;
  done?:true;
}


export function observeTier(peer:Peer,intent:PartnerProfileIntent,saved:string|null|undefined,appliedAt=intent.at):boolean{
  if(peer.host!=='codex'||intent.status!=='applied'||intent.reference)return false;
  const previous=intent.tier;
  if(saved==null&&(previous||intent.requested.serviceTier===undefined))return false;
  const value=saved??undefined;
  const settled=previous?.done||value!==undefined&&!serviceTierNotice(intent.requested.serviceTier,value);
  const next:TierReport=settled?{saved:value,done:true}:{saved:value,since:previous?.since??appliedAt};
  if(previous&&previous.saved===next.saved&&previous.since===next.since&&previous.done===next.done)return false;
  intent.tier=next;
  return true;
}

export function tierDetails(peer:Peer,intent:PartnerProfileIntent|undefined,diagnostics=false,now=Date.now()){
  if(peer.host!=='codex'||!intent||intent.status!=='applied'||intent.reference)return {};
  const {tier,requested}=intent;
  const saved=tier?.saved??peer.serviceTier;
  const detail=serviceTierNotice(requested.serviceTier,saved);
  if(!detail)return {};
  const age=now-(tier?.since??intent.at);
  return {
    ...(!tier?.done&&age>=0&&age<QUIET_MS?{tier_notice:detail}:{}),
    ...(diagnostics?{tier_diagnostic:{...detail,saved}}:{}),
  };
}
