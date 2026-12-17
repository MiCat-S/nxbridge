import type {BigIntStats} from 'node:fs';
import type {SessionProfile} from './codex-session-profile.js';
import {patrolHeader,type PatrolReads} from './codex-patrol-reads.js';
import {matchesRolloutPosition,matchesRolloutSeam,parseCodexRolloutRecord,readRolloutSeam,
  ReverseRolloutFrames,ROLLOUT_LINE_BYTES,rolloutPosition,rolloutReads,rolloutSeamDigest,RolloutCache,
  RolloutFrames,sameRollout,sameRolloutVersion,scanRollout,settleRollout,type RolloutFrame,type RolloutPosition,
  type RolloutRead,type RolloutSeam} from './codex-rollout.js';


export interface CodexProfileFacts extends Pick<SessionProfile,'turn'|'compaction'|'usage'> {
  runtime?:{model?:string|null;effort?:string|null};
  checkpoint?:ProfilePatrolCheckpoint;
}
export interface ProfilePatrolCheckpoint {
  version:1;sessionId:string;position:RolloutPosition;mtime:string;ctime:string;
  floor:number;records:[number,number][];

  size?:number;tail?:string;
}
const fields=['model','effort','turn','usage','compaction'] as const;
type Field=typeof fields[number];
interface RecordHit {start:number;end:number;value:unknown}
interface Tail {
  hits:Map<Field,RecordHit>;floor:number;blocked?:true;

  search:ReverseRolloutFrames;append:RolloutFrames;
  replay?:{records:[number,number][];frames?:RolloutFrames};
}
interface Cursor extends Tail {stat:BigIntStats;seam:RolloutSeam;header:number}
const cursors=new RolloutCache<Cursor>();
const SMALL=64*1024,BATCH=512*1024;
const retainedBytes=(tail:Tail)=>tail.search.retainedBytes+tail.append.retainedBytes+(tail.replay?.frames?.retainedBytes??0)+
  [...tail.hits.values()].reduce((n,hit)=>n+2*(hit.end-hit.start),0);
const newTail=(header:number,floor:number,end:number):Tail=>({hits:new Map(),floor,
  search:new ReverseRolloutFrames(header,floor),append:new RolloutFrames(end,undefined,false,true)});
const needsHistory=(tail:Tail,header:number)=>!tail.blocked&&tail.floor>header&&tail.hits.size<fields.length;

export function profileRecordSettings(row:Record<string,any>,sessionId:string){
  return row.type==='turn_context'?row.payload:row.type==='event_msg'&&row.payload?.type==='thread_settings_applied'&&
    row.payload.thread_id===sessionId?row.payload.thread_settings:undefined;
}
export function profileRecordTurn(row:Record<string,any>,at:number):SessionProfile['turn']{
  const p=row.payload;
  if(row.type==='event_msg'&&['task_started','task_complete','turn_complete','turn_aborted'].includes(p?.type)&&
    typeof p.turn_id==='string'&&Number.isFinite(at))return{id:p.turn_id,state:p.type==='task_started'?'running':p.type==='turn_aborted'?'paused':'ready',at};
}


