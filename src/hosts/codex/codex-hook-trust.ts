import { lstatSync, readdirSync, realpathSync, statSync, type BigIntStats } from 'node:fs';
import path from 'node:path';
import {isDeepStrictEqual} from 'node:util';
import { configClient } from './stdio-codex.js';
import { selectFromProfiles } from '../host-launch.js';
import { launchProfiles, sameLiteralPath } from '../launch-profiles.js';
import type { BridgeConfig, Peer } from '../../types.js';
import { trustRequiredAdvice } from './codex-hook-text.js';

export type HookTrust='trusted'|'required'|'unknown';
export type HookTrustIssue='hooks_trust_required'|'hooks_restart_required';
export const hookApprovalRequired=(error:string)=>/plugin contents changed;\s*hook approval required/i.test(error);
export const hookTimedOut=(error:string)=>/\bhook timed out\b|\bhook[^;\n]*\btimeout\b/i.test(error);
export type NativeHookCause='approval_required'|'guard_timeout'|'host_timeout'|'execution_failed'|'unknown';


export function nativeHookFailure(entries:unknown,guarded?:string):{cause:NativeHookCause;detail:string}{
  if(guarded)return{cause:'guard_timeout',detail:guarded};
  let timeout:string|undefined,execution=false;
  if(Array.isArray(entries))for(const entry of entries){
    if(entry?.kind!=='error'||typeof entry.text!=='string')continue;
    const error=entry.text;
    if(hookApprovalRequired(error))return{cause:'approval_required',detail:'plugin contents changed; hook approval required'};
    if(hookTimedOut(error)){
      const limit=/timed out after\s+(\d+(?:\.\d+)?)s\b/i.exec(error);
      timeout=limit&&Number.isFinite(Number(limit[1]))?'hook timed out after '+Number(limit[1])+'s':'hook timed out';
    }
    if(/\b(?:failed to (?:run|execute|spawn|start)|exit(?:ed)? (?:with )?(?:code|status)|command (?:failed|not found)|ENOENT|EACCES)\b/i.test(error))execution=true;
  }
  if(timeout)return{cause:'host_timeout',detail:timeout};
  return execution?{cause:'execution_failed',detail:'native hook execution failed'}:{cause:'unknown',detail:'native hook failure, cause unknown'};
}


export function nativeHookErrorShape(entries:unknown){
  const words=new Set<string>();
  let sampledErrors=0,errno:string|undefined,exitStatus:number|undefined;
  if(Array.isArray(entries))for(const entry of entries.slice(0,16)){
    if(entry?.kind!=='error'||typeof entry.text!=='string')continue;
    sampledErrors++;

    const sample:string=entry.text.length>1024?entry.text.slice(0,1024)+'_':entry.text;
    errno??=/\b(?:ENOENT|EACCES|EPERM|ENOEXEC|E2BIG|EAGAIN|EMFILE|ENFILE|ENOMEM|ENOSPC|EPIPE|EIO|EBUSY|ENOTDIR|ECONNRESET|ECONNREFUSED|ETIMEDOUT)\b/.exec(sample)?.[0];
    if(exitStatus===undefined){
      const match=/\bexit(?:ed)? (?:with )?(?:code|status)(?:\s*[:=]\s*|\s+)(\d{1,3})(?=$|[\s,;)])/i.exec(sample);
      if(match&&Number(match[1])<=255)exitStatus=Number(match[1]);
    }
    for(const word of sample.match(/\b(?:spawn|signal|killed|permission|denied|pipe|closed|stdin|stdout|stderr|json|parse|decode|schema|invalid|unexpected|missing|unsupported)\b/gi)??[])words.add(word.toLowerCase());
  }
  return {sampledErrors,keywords:[...words].sort(),...(errno?{errno}:{}),...(exitStatus!==undefined?{exitStatus}:{})};
}

