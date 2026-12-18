import { call, captureContext, isCurrentContext, isModAgentBlocker, isOff, modAgentBlocker, observeManualReload, ownedProfileContext, read } from './mod-control.js';



const SPEC={name:'reload_plugins',isDeferred:true,description:"this window only: schedule plugin reload for a clean turn end. use once when nxbridge says THIS window's Claude Mod is stale; check next status",inputSchema:{type:'object',properties:{},additionalProperties:false}};
let tool,loadId;
const states=new WeakMap();
function reloadState(context){
  let state=states.get(context);
  if(!state){state={};states.set(context,state);}
  return state;
}
const UNKNOWN_LIMIT=3;
const terminal=value=>['executed','unavailable','unconfirmed_limit'].includes(value?.kind);

async function runReload($,force){
  let kind,text;
  try{
    const result=await $.command.run({command:'reload-plugins',...(force?{args:'--force'}:{})});
    text=typeof result?.text==='string'?result.text.trim():'';
    if(text.startsWith('Reloaded: ')||text==='Reloaded on remote.'||text.startsWith('Reloaded on remote: '))kind='executed';
    else if(text==="/reload-plugins isn't available over a remote connection in this session."||text==="/reload-plugins isn't available in this session.")kind='unavailable';
    else if(!force&&text.startsWith('This reload ')&&text.endsWith('Run /reload-plugins --force to apply.'))kind='force_required';
    else if(/^Skipped (?:the scheduled )?\/reload-plugins\b/.test(text))
      kind=/may not run on its own|can't start it/.test(text)?'auto_refused':'deferred';
  }catch(error){
    text=String(error?.message??error).trim();
    if(/(?:^|: )(?:no command named \/reload-plugins in this session|\/reload-plugins runs in the attached session)$/.test(text))kind='unavailable';
    else if(text.endsWith('the command left the queue as text for the model; it did not run'))kind='manual_required';
    else if(/would wait on the turn this hook is holding|the session was stopped and nobody has sent input since|the command was removed from the queue before it ran|the turn was interrupted before the command ran|the command did not go through command\.run/.test(text))kind='deferred';
  }

  if(kind==='executed'||kind==='force_required')observeManualReload(true);else if(kind==='unavailable')observeManualReload(false);
  const detail=text?.split(/\r?\n/,1)[0].slice(0,160);
  return{kind:kind??'unknown',...(detail?{text:detail}:{})};
}


function observeReload(state,status){
  if(!status)return;
  const offer=status.integrationAction,outcome=status.integrationReloadOutcome;
  const action=offer?.kind==='reload_plugins'&&offer.outcomes===true?offer:undefined;
  const target=outcome?.targetRevision??action?.targetRevision;
  const current=versionNeeded(status)===false&&!action;
  if(current||target&&state.target!==target||!target&&outcome?.kind==='pending'&&state.target){
    state.target=target;state.attemptId=state.completedAt=undefined;
    state.outcome=state.retryTrigger=state.blockedAt=undefined;
    state.accepted=state.force=state.manual=false;state.unknowns=0;
  }
  state.action=action;
  if(action&&action.attemptId!==state.attemptId){

    state.attemptId=action.attemptId;
    if(action.leaseProtocol===1)state.completedAt=undefined;
    state.accepted=false;state.blockedAt=undefined;
    state.outcome=undefined;state.force=false;state.unknowns=0;state.retryTrigger=undefined;
  }
  if(terminal(outcome)){state.outcome=outcome;state.manual=false;}
  else if(outcome&&(!terminal(state.outcome)||outcome.kind==='pending'&&!target))state.outcome=outcome;
}
export async function reloadStart($){
  loadId=globalThis.crypto?.randomUUID?.()??Date.now()+'-'+Math.random().toString(16).slice(2);
  tool=(await $.tool.register(SPEC)).tool;
}

