import {randomUUID} from 'node:crypto';
import path from 'node:path';
import {setImmediate as yieldToIo} from 'node:timers/promises';
import {roomImagesLine} from '../../integration/room-copy.js';
import type {Store} from '../../storage/store.js';
import {StorageBusyError} from '../../storage/storage-errors.js';
import {roomWakeNotice} from '../../types.js';
import type {Actor,Endpoint,Message,Peer,PermissionClass} from '../../types.js';
import type {RoomDelivery,RoomMessage} from '../../shared/room-model.js';
import {BridgeError,DeliveryError,RuntimeRecoveryHold,describeError} from '../../shared/errors.js';
import {CodexDirectDelivery,type CodexClaim,type CodexDeliveryLedger,type RoomInjectionOutput} from '../../hosts/codex/codex-direct.js';
import type {CodexAdapter,CodexContextReceipt,ConfirmCodexTailTurn} from '../../hosts/codex/adapter.js';
import type {ClaudeAdapter} from '../../hosts/claude/adapter.js';
import type {CodexFunctionOutput,DeliveryMessage,RoomReceiptToken} from '../../hosts/host-contract.js';
import {receivedRoomMessage,roomHeader,roomInboxBatchHeader,roomMemberName} from './presentation.js';
import {resolveRoomMessageId,shortRoomMessageId} from './message-ids.js';
import {SHORT_MESSAGE_ID_MIN} from '../../shared/message-ids.js';
import {MOD_REVISION} from '../../mod-revision.js';
import {roomNeedsTurn,roomWakeWork,type PassiveWakePolicy} from './wake-policy.js';
import {redactDiagnosticText} from '../../shared/diagnostic-redaction.js';
import {memberEnabled} from '../member-control.js';
import type {RuntimeNotice} from '../health/contracts.js';
import {catchUpCodexTurnEvidence,readCodexRoomHookEvidence,type SampledRoomHookFrame} from '../../hosts/codex/codex-turn-evidence.js';
import {codexRoomHookFingerprint,codexRoomHookFrame} from '../../shared/codex-room-hook-frame.js';
import {codexRoomHookPointer} from './pending-projection.js';
import type {AgyTranscriptRoot} from '../../hosts/agy/contracts.js';
import {agyPickupStep} from '../../hosts/agy/pickup-receipt.js';
import {createTranscriptCursor,isAgyTranscriptCursorUnchanged,MAX_AGY_REJECTED_BATCHES,scanAgyTranscriptBatchesAsync,
  type AgyTranscriptBatchKind,type AgyTranscriptCursor,type AgyTranscriptRejection} from '../../hosts/agy/hook-bundle.js';
import {AGY_PROMPT_BATCH_CUTOFF_KEY} from '../../storage/settings.js';
import {currentMemberEndpoint} from './member-facts.js';
import {currentRoomReplyNotices,isRoomReplyOwed} from './reply-duties.js';
import {currentTerminalNotices} from '../health/group-health-notices.js';
import {terminalWake} from '../health/notice-policy.js';
import {assertClaudeSession} from '../../hosts/claude/claude-session.js';
import {canonicalPipe} from '../../hosts/claude/claude-inbox.js';
import {captureClaudeReceiptFloor,claudeReceiptCursor,readClaudeRoomEvidence,type ClaudeReceiptCursor,type ClaudeReceiptFloor,type ClaudeReceiptFrame} from '../../hosts/claude/claude-room-evidence.js';
import {sameDirectory} from '../../shared/files.js';
import {claudePermissionClass} from '../../hosts/claude/claude-inbound.js';
import {claudeBypassPrerequisite,localClaudePrerequisite} from '../../hosts/launch-failure.js';

type CodexTransport=Pick<CodexAdapter,'injectionState'|'inject'|'continueInjected'>&Partial<Pick<CodexAdapter,'reconcile'>>;
type BatchCopy={message:RoomMessage;delivery:RoomDelivery;body:string};
type Attempt={id:string;claim:CodexClaim};
interface Route {roomId:string;membershipId:string;peer:Peer;endpoint:Endpoint;pickup?:true}
export interface BatchReceipt {
  id:string;epoch:string;sessionId:string;transport:'codex'|'claude'|'agy';claims:Attempt[];notices?:string[];observedNotices?:string[];
  bindingEpoch?:string;
  claudePickup?:true;
  hook?:CodexHookBatch;
  agyKind?:AgyTranscriptBatchKind;
  agyStep?:number;
}
type CodexHookBoundary={turnId:string;toolUseId:string;carrier:'mcp'|'command'};
interface CodexHookBatch extends CodexHookBoundary {fingerprint:string;observed?:true}
interface CodexHookBoundaries {sessionId:string;turnId:string;tools:string[]}
export interface RoomBatchTarget {
  membershipId:string;sessionId:string;epoch:string;transport:BatchReceipt['transport'];bindingEpoch?:string;agyKind?:AgyTranscriptBatchKind;
  agyStep?:number;
  claudePickup?:true;
}
type NativeRoomReceipt=Pick<CodexContextReceipt,'messageId'|'roomReceipt'>&Partial<Pick<CodexContextReceipt,'turnId'|'itemId'>>;
export interface NativeRoomContext {
  sessionId:string;epoch?:string;durable?:boolean;wholeBatch?:boolean;strictBatch?:true;messageIds?:readonly string[];

  currentTask?:true;
  nativeAppend?:true;
  hookFrame?:Pick<SampledRoomHookFrame,'fingerprint'|'carrier'|'roomId'>;
  agyKind?:AgyTranscriptBatchKind;
  stage?:'runtimeQueued'|'held'|'refused';
}
export interface RoomReceiveResult {
  messages:ReturnType<typeof receivedRoomMessage>[];
  status:'received';
  room_id:string;
  room_receipt?:RoomReceiptToken;
  notices?:{notice_id:string;message:string;source?:RuntimeNotice['source']}[];
}
export interface RoomRuntimePorts {
  passiveWakePolicy?():PassiveWakePolicy;
  allowed(peer:Peer,endpoint:Endpoint,pickup?:true):boolean;
  recover(peer:Peer):Promise<void>;
  launchHeld?(peer:Peer):boolean;
  body(message:RoomMessage):string;
  codexDirectCapable(address:string):boolean;
  codexTransport(endpoint:Endpoint):CodexTransport;
  codexTranscript?(peer:Peer):string|undefined;
  agyActivePromptIds?(peerId:string):ReadonlySet<string>|undefined;
  agyTranscript?(peer:Peer,membershipId:string):{file:string;root?:AgyTranscriptRoot;activePromptIds?:ReadonlySet<string>}|undefined;
  agyDeliveryObserved?(roomId:string,message:RoomMessage,delivery:RoomDelivery):void;
  agyAcpPickup?(peer:Peer,token:RoomReceiptToken,step:number,claims:readonly Attempt[],notices:readonly string[]):void;

  wakeCodex(peer:Peer,endpoint:Endpoint,guard:(anchor:string)=>boolean,anchors:readonly string[]):Promise<boolean>;
  ownChildrenPending?(peer:Peer):boolean;
  wakeOwnChildren?(peer:Peer,endpoint:Endpoint,guard:()=>boolean):Promise<void>;
  codexWakeBlocked?(peer:Peer):boolean;
  providerPaused?(peer:Peer):boolean;
  syntheticWakeAllowed?(peer:Peer,endpoint:Endpoint):boolean;
  renderCodex?(peer:Peer,endpoint:Endpoint,text:string,messages:readonly RoomMessage[]):Promise<CodexFunctionOutput|Omit<RoomInjectionOutput,'noticeIds'>>;
  exposeImages?(peer:Peer,endpoint:Endpoint,turnId:string,scopes:readonly string[]):void;

  notices?(peer:Peer,endpoint:Endpoint,draining?:true):readonly RuntimeNotice[];
  prepareNotice?(peer:Peer,id:string,readyBoundary:boolean,visible?:(notice:RuntimeNotice)=>boolean):RuntimeNotice|undefined;
  noticeOutcome?(peer:Peer,id:string,state:'pending'|'unknown'|'submitted',error?:string):void;
  pendingNoticeReceipts?(roomId:string,peerId:string):ReadonlyMap<string,number|undefined>;
  noticeCanContinue?(peer:Peer,id:string):boolean;
  wake():void;
  contextObserved?(peer:Peer,turnId:string|undefined,originalIds?:readonly string[],receiptIds?:readonly string[]):void;
  rulesAdopted?(peer:Peer):boolean;
}

const sameEndpoint=(a:Endpoint,b:Endpoint)=>a.epoch===b.epoch&&a.address===b.address&&a.mode===b.mode&&a.runtimeId===b.runtimeId&&
  a.bindingEpoch===b.bindingEpoch&&(a.native?.pid??a.pid)===(b.native?.pid??b.pid)&&(a.native?.procStart??a.procStart)===(b.native?.procStart??b.procStart);
const closeClaim=()=>new DeliveryError('room_claim_changed','房间收件记录已改变，未提交原文。');
const claimRefused=(error:unknown)=>error instanceof DeliveryError&&error.code==='room_claim_changed'&&error.uncertain===false;
const sameAttempt=(copy:RoomDelivery,claim:CodexClaim)=>copy.attempts===claim.attempts&&copy.epoch===claim.epoch;
const batchKey=(anchor:string)=>'roomBatch:'+anchor;
const receiptIndexKey=(tokenId:string)=>'roomReceipt:'+tokenId;
const claudeFloorKey=(peerId:string)=>'claudeReceiptFloor:'+peerId;
const claudeReceiptScope=(route:Route,binding:{key:string;epoch:string})=>JSON.stringify([route.membershipId,route.peer.sessionId,
  binding.key,binding.epoch,route.endpoint.epoch,route.endpoint.nativeSession?.transcriptPath,route.endpoint.configHome]);
interface SavedClaudeReceiptFloor {scope:string;floor:ClaudeReceiptFloor}
interface RoomReceiptIndex {anchor:string;membershipId:string}
interface AgyReceiptSlot {
  membershipId:string;
  sessionId:string;
  cursor:AgyTranscriptCursor;
  lastStateKey?:string;
  noCandidates?:boolean;
  missingPaths?:string[];
  missingSourceKey?:string;
  reported:Map<string,Set<string>>;
}
type AgyReceiptRejection=AgyTranscriptRejection|{kind:AgyTranscriptBatchKind;reason:'kind_mismatch';stepIndex:number}|{reason:'session_changed'};
const receiptUuid=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const matchesOrderedIds=(claims:readonly Attempt[],ids:readonly string[])=>
  ids.length===claims.length&&ids.every((id,index)=>{
    const expected=claims[index]!.id;
    return id===expected||id.length>=SHORT_MESSAGE_ID_MIN&&expected.startsWith(id);
  });


