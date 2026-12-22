import type {ChildProcess} from 'node:child_process';
import {setTimeout as delay} from 'node:timers/promises';


export async function waitForAppServer<T>(child:ChildProcess,connect:(signal:AbortSignal)=>Promise<T>,diagnostic?:()=>string):Promise<T>{
  const controller=new AbortController(),{signal}=controller;
  const budget=30_000,deadline=performance.now()+budget;
  const stop=()=>controller.abort(),timer=setTimeout(stop,budget);
  const exited=()=>child.exitCode!==null||child.signalCode!==null;
  let lastError:unknown;
  child.once('exit',stop);
  try{
    while(!exited()&&!signal.aborted&&performance.now()<deadline){
      try{
        const client=await connect(signal);
        if(performance.now()>=deadline||exited())stop();
        if(!signal.aborted)return client;
      }catch(error){
        if(!signal.aborted||!lastError)lastError=error;
      }
      if(signal.aborted||exited())break;
      await delay(100,undefined,{signal}).catch(error=>{if(!signal.aborted)throw error;});
    }
    const reason=exited()?`子进程提前退出（${child.signalCode??child.exitCode}）`:'等待 30 秒超时';
    throw new Error(['隔离 App Server 未就绪',reason,lastError&&String(lastError),diagnostic?.()].filter(Boolean).join('，'),{cause:lastError});
  }finally{
    clearTimeout(timer);
    child.off('exit',stop);
  }
}
