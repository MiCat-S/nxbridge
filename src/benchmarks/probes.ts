import {AsyncLocalStorage} from 'node:async_hooks';
import cp from 'node:child_process';
import {channel} from 'node:diagnostics_channel';
import fs from 'node:fs';
import {createRequire,syncBuiltinESMExports} from 'node:module';
import path from 'node:path';
import {StatementSync} from 'node:sqlite';
import type {Store} from '../storage/store.js';


export function fileGroup(file:string):string{
  const name=path.basename(file);
  if(name==='nxbridge.db')return 'db';
  if(name==='nxbridge.db-wal')return 'wal';
  if(name==='nxbridge.db-shm')return 'shm';
  if(name.startsWith('logs_2.sqlite'))return 'codexLogsDb';
  if(/\.(db|sqlite)(-(wal|shm|journal))?$/.test(name))return 'otherDb';
  if(name.includes('launch-profiles.json'))return 'profiles';
  if(/[\\/]compile-cache[\\/]/.test(file))return 'compileCache';
  if(/[\\/]retired[\\/]/.test(file))return 'retired';
  if(/[\\/]media[\\/]/.test(file))return 'media';
  if(/\.log(\.|$)/.test(name)||/[\\/]logs[\\/]/.test(file))return 'logs';
  if(/\.jsonl(\.zst)?$/.test(name))return 'jsonl';
  return 'other';
}


type Hook=(original:Function,self:any,args:any[])=>any;
class Hooks{
  private undo:Array<()=>void>=[];
  replace(target:any,key:string,value:unknown){
    const previous=target[key];
    target[key]=value;
    this.undo.push(()=>{target[key]=previous;});
  }
  wrap(target:any,key:string,apply:Hook){this.replace(target,key,new Proxy(target[key],{apply}));}
  restore(){
    for(const undo of this.undo.reverse())undo();
    syncBuiltinESMExports();
  }
}


export function rosterProbe(store:Store,retired:ReadonlySet<string>){
  const hooks=new Hooks(),source=new AsyncLocalStorage<string>(),prototype=Object.getPrototypeOf(store);
  const decoded={peer:0,endpoint:0},registerDecoded={peer:0,endpoint:0},visited=new Set<string>();
  const hookRoutes={calls:0,windowQueries:0,windowRows:0};
  const violations:Record<string,typeof decoded>={};
  hooks.wrap(prototype,'decode',(original,self,args)=>{
    const [kind,id]=args as [string,string];
    if(self===store&&(kind==='peer'||kind==='endpoint')){

      const peerId=kind==='peer'?id:id.slice(0,id.indexOf(':')),origin=source.getStore()??'patrol';
      decoded[kind]++;
      if(origin==='register')registerDecoded[kind]++;
      if(retired.has(peerId)){
        visited.add(peerId);
        const counts=violations[origin]??={peer:0,endpoint:0};
        counts[kind]++;
      }
    }
    return Reflect.apply(original,self,args);
  });
  hooks.wrap(prototype,'codexUserHookRoutes',(original,self,args)=>{
    if(self!==store)return Reflect.apply(original,self,args);
    hookRoutes.calls++;
    return source.run('codexUserHookRoutes',()=>Reflect.apply(original,self,args));
  });

  hooks.wrap(StatementSync.prototype,'all',(original,self,args)=>{
    const rows=Reflect.apply(original,self,args);
    if(source.getStore()==='codexUserHookRoutes'&&/\bFROM\s+peers\b/i.test(self.sourceSQL)){
      hookRoutes.windowQueries++;
      hookRoutes.windowRows+=rows.length;
    }
    return rows;
  });
  return{source,stop(){
    hooks.restore();source.disable();
    return{decoded,registerDecoded,hookRoutes,retiredVisited:visited.size,violations};
  }};
}

function bytes(data:unknown,options:any){
  if(ArrayBuffer.isView(data))return data.byteLength;
  const encoding=typeof options==='string'?options:options?.encoding;
  return typeof data==='string'?Buffer.byteLength(data,encoding||'utf8'):0;
}