export function resolveRoomReceiptByToken(store:Store,tokenId:string,membershipId:string):RoomReceiptToken|undefined{
  const entry=store.setting<RoomReceiptIndex>(receiptIndexKey(tokenId));
  if(!entry||typeof entry.anchor!=='string'||!entry.anchor||entry.membershipId!==membershipId)return;
  return{id:tokenId,anchor:entry.anchor};
}

export function saveRoomBatch(store:Store,target:RoomBatchTarget,token:RoomReceiptToken,claims:readonly Attempt[],notices:readonly string[]=[],hook?:CodexHookBatch):void{
  const key=batchKey(token.anchor),saved=store.setting<Record<string,BatchReceipt>>(key)??{};
  const previousId=saved[target.membershipId]?.id;
  if(previousId&&previousId!==token.id)store.deleteSetting(receiptIndexKey(previousId));
  saved[target.membershipId]={id:token.id,epoch:target.epoch,sessionId:target.sessionId,transport:target.transport,claims:[...claims],
    ...(target.bindingEpoch?{bindingEpoch:target.bindingEpoch}:{}),...(target.claudePickup?{claudePickup:true}:{}),
    ...(target.agyStep!==undefined?{agyStep:target.agyStep}:{}),
    ...(target.agyKind&&target.agyKind!=='midturn'?{agyKind:target.agyKind}:{}),...(notices.length?{notices:[...notices]}:{}),...(hook?{hook}:{})};
  store.setSetting(key,saved);
  if(target.transport==='claude')store.setSetting(receiptIndexKey(token.id),{anchor:token.anchor,membershipId:target.membershipId} satisfies RoomReceiptIndex);
}

export function claimRoomBatch(
  store:Store,
  target:RoomBatchTarget,
  deliveries:readonly RoomDelivery[],
  token:RoomReceiptToken,
  notices:readonly string[]=[],
  guard?:()=>boolean,
  hook?:CodexHookBatch,
):Attempt[]{
  return store.transaction(()=>{
    if(guard&&!guard())throw closeClaim();
    const claims=deliveries.map(delivery=>{
      if(delivery.membershipId!==target.membershipId||!store.rooms.claim(delivery,target.epoch,delivery.attempts))throw closeClaim();
      return{id:delivery.messageId,claim:{attempts:delivery.attempts+1,epoch:target.epoch}};
    });
    saveRoomBatch(store,target,token,claims,notices,hook);
    return claims;
  });
}

export function readVerifiedRoomBatch(
  store:Store,
  target:RoomBatchTarget,
  token:RoomReceiptToken,
  options:{durable?:boolean;orderedIds?:readonly string[]}={},
):BatchReceipt|undefined{
  const saved=store.setting<Record<string,BatchReceipt>>(batchKey(token.anchor));
  const batch=saved?.[target.membershipId];
  if(!batch||batch.id!==token.id||batch.sessionId!==target.sessionId||batch.transport!==target.transport)return;
  if(target.transport==='agy'&&target.agyKind&&(batch.agyKind??'midturn')!==target.agyKind)return;
  if(!options.durable&&batch.epoch!==target.epoch)return;
  if(options.orderedIds&&!matchesOrderedIds(batch.claims,options.orderedIds))return;
  return batch;
}

function observeBatchClaims(
  store:Store,
  membershipId:string,
  claims:readonly Attempt[],
  state:Message['state'],
  evidence:string,
  observed?:string[],
):boolean{
  let proved=false;
  for(const {id,claim} of claims){
    const key={messageId:id,membershipId},copy=store.rooms.delivery(key);
    if(!copy||copy.eligibility!=='ready'||!sameAttempt(copy,claim)||copy.state==='accepted')continue;
    if(copy.state===state||store.rooms.transition(key,state,{expected:claim,evidence})){
      proved=true;observed?.push(id);
    }
  }
  return proved;
}

export function observeRoomBatch(
  store:Store,
  target:RoomBatchTarget,
  token:RoomReceiptToken,
  orderedIds:readonly string[],
  evidence:string,
):boolean{
  const batch=readVerifiedRoomBatch(store,target,token,{orderedIds});
  if(!batch)return false;
  return store.transaction(()=>observeBatchClaims(store,target.membershipId,batch.claims,'contextObserved',evidence));
}

export function failRoomBatch(
  store:Store,
  target:RoomBatchTarget,
  token:RoomReceiptToken,
  errorCode:string,
):RoomDelivery[]|undefined{
  const batch=readVerifiedRoomBatch(store,target,token);
  if(!batch)return;
  return store.transaction(()=>{
    const failed:RoomDelivery[]=[];
    for(const {id,claim} of batch.claims){
      const key={messageId:id,membershipId:target.membershipId},copy=store.rooms.delivery(key);
      if(copy?.state!=='sending'&&copy?.state!=='runtimeQueued')continue;
      const saved=store.rooms.transition(key,'unknown',{expected:claim,error:errorCode});
      if(saved)failed.push(saved);
    }
    return failed;
  });
}
const directScope=(roomId:string,membershipId:string)=>roomId+':'+membershipId;
const receiptEvidence={
  runtimeQueued:'原生宿主确认收到房间原文，等待进入会话。',
  held:'原生宿主暂缓接收房间原文，等待放行。',
  refused:'原生宿主拒收房间原文。',
  contextObserved:'原生宿主确认房间原文进入同一会话。',
};
const noticeHeader=(notice:Pick<RuntimeNotice,'id'|'source'>,token?:RoomReceiptToken)=>'[nxbridge system_notice source='+(notice.source??'runtime_monitor')+' notice_id='+notice.id+
  (token?' room_receipt='+token.id+' room_anchor='+token.anchor:'')+']';


function claudeNoticeAdmission(store:Store,peer:Peer):{unattested?:true;permission?:Exclude<PermissionClass,'unknown'>;blocked?:'mod'|'identity'|'policy'|'connection'}{
  const endpoint=currentMemberEndpoint(store,peer);
  if(endpoint?.mode!=='claude-inbox'||!endpoint.address)return{blocked:'connection'};
  if(!endpoint.modVersion&&!endpoint.modRevision)return{blocked:'mod'};
  const binding=store.bindings.current(peer.id),inbound=endpoint.nativeInbound,observation=endpoint.nativePermission;
  if(!binding?.active||binding.transitioning||binding.activatedAt===undefined||!endpoint.configHome||!sameDirectory(endpoint.configHome,binding.configHome))return{blocked:'identity'};
  const start=Math.max(binding.activatedAt,binding.contextEndAt??0),now=Date.now();
  const current=(observedAt:number|undefined)=>observedAt!==undefined&&observedAt>=start&&observedAt<=now;
  if(!inbound||!current(inbound.observedAt))return{blocked:'identity'};
  if(!['accept','default'].includes(inbound.policy))return{blocked:'policy'};
  const policy=inbound.policy,kind=claudePermissionClass(observation?.mode);
  const permission=kind!=='unknown'&&observation?.permission===kind&&current(observation.modeObservedAt)?kind:undefined;
  if(policy!=='accept'&&!permission)return{blocked:'identity'};
  return{...(policy==='accept'||permission==='prompting'?{unattested:true}:{}),permission};
}


export class RoomRuntime {
  private readonly jobs=new Map<string,Promise<void>>();
  private readonly direct=new Map<string,{route:Route;delivery:CodexDirectDelivery}>();
  private stopped=false;
  private draining=false;
  private readonly receiptReads=new Map<string,Promise<boolean>>();
  private readonly claudeCursors=new Map<string,{scope:string;cursor:ClaudeReceiptCursor;proofs:ClaudeReceiptFrame[]}>();
  private readonly agyCursors=new Map<string,AgyReceiptSlot>();

  constructor(private store:Store,private claude:Pick<ClaudeAdapter,'deliver'>,private ports:RoomRuntimePorts){}

  prune(sessions:ReadonlyMap<string,string|null>):void{

    for(const [id,slot] of this.agyCursors){
      if(this.receiptReads.has(id))continue;
      if(sessions.get(id)!==slot.sessionId||this.store.cooperationFor(id)?.membershipId!==slot.membershipId){
        this.agyCursors.delete(id);continue;
      }
      if(slot.lastStateKey===undefined&&slot.missingSourceKey===undefined||this.store.rooms.unsettledSince(slot.membershipId)!==undefined)continue;

      slot.cursor.batches.clear();
      slot.cursor.rejections?.clear();
      slot.reported.clear();
      slot.cursor.retainBatchIds=slot.cursor.legacyFilter=slot.cursor.legacyMessages=undefined;
      slot.lastStateKey=slot.missingPaths=slot.noCandidates=slot.missingSourceKey=undefined;
    }
  }

  drain(paused:boolean):void{this.draining=paused;}
  get deliveryPaused():boolean{return this.draining||this.stopped;}
  private work(peerId:string){return this.draining?[]:this.store.rooms.pendingGroupActivity(peerId);}
  private wakeWork(work:ReturnType<RoomRuntime['work']>){return roomWakeWork(this.store,work,this.ports.passiveWakePolicy?.());}
  private notices(peer:Peer,endpoint:Endpoint){

    return this.ports.notices?.(peer,endpoint,this.draining?true:undefined)??[];
  }

  poll({pending:observing,only}:{pending?:ReadonlySet<string>;only?:string}={}):void{
    if(this.stopped)return;
    const members=only?[only]:this.store.activeGroupMembers();
    for(const peerId of members){
      if(observing?.has(peerId))continue;
      const peer=this.store.peer(peerId);
      if(peer.host==='codex'||peer.host==='agy'||peer.host==='claude')void this.reconcile(peer);
      if(peer.host==='agy'||this.jobs.has(peerId)||!memberEnabled(this.store,peer)||['paused','needsHuman'].includes(peer.state))continue;
      if(this.ports.providerPaused?.(peer))continue;
      const member=this.store.cooperationFor(peerId);
      if(!member||member.paused||!member.membershipId)continue;
      const pending=this.work(peerId),endpoint=this.store.endpoint(peerId);
      const wakes=this.wakeWork(pending).length>0||!!endpoint&&(peer.host==='claude'?
        !!this.claudeNoticeWake(peer,member.id,member.membershipId,this.notices(peer,endpoint)):
        this.notices(peer,endpoint).some(notice=>notice.wake));
      const route=this.route(peer),direct=!this.draining&&peer.host==='codex'&&CodexDirectDelivery.pending(this.store,peerId);
      const children=!this.draining&&peer.host==='codex'&&!!route&&this.ports.ownChildrenPending?.(peer);
      if(!wakes&&!direct&&!children||peer.host==='codex'&&this.ports.codexWakeBlocked?.(peer))continue;
      if(!route&&peer.owner==='nxbridge'&&this.ports.launchHeld?.(peer))continue;
      const retry=this.store.setting<{code:string;nextAt:number}>('roomDeliveryStatus:'+peerId);
      if(route&&retry&&!peer.launchFailure&&(retry.code==='room_recovery_held'||claudeBypassPrerequisite(retry.code)||
        retry.code==='claude_policy_unverified'||retry.code==='claude_inbound_restricted'))
        this.store.setSetting('roomDeliveryStatus:'+peerId,null);
      else if(retry&&retry.nextAt>Date.now())continue;
      const job=Promise.resolve().then(()=>this.deliver(peer,wakes)).catch(error=>this.failed(peer,error)).finally(()=>this.jobs.delete(peerId));
      this.jobs.set(peerId,job);
    }
    if(only)return;
    for(const peerId of this.claudeCursors.keys())if(!members.includes(peerId))this.claudeCursors.delete(peerId);
    for(const [peerId,entry] of this.direct)if(!this.jobs.has(peerId)&&!this.current(entry.route,false))this.direct.delete(peerId);
  }

