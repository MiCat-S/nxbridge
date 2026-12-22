import type {BigIntStats} from 'node:fs';
import {matchesRolloutPosition,readRolloutSeam,rolloutPathKey,rolloutPosition,rolloutSeamDigest,
  type RolloutPosition,type RolloutRead,type RolloutSeam} from './codex-rollout.js';

export interface CodexSubagentReadCandidate {key:string;agentId:string;childTurnId:string;agentPath?:string;floor:RolloutPosition}
export type ChildCandidates=Map<string,CodexSubagentReadCandidate[]>;
export interface ChildCompletionInterval {
  candidate?:CodexSubagentReadCandidate;
  sequence?:number;
  afterSequence?:number;
  ambiguous:boolean;
}
interface ParentTurn {
  start:number;queued:boolean;mayInfer:boolean;inferredOpen:boolean;gapEnd?:number;
  openTurnId?:string;closedTurnId?:string;lastProgressAt?:number;legacyFloor:number;
}
interface LegacyResult {sequence?:number;turnId?:string;completed:boolean}
export interface ContinuationCursor extends ParentTurn {
  read:Set<string>;durable:Set<string>;continued:Set<string>;waitingForTool:Set<string>;
  unsampled:Map<string,number>;intervals:Map<string,ChildCompletionInterval>;
  completions:Map<string,ChildCompletionInterval>;
  legacy:Map<string,LegacyResult>;legacyAmbiguous:Set<string>;
}


export interface CodexSubagentCheckpoint extends RolloutPosition {
  version:1;file:string;sessionId:string;headerEnd:number;size:number;mtime:string;ctime:string;tail?:string;complete:boolean;
  targets:CodexSubagentReadCandidate[];turn:ParentTurn;
  read:string[];durable:string[];continued:string[];waitingForTool:string[];unsampled:[string,number][];
  legacy:[string,LegacyResult][];legacyAmbiguous:string[];
  intervals:[string,number][];completions:[string,number][];
  records:(Omit<ChildCompletionInterval,'candidate'>&{target?:number})[];
}

const MAX_ENTRIES=4096,MAX_BYTES=1024*1024;
export function childCheckpoint(file:string,sessionId:string,headerEnd:number,stat:BigIntStats,tail:RolloutSeam,
  boundary:RolloutSeam,complete:boolean,candidates:ChildCandidates,cursor:ContinuationCursor):CodexSubagentCheckpoint|undefined{
  const {intervals,completions,read,durable,continued,waitingForTool,unsampled,legacy,legacyAmbiguous,...turn}=cursor;

  if(intervals.size>MAX_ENTRIES||completions.size>MAX_ENTRIES||candidates.size>MAX_ENTRIES)return;
  for(const index of [intervals,completions])for(const key of index.keys())if(key.length>1024)return;
  const targets=[...candidates.values()].flat();
  if(targets.length>MAX_ENTRIES)return;
  const slots=new Map(targets.map((target,i)=>[JSON.stringify(target),i]));

  const records:CodexSubagentCheckpoint['records']=[],indices=new Map<ChildCompletionInterval,number>();
  const refs=(index:Map<string,ChildCompletionInterval>):[string,number][]=>[...index].map(([key,interval])=>{
    let i=indices.get(interval);
    if(i===undefined){
      i=records.length;indices.set(interval,i);
      const {candidate,...record}=interval;
      records.push({...record,target:candidate&&slots.get(JSON.stringify(candidate))});
    }
    return[key,i];
  });
  const saved:CodexSubagentCheckpoint={version:1,file,sessionId,headerEnd,size:tail.end,mtime:stat.mtimeNs.toString(),ctime:stat.ctimeNs.toString(),
    ...rolloutPosition(stat,boundary),tail:boundary.end===tail.end?undefined:rolloutSeamDigest(tail),complete,targets,turn,
    read:[...read],durable:[...durable],continued:[...continued],waitingForTool:[...waitingForTool],unsampled:[...unsampled],
    intervals:refs(intervals),completions:refs(completions),records,
    legacy:[...legacy].map(([key,value])=>[key,{...value}]),legacyAmbiguous:[...legacyAmbiguous]};
  if(Buffer.byteLength(JSON.stringify(saved))<=MAX_BYTES)return saved;
}

export async function resumeChildCheckpoint(saved:CodexSubagentCheckpoint|undefined,file:string,sessionId:string,
  headerEnd:number,stat:BigIntStats,tail:RolloutSeam,read:RolloutRead){
  if(saved?.version!==1||saved.sessionId!==sessionId||rolloutPathKey(saved.file)!==rolloutPathKey(file)||
    saved.headerEnd!==headerEnd||saved.offset<headerEnd||saved.exactDev===undefined||saved.exactIno===undefined||
    saved.birthtimeNs===undefined||!matchesRolloutPosition(saved,stat)||!Number.isSafeInteger(saved.size)||
    saved.size<saved.offset||saved.size>tail.end||typeof saved.complete!=='boolean'||saved.complete&&saved.offset!==saved.size||
    saved.size===tail.end&&(saved.mtime!==stat.mtimeNs.toString()||saved.ctime!==stat.ctimeNs.toString()))return;
  const validOffset=(offset:number)=>Number.isSafeInteger(offset)&&offset>=headerEnd&&offset<=saved.offset;
  if(!validOffset(saved.turn?.start)||!validOffset(saved.turn.legacyFloor)||
    saved.turn.gapEnd!==undefined&&!validOffset(saved.turn.gapEnd)||
    ![saved.targets,saved.read,saved.durable,saved.continued,saved.waitingForTool,saved.unsampled,saved.intervals,
      saved.completions,saved.legacy,saved.legacyAmbiguous].every(items=>Array.isArray(items)&&items.length<=MAX_ENTRIES))return;
  const boundary=saved.offset===tail.end?tail:await readRolloutSeam(read,saved.offset);
  if(boundary.bytes.at(-1)!==10||saved.seam!==rolloutSeamDigest(boundary))return;
  if(saved.offset<saved.size&&saved.tail!==rolloutSeamDigest(saved.size===tail.end?tail:await readRolloutSeam(read,saved.size)))return;
  const results=new Map<string,number>();
  const records=saved.records.map(({target,...entry})=>{
    if(target!==undefined&&!saved.targets[target])throw Error('子轮次检查点缺少对应的候选项');
    const candidate=target===undefined?undefined:saved.targets[target];
    if(candidate&&entry.ambiguous===false&&entry.sequence!==undefined&&Number.isSafeInteger(entry.sequence)&&entry.sequence>0)
      results.set(candidate.key,entry.sequence);
    return{...entry,candidate};
  });

  if([saved.read,saved.durable,saved.continued,saved.waitingForTool].some(keys=>keys.some(key=>!results.has(key)))||
    saved.unsampled.some(([key,sequence])=>results.get(key)!==sequence))return;
  const intervals=(index:[string,number][])=>new Map(index.map(([key,i])=>{
    const record=records[i];if(!record)throw Error('子轮次检查点缺少对应的作者区间');
    return[key,record];
  }));
  const cursor:ContinuationCursor={...saved.turn,
    read:new Set(saved.read),durable:new Set(saved.durable),continued:new Set(saved.continued),waitingForTool:new Set(saved.waitingForTool),
    unsampled:new Map(saved.unsampled),intervals:intervals(saved.intervals),completions:intervals(saved.completions),
    legacy:new Map(saved.legacy.map(([key,value])=>[key,{...value}])),legacyAmbiguous:new Set(saved.legacyAmbiguous)};
  return{cursor,targets:saved.targets,offset:saved.offset,complete:saved.complete};
}
