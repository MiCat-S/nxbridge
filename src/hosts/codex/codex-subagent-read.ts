import {type BigIntStats} from 'node:fs';
import {open} from 'node:fs/promises';
import {patrolHeader,type PatrolReads} from './codex-patrol-reads.js';
import {childCheckpoint,resumeChildCheckpoint,type ChildCandidates,type ChildCompletionInterval,type CodexSubagentCheckpoint,
  type CodexSubagentReadCandidate,type ContinuationCursor} from './codex-subagent-checkpoint.js';
import {rolloutPathKey,currentRollout,matchesRolloutPosition,matchesRolloutSeam,parseCodexRolloutRecord,readRolloutSeam,RolloutCache,ROLLOUT_SCAN_BYTES,ROLLOUT_SCAN_MS,rolloutPosition,rolloutReads,rolloutSeamDigest,RolloutFrames,RolloutTurnStart,rolloutStartEvents,rolloutEndEvents,sameRollout,sameRolloutVersion,scanRollout,settleRollout,withRolloutSync,type RolloutFrame,type RolloutPosition,type RolloutSeam} from './codex-rollout.js';

export type CodexSubagentReadFloor=RolloutPosition;
export type {CodexSubagentReadCandidate,CodexSubagentCheckpoint};
export interface CodexSubagentReadOptions {
  patrol?:Pick<PatrolReads,'claim'>;
  checkpoint?():CodexSubagentCheckpoint|undefined;
  save?(checkpoint:CodexSubagentCheckpoint):void;
}
export interface CodexSubagentContinuation {
  verified:boolean;read:ReadonlySet<string>;continued:ReadonlySet<string>;openTurnId?:string;closedTurnId?:string;lastProgressAt?:number;
  scanning?:true;unchecked?:ReadonlySet<string>;legacy?:ReadonlyMap<string,{turnId:string;completed:boolean}>;
}


const snapshots=new WeakMap<CodexSubagentContinuation,{file:string;descriptor:BigIntStats;durable:ReadonlySet<string>}>();


export function codexSubagentProofCurrent(proof:CodexSubagentContinuation,file:unknown):boolean{
  const snapshot=snapshots.get(proof);
  if(!snapshot||typeof file!=='string'||rolloutPathKey(snapshot.file)!==rolloutPathKey(file))return false;
  try{currentRollout(file,snapshot.descriptor);return true;}catch{return false;}
}


export function codexSubagentDurable(proof:CodexSubagentContinuation,key:string):boolean{
  return snapshots.get(proof)?.durable.has(key)??false;
}


export function captureCodexSubagentReadFloor(file:unknown,sessionId:string):CodexSubagentReadFloor|undefined{
  return withRolloutSync(file,sessionId,(_fd,stat,_header,seam)=>rolloutPosition(stat,seam),{allowAppend:true});
}

const sequence=(value:unknown):value is number=>typeof value==='number'&&Number.isSafeInteger(value)&&value>0;
const id=(value:unknown):value is string=>typeof value==='string'&&value.trim().length>0;
const childIdentity=(agentId:string,turnId:string)=>JSON.stringify([agentId,turnId]);

function v1Result(item:any):string|undefined{
  if(item.type!=='message'||item.role!=='user'||!Array.isArray(item.content))return;
  const kinds=item.internal_chat_message_metadata_passthrough?.content_item_kinds;
  if(!Array.isArray(kinds))return;
  const index=kinds.indexOf('multi_agent.subagent_notification');
  if(index<0||index!==kinds.lastIndexOf('multi_agent.subagent_notification'))return;
  const content=item.content[index];
  if(content?.type!=='input_text'||typeof content.text!=='string')return;
  const match=/^<subagent_notification>\n([\s\S]+)\n<\/subagent_notification>$/.exec(content.text);
  if(!match)return;
  let notice:any;try{notice=JSON.parse(match[1]!);}catch{return;}
  if(typeof notice?.agent_path==='string'&&notice.status&&Object.hasOwn(notice.status,'completed'))return notice.agent_path;
}

