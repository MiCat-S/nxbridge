import type {Store} from '../../storage/store.js';
import {codexTool,type Endpoint,type ModelProfile,type Peer,type PartnerToolName} from '../../types.js';
import type {RoomMemberFacts} from '../../shared/room-model.js';
import {BridgeError} from '../../shared/errors.js';
import {classifyModelFamily} from '../../shared/model-family.js';
import {matchingCodexForegroundWindows} from '../../hosts/codex/codex-foreground.js';
import {claudeForegroundWindow} from '../../hosts/claude/claude-session.js';
import {observedCodexTakeoverWindow} from '../recovery/takeover.js';

export function currentMemberEndpoint(store:Store,peer:Peer,ambiguity:'skip'|'report'='skip'):Endpoint|undefined{
  if(!peer.sessionId||peer.state==='offline')return;
  const binding=store.bindings.current(peer.id);
  let endpoint:Endpoint|undefined;
  try{endpoint=store.endpoint(peer.id);}
  catch(error){if(ambiguity==='skip'&&error instanceof BridgeError&&error.code==='ambiguous_endpoint')return;throw error;}
  if(!endpoint?.active||endpoint.pendingContext)return;
  if(binding?(binding.transitioning||binding.sessionId!==peer.sessionId||binding.epoch!==endpoint.bindingEpoch||
    binding.pid!==endpoint.pid||binding.procStart!==endpoint.procStart):endpoint.bindingEpoch!==undefined)return;
  return endpoint;
}


export function memberToolName(store:Store,viewer:Peer|undefined,name:PartnerToolName):string{
  return viewer?.host==='codex'?codexTool(currentMemberEndpoint(store,viewer),name):name;
}

export function sdkUserWindow(peer:Peer,endpoint:Endpoint|undefined):boolean{
  return peer.host==='claude'&&peer.owner==='user'&&endpoint?.bindingEpoch!==undefined&&
    endpoint.nativeSession?.sdkUserPrompt===true&&!endpoint.nativeSession.interactive&&!endpoint.nativeSession.userSurface;
}

type AgyProfile=(peer:Peer,endpoint:Endpoint)=>ModelProfile|undefined;

export function observedMemberFacts(store:Store,peer:Peer,agyProfile?:AgyProfile):RoomMemberFacts{
  return observeRoomMember(store,peer,agyProfile).facts;
}


export function observeRoomMember(store:Store,peer:Peer,agyProfile?:AgyProfile){
  const endpoint=currentMemberEndpoint(store,peer);
  let model:string|null=null;
  let user_window:RoomMemberFacts['user_window']='unknown';
  if(peer.host==='agy'&&endpoint?.mode!=='agy-foreground'){

    if(peer.owner==='nxbridge'&&!store.bindings.current(peer.id)||endpoint?.mode==='agy-acp')user_window='background';
    if(endpoint)model=agyProfile?.(peer,endpoint)?.model??null;
  }else if(endpoint){
    if(endpoint.modelObservation?.sessionId===peer.sessionId)model=endpoint.modelObservation.model;

    const foreground=endpoint.bindingEpoch!==undefined&&(peer.host==='claude'?claudeForegroundWindow(peer,endpoint):
      endpoint.nativeSession?.interactive===true||endpoint.nativeSession?.userSurface!==undefined||peer.host==='codex'&&endpoint.processKind==='foreground');
    const remote=peer.host==='codex'&&(observedCodexTakeoverWindow(store,peer,endpoint)||
      !!endpoint.runtimeId&&matchingCodexForegroundWindows(store,endpoint.address,peer.sessionId!,'local').some(window=>
        window.sessionId===peer.sessionId&&window.runtimeId===endpoint.runtimeId));
    if(foreground||remote||sdkUserWindow(peer,endpoint))user_window='here';
    else if(endpoint.managedSessionId===peer.sessionId)user_window='background';
  }
  const facts:RoomMemberFacts={model,model_family:classifyModelFamily(model),user_window,
    ...(endpoint?.neutralRulesGap?{rules_gap:endpoint.neutralRulesGap}:{})};
  return{endpoint,facts};
}