  private receiptEndpoint(peerId:string):Endpoint|undefined{
    return this.store.endpoint(peerId)??this.store.endpoints(peerId).filter(endpoint=>endpoint.mode==='app-server'||endpoint.mode==='embedded'||endpoint.daemon).sort((a,b)=>b.seenAt-a.seenAt)[0];
  }

  private route(peer:Peer,pickup?:true,admit=true):Route|undefined{
    const current=this.store.getPeer(peer.id),member=this.store.cooperationFor(peer.id),endpoint=admit?this.store.endpoint(peer.id):this.receiptEndpoint(peer.id);
    if(!current||!endpoint||member?.kind!=='room'||!member.membershipId||!current.sessionId||current.sessionId!==peer.sessionId||
      current.owner!==peer.owner||current.host==='agy'&&(!pickup||this.draining||
        endpoint.mode!=='agy-foreground'&&endpoint.mode!=='agy-acp'))return;
    const route={roomId:member.id,membershipId:member.membershipId,peer:current,endpoint,pickup};
    if(this.current(route,admit))return route;
  }

  private current(route:Route,admit=true):boolean{
    if(this.stopped)return false;
    const {peer,endpoint,roomId,membershipId}=route,current=this.store.getPeer(peer.id),member=this.store.cooperationFor(peer.id);
    if(!current||member?.kind!=='room'||member.id!==roomId||member.membershipId!==membershipId||
      current.sessionId!==peer.sessionId||current.owner!==peer.owner||!memberEnabled(this.store,current))return false;
    const active=admit?this.store.endpoint(peer.id):this.receiptEndpoint(peer.id);
    if(!active||!sameEndpoint(active,endpoint))return false;
    return !admit||!member.paused&&!['paused','needsHuman','offline'].includes(current.state)&&!active.pendingContext&&
      !this.store.bindings.current(peer.id)?.transitioning&&this.ports.allowed(current,active,route.pickup);
  }

  private hasPendingWork(peerId:string):boolean{
    return this.wakeWork(this.work(peerId)).length>0;
  }

  private claudeNoticeWake(peer:Peer,roomId:string,membershipId:string,signals:readonly RuntimeNotice[]){
    if(!signals.some(notice=>notice.wake))return;
    const admission=claudeNoticeAdmission(this.store,peer);
    if(admission.permission){
      const ids=signals.flatMap(notice=>notice.wakeComponentIds??(notice.wake?[notice.id]:[]));
      const terminal=currentTerminalNotices(this.store,peer,roomId,membershipId);
      const stop=ids.find(id=>terminal.has(id));
      if(stop)return{id:stop,self:'terminal'} as const;
      const duties=currentRoomReplyNotices(this.store,peer,roomId,membershipId);
      const dutyId=ids.find(id=>duties.has(id));
      if(dutyId)return{id:dutyId,self:'duty'} as const;
    }
    if(admission.unattested)return signals.find(notice=>notice.wake);
  }

  acceptsWake(peer:Peer):boolean{
    const route=this.route(peer);
    return !!route&&this.wakeAnchors(peer,route.endpoint).length>0;
  }

  wakeOriginalIds(peer:Peer):string[]{
    return this.route(peer)?this.wakeWork(this.work(peer.id)).map(({message})=>message.id):[];
  }

  private wakeAnchors(peer:Peer,endpoint:Endpoint):string[]{
    if(this.ports.providerPaused?.(peer)||this.ports.syntheticWakeAllowed?.(peer,endpoint)===false)return[];
    return [
      ...this.wakeWork(this.work(peer.id)).map(({message})=>message.id),
      ...this.notices(peer,endpoint).filter(notice=>notice.wake&&!notice.readyOnly).flatMap(notice=>notice.wakeComponentIds??[notice.id]),
    ];
  }
  hasPickup(peer:Peer):boolean{
    const route=this.route(peer,true);
    return !!route&&(this.store.rooms.pendingGroup(peer.id).length>0||
      !!this.ports.notices?.(peer,route.endpoint).some(notice=>!notice.readyOnly));
  }

  passiveClaudeNoticeWaiting(peer:Peer):boolean{
    if(peer.host!=='claude')return false;
    const route=this.route(peer,true);
    if(!route)return false;
    const notices=this.notices(route.peer,route.endpoint).filter(notice=>!notice.readyOnly);
    return notices.some(notice=>notice.wake)&&!this.claudeNoticeWake(route.peer,route.roomId,route.membershipId,notices);
  }

  blockedTerminalWakes(peer:Peer){
    if(peer.state!=='ready'||!memberEnabled(this.store,peer))return[];
    const foreground=peer.host==='agy'?currentMemberEndpoint(this.store,peer):undefined;
    if(peer.host!=='claude'&&!(foreground?.mode==='agy-foreground'&&foreground.nativeSession?.interactive))return[];
    const room=this.store.cooperationFor(peer.id);
    if(room?.kind!=='room'||room.paused||!room.membershipId)return[];
    const terminal=currentTerminalNotices(this.store,peer,room.id,room.membershipId);
    if(!terminal.size)return[];
    const retry=this.store.setting<{nextAt:number}>('roomDeliveryStatus:'+peer.id);
    const reason=foreground?'agy_foreground' as const:claudeNoticeAdmission(this.store,peer).blocked??(retry&&retry.nextAt>Date.now()?'connection':undefined);
    if(!reason)return[];
    return [...terminal.values()].map(({subject,failed})=>({subjectId:subject.id,recipientId:peer.id,failed,reason}));
  }

