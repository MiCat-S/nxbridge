import {takeoverActualPolicy,takeoverPermissionFields,type AcceptedTakeoverPermission,type TakeoverPermissionEvidence,
  type TakeoverPermissionHold,type TakeoverPermissionState,type TakeoverPermissionView,type TakeoverRestoreIntent,
  type TakeoverRestoreUnavailable} from '../../hosts/takeover-permission.js';

export interface Recipient {pairId:string;id:string;sessionId:string;membershipId?:string|null}
export interface NoticeRef extends Recipient {noticeId:string}
type LegacyRestore =
  | {kind:'queued';requester:Recipient}
  | {kind:'checking';requester?:Recipient;intent:TakeoverRestoreIntent;reported?:NoticeRef};
export interface Choice {
  subject?:{kind?:'room'|'pair';roomId:string;membershipId:string};
  id:string;original:TakeoverPermissionEvidence;final:TakeoverPermissionEvidence;state:TakeoverPermissionState;
  firstSeenAt?:number;at?:number;authorization?:string;
  unavailable?:TakeoverRestoreUnavailable;ambiguous?:true;offers?:NoticeRef[];requestPair?:string;attempt?:number;
  requester?:Recipient;requestMembership?:string|null;
  error?:string;nativeCode?:string;errorPhase?:TakeoverPermissionView['error_phase'];actual?:TakeoverPermissionEvidence;correction?:true;
  restore?:LegacyRestore;submitAt?:number;submitOffset?:number;requestedPairId?:string;noticed?:true;detached?:true;
}
export interface InFlight {
  choice:Choice;
  intent:TakeoverRestoreIntent;
  reported?:NoticeRef|NoticeRef[];
  openedDuringCheck?:true;
  crossed?:true;
  detached?:true;
  probe?:{generation:string;attempts:number;preflightFailures?:number;nextAt:number;pausedUntil?:number;unavailable?:TakeoverPermissionHold['order_unavailable']};
}
export interface PermissionState {
  sessionId:string;
  isolated?:true;
  ignoredLease?:string;
  closing?:{id:string;opened:TakeoverPermissionEvidence;subject?:Choice['subject'];detached?:true};
  choice?:Choice;
  inFlight?:InFlight;
  carry?:Choice;
  carryLease?:string;
  carryOriginal?:TakeoverPermissionEvidence;
  carrySubject?:Choice['subject'];
  accepted?:AcceptedTakeoverPermission;
}

const stamp=(n?:number):n is number=>!!n&&Number.isFinite(n)&&n>0;
export const retryable=(choice:Choice)=>choice.error==='policy_unverified'||choice.error==='restore_not_applied';
export function revoke(choice:Choice):void{
  choice.state=choice.error?'failed':'pending';choice.at=Date.now();
  delete choice.requestPair;delete choice.requester;delete choice.requestMembership;delete choice.authorization;
}


export function migrate(state:PermissionState,written:()=>number):boolean{
  let changed=false,seed:number|undefined;
  const prior=()=>{seed??=written();return stamp(seed)?seed:Date.now();};
  for(const choice of [state.choice,state.carry,state.inFlight?.choice]){
    if(!choice)continue;
    if(!stamp(choice.firstSeenAt)){choice.firstSeenAt=prior();changed=true;}
    if(!stamp(choice.at)){choice.at=prior();changed=true;}
    if(choice.state==='pending'&&choice.error){choice.state='failed';changed=true;}
  }
  for(const slot of ['choice','carry'] as const){
    const choice=state[slot];if(!choice)continue;
    const legacy=choice.restore,requestPair=legacy?.requester?.pairId??choice.requestedPairId;
    const intent=legacy?.kind==='checking'?legacy.intent:choice.submitOffset===undefined?undefined:
      {at:choice.submitAt??0,before:{...choice.final,offset:choice.submitOffset}};
    if(!legacy&&!requestPair&&!intent)continue;
    if(requestPair)choice.requestPair=requestPair;
    if(legacy?.requester?.membershipId)choice.requester=legacy.requester;
    delete choice.restore;delete choice.requestedPairId;delete choice.submitAt;delete choice.submitOffset;changed=true;
    if(intent&&!state.inFlight){
      state.inFlight={choice,intent,detached:choice.detached,...(legacy?.kind==='checking'&&legacy.reported?{reported:legacy.reported}:{})};
      delete choice.detached;delete state[slot];
    }
  }
  const flight=state.inFlight;
  if(flight){
    if(!stamp(flight.intent.at)){flight.intent.at=flight.choice.at??prior();changed=true;}
    if(flight.choice.state!=='restoring'||flight.choice.at!==flight.intent.at){
      flight.choice.state='restoring';flight.choice.at=flight.intent.at;changed=true;
      if(!retryable(flight.choice)){delete flight.choice.error;delete flight.choice.errorPhase;}
    }
  }
  return changed;
}

export const changeView=(choice:Choice,flight?:InFlight):TakeoverPermissionView=>({
  change_id:choice.id,state:choice.state,changed_fields:takeoverPermissionFields(choice.original.policy,choice.final.policy),
  first_seen_at:choice.firstSeenAt,at:choice.at,
  restore_available:!choice.unavailable&&!choice.ambiguous&&!flight?.openedDuringCheck&&choice.error!=='restore_attribution_unconfirmed',
  ...(choice.unavailable?{restore_unavailable_reason:choice.unavailable}:{}),
  ...(choice.error?{error_code:choice.error}:{}),...(choice.errorPhase?{error_phase:choice.errorPhase}:{}),
  ...(choice.nativeCode&&/^-[0-9]{1,10}$/.test(choice.nativeCode)?{native_code:choice.nativeCode}:{}),
  ...(choice.actual?{actual_policy:takeoverActualPolicy(choice.actual.policy)}:{}),...(choice.correction?{correction:true}:{}),
  ...(retryable(choice)&&(choice.state==='restore_pending'||choice.state==='restoring')?{retrying:true}:{}),
});


export function permissionVisibility(view:TakeoverPermissionView|undefined,hold:TakeoverPermissionHold|undefined,now:number){
  const waiting=hold&&now-hold.at>=300000;
  const hint=waiting?(hold.overlap?'overlap':'order'):view?.retrying?'retrying':view?.state==='failed'?'failed':
    view?.state==='pending'?(view.restore_available?'info':'manual'):view?.state==='restore_pending'?'restore_pending':
    view?.state==='restoring'||!view&&hold?'restoring':'';
  const info=hint==='info'||hint==='manual',auto=hint==='restore_pending'||hint==='restoring';
  const owner=!hint?'':info||auto?'auto':'user';
  const since=waiting?hold.at:auto||view?.retrying?view?.at??hold?.at??0:0;
  const quiet=info?now-(view?.first_seen_at??now)>=3600000:auto&&now-since<300000;
  return {owner,quiet,since,hint,priority:owner==='user'?50:info?175:auto?165:0,
    bar:!owner||quiet?'':owner==='user'?'user':'info'} as const;
}
