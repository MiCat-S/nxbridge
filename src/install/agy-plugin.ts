import {copyFileSync,lstatSync,mkdirSync,mkdtempSync,readdirSync,readFileSync,rmdirSync,rmSync,unlinkSync} from 'node:fs';
import path from 'node:path';
import type {BridgeConfig} from '../types.js';
import {inspectAgyHost} from '../hosts/agy/launch.js';
import {launchEnvironment} from '../hosts/launch-env.js';
import {agyPluginCommand,agyPluginDirectory,readAgyPlugin,type AgyPluginRun} from '../hosts/agy/plugin.js';
import {atomicJson,readJson,sameDirectory} from '../shared/files.js';
import {BridgeError} from '../shared/errors.js';
import {managedMarker,matchesManagedMarker} from './installation.js';
import {windowsDirectoryBusy} from '../process/windows/windows-hook-identity.js';

export interface AgyPluginControl {run:AgyPluginRun;directory:string;version:string;previouslyInstalled?:boolean;busy?:()=>Promise<boolean>}

export async function nativeAgyPlugin(config:BridgeConfig,controlHome:string):Promise<AgyPluginControl|undefined>{
  const cwd=process.cwd(),host=await inspectAgyHost(config,controlHome,cwd,undefined,'plugin');
  if(host.state!=='available')return;
  const env=launchEnvironment('agy',config,process.env),directory=agyPluginDirectory(env);
  return{run:agyPluginCommand(host.executable,controlHome,cwd,env),directory,version:host.version,
    ...(process.platform==='win32'?{busy:()=>windowsDirectoryBusy(controlHome,directory)}:{})};
}

const coreAssets=['plugin.json','hooks.json','mcp_config.json','bridge.cjs'];
const assets=[...coreAssets,'skills/partner/SKILL.md','skills/partner/references/cli-ops.md'];
const conflict=()=>new BridgeError('agy_plugin_conflict','Gemini 里的同名插件不属于本次安装，已保留原目录。');


async function inventory({run,directory,previouslyInstalled}:AgyPluginControl,home:string){
  const record=await readAgyPlugin(run);

  if(!record&&previouslyInstalled&&lstatSync(directory,{throwIfNoEntry:false})?.isDirectory()&&!readdirSync(directory).length)return;
  verifyOwner(directory,home,record);
  return record;
}

function verifyOwner(directory:string,home:string,record?:{path?:string}){
  const existing=lstatSync(directory,{throwIfNoEntry:false});
  if(!record&&!existing)return;
  if(!existing?.isDirectory()||record&&(!record.path||!sameDirectory(record.path,directory)))throw conflict();
  const file=path.join(directory,'runtime.json');
  try{
    if(lstatSync(file).isFile()&&matchesManagedMarker(readJson<{owner:string}>(file).owner,home))return;
  }catch{                         }
  throw conflict();
}

export async function preflightAgyPlugin(control:AgyPluginControl,home:string,source:string){
  const existing=await inventory(control,home);
  try{
    await control.run(['validate','--strict','--json',path.join(source,'plugins','agy')]);
  }catch{
    throw new BridgeError('agy_plugin_invalid','Gemini 的 nxbridge 插件没有通过 agy plugin validate --strict 校验。');
  }
  return{version:control.version,validated:true,installed:!!existing,enabled:existing?.enabled};
}

export async function installAgyPlugin(control:AgyPluginControl,home:string,runtime:string){

  const staging=mkdtempSync(path.join(home,'agy-plugin-'));
  try{
    const source=path.join(runtime,'plugins','agy');

    const files=lstatSync(path.join(source,'skills'),{throwIfNoEntry:false})?assets:coreAssets;
    for(const file of files){
      const target=path.join(staging,file);
      mkdirSync(path.dirname(target),{recursive:true});
      copyFileSync(path.join(source,file),target);
    }
    atomicJson(path.join(staging,'runtime.json'),{home:path.resolve(home),owner:managedMarker(home)});
    const current=()=>{
      try{return [...files,'runtime.json'].every(file=>{
        const target=path.join(control.directory,file);
        return lstatSync(target).isFile()&&readFileSync(target).equals(readFileSync(path.join(staging,file)));
      });}catch{return false;}
    };
    const before=await inventory(control,home);
    const contentChanged=!before||!current();
    let installed=before;
    if(contentChanged){

      const busy=()=>control.previouslyInstalled&&control.busy?.();
      const deferred={host:'agy',mode:'deferred' as const,paths:[control.directory],contentChanged:false,enabled:before?.enabled};
      if(await busy())return deferred;
      try{await control.run(['install',staging]);}
      catch(error){

        const failure=error as {code?:number;stderr?:string};
        if(failure.code===1&&failure.stderr?.includes('moving the installed plugin')&&await busy())return deferred;
        throw error;
      }
      installed=await inventory(control,home);
      if(!installed||!current())throw new BridgeError('agy_plugin_unverified','Gemini 未能确认插件已更新，安装记录已保留。');

      if(before?.enabled===false&&installed.enabled){
        await control.run(['disable','nxbridge']);
        installed=await inventory(control,home);
        if(installed?.enabled!==false)throw new BridgeError('agy_plugin_unverified','未能确认 Gemini 插件仍处于停用状态。');
      }
    }
    return{host:'agy',mode:contentChanged?before?'official-update':'install':'unchanged',
      enabled:installed!.enabled,paths:[control.directory],contentChanged};
  }finally{rmSync(staging,{recursive:true,force:true,maxRetries:3});}
}

export async function uninstallAgyPlugin(control:AgyPluginControl|undefined,home:string){
  const directory=control?.directory??agyPluginDirectory(process.env);
  const listed=control&&await inventory(control,home);
  if(control&&listed){
    await control.run(['uninstall','nxbridge']);
  }
  const remaining=lstatSync(directory,{throwIfNoEntry:false});
  if(!remaining)return;
  if(control?.previouslyInstalled&&remaining.isDirectory()&&!readdirSync(directory).length){
    try{rmdirSync(directory);return;}catch(error){if((error as NodeJS.ErrnoException).code==='ENOENT')return;}
    throw new BridgeError('agy_plugin_unverified','Gemini 的 nxbridge 插件目录仍在使用，已保留安装记录。');
  }
  if(listed)throw new BridgeError('agy_plugin_unverified','Gemini 的 nxbridge 插件目录仍在，已保留安装记录。');

  verifyOwner(directory,home);
  const files:string[]=[],folders:string[]=[];
  function inspect(prefix:string){
    for(const entry of readdirSync(path.join(directory,prefix),{withFileTypes:true})){
      const file=prefix+entry.name;
      if(file==='runtime.json')continue;
      if(entry.isFile()&&assets.includes(file))files.push(file);
      else if(entry.isDirectory()&&assets.some(asset=>asset.startsWith(file+'/'))){
        inspect(file+'/');folders.push(file);
      }else throw conflict();
    }
  }
  inspect('');
  for(const file of files)unlinkSync(path.join(directory,file));
  for(const folder of folders)rmdirSync(path.join(directory,folder));
  unlinkSync(path.join(directory,'runtime.json'));
  rmdirSync(directory);
}
