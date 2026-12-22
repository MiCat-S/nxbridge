import type {Server} from '@modelcontextprotocol/sdk/server/index.js';
import {supportsMcpForm} from './native-request.js';
import type {RequestOptions} from '@modelcontextprotocol/sdk/shared/protocol.js';
import {ElicitRequestFormParamsSchema} from '@modelcontextprotocol/sdk/types.js';
import {z} from 'zod';
import {HOST_METADATA} from '../../shared/host-metadata.js';
import type {RoomFormationPlan} from '../../shared/room-formation.js';
import {modelProfileEffortJson,modelProfileSchema} from '../../broker/profiles/partner-profile.js';
import {shouldRefreshFormation,formationHoldText,formationQuestions,formationReceiptModel,formationStateText,priorFormationPrompt} from '../room-formation-view.js';
import {confirmFormation,formationCode,type FormationDisplay,type FormationOutcome,type FormationRequired,type FormationRpc} from '../room-formation-confirm.js';
import {errors} from './model-error.js';

const profiles=z.object({claude:modelProfileSchema.optional(),
  codex:modelProfileSchema.extend({service_tier:z.string().min(1).optional()}).optional(),
  agy:modelProfileSchema.optional()});
export const formationChooseInput=z.object({mode:z.enum(['form','grow']).optional(),plan_id:z.string().min(1).optional(),
  profiles:profiles.optional(),lease_id:z.never().optional(),selections:z.never().optional()});
const profileFields={type:'object',properties:{model:{type:'string'},effort:modelProfileEffortJson},
  additionalProperties:false};
export const formationChooseProperties={
  mode:{type:'string',enum:['form','grow'],description:'form a room or explicitly add currently eligible hosts to the existing room'},
  plan_id:{type:'string',description:'continue this pending room plan and keep its existing draft'},
  profiles:{type:'object',properties:{claude:profileFields,codex:{...profileFields,
    properties:{...profileFields.properties,service_tier:{type:'string'}}},agy:profileFields},additionalProperties:false},
};

export function formationNeeded(value:unknown):value is FormationRequired{
  return !!value&&typeof value==='object'&&'status' in value&&value.status==='formation_required';
}

const terminalRequired=(plan:RoomFormationPlan)=>plan.status==='pending'&&plan.reason_code==='formation_form_unavailable';

function blockedMessage(plan:RoomFormationPlan,state?:string):string{

  const unavailable=plan.slots.filter(slot=>slot.mode==='unavailable');
  const messages=unavailable.map(({host,reason_code,status_text})=>{
    const label=HOST_METADATA[host].label;
    if(status_text)return `${label} is unavailable. ${status_text.en}`;
    if(reason_code==='workspace_untrusted')return `Open ${label} in this project and review the workspace trust prompt.`;
    return `${label} is unavailable (${formationHoldText(reason_code,'en')}).`;
  });
  const overall=state??plan.status_text?.en,code=plan.reason_code;
  if(overall)messages.unshift(overall);
  else if(code&&code!=='formation_pending'&&!unavailable.some(slot=>slot.reason_code===code))
    messages.unshift(`Room formation is pending. ${formationHoldText(code,'en')}.`);
  return messages.join(' ');
}

export async function prepareMcpFormation(input:z.infer<typeof formationChooseInput>,rpc:FormationRpc):Promise<FormationOutcome|undefined>{
  try{
    const {plan_id,mode,profiles}=input;
    const {service_tier,...codex}=profiles?.codex??{};
    const requested_profiles=profiles?{...profiles,...(profiles.codex?{codex:{...codex,...(service_tier!==undefined?{serviceTier:service_tier}:{})}}:{})}:undefined;
    if(!plan_id)return await rpc<FormationOutcome>('room.formation.prepare',{...(mode?{mode}:{}),...(requested_profiles?{requested_profiles}:{})});
    const plan=await rpc<RoomFormationPlan>('room.formation.get',{plan_id});
    if(plan.status==='queued'||plan.status==='blocked')return {...plan,pending_plan:true};

    if(terminalRequired(plan)&&!requested_profiles)return plan;
    if(!shouldRefreshFormation(plan,requested_profiles))return plan;
    return await rpc<RoomFormationPlan>('room.formation.refresh',{plan_id,version:plan.version,
      ...(requested_profiles?{requested_profiles}:{})});
  }catch(error){
    if(formationCode(error)!=='unknown_method'||Object.keys(input).length)throw error;
    return undefined;
  }
}

