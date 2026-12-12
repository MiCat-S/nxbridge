/**
 * Paths of JSON Schema nodes that name no type; some Responses backends reject a tool that has any.
 * A node passes when it has `type`, or when every anyOf/oneOf/allOf branch has one. Branches of a
 * node that already has `type` only add constraints (e.g. `{required:[...]}`) and need none.
 */
export function untypedSchemaNodes(node:unknown,at='$',requireType=true):string[]{
  if(!node||typeof node!=='object'||Array.isArray(node))return[at];
  const schema=node as Record<string,unknown>,out:string[]=[],typed=schema.type!==undefined;
  const branches=(['anyOf','oneOf','allOf'] as const).flatMap(key=>Array.isArray(schema[key])?(schema[key] as unknown[]).map((branch,index)=>[`${at}.${key}[${index}]`,branch] as const):[]);
  if(requireType&&!typed&&!branches.length)out.push(at);
  for(const [path,branch] of branches)out.push(...untypedSchemaNodes(branch,path,requireType&&!typed));
  for(const [key,child] of Object.entries((schema.properties??{}) as Record<string,unknown>))out.push(...untypedSchemaNodes(child,`${at}.properties.${key}`));
  if(schema.items!==undefined)out.push(...untypedSchemaNodes(schema.items,`${at}.items`));
  if(schema.additionalProperties&&typeof schema.additionalProperties==='object')out.push(...untypedSchemaNodes(schema.additionalProperties,`${at}.additionalProperties`));
  return out;
}