function accept(tail:Tail,frame:RolloutFrame,sessionId:string,stat:BigIntStats){
  const {start,end}=frame;
  const put=(name:Field,value:unknown)=>{
    if((tail.hits.get(name)?.end??0)<end)tail.hits.set(name,{start,end,value});
  };
  if(frame.kind==='oversize'&&frame.projection?.type==='response_item')return;
  const row=frame.kind==='line'?parseCodexRolloutRecord(frame.bytes):null;
  if(row===undefined||row?.metadata?.compaction_output)return;
  if(!row?.type||row.type==='event_msg'&&!row.payload?.type||row.type==='turn_context'&&!row.payload||
    row.type==='event_msg'&&row.payload?.type==='thread_settings_applied'&&row.payload.thread_id===sessionId&&!row.payload.thread_settings){
    tail.blocked=true;
    for(const [key,hit] of tail.hits)if(hit.end<end)tail.hits.delete(key);
    return;
  }
  const at=Date.parse(row.timestamp),p=row.payload;
  if(row.type==='compacted'&&Number.isFinite(at))put('compaction',{id:[stat.dev,stat.ino,end].join(':'),at});
  if(row.type==='event_msg'&&(p?.thread_id===undefined||p.thread_id===sessionId)){
    const turn=profileRecordTurn(row,at);
    if(turn)put('turn',turn);
    else if(['thread_rolled_back','turn_started','task_started','task_complete','turn_complete','turn_aborted'].includes(p?.type))put('turn',undefined);
    const inputTokens=p?.info?.last_token_usage?.input_tokens;
    if(p?.type==='token_count'&&Number.isSafeInteger(inputTokens)&&inputTokens>=0&&Number.isFinite(at))put('usage',{inputTokens,at});
  }
  const value=profileRecordSettings(row,sessionId);
  if(!value||typeof value!=='object')return;
  const scalar=(field:unknown)=>field===null||typeof field==='string'?field:false;
  if(Object.hasOwn(value,'model'))put('model',scalar(value.model));
  if(Object.hasOwn(value,'reasoning_effort')||Object.hasOwn(value,'effort'))
    put('effort',scalar(Object.hasOwn(value,'reasoning_effort')?value.reasoning_effort:value.effort));
}

function facts(tail:Tail,header:number):CodexProfileFacts{
  const {hits}=tail,whole=!tail.blocked&&tail.floor===header;
  const get=(name:Field)=>hits.get(name)?.value;
  const model=get('model'),effort=get('effort');
  const runtime=(whole||hits.has('model')&&hits.has('effort'))&&(model==null||typeof model==='string')&&(effort==null||typeof effort==='string')
    ?{model,effort}:undefined;
  const usage=get('usage') as SessionProfile['usage'],compaction=get('compaction') as SessionProfile['compaction'];
  return{runtime,turn:get('turn') as SessionProfile['turn'],compaction,
    usage:usage&&(whole||compaction)&&(!compaction||hits.get('usage')!.end>hits.get('compaction')!.end&&usage.at>=compaction.at)?usage:undefined};
}


async function restore(saved:ProfilePatrolCheckpoint|undefined,sessionId:string,header:number,stat:BigIntStats,read:RolloutRead):Promise<Tail|undefined>{
  if(saved?.version!==1||saved.sessionId!==sessionId||!saved.position||!matchesRolloutPosition(saved.position,stat)||
    !Number.isSafeInteger(saved.floor)||saved.floor<header||saved.floor>saved.position.offset||
    !Array.isArray(saved.records)||saved.records.length>6)return;
  const size=Number(stat.size),offset=saved.position.offset,previous=saved.size??offset;
  if(!Number.isSafeInteger(previous)||previous<offset||previous>size||
    size===previous&&(stat.mtimeNs.toString()!==saved.mtime||stat.ctimeNs.toString()!==saved.ctime))return;
  const seam=await readRolloutSeam(read,offset);
  if(rolloutSeamDigest(seam)!==saved.position.seam||seam.bytes.at(-1)!==10)return;
  if(previous!==offset&&rolloutSeamDigest(await readRolloutSeam(read,previous))!==saved.tail)return;
  for(const range of saved.records){
    if(!Array.isArray(range)||range.length!==2)return;
    const [start,end]=range;
    if(!Number.isSafeInteger(start)||!Number.isSafeInteger(end)||start<saved.floor||end>offset||end<=start||end-start>ROLLOUT_LINE_BYTES+1)return;
    if((await read(start-1,1))[0]!==10||(await read(end-1,1))[0]!==10)return;
  }
  const tail=newTail(header,saved.floor,offset);
  if(saved.records.length)tail.replay={records:[...saved.records]};
  return tail;
}