function versionNeeded(status){
  if(status?.integrationReloadOutcome)return true;
  const self=status?.self?.id;
  if(typeof self==='string'&&Array.isArray(status.integrationIssues))
    return status.integrationIssues.some(issue=>issue?.code==='mod_stale'&&issue.peerId===self);
}
async function reloadStatus($){try{return await read($,'status');}catch{}}
export async function reloadCall($,e,next,cause){
  if(!tool||e.tool!==tool)return next(e);
  if(e.agentId)return{deny:'nxbridge reload_plugins: root session only'};

  if(cause()==='host_update')return{result:"not scheduled: Claude app was updated while this window ran; reload can't fix; tell user to reopen this window (/resume keeps session)"};
  const context=await captureContext($),state=reloadState(context);
  const waiting='already scheduled: waiting for a clean turn end or the Claude command result. Check the next status.';
  const status=await reloadStatus($),need=versionNeeded(status);
  if(await captureContext($)!==context||!isCurrentContext(context)||isOff())return{result:'not scheduled: the original window context is no longer active for nxbridge'};
  observeReload(state,status);
  const restart=status?.integrationIssues?.find(issue=>issue?.code==='claude_mod_restart'&&issue.peerId===status.self?.id);
  const restartMessage=restart?.status_text?.en??restart?.model_message;
  if(restartMessage)return{result:'not scheduled: '+restartMessage};
  if(need===false)return{result:'not needed: this window\'s nxbridge Mod is current'};
  if(need===undefined)return{result:'not scheduled: could not verify this window\'s Claude Mod version. Check the next nxbridge status.'};
  const outcome=state.outcome;
  if(terminal(outcome)){
    state.manual=false;

    if(ownedProfileContext(context)||status?.self?.owner==='nxbridge')
      return{result:'not scheduled: this background Claude is managed by nxbridge. Check nxbridge status for the update.'};

    const resume=/^[a-zA-Z0-9_-]+$/.test(context.sessionId)?' (claude --resume '+context.sessionId+')':'';
    return{result:'not scheduled: '+(outcome.status_text?.en??outcome.model_message??'Tell the user: reopen this Claude session'+resume+' to load the new plugin.')};
  }
  if(state.inFlight||state.manual||status?.integrationAction?.outcomes===true&&state.action)return{result:waiting};
  state.manual=true;

  return{result:'scheduled: reload waits for a clean turn end and any background agents to finish. Independent shells, monitors, and crons do not block it. Check the next status.'};
}
function report($,context,action,update){
  return call($,'reload-attempt',{context,attempt_id:action.attemptId,target_revision:action.targetRevision,update});
}


const returnedKey=id=>'native-reload:'+id;
async function returnCommand($,context,command,idle,quiet){
  const key=returnedKey(command.leaseId);

  const saved=command.legacy?undefined:await $.store.get(key);
  if(!isCurrentContext(context)||!command.legacy&&(!saved||saved.completedAt!==command.completedAt))return;
  if(command.legacy||saved.loadId){
    if(!quiet?.())return;
    if(saved){
      if(saved.loadId===loadId||saved.attemptId!==command.attemptId||saved.targetRevision!==command.targetRevision)return;

      if(!saved.retired)await $.store.set(key,{...saved,retired:true});
    }
    if(await modAgentBlocker($))return;
    let status;
    try{status=(await $.session.info())?.state?.status;}
    catch{                             }
    if(status===undefined?!idle?.current():status!=='idle')return;
    if(!isCurrentContext(context)||!quiet())return;
  }
  try{
    const result=await report($,context,command,{kind:'returned',lease_id:command.leaseId,completed_at:command.completedAt});
    if(result?.recorded!==true)return;
  }catch(error){if(error?.code!=='reload_attempt_stale')throw error;}
  if(saved)await $.store.delete(key);
}
async function flushResult($,context,state){
  const {action,update}=state.result;
  let recorded=false;
  try{recorded=(await report($,context,action,update))?.recorded===true;}
  catch(error){if(error?.code!=='reload_attempt_stale')throw error;recorded=true;}
  if(!recorded)return;
  state.result=undefined;
  if(update.lease_id)try{await $.store.delete(returnedKey(update.lease_id));}catch{}
}
function noteOutcome(state,result,action,retryTrigger,trigger){
  if(result.kind!=='unknown')state.unknowns=0;
  if(result.kind==='force_required'){
    state.force=true;state.outcome=undefined;
  }else if(result.kind==='auto_refused'&&!retryTrigger){
    state.retryTrigger=trigger==='turn'?'status':'turn';
    state.outcome=undefined;
  }else{
    if(!action&&result.kind==='unknown')state.unknowns=(state.unknowns??0)+1;
    state.outcome=result.kind==='deferred'?undefined
      :result.kind==='auto_refused'||result.kind==='manual_required'?{...result,kind:'unavailable'}
      :result.kind==='unknown'&&state.unknowns>=UNKNOWN_LIMIT?{...result,kind:'unconfirmed_limit'}:result;
    if(terminal(state.outcome))state.manual=false;
  }
}
async function blocked($,context,state,action,completedAt,blocker){
  if(!action||state.blockedAt===completedAt)return;
  const response=await report($,context,action,{kind:'blocked',completed_at:completedAt,blocker});
  if(response?.recorded===true&&state.attemptId===action.attemptId){state.blockedAt=completedAt;state.accepted=true;}
}
async function execute($,context,state,grant,idle,cause){
  const {action,completedAt,leaseId,expiresAt,retryTrigger,trigger}=grant;
  const target=()=>state.attemptId===action?.attemptId&&state.target===action?.targetRevision;
  const valid=()=>target()&&!terminal(state.outcome)&&isCurrentContext(context)&&!isOff()&&cause()!=='host_update'&&(!leaseId||Date.now()<expiresAt);
  const current=()=>valid()&&idle?.completedAt===completedAt&&idle.current();
  const retry=()=>leaseId&&valid()&&grant.sameTurn?.();
  let result={kind:'deferred'},requested=false;
  try{
    const sameSession=await $.session.id()===context.sessionId;
    if(sameSession&&!current()&&retry()){state.grant=grant;return;}
    if(sameSession&&current()){

      const blocker=await modAgentBlocker($);

      if((blocker||!current())&&retry()){state.grant=grant;return;}
      if(blocker)result.blocker=blocker;
      if(!blocker&&current()){
        const owner=loadId;
        if(leaseId){
          await $.store.set(returnedKey(leaseId),{loadId:owner,attemptId:action.attemptId,targetRevision:action.targetRevision,completedAt});
          requested=owner===loadId&&current();
        }
        const permitted=!leaseId||requested&&(await report($,context,action,{kind:'invoke',completed_at:completedAt,lease_id:leaseId}))?.recorded===true;
        if(!permitted)requested=false;
        if(permitted){
          const intent=leaseId&&await $.store.get(returnedKey(leaseId));
          if((!leaseId||intent?.loadId===owner&&!intent.retired)&&await $.session.id()===context.sessionId&&
            owner===loadId&&current())result=await runReload($,action?.force||state.force);
        }
      }
    }
  }catch{                    }

  if(!leaseId&&target()&&isCurrentContext(context))noteOutcome(state,result,action,retryTrigger,trigger);
  if(!action)return;
  if(requested)try{await $.store.set(returnedKey(leaseId),{sessionId:context.sessionId,completedAt});}catch{}
  const update={...result,completed_at:completedAt,...(leaseId?{lease_id:leaseId}:{}),...(result.kind==='auto_refused'?{trigger}:{})};
  state.result={action,update};
  await flushResult($,context,state);
}
export async function deferReload($,context){
  const state=states.get(context),grant=state?.grant;
  if(!grant||state.inFlight)return;
  state.grant=undefined;state.inFlight=true;
  try{await execute($,context,state,{...grant,sameTurn:undefined},undefined,()=>undefined);}
  catch{}finally{state.inFlight=false;}
}


