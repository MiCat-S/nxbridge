import type {AgyClosedRoute} from '../../hosts/agy/contracts.js';
import {AgyRuntimeRecords,closedAgyRoute} from '../../hosts/agy/runtime-record.js';
import {BridgeError} from '../../shared/errors.js';
import type {Store} from '../../storage/store.js';
import type {Endpoint} from '../../types.js';

type ClosedHolder=Omit<AgyClosedRoute,'roomId'|'membershipId'>&{membershipId?:string|null};


export function recordClosedAgyGeneration(store:Store,route:ClosedHolder):void{
  const {memberId,membershipId,generation,sessionId,process}=route;
  store.transaction(()=>{
    const endpoints=store.endpoints(memberId),original=endpoints.find(ep=>ep.epoch===generation);
    const foreground=route.ownerMode==='foreground';
    const changed=()=>new BridgeError('session_changed','Gemini 原端点或绑定与关闭记录不符。');
    if(original&&(original.mode!==(foreground?'agy-foreground':'agy-acp')||
      original.runtimeId&&original.runtimeId!==generation||
      process&&(original.pid!==process.pid||original.procStart!==process.startedAt||
        original.generationFormat&&process.generationFormat&&original.generationFormat!==process.generationFormat)||
      route.bindingEpoch&&route.bindingEpoch!==original.bindingEpoch))throw changed();
    const bindingEpoch=foreground?route.bindingEpoch??original?.bindingEpoch:undefined;
    const binding=bindingEpoch&&store.bindings.current(memberId);
    if(binding&&binding.epoch===bindingEpoch){
      if(binding.host!=='agy'||binding.sessionId!==sessionId||binding.pid!==process?.pid||
        binding.procStart!==process.startedAt)throw changed();
      if(!endpoints.some(ep=>ep.active&&ep.epoch!==generation&&ep.bindingEpoch===bindingEpoch)){
        store.bindings.save({...binding,active:false});
        store.deleteSetting('agyForegroundTurn:'+memberId);
      }
    }
    if(original?.active)store.deactivate(memberId,generation);
    if(membershipId)store.rooms.recordClosedGeneration(membershipId,memberId,generation,bindingEpoch);
  });
}


export function closeAgyForeground(store:Store,membershipId:string|null|undefined,endpoint:Endpoint,sessionId:string):void{
  if(endpoint.mode!=='agy-foreground'||!endpoint.pid||!endpoint.procStart)return;
  recordClosedAgyGeneration(store,{memberId:endpoint.peerId,membershipId,sessionId,generation:endpoint.epoch,
    ownerMode:'foreground',bindingEpoch:endpoint.bindingEpoch,
    process:{pid:endpoint.pid,startedAt:endpoint.procStart,generationFormat:endpoint.generationFormat}});
}


export function agyClosurePatrol(store:Store,home:string){
  const records=new AgyRuntimeRecords(home);
  let open=new Map<string,string>();
  return (candidates?:readonly string[])=>{
    const previous=open;
    open=new Map();
    for(const memberId of candidates??store.activeGroupMembers())store.faults.sync('agy_closure:'+memberId,()=>{
      if(!candidates&&store.getPeer(memberId)?.host!=='agy')return;
      const membership=store.cooperationFor(memberId);
      if(membership?.kind!=='room'||!membership.membershipId)return;
      const scope={memberId,roomId:membership.id,membershipId:membership.membershipId};

      const stamp=candidates&&records.stamp(scope);
      if(!stamp||previous.get(scope.membershipId)!==stamp){
        const record=records.get(scope);
        if(!record)return;
        if(record.phase==='closed'){
          const route=closedAgyRoute(record);
          if(route)recordClosedAgyGeneration(store,route);
          return;
        }
      }
      if(stamp)open.set(scope.membershipId,stamp);
    });
  };
}

export function replayClosedAgyGenerations(store:Store,home:string):void{
  agyClosurePatrol(store,home)();
}
