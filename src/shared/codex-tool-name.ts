
export const codexBridgeNamespace=(value:unknown)=>value==='nxbridge'||value==='mcp__nxbridge'||value==='claude'||value==='mcp__claude';

export function codexBridgeTool(name:unknown,namespace:unknown):string|undefined{
  if(typeof name!=='string'||namespace!==undefined&&!codexBridgeNamespace(namespace))return;
  const qualified=/^(?:mcp__)?(?:nxbridge|claude)(?:__|\.)(\w+)$/.exec(name);
  return qualified?.[1]??(namespace!==undefined?name:undefined);
}
