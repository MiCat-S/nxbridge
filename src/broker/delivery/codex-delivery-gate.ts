import type {Store} from '../../storage/store.js';
import {recoveryExit} from '../../shared/recovery-exit.js';
import type {Endpoint,Peer} from '../../types.js';
import {hostingHold} from '../recovery/session-hosting.js';
import {identityHold} from '../lifecycle/codex-identity.js';
import {codexDeliveryHoldText,type CodexDeliveryHoldCode} from './codex-delivery-hold-text.js';

export interface CodexDeliveryHold {code:CodexDeliveryHoldCode;status:string;model:string;reason?:string}
interface DeliveryHooks {
  providerPaused?(peer:Peer):boolean;
  paused():boolean;
  enabled(id:string):boolean;
  activationHold(id:string):CodexDeliveryHoldCode|undefined;
  restartProfileHold(peer:Peer):'restart_incomplete'|'restart_profile_unverified'|undefined;
  subscribed(peer:Peer,endpoint:Endpoint):boolean;
  observing(peer:Peer,endpoint:Endpoint):boolean;
  subscriptionHold(id:string):Pick<CodexDeliveryHold,'code'|'reason'>|undefined;
  childRunning(peer:Peer):boolean;
}


export class CodexDeliveryGate {
  constructor(private store:Store,private hooks:DeliveryHooks){}
  hold(peer:Peer,expectedEndpoint?:Endpoint,expectedPairId?:string):CodexDeliveryHold|undefined {
    if(peer.host!=='codex')return;
    const current=this.store.peer(peer.id),membership=this.store.cooperationFor(peer.id),endpoint=this.store.endpoint(peer.id);
    const legacy=membership?.kind==='pair'?this.store.pairFor(peer.id):undefined;
    const held=(code:CodexDeliveryHoldCode):CodexDeliveryHold=>{
      const exit=code==='restart_profile_unverified'&&membership&&(membership.kind==='room'||legacy?.id===membership.id)
        ?recoveryExit(membership,peer.id):undefined;
      return{code,...codexDeliveryHoldText(code,{peerId:peer.id,roomId:membership?.id,kind:membership?.kind,exit})};
    };
    const subscription=()=>{const hold=this.hooks.subscriptionHold(peer.id);return hold&&{...held(hold.code),...(hold.reason?{reason:hold.reason}:{})};};
    if(this.hooks.paused())return held('runtime_unavailable');
    if(!membership)return held('runtime_unavailable');
    if(membership.paused)return held('pair_paused');
    if(this.hooks.providerPaused?.(current))return held('provider_paused');
    if(current.state==='paused')return held(current.pauseReason==='restart_incomplete'?this.hooks.restartProfileHold(current)??'restart_incomplete':'peer_paused');
    if(!this.hooks.enabled(peer.id)||legacy&&!this.hooks.enabled(legacy.claude))return held('disabled');
    if(current.sessionId!==peer.sessionId||expectedPairId&&membership.id!==expectedPairId||
      expectedEndpoint&&(!endpoint||endpoint.epoch!==expectedEndpoint.epoch||endpoint.address!==expectedEndpoint.address||endpoint.bindingEpoch!==expectedEndpoint.bindingEpoch))
      return held('context_transition');
    if(identityHold(this.store,current,endpoint,membership))return held('identity_unverified');
    const activation=this.hooks.activationHold(peer.id);if(activation)return held(activation);
    const hosting=hostingHold(this.store,current);if(hosting)return held(hosting);
    if(!endpoint?.active)return subscription()??held('runtime_unavailable');
    if(endpoint.pendingContext||this.store.bindings.current(peer.id)?.transitioning)return held('context_transition');
    if(current.owner==='nxbridge'&&endpoint.mode==='app-server'&&!endpoint.daemon&&!this.hooks.subscribed(current,endpoint))
      return subscription()??held('owned_subscription_waiting');
    if(current.state==='needsHuman')return held('pending_user');
    if(current.state==='busy')return held('session_busy');
    if(current.state!=='ready')return held('runtime_unavailable');
    if(this.hooks.observing(current,endpoint))return held('session_history_pending');
    if(this.hooks.childRunning(current))return held('subagent_active');
  }
}