export function hookTrustMessage(peer:Pick<Peer,'id'|'owner'>,issue:HookTrustIssue,human=false):string{
  if(issue==='hooks_trust_required')return human
    ?'Codex 的 nxbridge hooks 需要重新信任：在使用该配置目录的 Codex 窗口里打开 /hooks，信任 nxbridge。'
    :trustRequiredAdvice;
  if(peer.owner==='nxbridge')return human
    ?`Codex 已信任新版 hooks，但这个后台会话还在用旧的信任状态；nxbridge 会在它空闲时自动按原会话重启。要马上处理，可在它空闲后运行 nxbridge restart codex --member ${peer.id}（不要在这个 Codex 里运行）。`
    :`hooks trusted on disk; this bg session still runs old snapshot; nxbridge auto-restarts it (same session) when idle; if hooks keep failing, when idle run nxbridge restart codex --member ${peer.id}, not from that codex's own session (AI may run it for the user)`;
  return human
    ?'Codex 已信任新版 hooks，但该会话仍使用旧定义或信任快照；请等它空闲后退出并按原会话 ID 恢复，或重新打开该 Codex 会话。'
    :'hooks trusted on disk but this Codex session still runs old definitions/trust snapshot; when idle, user exits and resumes the same session id (or reopens it); tell user';
}

interface NativeHook {pluginId?:string;enabled?:boolean;trustStatus?:string;currentHash?:string}
interface HookListEntry {cwd?:string;hooks?:NativeHook[]}

export function projectHookTrust(rows:HookListEntry[],cwd:string,single=true):HookTrust{
  const matches=rows.filter(row=>row.cwd?pathKey(row.cwd)===pathKey(cwd):single);
  return matches.length===1?hookTrustFromList(matches[0]!.hooks??[]):'unknown';
}
export function hookTrustFromList(hooks:NativeHook[]):HookTrust{
  const own=hooks.filter(hook=>hook.pluginId==='nxbridge@nxbridge-local'&&hook.enabled!==false);
  if(own.some(hook=>hook.trustStatus==='untrusted'||hook.trustStatus==='modified'))return'required';
  return own.length&&own.every(hook=>hook.trustStatus==='trusted'||hook.trustStatus==='managed')?'trusted':'unknown';
}


const hookProfiles=new Map<string,ReturnType<typeof launchProfiles>>();
export function selectCodexHookLaunch(config:BridgeConfig,home:string,cwd:string,configHome=config.codexHome){
  let profiles=hookProfiles.get(home);
  if(!profiles){
    profiles=launchProfiles(home,'codex');
    if(!hookProfiles.size)queueMicrotask(()=>hookProfiles.clear());
    hookProfiles.set(home,profiles);
  }
  const scoped=config.codexHome&&configHome&&!sameLiteralPath(config.codexHome,configHome)?{...config,codexHome:undefined}:config;
  return selectFromProfiles(profiles,scoped,{cwd,configHome});
}


export async function readCodexHookTrust(config:BridgeConfig,home:string,configHome:string,cwd:string):Promise<HookTrust>{
  const client=await configClient(config,home,selectCodexHookLaunch(config,home,cwd,configHome),undefined,'hook-trust');
  try{
    const result=await client.request('hooks/list',{cwds:[cwd]},{timeout:5000});
    return projectHookTrust(result.data??[],cwd);
  }finally{await client.close();}
}

const cacheLifetime=60000;

const maintenanceLifetime=15*cacheLifetime;

