import {type BigIntStats} from 'node:fs';
import {open} from 'node:fs/promises';
import {patrolHeader,type PatrolReads} from './codex-patrol-reads.js';
import {rolloutPathKey,matchesRolloutSeam,parseCodexRolloutRecord,readRolloutSeam,RolloutCache,ROLLOUT_SCAN_BYTES,ROLLOUT_SCAN_MS,rolloutReads,RolloutFrames,RolloutTurnStart,rolloutStartEvents,rolloutEndEvents,sameRollout,sameRolloutVersion,scanRollout,settleRollout,type RolloutSeam} from './codex-rollout.js';

interface PendingTool {id:string;at:number;sleepUntil?:number}

function sleepDeadline(call:Record<string,unknown>|undefined,at:number):number|undefined{
  if(call?.type!=='function_call'||call.namespace!=='clock'||call.name!=='sleep'||typeof call.arguments!=='string')return;
  try{
    const duration=JSON.parse(call.arguments)?.duration_ms;
    if(Number.isSafeInteger(duration)&&duration>0&&duration<=43200000&&Number.isFinite(new Date(at+duration).getTime()))return at+duration;
  }catch{                         }
}
export interface CodexPendingTools {calls:PendingTool[];complete:boolean;completed?:ReadonlySet<string>}
interface ToolScan {
  turnId:string;stat:BigIntStats;seam:RolloutSeam;headerEnd:number;start:RolloutTurnStart;frames?:RolloutFrames;
  complete:boolean;context?:string;closed:boolean;pending:Map<string,PendingTool>;completed:Set<string>;result?:CodexPendingTools;
}
const scans=new RolloutCache<ToolScan>();
type ToolPatrol=Pick<PatrolReads,'claim'>;
const running=new Map<string,{turnId:string;limited:boolean;work:Promise<CodexPendingTools|undefined>}>();


export async function readCodexPendingTools(file:unknown,sessionId:string,turnId:string,patrol?:ToolPatrol):Promise<CodexPendingTools|undefined>{
  if(typeof file!=='string'||!file||!sessionId||!turnId)return;
  const key=JSON.stringify([rolloutPathKey(file),sessionId]),prior=running.get(key);
  if(prior?.turnId===turnId&&(!prior.limited||patrol))return prior.work;

  const read=()=>readTools(file,sessionId,turnId,key,patrol);
  const work=(prior?prior.work.then(read,read):read()).finally(()=>{if(running.get(key)?.work===work)running.delete(key);});
  running.set(key,{turnId,limited:!!patrol,work});return work;
}