function v2Result(item:any):string|undefined{
  if(item.type!=='agent_message'||typeof item.author!=='string'||!Array.isArray(item.content)||item.content.length!==1)return;
  const separator=item.author.lastIndexOf('/');
  if(separator<1||item.recipient!==item.author.slice(0,separator))return;
  const [content]=item.content;
  if(content?.type==='input_text'&&typeof content.text==='string'&&content.text.startsWith(`Message Type: FINAL_ANSWER\nTask name: ${item.recipient}\nSender: ${item.author}\nPayload:\n`))return item.author;
}

export const codexQueuedAgentMetadata=(row:any):boolean=>row.type==='inter_agent_communication_metadata'&&row.payload?.trigger_turn===false;
export const codexChildResult=(item:any,queued:boolean):string|undefined=>v1Result(item)??(queued?v2Result(item):undefined);

const MODEL_TOOL_TYPES=new Set(['function_call','custom_tool_call','local_shell_call','web_search_call','image_generation_call','computer_call','tool_search_call']);
const COMPLETION_PREFIX='subagent-completed-';
interface EvidenceScan {
  descriptor:BigIntStats;seam:RolloutSeam;headerEnd:number;lookback?:RolloutTurnStart;fullPrefix:boolean;
  input:string;candidates:ChildCandidates;saved?:{offset:number;complete:boolean};
  cursor?:ContinuationCursor;frames?:RolloutFrames;proof?:CodexSubagentContinuation;
}
const continuationCache=new RolloutCache<EvidenceScan>();
const running=new Map<string,{input:string;limited:boolean;work:Promise<CodexSubagentContinuation>}>();


function checkpointDue(previous:EvidenceScan['saved'],offset:number,complete:boolean):boolean{
  return !previous||offset-previous.offset>=ROLLOUT_SCAN_BYTES||complete&&(!previous.complete||offset-previous.offset>=1024*1024);
}


function candidateMetadata({key,agentId,agentPath,childTurnId,floor}:CodexSubagentReadCandidate):CodexSubagentReadCandidate{
  const {dev,ino,exactDev,exactIno,birthtimeNs,offset,seam}=floor;
  return{key,agentId,agentPath,childTurnId,floor:{dev,ino,exactDev,exactIno,birthtimeNs,offset,seam}};
}

async function verifiedCandidates(pending:readonly CodexSubagentReadCandidate[],headerEnd:number,descriptor:BigIntStats,
  readAt:ReturnType<typeof rolloutReads>,seam:RolloutSeam,previous?:ChildCandidates):Promise<ChildCandidates>{
  const verified=new Set(previous&&[...previous.values()].flat().map(candidate=>JSON.stringify(candidate)));
  const digests=new Map<number,string>(),candidates:ChildCandidates=new Map();
  for(const candidate of pending){
    const {floor}=candidate;
    if(!matchesRolloutPosition(floor,descriptor,true)||floor.offset<headerEnd)continue;
    if(floor.seam!==undefined&&!verified.has(JSON.stringify(candidate))){
      let digest=digests.get(floor.offset);
      if(digest===undefined){digest=rolloutSeamDigest(seam.end===floor.offset?seam:await readRolloutSeam(readAt,floor.offset));digests.set(floor.offset,digest);}
      if(digest!==floor.seam)continue;
    }
    const identity=childIdentity(candidate.agentId,candidate.childTurnId),group=candidates.get(identity);
    if(group)group.push(candidate);else candidates.set(identity,[candidate]);
  }
  return candidates;
}

function canContinue(previous:CodexSubagentReadCandidate[],candidates:ChildCandidates,pendingKeys:Set<string>,boundary:number):boolean{
  const current=[...candidates.values()].flat(),signatures=new Set(current.map(candidate=>JSON.stringify(candidate)));
  const known=new Set(previous.map(candidate=>JSON.stringify(candidate))),keys=new Set(previous.map(candidate=>candidate.key));

  for(const candidate of previous)if(!signatures.has(JSON.stringify(candidate))&&
    (pendingKeys.has(candidate.key)||candidates.has(childIdentity(candidate.agentId,candidate.childTurnId))))return false;

  return current.every(candidate=>known.has(JSON.stringify(candidate))||candidate.floor.offset>=boundary&&!keys.has(candidate.key));
}

function nativeV2Final(row:any,queued:boolean):string|undefined{
  const item=row.payload;
  const sources=item?.internal_chat_message_metadata_passthrough?.content_item_metadata;
  if(!queued||!Array.isArray(sources)||sources.length!==1
    ||sources[0]?.provenance?.type!=='tool'||sources[0].provenance.namespace!=='collaboration')return;
  return v2Result(item);
}

