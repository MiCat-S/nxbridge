import {createHash} from 'node:crypto';
import path from 'node:path';
import {environmentPath,environmentValue,launchDirectories} from '../process/environment.js';
import type {BridgeConfig,Host} from '../types.js';

export function launchEnvironment(host:Host,config:BridgeConfig,base:NodeJS.ProcessEnv,foreground=false):NodeJS.ProcessEnv{
  const env={...base},overrides=config[`${host}Env`]??{};

  if(process.platform==='win32'){
    const keys=new Set(Object.keys(overrides).map(name=>name.toUpperCase()));
    for(const name of Object.keys(env))if(keys.has(name.toUpperCase()))delete env[name];
  }
  Object.assign(env,overrides);
  if(!foreground&&environmentValue(overrides,'PATH')===undefined&&(process.platform!=='win32'||host==='agy')){
    const directories=environmentPath(env).split(path.delimiter).filter(Boolean);
    if(process.platform==='win32')for(const name of Object.keys(env))if(name.toUpperCase()==='PATH')delete env[name];
    env.PATH=[...new Set([...directories,...launchDirectories(env),path.dirname(process.execPath)])].join(path.delimiter);
  }
  return env;
}


export function launchOptionsKey(host:Host,config:BridgeConfig):string|undefined{
  const args=config[`${host}Args`]??[],env=Object.entries(config[`${host}Env`]??{}).sort(([a],[b])=>a<b?-1:a>b?1:0);
  if(!args.length&&!env.length)return;
  return createHash('sha256').update(JSON.stringify([args,env])).digest('hex');
}