export function hookTrustReader(config:BridgeConfig,home:string,signal:()=>AbortSignal){
  type Request={cwd:string;resolve:(value:HookTrust)=>void;reject:(error:unknown)=>void};
  type Group={launch:ReturnType<typeof selectCodexHookLaunch>;requests:Request[];signal:AbortSignal};
  const groups:Group[]=[];
  const check=async({launch,requests,signal}:Group):Promise<HookTrust[]>=>{
    const client=await configClient(config,home,launch,signal,'hook-trust');
    try{
      const result=await client.request('hooks/list',{cwds:requests.map(item=>item.cwd)},{timeout:5000});
      return requests.map(request=>projectHookTrust(result.data??[],request.cwd,requests.length===1));
    }finally{await client.close();}
  };
  return async(configHome:string,cwd:string):Promise<HookTrust>=>{
    const launch=selectCodexHookLaunch(config,home,cwd,configHome),current=signal();
    const {PWD:_,...env}=launch.env;
    let batch=groups.find(group=>{
      if(group.signal!==current||group.launch.configHome!==launch.configHome||!isDeepStrictEqual(group.launch.executable,launch.executable))return false;
      const {PWD:__,...other}=group.launch.env;
      return isDeepStrictEqual(other,env);
    });
    if(!batch){
      batch={launch,requests:[],signal:current};
      if(!groups.length)queueMicrotask(()=>{
        for(const group of groups.splice(0))void check(group).then(
          results=>group.requests.forEach((item,index)=>item.resolve(results[index]!)),
          error=>group.requests.forEach(item=>item.reject(error)));
      });
      groups.push(batch);
    }
    return new Promise<HookTrust>((resolve,reject)=>batch.requests.push({cwd,resolve,reject}));
  };
}
const pathKey=(file:string)=>process.platform==='win32'?file.replaceAll('/','\\').toLowerCase():file;
type TrustPaths=[home:string,cwd:string];
export interface HookTrustObservation {
  current(configHome:string,cwd:string):HookTrust;
  configKey(configHome:string):string;
  check(configHome:string,cwd:string,options:{refreshExpired?:boolean}):Promise<HookTrust>;
}

function canonicalHome(resolved:string):string|undefined{
  try{return realpathSync.native(resolved);}
  catch{return undefined;}
}
function trustPaths(home:string,cwd:string):TrustPaths|undefined{

  const canonical=canonicalHome(path.resolve(home));return canonical?[canonical,path.resolve(cwd)]:undefined;
}

type FileStamp=[file:string,metadata:string];

function fileStamp(file:string,info:BigIntStats):FileStamp{
  return [pathKey(file),`${info.dev}:${info.ino}:${info.mode}:${info.size}:${info.mtimeNs}:${info.ctimeNs}`];
}

function addConfigStamp(stamps:FileStamp[],file:string):void{
  const info=statSync(file,{bigint:true,throwIfNoEntry:false});
  if(info)stamps.push(fileStamp(file,info));
}

function addTreeStamps(stamps:FileStamp[],root:string):void{
  const base=statSync(root,{bigint:true,throwIfNoEntry:false});
  if(!base)return;
  const pending=[{file:root,info:base}];
  while(pending.length){
    const {file,info}=pending.pop()!;
    stamps.push(fileStamp(file,info));
    if(!info.isDirectory())continue;
    for(const name of readdirSync(file).sort()){
      const child=path.join(file,name);
      pending.push({file:child,info:lstatSync(child,{bigint:true})});
    }
  }
}


function directoryStamp(directory:string):FileStamp{
  const info=statSync(directory,{bigint:true});return[pathKey(directory),`${info.dev}:${info.ino}`];
}

function homeStamps(home:string):FileStamp[]|undefined{
  try{
    const stamps=[directoryStamp(home)];
    addConfigStamp(stamps,path.join(home,'config.toml'));
    addTreeStamps(stamps,path.join(home,'.hook-trust'));
    addTreeStamps(stamps,path.join(home,'plugins','cache','nxbridge-local','nxbridge'));
    return stamps;
  }catch{return undefined;}
}

function trustStamp(home:string,cwd:string,readHome=homeStamps):string|undefined{
  try{
    const shared=readHome(home);if(!shared)return undefined;

    const [identity,...files]=shared,stamps=[identity!,directoryStamp(cwd),...files];
    addConfigStamp(stamps,path.join(cwd,'config.toml'));
    for(let directory=cwd;;){
      addConfigStamp(stamps,path.join(directory,'.codex','config.toml'));
      const parent=path.dirname(directory);
      if(parent===directory)break;
      directory=parent;
    }
    return JSON.stringify(stamps);
  }catch{return undefined;}
}

