import type {Endpoint,Peer} from '../../types.js';
import type {Store} from '../../storage/store.js';
import type {CooperationMembership} from '../../shared/room-model.js';
import {codexResumeCommand} from '../../hosts/codex/codex-hook-text.js';
import {closedCarrier} from '../lifecycle/closed-generation.js';
import {memberOpenCommand,type OpenCandidateMember} from '../../integration/room-copy.js';
import type {DeliveryWait} from '../delivery/delivery-guidance.js';
import {pairLaunchRetryable} from '../../hosts/launch-failure.js';

export interface CarrierStatus {at:number;pending:number;work:boolean;resume?:string}


export function carrierStatus(store:Store,peer:Peer,member:CooperationMembership,otherWork:()=>boolean):CarrierStatus|undefined{
  const closed=closedCarrier(store,peer,member);
  if(!closed)return;
  const {endpoint,at}=closed,counts=store.incomingDeliveryCounts(peer.id);
  const pending=counts.accepted+counts.held;
  const work=!!(pending||counts.unknown||counts.sending||counts.runtimeQueued||peer.state==='needsHuman'||
    (member.membershipId?store.rooms.hasReplacementWork(member.membershipId)||
      store.rooms.pendingQuestionMemberships(member.id).has(member.membershipId):
      store.expectedReplyFacts(member.id,peer.id).length||store.pendingQuestionsInRoom(member.id).length)||otherWork());
  const resume=work&&carrierResume(peer,endpoint);
  return{at,pending,work,...(resume?{resume}:{})};
}

export function carrierResume(peer:Peer,endpoint:Endpoint){
  const session=peer.sessionId;
  if(!session||!/^[a-zA-Z0-9][a-zA-Z0-9_-]*$/.test(session))return;
  if(peer.owner!=='user'&&endpoint.processKind!=='foreground')return;
  if(peer.host==='codex')return codexResumeCommand(session,endpoint.configHome);
  if(peer.host==='claude'&&!endpoint.configHomeExplicit)return 'claude --resume '+session;
}


export function carrierActions(peer:Peer,member:CooperationMembership|undefined,endpoint:Endpoint|undefined,
  window:string,foreground:boolean,blocked:boolean){
  const account=!!endpoint&&(!endpoint.managedSessionId||endpoint.managedSessionId===peer.sessionId);
  const exact=!!peer.sessionId&&account;
  const interactive=account&&window==='here'&&endpoint?.nativeSession?.interactive!==false;
  const managed=peer.host==='codex'?endpoint?.mode==='app-server'&&!endpoint.daemon:
    peer.host==='claude'?endpoint?.mode==='claude-inbox':endpoint?.mode==='agy-acp';
  const available=!!member&&!member.paused&&peer.owner==='nxbridge'&&peer.kind!=='subagent'&&!foreground&&window!=='here'&&!blocked;
  const retry=available&&member.kind==='pair'&&peer.host==='codex'&&peer.sessionId===null&&peer.state==='offline'&&
    !endpoint&&peer.launchFailure?.unsubmittedPairId===member.id&&pairLaunchRetryable(peer.launchFailure.code);
  return{session_verified:exact,account_verified:account,interactive,takeover_ready:available&&exact&&managed,
    ...(retry?{launch_retry_ready:true}:{}),...(foreground?{in_foreground:true}:{}),...(endpoint?.daemon?{daemon:true}:{})};
}

type DeliveryMember=OpenCandidateMember&{name:string;daemon?:boolean;carrier_exit?:CarrierStatus};
export function statusDeliveryWait(member:DeliveryMember,wait:DeliveryWait,paused=false):DeliveryWait{
  const {open_command:_open,resume_command:_resume,...facts}=wait;
  const name='Codex「'+member.name+'」',dead=member.carrier_exit;
  const open=wait.state==='needs_human'?memberOpenCommand(member,{paused}):undefined;
  const resume=dead?.resume;
  const here=member.interactive&&!dead;
  const original='请核对'+name+'的原会话。';
  const action=wait.state==='needs_human'?name+' 有审批或问题等你处理。'+(open?'在你能看到并输入的终端窗口里运行 '+open+' 打开原会话处理。':
      resume?'在项目目录运行 '+resume+' 打开原会话处理。':here?'请在原窗口处理。':original)+'nxbridge 不会自动批准。':
    wait.reason==='awaiting_first_prompt'?'所选 Codex 窗口还没开始新对话，请先在那个窗口输入一条消息。':
    wait.reason==='native_context_changed'?'会话已切换，原消息已保留。'+original:
    wait.state==='waiting_native_input'?('发给'+name+'的消息在等取件。'+(here&&member.daemon&&member.session_verified?
      '请在原窗口输入 nxbridge pickup。':original)):
    wait.state==='waiting_native_interaction'?name+' 正在工作，消息已保留，它下次调用工具或这一轮结束时会取走，不需要你操作。':
    wait.state==='context_changing'?'正在核对'+name+'切换后的会话，消息已保留。':
    wait.state==='paused'?'会话已暂停，消息已保留。':name+' 暂时无法取件。'+(resume?'在项目目录运行 '+resume+' 恢复原会话。':original);
  return{...facts,message:action,...(open?{open_command:open}:{}),...(resume?{resume_command:resume}:{})};
}