  private async deliver(initial:Peer,wakes:boolean,replanned=false):Promise<void>{
    let route=this.route(initial);
    if(!this.draining&&(!this.store.endpoint(initial.id)||initial.state==='offline')&&wakes&&initial.owner==='nxbridge'){
      await this.ports.recover(initial);
      route=this.route(initial);
    }
    if(!route)return;
    const {peer,endpoint,roomId,membershipId}=route;
    let includesWork=false;
    const guard=()=>this.current(route)&&!this.ports.providerPaused?.(this.store.peer(route.peer.id))&&(!this.draining||!includesWork);
    const signals=this.notices(peer,endpoint);
    if(peer.host==='codex'){
      const transport=this.ports.codexTransport(endpoint);
      await this.reconcileCodex(peer);
      if(!guard())return;
      const active=this.work(peer.id),mayWake=signals.some(notice=>notice.wake)||this.wakeWork(active).length>0;
      const wakeChildren=()=>!this.draining&&this.ports.wakeOwnChildren?.(peer,endpoint,()=>guard()&&!this.draining&&!this.acceptsWake(peer));
      if(endpoint.mode!=='app-server'||!this.ports.codexDirectCapable(endpoint.address)){
        const anchors=mayWake?this.wakeAnchors(peer,endpoint):[];
        const inbox=anchors.length?await this.ports.wakeCodex(peer,endpoint,anchor=>guard()&&this.wakeAnchors(peer,endpoint).includes(anchor),anchors):false;

        if(inbox===false&&!this.draining&&!CodexDirectDelivery.pending(this.store,peer.id))await this.ports.wakeOwnChildren?.(peer,endpoint,()=>guard()&&!this.draining);
        return;
      }

      if(!mayWake&&!CodexDirectDelivery.pending(this.store,peer.id)){await wakeChildren();return;}
      let direct=this.direct.get(peer.id);
      if(!direct||!sameEndpoint(direct.route.endpoint,endpoint)||direct.route.membershipId!==membershipId){
        const ledger:CodexDeliveryLedger={
          scope:()=>directScope(roomId,membershipId),
          message:id=>this.message(id,membershipId),
          claim:(id)=>{
            const claimed=this.store.rooms.delivery({messageId:id,membershipId});
            if(!claimed||!guard()||!this.store.rooms.claim(claimed,endpoint.epoch,claimed.attempts))return false;
            return{attempts:claimed.attempts+1,epoch:endpoint.epoch,previous:{epoch:claimed.epoch,updatedAt:claimed.updatedAt}};
          },
          transition:(id,state,evidence,error,expected)=>expected&&this.store.rooms.transition({messageId:id,membershipId},state,{expected,evidence,error}),
          cancelClaim:(id,expected)=>expected.previous&&this.store.rooms.cancelClaim({messageId:id,membershipId},expected,expected.previous),
          canContinue:({id,expected,roomReceipt},phase)=>{
            const pending=this.work(peer.id);
            if(this.wakeWork(pending).length)return true;
            const message=this.store.rooms.message(id),delivery=this.store.rooms.delivery({messageId:id,membershipId});
            if(!message||!delivery)return false;
            const saved=roomReceipt&&expected?.epoch===endpoint.epoch&&
              this.store.setting<Record<string,BatchReceipt>>(batchKey(roomReceipt.anchor))?.[membershipId];
            const batch=saved&&roomReceipt&&expected&&saved.id===roomReceipt.id&&saved.transport==='codex'&&saved.epoch===endpoint.epoch&&
              saved.sessionId===peer.sessionId&&delivery.attempts===expected.attempts&&delivery.epoch===expected.epoch&&
              saved.claims.some(entry=>entry.id===id&&entry.claim.attempts===expected.attempts&&entry.claim.epoch===expected.epoch)
              ?{epoch:saved.epoch,claims:saved.claims.filter(({claim})=>claim.epoch===saved.epoch)
                .map(({id,claim})=>({id,attempts:claim.attempts})),injecting:phase==='inject'}:undefined;
            return roomNeedsTurn(this.store,{message,delivery},pending,this.ports.passiveWakePolicy?.(),batch);
          },
          batch:(receipt,claims,notices)=>this.saveBatch(route,receipt,'codex',claims,notices),
        };
        direct={route,delivery:new CodexDirectDelivery(this.store,transport,ledger,true)};
        this.direct.set(peer.id,direct);
      }
      const copies=mayWake?this.batch(active.map(activity=>activity.delivery)):[];
      includesWork=copies.length>0;
      const notices=mayWake?(copies.length?signals:[...signals].sort((a,b)=>Number(!!b.wake)-Number(!!a.wake))).slice(0,2):[];
      if(!direct.delivery.ready(peer,endpoint,directScope(roomId,membershipId),copies.length>0||notices.length>0))return;
      const byId=new Map(copies.map(copy=>[copy.message.id,copy]));
      const outgoing=[...copies.map(copy=>this.message(copy.message.id,membershipId)),...notices.map(notice=>this.noticeMessage(route,notice))];
      await direct.delivery.deliver(peer,endpoint,outgoing,async(_first,batch,receipt)=>{
        if(!guard())return;
        const selected=batch.filter(message=>!message.notice).map(message=>byId.get(message.id)!);
        const prepared=this.prepareNotices(route,batch.filter(message=>message.notice).map(message=>message.id),true);
        if(!selected.length&&!prepared.length)return;
        if(!this.hasPendingWork(peer.id)&&!prepared.some(notice=>notice.wake)){this.settleNotices(route,prepared,'pending');return;}
        if(!selected.length&&prepared[0]?.id!==receipt?.anchor){this.settleNotices(route,prepared,'pending');return;}
        try{
          const text=JSON.stringify(this.packet(roomId,selected,receipt,prepared)),messages=selected.map(copy=>copy.message);
          const output=this.ports.renderCodex?await this.ports.renderCodex(peer,endpoint,text,messages):text;
          const rendered=typeof output==='object'&&'wire'in output?output:{wire:output};
          return{...rendered,noticeIds:prepared.map(notice=>notice.id)};
        }catch(error){this.settleNotices(route,prepared,'pending');throw error;}
      },guard,receipt=>this.observed(peer,receipt,{sessionId:peer.sessionId!,epoch:endpoint.epoch,durable:true}),
      id=>this.ports.noticeCanContinue?.(peer,id)??false,
      (turnId,scopes)=>this.ports.exposeImages?.(peer,endpoint,turnId,scopes),id=>{if(this.current(route,false))this.ports.noticeOutcome?.(peer,id,'pending');});
      return;
    }
    if(peer.host!=='claude'||!guard())return;
    const pending=this.work(peer.id);
    const wakesForOriginal=this.wakeWork(pending).length>0;
    const noticeWake=wakesForOriginal?undefined:this.claudeNoticeWake(peer,roomId,membershipId,signals);
    if(!wakesForOriginal&&!noticeWake)return;

    const self=noticeWake&&'self'in noticeWake?noticeWake:undefined;
    const selfText=(submitted=false)=>self?.self==='terminal'
      ?currentTerminalNotices(this.store,this.store.peer(peer.id),roomId,membershipId,submitted?self.id:undefined).get(self.id)?.body
      :self&&currentRoomReplyNotices(this.store,peer,roomId,membershipId).get(self.id);
    const copies=self?[]:this.batch(pending.map(activity=>activity.delivery),true);
    includesWork=copies.length>0;
    const anchor=copies[0];
    const signal=noticeWake??signals.find(notice=>notice.wake)??signals[0];
    if(!anchor&&!signal)return;
    const token={id:randomUUID(),anchor:anchor?.message.id??signal!.id};
    const source=anchor?this.store.peer(anchor.message.senderId):{...peer,permission:'unknown' as const};
    const renderClaudeBatch=(headerOptions:{shortIds:boolean;omitReplyHint:boolean;inlineReceipt:boolean})=>{
      const ids=headerOptions.shortIds?copies.map(copy=>shortRoomMessageId(this.store,copy.message.roomId,copy.message.id)):copies.map(copy=>copy.message.id);
      const header=roomInboxBatchHeader(roomHeader(this.store,anchor!.message,anchor!.delivery,headerOptions.inlineReceipt?token:undefined,headerOptions),ids);
      const body=copies.map((copy,index)=>(index?roomHeader(this.store,copy.message,copy.delivery,undefined,headerOptions)+'\n':'')+copy.body+
        (copy.message.attachments.length?'\n'+roomImagesLine(copy.message.attachments.map(image=>image.ref)):'')).join('\n\n');
      return{header,body};
    };
    const initialClaude=anchor?renderClaudeBatch({shortIds:false,omitReplyHint:false,inlineReceipt:true}):undefined;
    let claims:Attempt[]=[],prepared:RuntimeNotice[]=[];
    let selfPermission:PermissionClass='unknown';
    const wire:DeliveryMessage=anchor?{...this.message(anchor.message.id,membershipId),body:initialClaude!.body,
      roomHeader:initialClaude!.header}:
      {...this.noticeMessage(route,signal!),roomSystem:true};

    const transcript=endpoint.nativeSession?.transcriptPath,configHome=endpoint.configHome,sessionId=peer.sessionId!;
    const hasOutstanding=()=>this.store.rooms.unsettledSince(membershipId)!==undefined||!!this.ports.pendingNoticeReceipts?.(roomId,peer.id)?.size;
    const floor=transcript&&configHome&&!hasOutstanding()?await captureClaudeReceiptFloor(transcript,configHome,sessionId):undefined;
    if(!guard())return;
    wire.beforeSubmit=async deadline=>{
      if(!guard()||deadline!==undefined&&performance.now()>=deadline)return false;
      let selfBody:string|undefined;
      if(!anchor){
        const fresh=claudeNoticeAdmission(this.store,peer);
        if(self){
          if(!fresh.permission)return false;
          selfBody=selfText();
          if(!selfBody)return false;
          selfPermission=fresh.permission;
        }else if(!fresh.unattested)return false;
      }else if(!this.hasPendingWork(peer.id)&&!claudeNoticeAdmission(this.store,peer).unattested){

        return false;
      }

      const accepted=this.store.transaction(()=>{
        const binding=this.store.bindings.current(peer.id),start=floor&&binding?.active&&!binding.transitioning&&
          binding.sessionId===sessionId&&binding.epoch===endpoint.bindingEpoch&&!hasOutstanding()?claudeReceiptScope(route,binding):undefined;
        const offered=anchor?signals.slice(0,2):self?[signal!]:[signal!,...signals.filter(value=>value.id!==signal!.id)].slice(0,2);
        const prepared=this.prepareNotices(route,offered.map(value=>value.id),this.store.peer(peer.id).state==='ready',
          self?notice=>notice.id===self.id&&(self.self==='terminal'?terminalWake(notice):isRoomReplyOwed(notice)):undefined);
        if(!anchor&&prepared[0]?.id!==token.anchor||!this.hasPendingWork(peer.id)&&!prepared.some(notice=>notice.wake)){
          this.settleNotices(route,prepared,'pending');return;
        }
        const claims=this.claimBatch(route,copies,token,'claude',prepared.map(value=>value.id));
        if(start&&floor)this.store.setSetting(claudeFloorKey(peer.id),{scope:start,floor} satisfies SavedClaudeReceiptFloor);
        return{claims,prepared};
      });
      if(!accepted)return false;
      prepared=accepted.prepared;claims=accepted.claims;
      const livePeer=this.store.peer(peer.id),liveEndpoint=this.store.endpoint(peer.id);
      const currentMod=liveEndpoint?.modRevision===MOD_REVISION;

      wire.nativeUuid=currentMod?token.id:undefined;
      if(anchor){
        const rendered=renderClaudeBatch({shortIds:currentMod,omitReplyHint:this.ports.rulesAdopted?.(livePeer)===true,inlineReceipt:!currentMod});
        wire.roomHeader=rendered.header;
        wire.body=[rendered.body,...prepared.map(value=>noticeHeader(value)+'\n'+value.message)].join('\n\n');
      }else{
        const [first,...rest]=prepared;
        wire.roomHeader=noticeHeader(self?{id:self.id}:first!,currentMod?undefined:token);
        wire.body=selfBody??[first!.message,...rest.map(value=>noticeHeader(value)+'\n'+value.message)].join('\n\n');
      }
      return true;
    };
    if(anchor)wire.senderSnapshot=()=>{
      const fresh=this.store.peer(source.id);
      return this.store.cooperationFor(source.id)?.membershipId===anchor.message.senderMembershipId?fresh:{...fresh,permission:'unknown'};
    };
    else wire.senderSnapshot=()=>{
      const fresh=claudeNoticeAdmission(this.store,peer);
      if(!guard()||(self?fresh.permission!==selfPermission:!fresh.unattested))throw closeClaim();
      if(self){
        if(selfText(true)!==wire.body)throw closeClaim();

        const record=assertClaudeSession(endpoint.configHome,peer.sessionId!,{pid:endpoint.pid!,procStart:endpoint.procStart!});
        const address=record.messagingSocketPath;
        if(!address||(process.platform==='win32'?canonicalPipe(address)!==canonicalPipe(endpoint.address):address!==endpoint.address))
          throw new DeliveryError('stale_endpoint','Claude 官方收件地址已改变或无法核验，未提交房间提醒。');
      }
      return{...source,permission:selfPermission};
    };
    try{
      const result=await this.claude.deliver(peer,endpoint,wire,source);
      if(result.state!=='expired'&&this.store.setting<{code:string}>('roomDeliveryStatus:'+peer.id)?.code==='reply_socket_conflict')
        this.store.setSetting('roomDeliveryStatus:'+peer.id,null);
      this.settle(route,claims,result.state==='expired'?'accepted':result.state,result.evidence);
      this.settleNotices(route,prepared,result.state==='expired'?'pending':
        result.state==='contextObserved'?'submitted':'unknown');
    }catch(error){
      const knownUnsent=(error instanceof DeliveryError||error instanceof StorageBusyError)&&error.uncertain===false;
      this.settle(route,claims,knownUnsent?'accepted':'unknown',undefined,redactDiagnosticText(describeError(error)));
      this.settleNotices(route,prepared,knownUnsent?'pending':'unknown',redactDiagnosticText(describeError(error)));

      if(!replanned&&claimRefused(error)&&!claims.length&&!prepared.length&&guard())
        return this.deliver(this.store.peer(peer.id),wakes,true);

      if(error instanceof DeliveryError&&error.code==='reply_socket_conflict'&&knownUnsent&&guard()){
        this.failed(peer,error,{membershipId,epoch:endpoint.epoch,messageIds:copies.map(copy=>copy.message.id)});
        return;
      }
      throw error;
    }
  }

  private batch(deliveries:readonly RoomDelivery[],oneSender=false):BatchCopy[]{
    const copies:BatchCopy[]=[];let bytes=0;
    for(const delivery of deliveries){
      if(copies.length===16)break;
      const message=this.store.rooms.message(delivery.messageId);
      if(!message)continue;
      if(oneSender&&copies.length&&copies[0]!.message.senderMembershipId!==message.senderMembershipId)break;
      const body=this.ports.body(message),size=Buffer.byteLength(body);
      if(copies.length&&bytes+size>196608)break;
      copies.push({message,delivery,body});bytes+=size;
    }
    return copies;
  }

  private message(id:string,membershipId:string):Message{
    const message=this.store.rooms.message(id),copy=this.store.rooms.delivery({messageId:id,membershipId});
    if(!message||!copy)throw new BridgeError('message_missing','房间收件记录已过期。');
    return{id:message.id,pairId:message.roomId,from:message.senderId,to:copy.peerId,body:message.body,inReplyTo:message.inReplyTo,
      replySource:message.replySource,replyExpected:copy.replyRequired,via:message.via,callId:message.callId,state:copy.state,
      createdAt:message.createdAt,updatedAt:copy.updatedAt,evidence:copy.evidence,error:copy.error,attempts:copy.attempts};
  }