export async function serviceReload($,context,idle,cause,status,trigger='turn',quiet){
  const state=reloadState(context);
  observeReload(state,status);
  const action=state.action,completedAt=idle?.completedAt,command=status?.integrationReloadCommand;
  if(state.inFlight||!action&&!state.manual&&!state.result&&!state.grant&&!command)return;
  state.inFlight=true;
  try{
    if(state.result)await flushResult($,context,state);
    if(command){await returnCommand($,context,command,idle,quiet);return;}
    if(isOff()||cause()==='host_update')return;
    if(state.grant){
      const grant=state.grant;state.grant=undefined;
      await execute($,context,state,grant,idle,cause);
      return;
    }
    if(terminal(state.outcome)||!action&&!state.manual)return;
    const current=()=>isCurrentContext(context)&&state.attemptId===action?.attemptId&&state.target===action?.targetRevision&&
      !terminal(state.outcome)&&!isOff()&&idle?.current()&&cause()!=='host_update';
    const retryTrigger=state.retryTrigger??action?.retryTrigger;
    if(retryTrigger&&trigger!==retryTrigger)return;
    const usedHere=completedAt<=(state.completedAt??-1);
    if(!current()||usedHere||completedAt<=(action?.completedAfter??-1)){
      if(action&&!state.accepted)state.accepted=(await report($,context,action,{kind:'waiting'}))?.recorded===true;
      return;
    }
    if(!action){
      const latest=status??await reloadStatus($);

      if(latest?.integrationReloadOutcome||latest?.integrationAction?.outcomes===true)return;
      const need=versionNeeded(latest);
      if(need===false)state.manual=false;
      if(!need)return;
    }
    if(await $.session.id()!==context.sessionId||!current())return;

    const stop=idle.blocker;
    const blocker=stop&&!(isModAgentBlocker(stop)&&trigger==='status')?stop:await modAgentBlocker($);
    if(!current()||await $.session.id()!==context.sessionId||!current())return;
    if(blocker){await blocked($,context,state,action,completedAt,blocker);return;}
    const grant={action,completedAt,retryTrigger,trigger};
    if(action){
      const lease=action.leaseProtocol===1;
      const response=await report($,context,action,{kind:'reserve',completed_at:completedAt,...(lease?{lease_protocol:1}:{})});
      if(response?.recorded!==true)return;
      if(lease){
        if(!response.leaseId||!Number.isFinite(response.expiresAt))return;
        grant.leaseId=response.leaseId;grant.expiresAt=response.expiresAt;grant.sameTurn=idle.sameTurn;
      }
    }
    if(state.attemptId===action?.attemptId&&state.target===action?.targetRevision){
      state.accepted=true;state.completedAt=completedAt;
    }
    await execute($,context,state,grant,idle,cause);
  }catch{}finally{state.inFlight=false;}
}
