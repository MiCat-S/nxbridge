import {closeSync,fstatSync,openSync} from 'node:fs';
import {isDeepStrictEqual} from 'node:util';
import type {RpcClient} from '../../ipc/rpc.js';
import type {Endpoint,Peer} from '../../types.js';
import type {CodexTierCheckpoint} from '../host-contract.js';
import {profileRecordSettings} from './codex-profile-patrol.js';
import {currentRollout,matchesRolloutPosition,parseCodexRolloutRecord,readRolloutSeam,ReverseRolloutFrames,
  ROLLOUT_SCAN_BYTES,rolloutHeader,rolloutPathKey,rolloutPosition,rolloutReads,rolloutSeamDigest,withRolloutSync} from './codex-rollout.js';
import {observedServiceTier} from './codex-service-tier.js';


export function codexTierCheckpoint(file:string|undefined,sessionId:string):CodexTierCheckpoint|undefined{
  if(file)return withRolloutSync(file,sessionId,(_fd,stat,_header,seam)=>({sessionId,file,position:rolloutPosition(stat,seam)}));
}

type Profile={model?:string|null;effort?:string|number|null};

export async function readCodexTier(file:string|undefined,sessionId:string,profile:Profile,checkpoint?:CodexTierCheckpoint|null):Promise<string|undefined>{
  if(!file||!sessionId||checkpoint===null)return;
  let fd:number|undefined;
  try{
    if(checkpoint&&(checkpoint.sessionId!==sessionId||rolloutPathKey(checkpoint.file)!==rolloutPathKey(file)||!checkpoint.position))return;
    fd=openSync(file,'r');
    const stat=fstatSync(fd,{bigint:true}),size=Number(stat.size),position=checkpoint?.position;
    if(!stat.isFile()||!Number.isSafeInteger(size)||position&&(!matchesRolloutPosition(position,stat)||position.offset===size))return;
    const read=rolloutReads(fd,'codexSessionProfile'),header=await rolloutHeader(read,size,sessionId);
    if(!header||position&&position.offset<header.end)return;
    let floor=header.end;
    if(position){
      const seam=await readRolloutSeam(read,position.offset);
      if(rolloutSeamDigest(seam)!==position.seam)return;

      if(seam.bytes.at(-1)===10)floor=position.offset;
    }
    if((await read(size-1,1))[0]!==10)return;

    const scan=new ReverseRolloutFrames(floor,size);
    let result:string|undefined;
    await scan.scan(read,{bytes:ROLLOUT_SCAN_BYTES,deadline:Infinity},frame=>{
      if(position&&frame.start<position.offset)return false;
      if(frame.kind==='oversize'&&frame.projection?.type==='response_item')return;
      if(frame.kind!=='line')return false;
      const row=parseCodexRolloutRecord(frame.bytes);
      if(row===undefined||row?.metadata?.compaction_output)return;
      if(!row?.type)return false;
      if(row.type!=='turn_context'&&!(row.type==='event_msg'&&row.payload?.type==='thread_settings_applied'))return;
      if(row.payload?.thread_id!==undefined&&row.payload.thread_id!==sessionId)return;
      const settings=profileRecordSettings(row,sessionId);
      if(!settings||typeof settings!=='object')return false;
      const effort=Object.hasOwn(settings,'reasoning_effort')?settings.reasoning_effort:settings.effort;
      if(row.type==='turn_context'){

        if(settings.model!==undefined&&settings.model!==profile.model||effort!==undefined&&effort!==(profile.effort??null))return false;
        if(position||!Object.hasOwn(settings,'service_tier'))return;
      }
      if(settings.model===profile.model&&(effort??null)===(profile.effort??null)){
        const tier=observedServiceTier(settings.service_tier);
        if(tier!==undefined)result=tier??'standard';
      }

      return false;
    });
    currentRollout(file,stat);
    return result;
  }catch{return;}finally{if(fd!==undefined)closeSync(fd);}
}

export interface CodexTierQuery {
  checkpoint?:CodexTierCheckpoint|null;
  current:()=>boolean;
}
interface PendingTier {
  sessionId:string;file:string;checkpoint?:CodexTierCheckpoint;
  lease?:object;delivery?:string;checked?:boolean;consumed?:boolean;reading?:()=>boolean;
}


export class CodexTierReads {
  private readonly pending=new WeakMap<RpcClient,PendingTier>();
  remember(rpc:RpcClient,sessionId:string,file:string,checkpoint?:CodexTierCheckpoint):void{
    this.pending.set(rpc,{sessionId,file,checkpoint});
  }
  clear(rpc:RpcClient):void{this.pending.delete(rpc);}

  async published(rpc:RpcClient,peer:Peer,endpoint:Endpoint,explicit:boolean,subscription:()=>object|undefined,query?:CodexTierQuery):Promise<string|undefined>{
    const checkpoint=query?.checkpoint;
    if(checkpoint===null)return;
    let pending=this.pending.get(rpc);
    if(checkpoint&&!isDeepStrictEqual(checkpoint,pending?.checkpoint))
      pending={sessionId:checkpoint.sessionId,file:checkpoint.file,checkpoint};
    if(!pending||pending.sessionId!==peer.sessionId||pending.consumed&&!checkpoint)return;
    const lease=subscription(),delivery=endpoint.deliveryRevision;
    if(!lease)return;
    const same=pending.lease===lease&&pending.delivery===delivery;
    if(same&&!explicit&&(pending.checked||pending.reading?.()))return;
    if(query&&!query.current())return;
    if(!same){
      pending={sessionId:pending.sessionId,file:pending.file,checkpoint:pending.checkpoint,lease,delivery};
      this.pending.set(rpc,pending);
    }

    const current=()=>!query||query.current();
    pending.reading=current;
    try{
      const file=endpoint.nativeSession?.transcriptPath??pending.file;
      const tier=await readCodexTier(file,pending.sessionId,peer,pending.checkpoint);
      if(this.pending.get(rpc)!==pending||pending.reading!==current||subscription()!==lease||!current())return;
      pending.checked=true;
      if(tier!==undefined)pending.consumed=true;
      return tier;
    }finally{if(pending.reading===current)delete pending.reading;}
  }
}