export async function elicitRoomFormation(server:Pick<Server,'getClientCapabilities'|'elicitInput'>,initial:FormationOutcome,
  rpc:FormationRpc,options:Pick<RequestOptions,'signal'|'relatedRequestId'>,memberId:string|undefined,fromSend=false,agyForeground=false){
  if(initial.status==='formation_current')return initial;
  const pendingDraft=initial.pending_draft===true;
  const pendingPlan=initial.pending_plan===true||pendingDraft||
    formationNeeded(initial)&&initial.reason_code==='formation_pending';
  const earlier=fromSend&&pendingPlan;
  const draftPrompt=pendingPlan?priorFormationPrompt(pendingDraft,fromSend):'';
  const initialPlan=formationNeeded(initial)?initial.plan:initial;

  const display:FormationDisplay|undefined=!fromSend&&!agyForeground&&!initialPlan.form_unavailable&&!terminalRequired(initialPlan)&&supportsMcpForm(server)?async(plan,expiresAt,retryNotice)=>{
    const timeout=expiresAt-Date.now();
    if(timeout<=0||options.signal?.aborted)return{action:'dismiss'};
    const questions=formationQuestions(plan),skip='skip_formation';
    const management=plan.status==='queued'||plan.status==='blocked';
    const form=ElicitRequestFormParamsSchema.parse({mode:'form',message:management?formationStateText(plan,'zh'):
      [draftPrompt||(!fromSend&&plan.draft_pending?priorFormationPrompt(true):''),retryNotice,'请选择这个房间要使用的会话。'].filter(Boolean).join('\n'),requestedSchema:management?{
      type:'object',required:['action'],properties:{action:{type:'string',title:'组队计划',oneOf:[
        {const:'keep',title:'保留计划'},{const:'cancel',title:'取消计划'},{const:'repick',title:'重新核对成员'},
      ]}},
    }:{
      type:'object',required:questions.map(({slot})=>slot.slot_id),
      properties:Object.fromEntries(questions.map(({slot,title,options})=>[slot.slot_id,{type:'string',title,
        oneOf:[...options.map(option=>({const:option.key,title:option.label+(option.description?' · '+option.description:'')})),
          {const:skip,title:'这次先不组房间'}]}])),
    }});
    try{
      const result=await server.elicitInput(form,{...options,timeout,maxTotalTimeout:timeout});
      if(options.signal?.aborted||Date.now()>=expiresAt)return{action:'dismiss'};
      if(management){
        return result.action==='accept'&&result.content?.action==='cancel'?{action:'decline'}:
          result.action==='accept'&&result.content?.action==='repick'?{action:'repick'}:{action:'dismiss'};
      }

      if(result.action==='accept'&&questions.some(({slot})=>result.content?.[slot.slot_id]===skip))return{action:'decline'};
      return result.action==='accept'&&result.content?{action:'accept',content:result.content}:{action:'dismiss'};
    }catch{return{action:'dismiss'};}
  }:undefined;
  const manage=!fromSend&&pendingPlan;
  let {plan,receipt,reason}=await confirmFormation(initialPlan,rpc,'mcp',
    options.signal?.aborted?undefined:display,manage,earlier).catch(error=>{
      if(earlier&&formationCode(error)==='formation_draft_rejected')
        error.model_message=(error.model_message??error.code)+' This failure concerns the earlier draft. Your latest message was neither sent nor queued.';
      throw error;
    });
  const skipped=earlier?' Your latest message was neither sent nor queued.':'';
  const prior={...(pendingPlan?{pending_plan:true}:{}),...(pendingDraft?{pending_draft:true}:{}),
    ...(earlier?{new_message_sent:false,new_message_queued:false}:{})};
  let typed:'typed_pending'|'unavailable'|undefined;
  if(!fromSend&&agyForeground&&!options.signal?.aborted&&!terminalRequired(plan)&&(reason==='unavailable'&&plan.slots.some(slot=>slot.mode==='choose')||
      manage&&(plan.status==='queued'||plan.status==='blocked'))){
    const {plan_id,version}=plan;
    try{
      const reply=await rpc<{status:string}>('agy.foreground.formation',{plan_id,version});
      if(reply.status==='typed_pending')typed=reply.status;
    }catch{

      const latest=await rpc<RoomFormationPlan>('room.formation.get',{plan_id}).catch(()=>undefined);
      if(latest){plan=latest;receipt=latest.receipt;}
      if(latest&&latest.version!==version)reason='changed';
      else if(!options.signal?.aborted&&(!latest||['pending','queued','blocked'].includes(latest.status)))
        typed='unavailable';
    }
  }

  const terminal=plan.terminal_command??(memberId?`nxbridge room form --member ${memberId} --plan ${plan.plan_id}`:'nxbridge room form --member <member_id>');
  const needsTerminal=terminalRequired(plan);
  if(needsTerminal)reason='unavailable';

  const {slots:_slots,form_unavailable:_unavailable,...summary}=plan;
  const retained=plan.status==='queued'||plan.status==='blocked';
  const management=retained&&manage&&!display&&!agyForeground?plan.terminal_command:undefined;
  if(retained&&!management)delete summary.terminal_command;
  const visible=display&&!needsTerminal&&!plan.form_unavailable?plan:summary;
  const draftState=(pendingDraft?' The earlier draft stays pending.':'')+(earlier?skipped:fromSend?' The draft has not been sent.':'');
  if(typed&&!needsTerminal){
    const message=typed==='typed_pending'?
      'The user can answer the numbered choices in this Gemini window. End this turn and wait for their input. Never select or submit answers yourself.':
      `This window could not open the room choices. The user can review the same plan in a terminal window they can see and type in with \`${terminal}\`.`;
    return{status:plan.status==='pending'?'formation_required':plan.status,plan:visible,...prior,reason:typed,
      message:[formationStateText(plan,'en'),message].filter(Boolean).join(' ')+draftState};
  }
  if(receipt)return earlier?{status:pendingDraft?'formation_previous_draft':'formation_previous_plan',receipt,
    new_message_sent:false,new_message_queued:false,
    message:formationReceiptModel(receipt,pendingDraft)+' Your latest message was neither sent nor queued. Send it again if still needed.'}:
    {...receipt,message:formationReceiptModel(receipt,pendingDraft)};
  const state=formationStateText(plan,'en');
  if(state&&plan.status!=='pending'){
    const optional=management?` The user can optionally keep, cancel or re-check this plan in a terminal window they can see and type in with \`${management}\`.`:'';
    return{status:plan.status,plan:visible,message:state+skipped+optional,...(earlier?{new_message_sent:false,new_message_queued:false}:{})};
  }
  if(plan.status==='cancelled')return{status:'formation_cancelled',plan:visible,message:'The user declined room formation.'+
    (earlier&&pendingDraft?' The earlier draft was cancelled.':fromSend&&!earlier?' The draft was not sent.':'')+skipped};
  if(plan.status==='expired')return{status:'formation_expired',plan:visible,message:'The room plan expired. A fresh send creates a new plan.'+skipped};
  const message=fromSend&&plan.status==='pending'&&!needsTerminal&&reason!=='blocked'?
    `Room formation is pending. The user can review the plan in a terminal window they can see and type in with \`${terminal}\`.`:
    needsTerminal&&plan.status_text?.en?
    plan.status_text.en+(plan.terminal_command&&!plan.status_text.en.includes(plan.terminal_command)?' `'+plan.terminal_command+'`':''):
    reason==='unavailable'&&(agyForeground||!plan.slots.some(slot=>slot.mode==='choose'))?'The room plan remains pending.':
    reason==='unavailable'?`This window cannot show the native form. The user can confirm the same plan in a terminal window they can see and type in with \`${terminal}\`.`:
    reason==='blocked'?blockedMessage(plan,state):
    reason==='candidate_not_ready'?errors.formation_candidate_not_ready:
    reason==='held'?'A native form is already open for this plan.':
    reason==='changed'?'The plan changed while the form was open. Use choose_partner with this plan ID to review the current choices.':
    reason==='dismissed'?plan.terminal_command?
      `Still no choice. Do not reopen automatically. The user can continue in a terminal window they can see and type in with \`${plan.terminal_command}\`.`:
      'No choice received. Ask in chat whether to reopen this plan once with choose_partner. Only the user may pick in the form.':
    'Room formation is pending.';
  return{status:'formation_required',plan:visible,...(reason?{reason}:{}),...prior,
    message:message+draftState};
}
