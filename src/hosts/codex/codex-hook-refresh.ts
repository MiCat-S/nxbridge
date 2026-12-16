import path from 'node:path';
import {existsSync,readdirSync,statSync,unlinkSync,type BigIntStats} from 'node:fs';
import {isDeepStrictEqual} from 'node:util';
import {managedRuntimes} from '../managed-runtimes.js';
import {atomicJson,readJson,sameDirectory} from '../../shared/files.js';
import {stateDirectory} from '../../storage/state-directory.js';
import {BridgeError} from '../../shared/errors.js';

export interface CodexHookRefresh {
  version:1;id:string;configHome:string;
  createdAt?:number;
  runtimes:{id:string;endpoint:string;peerId?:string;sessionId?:string;pid?:number;procStart?:string}[];
}
export interface CodexHookRefreshRecord {file:string;value:CodexHookRefresh}
const directory=(home:string)=>path.join(home,'codex-hook-refresh');


export function codexHookInstallPending(home:string):boolean{
  try{return!!readJson<{pendingSetup?:unknown}>(path.join(home,'setup-state.json')).pendingSetup;}
  catch(error){if((error as NodeJS.ErrnoException).code==='ENOENT')return false;throw error;}
}


export function captureCodexHookRefresh(home:string,configHome:string,id:string):CodexHookRefresh{
  const runtimes=managedRuntimes(home).map(record=>record.value).filter(runtime=>runtime.kind==='owned'&&runtime.state!=='failed'&&runtime.configHome&&sameDirectory(runtime.configHome,configHome));
  return{version:1,id,createdAt:Date.now(),configHome:path.resolve(configHome),runtimes:runtimes.map(runtime=>({id:runtime.id,endpoint:runtime.endpoint,...(runtime.peerId?{peerId:runtime.peerId}:{}),...(runtime.sessionId?{sessionId:runtime.sessionId}:{}),...(runtime.pid&&runtime.procStart?{pid:runtime.pid,procStart:runtime.procStart}:{})}))};
}


export function publishCodexHookRefresh(home:string,value:CodexHookRefresh):void{

  if(value.version!==1||!/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(value.id))throw new BridgeError('hooks_refresh_record_invalid','Codex 插件刷新记录版本或身份无效。');
  if(!value.runtimes.length)return;
  const root=directory(home),file=path.join(root,value.id+'.json');stateDirectory(root);
  if(existsSync(file)){
    if(!isDeepStrictEqual(readJson(file),value))throw new BridgeError('hooks_refresh_record_changed','Codex 插件刷新记录已改变；保留安装恢复记录，未覆盖。');
    return;
  }
  atomicJson(file,value,{exclusive:true});
}

type CachedRefresh={stat:BigIntStats;value:CodexHookRefresh};


export class CodexHookRefreshReader {
  private previous=new Map<string,CachedRefresh>();
  records(home:string,onError:(file:string,error:unknown)=>void):CodexHookRefreshRecord[]{
    const next=new Map<string,CachedRefresh>();
    const records=readRecords(home,onError,{previous:this.previous,next});
    this.previous=next;
    return records;
  }
}

export function codexHookRefreshRecords(home:string,onError?:(file:string,error:unknown)=>void):CodexHookRefreshRecord[]{
  return readRecords(home,onError);
}

function readRecords(home:string,onError?:(file:string,error:unknown)=>void,cache?:{previous:Map<string,CachedRefresh>;next:Map<string,CachedRefresh>}):CodexHookRefreshRecord[]{
  const root=directory(home);
  return(existsSync(root)?readdirSync(root):[]).filter(name=>/^[a-f0-9-]{36}\.json$/i.test(name)).map(name=>{
    const file=path.join(root,name);
    try{
      const stat=cache&&cache.next.size<256?statSync(file,{bigint:true}):undefined,cached=cache?.previous.get(file);
      if(cache&&stat&&cached&&cached.stat.dev===stat.dev&&cached.stat.ino===stat.ino&&cached.stat.size===stat.size&&
        cached.stat.mtimeNs===stat.mtimeNs&&cached.stat.ctimeNs===stat.ctimeNs){
        cache.next.set(file,cached);
        return[{file,value:cached.value}];
      }
      const value=readJson<CodexHookRefresh>(file);
      if(value.version!==1||value.id+'.json'!==name||typeof value.configHome!=='string'||!Array.isArray(value.runtimes)||value.runtimes.some(runtime=>!runtime||typeof runtime.id!=='string'||typeof runtime.endpoint!=='string'))throw new BridgeError('hooks_refresh_record_invalid','Codex 插件刷新记录版本或身份无效：'+file);
      if(cache&&stat?.ino)cache.next.set(file,{stat,value});
      return[{file,value}];
    }catch(error){if(!onError)throw error;onError(file,error);return[];}
  }).flat();
}

export function completeCodexHookRefresh(record:CodexHookRefreshRecord):void{
  try{unlinkSync(record.file);}catch(error){if((error as NodeJS.ErrnoException).code!=='ENOENT')throw error;}
}
