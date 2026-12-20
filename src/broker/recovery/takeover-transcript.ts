import {constants,lstatSync,realpathSync,statSync,type BigIntStats} from 'node:fs';
import {lstat,open,readdir,realpath,stat} from 'node:fs/promises';
import path from 'node:path';
import {resolveSafeAgyTranscriptPath} from '../../hosts/agy/hook-bundle.js';
import {rolloutHeader,rolloutPathKey,rolloutReads,sameRolloutVersion} from '../../hosts/codex/codex-rollout.js';
import {handoffSessionFile} from '../../hosts/codex/codex-session-profile.js';
import {codexRolloutPath,historyStores,zstdRolloutPath} from '../../hosts/history-layout.js';
import type {Store} from '../../storage/store.js';
import type {Endpoint,Peer} from '../../types.js';
import {sameNativeEndpoint} from '../lifecycle/closed-generation.js';
import {matchesClaudeHistory,matchesDiscoveredHistory,sessionHistoryKey,type HistoryDiscovery,type HistoryProof,type SessionHistoryPatrol} from './session-history.js';
import {currentRecoveryScope,managedRecoveryKey,type ManagedIncident} from './managed-recovery.js';
import type {Takeover} from './takeover.js';
import {resumedSource} from './takeover-foreign.js';
import {legacyClaudeEndpoints} from './takeover-custody.js';

const samePath=(a:string,b:string)=>rolloutPathKey(a)===rolloutPathKey(b);
const absolute=(file:string)=>path.isAbsolute(file)&&!file.split(/[\\/]/).includes('..');
const identity=(s:BigIntStats)=>[s.dev,s.ino,s.birthtimeNs].join(':');
const version=(s:BigIntStats)=>[identity(s),s.size,s.mtimeNs,s.ctimeNs].join(':');
const missing=(error:unknown)=>(error as NodeJS.ErrnoException).code==='ENOENT';


function origins(store:Store,lease:Takeover,peer:Peer){
  const {sessionId,claude,agy,foreground}=lease;
  if(lease.peerId!==peer.id||sessionId!==peer.sessionId||!/^[a-zA-Z0-9_-]+$/.test(sessionId)||
    claude&&peer.host!=='claude'||agy&&peer.host!=='agy')return;
  const target=claude?.target;
  const resumed=lease.conflictOnly?resumedSource(store,lease,peer):undefined;
  if(lease.conflictOnly&&!resumed)return;
  if(target&&(target.peerId!==peer.id||target.sessionId!==sessionId))return;
  const legacy=claude&&!claude.target&&!claude.foreground?legacyClaudeEndpoints(store,lease):[];
  const endpoints=[lease.adopted?.endpoint,lease.endpoint,claude?.endpoint,claude?.foreground,...(claude?.otherEndpoints??[]),...legacy]
    .filter((ep):ep is Endpoint=>!!ep);
  const current=resumed?.endpoints??store.endpoints(peer.id).filter(ep=>endpoints.some(original=>sameNativeEndpoint(original,ep))||
    agy?.endpointEpoch&&ep.epoch===agy.endpointEpoch&&ep.bindingEpoch===agy.bindingEpoch&&
    ep.pid===foreground?.pid&&ep.procStart===foreground?.procStart);
  const homes=new Set<string>(),paths=new Set<string>();
  if(resumed)homes.add(resumed.marker.configHome);
  if(agy)homes.add(agy.configHome);
  if(target?.configHome)homes.add(target.configHome);
  if(lease.window?.previousClaudeBinding)homes.add(lease.window.previousClaudeBinding.configHome);
  for(const ep of [...endpoints,...current]){
    if(ep.peerId!==peer.id||ep.managedSessionId&&ep.managedSessionId!==sessionId)return;
    if(ep.configHome)homes.add(ep.configHome);
    if(ep.nativeSession?.transcriptPath)paths.add(ep.nativeSession.transcriptPath);
  }
  const known=store.setting<HistoryProof>(sessionHistoryKey(peer.id));
  const proof=known?.host===peer.host&&known.sessionId===sessionId?known:undefined;
  if(proof){homes.add(proof.configHome);paths.add(proof.file);}
  if(peer.host==='codex'){
    const known=store.setting<{sessionId:string;file:string}>('codexTranscript:'+peer.id);
    if(known?.sessionId===sessionId)paths.add(known.file);
  }
  if(!homes.size||![...homes,...paths].every(absolute))return;
  return{homes:[...homes],paths:[...paths],proof};
}