interface TrustCheck {
  lastUsed:number;
  stamp:string|undefined;
  work:Promise<HookTrust>;
  pendingRequired?:boolean;
  settled?:{at:number;result:HookTrust;retryAfter?:number;timeout?:boolean};
}

function stillCurrent(check:TrustCheck,stamp:string|undefined):boolean{
  if(stamp!==undefined&&check.stamp===stamp)return true;

  check.stamp=undefined;
  return false;
}


export class CodexHookTrust {
  private checks=new Map<string,TrustCheck>();
  private usage=0;
  private screening?:{
    canonical:Map<string,string|undefined>;
    homes:Map<string,FileStamp[]|undefined>;
    projects:Map<string,string|undefined>;
  };
  constructor(private read:(configHome:string,cwd:string)=>Promise<HookTrust>){}

  launchChanged():void{
    for(const entry of this.checks.values())entry.stamp=undefined;
    this.checks.clear();
  }

  discardPending():void{
    for(const [key,entry] of this.checks)if(!entry.settled)this.checks.delete(key);
  }

  prune(scopes:Iterable<{configHome:string;cwd:string}>):void{
    const idleLimit=128;
    if(this.checks.size<=idleLimit)return;
    const active=this.observe(({configKey})=>{
      const keys=new Set<string>();
      for(const {configHome,cwd} of scopes)keys.add(JSON.stringify([configKey(configHome),pathKey(path.resolve(cwd))]));
      return keys;
    });
    const idle=[...this.checks].filter(([key,entry])=>entry.settled&&!active.has(key));
    if(idle.length<=idleLimit)return;
    idle.sort((a,b)=>a[1].lastUsed-b[1].lastUsed);
    for(let i=0;i<idle.length-idleLimit;i++)this.checks.delete(idle[i]![0]);
  }
  private lookup(key:string):TrustCheck|undefined{
    const entry=this.checks.get(key);
    if(entry)entry.lastUsed=++this.usage;
    return entry;
  }
  current(configHome:string,cwd:string):HookTrust{
    return this.snapshot(configHome,cwd).trust;
  }
  unresolved(configHome:string,cwd:string):'pending'|'timeout'|'unknown'{
    const paths=trustPaths(configHome,cwd);if(!paths)return'unknown';
    const entry=this.checks.get(JSON.stringify(paths.map(pathKey))),stamp=trustStamp(...paths);
    if(!stamp)return'unknown';

    if(!entry||!stillCurrent(entry,stamp)||!entry.settled)return'pending';
    return entry.settled.timeout?'timeout':'unknown';
  }
  snapshot(configHome:string,cwd:string):{trust:HookTrust;revision?:string;checkedAt?:number}{
    const paths=trustPaths(configHome,cwd);if(!paths)return{trust:'unknown'};
    return this.snapshotAt(paths,JSON.stringify(paths.map(pathKey)));
  }

  screenMaintenance(configHome:string,cwd:string){
    if(!this.screening){
      this.screening={canonical:new Map(),homes:new Map(),projects:new Map()};
      queueMicrotask(()=>{this.screening=undefined;});
    }
    const {canonical,homes,projects}=this.screening,absolute=path.resolve(configHome);
    if(!canonical.has(absolute))canonical.set(absolute,canonicalHome(absolute));
    const home=canonical.get(absolute);
    if(!home)return{trust:'unknown' as const};
    const paths:TrustPaths=[home,path.resolve(cwd)];

    const scope=JSON.stringify(paths);
    return this.snapshotAt(paths,JSON.stringify(paths.map(pathKey)),()=>{
      if(!projects.has(scope))projects.set(scope,trustStamp(...paths,home=>{
        if(!homes.has(home))homes.set(home,homeStamps(home));
        return homes.get(home);
      }));
      return projects.get(scope);
    });
  }

