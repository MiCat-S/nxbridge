import {copyFileSync,lstatSync,mkdirSync,mkdtempSync,readdirSync,readFileSync,renameSync,rmdirSync,rmSync,unlinkSync} from 'node:fs';
import path from 'node:path';
import {BridgeError} from '../shared/errors.js';
import {atomicJson,readJson} from '../shared/files.js';
import {managedMarker,matchesManagedMarker} from './installation.js';

const coreAssets=['plugin.json','hooks.json','mcp_config.json','bridge.cjs'];
const assets=[...coreAssets,'skills/partner/SKILL.md','skills/partner/references/cli-ops.md'];
function complete(directory:string,files:string[]){
  const expected=files.some(file=>path.relative(directory,file).startsWith('skills'+path.sep))?assets:coreAssets;
  return expected.every(name=>files.includes(path.join(directory,name)));
}
const conflict=()=>new BridgeError('agy_plugin_conflict','Gemini 里的同名插件不属于本次安装，已保留原目录。');
const accessDenied=(error:unknown)=>['EACCES','EPERM'].includes((error as NodeJS.ErrnoException)?.code??'');


export function inspectAgyDirectory(directory:string,home:string,record?:{path?:string},allowEmpty=true){
  try{return readAgyDirectory(directory,home,record,allowEmpty);}
  catch(error){
    if(accessDenied(error))throw new BridgeError('agy_plugin_access_denied','没有权限读取 '+directory+'。');
    throw error;
  }
}

function readAgyDirectory(directory:string,home:string,record:{path?:string}|undefined,allowEmpty:boolean){
  const files:string[]=[],folders:string[]=[];
  const root=lstatSync(directory,{throwIfNoEntry:false});
  if(!record&&!root)return {kind:'absent' as const,files,folders};
  if(!root?.isDirectory()||root.isSymbolicLink()||record&&
    (typeof record.path!=='string'||!path.isAbsolute(record.path)||path.relative(record.path,directory)!==''))throw conflict();
  if(!record&&allowEmpty&&!readdirSync(directory).length)return {kind:'empty' as const,files,folders};
  const marker=path.join(directory,'runtime.json');
  try{
    if(!lstatSync(marker).isFile())throw conflict();
    const runtime=readJson<{owner:string;home?:string}>(marker);
    if(!matchesManagedMarker(runtime.owner,home)||runtime.home!==undefined&&path.relative(runtime.home,home)!=='')throw conflict();
  }catch(error){if(accessDenied(error))throw error;throw conflict();}
  function inspect(prefix:string){
    for(const entry of readdirSync(path.join(directory,prefix),{withFileTypes:true})){
      const name=prefix+entry.name,filename=path.join(directory,name);
      if(entry.isFile()&&name==='runtime.json')continue;
      if(entry.isFile()&&assets.includes(name))files.push(filename);
      else if(entry.isDirectory()&&assets.some(asset=>asset.startsWith(name+'/'))){
        inspect(name+'/');folders.push(filename);
      }else throw conflict();
    }
  }
  inspect('');
  files.push(marker);
  return {kind:'owned' as const,files,folders};
}


export function removeAgyDirectory(directory:string,home:string,allowEmpty:boolean){
  const {kind,files,folders}=inspectAgyDirectory(directory,home,undefined,allowEmpty);
  if(kind==='absent')return;
  const marker=files.pop();
  for(const file of files)unlinkSync(file);
  for(const folder of folders)rmdirSync(folder);
  if(marker)unlinkSync(marker);
  rmdirSync(directory);
}


const publishedAssets=(source:string)=>lstatSync(path.join(source,'skills'),{throwIfNoEntry:false})?assets:coreAssets;
function matchesFiles(directory:string,source:string,files:string[]){
  return files.every(file=>{
    const target=path.join(directory,file);
    return lstatSync(target).isFile()&&readFileSync(target).equals(readFileSync(path.join(source,file)));
  });
}


export function matchesAgyRelease(directory:string,runtime:string){
  const source=path.join(runtime,'plugins','agy');
  try{return matchesFiles(directory,source,publishedAssets(source));}catch{return false;}
}

export function stageAgyPlugin(staging:string,home:string,runtime:string){
  const source=path.join(runtime,'plugins','agy'),files=publishedAssets(source);
  for(const file of files){
    const target=path.join(staging,file);
    mkdirSync(path.dirname(target),{recursive:true});
    copyFileSync(path.join(source,file),target);
  }
  atomicJson(path.join(staging,'runtime.json'),{home:path.resolve(home),owner:managedMarker(home)});
  return (directory:string)=>{
    try{return matchesFiles(directory,staging,[...files,'runtime.json']);}catch{return false;}
  };
}

export const privateAgyPlugin=(home:string)=>path.resolve(home,'agy-plugin');


export function preparePrivateAgyPlugin(home:string,runtime:string){
  const target=privateAgyPlugin(home),staging=mkdtempSync(path.join(home,'agy-plugin-'));
  try{
    const current=stageAgyPlugin(staging,home,runtime);
    const {kind}=inspectAgyDirectory(target,home);
    if(kind==='owned'&&current(target))return;
    if(kind!=='absent')removeAgyDirectory(target,home,true);
    renameSync(staging,target);
  }finally{rmSync(staging,{recursive:true,force:true,maxRetries:3});}
}


export function agyPluginInstallCommand(home:string){
  const directory=privateAgyPlugin(home);
  if(/[\x00-\x1f\x7f]/.test(directory))return;
  try{
    const setup=path.join(home,'setup-state.json');
    if(lstatSync(setup,{throwIfNoEntry:false})&&readJson<{agyPrivateUnavailable?:boolean}>(setup).agyPrivateUnavailable)return;
    const {kind,files}=inspectAgyDirectory(directory,home);
    if(kind!=='owned'||!complete(directory,files))return;
    const runtime=readJson<{home?:string}>(path.join(directory,'runtime.json'));
    if(runtime.home!==path.resolve(home))return;
  }catch{return;}

  const windows=process.platform==='win32';
  const double=windows?!/[$`%!"]/u.test(directory):/^[\w .:/-]+$/u.test(directory);
  const quoted=double?'"'+directory+'"':"'"+directory.replaceAll("'",windows?"''":"'\\''")+"'";
  return 'agy plugin install '+quoted;
}


export type AgyListing='absent'|'disabled'|'enabled'|'incomplete'|'unlisted'|'foreign';
export function inspectAgyListing(home:string,directory:string,record?:{path?:string;enabled:boolean}):AgyListing{
  const {kind,files}=inspectAgyDirectory(directory,home,record);
  if(!record)return kind==='owned'?'unlisted':'absent';
  if(!record.enabled)return 'disabled';
  return complete(directory,files)?'enabled':'incomplete';
}
let observation:{home:string;directory:string;state:AgyListing}|undefined;
export function lastAgyObservation(home:string,directory:string){
  return observation?.home===home&&observation.directory===directory?observation:undefined;
}
export function observeAgyListing(home:string,directory:string,record?:{path?:string;enabled:boolean}){
  let state:AgyListing;
  try{state=inspectAgyListing(home,directory,record);}
  catch{state='foreign';}
  observation={home,directory,state};
  return state;
}
