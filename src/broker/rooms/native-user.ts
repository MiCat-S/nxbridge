import {randomUUID} from 'node:crypto';
import type {AgyFormValue,AgyNativeDecision} from '../../hosts/agy/contracts.js';
import {decisionResult} from '../../hosts/agy/protocol.js';
import {BridgeError} from '../../shared/errors.js';
import type {Store} from '../../storage/store.js';
import type {Actor,Peer} from '../../types.js';
import {memberEnabled} from '../member-control.js';
import {nativeDecisionEnded,permissionMessage,permissionOptionLabels,PERMISSION_FIELD_TITLE,type NativeDecisionEnd} from '../../integration/room-copy.js';
import type {AgyNativeUserPort,AgyUserOrigin} from './agy-user-requests.js';
import type {NativeFormLease,NativeUserInput,UserWindowOrigin} from '../../shared/native-user.js';
import {currentMemberEndpoint,observedMemberFacts} from './member-facts.js';
import {roomMemberName} from './presentation.js';


type RequestInput=NativeUserInput&{onAnswer?:(decision:AgyNativeDecision)=>void};
interface Pending extends RequestInput {
  id:string;
  membershipId:string;
  lease?:NativeFormLease;
  nativeFormRequired?:true;
  settle?:(decision:AgyNativeDecision)=>void;
  finish(value:AgyNativeDecision|undefined):void;
}
interface Feedback {id:string;sessionId:string;membershipId:string;until:number;text:string}
const feedbackKey=(peerId:string)=>'nativeFeedback:'+peerId;

const FORM_LEASE_MS=5*60_000;
const expired=()=>new BridgeError('native_request_expired','原生请求已结束，或当前窗口的表单租约已失效。');
export {nativeRequestReattaching} from '../../shared/native-submission.js';

export function sameUserOrigin(a:UserWindowOrigin,b:UserWindowOrigin):boolean{
  return a.peerId===b.peerId&&a.sessionId===b.sessionId&&a.endpointEpoch===b.endpointEpoch&&
    a.bindingEpoch===b.bindingEpoch&&a.membershipId===b.membershipId;
}

function matchingWindow(store:Store,origin:UserWindowOrigin,roomId:string,allowRoomPause:boolean){
  const peer=store.getPeer(origin.peerId),room=store.cooperationFor(origin.peerId);
  if(!peer||peer.owner!=='user'||!['root','fork'].includes(peer.kind)||peer.sessionId!==origin.sessionId||
    peer.state==='offline'||peer.state==='paused'||room?.id!==roomId||room.paused&&!allowRoomPause)return;
  const endpoint=currentMemberEndpoint(store,peer);
  if(peer.host==='agy'&&(endpoint?.mode!=='agy-foreground'||!endpoint.bindingEpoch||endpoint.nativeSession?.interactive!==true))return;
  if(!endpoint||endpoint.epoch!==origin.endpointEpoch||endpoint.bindingEpoch!==origin.bindingEpoch||
    origin.membershipId!==undefined&&origin.membershipId!==room.membershipId)return;
  const membershipId=room.membershipId??(room.kind==='pair'?room.id:undefined);
  if(membershipId)return{membershipId,enabled:memberEnabled(store,peer)};
}

export function currentUserMembership(store:Store,origin:UserWindowOrigin,roomId:string,allowRoomPause=false):string|undefined{
  const window=matchingWindow(store,origin,roomId,allowRoomPause);
  return window?.enabled?window.membershipId:undefined;
}

export function observedUserOrigin(store:Store,peerId:string,roomId:string):UserWindowOrigin|undefined{
  const peer=store.getPeer(peerId),endpoint=peer&&currentMemberEndpoint(store,peer);
  if(!peer?.sessionId||!endpoint||observedMemberFacts(store,peer).user_window!=='here')return;
  const origin={peerId,sessionId:peer.sessionId,endpointEpoch:endpoint.epoch,bindingEpoch:store.bindings.current(peerId)?.epoch,
    membershipId:store.cooperationFor(peerId)?.membershipId??undefined};
  return currentUserMembership(store,origin,roomId)?origin:undefined;
}


export function questionPresentationSurface(store:Store,peer:Peer,localTool=false):'claude'|'mcp'{
  const native=currentMemberEndpoint(store,peer)?.nativeSession;
  return peer.host==='claude'&&(localTool||!native?.userSurface||native.interactive===true)?'claude':'mcp';
}


