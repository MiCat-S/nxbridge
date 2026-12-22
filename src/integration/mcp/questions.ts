import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import {QUESTION_POLL_HOLD_MS} from '../../shared/question-poll-budget.js';
import {QUIET_MS} from '../../shared/status-visibility.js';
import {displayTimestamp} from '../../shared/time.js';
import { Store } from '../../storage/store.js';
import {waitingQuestion} from '../../storage/question-state.js';
import { memberEnabled,requireMemberEnabled } from '../../broker/member-control.js';
import {BridgeError} from '../../shared/errors.js';
import {QUESTION_ROUTING_INSTRUCTIONS} from '../instructions.js';
import {partnerOf,type Actor,type BridgeConfig,type ContextRotation,type Host,type Pair,type Peer} from '../../types.js';
import type {Room} from '../../shared/room-model.js';
import {plainClaudeQuestion,supportsQuestionForm,type NativeQuestionItem,type NativeUserDecision,type NativeUserInput,type UserWindowOrigin} from '../../shared/native-user.js';
import {nativeQuestionAllowed,questionPresentationSurface,sameUserOrigin} from '../../broker/rooms/native-user.js';
import {roomMemberName} from '../../broker/rooms/presentation.js';
import {userQuestionFeedback,type QuestionPresentation,type QuestionPresentationIssue,type TaskUserProvenance,type UserQuestionDestination,type UserQuestionHold} from './question-audience.js';

const text=z.string().min(1).max(262144);
const option=z.object({label:text,description:z.string().default(''),preview:z.string().optional()});
const codexQuestion=z.object({id:text,header:text,question:text,isOther:z.boolean().optional(),options:z.array(option).min(2).max(4).optional()})
  .transform(q=>({...q,isOther:q.isOther??!q.options}));
const claudeQuestion=z.object({question:text,header:text,options:z.array(option).min(2).max(4),multiSelect:z.boolean()});
export const codexAskSchema=z.object({questions:z.array(codexQuestion).min(1).max(3)});
const claudeAskSchema=z.array(claudeQuestion).min(1).max(4);
const answerSchema=z.object({request_id:text,questions:z.array(z.unknown()).optional(),annotations:z.record(z.string(),z.unknown()).optional(),action:z.enum(['answer','needs_user','ask_user']).default('answer'),answers:z.record(z.string(),z.unknown()).optional(),rationale:z.string().optional(),source:z.never().optional()});


const optionJson={type:'object',properties:{label:{type:'string',description:'display text; keep recommended marker eg "(Recommended)"'},description:{type:'string',description:'effect if chosen'},preview:{type:'string'}},required:['label'],additionalProperties:false};


export const codexQuestionJson={type:'object',properties:{id:{type:'string',description:'stable id'},header:{type:'string',description:'short group label'},question:{type:'string',description:'full standalone question'},isOther:{type:'boolean',description:'allow free text, default true only without options'},options:{type:'array',minItems:2,maxItems:4,items:optionJson,description:'give if user may decide (claude user form needs 2-4)'}},required:['id','header','question'],additionalProperties:false};

export const ASK_TOOL={name:'ask',description:'Ask a member an engineering question, or ask the user for a decision only they can make. '+QUESTION_ROUTING_INSTRUCTIONS,inputSchema:{type:'object' as const,properties:{questions:{type:'array',minItems:1,maxItems:3,items:codexQuestionJson}},required:['questions'],additionalProperties:false},annotations:{readOnlyHint:false,destructiveHint:false,openWorldHint:false}};


export const ANSWER_TOOL={name:'answer_question',description:'answer a member\'s pending q: request_id + answers for every question id. optional rationale. user must decide -> action=needs_user, omit answers (nxbridge takes it to the user\'s window). no counter-ask',inputSchema:{type:'object' as const,properties:{request_id:{type:'string'},action:{type:'string',enum:['answer','needs_user']},answers:{type:'object',additionalProperties:{type:'object',properties:{answers:{type:'array',items:{type:'string'}}},required:['answers'],additionalProperties:false}},rationale:{type:'string'}},required:['request_id'],additionalProperties:false},annotations:{readOnlyHint:false,destructiveHint:false,openWorldHint:false}};

export type QuestionItem=NativeQuestionItem;
export type QuestionStatus='pending'|'awaiting_user'|'answered'|'needs_user'|'timed_out'|'cancelled'|'expired';
export interface PartnerQuestion {
  id:string;pairId:string;from:string;to:string;format:Host;actorKey:string;original:unknown[];items:QuestionItem[];
  createdAt:number;expiresAt:number;status:QuestionStatus;messageId:string;turnId?:string;toolUseId?:string;
  answers?:Record<string,{answers:string[]}>;source?:{kind:'partner'|'user_via_claude'|'user_via_native';host:Host};rationale?:string;annotations?:Record<string,unknown>;
  submissions?:Record<string,{input:unknown;receipt:unknown}>;
  fallback?:'mod_unavailable'|'no_options'|'sdk_window';
  originEpoch?:string;
  originSession?:string;
  respondentEpoch?:string;
  respondentSession?:string;
  formLease?:string;
  formTurnId?:string;
  terminalReason?:string;
  claimedForm?:{requestId:string;id:string;expiresAt:number};
  resultOwed?:true;
  returnedAt?:number;
  returnEligible?:true;
  withdrawnAt?:number;
  replacementId?:string;
  replaces?:{id:string;askedAt:number};
  lateUserAnswer?:{answers:Record<string,{answers:string[]}>;host:Host;annotations?:Record<string,unknown>};
  userOnly?:true;
  taskMessageId?:string;
  userOrigin?:UserWindowOrigin;
  taskUser?:TaskUserProvenance;
  userAudience?:UserQuestionDestination['mode'];
  inlineExpiresAt?:number;
  userRouting?:{state:'held'|'routed';lease:string;origin?:UserWindowOrigin;reason?:UserQuestionHold;resumeOnHuman?:number;toolOnly?:true;toolTurnId?:string;surface?:'claude'|'mcp';mod?:'missing'|'stale'|'loaded';manualReload?:boolean;plainTextRelay?:true};
}
export interface QuestionUserPort {
  capture(peer:Peer,taskMessageId?:string):UserWindowOrigin|undefined;
  resolve(question:PartnerQuestion):UserWindowOrigin|undefined;
  current(question:PartnerQuestion,origin:UserWindowOrigin,settling?:boolean):boolean;
  presentation(question:PartnerQuestion,origin:UserWindowOrigin,localTool?:boolean):QuestionPresentation;
  present(input:NativeUserInput,settle?:(decision:NativeUserDecision)=>void):Promise<NativeUserDecision|undefined>;
  notify(question:PartnerQuestion,result:Record<string,unknown>,recipient?:string):void;
  cancelPendingResult?(question:PartnerQuestion):void;
  returned?(question:PartnerQuestion,origin:UserWindowOrigin):void;
  clearReturn?(question:PartnerQuestion):void;
}
type QuestionInput={questions:unknown;turn_id?:string;tool_use_id?:string;task_message_id?:string;task_user?:TaskUserProvenance;replaces?:PartnerQuestion['replaces']};
type QuestionRoute=Pair|{room:Room;respondentId:string};
const active=(q:PartnerQuestion)=>q.status==='pending'||q.status==='awaiting_user';
const userWindow=(q:PartnerQuestion)=>q.userRouting?.origin??q.userOrigin;

