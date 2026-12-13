import type {Actor} from '../../types.js';
import type {RoomFormationLeaseRef,RoomFormationPlan,RoomFormationPlanRef} from '../../shared/room-formation.js';
import {BridgeError} from '../../shared/errors.js';
import {blockedFormation,formationQuestions,formationStateText} from '../../integration/room-formation-view.js';
import type {RoomFormation} from './formation.js';


export const AGY_TYPED_PROOF=Symbol('agy-typed-formation');

export interface TypedFormation extends RoomFormationPlanRef,RoomFormationLeaseRef {
  kind:'formation';
  expiresAt:number;
  title:string;
  items:{question:string;options:{label:string;description?:string}[]}[];

  slots:{slot_id:string;keys:string[]}[];
}

const management=(plan:RoomFormationPlan)=>plan.status==='queued'||plan.status==='blocked';
const obsolete=(error:unknown)=>error instanceof BridgeError&&
  ['formation_expired','formation_changed','formation_lease_changed','formation_choice_not_required','idempotency_conflict'].includes(error.code);

async function promptFor(formation:RoomFormation,actor:Actor,current:RoomFormationPlan,priorLease?:string):Promise<TypedFormation|undefined>{
  if(!management(current)&&(current.status!=='pending'||blockedFormation(current)||!current.slots.some(slot=>slot.mode==='choose')))return;
  const {plan,plan_id,version,lease_id,expires_at}=await formation.claim(actor,current,AGY_TYPED_PROOF,priorLease);
  const base={kind:'formation' as const,plan_id,version,lease_id,expiresAt:expires_at};
  if(management(plan))return{...base,title:'管理组队计划：',slots:[],items:[{
    question:[formationStateText(plan,'zh'),'要怎么处理这份计划？'].filter(Boolean).join('\n'),
    options:[{label:'保留计划'},{label:'取消计划'},{label:'重新核对成员'}],
  }]};
  const questions=formationQuestions(plan);
  return{...base,title:'选择要加入房间的会话：',
    items:questions.map(({title,options},index)=>({
      question:(index===0&&plan.draft_pending?'组好房间后只会发送原草稿，后来的消息没有发出，也没有排队。\n':'')+title,
      options:options.map(({label,description})=>({label,description})),
    })),
    slots:questions.map(({slot,options})=>({slot_id:slot.slot_id,keys:options.map(option=>option.key)}))};
}

export async function openTypedFormation(formation:RoomFormation,actor:Actor,plan_id:string,version:number):Promise<TypedFormation|undefined>{
  const plan=formation.inspect(actor,plan_id);
  if(plan.version!==version)return;
  return promptFor(formation,actor,plan);
}

type Result='done'|'cancelled'|'stale'|TypedFormation;

async function review(formation:RoomFormation,actor:Actor,plan:RoomFormationPlan,prompt:TypedFormation):Promise<Result>{
  const fresh=await formation.refresh(actor,plan,undefined,prompt.slots.length?prompt.lease_id:undefined);
  if(fresh.status!=='pending'||blockedFormation(fresh))return 'stale';
  if(fresh.slots.some(slot=>slot.mode==='choose'))return await promptFor(formation,actor,fresh,prompt.lease_id)??'stale';

  if(prompt.slots.length)return 'stale';
  await formation.submit(actor,fresh);
  return 'done';
}

export async function answerTypedFormation(formation:RoomFormation,actor:Actor,prompt:TypedFormation,choices:number[][]|undefined):Promise<Result>{
  if(prompt.expiresAt<=Date.now())return 'stale';
  if(choices&&(choices.length!==prompt.items.length||prompt.items.some(({options},i)=>{
    const entry=choices[i];
    return entry?.length!==1||!Number.isInteger(entry[0])||!options[entry[0]!];
  })))return 'stale';
  const {plan_id,version,lease_id,slots}=prompt,lease={plan_id,lease_id};
  try{
    if(!choices||!slots.length&&choices[0]![0]===1){
      const result=await formation.cancel(actor,lease,AGY_TYPED_PROOF);
      return result.status==='cancelled'?'cancelled':'done';
    }
    if(!slots.length){
      if(choices[0]![0]===0){await formation.release(actor,lease);return 'done';}
      const reopened=await formation.cancel(actor,lease,AGY_TYPED_PROOF,true);
      return reopened.status==='pending'?await review(formation,actor,reopened,prompt):'done';
    }
    const selections=Object.fromEntries(slots.map(({slot_id,keys},i)=>[slot_id,keys[choices[i]![0]!]!]));
    await formation.submit(actor,{plan_id,version},{...lease,version,selections},AGY_TYPED_PROOF);
    return 'done';
  }catch(error){

    if(!obsolete(error)&&!(error instanceof BridgeError&&error.code==='formation_candidate_not_ready'))throw error;
    try{
      const current=formation.inspect(actor,plan_id);
      if(current.status!=='pending')return 'stale';
      if(current.version!==version||error instanceof BridgeError&&error.code==='formation_lease_changed')
        return await promptFor(formation,actor,current,lease_id)??'stale';
      return await review(formation,actor,current,prompt);
    }catch(retryError){
      if(obsolete(retryError))return 'stale';
      throw retryError;
    }
  }
}
