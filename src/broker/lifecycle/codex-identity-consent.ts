import {randomBytes} from 'node:crypto';
import {isDeepStrictEqual} from 'node:util';
import type {Endpoint,Peer} from '../../types.js';
import type {Store} from '../../storage/store.js';
import {BridgeError} from '../../shared/errors.js';
import {managedMarker} from '../../install/installation.js';
import {localCodexEndpoint,runtimeFor} from '../../hosts/managed-runtimes.js';
import type {TerminalOrigin} from '../../hosts/user-origin.js';
import {codexRuntimeEndpoint,codexRuntimeRoute,type CodexRuntimeRoute} from '../../hosts/codex/codex-lineage.js';
import {codexRestartHold,intactCodexRestartSource} from '../../hosts/codex/codex-restart-profile.js';
import {ownedProcessState,type OwnedIdentity} from '../../process/process-stop.js';
import {identityHold,type IdentityOffer} from './codex-identity.js';
import type {CodexRefreshDelivery,RefreshRisk} from './codex-refresh-delivery.js';

interface Evidence {scope:string;source:CodexRuntimeRoute;configHome:string;trust?:string;risk:RefreshRisk}
interface Checked {evidence:Evidence;current:()=>boolean;token?:string;origin?:TerminalOrigin}
interface Pending {
  requestId:string;broker:OwnedIdentity;source:CodexRuntimeRoute;risk:RefreshRisk;phase:'committing'|'submitted';
}
export interface IdentityGrant extends Checked {requestId:string;claimed?:true;submitted?:true;verified?:true}
interface Ports {
  observe(peer:Peer,endpoint:Endpoint):()=>boolean;
  guard(peer:Peer,endpoint:Endpoint):{revision?:string}|undefined;
  delivery():CodexRefreshDelivery;
  notify(sender:string,ids:string[],requestId:string):void;
}
const key=(id:string)=>'codexIdentityConsent:'+id;
const changed=()=>Object.assign(new BridgeError('refresh_consent_changed','情况已经变了，这次没有重启。请使用当前状态中给出的操作。'),{restartPhase:'before_stop'});


export class CodexIdentityConsent {
  private checked=new Map<string,Checked>();
  private active=new Map<string,IdentityGrant>();
  private interrupted=new Set<string>();
  private held:Set<string>;
  constructor(private store:Store,private home:string,private ports:Ports){

    this.held=new Set(store.settingKeys('codexIdentityConsent').map(name=>name.slice(key('').length)));
  }

  private evidence(peer:Peer,endpoint:Endpoint):Evidence|undefined{
    const hold=identityHold(this.store,peer,endpoint);
    if(hold?.code!=='codex_identity_conflict'||!hold.delivery||hold.delivery==='pending'||peer.owner!=='nxbridge'||peer.host!=='codex'||
      !peer.sessionId||!['root','fork'].includes(peer.kind)||!endpoint.active||endpoint.mode!=='app-server'||endpoint.daemon||
      endpoint.processKind==='foreground'||endpoint.nativeSession?.interactive||!localCodexEndpoint(this.home,endpoint.address)||
      !endpoint.pid||!endpoint.procStart||!endpoint.runtimeId||codexRestartHold(this.home,peer.id,peer.sessionId))return;
    const runtime=runtimeFor(this.home,{endpoint:endpoint.address})?.value;
    if(!runtime?.dedicated||runtime.owner!==managedMarker(this.home)||runtime.kind!=='owned'||runtime.state!=='ready'||runtime.nativeExited||
      runtime.id!==endpoint.runtimeId||runtime.peerId!==peer.id||runtime.sessionId!==peer.sessionId||
      runtime.pid!==endpoint.pid||runtime.procStart!==endpoint.procStart||!runtime.configHome||runtime.configHome!==endpoint.configHome||
      runtime.sessionVerification&&(runtime.sessionVerification.restartSourceId!==undefined||
        runtime.sessionVerification.sessionId!==peer.sessionId||runtime.sessionVerification.profile.sessionId!==peer.sessionId))return;
    const trust=this.ports.guard(peer,endpoint);
    if(!trust)return;
    const risk=this.ports.delivery().risk([peer],endpoint)?.[0];
    if(risk)return{scope:hold.scope,source:codexRuntimeRoute(endpoint),configHome:runtime.configHome,trust:trust.revision,risk};
  }
  private current(id:string,checked:Checked):boolean{
    const peer=this.store.getPeer(id),endpoint=this.store.endpoint(id);
    return !!peer&&!!endpoint&&checked.current()&&isDeepStrictEqual(checked.evidence,this.evidence(peer,endpoint));
  }
  revoke(id:string):void{this.checked.delete(id);}

