import {MOD_REVISION} from '../mod-revision.js';
import {VERSION} from '../version.js';
import type {Endpoint,Peer} from '../types.js';
import type {FieldObservation} from './observed-fields.js';
import type {Store} from './store.js';

export const MOD_HEARTBEAT_MS=120_000;
type Fields={version?:string;revision?:string};
export interface ModObservation {
  scope:string;
  since:number;
  turnsWithoutHook:number;
  modObservation?:FieldObservation<Fields>;
  modVersion?:string;
  modRevision?:string;
  modSeenAt?:number;

  currentModAt?:number;
  currentModVersion?:string;
  modConfirmed?:true;
  modContinuousSince?:number;
  modPreviousUntil?:number;
  modStale?:{targetVersion:string;targetRevision:string;since:number;scope?:string};
}

export function integrationScope(peer:Peer,bindingEpoch?:string,endpoint?:Pick<Endpoint,'epoch'|'pid'|'procStart'>){
  return JSON.stringify([peer.sessionId,bindingEpoch,...(peer.host==='claude'?[endpoint?.epoch,endpoint?.pid,endpoint?.procStart]:[])]);
}

const conflicts=(input:Fields,version:string)=>input.version!==undefined&&input.version!==version||
  input.revision!==undefined&&input.revision!==MOD_REVISION;
const current=(input:Fields,version:string)=>input.revision===MOD_REVISION&&!conflicts(input,version);
const fields=(value:Pick<ModObservation,'modVersion'|'modRevision'>):Fields=>({version:value.modVersion,revision:value.modRevision});


function merge(prior:Fields,input:Fields,version:string):Fields{
  if(input.revision===undefined){
    if(input.version===undefined||prior.version===input.version)return prior;
    if(prior.version===undefined&&current(prior,version)&&input.version===version)return{...prior,version};
  }else if(input.version===undefined&&prior.revision===input.revision)return prior;
  return input;
}

export function modEvidenceScope(value:ModObservation,stale:NonNullable<ModObservation['modStale']>){

  return stale.scope??JSON.stringify([value.scope,value.modVersion,value.modRevision,stale.targetVersion,stale.since]);
}

function updateStaleness(value:ModObservation,prior:Fields,loaded:Fields,version:string,now:number){
  if(current(loaded,version)){
    delete value.modStale;
    return;
  }
  const stale=value.modStale;
  if(stale?.targetVersion===version&&stale.targetRevision===MOD_REVISION&&prior.revision===loaded.revision){
    if(prior.version===loaded.version)return;
    if(loaded.revision!==undefined&&loaded.revision!==MOD_REVISION){
      stale.scope??=modEvidenceScope(value,stale);
      return;
    }
  }
  value.modStale={targetVersion:version,targetRevision:MOD_REVISION,
    since:conflicts(loaded,version)?now:Math.max(now,value.since+MOD_HEARTBEAT_MS)};
}


export function reconcileModTarget(value:ModObservation,version:string,now:number){
  if(value.modSeenAt===undefined)return false;
  const stale=value.modStale,loaded=fields(value);
  if(stale?stale.targetVersion===version&&stale.targetRevision===MOD_REVISION:
    current(loaded,version)&&(!value.currentModVersion||value.currentModVersion===version))return false;
  if(value.currentModAt!==undefined)value.modConfirmed=true;
  delete value.currentModAt;
  delete value.currentModVersion;
  updateStaleness(value,loaded,loaded,version,now);
  return true;
}


export function observeMod(value:ModObservation,input:Fields,version:string,now:number):Fields{
  const prior=fields(value);
  const protectedRevision=current(prior,version)&&value.currentModAt!==undefined&&now-value.currentModAt<=MOD_HEARTBEAT_MS;
  const accepted=protectedRevision&&conflicts(input,version)?{}:input;
  const loaded=merge(prior,accepted,version);
  updateStaleness(value,prior,loaded,version,now);
  if(accepted.revision!==undefined||accepted.version!==undefined){
    value.modObservation={value:loaded,context:value.scope,observedAt:now,source:'native-mod'};
    value.modVersion=loaded.version;
    value.modRevision=loaded.revision;
  }
  if(current(loaded,version)){
    value.modConfirmed=true;
    if(accepted.revision===MOD_REVISION){value.currentModAt=now;value.currentModVersion=version;}
  }
  if(value.modSeenAt===undefined||now-value.modSeenAt>=MOD_HEARTBEAT_MS){

    if(value.modSeenAt!==undefined)value.modPreviousUntil=value.modSeenAt+MOD_HEARTBEAT_MS;
    value.modContinuousSince=now;
  }
  value.modSeenAt=now;
  return accepted;
}

