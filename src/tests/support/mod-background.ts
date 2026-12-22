import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import path from 'node:path';
import type {Broker} from '../../broker/coordinator.js';
import type {ClaudeAdapter} from '../../hosts/claude/adapter.js';
import type {ClaudeModSyncResult} from '../../install/claude-mod-sync.js';
import {MOD_RELOAD_STABLE_MS} from '../../integration/mod/mod-reload.js';
import type {OwnedModRefresh} from '../../integration/mod/owned-mod-refresh.js';
import {MOD_REVISION} from '../../mod-revision.js';
import {nativeOwnership,saveNativeOwnership} from '../../process/owned-native.js';
import {generationFormat,processIdentity} from '../../process/process.js';
import {atomicJson} from '../../shared/files.js';
import type {Endpoint,Peer} from '../../types.js';
import {VERSION} from '../../version.js';
import {fixture,lifecycle} from './broker-fixture.js';
import {differentGeneration} from './process-generation.js';
import {registration} from './registration.js';

export const REV='a'.repeat(16);
export const fixtureNative=await processIdentity(process.pid);
export const fixtureHandle='476ab5e1';
export const fixtureLaunch={executable:'原 Claude',profileId:'原启动配置',configHomeExplicit:false,profileSource:{sessionId:'原窗口',kind:'captured'}} as const;

type ModHooks={
  modCacheSync(configHome:string,check:()=>void):Promise<ClaudeModSyncResult>;
  modOperationBlocked(peer:Peer,physicalOnly?:boolean):boolean;
  modOperationRevision(peer:Peer):number|string;
};
export const modHooks=(broker:Broker)=>(lifecycle(broker) as unknown as {hooks:ModHooks}).hooks;