export function nativeRequestOrigin(store:Store,roomId:string,canShowForm:(peer:Peer)=>boolean,preferred?:UserWindowOrigin):UserWindowOrigin|undefined{
  const original=preferred&&currentUserMembership(store,preferred,roomId)?preferred:undefined;
  if(original&&canShowForm(store.peer(original.peerId)))return original;
  const origins=store.cooperationMembers(roomId).flatMap(id=>observedUserOrigin(store,id,roomId)??[]);
  const capable=origins.filter(origin=>canShowForm(store.peer(origin.peerId)));
  return capable.length===1?capable[0]:capable.length?undefined:original??(origins.length===1?origins[0]:undefined);
}


export function nativeQuestionAllowed(store:Store,peer:Peer):boolean{
  if(peer.host!=='claude'||peer.owner!=='user'||!['root','fork'].includes(peer.kind))return false;
  const endpoint=currentMemberEndpoint(store,peer);
  return endpoint?.mode==='claude-inbox'&&endpoint.bindingEpoch!==undefined;
}

export type NativeAnswer={request_id:string;lease:string;action:'accept'|'decline'|'cancel';content?:Record<string,unknown>;annotations?:Record<string,unknown>};


export function nativeDecision(kind:'permission'|'form',input:NativeAnswer,question?:RequestInput['request']):AgyNativeDecision{
  if(input.action==='cancel')throw new BridgeError('invalid_answer','关闭原生表单时请释放租约，保留待回答的请求。');
  let decision:AgyNativeDecision;
  if(kind==='permission'){
    if(input.action==='decline')decision={kind:'permission',outcome:'cancelled'};
    else{
      const content=input.content,option=content?.option;
      if(!content||typeof option!=='string'||!Object.hasOwn(content,'option')||Object.keys(content).length!==1)
        throw new BridgeError('invalid_choice','请选择当前表单中的原生权限选项。');
      decision={kind:'permission',outcome:'selected',optionId:option};
    }
  }else if(input.action==='decline')decision={kind:'form',action:'decline'};
  else{
    const content=input.content??{};

    const properties=question?.kind==='form'&&question.requestedSchema.properties;
    const fields=properties?Object.fromEntries(Object.entries(content).filter(([key])=>Object.hasOwn(properties,key))):content;
    decision={kind:'form',action:'accept',content:fields as Record<string,AgyFormValue>,
      ...(question?.kind==='form'&&question.questionItems&&input.annotations?{annotations:input.annotations}:{})};
  }
  return decision;
}


export class NativeRoomUser implements AgyNativeUserPort {
  private readonly pending=new Map<string,Pending>();
  private closed=false;

  constructor(private readonly store:Store,private readonly announce:(origin:AgyUserOrigin,id:string)=>void,
    private readonly ended?:(origin:AgyUserOrigin,id:string,roomId:string,withdrawn?:{kind:RequestInput['request']['kind'];sessionChanged:boolean},feedback?:string)=>void){}

  unapplied(origin:AgyUserOrigin,id:string,roomId:string,kind:'permission'|'form',source:'mod'|'mcp',reason:NativeDecisionEnd):void{
    const {peerId,sessionId,membershipId}=origin;
    if(!membershipId||this.store.cooperationFor(peerId)?.membershipId!==membershipId||this.store.getPeer(peerId)?.sessionId!==sessionId)return;
    const {zh,en}=nativeDecisionEnded(kind,reason);
    if(source==='mcp'){this.ended?.(origin,id,roomId,undefined,en);return;}
    const current=this.feedbackRows(peerId);
    if(!current.some(row=>row.id===id))
      this.store.setSetting(feedbackKey(peerId),[...current,{id,sessionId,membershipId,until:Date.now()+86400000,text:zh}]);
  }

  private feedbackRows(peerId:string,now=Date.now()){
    const rows=this.store.setting<Feedback[]>(feedbackKey(peerId));
    if(!rows?.length)return [];
    const member=this.store.cooperationFor(peerId),peer=this.store.getPeer(peerId);
    return rows.filter(row=>row.until>now&&row.membershipId===member?.membershipId&&row.sessionId===peer?.sessionId);
  }

  feedback(peerId:string){
    const rows=this.feedbackRows(peerId);
    return rows.length?{native_feedback:rows.map(row=>row.id)}:{};
  }


  takeFeedback(peerId:string,id:string){
    const rows=this.feedbackRows(peerId),entry=rows.find(row=>row.id===id);
    if(!entry)return;
    if(rows.length===1)this.store.deleteSetting(feedbackKey(peerId));
    else this.store.setSetting(feedbackKey(peerId),rows.filter(row=>row!==entry));
    return entry.text;
  }

  pruneFeedback(now:number):void{
    for(const key of this.store.settingKeys('nativeFeedback')){
      const rows=this.feedbackRows(key.slice('nativeFeedback:'.length),now);
      if(!rows.length)this.store.deleteSetting(key);
      else if(rows.length!==this.store.setting<Feedback[]>(key)?.length)this.store.setSetting(key,rows);
    }
  }