async function readTools(file:string,sessionId:string,turnId:string,key:string,patrol?:ToolPatrol):Promise<CodexPendingTools|undefined>{
  const fd=await open(file,'r').catch(()=>undefined);if(!fd)return;
  try{
    const stat=await fd.stat({bigint:true}),size=Number(stat.size),read=rolloutReads(fd,'codexPendingTools');
    if(!stat.isFile()||!Number.isSafeInteger(size))return;
    let cursor=scans.get(key);
    if(cursor?.turnId!==turnId)cursor=undefined;
    const sameVersion=!!cursor&&sameRolloutVersion(cursor.stat,stat);
    if(cursor&&!sameVersion&&(!sameRollout(cursor.stat,stat)||stat.size<=cursor.stat.size||!await matchesRolloutSeam(read,cursor.seam))){
      scans.delete(key);cursor=undefined;
    }
    if(cursor?.result&&sameVersion){
      const current=await settleRollout(file,stat,read,cursor.seam);
      return current.size===stat.size?cursor.result:{calls:[],complete:false};
    }
    let seam:RolloutSeam;
    if(!cursor){
      const header=await patrolHeader(read,size,sessionId,patrol);
      if(header===null)return{calls:[],complete:false};
      if(!header)return;
      seam=await readRolloutSeam(read,size);
      const start=new RolloutTurnStart(header.end,size,seam.bytes.at(-1)!==10,turnId);
      cursor={turnId,stat,seam,headerEnd:header.end,start,complete:false,closed:false,pending:new Map(),completed:new Set()};
    }else seam=sameVersion?cursor.seam:await readRolloutSeam(read,size);

    const state=cursor,bytes=Math.min(ROLLOUT_SCAN_BYTES,cursor.frames?size-cursor.frames.offset:3*(size-cursor.headerEnd));
    const budget={bytes:patrol&&bytes?patrol.claim(bytes,'tools:'+key):ROLLOUT_SCAN_BYTES,deadline:performance.now()+ROLLOUT_SCAN_MS};
    state.result=undefined;
    if(budget.bytes>0&&state.start.offset===undefined)await state.start.advance(read,budget,sessionId);
    if(state.start.offset===undefined){
      await settleRollout(file,stat,read,seam);
      state.stat=stat;state.seam=seam;
      scans.set(key,state,true,state.start.retainedBytes);
      return{calls:[],complete:false};
    }
    const frames=state.frames??=new RolloutFrames(state.start.offset,undefined,false,true);
    const {pending,completed}=state;
    if(budget.bytes>0&&performance.now()<budget.deadline)await scanRollout(read,frames,Math.min(size,frames.offset+budget.bytes),frame=>{
      const projection=frame.kind==='oversize'?frame.projection:undefined;
      const row=frame.kind==='line'?parseCodexRolloutRecord(frame.bytes):null;
      if(row===undefined)return;

      const type=row?.type??projection?.type,p=row?.payload,itemType=p?.type??projection?.payloadType;
      if(!type||type==='event_msg'&&(!itemType||itemType==='item_completed'&&projection&&!projection.itemId)){
        pending.clear();completed.clear();state.complete=false;state.context=undefined;return;
      }
      if(row?.metadata?.compaction_output??projection?.compactionOutput)return;
      if(type==='event_msg'){
        const thread=projection?projection.eventThreadId:p?.thread_id;
        if(thread!==undefined&&thread!==sessionId)return;
        const eventTurn=projection?projection.eventTurnId:p?.turn_id;
        if(itemType==='thread_rolled_back'){pending.clear();completed.clear();state.complete=false;state.context=undefined;state.closed=true;}
        else if(rolloutStartEvents.has(itemType)){
          state.context=typeof eventTurn==='string'?eventTurn:undefined;
          pending.clear();completed.clear();state.closed=eventTurn!==turnId;state.complete=!state.closed;
        }else if(rolloutEndEvents.has(itemType)&&eventTurn===turnId){pending.clear();state.closed=true;}
        else if(itemType==='item_completed'&&thread===sessionId){
          if(eventTurn===turnId){
            if(!state.closed)state.context=turnId;
            const itemId=p?.item?.id??projection?.itemId;
            if(typeof itemId==='string'){pending.delete(itemId);completed.add(itemId);}
          }
        }
        return;
      }
      if(type!=='response_item')return;
      const explicitScope=p?.internal_chat_message_metadata_passthrough?.turn_id??row?.metadata?.retained_source?.id?.turn_id??projection?.turnId??projection?.retainedTurnId;
      const callId=p?.call_id??projection?.callId;
      if(itemType==='function_call'||itemType==='custom_tool_call'){
        const scope=explicitScope??state.context;
        if(scope===undefined)state.complete=false;
        if(state.closed||scope!==turnId)return;
        const at=Date.parse(row?.timestamp??projection?.timestamp??'');
        if(typeof callId!=='string'||!callId||!Number.isFinite(at)){state.complete=false;return;}

        const sleepUntil=sleepDeadline(p,at);
        completed.delete(callId);
        pending.set(callId,{id:callId,at,...(sleepUntil===undefined?{}:{sleepUntil})});
      }else if((itemType==='function_call_output'||itemType==='custom_tool_call_output')&&(explicitScope===undefined||explicitScope===turnId)){
        if(typeof callId==='string'&&callId){

          if(pending.delete(callId)||explicitScope===turnId)completed.add(callId);
        }
        else state.complete=false;
      }else if(typeof itemType==='string'&&itemType.endsWith('_call'))state.complete=false;
    },budget.deadline);
    const current=await settleRollout(file,stat,read,seam);
    state.stat=stat;state.seam=seam;
    const continuing=frames.offset!==size||current.size!==stat.size;
    scans.set(key,state,continuing,frames.retainedBytes+pending.size*192+completed.size*160);
    if(continuing)return{calls:[],complete:false};
    const complete=state.complete&&!state.closed&&!frames.partial;
    state.result={calls:[...pending.values()],complete,...(complete&&completed.size?{completed:new Set(completed)}:{})};
    return state.result;
  }catch{scans.delete(key);return;}finally{await fd.close();}
}