  observe<T>(work:(observation:HookTrustObservation)=>T):T{
    const homes=new Map<string,string|undefined>(),stamps=new Map<string,FileStamp[]|undefined>(),results=new Map<string,HookTrust>();
    const resolve=(configHome:string)=>{
      const absolute=path.resolve(configHome);

      if(!homes.has(absolute))homes.set(absolute,canonicalHome(absolute));
      return{absolute,canonical:homes.get(absolute)};
    };
    const readHome=(home:string)=>{if(!stamps.has(home))stamps.set(home,homeStamps(home));return stamps.get(home);};
    const pathsFor=(home:string,cwd:string):TrustPaths|undefined=>{
      const {canonical}=resolve(home);return canonical?[canonical,path.resolve(cwd)]:undefined;
    };
    return work({
      configKey:configHome=>{const {absolute,canonical}=resolve(configHome);return pathKey(canonical??absolute);},
      current:(configHome,cwd)=>{
        const paths=pathsFor(configHome,cwd);if(!paths)return'unknown';
        const scope=JSON.stringify(paths),prior=results.get(scope);
        if(prior!==undefined)return prior;
        const trust=this.snapshotAt(paths,JSON.stringify(paths.map(pathKey)),()=>trustStamp(...paths,readHome)).trust;results.set(scope,trust);return trust;
      },

      check:(configHome,cwd,options)=>{
        const paths=pathsFor(configHome,cwd);return paths?this.checkAt(paths,configHome,options,readHome):Promise.resolve('unknown');
      },
    });
  }
  private snapshotAt(paths:TrustPaths,key:string,readStamp=()=>trustStamp(...paths)):{trust:HookTrust;revision?:string;checkedAt?:number}{
    const entry=this.lookup(key);
    if(!entry?.stamp||!stillCurrent(entry,readStamp()))return{trust:'unknown'};
    return{trust:entry.settled?.result??(entry.pendingRequired?'required':'unknown'),revision:entry.stamp,checkedAt:entry.settled?.at};
  }
  check(configHome:string,cwd:string,options:{refreshExpired?:boolean}={}):Promise<HookTrust>{
    const paths=trustPaths(configHome,cwd);if(!paths)return Promise.resolve('unknown');
    return this.checkAt(paths,configHome,options);
  }
  private checkAt(paths:TrustPaths,configHome:string,options:{refreshExpired?:boolean},readHome=homeStamps):Promise<HookTrust>{
    const key=JSON.stringify(paths.map(pathKey)),stamp=trustStamp(...paths,readHome),previous=this.lookup(key);
    if(previous){
      const valid=stillCurrent(previous,stamp);
      if(!previous.settled)return previous.work;
      const age=Date.now()-previous.settled.at;
      const lifetime=previous.settled.retryAfter??(options.refreshExpired===false?maintenanceLifetime:cacheLifetime);
      if(valid&&age>=0&&age<lifetime)return previous.work;
    }
    if(stamp===undefined)return Promise.resolve('unknown');

    const pendingRequired=previous?.stamp===stamp&&previous.settled?.result==='required';
    const entry:TrustCheck={lastUsed:++this.usage,stamp,pendingRequired,work:Promise.resolve().then(async()=>{
      let result:HookTrust,timeout=false;

      const loginHome=path.resolve(configHome);
      try{result=await this.read(loginHome,paths[1]);}
      catch(error){result='unknown';timeout=(error as {code?:string})?.code==='timeout';}
      if(!stillCurrent(entry,trustStamp(...paths))||canonicalHome(loginHome)!==paths[0])result='unknown';
      const priorDelay=previous?.stamp===stamp?previous.settled?.retryAfter:undefined;
      const retryAfter=result==='unknown'?Math.min(maintenanceLifetime,priorDelay?2*priorDelay:cacheLifetime):undefined;
      entry.settled={at:Date.now(),result,retryAfter,timeout};
      return result;
    })};
    this.checks.set(key,entry);
    return entry.work;
  }
}