  observed(id:string):void{
    if(this.active.has(id)||this.pending(id))return;
    const previous=this.checked.get(id),peer=this.store.getPeer(id),endpoint=this.store.endpoint(id);
    this.revoke(id);
    if(!peer||!endpoint)return;
    try{
      const current=this.ports.observe(peer,endpoint);
      if(!current())return;
      const evidence=this.evidence(peer,endpoint);
      if(evidence)this.checked.set(id,previous?.current()&&isDeepStrictEqual(evidence,previous.evidence)?previous:{current,evidence});
    }catch(error){if(!(error instanceof BridgeError))throw error;}
  }
  private valid(id:string){
    const checked=this.checked.get(id);
    if(!checked)return;
    try{if(this.current(id,checked))return checked;}
    catch(error){this.revoke(id);if(!(error instanceof BridgeError))throw error;return;}
    this.revoke(id);
  }
  offer(peer:Peer):IdentityOffer|undefined{
    const checked=this.valid(peer.id);
    if(!checked)return;
    const risk=checked.evidence.risk;
    return {token:checked.token??=randomBytes(12).toString('hex'),wake:risk.wakes.length,continuation:!!risk.direct?.continuation,notice:risk.notices?.length??0};
  }

  select(id:string,token:string){
    const peer=this.store.getPeer(id);
    if(!peer||!identityHold(this.store,peer)&&!this.pending(id))return;
    const checked=this.valid(id);
    if(!checked||checked.token!==token)throw changed();
    const {source,risk}=checked.evidence;
    return {peer_id:id,session_id:risk.sessionId,pair_id:risk.member.id,expected_membership_id:risk.member.membershipId!,
      expected_runtime:source,preserve_pause:true as const};
  }
  preflight(id:string,origin:TerminalOrigin){
    const checked=this.checked.get(id);
    if(!checked?.token)throw changed();
    checked.origin=origin;
  }
  reserve(id:string,token:string,requestId:string,origin:TerminalOrigin):IdentityGrant{
    const checked=this.checked.get(id);
    if(!checked||checked.token!==token||!isDeepStrictEqual(checked.origin,origin)||this.active.has(id)||this.pending(id))throw changed();
    this.revoke(id);
    const grant={...checked,requestId};
    this.active.set(id,grant);
    return grant;
  }
  check(grant:IdentityGrant):void{
    const id=grant.evidence.risk.peerId;
    if(this.active.get(id)!==grant||grant.submitted||!this.current(id,grant))throw changed();
  }
  committing(grant:IdentityGrant,{pid,startedAt,generationFormat}:OwnedIdentity):void{
    this.check(grant);
    const {source,risk}=grant.evidence;
    this.held.add(risk.peerId);
    this.store.setSetting(key(risk.peerId),{requestId:grant.requestId,broker:{pid,startedAt,generationFormat},source,risk,phase:'committing'} satisfies Pending);
  }
  claim(grant:IdentityGrant):void{
    this.check(grant);
    const record=this.store.setting<Pending>(key(grant.evidence.risk.peerId));
    if(grant.claimed||record?.requestId!==grant.requestId||record.phase!=='committing')throw changed();
    grant.claimed=true;
  }
  submitted(grant:IdentityGrant):void{
    const {requestId,evidence:{risk:{peerId}}}=grant;
    const record=this.store.setting<Pending>(key(peerId));
    if(!grant.claimed||this.active.get(peerId)!==grant||record?.requestId!==requestId||record.phase!=='committing')throw changed();
    this.store.transaction(()=>{
      this.store.setSetting(key(peerId),{...record,phase:'submitted'});
      this.store.event('codex.identity.consent_accepted',{peerId,requestId});
    });
    grant.submitted=true;
  }
  finish(grant:IdentityGrant,beforeStop:boolean):void{
    const id=grant.evidence.risk.peerId;
    if(this.active.get(id)!==grant)return;
    this.active.delete(id);
    const record=this.store.setting<Pending>(key(id));
    if(record?.requestId!==grant.requestId||record.phase!=='committing')return;
    if(beforeStop)this.release(record);
    else this.interrupted.add(grant.requestId);
  }
  private release(record:Pending){
    const id=record.risk.peerId;
    this.store.deleteSetting(key(id));
    this.store.afterCommit('codex_identity_released',()=>{
      this.interrupted.delete(record.requestId);
      this.held.delete(id);
    });
  }
  repair(id:string):void{
    if(!this.held.has(id)&&!this.checked.has(id))return;
    const peer=this.store.getPeer(id),record=this.store.setting<Pending>(key(id));
    if(record&&(!peer||!this.matches(peer,record.risk))){
      this.release(record);
      this.store.event('codex.identity.consent_superseded',{peerId:id,requestId:record.requestId});
    }
    const checked=this.checked.get(id);
    if(checked&&(!peer||!this.matches(peer,checked.evidence.risk)||!checked.current()))this.revoke(id);
  }
  private matches(peer:Peer,risk:RefreshRisk){
    return peer.owner==='nxbridge'&&peer.sessionId===risk.sessionId&&peer.id===risk.peerId&&
      this.store.cooperationFor(peer.id)?.kind===risk.member.kind&&this.store.membershipMatches(peer.id,risk.member);
  }
  pending(id:string):'restart_in_progress'|'restart_incomplete'|undefined{
    if(!this.held.has(id))return;
    const record=this.store.setting<Pending>(key(id));
    if(!record){
      this.store.afterCommit('codex_identity_released',()=>this.held.delete(id));
      return;
    }
    const peer=this.store.getPeer(id);
    if(peer&&this.matches(peer,record.risk))return this.active.has(id)?'restart_in_progress':'restart_incomplete';
  }

