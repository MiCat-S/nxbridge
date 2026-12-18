import path from 'node:path';
import type {Store} from '../../storage/store.js';
import type {Endpoint,Peer} from '../../types.js';
import {isHistoryUnavailable} from '../../hosts/launch-failure.js';
import {agyHistoryFailure,verifyAgyHistoryMissing} from '../rooms/agy-history.js';
import {deletionBoundary,deletionRoute} from '../rooms/deleted-session-state.js';
import {formationActivationKey} from '../../storage/settings.js';
import {currentRecoveryScope,managedRecoveryKey,preconditionRecheckAt,type ManagedIncident} from './managed-recovery.js';
import {hostingRecord} from './session-hosting.js';
import {roomHistoryRecorded,sessionHistoryKey,unrecordedHistoryMissing,type HistoryDiscovery,type HistoryProof,type SessionHistoryPatrol} from './session-history.js';
import {historyHomeKey,recoveredTranscript} from './takeover-transcript.js';

type State='checking'|'unknown'|'missing'|'found';
type Reads=SessionHistoryPatrol['reads'];
interface Candidate {key:string;since:number;endpoint?:Endpoint;paths?:string[];physicalHome?:string;agyFailure?:string}
interface Sample {
  key:string;state:State;checkingSince:number;nextAt:number;discovery?:HistoryDiscovery;cursor?:SessionHistoryPatrol['paused'];
  current?:()=>boolean;pending?:Promise<void>;
}
interface Sources {
  home:string;
  enabled:(peer:Peer)=>boolean;
  reads?:()=>Reads;
  holder:(peer:Peer)=>Promise<'alive'|'dead'|'unknown'>;
  blocked:(peer:Peer)=>boolean;
  authorized:(id:string)=>boolean;
}


export class HistoryAvailability {
  private samples=new Map<string,Sample>();
  constructor(private store:Store,private sources:Sources){}


  private candidate(peer:Peer):Candidate|undefined{
    const {store}=this,{id,host,sessionId}=peer;
    if(peer.owner!=='nxbridge'||!sessionId||!['offline','unknown'].includes(peer.state)||!['root','fork'].includes(peer.kind))return;
    const failure=peer.launchFailure;
    if(host!=='agy'&&!isHistoryUnavailable(failure?.code)&&!store.rawSetting(managedRecoveryKey(id)))return;
    const member=store.cooperationFor(id);
    if(!member||member.paused||!this.sources.enabled(peer)||store.rawSetting('takeover:'+id)||hostingRecord(store,peer)?.released||
      store.rawSetting('managedSessionConflict:'+id)||store.bindings.current(id)?.transitioning||store.rawSetting(formationActivationKey(id)))return;
    if(host==='agy'){
      const failure=agyHistoryFailure(store,peer);
      return failure?{key:failure.key,since:peer.stateSince??Date.now(),agyFailure:failure.code}:undefined;
    }
    const incident=store.setting<ManagedIncident>(managedRecoveryKey(id));
    const launch=store.setting<ManagedIncident['proof']&{sessionId:string}>('managedLaunchProof:'+id);
    if(!/^[a-zA-Z0-9_-]+$/.test(sessionId))return;
    if(incident){
      if(incident.state!=='blocked'||!isHistoryUnavailable(incident.preconditionCode)||incident.launchPark||incident.recycle||
        incident.host!==host||incident.peerId!==id||incident.sessionId!==sessionId||!currentRecoveryScope(incident,member)||
        failure&&failure.at>=incident.updatedAt&&!isHistoryUnavailable(failure.code))return;
    }else if(!isHistoryUnavailable(failure?.code)||launch?.sessionId!==sessionId)return;
    const since=incident?.updatedAt??failure!.at;
    if(member.membershipId&&(!incident?.membershipId||!incident.groupKind)){
      const seat=store.rooms.membership(member.id,id);
      if(!seat||seat.joinedAt>since)return;
    }
    const all=store.endpoints(id).sort((a,b)=>b.seenAt-a.seenAt),ep=all[0],proof=incident?.proof;
    if(!ep||ep.seenAt===all[1]?.seenAt||!Number.isFinite(since)||!Number.isFinite(ep.seenAt)||ep.seenAt>since||all.some(e=>e.active)||ep.pendingContext||
      ep.nativeSession?.interactive||ep.processKind==='foreground'||ep.mode!==(host==='claude'?'claude-inbox':'app-server')||
      store.faults.hasPrefix('record:endpoint:'+id+':')||ep.managedSessionId&&ep.managedSessionId!==sessionId||
      proof&&(proof.endpoint!==ep.address||proof.pid!==ep.pid||proof.procStart!==ep.procStart))return;

    const runtime=ep.runtimeId??launch?.runtimeId;
    if(ep.runtimeId&&launch?.runtimeId&&launch.runtimeId!==ep.runtimeId||proof&&proof.runtimeId!==runtime)return;


    const physicalHome=historyHomeKey(incident,launch);
    if(physicalHome===false||launch&&launch.sessionId!==sessionId)return;
    const homes=[ep.configHome,proof?.configHome,launch?.configHome].filter((dir):dir is string=>!!dir);
    const home=homes.find(dir=>!physicalHome||path.relative(physicalHome,dir))??homes[0];
    if(!home||homes.some(dir=>!path.isAbsolute(dir)||path.relative(home,dir)&&(!physicalHome||path.relative(physicalHome,dir))))return;
    if(member.kind==='room'){
      if(this.sources.authorized(id)||roomHistoryRecorded(store,peer,ep))return;
    }else{
      const recorded=store.setting<HistoryProof>(sessionHistoryKey(id));
      const event=store.setting<{pairId:string;sessionId:string;endpoint:string}>('sessionDeleted:'+id);
      if(recorded?.sessionId===sessionId&&recorded.host===host||
        event?.pairId===member.id&&event.sessionId===sessionId&&event.endpoint===ep.epoch)return;
    }
    const known=host==='codex'?store.setting<{sessionId:string;file:string}>('codexTranscript:'+id):undefined;
    const paths=[ep.nativeSession?.transcriptPath,known?.sessionId===sessionId?known.file:undefined].filter((p):p is string=>!!p);
    const key=JSON.stringify([id,host,sessionId,peer.cwd,member,deletionBoundary(store,id),deletionRoute(ep),ep.seenAt,home,paths,
      physicalHome,incident?.id,incident?.preconditionCode,since,failure?.code,failure?.at,launch?.nativeLaunchId,runtime]);
    return {key,since,endpoint:{...ep,configHome:home},paths,physicalHome};
  }

