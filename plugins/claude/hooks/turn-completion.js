import { call, captureContext, isModAgentBlocker } from './mod-control.js';
import { roomMessageIds, peerOrigin } from './questions.js';

const idOf = value => typeof value === 'string' && value.length > 0 ? value : undefined;
const count = value => Array.isArray(value) ? value.length : undefined;
function reloadBlocker(event) {
  if(!Array.isArray(event.background_tasks)||!Array.isArray(event.session_crons))return 'unknown';
  let agent;
  for(const task of event.background_tasks){
    const type=task?.type;
    if(isModAgentBlocker(type))agent??=type;
    else if(type==='workflow')return type;
    else if(type!=='shell'&&type!=='monitor'&&type!=='MCP task')return 'unknown';
  }
  return agent;
}
export const isFallbackTool = tool => typeof tool === 'string' && /^mcp__(?:plugin_nxbridge_)?(?:bridge|codex)__/.test(tool);
const workTool = (tool,bridgeSend) => typeof tool === 'string' && tool !== 'ListAgents' && !tool.startsWith('mcp__nxbridge__') && !isFallbackTool(tool) && !bridgeSend;
const isFallbackSend = tool => isFallbackTool(tool) && tool.endsWith('__send_message');

const IDLE_TOOLS = new Set(['ToolSearch','sleep','Sleep','ScheduleWakeup']);

const isReadTool = tool => typeof tool === 'string' && /^mcp__(?:nxbridge__read_messages|(?:plugin_nxbridge_)?(?:bridge|codex)__(?:read|receive)_messages)$/.test(tool);
const STOP_BUDGET_MS=1500,ROOM_IDS_MAX=32,SENDS_MAX=16;
const messageIdOf = value => typeof value === 'string' && value.length >= 1 && value.length <= 128 ? value : undefined;

function fallbackOutcome(result){
  const value=result?.result,blocks=Array.isArray(value)?value:Array.isArray(value?.content)?value.content:undefined;
  const text=typeof value==='string'?value:blocks?.filter(block=>block?.type==='text'&&typeof block.text==='string').map(block=>block.text).join('');
  try{const parsed=JSON.parse(text);return parsed&&typeof parsed==='object'?parsed:undefined;}catch{return undefined;}
}

function readIds(result){
  const value=fallbackOutcome(result);
  if(!value||!Array.isArray(value.messages))return;
  const ids=value.messages.map(row=>messageIdOf(row?.message_id??row?.id));
  return ids.every(Boolean)?ids:undefined;
}

const order = turn => ({
  ...(turn.room&&turn.room.size<=ROOM_IDS_MAX?{roomMessageIds:[...turn.room]}:{}),
  ...(turn.sends&&!turn.stepUnknown&&!turn.sendsUnknown&&turn.sends.length<=SENDS_MAX?{sends:turn.sends.map(send=>({...send}))}:{}),
  ...(!turn.stepUnknown&&turn.lastWorkStep!==undefined?{lastWorkStep:turn.lastWorkStep}:{})});
const covered = turn => turn.covered && turn.pendingTools.size === 0;
const stats = turn => ({startedAt:turn.startedAt,covered:covered(turn),actions:turn.actions+turn.pendingTools.size,workTools:turn.workTools,lastWorkAt:turn.lastWorkAt,
  ...(turn.partnerMessageId?{partnerDriven:true,partnerMessageIds:[turn.partnerMessageId]}:{}),...order(turn)});


export class TurnCompletion {
  turns = new WeakMap();
  wake = new WeakMap();
  participation = new WeakMap();

  rooms = new WeakMap();

  peerPrompts = new WeakMap();

  current(context, id) {
    const turn = this.turns.get(context);
    return turn && (id === undefined || turn.id === id) ? turn : undefined;
  }
  start(context, event, startedAt) {
    if (!idOf(event.turnId)) { this.turns.delete(context); this.wake.delete(context); this.rooms.delete(context); return; }
    if (this.current(context,event.turnId)) return;

    const pending=this.rooms.get(context);
    const turn = {id:event.turnId,startedAt,covered:true,actions:0,workTools:0,interventions:new Map(),tools:new Set(),pendingTools:new Set(),
      steps:new Map(),sends:[],room:pending===undefined?new Set():pending};
    this.rooms.delete(context);
    this.turns.set(context,turn);
    if(this.peerPrompts.get(context)===event.text)this.roomText(turn,event.text);
    this.peerPrompts.delete(context);
    const wake = this.wake.get(context);
    this.wake.delete(context);

    if (wake?.ids && wake.text === event.text) {
      wake.turn = turn;
      this.claim(context,wake);
    }
  }


  appended(context,text) {
    const turn=this.current(context);
    if(!turn)return;
    if(!turn.published&&turn.completed===undefined)return this.roomText(turn,text);
    let pending=this.rooms.get(context);
    if(pending===null)return;
    if(!pending)this.rooms.set(context,pending=new Set());
    if(!this.addRoom(pending,text))this.rooms.set(context,null);
  }
  promptSource(context,text,origin) {
    if(peerOrigin(origin)&&typeof text==='string')this.peerPrompts.set(context,text);
    else this.peerPrompts.delete(context);
  }

