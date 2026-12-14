

export const MODEL_ERROR_FALLBACK = 'call failed (unmapped nxbridge error); tell user (originating window)';
const refusalOrigins=new WeakMap(),modelRefusals=new WeakSet();

export function bindContextError(error,context){
  if(error?.code==='stale_context'&&error.recoverable===true&&error.uncertain===false)refusalOrigins.set(error,context);
  return error;
}
export function modelMessage(error){
  const context=refusalOrigins.get(error);
  if(context)modelRefusals.add(context);

  if(error?.code==='stale_context'&&error.user_text&&error.model_message)return error.model_message;
  if(error?.code==='stale_context'&&error.recoverable&&error.model_message)return error.model_message;
  const changed=error?.code==='selection_expired'?'the choice form expired':error?.code==='topic_changed'?'the topic changed':
    ['session_changed','context_changed','stale_context'].includes(error?.code)?'your session changed':
    ['room_changed','room_route_changed','room_membership_changed','room_claim_changed'].includes(error?.code)?'the room members changed':undefined;
  if(changed){
    const safe=error.uncertain===false&&(error.operation==='registration_race'||error.operation==='room.pickup'&&error.phase==='enqueue'||error.operation==='send.preflight');
    const check=error.code==='selection_expired'?'your draft':error.code==='topic_changed'?'the topic':error.code.startsWith('room_')?'the room members':'your session';
    return 'context_changed: '+(safe?'nothing was done. '+changed+' meanwhile. Re-read it and redo the call if still needed.':
      changed+' meanwhile. This call may have partly applied. Check '+check+' before redoing it.');
  }
  if(error?.model_message)return error.model_message;
  const code=typeof error?.code==='string'&&/^[a-zA-Z0-9_.-]{1,64}$/.test(error.code)&&error.code!=='tool_error'?error.code:'';

  return code?`call failed (${code}); tell user (originating window)`:MODEL_ERROR_FALLBACK;
}
export const hadModelRefusal=context=>modelRefusals.has(context);
const CONTEXT_UNVERIFIED='nxbridge 暂时无法确认本窗口当前的会话，本窗口的 nxbridge 收发先暂停，消息保留原状态。如果一直这样，请在 Claude 空闲时关闭这个窗口，再用 claude --resume 选回当前会话。';
export function userMessage(error){
  const copy=typeof error?.user_text==='string'&&error.user_text.trim()?error.user_text:undefined;
  return copy??(error?.code==='stale_context'?CONTEXT_UNVERIFIED:error?.message??String(error));
}
export const referenceDeny = reason => `nxref not expanded: ${reason}; fix ref or inline text`;

export function processError(stderr, fallback) {
  let detail;
  for (const line of String(stderr ?? '').trim().split('\n').reverse()) { try { detail = JSON.parse(line); break; } catch {} }
  if (!detail || typeof detail !== 'object') detail = undefined;
  const error=Object.assign(new Error(detail?.message || stderr || fallback), { code: detail?.code, model_message: detail?.model_message, uncertain: detail ? detail.uncertain === true : true, ...(typeof detail?.phase === 'string' ? { phase: detail.phase } : {}), ...(typeof detail?.user_text === 'string' ? { user_text: detail.user_text } : {}), ...(typeof detail?.host === 'string' ? { host: detail.host } : {}) });

  if(error.code==='stale_context')error.user_text=userMessage(error);
  if(typeof detail?.operation==='string')error.operation=detail.operation;
  if(error.code==='stale_context'&&detail?.recoverable===true){
    error.recoverable=true;

    error.uncertain=detail.uncertain!==false;
  }
  return error;
}

export function debugLog($, where, error) {
  try { $.ui.log(`nxbridge ${where}: ${error?.code ? error.code + ' ' : ''}${error?.message ?? String(error)}`, { to: 'debug' }); } catch {}
}