export function backgroundFixture(t:Parameters<typeof fixture>[0],mode:'room'|'pair'='pair',sessionId?:string,storage:'memory'|'disk'='memory'){
  const f=fixture(t,{},undefined,false,storage),{store,broker,c,x}=f;
  if(sessionId)store.adopt(c.id,registration('claude',sessionId,{endpoint:store.endpoint(c.id)!}));
  const peer=store.updatePeer(c.id,{owner:'nxbridge'});
  const group=mode==='room'?(broker.enableRooms(),store.rooms.create([c.id,x.id,store.register(registration('agy','第三成员')).id])):store.pair(c.id,x.id);
  const adapter=f.claude as unknown as ClaudeAdapter;
  const idle=(original:Endpoint)=>({...original,questionSupport:true,modVersion:VERSION,modRevision:REV,
    nativePermission:{mode:'unknown',permission:'bypass' as const,observedAt:Date.now()},nativeDecision:{bash:'allow' as const,observedAt:Date.now()},
    nativeInbound:{policy:'default' as const,observedAt:Date.now()},
    nativeHealth:{turnId:'complete',state:'ready' as const,lastEventAt:Date.now(),lastProgressAt:Date.now(),tools:[]},
    nativeBackground:{tasks:0,crons:0,observedAt:Date.now()}});
  const saved=idle({...store.endpoint(c.id)!,procStart:differentGeneration(fixtureNative.startedAt),generationFormat});
  store.saveEndpoint(saved);store.bindings.save({...store.bindings.current(c.id)!,procStart:saved.procStart!});
  const nativeFile=(ep:Endpoint)=>path.join(broker.home,'sessions',ep.pid+'.json');
  const publishNative=(ep:Endpoint,patch:Record<string,unknown>={})=>atomicJson(nativeFile(ep),{
    sessionId:peer.sessionId,pid:ep.pid,procStart:ep.procStart,kind:'bg',unwatched:true,...patch});
  const bind=(ep:Endpoint,id=nativeOwnership(broker.home,peer.id)?.id??randomUUID())=>{
    publishNative(ep);
    saveNativeOwnership({version:1,id,home:broker.home,peerId:peer.id,configHome:broker.home,
      phase:'bound',createdAt:Date.now(),sessionId:peer.sessionId!,handle:fixtureHandle,native:{pid:ep.pid!,startedAt:ep.procStart!,generationFormat:ep.generationFormat},
      ...fixtureLaunch});
  };
  bind(saved);
  const profile={model:'已核验模型',effort:'high'} as const;
  const starts:{peer:Peer;affinity:Parameters<ClaudeAdapter['wake']>[4]}[]=[],stops:Peer[]=[];
  const cache={calls:0,result:{status:'synced',generation:'隔离安装'} as ClaudeModSyncResult};
  modHooks(broker).modCacheSync=async(configHome,check)=>{
    assert.equal(configHome,broker.home);check();cache.calls++;return cache.result;
  };
  adapter.preflightRestart=async()=>profile;
  adapter.assertIdleWorkload=async()=>{};
  adapter.release=async(target,beforeStop,control)=>{
    control?.guard();
    if(!control?.observeStopOnly){
      const commit=await beforeStop?.({status:'idle',pid:saved.pid,id:fixtureHandle});commit?.();stops.push(target);
    }
    control?.settled?.({native:{pid:saved.pid!,startedAt:saved.procStart!},recordIds:[]});
  };
  const seedLaunch=async(target:Peer,_endpoint?:Endpoint,_signal?:AbortSignal,claim?:Parameters<ClaudeAdapter['wake']>[3],affinity?:Parameters<ClaudeAdapter['wake']>[4])=>{
    await claim?.();starts.push({peer:target,affinity});
  };
  let defaultLaunch:string|undefined;
  adapter.wake=async(...args)=>{
    const id=randomUUID(),intent={...nativeOwnership(broker.home,peer.id)!,id,phase:'intent' as const,native:undefined,createdAt:Date.now()};
    saveNativeOwnership(intent);
    await seedLaunch(...args);defaultLaunch=id;
  };
  let publishedRevision=REV;
  adapter.discover=async (sessionId,_id,launchId)=>{
    const input=registration('claude',sessionId,{state:'ready',endpoint:{
      ...saved,configHome:broker.home,epoch:'替代连接',procStart:fixtureNative.startedAt,modVersion:VERSION,modRevision:publishedRevision,
      bindingEpoch:undefined,questionSupport:true}});
    if(launchId&&nativeOwnership(broker.home,peer.id)?.id===launchId)bind({...input.endpoint,peerId:peer.id,seenAt:Date.now(),active:true},launchId);
    return input;
  };
  const actor=(target:Peer,callId:string)=>{
    const bound=store.bindings.current(target.id);
    return{host:target.host,sessionId:target.sessionId!,memberId:target.id,callId,...(bound?{binding:{key:bound.key,epoch:bound.epoch}}:{})};
  };
  const beat=(current=broker)=>current.pairAnomalies.integration(store.peer(peer.id),{mod:true,modVersion:VERSION,modRevision:REV});
  const giveOutcome=async(outcome:'unavailable'|'unknown'|'reserved'|'legacy'|'executed'|'waiting')=>{
    beat();
    t.mock.timers.tick(MOD_RELOAD_STABLE_MS);
    const original=store.endpoint(peer.id)!,binding=store.bindings.current(peer.id)!;
    const status=await (broker as any).modRead(actor(peer,'status'),'status',{
      sessionId:peer.sessionId,native:{pid:original.pid,procStart:original.procStart},revision:REV},original.epoch);
    const report=(update?:object)=>broker.dispatch('mod.reload.attempt',{actor:actor(peer,'outcome'),attempt_id:status.integrationAction.attemptId,
      target_revision:MOD_REVISION,...(update?{update}:{})});
    if(outcome==='legacy'){await assert.rejects(report(),{code:'reload_protocol_required'});return;}
    if(outcome==='waiting'){await report({kind:'waiting'});return;}
    for(let i=0;i<(outcome==='unknown'?3:1);i++){
      const completed_at=Date.now()+i;
      await report({kind:'reserve',completed_at});
      if(outcome!=='reserved')await report({kind:outcome,completed_at});
    }
    assert.equal(store.bindings.current(peer.id)?.epoch,binding.epoch);
  };
  const pump=async(current=broker)=>{
    await current.pump();
    const life=lifecycle(current);
    await Promise.all([life.recoveryWork(peer.id),life.modRefreshWork(peer.id)]);
    if(defaultLaunch&&store.setting<OwnedModRefresh>('modReloadRestart:'+peer.id)?.phase==='launching'&&nativeOwnership(broker.home,peer.id)?.id===defaultLaunch)
      await life.schedulePairedRecovery(peer.id,false);
  };
  const state=(current=broker)=>lifecycle(current).modRefreshStatus(store.peer(peer.id));
  const publishCurrent=()=>{
    publishedRevision=MOD_REVISION;
    store.saveEndpoint({...store.endpoint(peer.id)!,modRevision:MOD_REVISION,modVersion:VERSION});
    bind(store.endpoint(peer.id)!,nativeOwnership(broker.home,peer.id)?.id);
  };
  return{...f,peer,group,adapter,bind,idle,starts,stops,cache,actor,beat,giveOutcome,pump,state,publishCurrent,profile,seedLaunch,nativeFile,publishNative};
}