  private noticeMessage(route:Route,notice:Pick<RuntimeNotice,'id'|'source'>):DeliveryMessage{
    const now=Date.now(),id=route.peer.id;
    return{id:notice.id,pairId:route.roomId,from:id,to:id,body:'',inReplyTo:null,via:null,callId:notice.id,
      state:'accepted',createdAt:now,updatedAt:now,evidence:null,error:null,attempts:0,notice:true,noticeSource:notice.source};
  }

  private prepareNotices(route:Route,ids:readonly string[],readyBoundary:boolean,visible?:(notice:RuntimeNotice)=>boolean):RuntimeNotice[]{
    return this.store.transaction(()=>ids.flatMap(id=>{
      const notice=this.ports.prepareNotice?.(route.peer,id,readyBoundary,visible);
      return notice?[notice]:[];
    }));
  }

  private settleNotices(route:Route,notices:readonly RuntimeNotice[],state:'pending'|'unknown'|'submitted',error?:string):void{
    if(this.current(route,false))this.store.transaction(()=>{for(const notice of notices)this.ports.noticeOutcome?.(route.peer,notice.id,state,error);});
  }

  private packet(roomId:string,copies:readonly BatchCopy[],token?:RoomReceiptToken,notices:readonly RuntimeNotice[]=[]):RoomReceiveResult{
    return{room_id:roomId,status:'received',...(token?{room_receipt:token}:{}),
      ...(notices.length?{notices:notices.map(notice=>({notice_id:notice.id,message:notice.message,source:notice.source}))}:{}),
      messages:copies.map(copy=>receivedRoomMessage(this.store,copy.message,copy.delivery,copy.body,{shortMessageId:false,shortRefs:true}))};
  }

  private claimBatch(route:Route,copies:readonly BatchCopy[],token:RoomReceiptToken,transport:BatchReceipt['transport'],notices:readonly string[]=[],hook?:CodexHookBatch):Attempt[]{
    return claimRoomBatch(this.store,{membershipId:route.membershipId,sessionId:route.peer.sessionId!,epoch:route.endpoint.epoch,transport,bindingEpoch:route.endpoint.bindingEpoch,
      ...(route.pickup&&transport==='claude'?{claudePickup:true}:{})},
      copies.map(copy=>copy.delivery),token,notices,()=>this.current(route),hook);
  }

  private saveBatch(route:Route,token:RoomReceiptToken,transport:BatchReceipt['transport'],claims:readonly Attempt[],notices:readonly string[]=[]):void{
    saveRoomBatch(this.store,{membershipId:route.membershipId,sessionId:route.peer.sessionId!,epoch:route.endpoint.epoch,transport,bindingEpoch:route.endpoint.bindingEpoch},token,claims,notices);
  }

  private settle(route:Route,claims:readonly Attempt[],state:Message['state'],evidence?:string,error?:string):void{
    this.store.transaction(()=>{for(const {id,claim} of claims)
      this.store.rooms.transition({messageId:id,membershipId:route.membershipId},state,{expected:claim,evidence,error});});
  }


  codexHookOriginals(peer:Peer,boundary:CodexHookBoundary,budget:number,current:()=>boolean,inlineEligible=false):string|undefined{
    const route=this.route(peer,true);
    if(peer.host!=='codex'||!route||this.draining||!current())return;
    const {roomId,membershipId}=route,sessionId=route.peer.sessionId!,key='roomBatchHookBoundary:'+peer.id;
    const previous=this.store.setting<CodexHookBoundaries>(key);
    const tools=previous?.sessionId===sessionId&&previous.turnId===boundary.turnId?previous.tools:[];

    const minimum=JSON.stringify({message_id:'',from:'',to:[],message:''}).length;
    const page=this.store.rooms.pendingGroupProjection(peer.id,membershipId,inlineEligible?Math.floor(Math.max(0,budget)/minimum)+5:5,'operator-first');
    const pointer=(taken:number,available:number)=>codexRoomHookPointer(this.store,roomId,page,taken,available,route.endpoint);
    const pickup=roomWakeNotice(route.endpoint);
    const notice=()=>this.ports.notices?.(route.peer,route.endpoint).some(value=>!value.readyOnly)&&Buffer.byteLength(pickup)<=budget?
      pickup:undefined;
    if(!inlineEligible||tools.includes(boundary.toolUseId))return pointer(0,budget)??(!page.total?notice():undefined);
    const selected:BatchCopy[]=[];
    const anchor=page.items[0]?.message.id,token=anchor?{id:randomUUID(),anchor}:undefined;
    let frame:string|undefined,output=pointer(0,budget)??(!page.total?notice():undefined);
    for(const item of page.items){
      const message=this.store.rooms.message(item.message.id);

      if(!message||message.attachments.length||!token)break;
      const next={message,delivery:item.delivery,body:this.ports.body(message)};
      const candidate=codexRoomHookFrame(this.packet(roomId,[...selected,next],token));
      const bytes=Buffer.byteLength(candidate);
      if(bytes>budget)break;
      const tail=pointer(selected.length+1,budget-bytes-2);
      if(page.total>selected.length+1&&!tail)break;
      selected.push(next);
      frame=candidate;
      output=tail?candidate+'\n\n'+tail:candidate;
    }
    return this.store.transaction(()=>{
      if(!this.current(route)||!current())return;
      this.store.setSetting(key,{sessionId,turnId:boundary.turnId,tools:[...tools,boundary.toolUseId]} satisfies CodexHookBoundaries);
      if(frame&&token){
        const claims=this.claimBatch(route,selected,token,'codex',[],{...boundary,fingerprint:codexRoomHookFingerprint(frame)});
        this.settle(route,claims,'unknown','PostToolUse 已可能返回原文，等待同轮原生采样。');
      }
      return output;
    });
  }


  reconcile(peer:Peer):Promise<boolean>{
    if(this.stopped||!peer.sessionId||!['codex','agy','claude'].includes(peer.host))return Promise.resolve(false);
    const pending=this.receiptReads.get(peer.id);if(pending)return pending;
    const read=peer.host==='agy'?()=>this.reconcileAgyMember(peer):
      peer.host==='claude'?()=>this.reconcileClaudeMember(peer):()=>this.reconcileCodexMember(peer);
    const work=Promise.resolve().then(read).catch(error=>{this.store.faults.failed('room_receipts:'+peer.id,error);return false;})
      .finally(()=>this.receiptReads.delete(peer.id));
    this.receiptReads.set(peer.id,work);
    return work;
  }

  reconcileCodex(peer:Peer):Promise<boolean>{
    return peer.host==='codex'?this.reconcile(peer):Promise.resolve(false);
  }

  claudePickupReceipt(peer:Peer,endpoint:Endpoint,membershipId:string,token:RoomReceiptToken):boolean{
    const batch=readVerifiedRoomBatch(this.store,{membershipId,sessionId:peer.sessionId!,epoch:endpoint.epoch,transport:'claude'},token);
    return batch?.claudePickup===true&&batch.bindingEpoch===endpoint.bindingEpoch;
  }

  private async reconcileClaudeMember(peer:Peer):Promise<boolean>{
    const route=this.route(peer,undefined,false),binding=this.store.bindings.current(peer.id);
    const endpoint=route?.endpoint,transcript=endpoint?.nativeSession?.transcriptPath,configHome=endpoint?.configHome;
    if(!route||endpoint?.mode!=='claude-inbox'||!endpoint.active||endpoint.pendingContext||!transcript||!configHome||
      !binding?.active||binding.transitioning||binding.epoch!==endpoint.bindingEpoch||binding.sessionId!==peer.sessionId){
      this.claudeCursors.delete(peer.id);return true;
    }
    const {roomId,membershipId}=route,sessionId=route.peer.sessionId!;
    const notices=this.ports.pendingNoticeReceipts?.(roomId,peer.id);
    const scope=claudeReceiptScope(route,binding),key=claudeFloorKey(peer.id);
    let slot=this.claudeCursors.get(peer.id);
    if(slot?.scope!==scope){this.claudeCursors.delete(peer.id);slot=undefined;}
    if(!slot?.proofs.length&&this.store.rooms.unsettledSince(membershipId)===undefined&&!notices?.size){

      this.claudeCursors.delete(peer.id);return true;
    }
    if(!slot){slot={scope,cursor:claudeReceiptCursor(),proofs:[]};this.claudeCursors.set(peer.id,slot);}
    const current=()=>{
      const active=this.store.endpoint(peer.id),link=this.store.bindings.current(peer.id);
      return this.current(route,false)&&active?.active&&!active.pendingContext&&active.nativeSession?.transcriptPath===transcript&&
        active.configHome===configHome&&link?.active&&!link.transitioning&&link.key===binding.key&&link.epoch===binding.epoch;
    };
    const target={membershipId,sessionId,epoch:endpoint.epoch,transport:'claude' as const};
    const verified=(frame:ClaudeReceiptFrame,pendingNotices:typeof notices)=>{
      const token=resolveRoomReceiptByToken(this.store,frame.token,membershipId);
      if(!token)return;
      const batch=readVerifiedRoomBatch(this.store,target,token);
      if(!batch||batch.bindingEpoch!==binding.epoch)return;
      if(!batch.claims.length)return frame.ids.length===1&&frame.ids[0]===token.anchor&&batch.notices?.[0]===token.anchor&&
        pendingNotices?.has(token.anchor)?token:undefined;
      if(!matchesOrderedIds(batch.claims,frame.ids))return;
      let unsettled=false;
      for(const {id,claim} of batch.claims){
        const copy=this.store.rooms.delivery({messageId:id,membershipId});
        if(!copy||copy.eligibility!=='ready'||copy.attempts!==claim.attempts||copy.epoch!==claim.epoch||
          !['sending','unknown','held','runtimeQueued','responded','contextObserved'].includes(copy.state))return;
        if(['sending','unknown','held','runtimeQueued'].includes(copy.state))unsettled=true;
      }
      if(unsettled||batch.notices?.some(id=>pendingNotices?.has(id)))return token;
    };

    const saved=this.store.setting<SavedClaudeReceiptFloor>(key);
    const floor=saved?.scope===scope?saved.floor:undefined;
    if(!slot.proofs.length)slot.proofs=await readClaudeRoomEvidence(slot.cursor,transcript,configHome,sessionId,frame=>!!verified(frame,notices),floor);
    if(!current()){this.claudeCursors.delete(peer.id);return false;}
    const freshNotices=slot.proofs.length?this.ports.pendingNoticeReceipts?.(roomId,peer.id):undefined;
    while(slot.proofs.length){
      const hit=slot.proofs[0]!;
      const token=verified(hit,freshNotices);
      if(token)this.observed(route.peer,{messageId:token.anchor,roomReceipt:token,itemId:hit.itemId},
        {sessionId,epoch:endpoint.epoch,nativeAppend:true,wholeBatch:true,strictBatch:true,messageIds:hit.ids});
      slot.proofs.shift();
    }
    const next=slot.cursor.floor,latest=this.store.setting<SavedClaudeReceiptFloor>(key);

    if(next&&JSON.stringify(next)!==JSON.stringify(floor)&&JSON.stringify(saved)===JSON.stringify(latest))
      this.store.setSetting(key,{scope,floor:next} satisfies SavedClaudeReceiptFloor);
    if(slot.cursor.recovery!==undefined||slot.cursor.offset<slot.cursor.size){

      setImmediate(()=>{if(this.claudeCursors.get(peer.id)===slot)void this.reconcile(peer);});
    }
    this.store.faults.recovered('room_receipts:'+peer.id);
    return true;
  }

