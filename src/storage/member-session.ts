import type {Peer,RegisterInput} from '../types.js';


export function registeredActivity(previous:Peer|undefined,input:RegisterInput,opening:boolean,merged?:Peer):Pick<Peer,'state'|'pauseReason'|'activityAt'>{
  const same=previous?.sessionId===input.sessionId?previous:undefined;
  const activityAt=merged?merged.activityAt:same?.activityAt;
  if(same?.pauseReason==='interrupted'||merged?.pauseReason==='interrupted')
    return{state:'paused',pauseReason:'interrupted',activityAt};
  if(same?.state==='paused')return{state:'paused',pauseReason:same.pauseReason,activityAt};

  if(merged&&['busy','needsHuman','paused'].includes(merged.state))
    return{state:merged.state,pauseReason:merged.pauseReason,activityAt};
  const state=input.state??(opening||same?.state==='offline'?'ready':same?.state)??'ready';
  if(input.expectedContextRecovery&&(state==='needsHuman'||state==='busy'))return{state:'ready',activityAt:undefined};
  return{state,activityAt};
}
