import path from 'node:path';
import {BridgeError,DeliveryError} from '../../shared/errors.js';
import {type Peer} from '../../types.js';
import {claudeHome} from '../../shared/local-paths.js';
import {readJson} from '../../shared/files.js';
import { deliverClaudeInbox, type SessionRecord } from '../../hosts/claude/claude-inbox.js';
import {readHealthSnapshot,readMonitorSnapshot,updateHealthSnapshot,withRoomOutageWindow,type HealthSnapshot} from './snapshot.js';
import {installationEnabled} from '../../ipc/ipc.js';
import {startupReservationNoticeObserver} from '../broker-startup.js';
import {claudeRoomOutageAllowed,outageClaimant,type ModOutageEvidence} from './room-outage.js';
import type { DeliveryMessage } from '../../hosts/host-contract.js';
import { claimBrokerOutageEnqueue, isBrokerOutageNotice, releaseBrokerOutageClaim } from '../broker-outage.js';
import { preSubmitError, StorageBusyError } from '../../storage/storage-errors.js';
import { remainingTime } from '../../shared/time-budget.js';
import {holdMarkerWrite} from './mod-inbox.js';

export const RUNTIME_NOTICE_SUMMARY='nxbridge 运行状态有更新；本会话的 AI 将核验详情，必要时向你说明。';


export async function queueRuntimeNotice(home:string,sessionId:string,native:{pid:number;procStart:string},binding:{key:string;epoch:string},inbox:string,id:string,revision:string,permission?:Peer['permission'],mod?:ModOutageEvidence):Promise<{queued:true}|{drop:string}|{deferred:true}>{
  const sameRoute=({senderEndpoint:ep,binding:lease}:Pick<HealthSnapshot,'binding'|'senderEndpoint'>)=>ep?.active&&ep.mode==='claude-inbox'&&ep.modRevision===revision&&
    ep.address===inbox&&ep.pid===native.pid&&ep.procStart===native.procStart&&lease?.key===binding.key&&lease.epoch===binding.epoch;
  const current=(deadline?:number)=>{
    try{
      remainingTime(deadline,300);
      const value=readMonitorSnapshot(home,'claude',sessionId,native,undefined,binding),endpoint=value?.senderEndpoint;
      if(!value||!endpoint||!sameRoute(value))return;
      const record=readJson<SessionRecord>(path.join(endpoint.configHome??claudeHome(),'sessions',native.pid+'.json'));
      if(record.sessionId===sessionId&&(record.procStartFt??record.procStart)===native.procStart)return value;
    }catch(error){throw preSubmitError(error,'notice.current','enqueue');}
  };
  const value=current();
  if(!value){
    if(isBrokerOutageNotice(id)){
      const prior=readHealthSnapshot(home,'claude',sessionId,undefined,native);
      if(prior)releaseBrokerOutageClaim(home,outageClaimant(prior,native),id,'reserved');
    }
    throw preSubmitError(new BridgeError('session_changed','通知所属的原生会话或上下文已改变，未入队。'),'notice.current','enqueue');
  }
  const actor=outageClaimant(value,native),room='roomId'in value;
  const evidence=mod??{permission};
  const allowed=(v:typeof value)=>claudeRoomOutageAllowed(v.sender,v.senderEndpoint!,revision,evidence);
  if(room){
    if(!isBrokerOutageNotice(id))return{drop:'not an outage marker'};
    if(value.paused||!allowed(value)||!installationEnabled(home)){
      releaseBrokerOutageClaim(home,actor,id,'reserved');
      return{deferred:true};
    }
  }

  const observed=(v:typeof value)=>(room?evidence.permission:permission)??v.senderEndpoint!.nativePermission?.permission??v.senderEndpoint!.nativeInbound?.permission??'unknown';
  const sender={...value.sender,name:'nxbridge runtime monitor',permission:observed(value)};
  let ownsEnqueue=false,deferred=false;
  const pending=(deadline:number)=>{
    try{
      remainingTime(deadline,3000);
      if(room)return withRoomOutageWindow(home,value,native,(fresh,storage,held)=>{
        if(!sameRoute(fresh)||!allowed(fresh)||held||!installationEnabled(home)||startupReservationNoticeObserver(home)()){
          deferred=true;return false;
        }
        ownsEnqueue=claimBrokerOutageEnqueue(home,actor,id);
        if(!ownsEnqueue)return false;
        sender.permission=observed(fresh);
        holdMarkerWrite(storage,fresh.sender.id,deadline,native);
        return true;
      })===true;
      return updateHealthSnapshot(home,'claude',sessionId,undefined,(health,fresh,storage)=>{
        if(!sameRoute(fresh)||fresh.sender.id!==value.sender.id||fresh.pair.id!==value.pair.id||fresh.senderEndpoint?.epoch!==value.senderEndpoint?.epoch)return false;
        if(storage.noticesHeld()){deferred=true;return false;}
        if(health.get(fresh.pair.id,fresh.sender.id,id)?.readyOnly&&fresh.sender.state!=='ready'){deferred=true;return false;}
        if(isBrokerOutageNotice(id)){
          ownsEnqueue=claimBrokerOutageEnqueue(home,actor,id);
          if(!ownsEnqueue)return false;
        }else if(!health.peek(fresh.pair.id,fresh.sender.id).some(n=>n.wake===true&&(n.id===id||n.componentIds?.includes(id))))return false;
        holdMarkerWrite(storage,fresh.sender.id,deadline,native);
        return true;
      },native)===true;
    }catch(error){throw preSubmitError(error,'notice.pending','enqueue');}
  };
  const now=Date.now(),message:DeliveryMessage={id,pairId:room?value.roomId:value.pair.id,from:value.sender.id,to:value.sender.id,body:RUNTIME_NOTICE_SUMMARY,inReplyTo:null,via:null,callId:id,state:'accepted',createdAt:now,updatedAt:now,evidence:null,error:null,attempts:0,notice:true,beforeSubmit:deadline=>{
    return (room||!!current(deadline))&&pending(deadline??performance.now()+3000);
  }};
  let result;
  try{result=await deliverClaudeInbox(value.sender,value.senderEndpoint!,message,sender,()=>value.senderEndpoint!.configHome??claudeHome());}
  catch(error){

    if(isBrokerOutageNotice(id)&&((error instanceof DeliveryError&&!error.uncertain)||
      (error instanceof StorageBusyError&&error.uncertain===false&&error.phase))){
      try{releaseBrokerOutageClaim(home,actor,id,ownsEnqueue?'enqueued':'reserved');}
      catch(cleanup){process.stderr.write('nxbridge 通知租约清理：'+String(cleanup)+'\n');}
    }
    throw error;
  }
  if((deferred||room&&result.state==='expired'&&!ownsEnqueue)&&isBrokerOutageNotice(id))releaseBrokerOutageClaim(home,actor,id,'reserved');
  return deferred?{deferred:true}:result.state==='expired'?{drop:'condition resolved before delivery'}:{queued:true};
}
