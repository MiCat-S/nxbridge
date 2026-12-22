
interface RecyclePhase {phase:string;signal?:string}
interface RecycleScope {
  state:string;detached?:true;
  recycle?:RecyclePhase&{finalized?:boolean;paused?:RecyclePhase};
}
export interface RecoveryScope extends RecycleScope {
  version:number;pairId:string;membershipId?:string|null;groupKind?:string;
  attempts:{state:string}[];claudeStop?:string;preconditionCode?:string;detached?:true;
}

export function codexRecycleCompleted(incident:RecycleScope|undefined):boolean{
  return incident?.recycle?.phase==='ready'&&!!incident.recycle.finalized;
}

export function codexRecycleFenced(incident:RecycleScope|undefined):boolean{
  if(incident?.state==='closed')return false;
  const operation=incident?.recycle;
  if(!operation||operation.phase==='handback')return false;

  if(incident?.detached){
    const stage=operation.phase==='held'?operation.paused:operation;
    return !!stage&&(stage.phase==='stop_requested'?stage.signal!=='unsubmitted':
      ['stopped','launch_requested','verifying','retiring'].includes(stage.phase));
  }
  if(operation.phase==='ready')return !codexRecycleCompleted(incident);
  if(operation.phase==='held')return !!operation.paused;
  return !['observing','awaiting_partner'].includes(operation.phase);
}

export function recoveryAttemptUnsettled(value:Pick<RecoveryScope,'attempts'>):boolean{
  const state=value.attempts.at(-1)?.state;return state==='claimed'||state==='unknown';
}

export function recoveryCustody(value:RecoveryScope):boolean{
  return value.state==='unknown'||value.preconditionCode==='claude_release_unresolved'||
    value.claudeStop==='submitted'||recoveryAttemptUnsettled(value)||codexRecycleFenced(value);
}

interface ClaudeStopFields {
  claudeStop?:string;claudeStopUsed?:true;claudeStopRequest?:unknown;claudeStopExpiresAt?:number;claudeStopRetryUntil?:number;
}
export function clearClaudeStop(value:ClaudeStopFields):void{

  if(value.claudeStop||value.claudeStopRequest)value.claudeStopUsed=true;
  delete value.claudeStop;delete value.claudeStopExpiresAt;delete value.claudeStopRequest;delete value.claudeStopRetryUntil;
}
export interface ClaudeStopRecovery extends RecoveryScope,ClaudeStopFields {
  id:string;updatedAt:number;nextAt:number;precondition?:string;error?:string;claudeWaitSince?:number;
}
export function retireClaudeStop(value:ClaudeStopRecovery|undefined,incidentId:string):boolean{
  if(!value||value.id!==incidentId||value.claudeStop!=='submitted')return false;
  clearClaudeStop(value);value.state='pending';value.nextAt=0;
  delete value.precondition;delete value.preconditionCode;delete value.error;delete value.claudeWaitSince;
  if(value.detached&&!recoveryCustody(value))value.state='closed';
  return true;
}