async function advance(tail:Tail,sessionId:string,stat:BigIntStats,header:number,read:RolloutRead,reads:Pick<PatrolReads,'claim'>,key:string){
  const size=Number(stat.size),{append,replay}=tail;
  const budget={bytes:0,deadline:performance.now()+20};
  let remaining=BATCH;
  const consume=async(frames:RolloutFrames,end:number)=>{
    budget.bytes-=await scanRollout(read,frames,end,frame=>accept(tail,frame,sessionId,stat),budget.deadline);
  };
  if(replay){
    const pending=replay.records.reduce((sum,[start,end])=>sum+end-start,0)-(replay.frames?.retainedBytes??0);
    budget.bytes=reads.claim(Math.min(remaining,pending),'restore:'+key,pending<=SMALL);
    remaining-=budget.bytes;
    while(replay.records.length){
      if(!budget.bytes||performance.now()>=budget.deadline)return;
      const [start,end]=replay.records[0]!,frames=replay.frames??=new RolloutFrames(start);
      await consume(frames,Math.min(end,frames.offset+budget.bytes));
      if(frames.offset!==end)return;
      replay.records.shift();replay.frames=undefined;
    }
    delete tail.replay;
  }
  const demand=size-append.offset+(needsHistory(tail,header)?tail.floor-header:0);
  if(!remaining||!demand||performance.now()>=budget.deadline)return;
  budget.bytes=reads.claim(Math.min(remaining,demand),'profile:'+key);
  if(!budget.bytes)return;
  if(append.offset<size&&budget.bytes>0&&performance.now()<budget.deadline){

    const reserve=needsHistory(tail,header)&&size-append.offset>budget.bytes?Math.floor(budget.bytes/4):0;
    await consume(append,Math.min(size,append.offset+budget.bytes-reserve));
  }
  if(needsHistory(tail,header))await tail.search.scan(read,budget,frame=>{
    accept(tail,frame,sessionId,stat);tail.floor=frame.start;
    if(tail.blocked||tail.hits.size===fields.length)return false;
  });
}

export async function readProfileTail(file:string,sessionId:string,key:string,fd:number,stat:BigIntStats,
  reads:Pick<PatrolReads,'claim'>,saved?:()=>ProfilePatrolCheckpoint|undefined):Promise<CodexProfileFacts|undefined>{
  const size=Number(stat.size),read=rolloutReads(fd,'codexPatrolProfile');
  let cache=cursors.get(key);
  cursors.delete(key);
  if(cache&&!sameRolloutVersion(cache.stat,stat)&&(!sameRollout(cache.stat,stat)||stat.size<=cache.stat.size||
    !await matchesRolloutSeam(read,cache.seam)))cache=undefined;
  const seam=cache&&size===cache.seam.end?cache.seam:await readRolloutSeam(read,size);
  if(!cache&&!saved&&seam.bytes.at(-1)!==10)return;
  const header=cache?.header??(await patrolHeader(read,size,sessionId,reads))?.end;
  if(!header)return;
  const previous=cache??await restore(saved?.(),sessionId,header,stat,read);

  if(!previous&&seam.bytes.at(-1)!==10)return;
  const tail=previous??newTail(header,size,size);
  const before=tail.floor,offset=tail.append.boundary;
  await advance(tail,sessionId,stat,header,read,reads,key);
  const upper=tail.append.boundary,complete=!tail.replay&&upper===size;
  const changed=size>BATCH&&!tail.blocked&&!tail.replay&&(tail.floor!==before||upper!==offset);
  const boundary=changed&&upper!==size?await readRolloutSeam(read,upper):seam;
  const current=await settleRollout(file,stat,read,seam);
  cursors.set(key,{...tail,stat,seam,header},!complete||needsHistory(tail,header),retainedBytes(tail));

  const result:CodexProfileFacts|undefined=complete&&current.size===stat.size?facts(tail,header):changed?{}:undefined;
  if(result&&changed){
    const records=[...new Map([...tail.hits.values()].map(({start,end})=>[start,[start,end] as [number,number]])).values()];
    result.checkpoint={version:1,sessionId,position:rolloutPosition(stat,boundary),
      ...(upper===size?{}:{size,tail:rolloutSeamDigest(seam)}),
      mtime:stat.mtimeNs.toString(),ctime:stat.ctimeNs.toString(),floor:tail.floor,records};
  }
  return result;
}
