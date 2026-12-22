import type {Actor,Endpoint} from '../types.js';

type Health=NonNullable<Endpoint['nativeHealth']>;


export function nextClaudeTurnFloor(endpoint:Endpoint):number{
  return Math.max((endpoint.claudeTurnFloor??0)+1,endpoint.nativeHealth?.turnSeq??0);
}


export function aboveClaudeTurnFloor(health:Health,floor=0):boolean{
  return health.turnSeq!==undefined&&health.turnSeq>floor&&(health.turnFloor??0)===floor;
}



export function acceptNativeHealth(prior:Health|undefined,next:Health,floor:number|undefined,allowEqualTime:boolean):boolean{

  if(next.turnFloor!==undefined&&next.turnSeq===undefined)return false;
  if(next.turnSeq!==undefined){
    if(!aboveClaudeTurnFloor(next,floor))return false;
    if(prior?.turnSeq!==undefined){
      if(next.turnSeq!==prior.turnSeq)return next.turnSeq>prior.turnSeq;
      if(next.turnId!==prior.turnId||prior.terminal)return false;
      if(next.terminal)return true;

      if(next.waitRevision!==prior.waitRevision)return (next.waitRevision??0)>(prior.waitRevision??0);
    }
  }
  return !prior||next.lastEventAt>prior.lastEventAt||allowEqualTime&&next.lastEventAt===prior.lastEventAt;
}

export function currentClaudeTurn(endpoint:Endpoint|undefined,actor:Actor,seq:number,floor=0):Health|undefined{
  const health=endpoint?.nativeHealth;
  if(actor.host==='claude'&&!actor.via&&actor.binding&&endpoint?.active&&endpoint.mode==='claude-inbox'&&
    actor.binding.epoch===endpoint.bindingEpoch&&health?.source==='native-mod'&&health.turnSeq===seq&&
    aboveClaudeTurnFloor(health,endpoint.claudeTurnFloor)&&(health.turnFloor??0)===floor&&health.turnId===actor.turnId)return health;
}

export function claudeTerminal(health:Health):'ready'|'paused'|undefined{
  if(!health.terminal||health.tools.length||health.retry)return;
  if(health.state==='failed'&&health.completion==='failed')return 'ready';
  if(health.state==='ready'){
    if(health.completion==='interrupted')return 'paused';
    if(health.completion==='completed')return 'ready';
  }
}
