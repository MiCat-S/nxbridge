import path from 'node:path';
import {readJson} from '../../shared/files.js';
import type { SessionRecord } from './claude-inbox.js';
import type {Endpoint,Peer} from '../../types.js';
import {BridgeError} from '../../shared/errors.js';


export function assertClaudeSession(configHome:string|undefined,sessionId:string,native:{pid:number;procStart:string}):SessionRecord{
  const unavailable=()=>new BridgeError('claude_session_unverified','Claude 原生会话登记暂时无法核验，未消费通知。');
  if(!configHome)throw unavailable();
  const file=path.join(configHome,'sessions',native.pid+'.json');
  let record:SessionRecord;
  try{record=readJson<SessionRecord>(file);}
  catch(error){

    if(!(error instanceof SyntaxError))throw unavailable();
    try{record=readJson<SessionRecord>(file);}catch{throw unavailable();}
  }
  if(!record||typeof record.sessionId!=='string'||typeof(record.procStartFt??record.procStart)!=='string')throw unavailable();
  if(record.sessionId!==sessionId||(record.procStartFt??record.procStart)!==native.procStart)throw new BridgeError('session_changed','Claude 原生会话已切换，未消费旧上下文的通知。');
  return record;
}


const unwatched=(record:SessionRecord,pid:number)=>record.pid===pid&&record.kind==='bg'&&record.unwatched===true;


export function claudeForegroundWindow(peer:Peer,endpoint:Endpoint,verified?:SessionRecord):boolean{
  const surface=endpoint.nativeSession?.userSurface;
  if(!endpoint.nativeSession?.interactive&&!surface)return false;
  if(surface&&surface!=='composer'||peer.owner!=='nxbridge'||!peer.sessionId||endpoint.managedSessionId!==peer.sessionId||
    endpoint.mode!=='claude-inbox'||!endpoint.pid||!endpoint.procStart||!endpoint.configHome)return true;
  try{
    const record=verified??assertClaudeSession(endpoint.configHome,peer.sessionId,{pid:endpoint.pid,procStart:endpoint.procStart});
    return !unwatched(record,endpoint.pid);
  }catch(error){
    if(error instanceof BridgeError&&['claude_session_unverified','session_changed'].includes(error.code))return true;
    throw error;
  }
}


export function assertClaudeUnwatched(configHome:string,sessionId:string,native:{pid:number;procStart:string}):SessionRecord{
  const unverified=()=>new BridgeError('claude_attachment_unverified','还没核实是否有人正接入这个后台 Claude，已保留原会话。');
  let record:SessionRecord;
  try{record=assertClaudeSession(configHome,sessionId,native);}
  catch(error){if((error as BridgeError).code==='claude_session_unverified')throw unverified();throw error;}
  if(!unwatched(record,native.pid))throw unverified();
  return record;
}
