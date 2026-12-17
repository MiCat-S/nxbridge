import {constants,lstatSync,realpathSync,type BigIntStats} from 'node:fs';
import {lstat,open,realpath} from 'node:fs/promises';
import path from 'node:path';
import type {PatrolReads} from '../../hosts/codex/codex-patrol-reads.js';
import {readBytesByFamily} from '../../shared/workload.js';
import type {HistoryProof} from '../recovery/session-history.js';
import {claudeFile} from '../recovery/takeover-transcript.js';

const limit=64*1024;
const absolute=(file:string)=>path.isAbsolute(file)&&!file.split(/[\\/]/).includes('..');
const identity=(s:BigIntStats)=>[s.dev,s.ino,s.birthtimeNs].join(':');
const version=(s:BigIntStats)=>[identity(s),s.size,s.mtimeNs,s.ctimeNs].join(':');
const same=(a:string,b:string)=>!path.relative(a,b);
type Evidence={kind:'idle'|'progress';at:number}|{kind:'unreadable'|'other'};
interface Cached {key:string;row:Evidence}


function lastRecord(bytes:Buffer,offset:number,sessionId:string,turnId:string):Evidence{
  const end=bytes.length-1;
  if(end<1||bytes[end]!==10)return{kind:'unreadable'};
  const begin=bytes.lastIndexOf(10,end-1)+1;
  if(offset&&begin===0)return{kind:'unreadable'};
  let row;
  try{row=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(bytes.subarray(begin,end)));}
  catch{return{kind:'unreadable'};}
  if(!row||row.sessionId!==sessionId||row.isSidechain||row.agentId||row.agent_id||
    row.turnId!==undefined&&row.turnId!==turnId||row.turn_id!==undefined&&row.turn_id!==turnId)return{kind:'other'};
  const at=typeof row.timestamp==='string'?Date.parse(row.timestamp):NaN;
  if(!Number.isFinite(at))return{kind:'other'};
  if(row.type==='system'&&row.subtype==='turn_duration')return{kind:'idle',at};
  const message=row.message,blocks=message?.content;
  if(row.type!=='assistant'||message?.role!=='assistant'||row.isApiErrorMessage||row.error||!Array.isArray(blocks))return{kind:'other'};
  if(message.stop_reason==='end_turn'){
    if(blocks.every(block=>['text','thinking','redacted_thinking'].includes(block?.type)))return{kind:'idle',at};
  }else if((message.stop_reason===null||message.stop_reason==='tool_use')&&
    blocks.some(block=>block?.type==='text'&&block.text?.length||block?.type==='thinking'&&block.thinking?.length||block?.type==='tool_use'&&block.id))
    return{kind:'progress',at};
  return{kind:'other'};
}


export class ClaudeTurnTail {
  private cache=new Map<string,Cached>();
  constructor(private readonly reads:PatrolReads){}
  prune(peers:ReadonlyMap<string,unknown>){
    for(const id of this.cache.keys())if(!peers.has(id))this.cache.delete(id);
  }
  async read(id:string,sessionId:string,turnId:string,home:string,pinned?:string,proof?:HistoryProof){
    if(!/^[a-zA-Z0-9_-]+$/.test(sessionId)||!absolute(home))return;
    const projects=path.join(home,'projects'),root=await realpath(projects);
    const source=pinned??proof?.file;
    if(source&&(!absolute(source)||!(await lstat(source)).isFile()))return;
    const file=await claudeFile(root,sessionId,source);
    if(!file)return;
    if(proof&&(!same(await realpath(home),proof.realHome)||!same(await realpath(proof.file),file)))return;
    const before=await lstat(file,{bigint:true}),size=Number(before.size);
    if(!before.isFile()||!before.ino||!Number.isSafeInteger(size)||!size)return;
    const shelf=proof?.storeIdentities?.projects,owner=proof?.fileIdentity;
    if(shelf&&identity(await lstat(root,{bigint:true}))!==[shelf.dev,shelf.ino,shelf.birthtime].join(':')||
      owner&&identity(before)!==[owner.dev,owner.ino,owner.birthtime].join(':'))return;
    const stamp=version(before),key=JSON.stringify([sessionId,turnId,file,stamp]);
    const current=()=>same(realpathSync.native(projects),root)&&same(realpathSync.native(source??file),file)&&
      version(lstatSync(file,{bigint:true}))===stamp;
    const cached=this.cache.get(id);
    if(cached?.key===key)return{row:cached.row,current};
    const length=Math.min(size,limit),offset=size-length;
    if(this.reads.claim(length,'claude-turn:'+id,true)!==length)return null;
    const handle=await open(file,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
    try{
      if(version(await handle.stat({bigint:true}))!==stamp)return;
      const bytes=Buffer.allocUnsafe(length),{bytesRead}=await handle.read(bytes,0,length,offset);
      readBytesByFamily.sessionHistory+=bytesRead;
      if(bytesRead!==length||version(await handle.stat({bigint:true}))!==stamp)return;
      const row=lastRecord(bytes,offset,sessionId,turnId);
      this.cache.set(id,{key,row});
      return{row,current};
    }finally{await handle.close();}
  }
}
