import {release} from 'node:os';
import type {Endpoint,Peer} from '../../types.js';
import type {Store} from '../../storage/store.js';
import {sameDirectory} from '../../shared/files.js';
import {compareWindowScope,currentWindowScope,prepareWindowScope} from '../../process/window-scope.js';
import {isCurrentLinuxBoot} from '../../process/owned-processes.js';
import {generationFormat} from '../../process/process.js';
import type {OwnedIdentity} from '../../process/process-stop.js';
import {windowDomain,type WindowProcess} from '../../hosts/takeover-window.js';
import {claudeChild,claudeChildGeneration,claudeForegroundHistory,claudeHandoffTarget,detachedClaudeChild,matchesClaudeHandoff,reconcileClaudeHandoff,
  type ClaudeChildRecord,type ClaudeHandoffResult,type ClaudeHandoffTarget} from '../../hosts/claude/claude-child.js';
import {handoffChanged,type ClaudeHandoffProbe} from '../../hosts/claude/claude-handoff.js';
import type {Takeover} from '../recovery/takeover.js';
import {deferDetachedClaude} from '../recovery/detached-archive.js';
import {claudeWindowEndpoint,endedOriginalWindow,legacyClaudeEndpoints,takeoverMembershipMatches} from '../recovery/takeover-custody.js';
import {closeVerifiedEndpoint,sameNativeEndpoint} from './closed-generation.js';

export type ClaudeStopVerdict=Exclude<ClaudeHandoffResult,'pending'>;
type Environment={store:Store;home:string};


function legacyTarget(generation:string,handoffId:string):ClaudeHandoffTarget{
  const identity=(value:unknown):OwnedIdentity|undefined=>{
    if(value===null)return;
    if(!Array.isArray(value)||!Number.isSafeInteger(value[0])||value[0]<=0||typeof value[1]!=='string'||!value[1])throw handoffChanged();
    return{pid:value[0],startedAt:value[1]};
  };
  let value:unknown;
  try{value=JSON.parse(generation);}catch{throw handoffChanged();}
  if(!Array.isArray(value))throw handoffChanged();
  const [peerId,sessionId,configHome,address,launchId,bootId,native,worker,wrapper,configHomeExplicit]=value;
  return{version:1,legacyLease:true,handoffId,peerId,sessionId,configHome:configHome??undefined,address,launchId:launchId??undefined,
    bootId:bootId??undefined,configHomeExplicit,worker:identity(worker),wrapper:identity(wrapper),native:identity(native)};
}

function stopTarget(lease:Takeover,record:ClaudeChildRecord|undefined):ClaudeHandoffTarget{
  const {claude,handoffId}=lease;
  if(!claude||!handoffId)throw handoffChanged();
  const target=claude.target??(record&&claudeChildGeneration(record)===claude.generation?
    claudeHandoffTarget(record,handoffId,true):legacyTarget(claude.generation,handoffId));
  if(target.version!==1||target.peerId!==lease.peerId||target.sessionId!==lease.sessionId||target.handoffId!==handoffId||
    claudeChildGeneration(target)!==claude.generation)throw handoffChanged();
  return target;
}


export function legacyClaudeForeground({home,store}:Environment,lease:Takeover){
  const {peerId,sessionId,handoffId,claude,window}=lease;
  if(!claude?.ready||claude.target||claude.foreground||!handoffId||window&&!window.legacy)return;
  const evidence=claudeForegroundHistory(home,peerId,sessionId,handoffId,claude.generation);
  if(!evidence)return;
  const {native,configHome,bootId}=evidence,bindings=new Map<string,string>();
  for(const ep of store.endpoints(peerId)){
    if(!ep.bindingEpoch||!claudeWindowEndpoint(ep,native))continue;
    const context=store.bindings.context(peerId,ep.bindingEpoch);
    if(context?.sessionId===sessionId&&(!configHome||sameDirectory(configHome,context.configHome))&&
      (!ep.configHome||sameDirectory(ep.configHome,context.configHome)))bindings.set(ep.bindingEpoch,context.configHome);
  }
  if(!bindings.size)return;
  if(!bootId||isCurrentLinuxBoot(bootId))return{native};

  if(bindings.size!==1)return;
  const [bindingEpoch,directory]=bindings.entries().next().value!;
  return{previousClaudeBinding:{...native,bindingEpoch,configHome:directory}};
}


