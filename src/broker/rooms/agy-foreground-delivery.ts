import {randomUUID} from 'node:crypto';
import type {Store} from '../../storage/store.js';
import type {Endpoint} from '../../types.js';
import {createTranscriptCursor,initTranscriptCursorAtEnd,scanAgyTranscriptBatches,type AgyTranscriptCursor} from '../../hosts/agy/hook-bundle.js';
import {memberEnabled} from '../member-control.js';
import type {AgyForegroundContext} from './agy-foreground.js';
import {admitAgyHook,currentAgyTicket,finishAgyStop} from './agy-foreground-turn.js';
import {agyPickupNotice,renderAgyMidturn,selectAgyBatch} from './agy-midturn.js';
import {recordTipOmission} from './completion-tip.js';
import type {RoomInstructions} from './instructions.js';
import {currentMemberEndpoint} from './member-facts.js';
import {claimRoomBatch,type RoomRuntime} from './runtime.js';
import type {RoomServicePorts} from './services.js';
import type {RoomReplyDuties} from './reply-duties.js';

interface Turn {
  sessionId:string;
  epoch:string;
  membershipId:string;
  initialSteps?:number;
  userTurnId?:string;
  invocation:number;
  watermark:number;
  continued?:true;
}
interface HookResult {inject_text?:string;continue_reason?:string}


export class AgyForegroundDelivery {
  private cursors=new Map<string,AgyTranscriptCursor>();

  prune(endpoints:readonly Endpoint[]):void{
    if(!this.cursors.size)return;
    const active=new Set(endpoints.filter(e=>e.active&&e.mode==='agy-foreground').map(e=>e.peerId));
    for(const peerId of this.cursors.keys())if(!active.has(peerId))this.cursors.delete(peerId);
  }

  constructor(private store:Store,private instructions:RoomInstructions,private runtime:RoomRuntime,
    private ports:Pick<RoomServicePorts,'allowed'|'wakeWork'|'body'|'notices'|'syncTip'>,private duties?:RoomReplyDuties){}

  private ruleCursor({peer,input,transcriptRoot}:AgyForegroundContext,rule:{id:string;text:string},initial:boolean){
    let cursor=this.cursors.get(peer.id);
    if(!cursor||cursor.rule?.id!==rule.id){
      cursor=createTranscriptCursor();
      cursor.retainBatchIds=new Set();
      cursor.rule=rule;

      if(initial)initTranscriptCursorAtEnd(input.transcript_path,input.conversation_id,cursor,transcriptRoot);
      this.cursors.set(peer.id,cursor);
    }
    return cursor;
  }

  private evidence(context:AgyForegroundContext):void{
    const {peer,input,transcriptRoot}=context,rule=this.instructions.agyForegroundRules(peer);
    if(!rule){this.cursors.delete(peer.id);return;}
    const cursor=this.ruleCursor(context,rule,false);
    scanAgyTranscriptBatches(input.transcript_path,input.conversation_id,cursor,transcriptRoot);
    if(cursor.rule?.observed){
      this.instructions.confirmAgyForeground(peer,cursor.rule.id);
      this.cursors.delete(peer.id);
    }
  }

