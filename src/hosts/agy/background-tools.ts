import type {toolActivity} from './protocol.js';

export const AGY_TOOL_TTL=600_000;
type Activity=NonNullable<ReturnType<typeof toolActivity>>;
type Tool={state:Exclude<Activity['state'],'terminal'>;at:number};
export type AgyTools=Map<string,Tool>;

function baseline(at:number|undefined,now:number){
  return at!==undefined&&Number.isSafeInteger(at)&&at>=0&&at<=now?at:now;
}

export function restoreAgyTools(items:readonly {id:string;state:Tool['state'];at?:number}[],now=Date.now()):AgyTools{
  return new Map(items.map(({id,state,at})=>[id,{state,at:baseline(at,now)}]));
}


export function updateAgyTool(tools:AgyTools,completed:Set<string>,{id,state}:Activity,receivedAt?:number,now=Date.now()){
  const previous=tools.get(id);
  if(completed.has(id)||previous?.state==='in_progress'&&state==='pending')return false;
  if(state==='terminal'){
    completed.add(id);
    return tools.delete(id);
  }
  tools.set(id,{state,at:Math.max(baseline(receivedAt,now),previous?baseline(previous.at,now):0)});
  return previous?.state!==state;
}


export function agyToolsStatus(tools:AgyTools,now=Date.now()){
  if(!tools.size)return;
  let lastAt=0;
  for(const tool of tools.values()){
    tool.at=baseline(tool.at,now);
    lastAt=Math.max(lastAt,tool.at);
  }
  return{count:tools.size,lastAt,stale:now-lastAt>=AGY_TOOL_TTL};
}