  async recover(id:string):Promise<void>{
    const record=this.store.setting<Pending>(key(id));
    if(!record||record.phase!=='committing'||this.active.has(id))return;
    const {requestId,source,broker,risk}=record;
    const intact=async()=> (this.interrupted.has(requestId)||await ownedProcessState(broker)==='dead')&&
      await intactCodexRestartSource(this.home,id,risk.sessionId,source,true);
    const result=this.store.restartRequest(requestId);
    if(!(result?.type==='codex.restart.result'&&result.error?.restartPhase==='before_stop')&&!await intact())return;
    const peer=this.store.getPeer(id);
    if(!peer||!this.matches(peer,risk)||!codexRuntimeEndpoint(this.store.endpoint(id),source,'route')||
      !isDeepStrictEqual(record,this.store.setting(key(id))))return;
    this.release(record);
    this.store.event('codex.identity.before_stop',{peerId:id,requestId});
  }

  verified(peer:Peer,endpoint:Endpoint,sourceId:string|undefined):void{
    const record=this.store.setting<Pending>(key(peer.id));
    if(!record||!this.matches(peer,record.risk)||!endpoint.runtimeId||
      endpoint.runtimeId===record.source.runtimeId||endpoint.runtimeId===sourceId||!endpoint.pid||!endpoint.procStart||
      endpoint.pid===record.source.pid&&endpoint.procStart===record.source.procStart)return;
    const {requestId,risk}=record;

    if(record.phase!=='submitted'||!sourceId||record.source.runtimeId!==sourceId){
      this.release(record);
      this.store.event('codex.identity.consent_superseded',{peerId:peer.id,requestId});
      return;
    }
    const retired=this.ports.delivery().retireIdentity(risk,(id,ids)=>this.ports.notify(id,ids,requestId));
    this.release(record);
    this.store.event(retired?'codex.identity.consent_settled':'codex.identity.consent_superseded',{peerId:peer.id,requestId,retired});
    this.store.afterCommit('codex_identity_verified',()=>{
      const grant=this.active.get(peer.id);
      if(grant?.requestId===requestId)grant.verified=true;
    });
  }
}