function backgroundEcho(record:ClaudeChildRecord,target:ClaudeHandoffTarget):boolean{
  return (record.phase==='handoff'||record.phase==='stopped')&&!!record.foreground&&!!target.native&&
    sameProcess(record.foreground,target.native);
}


function localBoot(target:ClaudeHandoffTarget,distro?:string):boolean{
  if(!isCurrentLinuxBoot(target.bootId))return false;
  if(distro||/microsoft|wsl/i.test(release())||process.env.WSL_DISTRO_NAME||process.env.WSL_INTEROP)
    return !!distro&&process.env.WSL_DISTRO_NAME===distro;
  return true;
}


export async function observeClaudeStop(home:string,lease:Takeover,probe?:ClaudeHandoffProbe):Promise<ClaudeHandoffResult>{
  const {claude,window}=lease;
  if(!claude||claude.ready||lease.foreground||window?.entry||window?.natives.length)return'pending';
  const record=claudeChild(home,lease.peerId),target=stopTarget(lease,record);
  const echo=!!record?.foreground&&matchesClaudeHandoff(record,target);
  if(echo&&!backgroundEcho(record,target))return'pending';
  if(claude.scope||window){
    await prepareWindowScope();
    const scope=claude.scope?compareWindowScope(claude.scope,currentWindowScope()):windowDomain(window!);
    if(scope==='reboot')return'dead';
    if(scope==='same'){
      if(target.bootId&&!isCurrentLinuxBoot(target.bootId))return'pending';
    }else if(scope!=='unknown'||claude.scope||window?.scope||!localBoot(target,claude.distro))return'pending';
  }else if(target.bootId&&!localBoot(target,claude.distro))return'pending';
  if([target.worker,target.wrapper,target.native].some(p=>p?.generationFormat&&p.generationFormat!==generationFormat))return'pending';

  if(target.legacyLease&&!target.worker&&(!record||!matchesClaudeHandoff(record,target)||!['handoff','stopped'].includes(record.phase)))
    return'pending';
  const result=await reconcileClaudeHandoff(home,target,probe);
  return echo&&result!=='dead'?'pending':result;
}

const sameProcess=(a:OwnedIdentity,b:OwnedIdentity)=>a.pid===b.pid&&a.startedAt===b.startedAt&&
  (!a.generationFormat||!b.generationFormat||a.generationFormat===b.generationFormat);
const identity=(value:WindowProcess):OwnedIdentity=>({pid:value.pid,startedAt:value.procStart,generationFormat:value.generationFormat});
const matches=(ep:Endpoint,p:OwnedIdentity)=>claudeWindowEndpoint(ep,{pid:p.pid,procStart:p.startedAt,generationFormat:p.generationFormat});


