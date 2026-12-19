import type {Store} from './store.js';
import type {EffectStorage} from './effect-scope.js';
import type {CooperationMembership} from '../shared/room-model.js';
import type {Endpoint,Peer,SessionBinding} from '../types.js';

export type ResumeReader=EffectStorage&Pick<Store,'setting'>&Partial<Pick<Store,'endpoints'>>;
export const claudeAutoKey=(id:string)=>'claudeAutoFallback:'+id;
export const contextKey=(id:string)=>'claudeContextResume:'+id;
export const holdKey=(id:string)=>'claudeContextHold:'+id;
export const custodyKey=(id:string)=>'claudeResumeCustody:'+id;
export const copiedKey=(id:string)=>'claudeCopiedSessions:'+id;


export interface ResumeScope {
  old_session_id:string;pair_id:string;source_epoch:string;at:number;
  group_kind?:CooperationMembership['kind'];membership_id?:string|null;
  binding_key?:string;binding_epoch?:string;route?:string;
  stop_id?:string;stopped?:true;launch_id?:string;worker?:true;transferred?:true;
  original?:{pid:number;startedAt:string};
}
export interface ClaudeAutoFallback extends ResumeScope {
  phase:'pending'|'stopping'|'launching'|'binding'|'ready'|'resolved'|'blocked'|'unknown';
  session_id?:string;pre_stop?:true;mode_mismatch?:true;
  receipt?:NonNullable<import('./process-retirements.js').ClaudeNativeRetirement['settled']>;
  reason:'classifier_unavailable';tool:string;denied_at:number;error?:string;notice_id?:string;notified_phase?:string;phase_at?:number;idle_at?:number;requested_mode?:'default';mode_checked?:boolean;
  source?:import('../process/owned-native.js').NativeOwnership;
}
export interface ContextResume extends ResumeScope {
  hold:string;phase:'pending'|'stopping'|'launching'|'unknown'|'binding'|'failed';
  attempt?:string;attempts?:number;
}
export type ClaudeResume=ClaudeAutoFallback|ContextResume;
export interface ResumeCustody {
  task:'manual'|'context';source:string;target?:string;at:number;
  stop_id?:string;launch_id?:string;worker?:true;attempt?:string;native?:{pid:number;startedAt:string};
  proof?:ClaudeAutoFallback['source'];
}

function route(endpoint:Endpoint):string{
  return JSON.stringify([endpoint.epoch,endpoint.mode,endpoint.address,endpoint.pid,endpoint.procStart,
    endpoint.generationFormat,endpoint.configHome,endpoint.bindingEpoch,endpoint.deliveryRevision]);
}

export function resumeScope(store:Store,peer:Peer,endpoint:Endpoint,group:CooperationMembership,at=Date.now()):ResumeScope{
  const binding=store.bindings.current(peer.id);
  return {old_session_id:peer.sessionId!,pair_id:group.id,source_epoch:endpoint.epoch,at,
    group_kind:group.kind,membership_id:group.membershipId,binding_key:binding?.key,
    binding_epoch:binding?.epoch,route:route(endpoint),
    original:endpoint.pid&&endpoint.procStart?{pid:endpoint.pid,startedAt:endpoint.procStart}:undefined};
}


export function recordManualCopyMode(store:Store,id:string,value:ClaudeAutoFallback,mode:string|undefined):void{
  if(value.phase!=='ready'||value.mode_checked||!mode||mode==='unknown')return;
  value.mode_checked=true;
  if(mode!=='default')Object.assign(value,{phase:'unknown',mode_mismatch:true,error:'副本首次上报的权限不是手动模式，未再次创建副本。'});
  store.setSetting(claudeAutoKey(id),value);
}