  private pendingCodexReceipts({roomId,membershipId,peer}:Route){

    if(this.ports.prepareNotice&&!this.ports.pendingNoticeReceipts)return;
    const pending=new Map<string,RoomDelivery|undefined>();
    for(const copy of this.store.rooms.unsettledDeliveries(membershipId))pending.set(copy.messageId,copy);
    for(const id of this.ports.pendingNoticeReceipts?.(roomId,peer.id).keys()??[])pending.set(id,undefined);
    return pending;
  }

  private onlyCodexHooks(route:Route):boolean{
    const pending=this.pendingCodexReceipts(route);
    if(!pending?.size)return false;


    for(const [anchor,delivery] of pending){
      if(delivery?.state!=='unknown')return false;
      const batch=this.store.setting<Record<string,BatchReceipt>>(batchKey(anchor))?.[route.membershipId];
      if(!batch?.hook||batch.hook.observed||batch.transport!=='codex'||batch.sessionId!==route.peer.sessionId||batch.claims[0]?.id!==anchor)continue;
      for(const {id,claim} of batch.claims){
        const copy=pending.get(id);
        if(copy?.state==='unknown'&&sameAttempt(copy,claim))pending.delete(id);
      }
    }
    return pending.size===0;
  }

  private async reconcileCodexMember(peer:Peer):Promise<boolean>{
    const route=this.route(peer,undefined,false);
    if(!route)return false;
    const originalSince=this.store.rooms.unsettledSince(route.membershipId);
    let since=originalSince;
    const notices=this.ports.pendingNoticeReceipts?.(route.roomId,peer.id);

    if(notices?.size){
      const joined=this.store.rooms.membership(route.roomId,peer.id)!.joinedAt;
      for(const at of notices.values())since=Math.min(since??Infinity,Math.max(at??joined,joined));
    }
    if(since===undefined)return true;
    const current=()=>this.current(route,false);

    const results=await Promise.allSettled([
      (async()=>{
        if((route.endpoint.mode!=='app-server'&&!route.endpoint.daemon)||this.onlyCodexHooks(route))return;
        const transport=this.ports.codexTransport(route.endpoint);
        if(!transport.reconcile)return;
        const receipts=await transport.reconcile(route.peer,route.endpoint,{since});
        if(!receipts.length||!current())return;

        const pending=this.pendingCodexReceipts(route);
        for(const receipt of receipts){
          if(pending?.size===0)break;
          if(!receipt.roomReceipt||(pending&&!pending.has(receipt.messageId)))continue;
          if(this.observed(route.peer,receipt,{sessionId:peer.sessionId!,epoch:route.endpoint.epoch,durable:true}))pending?.delete(receipt.messageId);
        }
      })(),
      originalSince===undefined?undefined:this.readCodexHooks(route,current),
    ]);
    for(const result of results)if(result.status==='rejected')throw result.reason;
    this.store.faults.recovered('room_receipts:'+peer.id);
    return current();
  }

  private rejectedAgyReceipt(slot:AgyReceiptSlot,roomId:string,memberId:string,anchor:string,batch:BatchReceipt,rejection:AgyReceiptRejection):void{
    const {membershipId,reported,cursor}=slot,expectedKind=batch.agyKind??'midturn';
    const seen=reported.get(batch.id);
    if(seen?.has(rejection.reason)||!seen&&reported.size>=MAX_AGY_REJECTED_BATCHES||!['pickup','prompt','midturn'].includes(expectedKind)||
      ![roomId,memberId,batch.id].every(id=>receiptUuid.test(id)))return;

    try{
      const current=this.store.setting<Record<string,BatchReceipt>>(batchKey(anchor))?.[membershipId];
      if(current?.id!==batch.id||current.sessionId!==batch.sessionId||current.transport!=='agy')return;
      const unknown=current.claims.some(({id,claim})=>{
        const copy=this.store.rooms.delivery({messageId:id,membershipId});
        return copy?.eligibility==='ready'&&copy.state==='unknown'&&sameAttempt(copy,claim);
      });
      if(!unknown){
        if(expectedKind!=='pickup'||!current.notices?.length)return;
        const pending=this.ports.pendingNoticeReceipts?.(roomId,memberId);
        if(!current.notices.some(id=>pending?.has(id)&&!current.observedNotices?.includes(id)))return;
      }
      const info={roomId,memberId,batchId:batch.id,expectedKind,reason:rejection.reason,
        ...(batch.agyStep!==undefined&&Number.isSafeInteger(batch.agyStep)&&batch.agyStep>=0?{expectedStep:batch.agyStep}:{}),
        ...(rejection.reason==='session_changed'?{}:{actualKind:rejection.kind,actualStep:rejection.stepIndex,
          transcript:path.basename(cursor.file??'')==='transcript_full.jsonl'?'full':'standard'})};
      this.store.warnAgyReceipt(info);
      reported.set(batch.id,(seen??new Set<string>()).add(rejection.reason));
    }catch{

    }
  }