const routedWindow=(q:PartnerQuestion)=>q.userRouting||q.userAudience||q.userOnly?userWindow(q):undefined;
const lateText='这个问题已过期，你的回答会作为补充意见转给提问的成员。';
const actorKey=(peer:Peer,actor:Actor)=>JSON.stringify([peer.id,actor.sessionId,actor.binding?.epoch??null,actor.callId]);
const parseQuestions=(host:Host,questions:unknown)=>host==='claude'?claudeAskSchema.parse(questions):codexAskSchema.parse({questions}).questions;
function repeatIntro(askedAt:number){
  const time=new Date(askedAt).toTimeString().slice(0,5);
  return `这个问题在 ${time} 问过你，当时没等到回答，现在再问一次。`;
}
export function codexView(q:PartnerQuestion){return q.items.map(({id,header,question,isOther,options,multiSelect})=>({id,header,question,isOther,...(q.format==='claude'?{multiSelect}:{}),...(options?{options}:{})}));}
export function claudeView(q:PartnerQuestion){return q.items.map(({header,question,options,multiSelect})=>({question,header,options:options??[],multiSelect}));}
export function questionResult(q:PartnerQuestion):Record<string,unknown>{
  if(q.withdrawnAt&&!q.lateUserAnswer)return{request_id:q.id,status:q.status,withdrawn:true,message:'Withdrawn. No further user question is pending.'};
  if(q.lateUserAnswer){
    const message=`The user answered request ${q.id} after the form expired. Use their answer if still relevant. Don't repeat the question. Obtain fresh approval through the usual channel for permissions, charges or destructive actions.`;
    return{request_id:q.id,status:q.status,applied:false,recorded:true,late_user_answer:q.lateUserAnswer,
      ...(q.format==='claude'?{questions:Object.fromEntries(q.items.map(item=>[item.id,item.question]))}:{}),
      message,model_text:message,user_text:lateText,expires_at:new Date(q.expiresAt).toISOString()};
  }
  const answers=q.answers&&(q.format!=='claude'?q.answers:Object.fromEntries(q.items.map(item=>[item.question,q.answers![item.id]!.answers.join(', ')])));


  if(q.status==='needs_user'&&q.fallback==='sdk_window'){
    const member_id=q.userOrigin!.peerId;
    return{request_id:q.id,status:q.status,questions:q.items,rationale:q.rationale,expires_at:new Date(q.expiresAt).toISOString(),
      user_routed:true,user_routing:{state:'routed',member_id},
      message:`The user in member ${member_id} must decide. That member should ask the saved questions using native AskUserQuestion on the user's turn, then relay the user's answer via op. Do not decide for the user.`};
  }
  const needsUser=q.format==='claude'?'user must decide; ask user natively with saved questions':q.fallback==='mod_unavailable'?'claude answer tool unavailable; ask the user to check nxbridge Mod is enabled and loaded in the original window, then re-ask; native ask only if user typed task in your window':'user must decide: re-ask claude w/ 2-4 options per q; native ask only if user typed task in your window';
  const feedback=q.status==='timed_out'&&q.replaces?
    {model_text:'The replacement expired unanswered. No more re-offers. Withdraw it if no longer needed. Never infer approval.'}:
    q.userAudience==='forward'&&q.userRouting?.toolOnly&&q.userRouting.state==='routed'&&active(q)?
    {model_text:"The question is saved in the user's window. The full form can open when the user next types there. Keep working and wait for the answer message.",user_text:'问题已保存在用户所在的窗口，用户发一句话后会弹出完整的问题。'}:
    q.userRouting?.reason&&(active(q)||q.status==='needs_user'||q.status==='cancelled')?
    userQuestionFeedback(q.userRouting.reason,q.expiresAt,q.status==='needs_user'&&!!q.userRouting.resumeOnHuman,{...q.userRouting,inline:q.userAudience==='inline'}):
    q.userRouting?.state==='routed'&&active(q)?{model_text:"Routed to the user's window. Keep working. The answer arrives as a message. Don't poll.",user_text:'问题已转到你的窗口，等待回答。'}:
    q.userAudience==='forward'&&q.status==='pending'?{model_text:"Sent to the member in the user's window. Keep working. The answer arrives as a message. Don't poll.",user_text:'问题已交给你所在窗口的成员转交。'}:
    q.terminalReason==='native_form_declined'?{model_text:'The native form returned no answer. Keep working and re-ask if the decision is still needed.',user_text:'原生表单未返回答案。如仍需决定，请重新提出。'}:undefined;
  return{request_id:q.id,status:q.status,...(q.replaces?{replaces_request_id:q.replaces.id}:{}),...(q.replacementId?{replacement_request_id:q.replacementId}:{}),
    ...(q.userAudience?{audience:'user',...(q.userAudience==='forward'?{forwarding_member_id:q.to}:{})}:{}),
    ...(feedback?{...feedback,message:feedback.model_text}:{}),...(q.userRouting?.reason?{reason:q.userRouting.reason}:{}),
    ...(q.terminalReason?{reason:q.terminalReason}:{}),...(answers?{answers,source:q.source,...(q.rationale===undefined?{}:{rationale:q.rationale}),...(q.annotations?{annotations:q.annotations}:{})}:{}),...(q.status==='timed_out'&&!q.replaces?{message:q.terminalReason==='user_routing_timed_out'?(userWindow(q)?"no user answer in time. Wait for the user’s return notice before re-asking. Never decide for the user.":"no user answer in time. No verified window. Ask again when the user is back. Never decide for the user."):'no partner answer; if needed re-ask the responsible member'}:{}),...(q.status==='needs_user'?{rationale:q.rationale,...(!q.userRouting?{message:needsUser}:{})}:{}),
    ...(q.userRouting?{user_routed:q.userRouting.state==='routed',user_routing:{state:q.userRouting.state,...(q.userRouting.origin?{member_id:q.userRouting.origin.peerId}:{}),...(q.userRouting.reason?{reason:q.userRouting.reason}:{}),...(q.userRouting.resumeOnHuman?{same_window:true}:{}),...(q.userAudience==='forward'&&q.userRouting.toolOnly?{tool_only:true}:{}),...(q.userRouting.surface?{surface:q.userRouting.surface}:{}),...(q.userRouting.mod?{mod:q.userRouting.mod}:{}),...(q.userRouting.manualReload!==undefined?{manual_reload:q.userRouting.manualReload}:{}),...(q.userRouting.plainTextRelay?{plain_text_relay:true}:{})}}:{}),expires_at:new Date(q.expiresAt).toISOString()};
}


export class Questions {
  private waiters=new Map<string,Set<{handoff:boolean;finish:(error?:BridgeError)=>void}>>();
  private waitingPaused=false;
  private userPort?:QuestionUserPort;
  private userForms=new Map<string,{lease:string;abort:AbortController}>();
  constructor(private store:Store,private config:BridgeConfig){}
  configureUserRouting(port:QuestionUserPort):void{this.userPort=port;}
  create(route:QuestionRoute,sender:Peer,actor:Actor,input:QuestionInput,userOnly=false,destination?:UserQuestionDestination):Record<string,unknown>{
    const group='room'in route,pair=group?route.room:route,to=userOnly?sender.id:group?route.respondentId:partnerOf(route,sender.id);
    const key=actorKey(sender,actor),previous=this.store.questionByCall(key);
    const original=parseQuestions(sender.host,input.questions);
    if(previous){
      if(!isDeepStrictEqual(previous.original,original)||previous.replaces?.id!==input.replaces?.id||!!previous.userAudience!==!!destination||
        (!destination?(!!previous.userOnly!==userOnly||previous.to!==to):previous.taskMessageId!==input.task_message_id||previous.turnId!==input.turn_id)||
        previous.pairId!==pair.id||group&&!this.store.questionMemberships(previous.id)?.current)
        throw new BridgeError('idempotency_conflict','同一次提问不能改变问题、来源或回答方。');
      return questionResult(previous);
    }
    this.sweep();
    requireMemberEnabled(this.store,sender);
    if(to!==sender.id)requireMemberEnabled(this.store,this.store.peer(to));
    if(pair.paused)throw new BridgeError('paused','配对已暂停。');
    if(!destination&&!userOnly&&this.store.questions(true).some(q=>q.pairId===pair.id&&!q.userAudience&&!q.userOnly&&
      q.status==='pending'&&q.from===to&&q.to===sender.id))
      throw new BridgeError('question_pending','已有挂起问题；先用 answer_question 回答当前请求或升级给用户，不要反问。');
    const items:QuestionItem[]=original.map((raw,index)=>{
      const q=raw as any;return{id:sender.host!=='claude'?q.id:'q'+(index+1),header:q.header,question:q.question,isOther:sender.host!=='claude'?q.isOther:true,options:q.options,multiSelect:sender.host==='claude'&&q.multiSelect};
    });
    if(new Set(items.map(q=>q.id)).size!==items.length||new Set(items.map(q=>q.question)).size!==items.length)throw new BridgeError('ambiguous_questions','题目 id 和问题文本不能重复。');
    if(destination&&items.some(item=>!item.isOther&&!item.options||item.options&&new Set(item.options.map(option=>option.label)).size!==item.options.length))
      throw new BridgeError('invalid_choice','限定选项的问题需要选项，各选项文字必须唯一。');
    if((destination?.mode==='inline'||destination?.mode==='held'&&destination.origin?.peerId===sender.id&&destination.reason==='window_form_unavailable')&&
      !(sender.host==='agy'&&destination.mode==='inline')&&!supportsQuestionForm(items,sender.host==='claude'?'claude':'mcp'))
      destination={mode:'held',origin:destination.origin,reason:'form_shape_unsupported'};
    const now=Date.now(),q:PartnerQuestion={id:'q-'+randomUUID(),pairId:pair.id,from:sender.id,to,format:sender.host,actorKey:key,original,items,createdAt:now,expiresAt:now+(this.config.questionTimeoutMs??600000),status:'pending',messageId:'',turnId:input.turn_id,toolUseId:input.tool_use_id};
    q.originEpoch=this.store.bindings.current(sender.id)?.epoch;
    if(group){
      q.originSession=sender.sessionId??undefined;
      q.respondentSession=this.store.peer(to).sessionId??undefined;
    }
    q.replaces=input.replaces;
    q.respondentEpoch=this.store.bindings.current(q.to)?.epoch;
    q.taskMessageId=input.task_message_id;
    q.taskUser=input.task_user;
    q.userOrigin=destination?destination.origin:
      input.task_user?.kind==='unique'?input.task_user.origin:!input.task_user?this.userPort?.capture(sender,input.task_message_id):undefined;
    if(userOnly)q.userOnly=true;
    if(destination)q.userAudience=destination.mode;
    const presentation=q.userOrigin&&this.userPort?.presentation(q,q.userOrigin);

    const forwardIssue=destination?.mode==='forward'&&!destination.waitForHuman?
      presentation?.issue:undefined;
    const plainTextRelay=!!forwardIssue&&!!q.userOrigin&&this.canRelayText(q,q.userOrigin,presentation);
    return this.store.transaction(()=>{
      const target=q.userOrigin&&this.store.peer(q.userOrigin.peerId);
      const surface=presentation?.surface,mod=presentation?.mod,manualReload=presentation?.manualReload;
      const toolOnly=presentation?.toolOnly;
      const desktopTool=target?.host==='claude'&&questionPresentationSurface(this.store,target)==='mcp';

      const nextTurn=q.replaces&&(target?.host==='codex'||toolOnly)&&!forwardIssue;
      const waitForHuman=destination?.mode==='forward'&&(destination.waitForHuman||nextTurn||desktopTool&&!forwardIssue);
      const waitForPresentation=plainTextRelay?undefined:forwardIssue;
      if(plainTextRelay)
        q.userRouting={state:'routed',lease:randomUUID(),origin:q.userOrigin,
          reason:forwardIssue,surface,plainTextRelay:true};
      if(!userOnly&&!waitForHuman&&!waitForPresentation&&!plainTextRelay)q.messageId=this.sendQuestion(q,route);
      if(destination?.mode==='held'){
        q.status='needs_user';q.userRouting={state:'held',lease:randomUUID(),reason:destination.reason,origin:destination.origin,
          surface,mod,manualReload};
        if(destination.reason==='window_form_unavailable'&&destination.origin?.peerId===sender.id){

          if(destination.inlineText)q.userAudience='inline';
          else if(surface==='claude'){
            q.userAudience='forward';
            if(toolOnly)q.userRouting.toolOnly=true;
          }
        }
      }else if(waitForPresentation){
        q.status='needs_user';q.userRouting={state:'held',lease:randomUUID(),origin:q.userOrigin,reason:waitForPresentation,surface,mod,manualReload,
          ...(toolOnly?{toolOnly:true}:{})};
      }else if(waitForHuman){
        q.status='needs_user';q.userRouting={state:'held',lease:randomUUID(),origin:q.userOrigin,reason:'user_window_unavailable',resumeOnHuman:now,
          ...(desktopTool||nextTurn&&toolOnly?{surface:'claude',toolOnly:true}:{})};
      }else if(destination?.mode==='inline'){
        q.status='awaiting_user';q.formLease=randomUUID();q.formTurnId=input.turn_id;q.inlineExpiresAt=q.expiresAt;
      }
      this.store.saveQuestion(q);
      if(plainTextRelay){this.relayText(q);return questionResult(q);}
      if(destination?.mode==='inline')return{...questionResult(q),inline_form:{lease:q.formLease,expires_at:q.inlineExpiresAt,reason_supported:true,
        feedback_scope:q.userOrigin?.membershipId??q.pairId,
        question_items:sender.host==='claude'?q.items:undefined,...this.formRequest(q,sender.host)}};
      if(destination?.mode==='held'){

        if(destination.origin?.peerId===sender.id&&(destination.reason==='form_shape_unsupported'||
          destination.reason==='window_form_unavailable'&&q.userAudience!=='forward'))
          return this.finish(q,'cancelled',undefined,undefined,false);
        return questionResult(q);
      }
      if(waitForPresentation)return questionResult(q);
      if(waitForHuman)return questionResult(q);
      if(userOnly)return this.routeUser(q);
      if(sender.host==='codex'&&this.store.endpoint(q.to)?.questionSupport===false){
        q.fallback='mod_unavailable';q.rationale='partner plugin unavailable';return this.finish(q,'needs_user');
      }
      return questionResult(q);
    });
  }
  private sendQuestion(q:PartnerQuestion,route:QuestionRoute):string{
    const forward=q.userAudience==='forward';
    const body=JSON.stringify({type:'nxbridge.question',request_id:q.id,questions:q.items,expires_at:displayTimestamp(q.expiresAt),
      ...(forward?{audience:'user',...(q.taskMessageId?{task_message_id:q.taskMessageId}:{})}:{}),
      instruction:forward?'For the user in this window. Use answer_question to relay a decision the user already stated. Otherwise use needs_user with context for the native form. Relay a new user answer via op.':'answer_question: all answers, optional rationale; user must decide -> needs_user; no counter-ask'});
    return 'room'in route?this.publish(route.room,q.from,q.to,body,'question:'+q.id):
      this.store.accept(route,this.store.peer(q.from),body,'question:'+q.id).id;
  }