export function resumeMember(store:ResumeReader,peer:Peer,value:ResumeScope){
  const group=store.cooperationFor?.(peer.id);
  if(peer.host!=='claude'||peer.owner!=='nxbridge'||!group||group.id!==value.pair_id)return;
  if(value.group_kind===undefined){
    if(group.kind!=='pair'||group.membershipId&&!store.rooms?.legacyMembershipCurrent(peer.id,group,value.at,group.id))return;
  }else if(value.group_kind!==group.kind||value.membership_id!==group.membershipId)return;
  return group;
}

export function resumeCurrent(store:ResumeReader,peer:Peer,value:ClaudeResume):boolean{
  if(!resumeMember(store,peer,value))return false;
  if('reason' in value&&value.session_id===peer.sessionId&&(value.phase==='ready'||value.phase==='resolved'||value.mode_mismatch))return true;
  if(value.old_session_id!==peer.sessionId||'hold' in value&&store.setting(holdKey(peer.id))!==value.hold)return false;
  if(!value.route)return true;
  const binding=store.bindings?.current(peer.id);
  if(binding&&(binding.key!==value.binding_key||binding.epoch!==value.binding_epoch||binding.sessionId!==peer.sessionId))return false;
  const active=store.activeEndpoints?.(peer.id)??[];
  if(!active.length&&value.original&&store.endpoints){
    const prior=store.endpoints(peer.id).find(ep=>ep.epoch===value.source_epoch);
    if(!prior||prior.pid!==value.original.pid||prior.procStart!==value.original.startedAt||prior.bindingEpoch!==value.binding_epoch)return false;
  }
  if(active.length)return active.length===1&&route(active[0]!)===value.route&&binding?.epoch===value.binding_epoch&&!value.stopped;
  return value.phase==='stopping'||!!value.stop_id||!!value.stopped||!!value.launch_id||peer.state==='offline';
}

export function physical(value:ClaudeResume):boolean{
  if(value.phase==='ready'||value.phase==='resolved'||value.phase==='blocked'||'mode_mismatch' in value&&value.mode_mismatch)return false;

  return value.phase==='stopping'&&!value.stopped||['launching','unknown','binding'].includes(value.phase);
}
export function sameWriter(peer:Peer,entry:ResumeCustody):boolean{
  return peer.owner==='nxbridge'&&!!peer.sessionId&&(entry.source===peer.sessionId||entry.target===peer.sessionId);
}
export function custodyFor(store:ResumeReader,id:string):ResumeCustody[]{
  return store.setting<ResumeCustody[]>(custodyKey(id))??[];
}
export function physicalHold(store:ResumeReader,peer:Peer):ResumeCustody|undefined{
  if(peer.host!=='claude'||peer.owner!=='nxbridge'||!peer.sessionId)return;
  for(const key of [claudeAutoKey(peer.id),contextKey(peer.id)]){
    const value=store.setting<ClaudeResume>(key);
    if(value&&physical(value)){
      const entry=toCustody(value);
      if(sameWriter(peer,entry))return entry;
    }
  }
  return custodyFor(store,peer.id).find(entry=>sameWriter(peer,entry));
}

function toCustody(value:ClaudeResume):ResumeCustody{
  const manual='reason' in value;
  return {task:manual?'manual':'context',source:value.old_session_id,target:manual?value.session_id:undefined,at:value.at,
    stop_id:value.phase==='stopping'?value.stop_id??(manual?value.source?.id:undefined):undefined,
    launch_id:value.launch_id,worker:value.worker,native:value.phase==='stopping'?value.original:undefined,...(manual?{proof:value.source}:{attempt:value.attempt})};
}


export function detachResume(store:Store,id:string,value:ClaudeResume):void{
  const key='hold' in value?contextKey(id):claudeAutoKey(id);
  if(JSON.stringify(store.setting(key))!==JSON.stringify(value))return;
  if(physical(value))store.setSetting(custodyKey(id),[...custodyFor(store,id),toCustody(value)]);
  if('hold' in value&&store.setting(holdKey(id))===value.hold)store.deleteSetting(holdKey(id));
  store.deleteSetting(key);
}