  private async reconcileAgyMember(peer:Peer):Promise<boolean>{
    const sessionId=peer.sessionId;
    const member=this.store.cooperationFor(peer.id);
    const currentPeer=this.store.getPeer(peer.id);
    if(!sessionId||!currentPeer||currentPeer.host!=='agy'||currentPeer.sessionId!==sessionId||
      member?.kind!=='room'||!member.membershipId||!memberEnabled(this.store,currentPeer))return false;
    const roomId=member.id,membershipId=member.membershipId;
    const stillCurrent=()=>{
      if(this.stopped)return false;
      const fresh=this.store.getPeer(peer.id),coop=this.store.cooperationFor(peer.id);
      return !!fresh&&fresh.host==='agy'&&fresh.sessionId===sessionId&&memberEnabled(this.store,fresh)&&
        coop?.kind==='room'&&coop.id===roomId&&coop.membershipId===membershipId;
    };
    const notices=this.ports.pendingNoticeReceipts?.(roomId,peer.id);
    if(!notices?.size&&this.store.rooms.unsettledSince(membershipId)===undefined){
      this.store.faults.recovered('room_receipts:'+peer.id);
      return true;
    }
    const unsettled=this.store.rooms.unsettledDeliveries(membershipId);
    if(!unsettled.length&&!notices?.size){
      this.store.faults.recovered('room_receipts:'+peer.id);
      return stillCurrent();
    }
    const cutoff=this.store.setting<number>(AGY_PROMPT_BATCH_CUTOFF_KEY);
    const stateKeyFor=(copies:readonly RoomDelivery[],inFlight?:ReadonlySet<string>)=>
      String(cutoff??'')+'#'+[...notices??[]].join('|')+'#'+copies.map(copy=>`${copy.messageId}:${copy.state}:${copy.attempts}:${copy.epoch??''}:${copy.error??''}:${inFlight?.has(copy.messageId)?'1':'0'}`).join('|');
    const quickActiveIds=this.ports.agyActivePromptIds?.(currentPeer.id);
    const prior=this.agyCursors.get(peer.id);
    const cached=prior?.membershipId===membershipId&&prior.sessionId===sessionId?prior:undefined;
    if(cached&&cached.lastStateKey!==undefined){
      const quickKey=stateKeyFor(unsettled,quickActiveIds);
      if(cached.lastStateKey===quickKey&&(cached.noCandidates||isAgyTranscriptCursorUnchanged(cached.cursor,cached.missingPaths))){
        this.store.faults.recovered('room_receipts:'+peer.id);
        return stillCurrent();
      }
    }
    const source=this.ports.agyTranscript?.(currentPeer,membershipId);
    const activePromptIds=this.ports.agyActivePromptIds?quickActiveIds:source?.activePromptIds;
    const stateKey=stateKeyFor(unsettled,activePromptIds);
    if(!source&&(cached?.missingSourceKey===stateKey||!notices?.size&&!unsettled.some(copy=>copy.state==='unknown'))){
      this.store.faults.recovered('room_receipts:'+peer.id);
      return stillCurrent();
    }

    const reconcilable=unsettled.filter(copy=>!(copy.state==='sending'&&activePromptIds?.has(copy.messageId)));
    if(!reconcilable.length&&!notices?.size){
      this.store.faults.recovered('room_receipts:'+peer.id);
      return stillCurrent();
    }
    const unsettledById=new Map(unsettled.map(copy=>[copy.messageId,copy]));
    const reconcilableById=new Map(reconcilable.map(copy=>[copy.messageId,copy]));
    let allBatches:{anchor:string;batch:BatchReceipt}[];
    try{allBatches=this.store.roomBatches<BatchReceipt>(membershipId,'agy',true);}catch(error){
      if(source)throw error;

      this.store.faults.recovered('room_receipts:'+peer.id);
      return stillCurrent();
    }
    const slot:AgyReceiptSlot=cached??{membershipId,sessionId,cursor:createTranscriptCursor(),reported:new Map()};
    if(!cached)this.agyCursors.set(peer.id,slot);
    if(slot.reported.size){
      const remaining=new Set(allBatches.map(({batch})=>batch.id));
      for(const id of slot.reported.keys())if(!remaining.has(id))slot.reported.delete(id);
    }
    const coveredByAnyBatch=new Set<string>();
    const retainBatchIds=new Set<string>();
    const candidateBatches:{anchor:string;batch:BatchReceipt}[]=[];
    for(const entry of allBatches){
      for(const {id} of entry.batch.claims)coveredByAnyBatch.add(id);
      const pendingNotice=entry.batch.agyKind==='pickup'&&entry.batch.notices?.some(id=>notices?.has(id));
      const matchesUnsettled=pendingNotice||entry.batch.claims.some(({id,claim})=>{
        const copy=unsettledById.get(id);
        return !!copy&&copy.attempts===claim.attempts&&copy.epoch===claim.epoch;
      });
      if(!matchesUnsettled)continue;
      if(entry.batch.sessionId!==sessionId){
        this.rejectedAgyReceipt(slot,roomId,peer.id,entry.anchor,entry.batch,{reason:'session_changed'});
        continue;
      }

      retainBatchIds.add(entry.batch.id);
      const matchesReconcilable=pendingNotice||entry.batch.claims.some(({id,claim})=>{
        const copy=reconcilableById.get(id);
        return !!copy&&copy.attempts===claim.attempts&&copy.epoch===claim.epoch;
      });
      if(matchesReconcilable)candidateBatches.push(entry);
    }
    slot.missingSourceKey=source?undefined:stateKey;
    if(!source){
      this.store.faults.recovered('room_receipts:'+peer.id);
      return stillCurrent();
    }
    const {cursor}=slot;
    cursor.rejections??=new Map();
    for(const id of cursor.rejections.keys())if(!retainBatchIds.has(id))cursor.rejections.delete(id);
    const legacyCandidates:{copy:RoomDelivery;message:RoomMessage}[]=[];
    if(cutoff!==undefined){
      for(const copy of reconcilable){
        if(copy.state!=='unknown'||copy.attempts<1||copy.error==='agy_midturn_unconfirmed'||coveredByAnyBatch.has(copy.messageId))continue;
        const message=this.store.rooms.message(copy.messageId);
        if(!message||message.roomId!==roomId||message.createdAt>=cutoff)continue;
        legacyCandidates.push({copy,message});
      }
    }
    if(!candidateBatches.length&&!legacyCandidates.length){
      slot.lastStateKey=stateKey;
      slot.noCandidates=true;
      slot.missingPaths=undefined;
      this.store.faults.recovered('room_receipts:'+peer.id);
      return stillCurrent();
    }
    slot.noCandidates=false;
    cursor.retainBatchIds=retainBatchIds;
    cursor.pickupSteps=new Map(candidateBatches.flatMap(({batch})=>batch.agyKind==='pickup'&&batch.agyStep!==undefined?
      [[batch.id,{step:batch.agyStep,messages:batch.claims.map(item=>item.id),notices:batch.notices}] as const]:[]));
    if(legacyCandidates.length){
      const byFull=new Set(legacyCandidates.map(item=>item.message.id));
      cursor.legacyFilter={
        roomId,
        matchesId:(ref:string)=>{
          const resolved=resolveRoomMessageId(this.store,roomId,ref);
          if(resolved.status!=='ok')return;
          return byFull.has(resolved.message.id)?resolved.message.id:undefined;
        },
      };
    }else{
      cursor.legacyFilter=undefined;
    }
    await scanAgyTranscriptBatchesAsync(source.file,sessionId,cursor,source.root);
    if(!stillCurrent())return false;
    const freshPeer=this.store.peer(peer.id);
    const freshActivePromptIds=this.ports.agyActivePromptIds
      ?this.ports.agyActivePromptIds(freshPeer.id)
      :this.ports.agyTranscript?.(freshPeer,membershipId)?.activePromptIds;
    const observedNotifications:{message:RoomMessage;delivery:RoomDelivery}[]=[];
    for(const {anchor,batch} of candidateBatches){
      const hit=cursor.batches.get(batch.id);
      const expectedKind=batch.agyKind??'midturn';
      if(!hit){
        const rejection=cursor.rejections.get(batch.id);
        if(rejection){
          this.rejectedAgyReceipt(slot,roomId,peer.id,anchor,batch,rejection);
          if(slot.reported.get(batch.id)?.has(rejection.reason))cursor.rejections.delete(batch.id);
        }
        continue;
      }
      const kind=hit.kind??'midturn',stepIndex=hit.stepIndex;
      if(kind!==expectedKind||batch.agyStep!==undefined&&(expectedKind==='pickup'?stepIndex!==batch.agyStep:stepIndex<batch.agyStep)){
        this.rejectedAgyReceipt(slot,roomId,peer.id,anchor,batch,{kind,stepIndex,reason:kind!==expectedKind?'kind_mismatch':'step_mismatch'});
        continue;
      }
      if(expectedKind==='prompt'&&freshActivePromptIds?.size&&batch.claims.some(({id})=>{
        if(!freshActivePromptIds.has(id))return false;
        return this.store.rooms.delivery({messageId:id,membershipId})?.state==='sending';
      }))continue;
      const beforeStates=new Map(batch.claims.map(({id})=>[id,this.store.rooms.delivery({messageId:id,membershipId})?.state]));
      const proved=this.observed(freshPeer,{messageId:anchor,roomReceipt:{id:batch.id,anchor},itemId:'step:'+hit.stepIndex,turnId:'step:'+hit.stepIndex},
        {sessionId,durable:true,strictBatch:true,wholeBatch:true,messageIds:hit.shortIds,agyKind:expectedKind});
      if(proved){
        let allObserved=true;
        for(const {id} of batch.claims){
          const after=this.store.rooms.delivery({messageId:id,membershipId});
          if(after?.state!=='contextObserved')allObserved=false;
          if(beforeStates.get(id)==='contextObserved')continue;
          const message=after?.state==='contextObserved'?this.store.rooms.message(id):undefined;
          if(after&&message)observedNotifications.push({message,delivery:after});
        }
        if(allObserved)cursor.batches.delete(batch.id);
      }else if(batch.claims.length&&!matchesOrderedIds(batch.claims,hit.shortIds)){
        this.rejectedAgyReceipt(slot,roomId,peer.id,anchor,batch,{kind,stepIndex,reason:'ordered_ids'});
      }
    }
    if(legacyCandidates.length&&cursor.legacyMessages?.size){
      for(const {copy,message} of legacyCandidates){
        const hits=cursor.legacyMessages.get(copy.messageId);
        if(!hits?.length)continue;
        const sender=this.store.getPeer(message.senderId);
        if(!sender)continue;
        const expectedFrom=roomMemberName(sender),expectedBody=this.ports.body(message);
        const matched=hits.find(hit=>hit.roomId===roomId&&hit.from===expectedFrom&&hit.message===expectedBody);
        if(!matched)continue;
        const saved=this.store.transaction(()=>{
          if(!stillCurrent())return;
          const latest=this.store.rooms.delivery({messageId:copy.messageId,membershipId});
          if(latest?.state!=='unknown'||latest.attempts!==copy.attempts||latest.epoch!==copy.epoch||latest.error==='agy_midturn_unconfirmed')return;
          return this.store.rooms.transition({messageId:copy.messageId,membershipId},'contextObserved',{
            expected:{attempts:copy.attempts,epoch:copy.epoch},
            evidence:'AGY legacy USER_INPUT transcript verified at step '+matched.stepIndex,
          });
        });
        if(saved){
          observedNotifications.push({message,delivery:saved});
          cursor.legacyMessages.delete(copy.messageId);
        }
      }
    }
    for(const {message,delivery} of observedNotifications){
      this.ports.agyDeliveryObserved?.(roomId,message,delivery);
    }
    for(const batchId of [...cursor.batches.keys()]){
      if(!retainBatchIds.has(batchId))cursor.batches.delete(batchId);
    }
    const afterUnsettled=this.store.rooms.unsettledDeliveries(membershipId);
    slot.lastStateKey=stateKeyFor(afterUnsettled,freshActivePromptIds);
    slot.missingPaths=cursor.file?undefined:[
      path.join(path.dirname(source.file),'transcript_full.jsonl'),
      source.file,
    ];
    this.store.faults.recovered('room_receipts:'+peer.id);
    return stillCurrent();
  }


  reconcileCodexHooks(peer:Peer):void{
    void this.reconcileCodex(peer);
  }

  private async readCodexHooks({peer,membershipId}:Route,current:()=>boolean):Promise<void>{
    const sessionId=peer.sessionId;

    const source=this.ports.codexTranscript?.(peer);
    if(!source||!sessionId||!current())return;
    const evidence=await catchUpCodexTurnEvidence(source,sessionId,current);
    if(!evidence.caughtUp||!evidence.roomHooks?.length||!current())return;
    const pending=new Set(this.store.rooms.unsettledDeliveries(membershipId).map(copy=>copy.messageId));
    for(const frame of evidence.roomHooks)if(frame.messageIds.some(id=>pending.has(id)))
      this.observed(peer,{messageId:frame.token.anchor,roomReceipt:frame.token,turnId:frame.turnId,itemId:frame.itemId},
        {sessionId,durable:true,wholeBatch:true,messageIds:frame.messageIds,hookFrame:frame});
  }


  observedCurrentCodexHooks(peer:Peer,endpoint:Endpoint,turnId:string,frames:readonly SampledRoomHookFrame[]):void{
    for(const frame of frames)if(frame.turnId===turnId)this.observed(peer,
      {messageId:frame.token.anchor,roomReceipt:frame.token,turnId,itemId:frame.itemId},
      {sessionId:peer.sessionId!,epoch:endpoint.epoch,durable:true,currentTask:true,wholeBatch:true,messageIds:frame.messageIds,hookFrame:frame});
  }


  async verifyCodexHooks(peer:Peer,file:string|undefined,guard:()=>void,confirmTailTurn?:ConfirmCodexTailTurn):Promise<Set<string>>{
    const member=this.store.cooperationFor(peer.id),sessionId=peer.sessionId;
    const verified=new Set<string>();
    if(member?.kind!=='room'||!member.membershipId||!sessionId)return verified;
    const membershipId=member.membershipId;
    const unknown=({id,claim}:Attempt)=>{
      const copy=this.store.rooms.delivery({messageId:id,membershipId});
      return copy?.state==='unknown'&&copy.attempts===claim.attempts&&copy.epoch===claim.epoch&&!this.store.rooms.isRetiredUnknown(copy,sessionId);
    };
    const batches=this.store.codexRoomBatches<BatchReceipt>(membershipId,true).filter(batch=>
      batch.sessionId===sessionId&&batch.transport==='codex'&&batch.hook&&!batch.hook.observed&&batch.claims.some(unknown));
    if(!batches.length)return verified;
    const tokens=new Map(batches.map(batch=>[batch.id,batch.hook!.turnId]));
    const unverified=()=>new RuntimeRecoveryHold('history_read_unverified','旧 hook 原文的完整持久证据尚未核验，原进程和未知消息已保留，不会重发。');
    if(tokens.size!==batches.length||[...tokens.values()].some(turnId=>!turnId))throw unverified();
    const current=()=>{guard();return !this.stopped&&this.store.getPeer(peer.id)?.sessionId===sessionId&&this.store.membershipMatches(peer.id,member);};
    while(current()){
      const evidence=await readCodexRoomHookEvidence(file,sessionId,tokens,current);
      if(!current())break;
      if(evidence.status!=='supported'||!evidence.snapshotComplete&&!evidence.bytesRead)throw unverified();
      if(evidence.snapshotComplete){
        const covered=new Set(evidence.covered),historical=new Set(evidence.historical);
        for(const frame of evidence.roomHooks)if(covered.has(frame.token.id)){
          this.observed(peer,{messageId:frame.token.anchor,roomReceipt:frame.token,turnId:frame.turnId,itemId:frame.itemId},
            {sessionId,durable:true,wholeBatch:true,messageIds:frame.messageIds,hookFrame:frame});
        }
        const tail=evidence.tailGap,closedBeforeGap=new Set(tail?.closed),tailClaims:string[]=[];
        for(const batch of batches)for(const claim of batch.claims)if(unknown(claim)){

          if(covered.has(batch.id)||historical.has(batch.id))verified.add(claim.id);
          else if(closedBeforeGap.has(batch.id))tailClaims.push(claim.id);
          else throw unverified();
        }
        if(tailClaims.length){
          if(!tail||!confirmTailTurn)throw unverified();
          await confirmTailTurn(sessionId,tail.terminal);
          if(!current())break;
          for(const id of tailClaims)verified.add(id);
        }
        return verified;
      }
      await yieldToIo();
    }
    throw new BridgeError('session_changed','核验旧 hook 期间原会话或成员资格已改变，未执行重启。');
  }