function validSequences(metadata:any):boolean{
  if(metadata===undefined)return true;
  if(!metadata||typeof metadata!=='object'||Array.isArray(metadata))return false;
  const {history_sequence:history,sampled_through_sequence:sampled}=metadata;

  return (history===undefined||sequence(history))&&
    (sampled===undefined||sequence(sampled)&&(history===undefined||sampled<history));
}

function modelActivity(row:any):{turnId:string;tool:boolean;sampled?:number}|undefined{
  const item=row.payload;
  const scope=item.internal_chat_message_metadata_passthrough?.turn_id,retained=row.metadata?.retained_source?.id?.turn_id;
  const turnId=scope===undefined?retained:scope;
  if(!id(turnId)||retained!==undefined&&retained!==turnId)return;
  const tool=MODEL_TOOL_TYPES.has(item.type);
  if(tool||item.type==='reasoning'||item.type==='message'&&item.role==='assistant')return{turnId,tool,sampled:row.metadata?.sampled_through_sequence};
}


const empty=(scanning=false):CodexSubagentContinuation=>({verified:false,read:new Set(),continued:new Set(),...(scanning?{scanning:true as const}:{})});
const withUnchecked=(proof:CodexSubagentContinuation,keys:ReadonlySet<string>):CodexSubagentContinuation=>
  keys.size?{...proof,unchecked:keys}:proof;

export async function readCodexSubagentContinuation(file:unknown,sessionId:string,pending:readonly CodexSubagentReadCandidate[],
  options:CodexSubagentReadOptions={}):Promise<CodexSubagentContinuation>{
  const pendingKeys=new Set(pending.map(candidate=>candidate.key));
  if(typeof file!=='string'||!file||!sessionId)return withUnchecked(empty(),pendingKeys);
  const key=JSON.stringify([rolloutPathKey(file),sessionId]);
  pending=pending.map(candidateMetadata);
  const signatures=new Set(pending.map(candidate=>JSON.stringify(candidate)));
  const input=JSON.stringify([...signatures].sort());
  const prior=running.get(key);
  if(prior?.input===input&&(!prior.limited||options.patrol))return prior.work;

  const read=()=>readContinuation(file,sessionId,pending,key,input,signatures,pendingKeys,options);
  const work=(prior?prior.work.then(read,read):read()).finally(()=>{if(running.get(key)?.work===work)running.delete(key);});
  running.set(key,{input,limited:!!options.patrol,work});return work;
}

