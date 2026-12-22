import type {BigIntStats} from 'node:fs';
import {open} from 'node:fs/promises';
import type {CodexPromptImageSource} from './codex-prompt-images.js';
import {patrolHeader,type PatrolReads} from './codex-patrol-reads.js';
import {RolloutProjectionReader,type RolloutProjection} from './codex-rollout-projection.js';
import {matchesRolloutSeam,parseCodexRolloutRecord,readRolloutSeam,rolloutReads,rolloutStartEvents,rolloutEndEvents,
  RolloutCache,RolloutFrames,RolloutTurnStart,ROLLOUT_SCAN_MS,sameRollout,sameRolloutVersion,scanRollout,settleRollout,
  type RolloutFrame,type RolloutSeam} from './codex-rollout.js';

interface Cursor {
  stat:BigIntStats;
  seam:RolloutSeam;
  start:RolloutTurnStart;
  frames?:RolloutFrames<RolloutProjection>;
  opened?:boolean;
  denied?:boolean;
  image?:boolean;
  terminal?:'interrupted'|'ready';
}
const cursors=new RolloutCache<Cursor>();
const present=(value:unknown)=>typeof value==='string'&&!!value.trim();
const images=(values:unknown)=>Array.isArray(values)&&values.some(present);

function promptRow(cursor:Cursor,frame:RolloutFrame<RolloutProjection>,source:CodexPromptImageSource):void{
  const row=frame.kind==='line'?parseCodexRolloutRecord(frame.bytes):undefined;
  const projected=frame.kind==='oversize'?frame.projection:undefined;
  if(row===null||frame.kind==='oversize'&&!projected){cursor.denied=true;return;}
  if(row?.metadata?.compaction_output||projected?.compactionOutput)return;
  const type=row?.type??projected?.type,item=row?.payload,kind=item?.type??projected?.payloadType;
  const thread=item?.thread_id??projected?.eventThreadId,turn=item?.turn_id??projected?.eventTurnId;
  if(thread!==undefined&&thread!==source.sessionId)return;
  const foreign=item?.source!==undefined&&item.source!=='user'||item?.agent_id||item?.parent_turn_id||
    row?.metadata?.retained_source||projected?.retainedTurnId||row?.metadata?.client_authored===false||projected?.clientAuthored===false;
  if(type==='event_msg'){
    if(rolloutStartEvents.has(kind)){
      const attribution=item?.turn_attribution;
      if(turn!==source.turnId){if(cursor.opened)cursor.denied=true;return;}
      if(cursor.opened||foreign||projected||attribution&&(attribution.turn_id!==turn||attribution.parent_turn_id||
        attribution.turn_trigger!=null&&attribution.turn_trigger!=='user'))cursor.denied=true;
      cursor.opened=true;
    }else if(kind==='thread_rolled_back')cursor.denied=true;
    else if(rolloutEndEvents.has(kind)){
      if(turn!==source.turnId||!cursor.opened)cursor.denied=true;
      else if(kind==='turn_aborted'||item?.status==='interrupted')cursor.terminal='interrupted';
      else cursor.terminal??='ready';
    }else if(cursor.opened&&!foreign&&!cursor.terminal&&(turn===undefined||turn===source.turnId)){
      if(kind==='user_message'&&(images(item?.images)||images(item?.local_images)||projected?.inputImage))cursor.image=true;
      if(kind==='item_completed'&&item?.item?.type==='UserMessage'&&turn===source.turnId&&
        Array.isArray(item.item.content)&&item.item.content.some((block:any)=>
          block?.type==='Image'&&present(block.url)||block?.type==='LocalImage'&&present(block.path)))cursor.image=true;
    }
    return;
  }
  if(!cursor.opened||cursor.terminal||foreign||turn!==undefined&&turn!==source.turnId||
    type!=='response_item'||kind!=='message'||(item?.role??projected?.role)!=='user')return;
  const native=item?.internal_chat_message_metadata_passthrough;
  const scope=native?.turn_id??projected?.turnId;
  if(scope!==undefined&&scope!==source.turnId)return;
  if(projected?.inputImage||Array.isArray(item?.content)&&item.content.some((part:any,i:number)=>{
    const kind=native?.content_item_kinds?.[i],origin=native?.content_item_metadata?.[i]?.provenance;
    return part?.type==='input_image'&&(present(part.image_url)||present(part.file_id))&&(!origin||origin.type==='user')&&
      (!kind||typeof kind==='string'&&kind.startsWith('user.'));
  }))cursor.image=true;
}


export async function codexPromptEvidence(source:CodexPromptImageSource,patrol:PatrolReads){
  const key=JSON.stringify([source.transcriptPath,source.sessionId,source.turnId]);
  const file=await open(source.transcriptPath,'r').catch(()=>undefined);
  if(!file)return;
  try{
    const stat=await file.stat({bigint:true}),size=Number(stat.size);
    if(!stat.isFile()||!Number.isSafeInteger(size))return;
    const read=rolloutReads(file,'codexPromptImages');
    let cursor=cursors.get(key);
    if(cursor&&!sameRolloutVersion(cursor.stat,stat)&&
      (!sameRollout(cursor.stat,stat)||stat.size<=cursor.stat.size||!await matchesRolloutSeam(read,cursor.seam)))cursor=undefined;
    if(!cursor){
      const header=await patrolHeader(read,size,source.sessionId,patrol),meta=header?.meta;
      if(!header||meta?.parent_thread_id||meta?.source?.subagent||meta?.source?.subAgent||meta?.thread_source==='subagent')return;
      const seam=await readRolloutSeam(read,size);
      cursor={stat,seam,start:new RolloutTurnStart(header.end,size,seam.bytes.at(-1)!==10)};
    }else if(cursor.stat.size!==stat.size){
      cursor.stat=stat;cursor.seam=await readRolloutSeam(read,size);
    }
    const state=cursor,deadline=performance.now()+ROLLOUT_SCAN_MS;
    const claim=(bytes:number)=>patrol.claim(Math.min(bytes,1024*1024),'prompt:'+key);
    if(!state.frames){
      await state.start.advance(read,{bytes:claim(size),deadline},source.sessionId);
      if(state.start.offset!==undefined)state.frames=new RolloutFrames(state.start.offset,undefined,false,()=>new RolloutProjectionReader(true));
    }
    const frames=state.frames;
    if(frames&&frames.offset<size)await scanRollout(read,frames,frames.offset+claim(size-frames.offset),
      frame=>promptRow(state,frame,source),deadline);
    const current=await settleRollout(source.transcriptPath,stat,read,state.seam);
    const scanning=!frames||frames.partial||frames.offset!==size||current.size!==stat.size;
    cursors.set(key,state,scanning,frames?.retainedBytes??state.start.retainedBytes);
    if(scanning)return;

    if(!state.opened){cursors.delete(key);return;}
    if(state.denied){cursors.delete(key);return{image:false};}
    if(state.image||state.terminal){
      cursors.delete(key);
      return{image:!!state.image,terminal:state.terminal};
    }
  }catch{cursors.delete(key);}
  finally{await file.close();}
}
