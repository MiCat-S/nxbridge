import type {ProfileSources} from '../profiles/frozen-profile.js';
import type {ProviderPause} from '../health/provider-pause.js';
import {providerPauseWaiting} from '../health/provider-pause.js';
export {providerPauseWaiting,type ProviderPause};

export interface AgyTurnFailure {
  code:string;
  entry?:import('../../shared/launch-entry.js').LaunchEntryIssue;
  httpStatus?:number;
  upstreamStatus?:string;
  model?:string;
  profileSource?:ProfileSources['model'];
  partial:boolean;
  phase?:'open'|'turn';
  at:number;
  retryAfterMs?:number;
  authNeedsLogin?:true;
  customLogin?:true;
  turnId?:string;
}

const TRANSIENT_DELAYS=[60000,300000,900000] as const;
const transientDelay=(attempts:number)=>TRANSIENT_DELAYS[Math.min(attempts-1,TRANSIENT_DELAYS.length-1)]!;


export interface AgyProviderReview {sessionId:string;turnId:string;boundary:string|null}
export const AGY_PROVIDER_REVIEW='A provider error interrupted an earlier turn. Work may already be done. Check the conversation, latest instructions, tool results, files and sent replies first. Continue only verified unfinished work. Never repeat completed actions or actions with uncertain outcomes.';


export function agyTransientProviderFailure({code,httpStatus,upstreamStatus}:AgyTurnFailure):boolean{
  return code==='agy_provider_error'&&
    (httpStatus===undefined||httpStatus===408||httpStatus>=500&&![501,505,511].includes(httpStatus))&&
    (!upstreamStatus||['UNKNOWN','INTERNAL','UNAVAILABLE','DEADLINE_EXCEEDED','MODEL_CAPACITY_EXHAUSTED','PREFILL_QUEUE_OVERLOADED'].includes(upstreamStatus));
}


export function agyLegacyTransientPause(failure:AgyTurnFailure|undefined,pause:ProviderPause|undefined):ProviderPause|undefined{
  if(pause?.kind!=='provider_error'||pause.released||pause.resumeAt!==undefined||!failure?.partial||
    failure.phase!=='turn'||failure.at!==pause.observedAt||failure.turnId!==pause.failureTurnId||!agyTransientProviderFailure(failure))return;
  return{...pause,resumeAt:pause.observedAt+transientDelay(pause.attempts)};
}

export const agyAuthPending=(pause:ProviderPause|undefined)=>pause?.kind==='auth_required'&&!pause.released;
export const agyPauseBlocks=(pause:ProviderPause|undefined,now=Date.now())=>agyAuthPending(pause)||providerPauseWaiting(pause,now);


export function agyReconfigurationPending(failure:Partial<AgyTurnFailure>|undefined,pause:ProviderPause|undefined):boolean{
  return failure?.code==='agy_session_not_found_after_reconfig'&&failure.phase==='open'&&
    pause?.kind==='unconfirmed'&&pause.observedAt===failure.at&&!pause.released&&pause.resumeAt===undefined;
}


export function agyFailurePause(failure:AgyTurnFailure,fingerprint:string,previous?:ProviderPause,prior?:AgyTurnFailure){
  if(!previous||!agyAuthPending(previous))return providerPauseFor(failure,fingerprint,previous);
  const attempts=previous.attempts+1,observedAt=failure.at;
  if(prior?.authNeedsLogin)failure.authNeedsLogin=true;
  return{...previous,attempts,observedAt,configFingerprint:fingerprint,authSince:previous.authSince??previous.observedAt,
    resumeAt:observedAt+agyAuthRetryDelay(attempts,failure.authNeedsLogin)};
}

export function agyRetryAt(nextAt:number|undefined,pause:ProviderPause|undefined,now=Date.now()){
  const due=nextAt??(!pause?.released?pause?.resumeAt:undefined);
  return due!==undefined&&due>now?due:undefined;
}

export function agyRecoverySince(previous:{code?:string;since?:number|null}|undefined,code?:string,now=Date.now()){
  if(!previous||code&&code!==previous.code)return now;
  return previous.since===undefined?null:previous.since;
}

export const agyAuthRetryDelay=(attempts:number,needsLogin=false):number=>
  (needsLogin?TRANSIENT_DELAYS:[30000,60000,120000,300000])[Math.min(Math.max(0,attempts-1),needsLogin?2:3)]!;
export function providerPauseFor(failure:AgyTurnFailure,fingerprint:string,previous?:ProviderPause):ProviderPause|undefined{
  const {code,httpStatus,partial,at}=failure;
  let kind:ProviderPause['kind'];
  if(code==='agy_model_not_found')kind='model_unavailable';
  else if(code==='agy_login_required')kind='auth_required';
  else if(code==='agy_spend_cap')kind='spend_cap';
  else if(code==='agy_quota')kind='quota';
  else if(code==='agy_session_not_found_after_reconfig')kind='unconfirmed';
  else if(code==='agy_provider_error'||code==='agy_permission_denied'||code==='agy_unavailable')kind='provider_error';
  else return;
  const timed=kind==='auth_required'||agyTransientProviderFailure(failure)||
    !partial&&(kind==='quota'||kind==='spend_cap'||code==='agy_unavailable'||code==='agy_provider_error'&&httpStatus===404);
  const continuing=previous?.configFingerprint===fingerprint&&previous.kind===kind&&!previous.released&&
    (kind!=='provider_error'||(previous.resumeAt!==undefined)===timed);
  const attempts=continuing?previous.attempts+1:1;

  const delay=timed?(kind==='auth_required'?agyAuthRetryDelay(attempts,failure.authNeedsLogin):
    kind==='spend_cap'?(failure.phase==='open'?900000:undefined):
    kind==='quota'?(failure.retryAfterMs===undefined?120000:failure.retryAfterMs+
      Math.max(2000,Math.min(15000,failure.retryAfterMs*0.1))):
    httpStatus===404?(attempts===1?60000:900000):transientDelay(attempts)):undefined;
  return{version:1,scope:'member',kind,attempts,...(delay!==undefined?{resumeAt:at+delay}:{}),
    ...(kind==='auth_required'?{authSince:continuing?previous.authSince??previous.observedAt:at}:{}),
    configFingerprint:fingerprint,observedAt:at,failureTurnId:failure.turnId,model:failure.model};
}