  withdrawn(origin:AgyUserOrigin,id:string,roomId:string,kind:RequestInput['request']['kind'],sessionChanged:boolean):void{
    this.ended?.(origin,id,roomId,{kind,sessionChanged});
  }

  hasRequest(id:string):boolean{
    const entry=this.pending.get(id);
    return !!entry&&(!entry.approvalPresentation||entry.approvalPresentation.current());
  }

  present(input:RequestInput,settle?:(decision:AgyNativeDecision)=>void):Promise<AgyNativeDecision|undefined>{
    const remaining=input.expiresAt-Date.now();
    if(this.closed||input.signal.aborted||remaining<=0)return Promise.resolve(undefined);
    const membershipId=this.currentMembership(input.origin,input.request.route.roomId);
    if(!membershipId)return Promise.resolve(undefined);
    return new Promise(resolve=>{
      const approval=input.approvalPresentation,id=input.questionPresentation?.requestId??approval?.requestId??randomUUID();
      if(this.pending.has(id))throw new BridgeError('native_request_claimed','此原生请求已在处理。');
      const end=(value:AgyNativeDecision|undefined)=>{
        if(this.pending.get(id)!==entry)return;
        this.pending.delete(id);
        clearTimeout(timer);
        input.signal.removeEventListener('abort',cancel);
        resolve(value);
        if(this.ended&&!(approval&&(this.closed||input.signal.reason==='detached')))
          this.store.afterCommit('room_native_request_end',()=>this.ended!(input.origin,id,input.request.route.roomId));
      };

      const finish=(value:AgyNativeDecision|undefined)=>input.questionPresentation?.claimState?
        this.store.afterCommit('question_native_end',()=>end(value)):end(value);
      const cancel=()=>finish(undefined);

      const timer=approval?undefined:setTimeout(cancel,remaining);
      timer?.unref();
      const entry={...input,id,membershipId,finish,settle,lease:approval?.lease,nativeFormRequired:approval?.nativeFormRequired};
      this.pending.set(id,entry);
      input.signal.addEventListener('abort',cancel,{once:true});
      try{this.announce(input.origin,id);}catch{cancel();}
    });
  }

  private currentMembership(origin:AgyUserOrigin,roomId:string):string|undefined{
    return currentUserMembership(this.store,origin,roomId);
  }

  private state(entry:Pending,now:number){
    if(entry.signal.aborted||entry.expiresAt<=now||entry.approvalPresentation&&!entry.approvalPresentation.current())return 'ended';
    const window=matchingWindow(this.store,entry.origin,entry.request.route.roomId,!!entry.questionPresentation);
    if(window?.membershipId!==entry.membershipId)return 'ended';

    if(!window.enabled)return entry.questionPresentation?.claimState?'disabled':'ended';
    return 'active';
  }

  private active(entry:Pending,now:number):boolean{
    const state=this.state(entry,now);
    if(state!=='ended')return state==='active';

    if(entry.approvalPresentation&&!entry.approvalPresentation.current())entry.approvalPresentation.detached();
    entry.finish(undefined);
    return false;
  }

  private get(actor:Actor,id:string,now:number):Pending{
    const entry=this.pending.get(id);
    if(!entry||actor.via||actor.sessionId!==entry.origin.sessionId||actor.binding?.epoch!==entry.origin.bindingEpoch||
      !this.active(entry,now)||this.store.resolve(actor)?.id!==entry.origin.peerId)throw expired();
    return entry;
  }


  private claimState(entry:Pending){
    return entry.questionPresentation?.claimState?.()??{
      canClaim:!entry.questionPresentation||!this.store.cooperationFor(entry.origin.peerId)?.paused,lease:entry.lease};
  }

  private leased(actor:Actor,id:string,lease:string):Pending{
    const now=Date.now(),entry=this.get(actor,id,now);
    const current=this.claimState(entry).lease;
    if(current?.id!==lease||current.expiresAt<=now)throw expired();
    return entry;
  }

