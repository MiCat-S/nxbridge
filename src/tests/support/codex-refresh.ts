import type {TestContext} from 'node:test';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {mkdirSync,writeFileSync} from 'node:fs';
import {CodexHooks} from '../../broker/lifecycle/codex-hooks.js';
import {CodexHookTrust,type HookTrust} from '../../hosts/codex/codex-hook-trust.js';
import {captureCodexHookRefresh,publishCodexHookRefresh} from '../../hosts/codex/codex-hook-refresh.js';
import {managedMarker} from '../../install/installation.js';
import {saveManagedRuntime,removeManagedRuntime,runtimeFor} from '../../hosts/managed-runtimes.js';
import {codexRuntimeRoute} from '../../hosts/codex/codex-lineage.js';
import type {CodexNativeWorkBlocker} from '../../shared/codex-native-work.js';
import {DEFAULT_CONFIG} from '../../config/defaults.js';
import type {Endpoint,Peer} from '../../types.js';
import {fixture as brokerFixture} from './broker-fixture.js';
import {registration} from './registration.js';
import {processIdentity} from '../../process/process.js';

export function fixture(t:TestContext){const value=brokerFixture(t);return{...value,home:value.broker.home};}

export function cache(home:string){mkdirSync(path.join(home,'plugins','cache','nxbridge-local','nxbridge','local'),{recursive:true});}
function native(f:ReturnType<typeof fixture>,peer:Peer,configHome=f.home){
  f.store.updatePeer(peer.id,{owner:'nxbridge',cwd:configHome,state:'ready'});
  const old=f.store.endpoint(peer.id);if(old)f.store.deactivate(peer.id,old.epoch);
  const id=randomUUID(),endpoint={...old!,seenAt:(old?.seenAt??0)+1,active:true,peerId:peer.id,mode:'app-server' as const,address:'unix://'+id,epoch:id,runtimeId:id,pid:2147482000,procStart:id,configHome};
  f.store.saveEndpoint(endpoint);
  saveManagedRuntime(f.home,{id,kind:'owned',owner:managedMarker(f.home),state:'ready',peerId:peer.id,sessionId:peer.sessionId!,endpoint:endpoint.address,pid:endpoint.pid,procStart:endpoint.procStart,configHome,createdAt:1,dedicated:true});
  return endpoint;
}
export function harness(t:TestContext){
  const f=fixture(t);cache(f.home);native(f,f.x);f.store.pair(f.c.id,f.x.id);
  let trustValue:HookTrust='trusted',nativeReady=true,nativeProgress=0,now=0,pump:Promise<void>|undefined;
  let controller:CodexHooks;
  const jobs=new Set<Promise<void>>(),requests=new Set<string>(),calls:{peerId:string;endpoint:Endpoint}[]=[];
  const trust=new CodexHookTrust(async()=>trustValue);
  const hooks={
    paused:()=>false,enabled:()=>true,autoRefresh:()=>true,servingBuildId:():string|undefined=>undefined,afterPump:()=>pump,inFlight:(requestId:string)=>requests.has(requestId),endpoint:(peer:Peer)=>f.store.endpoint(peer.id),evidence:(peer:Peer)=>f.broker.pairAnomalies.evidence(peer),
    progress:(peer:Peer)=>[peer.state,peer.pauseReason,nativeReady,nativeProgress],workProgress:()=>[nativeReady,nativeProgress],readiness:async(_peer:Peer,_endpoint:Endpoint):Promise<{ready:boolean;progress?:unknown;blocker?:CodexNativeWorkBlocker;error?:string;code?:string}>=>({ready:nativeReady,progress:nativeProgress}),changed:()=>{},
    track:(work:Promise<void>)=>{jobs.add(work);void work.then(()=>jobs.delete(work),()=>jobs.delete(work));},
    restart:async(peer:Peer,endpoint:Endpoint,onRequest:(id:string)=>void):Promise<{restarted?:boolean;text?:string}>=>{
      calls.push({peerId:peer.id,endpoint});onRequest(randomUUID());replace(peer,endpoint);controller.completed(peer);return{restarted:true};
    },
  };
  function replace(peer:Peer,endpoint:Endpoint){const old=runtimeFor(f.home,{id:endpoint.runtimeId})!;removeManagedRuntime(old);return native(f,peer,endpoint.configHome);}
  const create=()=>new CodexHooks(f.store,{...DEFAULT_CONFIG,codexHome:f.home},f.home,trust,hooks,()=>now);
  controller=create();
  const settle=async()=>{while(jobs.size)await Promise.all([...jobs]);};
  const sweep=async()=>{await controller.refresh();await settle();};
  const mark=()=>publishCodexHookRefresh(f.home,captureCodexHookRefresh(f.home,f.home,randomUUID()));
  const add=()=>{const peer=f.store.register(registration('codex',randomUUID(),{cwd:f.home}));native(f,peer);const partner=f.store.register(registration('claude',randomUUID(),{cwd:f.home}));f.store.pair(partner.id,peer.id);return f.store.peer(peer.id);};
  t.after(settle);
  return{...f,trust,hooks,calls,requests,mark,add,replace,settle,sweep,get controller(){return controller;},reload(){controller=create();return controller;},advance(milliseconds:number){now+=milliseconds;},setPump(value:Promise<void>){pump=value;},ready(value:boolean){nativeReady=value;},progress(){nativeProgress++;},setTrust(value:HookTrust){trustValue=value;writeFileSync(path.join(f.home,'config.toml'),value+' '+randomUUID(),'utf8');}};
}


export async function activeRefreshEndpoint(f:ReturnType<typeof harness>){
  const owner=await processIdentity(process.pid),endpoint={...f.store.endpoint(f.x.id)!,pid:owner.pid,procStart:owner.startedAt};
  f.store.saveEndpoint(endpoint);
  saveManagedRuntime(f.home,{...runtimeFor(f.home,{id:endpoint.runtimeId})!.value,pid:owner.pid,procStart:owner.startedAt});
  return endpoint;
}

export function attachRefreshBroker(f:ReturnType<typeof harness>){
  (f.broker as any).codexHooks=f.controller;
  f.hooks.restart=async(peer,endpoint,onRequest)=>{
    const request_id=randomUUID();onRequest(request_id);
    const room=f.store.cooperationFor(peer.id)!;
    return f.broker.dispatch('codex.restart',{request_id,pair_id:room.id,expected_membership_id:room.membershipId,
      peer_id:peer.id,session_id:peer.sessionId,expected_runtime:codexRuntimeRoute(endpoint),preserve_pause:true,hooks_refresh:true}) as Promise<any>;
  };
}
