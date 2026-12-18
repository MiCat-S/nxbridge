import type {Store} from '../../storage/store.js';
import type {Peer,Endpoint} from '../../types.js';
import type {CooperationMembership} from '../../shared/room-model.js';
import type {CodexTurnTarget} from '../../hosts/codex/codex-turn-control.js';
import {codexRuntimeEndpoint} from '../../hosts/codex/codex-lineage.js';
import {BridgeError} from '../../shared/errors.js';
import {sameDirectory} from '../../shared/files.js';
import {codexInputScope} from '../health/codex-input.js';

export interface RecoveryTarget extends CodexTurnTarget {
  membership:CooperationMembership;
  scope:string;
  healthEndpoint:Endpoint;
}

function sameRuntime(endpoint:Endpoint|undefined,runtime:Endpoint){
  if(!endpoint?.active)return false;
  const native=endpoint.native??endpoint,owner=runtime.native??runtime;
  if(native.pid!==owner.pid||native.procStart!==owner.procStart)return false;
  if(!runtime.daemon)return codexRuntimeEndpoint(endpoint,runtime);
  return endpoint.mode===runtime.mode&&endpoint.address===runtime.address&&endpoint.daemon?.address===runtime.daemon.address&&
    !!endpoint.configHome&&!!runtime.configHome&&sameDirectory(endpoint.configHome,runtime.configHome);
}

export function turnTarget(store:Store,peer:Peer,expectedRoot?:Peer):RecoveryTarget{
  const endpoint=store.endpoint(peer.id);
  if(peer.host!=='codex'||!peer.sessionId||!endpoint?.active||endpoint.mode!=='app-server'&&!endpoint.daemon)
    throw new BridgeError('unowned_runtime','当前 Codex 尚未登记可核验的 App Server 端点，请在原生窗口核对当前任务。');
  const invalid=()=>new BridgeError('session_changed','无法核对 Codex 当前主会话、子代理或原生进程，未执行恢复。');
  const lineage=[peer.sessionId],stamps=[codexInputScope(store,peer,endpoint)];
  let root=peer,rootEndpoint=endpoint;
  while(root.kind==='subagent'){
    const native=endpoint.native??endpoint;
    if(!native.pid||!native.procStart||!root.parentId||lineage.includes(root.parentId))throw invalid();
    const parents=store.peersForSession('codex',root.parentId).filter(candidate=>sameRuntime(store.endpoint(candidate.id),endpoint));
    if(parents.length!==1)throw invalid();
    root=parents[0]!;rootEndpoint=store.endpoint(root.id)!;
    lineage.push(root.sessionId!);
    stamps.push(codexInputScope(store,root,rootEndpoint));
  }
  const process=rootEndpoint.native??rootEndpoint;
  if(!['root','fork'].includes(root.kind)||expectedRoot&&expectedRoot.id!==root.id||
    peer.rootPeerId&&peer.rootPeerId!==root.id||endpoint.daemon?.rootSessionId&&endpoint.daemon.rootSessionId!==root.sessionId||
    (root.owner==='user'||endpoint.daemon)&&(!process.pid||!process.procStart))throw invalid();
  const membership=store.cooperationFor(root.id);
  if(!membership)throw new BridgeError('unowned_runtime','当前主会话没有活动房间，未执行恢复。');

  const healthEndpoint={...endpoint,configHome:endpoint.configHome??rootEndpoint.configHome,pid:process.pid,procStart:process.procStart};
  return{peer,root,endpoint,healthEndpoint,rootEndpoint,membership,lineage,scope:JSON.stringify([lineage,stamps])};
}


export function activeTurnRoutes(store:Store){
  const routes=new Map<string,Endpoint[]>();
  for(const ep of store.activeEndpoints()){
    if(ep.mode!=='app-server'&&!ep.daemon)continue;
    const group=routes.get(ep.address);
    if(group)group.push(ep);
    else routes.set(ep.address,[ep]);
  }
  return routes;
}


export function turnFamily(store:Store,root:Peer,threadId?:string,routes=activeTurnRoutes(store)){
  const endpoint=store.endpoint(root.id);
  if(!endpoint||endpoint.mode!=='app-server'&&!endpoint.daemon)return [];
  const targets:RecoveryTarget[]=[];
  const candidates=routes.get(endpoint.address)??[];
  const ids=new Set([root.id,...candidates.filter(ep=>sameRuntime(ep,endpoint)).map(ep=>ep.peerId)]);
  for(const id of ids){
    const peer=store.getPeer(id);
    if(!peer||threadId&&threadId!==peer.sessionId||id!==root.id&&peer.kind!=='subagent')continue;
    try{targets.push(turnTarget(store,peer,root));}
    catch(error){if(!(error instanceof BridgeError))throw error;}
  }
  return targets;
}