export function revokeResumes(store:Store,peer:Peer,force=false){
  if(peer.host!=='claude')return;
  for(const key of [contextKey(peer.id),claudeAutoKey(peer.id)]){
    const value=store.setting<ClaudeResume>(key);
    if(!value||value.phase==='resolved'||!force&&resumeCurrent(store,peer,value))continue;
    if('reason' in value&&!physical(value)){
      store.setSetting(key,{...value,phase:'resolved'});
      continue;
    }
    detachResume(store,peer.id,value);
  }
}


export function retireLegacyPreflight(store:Store,id:string,value:ClaudeResume,ep:Endpoint|undefined){
  if(value.route||value.phase!=='pending'||!ep||ep.epoch===value.source_epoch)return false;
  if('reason' in value)store.setSetting(claudeAutoKey(id),{...value,phase:'resolved'});
  else store.transaction(()=>detachResume(store,id,value));
  return true;
}

export function contextScope(store:Store,peer:Peer,binding:SessionBinding):string{
  const group=store.cooperationFor(peer.id),ep=store.endpoint(peer.id);
  return JSON.stringify([binding.key,binding.epoch,binding.sessionId,ep?.epoch,ep?.bindingEpoch,ep?.active,group?.id,group?.membershipId]);
}
function normalizedHold(hold:string):string|undefined{
  try{
    const parts:unknown=JSON.parse(hold);
    if(Array.isArray(parts))return parts.length===13?JSON.stringify([...parts.slice(0,3),...parts.slice(8)]):hold;
  }catch{}
}

export function recordContextHold(store:Store,peer:Peer,binding:SessionBinding,legacy=false):void{
  const group=store.cooperationFor(peer.id),ep=store.endpoint(peer.id),key=holdKey(peer.id);
  const next=contextScope(store,peer,binding),old=store.setting<string>(key),same=!!old&&normalizedHold(old)===next;
  if(legacy&&(!same||group?.kind==='room'&&group.legacyMember))return;
  const prior=store.setting<ContextResume>(contextKey(peer.id)),manual=store.setting<ClaudeAutoFallback>(claudeAutoKey(peer.id));
  if(prior&&resumeCurrent(store,peer,prior)||manual&&resumeCurrent(store,peer,manual)&&!['ready','resolved'].includes(manual.phase)||physicalHold(store,peer))return;
  if(prior)detachResume(store,peer.id,prior);

  const at=same?store.settingUpdatedAt(key):undefined;
  if(!same||prior)store.setSetting(key,next);
  if(!group||!ep||binding.sessionId!==peer.sessionId||ep.bindingEpoch!==binding.epoch||ep.pid!==binding.pid||ep.procStart!==binding.procStart)return;
  const hold=same&&!prior?old!:next;
  store.setSetting(contextKey(peer.id),{...resumeScope(store,peer,ep,group,at),hold,phase:'pending'} satisfies ContextResume);
}

export function contextHeld(store:ResumeReader,peer:Peer):boolean{
  if(peer.host!=='claude'||peer.owner!=='nxbridge')return false;
  const hold=store.setting<string>(holdKey(peer.id));
  if(!hold)return false;
  const value=store.setting<ContextResume>(contextKey(peer.id));
  if(value)return resumeCurrent(store,peer,value);
  const binding=store.bindings?.current(peer.id),ep=store.activeEndpoints?.(peer.id)?.[0],group=store.cooperationFor?.(peer.id);
  return !!binding&&binding.sessionId===peer.sessionId&&normalizedHold(hold)===JSON.stringify([
    binding.key,binding.epoch,binding.sessionId,ep?.epoch,ep?.bindingEpoch,ep?.active,group?.id,group?.membershipId]);
}


export function clearContextHold(store:Store,id:string):void{
  const value=store.setting<ContextResume>(contextKey(id));
  if(value)detachResume(store,id,value);
  store.deleteSetting(holdKey(id));
}
