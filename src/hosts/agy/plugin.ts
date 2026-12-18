import {lstatSync} from 'node:fs';
import path from 'node:path';
import {executeContainedCommand} from '../../process/contained-command.js';
import {BridgeError} from '../../shared/errors.js';
import {agyPluginInstallCommand,observeAgyListing,type AgyListing} from '../../install/agy-plugin-files.js';
import {agyPluginText} from '../../shared/agy-plugin-text.js';
import {agyContextPreferences} from './context-policy.js';
import {prependWindowsSystem32} from './hook-bundle.js';
import type {AgyLaunch} from './launch.js';

export type AgyPluginRun=(args:string[],beforeSpawn?:()=>void)=>Promise<string>;
export type AgyPluginState='absent'|'enabled'|'disabled';
export interface AgyPluginRecord {enabled:boolean;path?:string}

export function agyPluginDirectory(env:NodeJS.ProcessEnv):string{
  return path.resolve(agyContextPreferences(env).settingsFile,'../../config/plugins/nxbridge');
}


export function agyPluginDirectoryAbsent(directory:string):boolean{
  try{lstatSync(directory);return false;}
  catch(error){return (error as NodeJS.ErrnoException).code==='ENOENT';}
}


export function agyPluginRevision(env:NodeJS.ProcessEnv):string|undefined{
  const directory=agyPluginDirectory(env);
  try{
    return ['hooks.json','mcp_config.json','bridge.cjs','plugin.json','runtime.json'].map(file=>{
      const info=lstatSync(path.join(directory,file),{bigint:true,throwIfNoEntry:false});
      return info?[info.ino,info.size,info.mtimeNs,info.ctimeNs].join(':'):'-';
    }).join('/');
  }catch{return;}
}

export function agyPluginCommand(executable:string,home:string,cwd:string,env=process.env,execute=executeContainedCommand,listTimeout=5000):AgyPluginRun{
  return async (args,beforeSpawn)=>(await execute(executable,['plugin',...args],{
    role:'agy-plugin',cwd,home,env:prependWindowsSystem32(env),timeout:args[0]==='list'?listTimeout:15000,maxBuffer:1024*1024,
    ...(beforeSpawn?{beforeSpawn}:{}),
  })).stdout;
}

const unverified=()=>new BridgeError('agy_plugin_unverified','无法从 agy plugin list --json 确认 Gemini 的 nxbridge 插件状态。下次尝试启动时会重新检查。');


export async function readAgyPlugin(run:AgyPluginRun):Promise<AgyPluginRecord|undefined>{
  try{
    const entries:unknown=JSON.parse(await run(['list','--json']));
    if(Array.isArray(entries)&&entries.every(item=>typeof item?.name==='string')){
      const own=entries.filter(item=>item.name==='nxbridge');
      if(!own.length)return;
      if(own.length===1&&typeof own[0].enabled==='boolean')return own[0];
    }
  }catch{                               }
  throw unverified();
}

export async function inspectAgyPlugin(executable:string,home:string,cwd:string,env=process.env,execute=executeContainedCommand,listTimeout=5000){
  const record=await readAgyPlugin(agyPluginCommand(executable,home,cwd,env,execute,listTimeout));
  const plugin:AgyPluginState=record?record.enabled?'enabled':'disabled':'absent';
  return {plugin,listing:observeAgyListing(home,agyPluginDirectory(env),record)};
}

export async function assertAgyPluginEnabled(launch:Pick<AgyLaunch,'expectedNativeImage'|'customLaunch'>,
  home:string,cwd:string,requireInstalled=false,env=process.env,listTimeout=5000,execute=executeContainedCommand):Promise<void>{

  const executable=launch.expectedNativeImage;
  if(!executable||launch.customLaunch){
    const present=lstatSync(agyPluginDirectory(env),{throwIfNoEntry:false});
    if(!present&&!requireInstalled)return;
    if(!executable)throw unverified();
  }
  let state:AgyPluginState,listing:AgyListing;
  try{({plugin:state,listing}=await inspectAgyPlugin(executable,home,cwd,env,execute,listTimeout));}
  catch(error){

    if(!requireInstalled&&agyPluginDirectoryAbsent(agyPluginDirectory(env)))return;
    throw error;
  }
  if(state==='disabled')throw new BridgeError('agy_plugin_disabled','Gemini 的 nxbridge 插件已停用。要恢复连接，请在终端运行 agy plugin enable nxbridge。');
  if(requireInstalled&&(state==='absent'||listing==='incomplete')){
    const agyPluginInstall=listing!=='foreign'?agyPluginInstallCommand(home):undefined;
    const copy=agyPluginText('missing',agyPluginInstall);
    throw Object.assign(new BridgeError('agy_plugin_missing',copy.zh),{model_message:copy.en,room_params:{agyPluginInstall}});
  }
}
