import type {HealthStorage} from './contracts.js';

export type ApplyChange=(write:()=>void)=>void;


export function refreshHealth<T>(store:Pick<HealthStorage,'transaction'>,project:(apply:ApplyChange)=>T,parent?:ApplyChange):T{
  if(parent)return project(parent);
  let changed=false;
  const result=project(()=>{changed=true;});
  return changed?store.transaction(()=>project(write=>write())):result;
}
