import type {Store} from '../../storage/store.js';
import type {Endpoint,Peer} from '../../types.js';


export function sameNativeEndpoint(left:Endpoint,right:Endpoint):boolean{
  const a=left.native??left,b=right.native??right;
  return left.peerId===right.peerId&&left.mode===right.mode&&left.address===right.address&&
    left.epoch===right.epoch&&left.bindingEpoch===right.bindingEpoch&&left.runtimeId===right.runtimeId&&
    left.daemon?.address===right.daemon?.address&&!!left.pendingContext===!!right.pendingContext&&
    a.pid===b.pid&&a.procStart===b.procStart&&a.generationFormat===b.generationFormat;
}


export function closeVerifiedEndpoint(store:Store,membershipId:string|null|undefined,endpoint:Endpoint,sessionId:string|null):void{
  const {peerId,epoch,bindingEpoch}=endpoint;
  store.deactivate(peerId,epoch);
  const binding=bindingEpoch&&store.bindings.current(peerId),native=endpoint.native??endpoint;
  if(binding&&binding.epoch===bindingEpoch&&binding.sessionId===sessionId&&binding.pid===native.pid&&
    binding.procStart===native.procStart&&!store.activeEndpoints(peerId).some(ep=>ep.bindingEpoch===bindingEpoch))
    store.bindings.save({...binding,active:false});
  if(membershipId)store.rooms.recordClosedGeneration(membershipId,peerId,epoch,bindingEpoch);
}


export function closeClaudeProcess(store:Store,peer:Peer,membershipId:string|null|undefined,identity:{pid:number;startedAt:string}):void{
  for(const endpoint of store.endpoints(peer.id)){
    if(endpoint.mode!=='claude-inbox'||endpoint.pendingContext||endpoint.pid!==identity.pid||endpoint.procStart!==identity.startedAt)continue;
    const context=endpoint.bindingEpoch&&store.bindings.context(peer.id,endpoint.bindingEpoch);
    if(context&&context.sessionId!==peer.sessionId)continue;
    closeVerifiedEndpoint(store,membershipId,endpoint,peer.sessionId);
  }
}