  forwardedForms(origin:UserWindowOrigin):{request_id:string;form_id?:string}[]{
    const membership=this.store.cooperationFor(origin.peerId),port=this.userPort;
    if(!membership||!port)return[];
    return this.store.pendingQuestionsInRoom(membership.id).flatMap<{request_id:string;form_id?:string}>(q=>{
      const flow=q.userRouting;
      if(q.to!==origin.peerId||q.userAudience!=='forward'||!q.userOrigin||!sameUserOrigin(q.userOrigin,origin)||
        q.expiresAt<=Date.now()||!this.valid(q)||!this.enabled(q)||!port.current(q,origin))return[];
      if(flow?.toolOnly&&q.status==='awaiting_user')return[{request_id:q.id,form_id:flow.lease}];
      if(flow?.resumeOnHuman&&q.status==='needs_user'&&(flow.toolOnly||!plainClaudeQuestion(q.items))&&!port.presentation(q,origin,true).issue)return[{request_id:q.id}];
      return[];
    });
  }


  freshUserBoundary(origin:UserWindowOrigin,at:number):void{
    this.userReturned(origin,at);
    const membership=this.store.cooperationFor(origin.peerId);
    if(!membership)return;
    for(const q of this.store.pendingQuestionsInRoom(membership.id)){
      const window=routedWindow(q);
      if(q.userAudience!=='forward'&&q.userRouting?.reason!=='native_form_interrupted'||q.status!=='needs_user'||
        !q.userRouting?.resumeOnHuman||at<=q.userRouting.resumeOnHuman||!window||!sameUserOrigin(window,origin)||q.expiresAt<=Date.now()||!this.valid(q)||!this.enabled(q))continue;
      this.store.faults.sync('question_resume:'+q.id,()=>this.store.transaction(()=>{
        if(q.replaces||q.messageId||q.userRouting?.toolOnly||q.userRouting?.reason==='native_form_interrupted'){this.routeUser(q,true);return;}
        const room=this.room(q),pair=this.store.pairFor(q.from);
        const route=room?{room,respondentId:q.to}:pair?.id===q.pairId?pair:undefined;
        if(!route)return;
        q.messageId=this.sendQuestion(q,route);
        q.status='pending';q.userRouting=undefined;
        this.store.saveQuestion(q);this.changed(q.id);
      }));
    }
  }
  private publish(room:Room,senderId:string,to:string,body:string,callId:string,inReplyTo?:string):string{
    return this.store.rooms.accept({roomId:room.id,senderId,body,callId,expectedRevision:room.revision,
      intent:'message',inReplyTo,addressees:[{peerId:to,replyRequired:false}]}).message.id;
  }
  private room(q:PartnerQuestion):Room|undefined{
    const membership=this.store.questionMemberships(q.id);
    if(membership){const room=this.store.rooms.room(membership.roomId);if(room?.kind==='room')return room;}
  }
  private contextChanged(id:string,sessionId?:string,epoch?:string):boolean{
    return sessionId!==undefined&&this.store.getPeer(id)?.sessionId!==sessionId||
      epoch!==undefined&&this.store.bindings.current(id)?.epoch!==epoch;
  }
  private lostAuthority(q:PartnerQuestion,includePair=false){
    const memberships=this.store.questionMemberships(q.id);
    const group=memberships&&this.store.rooms.room(memberships.roomId)?.kind==='room';
    if(!group&&!includePair)return;
    if(memberships&&!memberships.current)return 'room_membership_changed';

    if(this.contextChanged(q.from,q.originSession,group?q.originEpoch:undefined))return 'origin_context_changed';
    if(this.contextChanged(q.to,q.respondentSession,group?q.respondentEpoch:undefined))return 'respondent_context_changed';
    if(!group)return;
    const window=routedWindow(q);
    if(window){
      const member=this.store.cooperationFor(window.peerId);
      if(member?.id!==q.pairId||window.membershipId&&member.membershipId!==window.membershipId)return 'window_left';
      if(this.contextChanged(window.peerId,window.sessionId,window.bindingEpoch)||
        this.store.getPeer(window.peerId)?.owner!=='user')return 'window_context_changed';
    }
  }
  private revokeIfChanged(q:PartnerQuestion):boolean{
    const reason=this.lostAuthority(q);
    if(!reason)return false;
    q.terminalReason=reason;
    this.finish(q,'cancelled');
    return true;
  }
  private valid(q:PartnerQuestion,settling=false):boolean{
    const current=this.store.cooperationFor(q.from);
    return current?.id===q.pairId&&(!current.paused||settling&&current.kind==='room')&&
      (current.kind==='room'?!this.lostAuthority(q):(this.store.questionMemberships(q.id)?.current??true));
  }
  private originCurrent(q:PartnerQuestion):boolean{
    const origin=this.store.cooperationFor(q.from);
    return origin?.id===q.pairId&&origin.membershipId===this.store.questionMemberships(q.id)?.from&&
      !this.contextChanged(q.from,q.originSession,q.originEpoch);
  }
  get(peer:Peer,id:string):PartnerQuestion{
    this.sweep();
    const q=this.store.question(id),room=this.room(q);
    if(q.from!==peer.id&&q.to!==peer.id||room&&(q.from===peer.id?!this.originCurrent(q):
      !this.store.questionMemberships(id)?.current||this.contextChanged(q.to,q.respondentSession,q.respondentEpoch)))
      throw new BridgeError('not_question_party','当前会话不属于这个问题。');
    return q;
  }
  private memberView(q:PartnerQuestion){return{...questionResult(q),questions:q.items,from:q.from,to:q.to,format:q.format};}
  view(peer:Peer,id:string):Record<string,unknown>{return this.memberView(this.get(peer,id));}

