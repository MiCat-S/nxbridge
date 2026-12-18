import {call,captureContext,currentContext,isCurrentContext,isOff,noteReceiptFailure} from './mod-control.js';
import {progress} from './progress.js';
import {hasPendingTurnReceipts,observedTurnFloor,persistReceipts,restoreTerminal,terminalReceipt,turnReceipts,turnScope,turnStarted} from './turn-state.js';

export const receiptCause=state=>state.cause;
export async function receipt($,operation,payload,state){
  if(state?.retired||!isCurrentContext(payload.context))return false;
  const health=operation==='state'&&['ready','paused'].includes(payload.state)&&payload.context?.nativeHealth;
  const ticket=state?.begin();
  let epoch=payload.context.binding?.epoch,scope=turnScope(payload.context);
  const onFirstBinding=context=>{epoch=context.binding.epoch;scope=turnScope(context);};
  const current=()=>!state?.retired&&isCurrentContext(payload.context)&&epoch===payload.context.binding?.epoch&&scope===turnScope(payload.context);
  let ok=false;
  try{
    await call($,operation,epoch?payload:{...payload,onFirstBinding});
    if(!current())return false;
    ok=true;return true;
  }catch(error){
    if(!state||!current())return false;
    state.failed(error);
    if(state.text)$.ui.status(state.text);
    noteReceiptFailure(operation,error,state.failures,payload.context);
    return false;
  }finally{
    try{if(health?.terminal&&current())await terminalReceipt($,payload.context,health,ok);}
    finally{state?.finish(ticket,ok&&current());}
  }
}


async function send($,context,health,kind,state,fields,initial=false){
  const local=turnReceipts(health),entry=local[kind];
  if(!entry||entry.sending)return;
  entry.sending=true;
  const scope=entry.scope;
  if(initial&&scope)await persistReceipts($,context,health);
  if(!isCurrentContext(context)||context.nativeHealth!==health||local[kind]!==entry)return;
  const stale=()=>isOff()||entry.scope&&(entry.scope!==turnScope(context)||(observedTurnFloor(context)?.floor??0)!==health.turnFloor);
  const wait=kind==='wait';
  const fault=state?.fault;
  const ok=stale()||wait&&health.terminal||await receipt($,wait?'state':'prompt',{context,
    ...(scope?{turnScope:scope}:{}),...(wait?{state:local.waits.size?'needsHuman':'busy',waitRevision:health.waitRevision}:fields)},state);
  entry.sending=false;
  if(!isCurrentContext(context)||context.nativeHealth!==health||local[kind]!==entry)return;

  const expired=stale();
  if(ok||!entry.scope||expired){
    local[kind]=undefined;
    if(ok&&!expired&&!(wait&&health.terminal)&&state&&fault===state.fault&&entry.scope===turnScope(context))state.recovered(state.revision);
    if(entry.scope)await persistReceipts($,context,health);
  }
  return ok;
}
export async function resumePrompt($,context,state,{turnId,entry,...human}){
  const health=context.nativeHealth;
  if(!turnId||health?.turnId!==turnId)return;

  if(health.turnSeq===undefined)await turnStarted(health);
  if(await captureContext($)!==context||context.nativeHealth!==health||isOff()||!entry.current()||
    entry.floor!==undefined&&entry.floor!==health.turnFloor)return;
  turnReceipts(health).prompt={scope:entry.scope??turnScope(context)};
  if(!await send($,context,health,'prompt',state,human,true))return;

  if(!turnScope(context)&&context.nativeHealth===health&&(health.terminal||health.state==='needsHuman'))
    await receipt($,'state',{state:health.completion==='interrupted'?'paused':health.state==='needsHuman'?'needsHuman':'ready',context},state);
}
export async function retryTurnReceipts($,context,state){
  if(isOff())return;
  await restoreTerminal($,context);
  const health=context.nativeHealth;
  if(!health||!isCurrentContext(context)||!hasPendingTurnReceipts(context))return;
  await send($,context,health,'prompt',state);
  await send($,context,health,'wait',state);
}


async function changeWait($,context,health,id,opening,state,defer=false){
  if(!isCurrentContext(context)||context.nativeHealth!==health||health.terminal)return;
  const local=turnReceipts(health);
  if(local.waits.has(id)===opening)return;
  if(opening)local.waits.add(id);else local.waits.delete(id);
  health.waitRevision=(health.waitRevision??0)+1;
  const waiting=local.waits.size>0;
  progress(context,health.turnId,waiting?'human':'resume',undefined,!waiting);
  const scope=health.turnSeq===undefined?undefined:turnScope(context);
  local.wait={scope};
  if(defer&&scope)await persistReceipts($,context,health);
  else await send($,context,health,'wait',state,undefined,true);
}
export async function requestPermission($,context,turnId,toolId,state){
  const health=context.nativeHealth;
  if(!health||health.turnId!==turnId)return;

  await changeWait($,context,health,toolId?'tool:'+toolId:'unknown:'+(health.waitRevision??0),true,state);
}
export async function finishPermission($,context,toolId,state){
  const health=context.nativeHealth;
  if(health?.waitRevision&&toolId)await changeWait($,context,health,'tool:'+toolId,false,state);
}
export async function withHumanWait($,context,run,signal){
  if(!context||isOff())return run();
  const health=context.nativeHealth,scope=turnScope(context);
  const id='form:'+(health?.waitRevision??0);
  if(health)await changeWait($,context,health,id,true);
  else await receipt($,'state',{state:'needsHuman',context});
  try{return await run();}
  finally{
    if(!health){
      if(!context.nativeHealth)await receipt($,'state',{state:'busy',context});
    }else if(isCurrentContext(context))await changeWait($,context,health,id,false,undefined,signal?.aborted);
    else{

      const next=currentContext();
      if(next&&scope&&turnScope(next)===scope&&context.binding?.epoch===next.binding?.epoch){
        await restoreTerminal($,next);
        const active=next.nativeHealth;
        if(active?.turnId===health.turnId&&active.turnSeq===health.turnSeq&&active.turnFloor===health.turnFloor)
          await changeWait($,next,active,id,false,undefined,true);
      }
    }
  }
}