async function optionalFile(file:string){
  try{return await lstat(file,{bigint:true});}catch(error){if(!missing(error))throw error;}
}

function claudeProjectFile(projects:string,file:string,sessionId:string){
  const relative=path.relative(projects,file),parts=relative.split(path.sep);
  return !path.isAbsolute(relative)&&parts.length===2&&parts[0]!=='..'&&samePath(file,path.join(projects,parts[0]!,sessionId+'.jsonl'));
}


export async function claudeFile(projects:string,sessionId:string,pinned?:string){
  const name=sessionId+'.jsonl';
  let file=pinned;
  if(!file){
    for(const entry of await readdir(projects,{withFileTypes:true})){
      if(!entry.isDirectory())continue;
      const candidate=path.join(projects,entry.name,name);
      const found=await optionalFile(candidate);
      if(!found)continue;
      if(file||!found.isFile())return;
      file=candidate;
    }
  }
  if(!file)return;
  const actual=await realpath(file);
  if(claudeProjectFile(projects,actual,sessionId))return actual;
}

type Probe=(file:string,stat:BigIntStats)=>Promise<boolean>;

async function fileVersion(store:Store,peer:Peer,file:string,sessionId:string,probe?:Probe){
  const before=await lstat(file,{bigint:true});
  if(!before.isFile()||!before.ino||!before.size||!Number.isSafeInteger(Number(before.size)))return;
  if(probe)return await probe(file,before)?version(before):undefined;
  const handle=await open(file,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
  try{
    if(!sameRolloutVersion(before,await handle.stat({bigint:true})))return;
    if(peer.host==='codex'){
      if(!await rolloutHeader(rolloutReads(handle),Number(before.size),sessionId))return;
    }else{

      if(!(await handle.read(Buffer.allocUnsafe(1),0,1,0)).bytesRead)return;
      if(peer.host==='claude'&&!await matchesClaudeHistory(store,file,sessionId))return;
    }
    return version(before);
  }finally{await handle.close();}
}


async function agyConversation(home:string,sessionId:string){
  const directory=path.join(home,'conversations'),parent=await optionalFile(directory);
  if(!parent)return {stamp:'',modifiedAt:0};
  if(!parent.isDirectory()||!samePath(await realpath(directory),directory))throw Error('会话库目录身份不明');
  const files=await Promise.all(['.db','.db-wal','.db-shm','.pb'].map(async suffix=>{
    const entry=await optionalFile(path.join(directory,sessionId+suffix));
    if(entry&&!entry.isFile())throw Error('原会话库不是普通文件');
    return entry;
  }));

  return {stamp:[identity(parent),...files.map(entry=>entry&&version(entry))].join('|'),
    modifiedAt:Math.max(...files.map(entry=>Number(entry?.mtimeMs??0)))};
}

async function agySource(home:string,sessionId:string,paths:string[]){
  const logs=path.join(home,'brain',sessionId,'.system_generated','logs');
  const normal=path.join(logs,'transcript.jsonl'),full=path.join(logs,'transcript_full.jsonl');
  const file=resolveSafeAgyTranscriptPath(normal,sessionId,home);
  if(!file||paths.some(p=>!samePath(p,normal)&&!samePath(p,full)))return;
  const other=await optionalFile(samePath(file,full)?normal:full);
  if(other&&(!other.isFile()||!samePath(file,full)))return;
  const conversation=await agyConversation(home,sessionId);
  return{file,other:[other&&version(other),conversation.stamp].join('|'),
    modifiedAt:Math.max(Number(other?.mtimeMs??0),conversation.modifiedAt)};
}


export async function takeoverTranscript(store:Store,lease:Takeover,peer:Peer):Promise<{file:string;stamp:string;configHome:string;modifiedAt:number}|undefined>{
  try{
    const source=origins(store,lease,peer);
    if(!source)return;
    return (await observeTranscript(store,peer,lease.sessionId,source,lease.agy?.configHome))?.sample;
  }catch{return;}
}


export async function detachedClaudeTranscript(store:Store,peer:Peer,sessionId:string,configHome:string,paths:string[],proof?:HistoryProof){
  if(peer.host!=='claude'||!/^[a-zA-Z0-9_-]+$/.test(sessionId))return;
  const homes=[configHome];
  if(proof){
    if(proof.host!=='claude'||proof.sessionId!==sessionId)return;
    homes.push(proof.configHome);paths=[...paths,proof.file];
  }
  if(![...homes,...paths].every(absolute))return;
  return observeTranscript(store,peer,sessionId,{homes,paths,proof});
}


export function historyHomeKey(recovery?:ManagedIncident,launch?:{configHomeKey?:string}):string|false|undefined{
  const keys=[launch?.configHomeKey,recovery?.proof.configHomeKey,recovery?.configHome].filter((key):key is string=>!!key);
  if(keys.some(key=>!path.isAbsolute(key)||path.relative(keys[0]!,key)))return false;
  return keys[0];
}


export async function recoveredTranscript(store:Store,peer:Peer,endpoint:Endpoint,discovery:HistoryDiscovery,reads?:SessionHistoryPatrol['reads']){
  const {id,host,sessionId}=peer;
  if(!sessionId||!/^[a-zA-Z0-9_-]+$/.test(sessionId)||endpoint.peerId!==id||
    endpoint.managedSessionId&&endpoint.managedSessionId!==sessionId)return;
  const origins=()=>{
    const launch=store.setting<{sessionId:string;configHome?:string;configHomeKey?:string}>('managedLaunchProof:'+id);
    const incident=store.setting<ManagedIncident>(managedRecoveryKey(id));
    const recovery=incident?.sessionId===sessionId&&incident.host===host&&currentRecoveryScope(incident,store.cooperationFor(id))?incident:undefined;
    const known=host==='codex'?store.setting<{sessionId:string;file:string}>('codexTranscript:'+id):undefined;
    const homes=[endpoint.configHome,launch?.sessionId===sessionId?launch.configHome:undefined,recovery?.configHome];
    const paths=[endpoint.nativeSession?.transcriptPath,known?.sessionId===sessionId?known.file:undefined];
    const unique=(values:(string|undefined)[])=>[...new Set(values.filter((p):p is string=>!!p))];
    const physicalHome=historyHomeKey(recovery,launch?.sessionId===sessionId?launch:undefined);
    return {homes:unique(homes),physicalHome,paths:unique(paths),proof:undefined,incident:recovery?.id,nextAt:recovery?.nextAt,
      failure:store.getPeer(id)?.launchFailure?.at};
  };
  const source=origins();
  if(source.physicalHome===false||!source.homes.length||![...source.homes,...source.paths].every(absolute))return;
  const scope=JSON.stringify(source);
  const result=await observeTranscript(store,peer,sessionId,source,source.physicalHome,(file,stat)=>matchesDiscoveredHistory(peer,file,stat,discovery,reads));
  if(!result)return;
  return ()=>{
    try{return scope===JSON.stringify(origins())&&result.current();}catch{return false;}
  };
}


export async function archivedTranscript(store:Store,peer:Peer,configHome:string,configHomeKey:string){
  const {sessionId}=peer;
  if(!sessionId||!/^[a-zA-Z0-9_-]+$/.test(sessionId)||!absolute(configHome))return;
  const known=store.setting<HistoryProof>(sessionHistoryKey(peer.id));
  const proof=known?.host===peer.host&&known.sessionId===sessionId?known:undefined;
  return observeTranscript(store,peer,sessionId,{homes:[configHome],paths:[],proof},configHomeKey,
    (file,stat)=>matchesDiscoveredHistory(peer,file,stat,{}));
}

async function observeTranscript(store:Store,peer:Peer,sessionId:string,source:NonNullable<ReturnType<typeof origins>>,expectedHome?:string,probe?:Probe){
  try{
    const {homes,proof}=source,paths:string[]=[],absent:string[]=[];
    const roots=new Map<string,string>();
    const root=async(directory:string,name?:string)=>{
      const actual=await realpath(directory),info=await stat(actual,{bigint:true});
      if(!info.isDirectory()||!info.ino)throw Error('无法确认原生记录目录身份');
      const expected=name&&proof?.storeIdentities?.[name];
      if(expected&&identity(info)!==[expected.dev,expected.ino,expected.birthtime].join(':'))throw Error('原生历史库已替换');
      roots.set(directory,identity(info));return actual;
    };
    const home=await root(homes[0]!);
    if(proof&&!samePath(proof.realHome,home)||expectedHome!==undefined&&!samePath(expectedHome,home))return;
    for(const dir of homes.slice(1))if(!samePath(await root(dir),home))return;

    for(const p of source.paths){
      const logical=probe&&peer.host==='codex'?codexRolloutPath(p):p;
      let candidate=logical,info=await optionalFile(candidate);
      if(!info&&probe&&peer.host==='codex'&&logical.endsWith('.jsonl')){
        candidate=logical+'.zst';info=await optionalFile(candidate);
      }
      if(!info&&probe&&peer.host!=='agy'){absent.push(logical);continue;}
      if(!info?.isFile())return;
      paths.push(candidate);
    }
    const pinned=absent.length?undefined:paths[0];
    let file:string|undefined,other:string|undefined,modifiedAt=0;
    if(peer.host==='agy'){
      const agy=await agySource(home,sessionId,paths);
      if(!agy)return;
      ({file,other,modifiedAt}=agy);
    }else if(peer.host==='claude'){
      const projects=await root(path.join(home,'projects'),'projects');
      const aliases=[projects,...[home,...homes].map(dir=>path.join(dir,'projects'))];
      if(absent.some(p=>!aliases.some(dir=>claudeProjectFile(dir,p,sessionId))))return;
      file=await claudeFile(projects,sessionId,pinned);
    }else{
      file=await handoffSessionFile(home,sessionId,AbortSignal.timeout(4000),pinned,absent);
      if(!file||!probe&&zstdRolloutPath(file))return;
      let located=false;
      for(const name of historyStores.codex){
        const directory=path.join(home,name);
        if(!await optionalFile(directory))continue;
        const relative=path.relative(await root(directory,name),file);
        if(!path.isAbsolute(relative)&&relative!=='..'&&!relative.startsWith('..'+path.sep)){located=true;break;}
      }
      if(!located)return;
    }
    if(!file)return;
    const stamp=await fileVersion(store,peer,file,sessionId,probe);
    if(!stamp)return;
    if(peer.host==='agy'){
      const again=await agySource(home,sessionId,paths);
      if(again?.file!==file||again.other!==other)return;
    }else for(const p of paths)if(!samePath(await realpath(p),file))return;
    for(const [directory,id] of roots)if(identity(await stat(directory,{bigint:true}))!==id)return;
    if(!samePath(await realpath(file),file))return;
    const after=await lstat(file,{bigint:true});
    if(!after.isFile()||version(after)!==stamp)return;
    const sample={file,configHome:home,stamp:[...roots.values(),stamp,other].join('|'),modifiedAt:Math.max(Number(after.mtimeMs),modifiedAt)};

    const current=()=>{
      for(const [directory,id] of roots)if(identity(statSync(directory,{bigint:true}))!==id)return false;
      for(const p of absent)if(lstatSync(p,{throwIfNoEntry:false})||peer.host==='codex'&&lstatSync(p+'.zst',{throwIfNoEntry:false}))return false;
      if(zstdRolloutPath(sample.file)&&lstatSync(codexRolloutPath(sample.file),{throwIfNoEntry:false}))return false;
      return paths.every(p=>samePath(realpathSync.native(p),sample.file))&&version(lstatSync(sample.file,{bigint:true}))===stamp;
    };
    return{sample,current};
  }catch{return;}
}