  visiblePending(roomId:string,peer?:Peer){
    const now=Date.now();
    return this.store.pendingQuestionsInRoom(roomId,true).filter(q=>{
      if(peer&&q.from!==peer.id&&q.to!==peer.id)return false;
      return q.expiresAt>now&&!this.lostAuthority(q,true);
    });
  }
  status(roomId:string,peer?:Peer){
    const rows=this.visiblePending(roomId,peer);
    return peer?rows.map(q=>this.memberView(q)):rows;
  }
  requestUser(route:QuestionRoute,peer:Peer,actor:Actor,input:QuestionInput,destination:UserQuestionDestination):Record<string,unknown>{
    return this.create(route,peer,actor,input,destination.mode!=='forward',destination);
  }
  private sameContext(q:PartnerQuestion,origin:UserWindowOrigin):boolean{
    const saved=userWindow(q);
    return !!saved&&sameUserOrigin(saved,origin)&&this.valid(q)&&this.enabled(q)&&
      (!q.originEpoch||q.originEpoch===this.store.bindings.current(q.from)?.epoch)&&!!this.userPort?.current(q,origin);
  }

  userReturned(origin:UserWindowOrigin,at:number):void{
    const room=this.store.cooperationFor(origin.peerId);
    if(!room||!this.userPort?.returned)return;

    if(this.store.pendingQuestionsInRoom(room.id).some(q=>q.expiresAt<=at))this.sweep();
    for(const q of this.store.timedOutUserQuestions(room.id,origin.peerId)){
      if(at<q.expiresAt||!this.sameContext(q,origin))continue;
      this.store.faults.sync('question_return:'+q.id,()=>this.store.transaction(()=>{
        q.returnedAt=at;
        this.store.saveQuestion(q);
        this.userPort!.returned!(q,origin);
      }));
    }
  }
  expiredStatus(roomId:string,peerId?:string){
    return this.expiredObservation(roomId,peerId).fields;
  }