  async hookEvent(context:AgyForegroundContext,connected?:()=>boolean):Promise<HookResult>{
    const {input,endpoint,claimDeadline,ticket}=context;
    if(connected?.()===false)return{};
    const available=()=>connected?.()!==false&&performance.now()<claimDeadline&&!this.runtime.deliveryPaused;
    if(input.event!=='SessionStart')await this.runtime.reconcile(context.peer,'foreground');
    const peer=this.store.getPeer(context.peer.id),active=peer&&currentMemberEndpoint(this.store,peer);
    if(!peer||!memberEnabled(this.store,peer)||peer.sessionId!==input.conversation_id||active?.mode!=='agy-foreground'||
      active.epoch!==endpoint.epoch||!currentAgyTicket(this.store,peer,active,ticket))return{};
    const room=this.store.cooperationFor(peer.id);
    context={...context,peer};
    this.evidence(context);
    const finish=()=>{
      if(input.event==='Stop'&&peer.state==='busy'){
        finishAgyStop(this.store,peer.id,input.transcript_path);
        if(input.stop_reason==='NO_TOOL_CALL')this.duties?.ended(peer);
      }
      return{};
    };
    if(!available()||input.event==='PostInvocation')return finish();
    if(input.event==='SessionStart')return this.rules(context,'start');
    const invocation=input.invocation_num,initialSteps=input.initial_num_steps;
    const first=input.event==='PreInvocation'&&invocation===0;
    const userTurnId=first?context.actor.turnId:undefined;
    const boundary='pre:'+(userTurnId??initialSteps??input.started_at);
    if(room?.kind!=='room'||!room.membershipId||room.paused||!this.ports.allowed(peer,endpoint,true))
      return first?this.rules(context,boundary):finish();
    const key='roomBatchHookBoundary:'+peer.id;
    const prior=this.store.setting<Turn>(key);
    const {membershipId}=room,epoch=endpoint.epoch,sessionId=input.conversation_id;
    const turn=prior&&prior.epoch===epoch&&prior.sessionId===sessionId&&prior.membershipId===membershipId?prior:undefined;
    const pending=this.store.rooms.pendingGroupActivity(peer.id);
    if(input.event==='Stop'){
      if(!turn||input.stop_reason!=='NO_TOOL_CALL'||input.continuation_active||turn.continued||
        endpoint.nativeSession?.interactive!==true)return finish();
      const arrived=this.ports.wakeWork(pending).filter(row=>row.delivery.addressed&&row.message.order>turn.watermark);
      if(!arrived.length||!available())return finish();

      const claimed=admitAgyHook(this.store,context,{ticket,commit:()=>this.store.setSetting(key,{...turn,continued:true} satisfies Turn)});
      return claimed?{continue_reason:agyPickupNotice(arrived.length)}:{};
    }
    if(invocation===undefined)return{};
    const watermark=pending.at(-1)?.message.order??0;
    if(first){
      if(turn&&initialSteps!==undefined&&initialSteps===turn.initialSteps&&(!userTurnId||turn.userTurnId===userTurnId))return{};

      const continued=turn?.continued&&(!userTurnId||turn.userTurnId===userTurnId);
      this.store.setSetting(key,{sessionId,epoch,membershipId,initialSteps,userTurnId:userTurnId??turn?.userTurnId,invocation,watermark,
        ...(continued?{continued:true}:{})} satisfies Turn);
      return this.rules(context,boundary,pending.length?agyPickupNotice(pending.length):this.notice(context));
    }
    if(turn&&invocation<=turn.invocation)return{};
    const state:Turn={...turn,sessionId,epoch,membershipId,invocation,watermark:turn?.watermark??watermark};
    if(!this.ports.wakeWork(pending).length){
      this.store.setSetting(key,state);
      const notice=this.notice(context)??this.ports.syncTip?.(peer);
      return notice?{inject_text:notice}:{};
    }
    const batchId=randomUUID(),batch=selectAgyBatch(this.store,pending);
    const rendered=renderAgyMidturn(this.store,this.ports.body,room.id,batch,batchId,pending.length);
    if(!available())return{};
    return this.store.transaction(()=>{
      this.store.setSetting(key,state);
      if(!rendered?.selected?.length)return{inject_text:agyPickupNotice(pending.length)};
      const token={id:batchId,anchor:rendered.selected[0]!.message.id};
      const claims=claimRoomBatch(this.store,{membershipId,sessionId,epoch,bindingEpoch:endpoint.bindingEpoch,
        transport:'agy',agyKind:'midturn',agyStep:initialSteps},rendered.selected.map(item=>item.delivery),token);

      for(const {id,claim} of claims)this.store.rooms.transition({membershipId,messageId:id},'unknown',{
        expected:claim,evidence:'AGY 轮中原文等待会话记录核验。'});
      recordTipOmission(this.store,rendered.tipOmission);
      return{inject_text:rendered.text};
    });
  }

  private rules(context:AgyForegroundContext,boundary:string,pointer?:string):HookResult{
    const rule=this.instructions.agyForegroundRules(context.peer,boundary);
    if(rule)this.ruleCursor(context,rule,true);
    const text=[rule?.text,pointer].filter(Boolean).join('\n');
    return text?{inject_text:text}:{};
  }

  private notice({peer,endpoint}:AgyForegroundContext):string|undefined{

    if(this.ports.notices?.(peer,endpoint).some(item=>!item.readyOnly))return'nxbridge: room notices waiting. Call receive_messages.';
  }
}