  read(turn,tool,result) {
    if(!turn||turn.published||!isReadTool(tool)||!result||result.deny)return;
    const ids=readIds(result);
    if(!ids){turn.room=null;return;}
    if(!turn.room)return;
    for(const id of ids)turn.room.add(id);
    if(turn.room.size>ROOM_IDS_MAX)turn.room=null;
  }
  roomText(turn,text) {
    if(turn.room&&!this.addRoom(turn.room,text))turn.room=null;
  }
  addRoom(room,text) {
    if(room===null)return false;
    const ids=roomMessageIds(text);

    if(!ids||!ids.every(messageIdOf))return false;
    for(const id of ids)room.add(id);
    return room.size<=ROOM_IDS_MAX;
  }
  prompt(context) {
    const input={ambiguous:this.wake.has(context)};
    this.wake.set(context,input);
    return input;
  }
  status(context,value) {
    const guard=value?.completion_guard??value?.self?.completion_guard;
    if(value?.paired===false||guard?.state==='not_applicable')this.participation.set(context,Date.now());
    else this.participation.delete(context);
  }
  shouldCheck(context,turn) {
    const ruledOut=this.participation.get(context);
    return !!turn.partnerMessageId||ruledOut===undefined||Date.now()-ruledOut>=15_000;
  }
  dropped(context,input) {
    if(this.wake.get(context)===input)this.wake.delete(context);
  }
  prepareWake(context,event,notice,input) {
    if (!event.isMeta || event.turnId || notice.wake !== true) return;
    const ids = notice.interventionIds ?? (notice.interventionId ? [notice.interventionId] : []);
    if (!Array.isArray(ids) || !ids.length || input?.ambiguous || this.wake.get(context)!==input) return;
    const turn = this.current(context);
    if (turn && !turn.published) return;
    const wake = {text:event.text,ids};
    this.wake.set(context,wake);
    return wake;
  }
  settleWake(context,wake,submitted) {
    if (!wake) return;
    if (!submitted) {
      if (this.wake.get(context) === wake) this.wake.delete(context);
      return;
    }
    wake.submitted = true;
    this.claim(context,wake);
  }
  claim(context,wake) {
    const turn = wake.turn;
    if (!wake.submitted || !turn || this.current(context) !== turn || turn.published) return;
    for (const id of wake.ids) if (idOf(id)) turn.interventions.set(id,{actions:0});
  }

  action(turn, tool, id, bridgeSend=false, root=true) {
    if (!turn || turn.published || id && turn.tools.has(id)) return;
    if (id) { turn.pendingTools.delete(id); turn.tools.add(id); }
    turn.actions++;
    if (typeof tool !== 'string') turn.covered = false;
    else if (workTool(tool,bridgeSend)) {
      turn.workTools++;
      turn.lastWorkAt = Date.now();
      if(!root||IDLE_TOOLS.has(tool))return;
      const step=id?turn.steps?.get(id):undefined;
      if(step===undefined)turn.stepUnknown=true;
      else turn.lastWorkStep=Math.max(turn.lastWorkStep??0,step);
    }
  }

  sent(turn,id,messageId) {
    if(!turn||turn.published)return;
    const step=id?turn.steps?.get(id):undefined,saved=messageIdOf(messageId);
    if(step===undefined||!saved){turn.sendsUnknown=true;return;}
    if(turn.sends.some(send=>send.message_id===saved))return;
    if(turn.sends.length>=SENDS_MAX)turn.sendsUnknown=true;
    else turn.sends.push({message_id:saved,step});
  }

  sendUnknown(turn) { if(turn&&!turn.published)turn.sendsUnknown=true; }
  fallbackSent(turn,tool,id,result) {
    if(!turn||!isFallbackSend(tool))return;
    const outcome=fallbackOutcome(result);
    if(outcome?.send_outcome==='accepted'&&outcome.persisted===true&&outcome.reused!==true)this.sent(turn,id,outcome.message_id);
    else if(outcome?.send_outcome!=='rejected'&&outcome?.send_outcome!=='resolved')this.sendUnknown(turn);
  }
  finished(turn,tool,bridgeSend=false) {

    if(turn&&!turn.published&&workTool(tool,bridgeSend))turn.lastWorkAt=Date.now();
  }

  step(turn, chunk, inputChunks, index, root=false) {
    if (!turn || turn.published) return;
    const event = chunk?.type === 'stream_event' ? chunk.event : chunk;
    const blocks = event?.content_block ? [event.content_block] : event?.type === 'assistant' && Array.isArray(event.message?.content) ? event.message.content : [];
    for (const block of blocks) {
      if (root && block?.type?.endsWith('tool_use')) this.stepOf(turn,block.id,index);
      if (block?.type === 'server_tool_use' || block?.type === 'mcp_tool_use') this.action(turn,block.name,block.id,false,root);
      else if (block?.type === 'tool_use') this.pendingTool(turn,block.id);
      else if (block?.type?.endsWith('_tool_use')) turn.covered = false;
    }

    if (chunk?.kind === 'input' && chunk.json?.length && !inputChunks.has(chunk.index)) inputChunks.set(chunk.index,false);
    if (chunk?.kind === 'tool') {
      if(root)this.stepOf(turn,chunk.id,index);
      inputChunks.set(chunk.index,true);
      this.pendingTool(turn,chunk.id);
    }
  }