  expiredObservation(roomId:string,peerId?:string,now=Date.now()){
    const expired_user_questions=[];
    const expired_question_notices:string[]=[],rows=new Map<string,{member_id:string;since:number;zh:string;en:string}>();
    for(const q of this.store.timedOutUserQuestions(roomId)){
      const origin=userWindow(q);
      if(!origin||!this.sameContext(q,origin)||q.expiresAt>now)continue;
      if(peerId===q.from)expired_user_questions.push({request_id:q.id,asked_at:displayTimestamp(q.createdAt),header:q.items[0]!.header});
      if(!q.replaces||peerId&&origin.peerId!==peerId||now-q.expiresAt>=2*QUIET_MS)continue;
      if(now-q.expiresAt>=QUIET_MS)expired_question_notices.push(roomMemberName(this.store.peer(q.from))+' 的问题「'+q.items[0]!.header+'」已过期。');
      const previous=rows.get(q.from);
      if(!previous||previous.since>q.expiresAt)rows.set(q.from,{member_id:q.from,since:q.expiresAt,
        zh:roomMemberName(this.store.peer(q.from))+' 有问题没等到你的回答，已过期，需要时会再问你。',
        en:'Unanswered question expired.'});
    }
    const expired=[...rows.values()];
    return{expired,fields:{...(expired_user_questions.length?{expired_user_questions}:{}),...(expired_question_notices.length?{expired_question_notices}:{})}};
  }
  replacementAccess(peer:Peer,q:PartnerQuestion){
    if(q.from!==peer.id||!memberEnabled(this.store,peer)||!this.valid(q)||
      q.originEpoch&&q.originEpoch!==this.store.bindings.current(peer.id)?.epoch)return 'foreign';
    if(q.lateUserAnswer||q.status==='answered'||q.withdrawnAt)return 'finished';
    if(q.status!=='timed_out'||!q.returnEligible)return 'not_expired';
    return q.replacementId?'replaced':'withdrawable';
  }
  replaceUser(peer:Peer,actor:Actor,input:QuestionInput&{replaces_request_id:string;withdraw?:boolean},
    destinationFor:(origin:UserWindowOrigin)=>UserQuestionDestination):Record<string,unknown>{
    const q=this.get(peer,input.replaces_request_id);
    const access=this.replacementAccess(peer,q);
    if(access==='foreign')
      throw new BridgeError('not_question_origin','只有原提问方能撤回或重新提交问题。');
    if(access==='finished')return{...questionResult(q),
      message:`nxbridge: question ${q.id} was already ${q.withdrawnAt&&!q.lateUserAnswer?'withdrawn':'answered'}; no new form opened.`};
    if(access==='not_expired')
      throw new BridgeError('question_not_expired','只能重新提交已超时的用户问题。');
    if(q.replacementId){
      const next=this.store.question(q.replacementId);
      if(next.withdrawnAt||next.lateUserAnswer||next.status==='answered')return questionResult(next);
      if(!input.withdraw&&next.actorKey===actorKey(peer,actor)){
        const original=parseQuestions(peer.host,input.questions);
        if(!isDeepStrictEqual(next.original,original)||next.turnId!==input.turn_id)
          throw new BridgeError('idempotency_conflict','同一次重提不能改变问题或来源。');
      }
      if(next.status==='timed_out'&&input.withdraw)return this.withdraw(next);
      if(input.withdraw&&waitingQuestion(next))throw new BridgeError('question_not_expired','重提的问题仍在等待回答。');
      return questionResult(next);
    }
    if(input.withdraw)return this.withdraw(q);
    if(q.replaces)throw new BridgeError('question_already_replaced','同一个问题只能重新提交一次。');
    const origin=userWindow(q);
    if(!origin||!q.returnedAt||!this.sameContext(q,origin))
      throw new BridgeError('user_return_unverified','还没确认用户已回到原窗口。');
    const destination=destinationFor(origin);
    if(destination.mode==='held'||!sameUserOrigin(destination.origin,origin)||destination.mode==='forward'&&destination.waitForHuman)
      throw new BridgeError('user_window_unavailable','原用户窗口暂时不能接收这个问题，请等用户回来。');
    const room=this.room(q),route=room?{room,respondentId:origin.peerId}:this.store.pairFor(peer.id)!;
    return this.store.transaction(()=>{
      const updated={...input,task_message_id:q.taskMessageId,task_user:q.taskUser,replaces:{id:q.id,askedAt:q.createdAt}};

      const receipt=destination.mode==='inline'&&peer.host!=='agy'?
        this.create(route,peer,actor,updated,true,{mode:'forward',origin}):
        this.requestUser(route,peer,actor,updated,destination);
      q.replacementId=String(receipt.request_id);
      this.store.saveQuestion(q);
      this.userPort?.clearReturn?.(q);
      return receipt;
    });
  }
  private withdraw(q:PartnerQuestion){
    if(q.lateUserAnswer||q.withdrawnAt)return questionResult(q);
    return this.store.transaction(()=>{
      q.withdrawnAt=Date.now();
      this.store.saveQuestion(q);
      this.userPort?.clearReturn?.(q);
      return questionResult(q);
    });
  }
  submitInline(peer:Peer,actor:Actor,input:{request_id:string;lease:string;action:'accept'|'decline'|'cancel';content?:Record<string,unknown>;annotations?:Record<string,unknown>;reason?:QuestionPresentationIssue},
    current:(origin:UserWindowOrigin)=>boolean,notify=false):Record<string,unknown>{
    const q=this.get(peer,input.request_id);
    if(q.userAudience!=='inline'||q.from!==peer.id||!q.userOrigin||q.formLease!==input.lease||q.formTurnId!==actor.turnId||
      !current(q.userOrigin))throw new BridgeError('obsolete_form','原生提问表单或所属轮次已经失效。');
    const key=JSON.stringify([actor.sessionId,actor.binding?.epoch??null,actor.callId,'inline']);
    const replay=q.submissions?.[key];
    if(replay){
      if(!isDeepStrictEqual(replay.input,input))throw new BridgeError('idempotency_conflict','同一次提交不能改变答案。');
      return replay.receipt as Record<string,unknown>;
    }
    if(input.action==='accept'&&this.valid(q,true)&&(q.status==='timed_out'||q.status==='awaiting_user'&&q.expiresAt<=Date.now())){
      const receipt=this.recordLate(q,peer.host,this.nativeAnswers(q,peer.host,input.content??{}),input.annotations,notify||!!q.replacementId,key,input);
      this.userReturned(q.userOrigin,Date.now());
      return receipt;
    }
    if(q.status!=='awaiting_user'||!q.inlineExpiresAt||q.inlineExpiresAt<=Date.now()||!this.valid(q,true))
      throw new BridgeError('obsolete_form','原生提问表单已经结束。');
    if(input.action!=='accept'){
      if(input.action==='cancel')q.userRouting={state:'held',lease:input.lease,origin:q.userOrigin,reason:input.reason??'native_form_interrupted',surface:peer.host==='claude'?'claude':'mcp'};
      else q.terminalReason='native_form_declined';
      return this.finish(q,'cancelled',key,input,notify);
    }
    const result=this.acceptNative(q,peer.host,input.content??{},input.annotations,key,input,notify);
    this.userReturned(q.userOrigin,Date.now());
    return result;
  }
  answer(peer:Peer,actor:Actor,raw:unknown,user=false,formLease?:string,localForm=false,humanTurn=false):unknown{
    const input=answerSchema.parse(raw);delete input.questions;
    const q=this.get(peer,input.request_id);
    if(peer.id!==q.to)throw new BridgeError('not_question_respondent','只有本次回答方可以提交答案。');
    if(user&&(!formLease||formLease!==q.formLease))throw new BridgeError('obsolete_form','原生问题表单已经失效，旧答案没有提交。');
    this.store.bindings.validate(actor);
    if(q.originEpoch&&this.store.bindings.current(q.from)?.epoch!==q.originEpoch||q.respondentEpoch&&this.store.bindings.current(q.to)?.epoch!==q.respondentEpoch)throw new BridgeError('question_expired','问题所属对话已经改变，旧表单不能提交。');
    const key=JSON.stringify([actor.sessionId,actor.binding?.epoch??null,actor.callId]),cached=q.submissions?.[key];
    if(cached){const {questions:echo,...previous}=cached.input as Record<string,unknown>;if(!isDeepStrictEqual(previous,input))throw new BridgeError('idempotency_conflict','同一次回答不能改变内容。');return input.action!=='answer'?{...questionResult(q),...(q.formLease&&q.status==='awaiting_user'?cached.receipt as object:{}),replayed:true}:cached.receipt;}
    const late=user&&input.action==='answer'&&(q.status==='timed_out'||q.status==='awaiting_user'&&q.expiresAt<=Date.now());
    if(!late&&(!active(q)||q.expiresAt<=Date.now()))throw new BridgeError('question_expired','问题已经结束，不能提交迟到答案。');
    if(!user){
      requireMemberEnabled(this.store,peer);

      if(input.action!=='answer')requireMemberEnabled(this.store,this.store.peer(q.from));
    }
    if(!this.valid(q,user))throw new BridgeError('question_expired','问题所属房间已经更换或暂停。');
    if(q.userAudience&&(!q.userOrigin||q.userAudience!=='forward'||!this.userPort?.current(q,q.userOrigin,user)))
      throw new BridgeError('obsolete_form','原定转交问题的用户窗口已经改变。');
    if(input.action==='ask_user'||input.action==='needs_user'){
      if(input.answers&&Object.keys(input.answers).length)throw new BridgeError('invalid_upgrade','升级给用户时不能提交答案。');
      const eligibleLocal=localForm&&(q.userAudience!=='forward'||humanTurn);
      if(q.status==='awaiting_user'){
        const nativeRequestId=this.localFormRequest(q,peer,actor.turnId,eligibleLocal);
        if(nativeRequestId)return{...questionResult(q),native_request_id:nativeRequestId};
        throw new BridgeError('awaiting_user','这个问题已经在等待原生用户回答，不能重复弹表单。');
      }
      q.rationale=input.rationale;
      if(this.userPort){
        return this.store.transaction(()=>{
          const receipt=this.routeUser(q,false,eligibleLocal?peer.id:undefined);
          q.submissions={...q.submissions,[key]:{input,receipt}};this.store.saveQuestion(q);
          const nativeRequestId=this.localFormRequest(q,peer,actor.turnId,eligibleLocal);
          return nativeRequestId?{...receipt,native_request_id:nativeRequestId}:receipt;
        });
      }

      if(peer.host!=='claude'||q.format!=='codex'||!nativeQuestionAllowed(this.store,peer)){
        return this.store.transaction(()=>{const receipt=this.routeUser(q);q.submissions={...q.submissions,[key]:{input,receipt}};this.store.saveQuestion(q);return receipt;});
      }

      if(q.items.some(item=>!item.options||item.options.length<2)){q.fallback='no_options';q.rationale='claude user form needs 2-4 options per q; some q lack them';return this.finish(q,'needs_user',key,input);}
      return this.store.transaction(()=>{q.status='awaiting_user';q.formLease=randomUUID();q.formTurnId=actor.turnId;const receipt={request_id:q.id,status:q.status,form_lease:q.formLease,questions:claudeView(q)};q.submissions={...q.submissions,[key]:{input,receipt}};this.store.saveQuestion(q);this.changed(q.id);return receipt;});
    }
    if(!input.answers)throw new BridgeError('invalid_answer','作答需要完整 answers。');
    if(user&&(peer.host!=='claude'||q.status!=='awaiting_user'&&!late))throw new BridgeError('invalid_source','用户答案必须来自受控 Claude 原生升级。');
    if(!user&&q.status==='awaiting_user')throw new BridgeError('awaiting_user','正在等待受控原生提问，不接受模型代答。');
    if(!user&&Object.keys(input.answers).length!==q.items.length)throw new BridgeError('incomplete_answer','答案必须完整覆盖当前问题，不能包含其他题目。');
    const answersById=Object.fromEntries(q.items.map(item=>{
      const key=peer.host!=='claude'?item.id:item.question;
      if(!Object.hasOwn(input.answers!,key))throw new BridgeError('incomplete_answer','答案必须完整覆盖当前问题。');
      const value=input.answers![key];
      const answers=peer.host!=='claude'?z.object({answers:z.array(text).min(1)}).parse(value).answers:[text.parse(value)];
      if(!item.isOther&&answers.some(answer=>!item.options?.some(option=>option.label===answer)))throw new BridgeError('invalid_choice','该问题只接受给定选项。');
      return[item.id,{answers}];
    }));
    if(late)return this.recordLate(q,peer.host,answersById,input.annotations,true,key,input);
    q.answers=answersById;
    q.source={kind:user?'user_via_claude':'partner',host:peer.host};q.rationale=input.rationale;q.annotations=input.annotations;
    return this.finish(q,'answered',key,input);
  }
  private localFormRequest(q:PartnerQuestion,peer:Peer,turnId:string|undefined,localForm:boolean):string|undefined{
    const flow=q.userRouting;
    if(!localForm||!turnId||flow?.state!=='routed'||!flow.toolOnly||flow.origin?.peerId!==peer.id)return;
    if(q.userAudience==='forward'){
      if(flow.toolTurnId===turnId)return;
      flow.toolTurnId=turnId;this.store.saveQuestion(q);
    }
    return flow.lease;
  }
  private routeUser(q:PartnerQuestion,onHumanBoundary=false,toolMemberId?:string):Record<string,unknown>{
    const candidate=this.userPort?.resolve(q),previous=q.userRouting;
    const localTool=!!candidate&&candidate.peerId===toolMemberId;
    const presentation=candidate&&this.userPort?.presentation(q,candidate,localTool),issue=presentation?.issue;
    const origin=issue?undefined:candidate,reason=issue??'user_window_unavailable';
    const surface=presentation?.surface??previous?.surface,mod=presentation?.mod,manualReload=presentation?.manualReload,toolOnly=presentation?.toolOnly;
    const savedOrigin=candidate??previous?.origin??q.userOrigin;
    if(previous?.resumeOnHuman&&!onHumanBoundary)return questionResult(q);
    if(candidate&&presentation?.plainTextRelay){
      q.userOrigin=candidate;
      // Only the respondent can use answer_question. Other windows relay the user's decision via op.
      if(candidate.peerId!==q.to){
        q.fallback='sdk_window';
        delete q.userRouting;
        const receipt=this.finish(q,'needs_user');
        if(candidate.peerId!==q.from)this.userPort!.notify(q,receipt,candidate.peerId);
        return receipt;
      }
    }
    const plainTextRelay=!!issue&&!!candidate&&this.canRelayText(q,candidate,presentation);
    if(previous&&isDeepStrictEqual(previous.origin,savedOrigin)&&
      (previous.state==='held'&&!origin&&previous.reason===reason||previous.plainTextRelay&&plainTextRelay||q.status==='awaiting_user'&&this.userForms.has(q.id))){

      if(previous.surface!==surface||previous.mod!==mod||previous.manualReload!==manualReload||!!previous.toolOnly!==!!toolOnly){
        q.userRouting={...previous,surface,mod,manualReload,toolOnly:toolOnly?true:undefined};
        this.store.saveQuestion(q);this.changed(q.id);
      }
      return questionResult(q);
    }
    const lease=randomUUID();
    return this.saveUserRoute(q,plainTextRelay?{state:'routed',lease,origin:candidate,reason:issue,surface,plainTextRelay:true}:
      origin?{state:'routed',lease,origin,surface,...(toolOnly?{toolOnly:true}:{})}:
        {state:'held',lease,origin:savedOrigin,reason,surface,mod,manualReload,...(toolOnly?{toolOnly:true}:{})});
  }
  private canRelayText(q:PartnerQuestion,origin:UserWindowOrigin,presentation?:QuestionPresentation):boolean{
    return q.to===origin.peerId&&!!q.userOrigin&&sameUserOrigin(q.userOrigin,origin)&&!!this.userPort?.current(q,origin)&&
      (presentation?.plainTextRelay===true||q.userAudience==='forward'&&this.store.peer(origin.peerId).host!=='claude');
  }
  private relayText(q:PartnerQuestion):void{
    this.userPort?.notify(q,{...questionResult(q),questions:q.items,...(q.replaces?{question_intro:repeatIntro(q.replaces.askedAt)}:{}),
      model_text:this.store.peer(q.to).host==='claude'?
        "On the user's turn, ask all saved questions using native AskUserQuestion when supported, otherwise ask in plain text. Keep the options and free-text rules. Wait for the actual answer and relay it using answer_question. Never decide for the user.":
        'For the user in this verified window. On their next input, include question_intro if present and ask all saved questions in plain text in your reply, preserving the options and free-text rules. Wait for their actual answer, then relay it with answer_question. Do not decide for the user. Relay a new user answer via op.'},q.to);
  }
  private saveUserRoute(q:PartnerQuestion,routing:NonNullable<PartnerQuestion['userRouting']>):Record<string,unknown>{
    return this.store.transaction(()=>{
      if(routing.reason!=='native_form_interrupted'||!routing.origin||!q.userRouting?.origin||
        !sameUserOrigin(q.userRouting.origin,routing.origin))delete q.claimedForm;
      q.userRouting=routing;
      q.status=routing.plainTextRelay?'pending':routing.state==='routed'?'awaiting_user':'needs_user';q.formLease=undefined;q.formTurnId=undefined;
      this.store.saveQuestion(q);this.expireNotice(q,'问题已交由用户决定，不再请模型代答');
      const receipt=questionResult(q),room=this.room(q),pair=this.store.pairFor(q.from);
      if(!q.userOnly){
        const body=JSON.stringify({type:'nxbridge.question_result',...receipt,expires_at:displayTimestamp(q.expiresAt)});
        if(room)this.publish(room,q.to,q.from,body,'question-user-route:'+q.id+':'+routing.lease,q.messageId||undefined);
        else if(pair?.id===q.pairId)this.store.accept(pair,this.store.peer(q.to),body,'question-user-route:'+q.id+':'+routing.lease,q.messageId||undefined);
      }
      if(routing.plainTextRelay)this.relayText(q);
      this.changed(q.id);
      this.store.afterCommit('question_user_route',()=>{
        this.userForms.get(q.id)?.abort.abort();this.userForms.delete(q.id);
        if(!routing.plainTextRelay&&routing.state==='routed'&&routing.origin)this.openUserForm(q.id,routing.lease,routing.origin);
      });
      return receipt;
    });
  }
  private formRequest(q:PartnerQuestion,host:Host){
    const properties=Object.fromEntries(q.items.map(item=>{
      const values=item.options?.map(option=>option.label),choice={type:'string',minLength:1,...(!item.isOther&&values?{enum:values}:{})};
      const array=item.multiSelect&&!(host==='claude'&&item.isOther);
      return[item.id,{...(array?{type:'array',items:choice,minItems:1}:{...choice}),title:item.header,
        description:[item.question,...(item.options??[]).map(option=>`${option.label}: ${option.description}${option.preview?'\n'+option.preview:''}`)].join('\n')}];
    }));
    const asker=roomMemberName(this.store.peer(q.from)),respondent=roomMemberName(this.store.peer(q.to));
    const header=`${asker}需要你决定：${q.items[0]!.header}`;
    const intro=[header,q.replaces?repeatIntro(q.replaces.askedAt):undefined,q.rationale?`（${respondent}补充：${q.rationale}）`:undefined].filter(Boolean).join('\n');
    return{message:[intro,...q.items.map(item=>item.question)].filter(Boolean).join('\n'),question_intro:intro||undefined,
      requested_schema:{type:'object' as const,properties,required:q.items.map(item=>item.id),additionalProperties:false}};
  }
  private nativeAnswers(q:PartnerQuestion,host:Host,content:Readonly<Record<string,unknown>>){

    return Object.fromEntries(q.items.map(item=>{
      if(!Object.hasOwn(content,item.id))throw new BridgeError('incomplete_answer','答案必须完整覆盖当前问题。');
      const value=content[item.id],answers=item.multiSelect&&!(host==='claude'&&item.isOther)?z.array(text).min(1).parse(value):[text.parse(value)];
      if(!item.isOther&&answers.some(answer=>!item.options?.some(option=>option.label===answer)))
        throw new BridgeError('invalid_choice','该问题只接受给定选项。');
      return[item.id,{answers}];
    }));
  }
  private acceptNative(q:PartnerQuestion,host:Host,content:Readonly<Record<string,unknown>>,annotations?:Record<string,unknown>,key?:string,input?:unknown,notify=true){
    q.answers=this.nativeAnswers(q,host,content);
    q.rationale=undefined;
    q.annotations=host==='claude'?annotations:undefined;
    q.source={kind:'user_via_native',host};
    return this.finish(q,'answered',key,input,notify);
  }