async function readContinuation(file:string,sessionId:string,pending:readonly CodexSubagentReadCandidate[],
  cacheKey:string,input:string,signatures:Set<string>,pendingKeys:Set<string>,options:CodexSubagentReadOptions):Promise<CodexSubagentContinuation>{
  const unavailable=()=>withUnchecked(empty(),pendingKeys);
  const fd=await open(file,'r').catch(()=>undefined);
  if(!fd)return unavailable();
  try{
    const descriptor=await fd.stat({bigint:true}),size=Number(descriptor.size),readAt=rolloutReads(fd,'codexSubagent');
    if(!descriptor.isFile()||!Number.isSafeInteger(size))return unavailable();
    let cached=continuationCache.get(cacheKey);
    const sameVersion=!!cached&&sameRolloutVersion(cached.descriptor,descriptor),large=size>ROLLOUT_SCAN_BYTES;
    if(cached&&cached.input===input&&cached.proof&&sameVersion&&
      (!large||!options.save||!cached.fullPrefix||!cached.frames||cached.frames.boundary===cached.headerEnd||
        !checkpointDue(cached.saved,cached.frames.boundary,!cached.frames.partial)))
      return currentRollout(file,descriptor,true).size===descriptor.size?cached.proof:empty(true);

    const cold=!cached||!cached.fullPrefix;
    if(cached&&!sameVersion&&(!sameRollout(cached.descriptor,descriptor)||descriptor.size<=cached.descriptor.size||!await matchesRolloutSeam(readAt,cached.seam)))cached=undefined;
    if(cached&&!cached.fullPrefix&&pending.length)cached=undefined;
    let headerEnd=cached?.headerEnd;
    if(headerEnd===undefined){
      const header=await patrolHeader(readAt,size,sessionId,options.patrol);
      if(header===null)return empty(true);
      if(!header)return unavailable();
      headerEnd=header.end;
    }
    const seam=cached&&sameVersion?cached.seam:await readRolloutSeam(readAt,size);
    const candidates=cached?.input===input?cached.candidates:await verifiedCandidates(pending,headerEnd,descriptor,readAt,seam,cached?.candidates);
    if(cached&&cached.input!==input&&(!cached.frames||
      !canContinue([...cached.candidates.values()].flat(),candidates,pendingKeys,cached.frames.boundary)))cached=undefined;
    const inputChanged=cached?.input!==input;

    const state:EvidenceScan=cached??{descriptor,seam,headerEnd,input,candidates,fullPrefix:!!pending.length,
      ...(!pending.length?{lookback:new RolloutTurnStart(headerEnd,size,seam.bytes.at(-1)!==10)}:{})};
    Object.assign(state,{descriptor,seam,input,candidates,proof:undefined});
    if(cold&&large&&pending.length&&options.checkpoint){
      try{
        const saved=await resumeChildCheckpoint(options.checkpoint(),file,sessionId,headerEnd,descriptor,seam,readAt);
        if(saved&&canContinue(saved.targets,candidates,pendingKeys,saved.offset)){
          state.frames=new RolloutFrames(saved.offset,undefined,false,true);state.cursor=saved.cursor;
          state.saved={offset:saved.offset,complete:saved.complete};
        }
      }catch{                          }
    }

    const remaining=size-(state.frames?.offset??headerEnd),seeking=state.lookback&&state.lookback.offset===undefined;
    const wanted=Math.min(ROLLOUT_SCAN_BYTES,seeking?3*remaining:remaining);
    const budget={bytes:options.patrol&&wanted?options.patrol.claim(wanted,'child:'+cacheKey):ROLLOUT_SCAN_BYTES,deadline:performance.now()+ROLLOUT_SCAN_MS};
    if(budget.bytes>0&&state.lookback&&state.lookback.offset===undefined)await state.lookback.advance(readAt,budget,sessionId);
    const start=state.lookback?state.lookback.offset:headerEnd;
    if(start===undefined){
      await settleRollout(file,descriptor,readAt,seam);
      continuationCache.set(cacheKey,state,true,(state.lookback?.retainedBytes??0)+input.length*4);
      return empty(true);
    }
    const frames=state.frames??=new RolloutFrames(start,undefined,false,true);
    const cursor:ContinuationCursor=state.cursor??={start,queued:false,mayInfer:start>headerEnd,inferredOpen:false,
      read:new Set(),durable:new Set(),continued:new Set(),waitingForTool:new Set(),unsampled:new Map(),intervals:new Map(),completions:new Map(),
      legacy:new Map(),legacyAmbiguous:new Set(),legacyFloor:headerEnd};
    const {read,durable,continued,waitingForTool,intervals,unsampled,completions}=cursor;
    if(inputChanged){
      for(const index of [cursor.legacy,waitingForTool,unsampled,read,durable,continued,cursor.legacyAmbiguous])
        for(const key of index.keys())if(!pendingKeys.has(key))index.delete(key);
    }
    const byAuthor=new Map<string,CodexSubagentReadCandidate[]>();
    for(const group of candidates.values())for(const candidate of group){
      if(!matchesRolloutPosition(candidate.floor,descriptor))continue;
      for(const author of new Set([candidate.agentId,candidate.agentPath]))if(author){
        const matches=byAuthor.get(author);
        if(matches)matches.push(candidate);else byAuthor.set(author,[candidate]);
      }
    }
    const invalidate=(interval:ChildCompletionInterval):void=>{
      interval.ambiguous=true;
      const candidate=interval.candidate;
      if(!candidate||!signatures.has(JSON.stringify(candidate)))return;
      const {key}=candidate;
      read.delete(key);durable.delete(key);continued.delete(key);waitingForTool.delete(key);unsampled.delete(key);
      cursor.legacyAmbiguous.add(key);
    };
    const resetEvidence=(canInfer:boolean):void=>{
      read.clear();durable.clear();continued.clear();waitingForTool.clear();unsampled.clear();
      intervals.clear();completions.clear();
      cursor.openTurnId=cursor.closedTurnId=cursor.lastProgressAt=undefined;
      cursor.queued=cursor.inferredOpen=false;cursor.mayInfer=canInfer;
    };
    const resetLegacy=(offset:number):void=>{
      cursor.legacy.clear();cursor.legacyAmbiguous.clear();cursor.legacyFloor=offset;
    };

    const evidenceGap=(resumeOffset:number,canInfer=true):void=>{
      resetEvidence(canInfer);
      resetLegacy(resumeOffset);

      cursor.gapEnd=resumeOffset;
    };
    const completion=(event:any,start:number,end:number):void=>{
      const item=event.item;
      if(!id(item?.type))return evidenceGap(end);
      if(item.type!=='SubAgentActivity')return;
      if(!id(item.kind))return evidenceGap(end);
      if(item.kind!=='completed')return;
      const path=item.agent_path,agentId=item.agent_thread_id;
      const childTurnId=typeof item.id==='string'&&item.id.startsWith(COMPLETION_PREFIX)?item.id.slice(COMPLETION_PREFIX.length):undefined;
      if(event.thread_id!==sessionId||!id(path)||!id(agentId)||!id(childTurnId))return evidenceGap(end);
      if(cursor.gapEnd!==undefined)return;


      const identity=childIdentity(agentId,childTurnId),previous=intervals.get(path);
      const matches=candidates.get(identity)?.filter(({floor,agentPath})=>
        cursor.start<=floor.offset&&floor.offset<=start&&(agentPath===undefined||agentPath===path));
      const first=matches?.[0],candidate=matches?.every(match=>match.key===first?.key)?first:undefined;

      const prior=completions.get(identity);
      const interval:ChildCompletionInterval={candidate,afterSequence:previous?.sequence,
        ambiguous:!!previous&&(previous.ambiguous||previous.sequence===undefined)};
      if(prior){invalidate(prior);invalidate(interval);}
      else completions.set(identity,interval);
      intervals.set(path,interval);
    };
    const activity=(turnId:string,options:{sampled?:number;tool:boolean;canInfer:boolean;at:number}):void=>{
      const {sampled,tool,canInfer,at}=options;
      if(cursor.openTurnId===undefined&&cursor.mayInfer&&canInfer){cursor.openTurnId=turnId;cursor.mayInfer=false;cursor.inferredOpen=true;}
      else if(cursor.inferredOpen&&turnId!==cursor.openTurnId&&canInfer){
        cursor.openTurnId=undefined;cursor.lastProgressAt=undefined;cursor.inferredOpen=false;continued.clear();
      }
      if(turnId!==cursor.openTurnId)return;
      if(Number.isFinite(at))cursor.lastProgressAt=Math.max(cursor.lastProgressAt??at,at);
      if(cursor.inferredOpen)return;
      if(tool){
        for(const key of waitingForTool)continued.add(key);
        waitingForTool.clear();
      }

      if(sampled!==undefined)for(const [key,resultSequence] of unsampled){
        if(sampled>=resultSequence){read.add(key);unsampled.delete(key);}
      }
    };
    const accept=(row:any,{start,end}:RolloutFrame):void=>{
      const previousQueued=cursor.queued,at=typeof row.timestamp==='string'?Date.parse(row.timestamp):NaN;
      cursor.queued=false;
      if(row.type==='compacted'){unsampled.clear();waitingForTool.clear();resetLegacy(end);return;}
      if(row.metadata?.compaction_output!==undefined&&row.metadata.compaction_output!==false||
        row.metadata?.client_authored!==undefined&&row.metadata.client_authored!==false)return;
      cursor.queued=codexQueuedAgentMetadata(row);
      if(row.type==='event_msg'){
        const eventPayload=row.payload;
        if(!id(eventPayload?.type)||eventPayload.thread_id!==undefined&&!id(eventPayload.thread_id))return evidenceGap(end,false);
        if(eventPayload.thread_id!==undefined&&eventPayload.thread_id!==sessionId)return;
        const {type,turn_id}=eventPayload;
        if(type==='thread_rolled_back'){
          resetEvidence(false);resetLegacy(end);cursor.start=end;cursor.gapEnd=undefined;return;
        }
        if(type==='item_completed')return completion(eventPayload,start,end);
        if(rolloutStartEvents.has(type)){
          if(!id(turn_id))return evidenceGap(end,false);
          continued.clear();waitingForTool.clear();
          cursor.openTurnId=turn_id;
          cursor.closedTurnId=cursor.lastProgressAt=undefined;
          cursor.mayInfer=cursor.inferredOpen=false;return;
        }
        if(rolloutEndEvents.has(type)){
          if(!id(turn_id))return evidenceGap(end,false);
          if(cursor.openTurnId!==undefined&&turn_id!==cursor.openTurnId)return;
          for(const match of cursor.legacy.values())if(match.turnId===turn_id){
            if(type==='turn_aborted')match.turnId=undefined;else match.completed=true;
          }
          cursor.openTurnId=cursor.lastProgressAt=undefined;cursor.mayInfer=cursor.inferredOpen=false;
          cursor.closedTurnId=turn_id;
          continued.clear();waitingForTool.clear();return;
        }
        if((type==='mcp_tool_call_begin'||type==='mcp_tool_call_end')&&id(turn_id)){
          const began=type==='mcp_tool_call_begin';activity(turn_id,{tool:began,canInfer:began,at});return;
        }
      }
      if(row.type!=='response_item')return;
      const item=row.payload;
      if(!id(item?.type))return evidenceGap(end);
      const valid=validSequences(row.metadata);
      if(valid){
        const metadata=item.internal_chat_message_metadata_passthrough;
        const scope=metadata?.turn_id??row.metadata?.retained_source?.id?.turn_id;
        const legacyV2=metadata?.content_item_metadata===undefined&&previousQueued?v2Result(item):undefined;
        const reference=v1Result(item)??(legacyV2&&cursor.gapEnd===undefined&&!intervals.has(legacyV2)?legacyV2:undefined);
        if(reference&&!(item.type==='agent_message'&&typeof scope==='string'&&scope!==cursor.openTurnId)){
          const compatible=byAuthor.get(reference)?.filter(candidate=>candidate.floor.offset>=cursor.legacyFloor&&candidate.floor.offset<=start)??[];
          for(const candidate of compatible){
            if(compatible.length!==1||cursor.legacy.has(candidate.key))cursor.legacyAmbiguous.add(candidate.key);
            else cursor.legacy.set(candidate.key,{sequence:row.metadata?.history_sequence,completed:false});
          }
        }else if(cursor.openTurnId&&!cursor.inferredOpen&&(scope===undefined||scope===cursor.openTurnId)
          &&item.type==='message'&&item.role==='assistant'&&Array.isArray(item.content)&&item.content.some((entry:any)=>entry?.type==='output_text'
            &&typeof entry.text==='string'&&entry.text.trim())){
          const sampled=row.metadata?.sampled_through_sequence;
          for(const match of cursor.legacy.values())if(!match.completed&&(match.sequence===undefined?sampled===undefined:sampled!==undefined&&sampled>=match.sequence))
            match.turnId=cursor.openTurnId;
        }
      }
      const author=nativeV2Final(row,previousQueued);
      if(author){
        const interval=intervals.get(author);
        if(!interval)return;
        const text=row.payload.content[0].text as string,payload=text.slice(text.indexOf('\nPayload:\n')+'\nPayload:\n'.length);

        if(payload.startsWith('Agent errored:')||payload.startsWith('Agent interrupted by Guardian:')||['Agent shut down.','Agent was not found.'].includes(payload))return;
        if(interval.sequence!==undefined||interval.ambiguous)return invalidate(interval);
        const resultSequence=row.metadata?.history_sequence;
        if(!valid||resultSequence===undefined||resultSequence<=(interval.afterSequence??0)||!payload.trim())return invalidate(interval);
        interval.sequence=resultSequence;
        const candidate=interval.candidate,turnId=item.internal_chat_message_metadata_passthrough.turn_id;
        if(!candidate||!signatures.has(JSON.stringify(candidate))||!id(turnId)||turnId!==cursor.openTurnId||cursor.inferredOpen)return;
        waitingForTool.add(candidate.key);
        if(matchesRolloutPosition(candidate.floor,descriptor)){
          unsampled.set(candidate.key,resultSequence);
          if(candidate.floor.seam!==undefined)durable.add(candidate.key);
        }
        return;
      }
      const model=valid&&modelActivity(row);
      if(model&&(model.sampled!==undefined||model.turnId===cursor.openTurnId))activity(model.turnId,{...model,canInfer:model.sampled!==undefined,at});
    };
    if(budget.bytes>0&&performance.now()<budget.deadline)await scanRollout(readAt,frames,Math.min(size,frames.offset+budget.bytes),frame=>{
      let row:Record<string,any>|null|undefined;
      if(frame.kind==='oversize'){
        const p=frame.projection;
        if(!p?.type)return evidenceGap(frame.end);
        if(p.type==='response_item'){
          if(!p.clientAuthored&&!p.compactionOutput&&(!p.payloadType||p.payloadType==='agent_message'||
            p.payloadType==='message'&&(!p.role||p.role==='user'&&p.hasContentItemKinds)))
            return evidenceGap(frame.end);
          row={type:p.type,timestamp:p.timestamp,metadata:{sampled_through_sequence:p.sampledSequence,history_sequence:p.historySequence,
            client_authored:p.clientAuthored,compaction_output:p.compactionOutput,
            retained_source:{id:{turn_id:p.retainedTurnId}}},payload:{type:p.payloadType,role:p.role,internal_chat_message_metadata_passthrough:{turn_id:p.turnId}}};
        }else if(p.type==='event_msg'&&p.payloadType){
          row={type:p.type,timestamp:p.timestamp,metadata:{client_authored:p.clientAuthored,compaction_output:p.compactionOutput},
            payload:{type:p.payloadType,thread_id:p.eventThreadId,turn_id:p.eventTurnId,
            item:{type:p.itemType,id:p.itemId,kind:p.itemKind,agent_thread_id:p.itemAgentId,agent_path:p.itemAgentPath}}};
        }else if(p.type==='compacted')row={type:p.type};
        else return evidenceGap(frame.end);
      }else if(frame.kind==='line'){
        try{row=parseCodexRolloutRecord(frame.bytes);}
        catch(error){if((error as {code?:string}).code==='history_invalid_utf8')return evidenceGap(frame.end);throw error;}
      }
      if(row===undefined)return;
      if(id(row?.type))accept(row,frame);
      else evidenceGap(frame.end);
    },budget.deadline);

    const offset=frames.boundary,save=large&&state.fullPrefix&&offset>headerEnd&&options.save;
    const boundary=save&&offset!==size&&checkpointDue(state.saved,offset,false)?await readRolloutSeam(readAt,offset):seam;
    const current=await settleRollout(file,descriptor,readAt,seam);
    const continuing=current.size!==descriptor.size||frames.offset!==size;
    const complete=!continuing&&!frames.partial;
    if(save&&checkpointDue(state.saved,offset,complete)){
      try{
        const next=childCheckpoint(file,sessionId,headerEnd,descriptor,seam,boundary,complete,candidates,cursor);
        if(next)save(next);
        state.saved={offset,complete};
      }catch{                                }
    }
    continuationCache.set(cacheKey,state,continuing,frames.retainedBytes+input.length*4+pending.length*384+intervals.size*256+completions.size*256);
    if(continuing)return empty(true);
    const {openTurnId,closedTurnId,lastProgressAt}=cursor;
    const legacy=new Map<string,{turnId:string;completed:boolean}>();
    for(const [key,match] of cursor.legacy)if(match.turnId&&!cursor.legacyAmbiguous.has(key)&&pendingKeys.has(key))
      legacy.set(key,{turnId:match.turnId,completed:match.completed});
    const unchecked=new Set(pendingKeys);
    if(!frames.partial)for(const entries of candidates.values())for(const candidate of entries){
      if(cursor.gapEnd===undefined||candidate.floor.offset>=cursor.gapEnd)unchecked.delete(candidate.key);
    }
    const proof=withUnchecked(frames.partial?empty():{verified:true,read:new Set([...read].filter(key=>pendingKeys.has(key))),
      continued:new Set([...continued].filter(key=>pendingKeys.has(key))),...(openTurnId?{openTurnId}:{}),...(closedTurnId?{closedTurnId}:{}),
      ...(lastProgressAt===undefined?{}:{lastProgressAt}),...(legacy.size?{legacy}:{})},unchecked);
    if(proof.verified)snapshots.set(proof,{file,descriptor,durable:new Set(durable)});
    state.proof=proof;return proof;
  }catch{continuationCache.delete(cacheKey);return unavailable();}
  finally{await fd.close();}
}
