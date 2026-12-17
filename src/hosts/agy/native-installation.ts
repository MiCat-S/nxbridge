import {accessSync,closeSync,constants,lstatSync,mkdirSync,openSync,readSync,realpathSync,statSync} from 'node:fs';
import path from 'node:path';
import {environmentPath} from '../../process/environment.js';
import {atomicJson,directoryKey,readJson} from '../../shared/files.js';
import {agyContextPreferences} from './context-policy.js';

const windows=process.platform==='win32';
const filename=windows?'agy.exe':'agy';
const observation=(home:string)=>path.join(home,'run','agy-launch.json');


export function rememberAgyImage(home:string,configHome:string,image:string):void{
  const file=observation(home);
  mkdirSync(path.dirname(file),{recursive:true});
  atomicJson(file,{version:1,configHome:directoryKey(configHome),image},{durability:'buffered'});
}

export function preferredAgyImage(home:string,env:NodeJS.ProcessEnv):string|undefined{
  try{
    const file=observation(home),info=lstatSync(file,{throwIfNoEntry:false});
    if(!info?.isFile()||!windows&&(info.uid!==process.getuid!()||(info.mode&0o077)!==0))return;
    const prior=readJson<{version:number;configHome:string;image:string}>(file);
    if(prior.version===1&&typeof prior.image==='string'&&
      prior.configHome===directoryKey(path.dirname(agyContextPreferences(env).settingsFile)))return prior.image;
  }catch{                            }
}


export function nativeAgyImage(file:string):string|undefined{
  let fd:number|undefined;
  try{
    if(!statSync(file,{throwIfNoEntry:false})?.isFile())return;
    const image=realpathSync.native(file);
    if(path.basename(image).toLowerCase()!==filename)return;
    if(!windows){
      accessSync(image,constants.X_OK);
      fd=openSync(image,'r');
      const header=Buffer.alloc(2);
      if(readSync(fd,header,0,2,0)===2&&header.toString()==='#!')return;
    }
    return image;
  }catch{return;}
  finally{if(fd!==undefined)closeSync(fd);}
}


export function* nativeAgyEntries(env:NodeJS.ProcessEnv){
  const directories=environmentPath(env).split(path.delimiter).map(dir=>dir.replace(/^"(.+)"$/,'$1'));
  for(const directory of new Set(directories)){
    if(!path.isAbsolute(directory))continue;
    const file=path.join(directory,filename),image=nativeAgyImage(file);
    if(image)yield{file,image};
  }
}

export function installedAgy(env:NodeJS.ProcessEnv,preferred?:string):string|undefined{
  let first:string|undefined;
  for(const {file,image} of nativeAgyEntries(env)){

    if(!preferred||[file,image].some(value=>value===preferred||windows&&value.toLowerCase()===preferred.toLowerCase()))return image;
    first??=image;
  }
  return first;
}
