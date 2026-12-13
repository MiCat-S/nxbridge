import { createHash } from 'node:crypto';
import { lstatSync, rmdirSync, unlinkSync, type Stats } from 'node:fs';
import { lstat, opendir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { crc32 } from 'node:zlib';
import { currentCreationBoot, creationBootChanged, type CreationBoot } from '../process/creation-boot.js';
import { WINDOWS_IDENTITY_REVISION } from '../process/windows/identity-revision.js';
import { atomicJson, readJson } from '../shared/files.js';
import { managedMarker, matchesManagedMarker } from './installation.js';

const week=7*24*60*60*1000;
const directory=(file:string)=>lstatSync(file,{throwIfNoEntry:false})?.isDirectory();
function plainHome(home:string):boolean{
  const absolute=path.resolve(home),root=path.parse(absolute).root;
  let current=root;
  for(const name of absolute.slice(root.length).split(path.sep)){
    current=path.join(current,name);
    if(!directory(current))return false;
  }
  return true;
}
const oldFile=(info:Stats,before:number)=>info.isFile()&&info.nlink===1&&info.mtimeMs<before;
function unchanged(file:string,seen:Stats):boolean{
  const now=lstatSync(file,{throwIfNoEntry:false});
  return !!now&&now.isFile()&&now.nlink===1&&now.dev===seen.dev&&now.ino===seen.ino&&now.ctimeMs===seen.ctimeMs&&now.mtimeMs===seen.mtimeMs;
}



function cachedBuild(data:Buffer,name:string,prefix:Buffer):string|undefined{
  if(data.length<=20||data.readUInt32LE()!==0x8adfdbb2||data.readUInt32LE(8)!==data.length-20)return;
  const offset=data.indexOf(prefix);
  if(offset<0)return;
  const start=offset+prefix.length;
  const match=/^(\d+\.\d+\.\d+(?:[-+][\w.-]+)?-[a-f0-9]{12})\/[\w.-]+?\.mjs/.exec(data.toString('latin1',start,start+512));
  if(match&&crc32(data.subarray(offset,start+match[0].length),crc32(Buffer.from([1])))===parseInt(name,16))return match[1];
}

async function pruneCompileCache(home:string,run:string,before:number):Promise<void>{
  const cache=path.join(run,'compile-cache'),runtime=path.join(home,'runtime');
  if(!directory(cache))return;
  const prefix=Buffer.from(pathToFileURL(runtime).href+'/');
  let entries=2048,bytes=64*1024*1024;
  for await(const version of await opendir(cache)){
    if(--entries<0)return;

    if(!version.isDirectory()||!/^v\d+\.\d+\.\d+-[a-z0-9]+-[a-f0-9]{8}(?:-\d+)?$/.test(version.name))continue;
    const folder=path.join(cache,version.name);
    let removed=false;
    for await(const item of await opendir(folder)){
      if(--entries<0)return;
      if(!item.isFile()||!/^[a-f0-9]{8}$/.test(item.name))continue;
      const file=path.join(folder,item.name);
      try{
        const info=await lstat(file);
        if(!oldFile(info,before)||info.size>4*1024*1024)continue;
        if((bytes-=info.size)<0)return;
        const build=cachedBuild(await readFile(file),item.name,prefix);
        if(!build||!directory(home)||!directory(run)||!directory(cache)||!directory(folder)||!directory(runtime))continue;
        if(lstatSync(path.join(runtime,build),{throwIfNoEntry:false})||!unchanged(file,info))continue;
        unlinkSync(file);removed=true;
      }catch{                     }
    }
    if(removed&&!version.name.startsWith(process.version+'-')&&directory(home)&&directory(run)&&directory(cache)&&directory(folder)){
      try{rmdirSync(folder);}catch{                    }
    }
  }
}

interface HelperEvidence {folder:string;stamp:string;digest:string;removing:boolean}
interface HelperRetirement {owner:string;version:1;boot:CreationBoot;helpers:Record<string,HelperEvidence>}
const fileKey=(info:Stats)=>[info.dev,info.ino,info.birthtimeMs].join(':');
const validRevision=(value:unknown):value is string=>typeof value==='string'&&/^[a-f0-9]{16}$/.test(value);


async function runtimeSnapshotCurrent(home:string,retained:string[]):Promise<boolean>{
  const expected=new Set(retained.map(root=>path.basename(root)));
  for await(const item of await opendir(path.join(home,'runtime'))){
    if(!item.isDirectory()||!expected.delete(item.name))return false;
  }
  return !expected.size;
}

async function pruneHelpers(home:string,run:string,retained:string[],before:number,retired:Set<string|undefined>,preparedRevision?:string):Promise<void>{
  const keep=new Set([WINDOWS_IDENTITY_REVISION]);
  if(preparedRevision)keep.add(preparedRevision);

  if(retained.length>128)return;
  for(const root of retained){
    const marker=path.join(root,'.nxbridge-runtime.json');
    if(path.relative(path.join(home,'runtime'),path.dirname(root))||!directory(root))return;
    const info=await lstat(marker);
    if(!info.isFile()||info.size>16384)return;
    const revision=JSON.parse(await readFile(marker,'utf8')).identityRevision;
    if(!validRevision(revision))return;
    keep.add(revision);
  }


  const ledger=path.join(run,'.nxbridge-helper-retirement.json'),seen=lstatSync(ledger,{throwIfNoEntry:false});
  let previous:HelperRetirement|undefined;
  if(seen){
    if(!seen.isFile()||seen.nlink!==1||seen.size>65536)return;
    previous=readJson<HelperRetirement>(ledger);
    if(previous.version!==1||!matchesManagedMarker(previous.owner,home)||previous.boot?.domain!=='windows'||!previous.helpers)return;
  }
  const unknown=[...retired].some(value=>!validRevision(value));
  const helpers:Record<string,HelperEvidence>={},removals:(()=>void)[]=[];
  let boot:CreationBoot|undefined;
  let entries=2048,candidates=64;
  for await(const item of await opendir(run)){
    if(--entries<0)break;
    const revision=/^hook-identity-([a-f0-9]{16})$/.exec(item.name)?.[1];
    if(!item.isDirectory()||!revision||keep.has(revision))continue;
    if(--candidates<0)break;
    const folder=path.join(run,item.name),binary=path.join(folder,'identity.exe'),stamp=binary+'.sha256';
    const old=!unknown&&!retired.has(revision)?previous?.helpers[revision]:undefined;
    try{
      const dir=await lstat(folder);
      if(!dir.isDirectory())continue;
      const key=fileKey(dir),interrupted=old?.removing===true&&old.folder===key;
      if(!interrupted&&dir.mtimeMs>=before)continue;
      let foreign=false;
      for await(const entry of await opendir(folder)){
        if(!entry.isFile()||!['identity.exe','identity.exe.sha256'].includes(entry.name)){foreign=true;break;}
      }
      if(foreign)continue;
      const exe=lstatSync(binary,{throwIfNoEntry:false}),hash=lstatSync(stamp,{throwIfNoEntry:false});
      if(exe&&(!hash||!oldFile(exe,before)||exe.size>1024*1024||dir.mtimeMs>=before))continue;
      if(hash&&(!oldFile(hash,before)||hash.size>128))continue;
      const stampKey=hash&&[fileKey(hash),hash.ctimeMs,hash.mtimeMs].join(':');
      const digest=hash&&(await readFile(stamp,'utf8')).trim();
      const same=old?.folder===key&&old.stamp===stampKey&&old.digest===digest;
      if(exe&&hash&&stampKey&&digest){
        if(createHash('sha256').update(await readFile(binary)).digest('hex')!==digest)continue;
        boot??=await currentCreationBoot();
        if(boot?.domain!=='windows')return;
        const removing=same&&(interrupted||!!previous&&creationBootChanged(previous.boot,boot));
        helpers[revision]={folder:key,stamp:stampKey,digest,removing};
        if(!removing)continue;
      }else{

        if(!interrupted||exe||hash&&!same)continue;
        helpers[revision]=old;
      }
      removals.push(()=>{
        const now=lstatSync(folder);
        if(!directory(home)||!directory(run)||!now.isDirectory()||fileKey(now)!==key)return;
        if(hash&&!unchanged(stamp,hash))return;

        if(exe){if(!unchanged(binary,exe))return;unlinkSync(binary);}
        else if(lstatSync(binary,{throwIfNoEntry:false}))return;
        if(hash&&unchanged(stamp,hash))unlinkSync(stamp);
        rmdirSync(folder);
      });
    }catch{

      if(old?.removing)helpers[revision]=old;
    }
  }
  if(!directory(home)||!directory(run)||seen&&!unchanged(ledger,seen))return;
  if(!Object.keys(helpers).length){if(seen)unlinkSync(ledger);return;}

  atomicJson(ledger,{owner:managedMarker(home),version:1,boot:boot??previous?.boot,helpers},{exclusive:!seen});
  if(removals.length&&!await runtimeSnapshotCurrent(home,retained))return;
  for(const remove of removals)try{remove();}catch{                    }
}


export async function pruneRuntimeCaches(home:string,retained:string[],retired=new Set<string|undefined>(),preparedRevision?:string):Promise<void>{
  const run=path.join(home,'run'),before=Date.now()-week;
  try{
    if(!plainHome(home)||!directory(run)||!directory(path.join(home,'runtime')))return;
    try{await pruneCompileCache(home,run,before);}catch{                         }
    if(process.platform==='win32')await pruneHelpers(home,run,retained,before,retired,preparedRevision);
  }catch{                               }
}