  stepOf(turn,id,index) {
    if(idOf(id)&&Number.isSafeInteger(index)&&index>=0&&!turn.steps.has(id))turn.steps.set(id,index);
  }
  pendingTool(turn,id) {
    if (!idOf(id)) turn.covered=false;
    else if (!turn.tools.has(id)) turn.pendingTools.add(id);
  }
  stop(context,event) {
    const turn = this.current(context);
    if (!turn || event.agent_id || event.agent_transcript_path || event.session_id !== context.sessionId) return;
    const prompt = idOf(event.prompt_id);
    let confirmed;
    if(turn.pendingIntervention){
      if(event.stop_hook_active===true){
        const {id,actions}=turn.pendingIntervention;
        turn.interventions.set(id,{actions});
        confirmed=id;
      }
      turn.pendingIntervention=undefined;
    }
    const background={tasks:count(event.background_tasks),crons:count(event.session_crons)};
    if(confirmed)turn.pendingConfirmation??={facts:{turn_id:turn.id,stop_hook_active:true,stats:stats(turn),background}};
    const attempt = {turn,prompt,confirmed,background,reloadBlocker:reloadBlocker(event)};
    turn.stopPending = attempt;
    turn.stop = undefined;
    return attempt;
  }
  clear(context) {
    this.turns.delete(context);
    this.wake.delete(context);
    this.rooms.delete(context);
    this.peerPrompts.delete(context);
    this.participation.delete(context);
  }
}


export function closeTurnStop(attempt) {
  if(!attempt||attempt.turn.stopPending!==attempt)return;
  attempt.turn.stopPending=undefined;
}

export async function publishStopConfirmation($,tracker,context,turn){
  const pending=turn.pendingConfirmation;
  if(!pending||pending.inFlight)return;
  pending.inFlight=true;
  try{
    if(tracker.current(context)!==turn||await captureContext($)!==context)return;
    const result=await call($,'turn-stop-check',{context,...pending.facts});
    if((result?.confirmed===true||result?.stale===true)&&tracker.current(context)===turn&&turn.pendingConfirmation===pending)turn.pendingConfirmation=undefined;
  }catch{                              }
  finally{pending.inFlight=false;}
}
export async function checkTurnStop($,tracker,context,attempt,event,result,signal) {
  const {turn,prompt,background} = attempt;
  const current = () => tracker.current(context) === turn && turn.stopPending === attempt;
  if (!current() || await captureContext($) !== context || !current()) return result;

  if(attempt.confirmed){
    await publishStopConfirmation($,tracker,context,turn);
    if(!current()||await captureContext($)!==context||!current())return result;
  }

  if (result?.preventContinuation || signal.aborted) {
    closeTurnStop(attempt);
    return result;
  }
  if (result?.block) {
    closeTurnStop(attempt);
    turn.completed=undefined;
    return result;
  }
  if (prompt && background.tasks === 0 && background.crons === 0 && event.stop_hook_active === false && !turn.published && !turn.aborted && context.nativeHealth?.state !== 'failed' && tracker.shouldCheck(context,turn)) {
    const baseline = turn.actions;
    const deadline_at=Date.now()+STOP_BUDGET_MS;
    try {
      const decision = await call($,'turn-stop-check',{context,turn_id:turn.id,stop_hook_active:false,stats:stats(turn),background,deadline_at});
      if (await captureContext($) !== context || !current()) return result;
      if (!signal.aborted && !turn.aborted && Date.now()<deadline_at && typeof decision?.block === 'string' && decision.block.trim()) {
        const id = idOf(decision.intervention_id);
        if (id) turn.pendingIntervention={id,actions:baseline};
        closeTurnStop(attempt);
        turn.completed = undefined;
        return {...result,block:decision.block};
      }
    } catch {                        }
  }
  if (current()) {
    closeTurnStop(attempt);
    if(!signal.aborted)turn.stop = {prompt,background,reloadBlocker:attempt.reloadBlocker,observedAt:Date.now()};
  }
  return result;
}


export function modReloadBoundary(turn) {
  const stop=turn?.stop;
  if(turn?.completed===undefined||turn.failed||turn.aborted||turn.stopPending||!stop?.prompt)return;
  return {completedAt:turn.completed,blocker:stop.reloadBlocker};
}

export function turnCompletionFacts(turn) {
  const stop = turn.stop;
  if (turn.completed===undefined || turn.aborted || turn.stopPending || !stop?.prompt || stop.background.tasks !== 0 || stop.background.crons !== 0) return;
  return {turn_id:turn.id,completed_at:turn.completed,stats:stats(turn),background:stop.background,
    interventions:[...turn.interventions].slice(-16).map(([id,value])=>({id,inert:covered(turn)&&turn.actions===value.actions}))};
}