  otherCodexContextClaims(peer:Peer):Set<string>{
    const member=this.store.cooperationFor(peer.id),ids=new Set<string>();
    if(member?.kind!=='room'||!member.membershipId)return ids;
    for(const batch of this.store.codexRoomBatches<BatchReceipt>(member.membershipId,true)){
      if(batch.sessionId===peer.sessionId)continue;
      for(const {id,claim} of batch.claims){
        const copy=this.store.rooms.delivery({messageId:id,membershipId:member.membershipId});
        if(copy?.state==='unknown'&&copy.attempts===claim.attempts&&copy.epoch===claim.epoch)ids.add(id);
      }
    }
    return ids;
  }

  received(actor:Actor,peer:Peer){
    const member=this.store.cooperationFor(peer.id);
    if(member?.kind!=='room')throw new BridgeError('unpaired','当前窗口未加入可读取的房间。');
    if(actor.via||actor.sessionId!==peer.sessionId||actor.binding?.epoch!==this.store.bindings.current(peer.id)?.epoch)
      throw new BridgeError('stale_context','当前房间取件须使用同一根会话的原生窗口。');
    const step=peer.host==='agy'?agyPickupStep(actor.callId):undefined;
    if(peer.host==='agy'&&step===undefined){
      if(actor.binding)return{messages:[],status:'held',room_id:member.id};

      const queued=this.store.rooms.pendingGroupActivity(peer.id,{includePaused:true});
      const preview=queued.slice(0,20).map(({message})=>{
        return{message_id:message.id,sender_member_id:message.senderId,sender:roomMemberName(this.store.peer(message.senderId)),
          topic_id:message.topicId,intent:message.intent};
      });
      return{room_id:member.id,status:member.paused||['paused','needsHuman'].includes(peer.state)?'paused':'automatic',
        delivery_mode:'next_work_prompt',queued_count:queued.length,preview};
    }
    const route=this.route(peer,true);
    if(!route)return{messages:[],status:'held',room_id:member.id};
    const key=['receive',peer.id,route.membershipId,route.endpoint.epoch,actor.callId].join(':');
    const previous=this.store.setting<RoomReceiveResult>(key);
    if(previous)return previous;
    const pickup=()=>this.store.transaction(()=>{
      const copies=this.batch(this.store.rooms.pendingGroup(peer.id));
      const offered=this.ports.notices?.(peer,route.endpoint).filter(notice=>!notice.readyOnly).slice(0,1)??[];
      const notices=this.prepareNotices(route,offered.map(notice=>notice.id),false),anchor=copies[0]?.message.id??notices[0]?.id;
      const token=anchor?{id:randomUUID(),anchor}:undefined,packet=this.packet(route.roomId,copies,token,notices);
      if(token&&step!==undefined){
        const claims=claimRoomBatch(this.store,{membershipId:route.membershipId,sessionId:actor.sessionId,epoch:route.endpoint.epoch,
          bindingEpoch:route.endpoint.bindingEpoch,transport:'agy',agyKind:'pickup',agyStep:step},
          copies.map(copy=>copy.delivery),token,notices.map(notice=>notice.id),()=>this.current(route));
        if(route.endpoint.mode==='agy-acp'&&claims.length){
          if(!this.ports.agyAcpPickup)throw closeClaim();
          this.ports.agyAcpPickup(peer,token,step,claims,notices.map(notice=>notice.id));
        }else this.settle(route,claims,'unknown','AGY 工具输出等待会话记录核验。');
        this.settleNotices(route,notices,'unknown');
      }else if(token)this.claimBatch(route,copies,token,peer.host==='claude'?'claude':'codex',notices.map(notice=>notice.id));
      this.store.setSetting(key,packet);
      return packet;
    });
    try{return pickup();}
    catch(error){
      if(!claimRefused(error))throw error;
      if(this.current(route)){
        try{return pickup();}
        catch(second){if(!claimRefused(second))throw second;error=second;}
      }
      throw Object.assign(error as DeliveryError,{operation:'room.pickup',phase:'enqueue'});
    }
  }

  observed(peer:Peer,receipt:NativeRoomReceipt,context:NativeRoomContext):boolean{
    const current=this.store.getPeer(peer.id),membership=this.store.cooperationFor(peer.id),token=receipt.roomReceipt,stage=context.stage;
    const append=peer.host==='claude'&&context.nativeAppend&&!context.durable;
    if(!token||(stage?context.durable:!receipt.itemId||!receipt.turnId&&!append)||!current||current.sessionId!==context.sessionId||!memberEnabled(this.store,current)||
      membership?.kind!=='room'||!membership.membershipId)return false;
    const key=batchKey(token.anchor),saved=this.store.setting<Record<string,BatchReceipt>>(key),batch=saved?.[membership.membershipId];
    const active=!context.durable||context.currentTask?this.store.endpoint(peer.id):undefined;
    if(!batch||batch.id!==token.id||batch.sessionId!==context.sessionId||batch.transport!==peer.host||
      (!context.durable||context.currentTask)&&(batch.epoch!==context.epoch||active?.epoch!==context.epoch))return false;
    if(peer.host==='codex'&&(!context.durable||context.currentTask)&&batch.bindingEpoch!==active?.bindingEpoch)return false;
    if(peer.host==='agy'&&context.agyKind&&(batch.agyKind??'midturn')!==context.agyKind)return false;
    const state=stage??'contextObserved';
    const ids=context.messageIds,hook=batch.hook,frame=context.hookFrame;

    const sampledHook=!!(hook&&(!hook.observed||context.currentTask)&&frame&&context.durable&&!stage&&receipt.messageId===token.anchor&&
      batch.transport==='codex'&&frame.roomId===membership.id&&frame.carrier===hook.carrier&&
      frame.fingerprint===hook.fingerprint&&receipt.turnId===hook.turnId&&ids?.length===batch.claims.length&&
      batch.claims.every((claim,index)=>claim.id===ids[index]));
    if((hook||frame)&&!sampledHook)return false;
    if(context.strictBatch){
      const exactBatch=batch.claims.length>0
        ?(!!ids&&matchesOrderedIds(batch.claims,ids))
        :(!!ids&&ids.length===1&&ids[0]===token.anchor&&batch.notices?.[0]===token.anchor);
      if(!exactBatch||receipt.messageId!==token.anchor)return false;
    }
    const whole=sampledHook||(context.wholeBatch&&(peer.host==='claude'||peer.host==='agy')&&receipt.messageId===token.anchor&&
      (context.strictBatch||batch.claims.length<=1||!!ids&&matchesOrderedIds(batch.claims,ids)));
    const claims=whole?batch.claims:batch.claims.filter(claim=>claim.id===receipt.messageId),
      notices=whole?batch.notices??[]:(batch.notices??[]).filter(id=>id===receipt.messageId);
    if(!claims.length&&!notices.length)return false;


    if(peer.host==='codex'&&context.durable&&!context.currentTask&&!hook){
      if(!claims.length&&notices.every(id=>batch.observedNotices?.includes(id)))return true;
      if(!notices.length){
        const copy=this.store.rooms.delivery({messageId:receipt.messageId,membershipId:membership.membershipId});
        if(copy?.state==='contextObserved')return copy.eligibility==='ready'&&claims.some(({claim})=>sameAttempt(copy,claim));
      }
    }
    return this.store.transaction(()=>{
      const recordTasks=peer.host==='codex'&&(!context.durable||context.currentTask)||
        peer.host==='agy'&&!!batch.bindingEpoch&&batch.bindingEpoch===this.store.bindings.current(peer.id)?.epoch;
      const receiptIds:string[]|undefined=receipt.turnId&&state==='contextObserved'?[]:undefined;
      const proved=observeBatchClaims(this.store,membership.membershipId!,claims,state,receiptEvidence[state],receiptIds);

      const fresh=state==='contextObserved'?notices.filter(id=>!batch.observedNotices?.includes(id)):[];
      for(const id of fresh)this.ports.noticeOutcome?.(current,id,'submitted');
      if(fresh.length||sampledHook&&proved){
        if(fresh.length)batch.observedNotices=[...batch.observedNotices??[],...fresh];
        if(sampledHook&&proved)hook!.observed=true;
        this.store.setSetting(key,saved);
      }
      if(proved&&state==='contextObserved')this.ports.contextObserved?.(current,receipt.turnId,recordTasks?receiptIds:undefined,receiptIds);
      return proved||notices.length>0;
    });
  }

  nativeReady(peer:Peer,endpoint:Endpoint):void{
    const entry=this.direct.get(peer.id);
    if(entry&&sameEndpoint(entry.route.endpoint,endpoint)&&this.current(entry.route,false)){

      if(entry.delivery.nativeReady(peer,endpoint,directScope(entry.route.roomId,entry.route.membershipId)))this.ports.wake();
    }
  }

  nativeContinued(peer:Peer,endpoint:Endpoint,turnId:string):void{
    const entry=this.direct.get(peer.id);
    if(entry&&sameEndpoint(entry.route.endpoint,endpoint)&&this.current(entry.route,false)){
      this.ports.exposeImages?.(peer,endpoint,turnId,entry.delivery.continued(peer.id,turnId));
    }
  }

  private failed(peer:Peer,error:unknown,conflict?:{membershipId:string;epoch:string;messageIds:string[]}):void{
    const code=error instanceof BridgeError?error.code:'room_delivery_failed';

    if(code==='room_claim_changed'||code==='room_route_changed')return;
    if(localClaudePrerequisite(error)){
      const current=this.store.getPeer(peer.id);
      if(!current||this.ports.launchHeld?.(current))return;
    }
    const key='roomDeliveryStatus:'+peer.id,previous=this.store.setting<{code:string}>(key),
      message=redactDiagnosticText(describeError(error)).slice(0,1200);
    this.store.setSetting(key,{code,message,nextAt:Date.now()+10000,...conflict});
    if(previous?.code!==code)this.store.event('room.delivery.failed',{peerId:peer.id,code,message});
  }

  async stop():Promise<void>{this.stopped=true;await Promise.allSettled([...this.jobs.values(),...this.receiptReads.values()]);}
  handoffReady(waiting?:Set<string>):boolean{
    if(waiting){
      for(const id of this.jobs.keys())waiting.add('room_delivery:'+id);
      for(const id of this.receiptReads.keys())waiting.add('room_receipt:'+id);
    }
    return this.jobs.size===0&&this.receiptReads.size===0;
  }
}
