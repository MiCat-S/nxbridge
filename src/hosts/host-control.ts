import path from 'node:path';
import { realpathSync } from 'node:fs';
import {BridgeError} from '../shared/errors.js';
import {remainingTime} from '../shared/time-budget.js';
export { hostControlFailure } from '../shared/host-control-error.js';

const pending=new Map<string,Promise<void>>();


export async function acquireHostControl(command:string,deadline?:number,signal?:AbortSignal):Promise<()=>void>{
  signal?.throwIfAborted();
  let key=path.resolve(command);try{key=realpathSync.native(key);}catch{                  }
  if(process.platform==='win32')key=key.toLowerCase();
  const previous=pending.get(key)??Promise.resolve();
  const timeout=deadline===undefined?undefined:remainingTime(deadline,Infinity);
  let unlock!:()=>void;
  const gate=new Promise<void>(resolve=>unlock=resolve),tail=previous.then(()=>gate);
  pending.set(key,tail);
  if(timeout===undefined&&!signal)await previous;
  else{
    let timer:NodeJS.Timeout|undefined;
    let cancel:(()=>void)|undefined;
    try{
      await Promise.race([previous,new Promise<never>((_,reject)=>{
        if(timeout!==undefined)timer=setTimeout(()=>reject(new BridgeError('timeout','等待原生控制队列超时。')),timeout);
        if(signal){
          cancel=()=>reject(signal.reason);
          signal.addEventListener('abort',cancel,{once:true});
        }
      })]);
      signal?.throwIfAborted();
      remainingTime(deadline,Infinity);
    }catch(error){

      unlock();void tail.then(()=>{if(pending.get(key)===tail)pending.delete(key);});
      throw error;
    }finally{clearTimeout(timer);if(cancel)signal!.removeEventListener('abort',cancel);}
  }
  let released=false;
  return()=>{if(released)return;released=true;unlock();if(pending.get(key)===tail)pending.delete(key);};
}