export function supportsReplyContract(version?:string){
  const mod=/^(\d+)\.(\d+)\.(\d+)(?:[-+].*)?$/.exec(version??'');
  return !!mod&&(Number(mod[1])>0||Number(mod[2])>1||Number(mod[2])===1&&Number(mod[3])>=1);
}


export class ModPulses {
  private pending=new Map<string,{scope:string;base:number;seenAt:number;currentAt?:number;version?:string;revision?:string}>();
  constructor(private store:Store){}
  overlay(id:string,value:ModObservation){
    const pulse=this.pending.get(id);
    if(!pulse||pulse.scope!==value.scope||pulse.base!==value.modSeenAt||pulse.revision!==value.modRevision||pulse.version!==value.modVersion)return false;
    value.modSeenAt=pulse.seenAt;
    if(pulse.currentAt!==undefined)value.currentModAt=pulse.currentAt;
    return true;
  }
  publish(id:string,value:ModObservation,base:number){
    this.pending.set(id,{scope:value.scope,base,seenAt:value.modSeenAt!,currentAt:value.currentModAt,...fields(value)});
    if(this.pending.size>256)this.pending.delete(this.pending.keys().next().value!);
  }
  clear(id:string){
    if(this.pending.has(id))this.store.afterCommit('mod_heartbeat',()=>this.pending.delete(id));
  }

  adopt(from:Peer,to:string,lease:string,endpoint:Pick<Endpoint,'epoch'|'pid'|'procStart'>){
    const value=this.store.setting<ModObservation>('integration:'+from.id);
    if(value?.modSeenAt!==undefined&&value.scope===integrationScope(from,lease,endpoint)){
      this.overlay(from.id,value);
      const {scope,since,modObservation,modVersion,modRevision,modSeenAt,currentModAt,currentModVersion,modConfirmed,modStale}=value;
      this.store.setSetting('integration:'+to,{scope,since,turnsWithoutHook:0,modObservation,modVersion,modRevision,
        modSeenAt,currentModAt,currentModVersion,modConfirmed,modStale,modContinuousSince:Date.now()} satisfies ModObservation);
    }
    this.clear(from.id);
  }
  flush(){
    if(!this.pending.size)return;
    this.store.transaction(()=>{
      for(const id of this.pending.keys()){
        const key='integration:'+id,value=this.store.setting<ModObservation>(key);
        if(value&&this.overlay(id,value))this.store.setSetting(key,value);
        this.clear(id);
      }
    });
  }
}


export function registerMod(store:Store,peer:Peer,endpoint:Endpoint,previous:Endpoint|undefined){
  const key='integration:'+peer.id,now=endpoint.seenAt;
  const scope=integrationScope(peer,endpoint.bindingEpoch,endpoint),saved=store.setting<ModObservation>(key);
  const value:ModObservation=saved?.scope===scope?saved:{scope,since:now,turnsWithoutHook:0};
  store.modPulses.overlay(peer.id,value);
  reconcileModTarget(value,VERSION,now);
  const incoming=fields(endpoint);
  const accepted=observeMod(value,incoming,VERSION,now);

  const merged=accepted===incoming?merge(previous?fields(previous):{},accepted,VERSION):fields(value);
  endpoint.modVersion=merged.version;
  endpoint.modRevision=merged.revision;
  store.setSetting(key,value);
  store.modPulses.clear(peer.id);
  if(supportsReplyContract(incoming.version))store.adoptReplyContract(peer.id,'mod');
  return accepted===incoming;
}

export function changeModOwner(store:Store,id:string){

  const attempt='modReload:'+id,old=store.setting<{offeredAt?:number;eligibility?:unknown}>(attempt);
  if(old?.offeredAt!==undefined||old?.eligibility)store.setSetting(attempt,{...old,offeredAt:undefined,eligibility:undefined});

  const key='modReloadRestart:'+id,record=store.setting<{committed?:true;detached?:true}>(key);
  if(record&&!record.detached)store.setSetting(key,record.committed?{...record,detached:true}:null);
}
