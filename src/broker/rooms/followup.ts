import type {Store} from '../../storage/store.js';
import type {FollowupProof} from '../../storage/room-followup.js';
import type {Peer} from '../../types.js';
import {SHORT_MESSAGE_ID_MIN} from '../../shared/message-ids.js';
import {agyPickupStep} from '../../hosts/agy/pickup-receipt.js';
import {memberStamp,runtimeStamp} from '../../storage/effect-scope.js';
import {deliveryHealthKey,type RuntimeNotice} from '../health/contracts.js';
import {memberEnabled} from '../member-control.js';
import {currentMemberEndpoint,observedMemberFacts} from './member-facts.js';
import {roomAlias} from './presentation.js';
import type {CompletedTurn} from './reply-duties.js';

export interface RoomWorkEvidence {
  roomMessageIds?:readonly string[];
  sends?:readonly {message_id:string;step:number}[];
  lastWorkStep?:number;
  promptStep?:number;
  mcpSteps?:readonly number[];
  covered?:boolean;
}
export interface Followup {
  workerId:string;membershipId:string;workerScope:string;authorId:string;authorScope:string;
  roomId:string;request:string;report:string;stopped?:string;
}
const noticeId=(f:Followup)=>'reply-owed:'+f.membershipId+':'+f.request+':followup';

function laterWork(worker:Peer,proof:FollowupProof,evidence:RoomWorkEvidence):boolean{
  const {lastWorkStep:work,sends,mcpSteps,promptStep}=evidence;
  if(work===undefined||evidence.covered===false)return false;
  if(worker.host==='agy'){
    const first=agyPickupStep(proof.answerCall),last=agyPickupStep(proof.reportCall);
    return promptStep!==undefined&&first!==undefined&&last!==undefined&&!!mcpSteps?.includes(first)&&
      mcpSteps.includes(last)&&promptStep<first&&first<=last&&last<work;
  }
  if(!sends?.length||sends.length>16)return false;
  const first=sends.find(item=>item.message_id===proof.answer),last=sends.find(item=>item.message_id===proof.report);
  return !!first&&!!last&&first.step<=last.step&&last.step<work;
}

function scope(store:Store,roomId:string,membershipId:string,peer:Peer|undefined){
  if(!peer||!memberEnabled(store,peer))return;
  const room=store.cooperationFor(peer.id);
  if(room?.id!==roomId||room.membershipId!==membershipId)return;
  const endpoint=currentMemberEndpoint(store,peer);
  if(endpoint)return runtimeStamp(memberStamp(peer,room,store.bindings.current(peer.id),endpoint),endpoint.deliveryRevision);
}


export function followupCandidate(store:Store,worker:Peer,roomId:string,membershipId:string,evidence?:RoomWorkEvidence):Followup|undefined{
  if(!evidence?.roomMessageIds||evidence.roomMessageIds.length>32||worker.owner!=='nxbridge'||worker.kind!=='root')return;
  let request:string|undefined;
  for(const id of new Set(evidence.roomMessageIds)){

    if(worker.host==='claude'&&!/^[0-9a-f-]+$/.test(id))continue;
    if(id.length<SHORT_MESSAGE_ID_MIN)return;
    const full=worker.host==='claude'&&id.length<36?store.rooms.followups.expand(roomId,id):id;
    if(!full||request&&request!==full)return;
    request=full;
  }
  if(!request)return;
  const proof=store.rooms.followups.proof(worker.id,membershipId,request);
  if(!proof||!laterWork(worker,proof,evidence)||observedMemberFacts(store,worker).user_window!=='background')return;
  const workerScope=scope(store,roomId,membershipId,worker);
  const authorScope=scope(store,roomId,proof.author,store.getPeer(proof.authorId));
  if(workerScope===proof.workerScope&&authorScope===proof.authorScope)return{workerId:worker.id,membershipId,
    workerScope,authorId:proof.authorId,authorScope,roomId,request,report:proof.report};
}

export function followupNotice(store:Store,f:Followup){
  const alias=roomAlias(store,f.roomId,f.workerId);
  const name=/^[\p{L}\p{N}_-]{1,64}$/u.test(alias)?alias:f.workerId;
  return {id:noticeId(f),message:`nxbridge: ${name} used tools after its last message to you (re ${f.request}) and went idle without another message. Check for its result before following up.`};
}


export function activeFollowups(store:Store,waiting:Peer,roomId:string,notices?:readonly RuntimeNotice[]){
  const rows=notices??store.setting<{notices:RuntimeNotice[]}>(deliveryHealthKey(roomId,waiting.id))?.notices??[];
  const active:Followup[]=[];
  for(const notice of rows){
    if(notice.kind!=='room:reply_owed'||!notice.id.endsWith(':followup')||!notice.roomCompletionTurn)continue;
    const f=store.setting<CompletedTurn>(notice.roomCompletionTurn)?.followup;
    if(!f||f.stopped||f.roomId!==roomId||f.authorId!==waiting.id||noticeId(f)!==notice.id)continue;
    const proof=store.rooms.followups.proof(f.workerId,f.membershipId,f.request);
    if(!proof||proof.report!==f.report||proof.authorId!==waiting.id||scope(store,roomId,proof.author,waiting)!==f.authorScope)continue;
    const worker=store.getPeer(f.workerId);
    if(!worker||worker.owner!=='nxbridge'||scope(store,roomId,f.membershipId,worker)!==f.workerScope||
      observedMemberFacts(store,worker).user_window!=='background')continue;
    active.push(f);
  }
  return active;
}
export const followupId=noticeId;
