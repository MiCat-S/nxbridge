import {BridgeError} from './errors.js';
import {delay} from './time.js';

export const nativeRequestReattaching=()=>new BridgeError('native_request_reattaching','正在恢复这个请求，请稍后重试。');



const unavailable=new Set(['broker_upgrade_pending','broker_busy','broker_start_pending','broker_start_failed',
  'broker_timeout','broker_start_backoff','restart_in_progress','ECONNREFUSED','ENOENT','ECONNRESET','EPIPE','timeout','disconnected']);
const refused=new Set(['stopping','starting','handoff_retry','rpc_backpressure','native_request_reattaching']);
const leased=new Set(['native-user.claim','native-user.answer','native-user.release','native-user.unapplied','question.user.submit','question.answer_user']);

export function formCallError(method:string,error:unknown,beforeSubmit:boolean):unknown{
  if(!leased.has(method))return error;
  const {code,uncertain,phase}=(error??{}) as {code?:string;uncertain?:boolean;phase?:string};
  if(code&&(beforeSubmit&&unavailable.has(code)||uncertain!==true&&
    (refused.has(code)||code==='disconnected'&&phase==='prepare')))return nativeRequestReattaching();
  return error;
}

export function reattaching(error:unknown):boolean{
  return error instanceof BridgeError&&error.code==='native_request_reattaching'&&(error as {uncertain?:boolean}).uncertain!==true;
}


export async function retryFormSubmission<T>(submit:(guard?:()=>void)=>Promise<T>,until:number,expired:()=>Error):Promise<T>{
  const deadline=performance.now()+Math.max(0,until-Date.now());
  const remaining=()=>Math.min(until-Date.now(),deadline-performance.now());
  const guard=()=>{if(!(remaining()>0))throw expired();};
  let retry=false;
  for(let wait=250;;wait=Math.min(wait*2,8000)){
    try{return await submit(retry?guard:undefined);}
    catch(error){
      if(!reattaching(error))throw error;
      const left=remaining();
      if(!(left>0))throw expired();
      await delay(Math.min(wait,Math.ceil(left)));
      guard();
      retry=true;
    }
  }
}