  private claimedQuestion(peer:Peer,actor:Actor,id:string,lease:string){
    const q=this.store.questionByForm(id),form=q?.claimedForm,origin=q?.userRouting?.origin;
    if(!q||!origin||!form||form.id!==lease||actor.via||actor.sessionId!==origin.sessionId||
      actor.binding?.epoch!==origin.bindingEpoch||peer.id!==origin.peerId||!this.userPort?.current(q,origin,true))return;
    return{q,form,origin,interrupted:q.status==='needs_user'&&q.userRouting?.reason==='native_form_interrupted'};
  }
  releaseInterruptedForm(peer:Peer,actor:Actor,id:string,lease:string,reason?:'unrenderable'){
    const claim=this.claimedQuestion(peer,actor,id,lease);
    if(!claim?.interrupted||claim.q.expiresAt<=Date.now()||!this.valid(claim.q,true))return;
    if(reason==='unrenderable'){
      this.unsupportedForm(claim.q,claim.origin,peer.host);
      return{pending:false};
    }
    delete claim.q.claimedForm;
    this.store.saveQuestion(claim.q);
    return{pending:true};
  }
  recoverFormAnswer(peer:Peer,actor:Actor,id:string,lease:string,action:'accept'|'decline',content:Record<string,unknown>,annotations?:Record<string,unknown>,mod=false){
    const claim=this.claimedQuestion(peer,actor,id,lease);
    if(!claim)return;
    const {q,form,interrupted}=claim;
    if(this.room(q)){
      const ended=this.lostAuthority(q)??(q.status==='cancelled'?q.terminalReason:undefined);
      if(ended&&['room_membership_changed','origin_context_ended','origin_context_changed','respondent_context_ended','respondent_context_changed'].includes(ended)){
        const asker=!this.originCurrent(q)||ended.startsWith('origin_'),left=ended==='room_membership_changed';
        const text=(asker?'提问':'负责回答')+'的成员已'+(left?'离开房间':'更换会话')+'，这个问题已取消，你的回答没有提交。';
        throw Object.assign(new BridgeError('native_request_expired',text),{user_text:text,
          model_message:'Question cancelled. A member left or changed sessions. The answer was not submitted.'});
      }
    }
    if(!this.valid(q,true)||q.status!=='awaiting_user'&&!interrupted&&q.status!=='timed_out'&&!q.lateUserAnswer)return;
    if(action==='decline'){
      if(!interrupted||q.expiresAt<=Date.now()||form.expiresAt<=Date.now()||q.lateUserAnswer)return;
      q.terminalReason='native_form_declined';
      this.finish(q,'cancelled');
      return{applied:true};
    }
    if(!q.lateUserAnswer&&q.expiresAt>Date.now()&&q.status!=='timed_out'){
      if(!interrupted&&form.expiresAt>Date.now())return;
      this.acceptNative(q,peer.host,content,annotations);
      return {applied:true};
    }
    const first=!q.lateUserAnswer;
    this.recordLate(q,peer.host,this.nativeAnswers(q,peer.host,content),annotations,true);
    return {applied:false,recorded:true,...(first&&mod?{user_text:lateText}:{})};
  }
  private recordLate(q:PartnerQuestion,host:Host,answers:NonNullable<PartnerQuestion['answers']>,annotations:Record<string,unknown>|undefined,
    notify:boolean,key?:string,input?:unknown){
    const evidence={host,answers,...(host==='claude'&&annotations?{annotations}:{})};
    if(q.lateUserAnswer){
      if(!isDeepStrictEqual(q.lateUserAnswer,evidence))throw new BridgeError('idempotency_conflict','同一份用户意见不能重复修改。');
      return questionResult(q);
    }
    return this.store.transaction(()=>{

      const closing=waitingQuestion(q);
      q.lateUserAnswer=evidence;
      this.userPort?.clearReturn?.(q);
      if(q.replacementId){
        const next=this.store.question(q.replacementId);
        if(waitingQuestion(next)){
          next.terminalReason='original_answered';
          this.finish(next,'cancelled',undefined,undefined,false);
        }else if(next.status==='timed_out')this.withdraw(next);
      }
      const status=closing?(q.expiresAt<=Date.now()?'timed_out':'expired'):q.status;
      const receipt=this.finish(q,status,key,input,closing&&!q.userOnly&&!!this.room(q));
      if(q.userOnly)this.userPort?.cancelPendingResult?.(q);
      if(notify)this.userPort?.notify(q,receipt);
      return receipt;
    });
  }
  private unsupportedForm(q:PartnerQuestion,origin:UserWindowOrigin,host:Host){
    this.saveUserRoute(q,{state:'held',lease:randomUUID(),origin,reason:'form_shape_unsupported',surface:host==='claude'?'claude':'mcp'});
  }
  private openUserForm(id:string,lease:string,origin:UserWindowOrigin):void{
    const q=this.store.question(id),port=this.userPort;
    if(!port||q.userRouting?.lease!==lease||!active(q)||!this.valid(q)||!port.current(q,origin))return;
    const abort=new AbortController(),entry={lease,abort};this.userForms.set(id,entry);
    const host=this.store.peer(origin.peerId).host,form=this.formRequest(q,host);
    const request:NativeUserInput['request']={route:{roomId:q.pairId,memberId:q.from},kind:'form',
      message:form.message,requestedSchema:form.requested_schema,...(host==='claude'?{questionItems:q.items,questionIntro:form.question_intro}:{})};
    const settle=(decision:NativeUserDecision)=>{
      const current=this.store.question(id);
      if(this.userForms.get(id)!==entry||current.userRouting?.lease!==lease||!active(current)||!this.valid(current,true)||
        current.expiresAt<=Date.now()||!port.current(current,origin,true))throw new BridgeError('obsolete_form','原生问题表单已经失效。');
      if(decision.kind!=='form'||decision.action!=='accept'){
        if(decision.kind==='form'&&decision.action==='cancel'&&decision.unrenderable){
          this.unsupportedForm(current,origin,host);
          return;
        }
        this.finish(current,'cancelled');return;
      }
      this.acceptNative(current,host,decision.content,decision.annotations);
    };
    const questionPresentation={requestId:lease,...(q.userRouting.toolOnly?{toolOnly:true as const}:{}),
      claimState:()=>{
        const current=this.store.question(id);
        if(current.userRouting?.lease!==lease||current.status!=='awaiting_user')return{canClaim:false};
        return{canClaim:this.valid(current)&&this.enabled(current),lease:current.claimedForm};
      },
      leaseChanged:(form?:{id:string;expiresAt:number})=>{
        const current=this.store.question(id);
        if(current.userRouting?.lease!==lease||!active(current))throw new BridgeError('obsolete_form','原生问题表单已经失效。');
        current.claimedForm=form?{requestId:lease,...form}:undefined;
        this.store.saveQuestion(current);
      }};
    void Promise.resolve().then(()=>port.present({origin,request,expiresAt:q.expiresAt,signal:abort.signal,questionPresentation},settle)).catch(()=>undefined).then(decision=>{
      const current=this.store.question(id);
      if(this.userForms.get(id)!==entry||current.userRouting?.lease!==lease||!active(current))return;
      if(this.revokeIfChanged(current)||!this.enabled(current))return;
      if(!this.valid(current,true)||current.expiresAt<=Date.now()){this.finish(current,current.expiresAt<=Date.now()?'timed_out':'cancelled');return;}
      if(!port.current(current,origin,true)){this.routeUser(current);return;}
      if(!decision){
        this.saveUserRoute(current,{state:'held',lease:randomUUID(),origin,reason:'native_form_interrupted',toolOnly:current.userRouting.toolOnly,
          ...(current.userAudience==='forward'?{resumeOnHuman:Date.now()}:{})});return;
      }
      settle(decision);
    }).catch(error=>this.store.faults.failed('question_user:'+id,error)).finally(()=>{
      if(this.userForms.get(id)===entry)this.userForms.delete(id);
    });
  }
  private expireNotice(q:PartnerQuestion,reason:string):void{
    if(!q.messageId)return;
    if(this.room(q)){
      for(const delivery of this.store.rooms.deliveries(q.messageId))if(delivery.state==='accepted')
        this.store.rooms.transition(delivery,'expired',{expected:delivery,evidence:reason});
    }else{
      const message=this.store.message(q.messageId);
      if(message.state==='accepted')this.store.transition(message.id,'expired',reason);
    }
  }
  private finish(q:PartnerQuestion,status:QuestionStatus,key?:string,input?:unknown,notifyOrigin=true):Record<string,unknown>{
    if(status==='timed_out'&&(q.userAudience||q.userRouting||q.status==='awaiting_user'||q.status==='needs_user')){
      q.terminalReason='user_routing_timed_out';

      if(userWindow(q)&&!q.lateUserAnswer)q.returnEligible=true;
    }
    const result=this.store.transaction(()=>{
      q.status=status;const receipt=questionResult(q);
      if(key)q.submissions={...q.submissions,[key]:{input,receipt}};
      this.store.saveQuestion(q);
      this.expireNotice(q,'问答已结束，不再投递旧问题');
      const terminal=notifyOrigin&&q.lateUserAnswer?questionResult({...q,lateUserAnswer:undefined}):receipt;
      const body=()=>JSON.stringify({type:'nxbridge.question_result',...terminal,expires_at:displayTimestamp(q.expiresAt)});
      const room=this.room(q),pair=this.store.pairFor(q.from);
      const respondent=q.to;
      if(notifyOrigin&&room&&!this.originCurrent(q))notifyOrigin=false;
      if(notifyOrigin&&room&&status==='cancelled'&&q.terminalReason&&
        ['room_membership_changed','window_left','window_context_changed','respondent_context_changed','respondent_context_ended'].includes(q.terminalReason)){
        const message='Question cancelled. The '+(q.terminalReason.startsWith('window_')?'user window':'respondent')+
          (['room_membership_changed','window_left'].includes(q.terminalReason)?' left the room.':' changed sessions.');
        this.userPort?.notify(q,{request_id:q.id,status,model_text:message});
      }
      else if(notifyOrigin&&q.userOnly)this.userPort?.notify(q,terminal);
      else if(notifyOrigin&&respondent!==q.from&&room&&this.store.questionMemberships(q.id)?.current)
        this.publish(room,respondent,q.from,body(),'question-result:'+q.id,q.messageId||undefined);
      else if(notifyOrigin&&respondent!==q.from&&(q.format==='codex'||q.userAudience==='forward'||q.resultOwed)&&pair?.id===q.pairId&&
        (q.messageId||q.userAudience==='forward'&&q.userOrigin&&this.userPort?.current(q,q.userOrigin)))
        this.store.accept(pair,this.store.peer(respondent),body(),'question-result:'+q.id,q.messageId||undefined);
      if(notifyOrigin&&q.userAudience==='forward'&&q.to!==q.from&&this.valid(q)&&q.userOrigin&&this.userPort?.current(q,q.userOrigin))
        this.userPort.notify(q,terminal,respondent);
      this.store.afterCommit('question_form_end',()=>{
        this.userForms.get(q.id)?.abort.abort();this.userForms.delete(q.id);
      });
      return receipt;
    });this.changed(q.id);return result;
  }
  private liveQuestions():PartnerQuestion[]{return this.store.waitingQuestions();}
  cancel(peer:Peer,id:string,formLease?:string):unknown{const q=this.get(peer,id);if(formLease&&q.formLease!==formLease)throw new BridgeError('obsolete_form','原生问题表单已经失效，未取消重新投递的问题。');if(!waitingQuestion(q))return questionResult(q);return this.finish(q,'cancelled');}
  cancelTurn(peer:Peer,turnId?:string,formLease?:string):void{
    for(const q of this.liveQuestions())if(q.from===peer.id&&turnId!==undefined&&q.turnId===turnId||q.to===peer.id&&q.status==='awaiting_user'&&(turnId!==undefined&&q.formTurnId===turnId||formLease!==undefined&&q.formLease===formLease))this.cancel(peer,q.id,q.to===peer.id?q.formLease:undefined);
  }
  cancelPeer(peerId:string):void{
    for(const q of this.liveQuestions())if(q.from===peerId||q.to===peerId||routedWindow(q)?.peerId===peerId)this.finish(q,'cancelled');
  }
  rotate(rotation:ContextRotation,continued?:Set<string>):void{
    if(rotation.continuation){
      this.continueContext(rotation,continued);return;
    }
    for(const q of this.liveQuestions()){
      if(q.from===rotation.peerId){q.terminalReason='origin_context_changed';this.finish(q,'cancelled',undefined,undefined,false);(rotation.cancelledQuestions??=[]).push(q.id);}
      else if(q.to===rotation.peerId){
        if(this.room(q)||q.userAudience==='forward'){q.terminalReason='respondent_context_changed';this.finish(q,'cancelled');continue;}
        q.status='pending';q.respondentEpoch=rotation.epoch;q.formLease=undefined;q.formTurnId=undefined;q.submissions={};
        const pair=this.store.pairFor(q.from);
        if(!pair||pair.id!==q.pairId){this.finish(q,'cancelled');continue;}
        const callId='question-reoffer:'+q.id+':'+rotation.epoch,previous=this.store.message(q.messageId);

        const body=previous.callId===callId?previous.body:JSON.stringify({type:'nxbridge.question',request_id:q.id,questions:q.items,expires_at:displayTimestamp(q.expiresAt),instruction:'q from partner, asked before your context changed; deadline unchanged; answer_question: all answers, optional rationale; unsure -> escalate to user; no counter-ask'});
        if(previous.state==='accepted')this.store.transition(previous.id,'expired','回答方已切换上下文，问题在新上下文重新提供');
        q.messageId=this.store.accept(pair,this.store.peer(q.from),body,callId).id;
        this.store.saveQuestion(q);this.changed(q.id);
      }else if(routedWindow(q)?.peerId===rotation.peerId){
        q.terminalReason='window_context_changed';this.finish(q,'cancelled');
      }
    }
  }
  private continueContext(rotation:ContextRotation,continued?:Set<string>):void{
    const {peerId,oldEpoch,oldSessionId,epoch,sessionId}=rotation;
    const endpoint=this.store.endpoint(peerId);
    const refresh=(origin:UserWindowOrigin|undefined)=>origin&&endpoint?.bindingEpoch===epoch&&origin.peerId===peerId&&
      origin.sessionId===oldSessionId&&origin.bindingEpoch===oldEpoch?{...origin,sessionId,bindingEpoch:epoch,endpointEpoch:endpoint.epoch}:origin;

    const expired=rotation.pairId?this.store.timedOutUserQuestions(rotation.pairId):[];
    for(const q of [...this.liveQuestions(),...expired]){
      if(q.pairId!==rotation.pairId||this.store.questionMemberships(q.id)?.current===false||q.from!==peerId&&q.to!==peerId&&q.userOrigin?.peerId!==peerId&&q.userRouting?.origin?.peerId!==peerId)continue;
      if(q.from===peerId){
        if(q.originEpoch&&q.originEpoch!==oldEpoch||q.originSession&&q.originSession!==oldSessionId)continue;
        q.originEpoch=epoch;q.originSession=sessionId;q.turnId=undefined;q.toolUseId=undefined;
      }
      if(q.to===peerId){
        if(q.respondentEpoch&&q.respondentEpoch!==oldEpoch||q.respondentSession&&q.respondentSession!==oldSessionId)continue;
        q.respondentEpoch=epoch;q.respondentSession=sessionId;
      }
      const origin=refresh(q.userOrigin),formOrigin=refresh(q.userRouting?.origin),reroute=origin!==q.userOrigin||formOrigin!==q.userRouting?.origin;
      q.userOrigin=origin;
      if(q.taskUser?.kind==='unique')q.taskUser={...q.taskUser,origin:refresh(q.taskUser.origin)!};
      if(q.status==='timed_out'){
        if(q.userRouting)q.userRouting.origin=formOrigin;
        if(reroute){delete q.claimedForm;delete q.formLease;}
        this.store.saveQuestion(q);
        continue;
      }
      if(q.to===peerId||reroute){
        delete q.claimedForm;
        q.formLease=undefined;q.formTurnId=undefined;q.submissions=undefined;
        if(reroute&&q.userRouting&&q.userAudience!=='inline'){
          q.status='needs_user';q.userRouting={state:'held',lease:randomUUID(),origin:formOrigin??origin,
            reason:'native_form_interrupted',resumeOnHuman:rotation.at,toolOnly:q.userRouting.toolOnly,surface:q.userRouting.surface};
        }else if(q.status==='awaiting_user'){
          q.status='pending';
          if(q.userAudience==='inline')q.inlineExpiresAt=q.expiresAt;
        }
        this.store.afterCommit('question_continued',()=>{
          this.userForms.get(q.id)?.abort.abort();this.userForms.delete(q.id);
        });
      }
      this.store.saveQuestion(q);this.changed(q.id);
      if(continued)this.store.afterCommit('question_continued_at_startup',()=>continued.add(q.id));
    }
  }
  endContext(peerId:string):void{
    for(const q of this.liveQuestions()){
      if(q.from===peerId){q.terminalReason='origin_context_ended';this.finish(q,'cancelled',undefined,undefined,false);}
      else if(q.to===peerId&&(this.room(q)||q.userAudience==='forward')){q.terminalReason='respondent_context_ended';this.finish(q,'cancelled');}
      else if(routedWindow(q)?.peerId===peerId){q.terminalReason='window_context_changed';this.finish(q,'cancelled');}
      else if(q.to===peerId&&q.status==='awaiting_user'){q.status='pending';q.formLease=undefined;q.formTurnId=undefined;q.submissions={};this.store.saveQuestion(q);this.changed(q.id);}
    }
  }
  private enabled(q:PartnerQuestion):boolean{
    const window=routedWindow(q);
    return memberEnabled(this.store,this.store.peer(q.from))&&memberEnabled(this.store,this.store.peer(q.to))&&
      (!window||window.peerId===q.from||window.peerId===q.to||memberEnabled(this.store,this.store.peer(window.peerId)));
  }
  recover(planned=false,continued?:ReadonlySet<string>):void{
    for(const q of this.store.questions(true))this.store.faults.sync('question_recover:'+q.id,()=>this.store.transaction(()=>{
      if(this.revokeIfChanged(q)||!this.enabled(q)&&!q.claimedForm)return;
      if(q.userAudience==='forward'||q.claimedForm){
        const origin=q.userRouting?.origin??q.userOrigin;
        if(q.status==='awaiting_user'&&origin){
          this.saveUserRoute(q,{state:'held',lease:randomUUID(),origin,reason:'native_form_interrupted',resumeOnHuman:Date.now(),toolOnly:q.userRouting?.toolOnly});
        }
        return;
      }
      if(!planned&&!continued?.has(q.id)){q.terminalReason='broker_restarted';this.finish(q,'expired');}
    }));
  }
  markHandoff(generation:string,updateId:string):void{this.store.setSetting('questionContinuity',{generation,updateId});}
  recoverAfterStart(continued?:ReadonlySet<string>):void{
    const planned=this.store.transaction(()=>{
      const marker=this.store.setting<{generation:string;updateId:string}>('questionContinuity');
      if(!marker)return false;
      this.store.setSetting('questionContinuity',null);return true;
    });
    this.recover(planned,continued);
    if(planned||continued?.size)this.sweep();
  }
  pauseWaiters():void{
    if([...this.waiters.values()].some(list=>[...list].some(waiter=>!waiter.handoff)))throw new BridgeError('handoff_legacy_wait','旧版调用正在等待问题结果，协调器更新已延后。');
    this.waitingPaused=true;
    for(const list of [...this.waiters.values()])for(const waiter of [...list])waiter.finish(handoffRetry());
  }
  resumeWaiters():void{this.waitingPaused=false;}
  stopWaiters():void{
    this.waitingPaused=true;
    for(const list of [...this.waiters.values()])for(const waiter of [...list])waiter.finish(new BridgeError('stopping','协调器正在关闭，问题等待已结束。'));
    for(const form of this.userForms.values())form.abort.abort();this.userForms.clear();
  }
  sweep():void{
    const waiting=this.liveQuestions();
    for(const q of waiting)this.store.faults.sync('question_sweep:'+q.id,()=>this.store.transaction(()=>{
      if(this.revokeIfChanged(q)||!this.enabled(q))return;
      if(!this.room(q)&&!this.valid(q,true))this.finish(q,'cancelled');
      else if(q.expiresAt<=Date.now())this.finish(q,'timed_out',undefined,undefined,q.status!=='needs_user'||!!this.room(q));
      else if(q.userAudience==='inline'&&(q.inlineExpiresAt??0)<=Date.now()){
        q.status='needs_user';q.userRouting={state:'held',lease:randomUUID(),reason:'native_form_interrupted'};
        this.store.saveQuestion(q);this.changed(q.id);
      }
    }));
    for(const q of waiting){
      if(!q.userRouting||!waitingQuestion(q))continue;

      if(q.userOnly&&!q.userAudience&&!this.userForms.has(q.id))continue;
      if(q.userAudience&&q.userAudience!=='forward')continue;
      if(!this.valid(q))continue;
      if(!this.enabled(q)||q.expiresAt<=Date.now())continue;
      if(q.userRouting?.plainTextRelay&&q.userRouting.origin&&this.userPort?.current(q,q.userRouting.origin))continue;
      if(q.userRouting?.reason==='form_shape_unsupported')continue;
      if(q.userRouting?.reason==='native_form_unavailable'&&(!q.userOrigin||!this.userPort?.current(q,q.userOrigin)))continue;
      if(q.userRouting?.resumeOnHuman){
        if(q.userRouting.reason==='native_form_interrupted'||q.userOrigin&&this.userPort?.current(q,q.userOrigin))continue;
        q.userRouting={state:'held',lease:randomUUID(),reason:'user_window_unavailable'};
        this.store.saveQuestion(q);this.changed(q.id);continue;
      }
      if(q.userAudience==='forward'&&q.status==='needs_user'&&
        !['window_form_unavailable','native_form_unavailable'].includes(q.userRouting?.reason??''))continue;
      const origin=q.userRouting?.origin;
      if(q.status==='awaiting_user'&&origin&&this.userForms.has(q.id)&&this.userPort?.current(q,origin))continue;
      this.routeUser(q);
    }
  }
  async wait(peer:Peer,id:string,handoff=false,stopOnUserRouting=false,suspendOnDisable=true):Promise<Record<string,unknown>>{
    if(this.waitingPaused)throw handoffRetry();
    const q=this.get(peer,id);
    const result=(current:PartnerQuestion)=>{
      const view=this.memberView(current);
      if(!active(current)||this.enabled(current))return view;
      if(peer.id===current.from&&current.format==='claude'&&!this.room(current)&&!current.resultOwed){
        current.resultOwed=true;this.store.saveQuestion(current);
      }
      return {...view,wait_suspended:'member_disabled',
        next_step:`A member is disabled. Request ${id} is saved with its original deadline. Continue independent work. Don't repeat the question.`};
    };
    if(!active(q)||suspendOnDisable&&!this.enabled(q)||stopOnUserRouting&&q.userRouting?.state==='routed')return result(q);
    await new Promise<void>((resolve,reject)=>{
      const waiter={handoff,finish:(error?:BridgeError)=>{clearTimeout(timer);listeners.delete(waiter);if(!listeners.size)this.waiters.delete(id);if(error)reject(error);else resolve();}};
      const timer=setTimeout(waiter.finish,this.enabled(q)?Math.min(QUESTION_POLL_HOLD_MS,q.expiresAt-Date.now()):QUESTION_POLL_HOLD_MS);
      const listeners=this.waiters.get(id)??new Set();listeners.add(waiter);this.waiters.set(id,listeners);
    });return result(this.get(peer,id));
  }
  private changed(id:string):void{this.store.afterCommit('question_changed',()=>{for(const waiter of [...(this.waiters.get(id)??[])])waiter.finish();});}
}

const handoffRetry=()=>new BridgeError('handoff_retry','协调器正在交接，请重连后继续等待同一问题。');