  claim(actor:Actor,id:string){
    const now=Date.now(),entry=this.get(actor,id,now);
    const pausedRoom=entry.questionPresentation?this.store.cooperationFor(entry.origin.peerId):undefined;
    if(pausedRoom?.paused)throw new BridgeError('paused','房间已暂停。在独立终端运行 nxbridge room resume --room '+pausedRoom.id+' 恢复后再回答。');
    const state=this.claimState(entry);
    if(!state.canClaim)throw expired();
    if(state.lease&&state.lease.expiresAt>now)throw new BridgeError('native_request_claimed','此原生请求已在用户表单中处理。');

    const expiresAt=Math.min(entry.expiresAt,now+FORM_LEASE_MS),lease=randomUUID();
    const issued={id:lease,expiresAt};
    entry.questionPresentation?.leaseChanged?.(issued);
    entry.approvalPresentation?.leaseChanged(issued);
    if(entry.approvalPresentation)this.store.afterCommit('agy_native_lease',()=>{entry.lease=issued;});
    else if(!entry.questionPresentation?.claimState)entry.lease=issued;
    const {request}=entry,member=this.store.getPeer(request.route.memberId),base={request_id:id,lease,expires_at:expiresAt,
      feedback_scope:entry.membershipId,label:member?roomMemberName(member):'Gemini'};
    if(request.kind==='permission'){
      const options=request.options.map(option=>({id:option.optionId,label:option.name,kind:option.kind}));
      return{...base,kind:request.kind,options,
        message:permissionMessage(base.label,request.toolCall),
        requested_schema:{type:'object' as const,properties:{option:{type:'string',title:PERMISSION_FIELD_TITLE,enum:options.map(option=>option.id),
          enumNames:permissionOptionLabels(request.options)}},required:['option'],additionalProperties:false}};
    }
    return{...base,kind:request.kind,message:request.message,requested_schema:request.requestedSchema,
      ...(entry.questionPresentation?{tool_only:entry.questionPresentation.toolOnly===true}:{}),
      ...(request.questionItems?{question_items:request.questionItems,question_intro:request.questionIntro}:{})};
  }

  answer(actor:Actor,input:NativeAnswer):{applied:true}{
    const entry=this.leased(actor,input.request_id,input.lease);
    const decision=nativeDecision(entry.request.kind,input,entry.questionPresentation?entry.request:undefined);


    decisionResult(entry.request,decision);
    entry.approvalPresentation?.decide(decision);
    entry.onAnswer?.(decision);
    entry.settle?.(decision);
    if(entry.approvalPresentation)this.store.afterCommit('agy_native_answer',()=>entry.finish(decision));
    else entry.finish(decision);
    return{applied:true};
  }

  release(actor:Actor,id:string,lease:string,reason?:'unrenderable'):{pending:boolean}{
    const entry=this.get(actor,id,Date.now());

    if(this.claimState(entry).lease?.id!==lease)throw expired();
    if(reason==='unrenderable'&&entry.request.kind==='form'&&entry.settle){
      const decision={kind:'form',action:'cancel',unrenderable:true} as const;
      entry.settle(decision);
      entry.finish(decision);
      return{pending:false};
    }
    entry.questionPresentation?.leaseChanged?.();
    entry.approvalPresentation?.leaseChanged(undefined,reason);
    const released=()=>{
      delete entry.lease;
      if(reason==='unrenderable'){
        entry.nativeFormRequired=true;
        this.announce(entry.origin,entry.id);
      }
    };
    if(entry.approvalPresentation)this.store.afterCommit('agy_native_release',released);
    else if(!entry.questionPresentation?.claimState)released();
    return{pending:true};
  }

  private requestStatus(entry:Pending,now:number){
    const {canClaim,lease}=this.claimState(entry);
    if(!canClaim)return;
    const member=this.store.getPeer(entry.request.route.memberId);
    return{request_id:entry.id,kind:entry.request.kind,label:member?roomMemberName(member):'Gemini',expires_at:entry.expiresAt,
      claimed:!!lease&&lease.expiresAt>now,...(entry.nativeFormRequired?{native_form_required:true}:{}),
      ...(entry.questionPresentation?.toolOnly?{tool_only:true}:{})};
  }


  snapshot(peerId:string){
    const now=Date.now();
    return[...this.pending.values()].filter(entry=>entry.origin.peerId===peerId&&this.state(entry,now)==='active')
      .flatMap(entry=>this.requestStatus(entry,now)??[]);
  }

  hasPending(peerId:string):boolean{
    for(const entry of this.pending.values())if(entry.origin.peerId===peerId)return true;
    return false;
  }

  involves(peerId:string):boolean{
    for(const entry of this.pending.values())if(entry.origin.peerId===peerId||entry.request.route.memberId===peerId)return true;
    return false;
  }

  status(peerId:string){
    const now=Date.now();
    return[...this.pending.values()].filter(entry=>entry.origin.peerId===peerId&&this.active(entry,now))
      .flatMap(entry=>this.requestStatus(entry,now)??[]);
  }

  close():void{
    this.closed=true;
    for(const entry of this.pending.values()){
      entry.approvalPresentation?.detached();
      entry.finish(undefined);
    }
  }
}
