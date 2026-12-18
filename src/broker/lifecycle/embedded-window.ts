import {windowKey} from '../../integration/hooks/session-bindings.js';
import {probeProcesses} from '../../process/process.js';
import type {Store} from '../../storage/store.js';
import {codexUserWindow,type Endpoint,type Peer} from '../../types.js';
import {memberEnabled} from '../member-control.js';
import {carrierProbe,closeVerifiedEndpoint} from './closed-generation.js';


function windowIdentity(store:Store,peer:Peer,endpoint:Endpoint){
  const {pid,procStart,configHome,native,bindingEpoch}=endpoint;
  if(!codexUserWindow(peer)||!peer.sessionId||endpoint.mode!=='embedded'||endpoint.daemon||endpoint.pendingContext||
    endpoint.processKind==='app-server'||!bindingEpoch||!pid||!procStart||!configHome||!memberEnabled(store,peer)||
    store.cooperationFor(peer.id)||store.rawSetting('takeover:'+peer.id))return;

  if(native&&(native.pid!==pid||native.procStart!==procStart||
    native.generationFormat&&endpoint.generationFormat&&native.generationFormat!==endpoint.generationFormat))return;
  const binding=store.bindings.current(peer.id);
  if(!binding?.active||binding.transitioning||binding.host!=='codex'||binding.threadId||binding.peerId!==peer.id||
    binding.epoch!==bindingEpoch||binding.sessionId!==peer.sessionId||binding.pid!==pid||binding.procStart!==procStart||
    binding.key!==windowKey({host:'codex',configHome,pid,procStart}))return;
  return {key:binding.key,process:native??{pid,procStart,generationFormat:endpoint.generationFormat}};
}

export async function retireExitedCodexWindows(store:Store,peers:ReadonlyMap<string,Peer>,endpoints:readonly Endpoint[],
  blocked:(id:string)=>boolean,probe=probeProcesses):Promise<void>{

  const unique=new Map<string,Endpoint|null>();
  for(const ep of endpoints)if(ep.active)unique.set(ep.peerId,unique.has(ep.peerId)?null:ep);
  const batch=[...unique].flatMap(([id,ep])=>{
    const peer=peers.get(id);
    if(!ep||!peer)return [];
    const identity=windowIdentity(store,peer,ep);
    return identity&&!blocked(id)?[{id,identity,current:carrierProbe(peer,ep)}]:[];
  });
  if(!batch.length)return;
  const states=await probe(batch.map(row=>row.identity.process));
  batch.forEach(({id,identity,current},index)=>{
    if(states[index]!=='dead'||blocked(id))return;
    store.faults.sync('embedded_exit:'+id,()=>store.transaction(()=>{
      const peer=store.getPeer(id);
      if(!peer)return;
      const active=store.activeEndpoints(id),ep=active[0];
      if(active.length!==1||!ep||!current(peer,ep)||windowIdentity(store,peer,ep)?.key!==identity.key)return;
      closeVerifiedEndpoint(store,undefined,ep,peer.sessionId);
      store.updatePeer(id,{state:'offline'});
    }));
  });
}