  private clear(id:string){
    this.samples.get(id)?.discovery?.paused?.compressed?.close();
    this.samples.delete(id);
  }

  private observe(id:string,key:string){
    const previous=this.samples.get(id);
    if(previous?.key===key)return previous;
    if(previous)this.clear(id);
    const sample:Sample={key,state:'checking',checkingSince:Date.now(),nextAt:0};
    this.samples.set(id,sample);
    return sample;
  }
  prune(){
    for(const [id,sample] of this.samples){
      const peer=this.store.getPeer(id);
      if(!peer||this.candidate(peer)?.key!==sample.key)this.clear(id);
    }
  }
  view(peer:Peer){
    const candidate=this.candidate(peer);
    if(!candidate){if(this.samples.has(peer.id))this.clear(peer.id);return;}
    const {state,checkingSince}=this.observe(peer.id,candidate.key);

    if(state==='unknown'&&candidate.agyFailure==='agy_open_unverified')return;
    if(state!=='found')return {state,since:state==='checking'?checkingSince:candidate.since};
  }
  held(id:string){
    const peer=this.store.getPeer(id),state=peer&&this.view(peer)?.state;
    return state==='checking'||state==='missing';
  }


  async review(peer:Peer,reads=this.sources.reads?.(),fresh=false){
    const candidate=this.candidate(peer);
    if(!candidate)return;
    const {id}=peer;
    const sample=this.observe(id,candidate.key);
    if(!sample.pending&&!this.sources.blocked(peer)&&(fresh||sample.nextAt<=Date.now()||sample.current&&!sample.current())){
      sample.pending=this.inspect(peer,candidate,sample,reads).finally(()=>{sample.pending=undefined;});
    }
    await sample.pending;
    const now=this.store.getPeer(id);
    if(this.samples.get(id)===sample&&now&&this.candidate(now)?.key===candidate.key&&!this.sources.blocked(now))
      return {current:sample.current};
    return {};
  }

  private async inspect(peer:Peer,candidate:Candidate,sample:Sample,reads?:Reads){
    const {id}=peer,{key,endpoint,paths}=candidate;
    const validate=()=>{
      if(this.samples.get(id)!==sample)return false;
      const now=this.store.getPeer(id);
      const same=!!now&&this.candidate(now)?.key===key;
      if(same&&!this.sources.blocked(now))return true;
      this.clear(id);

      if(same&&sample.state==='checking')this.samples.set(id,{key,state:'checking',checkingSince:sample.checkingSince,nextAt:0});
      return false;
    };
    let state:State='unknown',current:(()=>boolean)|undefined;
    try{
      if(peer.host==='agy'){
        if(await verifyAgyHistoryMissing(this.store,this.sources.home,peer,key))state='missing';
      }else if(endpoint&&await this.sources.holder(peer)==='dead'&&validate()){

        const discovery:HistoryDiscovery={resume:sample.discovery?.paused};
        sample.discovery=discovery;
        try{if(!sample.cursor)current=await recoveredTranscript(this.store,peer,endpoint,discovery,reads);}
        finally{if(!discovery.paused)discovery.resume?.compressed?.close();discovery.resume=undefined;}
        if(discovery.paused){
          if(this.samples.get(id)===sample)validate();
          else discovery.paused.compressed?.close();
          return;
        }
        const patrol=reads&&{reads,resume:sample.cursor} as SessionHistoryPatrol;
        const missing=!current&&validate()&&await unrecordedHistoryMissing(this.store,peer,endpoint,paths!,candidate.physicalHome,patrol);
        sample.cursor=patrol?.paused;
        if(sample.cursor){validate();return;}
        if((current||missing)&&await this.sources.holder(peer)==='dead'&&validate()){
          if(current?.())state='found';
          else if(missing&&missing())state='missing';
        }
      }
    }catch{                            }
    if(!validate())return;
    sample.state=state;sample.current=state==='found'?current:undefined;
    sample.nextAt=preconditionRecheckAt('session_not_found',sample.nextAt?'session_not_found':undefined,sample.nextAt,Date.now());
  }
}