function files(hooks:Hooks,handlePrototype:object){
  const methods:Record<string,number>={},groups:Record<string,{calls:number;readBytes:number;writeBytes:number}>={};
  const descriptors=new Map<number,string>(),handles=new WeakMap<object,string>();
  const explicitSync={calls:0,ms:0};
  function group(value:any){
    if(typeof value==='number')return descriptors.get(value)??'unknownFd';
    if(typeof value==='string')return fileGroup(value);
    return handles.get(value)??'other';
  }

  let nested=false;
  function watch(api:object,prefix:string,names:string[]){
    for(const method of names){
      const key=prefix+method,op=method.replace(/Sync$/,'');
      hooks.wrap(api,method,(original,self,args)=>{
        if(nested)return Reflect.apply(original,self,args);
        const handle=api===handlePrototype;
        const family=group(handle?self:args[0]);
        const stats=groups[family]??={calls:0,readBytes:0,writeBytes:0};
        stats.calls++;
        methods[key]=(methods[key]??0)+1;
        const start=op==='fsync'||op==='sync'?performance.now():undefined;
        function complete(value:any){
          if(start!==undefined){explicitSync.calls++;explicitSync.ms+=performance.now()-start;}
          if(op==='open'){
            if(api===fs)descriptors.set(value,family);
            else handles.set(value,family);
          }else if(op==='close')descriptors.delete(args[0]);
          else if(op==='readFile')stats.readBytes+=bytes(value,args[handle?0:1]);
          else if(op==='read')stats.readBytes+=handle?value.bytesRead:value;
          else if(op==='writeFile'||op==='appendFile')stats.writeBytes+=bytes(args[handle?0:1],args[handle?1:2]);
          else if(op==='write')stats.writeBytes+=handle?value.bytesWritten:value;
          return value;
        }

        const callbackApi=api===fs&&!method.endsWith('Sync');
        if(callbackApi&&typeof args.at(-1)==='function'){
          const callback=args.at(-1);
          args[args.length-1]=function(this:unknown,...result:any[]){
            if(!result[0])complete(result[1]);
            return Reflect.apply(callback,this,result);
          };
        }
        nested=true;
        let result;
        try{result=Reflect.apply(original,self,args);}finally{nested=false;}
        if(handle||api===fs.promises)return result.then(complete);
        return callbackApi?result:complete(result);
      });
    }
  }
  const common=['open','readFile','writeFile','appendFile','stat','lstat','readdir','realpath','rename','unlink','mkdir','rm','link','copyFile'];
  watch(fs.realpathSync,'realpathSync.',['native']);
  watch(fs,'',[...common,'close','read','write','fsync','fstat','exists','access','glob','opendir','readlink'].map(op=>op+'Sync').concat('open','close','read'));
  watch(fs.promises,'promises.',common);
  watch(handlePrototype,'handle.',['read','readFile','write','writeFile','appendFile','sync','stat']);
  return {methods,groups,explicitSync};
}

function family(sql:string){
  const verb=/^\s*(\w+)/.exec(sql)?.[1]?.toUpperCase()??'OTHER';
  if(/^\s*SELECT\s+total_changes\(/i.test(sql))return 'SELECT total_changes';

  const table=/\b(?:FROM|INTO|UPDATE|PRAGMA)\s+([a-z_]\w*)/i.exec(sql)?.[1];
  return table?verb+' '+table:verb;
}

function sql(hooks:Hooks,store:object){
  const sqlite=createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite');
  const names=new WeakMap<object,string>();
  const calls:Record<string,{calls:number;ms:number;rows:number;errors:number}>={};
  const storeDecode:Record<string,number>=Object.create(null);
  function timed(key:string,work:()=>any){
    const stats=calls[key]??={calls:0,ms:0,rows:0,errors:0};
    stats.calls++;
    const start=performance.now();
    try{return work();}
    catch(error){stats.errors++;throw error;}
    finally{stats.ms+=performance.now()-start;}
  }

  hooks.replace(sqlite,'DatabaseSync',new Proxy(sqlite.DatabaseSync,{
    construct(target,args,newTarget){
      return timed('new '+fileGroup(String(args[0])),()=>Reflect.construct(target,args,newTarget));
    },
  }));
  for(const op of ['exec','prepare'])hooks.wrap(sqlite.DatabaseSync.prototype,op,(original,self,args)=>
    timed(op+' '+family(args[0]),()=>Reflect.apply(original,self,args)));
  for(const op of ['get','all','run','iterate'])hooks.wrap(sqlite.StatementSync.prototype,op,(original,self,args)=>{
    let name=names.get(self);
    if(!name){name=family(self.sourceSQL);names.set(self,name);}
    const key=op+' '+name;
    const value=timed(key,()=>Reflect.apply(original,self,args)),stats=calls[key]!;
    if(op==='all')stats.rows+=value.length;
    if(op==='get'&&value!==undefined)stats.rows++;
    if(op==='iterate'){

      const next=value.next;
      value.next=function(this:unknown){
        const row=timed('next '+name,()=>next.call(this));
        if(!row.done)stats.rows++;
        return row;
      };
    }
    return value;
  });
  hooks.wrap(store,'decode',(original,self,args)=>{
    const kind=args[0];
    storeDecode[kind]=(storeDecode[kind]??0)+1;
    return Reflect.apply(original,self,args);
  });
  return {calls,storeDecode};
}

function spawns(hooks:Hooks){
  const attempts:Record<string,number>={};
  function record(method:string,command:unknown){
    const key=method+' '+path.basename(String(command??'unknown'));
    attempts[key]=(attempts[key]??0)+1;
  }
  for(const method of ['execSync','execFileSync','spawnSync'])hooks.wrap(cp,method,(original,self,args)=>{
    record(method,method==='execSync'?'shell':args[0]);
    return Reflect.apply(original,self,args);
  });

  const events=channel('child_process');
  function observe(event:unknown){
    const child=(event as {process:cp.ChildProcess}).process;
    process.nextTick(()=>record('async',child.spawnfile));
  }
  events.subscribe(observe);
  return {attempts,stop:()=>events.unsubscribe(observe)};
}

export async function installProbes(){
  const {Store}=await import('../storage/store.js');
  const handle=await fs.promises.open(import.meta.filename,'r');
  const prototype=Object.getPrototypeOf(handle);
  await handle.close();
  const hooks=new Hooks();
  try{
    const jsFs=files(hooks,prototype),sqlite=sql(hooks,Store.prototype),native=spawns(hooks);
    try{syncBuiltinESMExports();}catch(error){native.stop();throw error;}
    return {jsFs,sqlite,spawnAttempts:native.attempts,stop(){native.stop();hooks.restore();}};
  }catch(error){hooks.restore();throw error;}
}
