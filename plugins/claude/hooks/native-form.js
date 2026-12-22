import { modelMessage } from './errors.js';
import { observeFormOutcome } from './mod-control.js';

let pending;



const hostRejection=result=>{
  if(result?.isError!==true)return undefined;
  const text=[result.text,result.result].find(value=>typeof value==='string'&&value);
  return text&&/InputValidationError/.test(text)?text:undefined;
};



export async function nativeForm($, questions, { timeoutMs, plainSingle = false } = {}) {
  const first=questions[0];
  if(!first)throw Object.assign(new Error('native form has no questions'),{model_message:'native form returned no full answers'});
  if(pending)throw new Error('nxbridge native form already open');
  const state={questions,claimed:false,result:undefined,...(Number.isFinite(timeoutMs)&&timeoutMs>0?{timeoutMs}:{})};
  pending=state;
  try{
    state.sessionId=await $.session.id();
    if(pending!==state)throw Error('origin context changed');
    let answer;
    try{answer=await $.ui.ask(first.question,{header:first.header,options:first.options?.map(option=>option.label),...(first.multiSelect?{multiSelect:true}:{})});}
    catch(error){if(state.claimed&&!state.result)throw error;}
    if(pending!==state&&!state.result)throw Error('origin context changed');

    if(state.claimed||typeof answer==='string')observeFormOutcome(true);
    else if(!state.result)observeFormOutcome(false);
    const rejected=hostRejection(state.result);
    if(rejected!==undefined)throw Object.assign(new Error('native form rejected by host'),{code:'native_form_rejected',model_message:rejected});

    if(!state.result&&plainSingle&&typeof answer==='string'&&answer.trim())
      return{result:{answers:{[first.question]:answer}}};
    if(!state.result)throw Object.assign(new Error('native form result unavailable'),{
      ...(state.claimed?{}:{code:'native_form_incomplete'}),model_message:'native form returned no full answers',
    });
    return state.result;
  }finally{if(pending===state)pending=undefined;}
}

export function isNativeForm(e){return pending?.claimed===true&&!e.agentId&&e.tool_use_id===pending.toolUseId&&e.questions?.[0]?.question===pending.questions[0].question;}
export function nativeFormOpen(){return pending!==undefined;}
export function resetNativeForm(){pending=undefined;}

export async function nativeFormCall($,e,next){
  const state=pending;
  if(!state||state.claimed||e.agentId||e.questions?.[0]?.question!==state.questions[0].question||await $.session.id()!==state.sessionId||pending!==state)return next(e);
  state.claimed=true;
  state.toolUseId=e.tool_use_id;
  if(!state.timeoutMs){state.result=await next({...e,questions:state.questions});return state.result;}
  const stop=new AbortController();
  try{
    const answered=await Promise.race([next({...e,questions:state.questions}).then(result=>({result})),$.clock.sleep(state.timeoutMs,{signal:stop.signal}).then(()=>undefined,()=>undefined)]);
    if(!answered)return{deny:'nxbridge native form timed out'};
    state.result=answered.result;return state.result;
  }finally{stop.abort();}
}

export function nativeFormFailure($,e,next){return pending&&!e.agentId&&e.questions?.[0]?.question===pending.questions[0].question?{deny:'nxbridge native form unavailable: '+modelMessage(next.error)}:next(e);}