export function settleClaudeHandback({store,home}:Environment,lease:Takeover,peer:Peer,foreground:WindowProcess|undefined,
  stop:ClaudeStopVerdict|undefined,enabled:boolean,write:(child:ClaudeChildRecord,adopt:boolean)=>void,declared=false):boolean{
  const {peerId,sessionId,membershipId,handoffId,claude}=lease;
  if(!handoffId||peer.id!==peerId||peer.host!=='claude'||(claude?.ready===false)!==!!stop)throw handoffChanged();
  if(declared&&stop)throw handoffChanged();
  if(stop==='cancelled')return false;
  const pending=declared&&lease.detached?detachedClaudeChild(home,peerId):undefined;
  const record=pending?.record??claudeChild(home,peerId),target=claude&&stopTarget(lease,record);
  const original=record&&record.sessionId===sessionId&&(!record.handoffId||record.handoffId===handoffId)&&
    (target?matchesClaudeHandoff({...record,handoffId},target):record.handoffId===handoffId)?record:undefined;
  const handed=original&&original.handoffId===handoffId&&['handoff','user','stopped'].includes(original.phase)?original:undefined;

  if(!original&&record?.phase==='user'&&record.handoffId===handoffId&&record.address===target?.address)throw handoffChanged();
  const prior=lease.window?.previousClaudeBinding;
  const natives=prior?[]:[...(lease.window?.natives??[]),...(foreground?[foreground]:[])].map(identity);
  if(declared&&!handed)throw handoffChanged();
  if(handed?.foreground&&!(prior&&sameProcess(identity(prior),handed.foreground))&&!natives.some(p=>sameProcess(p,handed.foreground!))&&
    !(stop==='dead'&&target&&backgroundEcho(handed,target)))throw handoffChanged();

  const endpoints=store.endpoints(peerId),closed=new Map<string,Endpoint>();
  const include=(p:OwnedIdentity,snapshot?:Endpoint)=>{
    if(snapshot){
      if(snapshot.peerId===peerId&&matches(snapshot,p))closed.set(snapshot.epoch,snapshot);
      return;
    }

    for(const ep of endpoints)if(matches(ep,p)){
      const binding=ep.bindingEpoch&&store.bindings.context(peerId,ep.bindingEpoch);
      if((binding?binding.sessionId:peer.sessionId)===sessionId)closed.set(ep.epoch,ep);
    }
  };
  if(stop==='dead'&&target?.native)include(target.native,claude?.endpoint);
  if(declared&&prior)
    for(const ep of legacyClaudeEndpoints(store,lease))closed.set(ep.epoch,ep);
  for(const p of natives){
    if(!claude?.foreground)include(p);
    else for(const ep of [claude.foreground,...(claude.otherEndpoints??[])])include(p,ep);
  }

  const membership=store.cooperationFor(peerId),binding=store.bindings.current(peerId);
  const sameMember=peer.owner==='nxbridge'&&peer.sessionId===sessionId&&takeoverMembershipMatches(store,lease);
  const oldEndpoint=(ep:Endpoint)=>!!claude?.endpoint&&sameNativeEndpoint(ep,claude.endpoint);
  const attributed=(ep:Endpoint)=>{
    const expected=closed.get(ep.epoch);
    if(expected&&sameNativeEndpoint(ep,expected))return true;
    if(stop!=='completed')return false;

    return oldEndpoint(ep)||!claude?.target&&!claude?.endpoint&&ep.mode==='claude-inbox'&&!ep.pendingContext&&ep.seenAt<=lease.startedAt;
  };
  const originalBinding=!binding||(binding.transitioning?
    (!declared||lease.assertedAt!==undefined)&&!stop&&!prior&&!!handed?.foreground&&!!foreground&&sameProcess(identity(foreground),handed.foreground)&&
      endedOriginalWindow(binding,lease,claude?.foreground,foreground):
    binding.sessionId===sessionId&&[...closed.values(),...endpoints].some(ep=>
      ep.bindingEpoch===binding.epoch&&ep.pid===binding.pid&&ep.procStart===binding.procStart&&(attributed(ep)||oldEndpoint(ep))));
  const unchanged=originalBinding&&!endpoints.some(ep=>ep.active&&!attributed(ep));
  if(declared&&!unchanged)throw handoffChanged();
  const current=(!!handed||stop==='dead'&&!!original)&&sameMember&&unchanged&&
    !membership?.paused&&peer.state!=='paused';
  const sameKind=lease.cooperationKind?lease.cooperationKind===membership?.kind:!(membership?.kind==='room'&&membership.legacyMember);
  const follow=current&&enabled&&sameKind&&!stop&&!declared&&!lease.passive;

  if(pending)deferDetachedClaude(store,home,lease,pending.proof);
  else if(handed)write(handed,follow);
  for(const ep of closed.values()){
    const stored=endpoints.find(candidate=>candidate.epoch===ep.epoch);


    if(!stored||sameNativeEndpoint(stored,ep))closeVerifiedEndpoint(store,declared?undefined:membershipId,ep,sessionId);
    else if(!declared&&membershipId)store.rooms.recordClosedGeneration(membershipId,peerId,ep.epoch,ep.bindingEpoch);
  }
  if(current){
    if(stop==='completed'&&claude?.endpoint&&endpoints.some(ep=>ep.active&&oldEndpoint(ep)))store.deactivate(peerId,claude.endpoint.epoch);
    if(peer.state!=='offline')store.updatePeer(peerId,{state:'offline'});
  }
  return follow;
}
