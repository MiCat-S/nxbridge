import type {RpcClient,RpcMessage} from '../../ipc/rpc.js';
import {BridgeError,describeError} from '../../shared/errors.js';
import type {CustodyOffer} from './codex-handoff.js';
import type {OwnedCodexRoute} from './codex-owned-routes.js';
import {planExactCodexRecycle} from './codex-recycle.js';
import {handoffSessionFile,readSessionProfile,settleSessionProfile,withPersistedCodexPermission} from './codex-session-profile.js';

export interface HandoffCandidate {
  offer:CustodyOffer;
  route:OwnedCodexRoute;
  rpc:RpcClient;
  lease:object;
}


export async function prepareCodexOffers(rows:readonly HandoffCandidate[],caller:AbortSignal,
  verify:(row:HandoffCandidate,signal:AbortSignal)=>Promise<string>,measured?:(stage:string,ms:number)=>void,budgetMs=5000){
  if(!rows.length||caller.aborted)return[];
  const budget=new AbortController(),signal=AbortSignal.any([caller,budget.signal]);
  const deadline=performance.now()+budgetMs,timer=setTimeout(()=>budget.abort(),budgetMs);
  const active=()=>!signal.aborted&&performance.now()<deadline;
  const verified=new Map<HandoffCandidate,CustodyOffer>();
  let stop!:()=>void;
  const interrupted=new Promise<void>(resolve=>{stop=resolve;signal.addEventListener('abort',stop,{once:true});});
  const prepare=async(row:HandoffCandidate)=>{
    if(!active())return;
    const started=performance.now();
    let configHome:string;
    try{configHome=await verify(row,signal);}
    catch{return;}
    finally{if(active())measured?.('identity',performance.now()-started);}
    if(!active())return;
    const offer={...row.offer,configHome},profileAt=performance.now();
    verified.set(row,{...offer,profileFailureCode:'handoff_profile_timeout'});
    try{
      const profile=withPersistedCodexPermission(await settleSessionProfile(async()=>{
        const file=await handoffSessionFile(configHome,offer.sessionId,signal,row.route.endpoint.nativeSession?.transcriptPath);
        return readSessionProfile(file,offer.sessionId,{signal,deadline,allowCompressed:false});
      },deadline,undefined,{signal}));
      planExactCodexRecycle(profile,row.route.peer.cwd);
      if(active())verified.set(row,{...offer,profile});
    }catch(error){

      if(error instanceof BridgeError&&error.code==='timeout')return;
      if(active())verified.set(row,{...offer,profileFailureCode:error instanceof BridgeError?error.code:'handoff_failed'});
    }finally{if(active())measured?.('profile',performance.now()-profileAt);}
  };
  try{await Promise.race([Promise.all(rows.map(prepare)),interrupted]);}
  finally{clearTimeout(timer);signal.removeEventListener('abort',stop);budget.abort();}
  if(caller.aborted)return[];
  return rows.flatMap(row=>{const offer=verified.get(row);return offer?[{...row,offer}]:[];});
}

interface DeferredConnection {
  bytes:number;
  observations:Map<symbol|string,{bytes:number;observe:()=>void}>;
  paused:boolean;
}


export class CodexHandoffObservations {
  private connections=new Map<RpcClient,DeferredConnection>();
  private release!:()=>void;
  readonly finished=new Promise<void>(resolve=>{this.release=resolve;});
  constructor(private transport:(rpc:RpcClient)=>{pause():void;resume():void}|undefined){}
  paused(rpc:RpcClient){return this.connections.get(rpc)?.paused===true;}
  defer(rpc:RpcClient,message:RpcMessage|undefined,observe:()=>void,progressKey?:string){
    let connection=this.connections.get(rpc);
    if(!connection){
      connection={bytes:0,observations:new Map(),paused:false};
      this.connections.set(rpc,connection);
    }
    const key=progressKey??Symbol(),previous=connection.observations.get(key);
    const bytes=message?Buffer.byteLength(JSON.stringify(message)):0;
    connection.bytes+=bytes-(previous?.bytes??0);

    if(previous)connection.observations.delete(key);
    connection.observations.set(key,{bytes,observe});
    if(!connection.paused&&(connection.observations.size>=1024||connection.bytes>=4*1024*1024)){
      connection.paused=true;
      this.transport(rpc)?.pause();
    }
  }
  finish(replay:boolean){
    this.release();
    for(const [rpc,connection] of this.connections){
      if(replay)for(const {observe} of connection.observations.values()){
        try{observe();}catch(error){
          try{rpc.emit('diagnostic','回放原生观察失败：'+describeError(error));}
          catch{                              }
        }
      }
      if(connection.paused)this.transport(rpc)?.resume();
    }
    this.connections.clear();
  }
}
