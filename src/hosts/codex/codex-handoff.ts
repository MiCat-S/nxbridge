import type {RpcClient,RpcMessage} from '../../ipc/rpc.js';
import {BridgeError} from '../../shared/errors.js';
import type {OwnedCodexLease} from './codex-owned-routes.js';
import type {SessionProfile} from './codex-session-profile.js';


export interface CustodyOffer extends OwnedCodexLease {
  id:string;
  groupId:string;
  configHome?:string;
  profile?:SessionProfile;

  profileFailureCode?:string;
}

export interface ParkedCustody {
  offers:readonly CustodyOffer[];
  live(id:string):boolean;
  release(id:string):void;
  close():void;
}

export interface CustodyAcquisition {
  offers:readonly CustodyOffer[];
  signal:AbortSignal;
  verify(id:string):Promise<boolean>;
  resolve(ids:readonly string[],outcome:'transferred'|'held'):Promise<void>;

  settled?(ids:readonly string[],outcome:'transferred'|'held'):void;
  close?():void;
}

export const handoffUnavailable=()=>new BridgeError('handoff_native_unverified','不能确认原生订阅连续性，保留原任务。');

export function custodyInvalidation(message:RpcMessage):string|undefined{
  const {method,params}=message;
  if(typeof params?.threadId==='string'&&(['thread/unloaded','thread/closed','thread/archived','thread/deleted'].includes(method??'')||method==='thread/status/changed'&&params.status?.type==='notLoaded'))return params.threadId;
}

export function parkCodexGroups(rows:readonly {offer:CustodyOffer;rpc:RpcClient}[],retire=(rpc:RpcClient)=>rpc.close()):ParkedCustody{
  const active=new Map(rows.map(row=>[row.offer.id,row] as const));
  const groups=new Map<RpcClient,typeof rows>();
  for(const row of rows)groups.set(row.rpc,[...groups.get(row.rpc)??[],row]);
  for(const [rpc,group] of groups){
    const invalidate=(id:string)=>{for(const row of group)if(row.offer.sessionId===id)active.delete(row.offer.id);};
    rpc.on('notification',(message:RpcMessage)=>{const id=custodyInvalidation(message);if(id)invalidate(id);});
    rpc.on('threadAbsent',invalidate);
  }
  const unresolved=new Set(active.keys());
  const close=()=>{for(const rpc of groups.keys())retire(rpc);groups.clear();active.clear();unresolved.clear();};
  return {offers:rows.map(row=>row.offer),live:id=>!!active.get(id)&&!active.get(id)!.rpc.closed,release:id=>{
    unresolved.delete(id);
    const row=rows.find(value=>value.offer.id===id);if(!row)return;
    const group=groups.get(row.rpc);if(group&&!group.some(value=>unresolved.has(value.offer.id))){groups.delete(row.rpc);retire(row.rpc);for(const member of group)active.delete(member.offer.id);}
  },close};
}

export interface ProvisionalCodexGroup {
  acquire(offer:CustodyOffer,verify:()=>Promise<void>):Promise<void>;
  validate():void;
  promote():void;
  close():Promise<void>;
}
export interface CodexHandoffFailure {memberId:string;stage:string;code:string}
export type CodexGroupSettled=(members:readonly string[],promoted:boolean)=>void;


export const HANDOFF_GROUP_BUDGET_MS=12000;
export async function acquireCodexGroups(custody:CustodyAcquisition,open:(offers:readonly CustodyOffer[],signal:AbortSignal)=>Promise<ProvisionalCodexGroup>,
  measure?:<T>(stage:string,work:()=>Promise<T>,memberId?:string)=>Promise<T>,budgetMs=HANDOFF_GROUP_BUDGET_MS,failed?:(failure:CodexHandoffFailure)=>void,
  settled?:(members:readonly string[],promoted:boolean,offers:readonly CustodyOffer[])=>void,caller=custody.signal):Promise<{promoted:readonly string[];transferred:number;held:number}>{
  const groups=new Map<string,CustodyOffer[]>(),addressGroups=new Map<string,string>();
  const ambiguous=new Set<string>();
  for(const offer of custody.offers){
    const previous=addressGroups.get(offer.address);
    if(previous&&previous!==offer.groupId){ambiguous.add(previous);ambiguous.add(offer.groupId);}
    addressGroups.set(offer.address,offer.groupId);
    const group=groups.get(offer.groupId)??[];group.push(offer);groups.set(offer.groupId,group);
  }
  const notifications:unknown[]=[];
  const results=await Promise.all([...groups].map(async([group,offers])=>{
    const budget=new AbortController(),signal=AbortSignal.any([caller,budget.signal]);
    const timer=setTimeout(()=>budget.abort(),budgetMs);
    let provisional:ProvisionalCodexGroup|undefined;
    let stage='route_verify',memberId=offers[0]!.memberId;
    const check=()=>{if(signal.aborted)throw handoffUnavailable();};
    let interrupted!:()=>void;
    const aborted=new Promise<never>((_resolve,reject)=>{
      interrupted=()=>reject(handoffUnavailable());
      signal.addEventListener('abort',interrupted,{once:true});if(signal.aborted)interrupted();
    });
    const verify=async()=>{
      check();
      if(!(await Promise.all(offers.map(offer=>custody.verify(offer.id)))).every(Boolean))throw handoffUnavailable();
      check();provisional?.validate();
    };
    const ids=offers.map(offer=>offer.id),members=offers.map(offer=>offer.memberId);
    let promoted=false;
    try{
      const acquireGroup=async()=>{
      if(ambiguous.has(group)||offers.some(offer=>offer.address!==offers[0]!.address)||new Set(ids).size!==ids.length)throw handoffUnavailable();
      const missing=offers.find(offer=>!offer.profile);
      if(missing){
        if(missing.profileFailureCode){stage='profile_prepare';memberId=missing.memberId;throw new BridgeError(missing.profileFailureCode,'交接所需的原会话设置尚未核验。');}
        throw handoffUnavailable();
      }
      await verify();

      stage='route_connect';
      const opened=await(measure?measure('route_connect',()=>open(offers,signal),offers[0]!.memberId):open(offers,signal));
      if(signal.aborted){await opened.close();throw handoffUnavailable();}
      provisional=opened;
      stage='route_verify';await verify();
      for(const offer of offers){
        stage='route_resume';memberId=offer.memberId;
        const acquire=()=>provisional!.acquire(offer,verify);
        await(measure?measure('route_resume',acquire,offer.memberId):acquire());
      }
      stage='route_verify';await verify();
      };
      await Promise.race([acquireGroup(),aborted]);

      clearTimeout(timer);
      stage='route_resolve';
      await custody.resolve(ids,'transferred');
      stage='route_promote';
      check();provisional!.validate();provisional!.promote();
      promoted=true;
    }catch(error){
      budget.abort();
      await provisional?.close();
      await custody.resolve(ids,'held').catch(()=>{});
      try{failed?.({memberId,stage,code:error instanceof BridgeError?error.code:'handoff_failed'});}
      catch(error){notifications.push(error);}
    }finally{clearTimeout(timer);signal.removeEventListener('abort',interrupted);}

    try{custody.settled?.(ids,promoted?'transferred':'held');}catch(error){notifications.push(error);}
    try{settled?.(members,promoted,offers);}catch(error){notifications.push(error);}
    return promoted?members:[];
  }));
  if(notifications.length)throw new AggregateError(notifications,'交接结果通知失败。');
  const promoted=results.flat();
  return {promoted,transferred:promoted.length,held:custody.offers.length-promoted.length};
}
