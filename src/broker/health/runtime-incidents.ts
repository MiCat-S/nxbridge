import { randomUUID } from 'node:crypto';
import {hostLabel,type Endpoint,type Host,type Peer} from '../../types.js';
import {claudeLaunchFacts} from '../../hosts/launch-failure.js';
import {LaunchEntryError,launchEntryText} from '../../shared/launch-entry.js';
import {claudeLaunchGuidance} from '../../shared/claude-launch-text.js';
import {trustStepEn,trustStepZh} from '../../hosts/codex/codex-hook-text.js';
import {BridgeError,describeError} from '../../shared/errors.js';
import {memberStamp,runtimeStable,runtimeStamp,runtimeTarget,type DeliveryScope} from '../../storage/effect-scope.js';
import type {Store} from '../../storage/store.js';
import {unsettledCount} from './contracts.js';

export type IncidentLayer='native'|'transport'|'protocol'|'delivery'|'receipt'|'task'|'integration';
export type CauseClass='transient'|'payload'|'protocol'|'auth'|'configuration'|'human'|'exhausted'|'unknown';
export interface IncidentAction {owner:'runtime'|'model'|'user';text:string}
export interface IncidentStatus {
  id:string;peerId:string;layer:IncidentLayer;causeClass:CauseClass;code:string;
  state:'observing'|'blocked'|'recovering';since:number;lastFailureAt:number;attempts:number;retryAt?:number;
  message:string;userText:string;affectedMessageIds?:string[];action?:IncidentAction;
}
interface Incident extends IncidentStatus {scope:string;successAt?:number;closed?:boolean}

type SocketTarget=Pick<Peer,'owner'>&{sessionId?:Peer['sessionId'];recoveryHeld?:boolean;roomName?:string};
type MissingPath='claude_inbox_missing'|'codex_socket_target_missing';
export const missingPath=(code:string):code is MissingPath=>code==='claude_inbox_missing'||code==='codex_socket_target_missing';

export function missingSocketUserStep(code:MissingPath,sessionId?:Peer['sessionId']){
  const claude=code==='claude_inbox_missing',host=claude?'Claude':'Codex';
  const command=!sessionId?'用原来的方式启动，选回原会话':claude?
    `用原来的命令加 --resume ${sessionId} 重新打开原会话`:`用原来的启动环境运行 codex --no-daemon resume ${sessionId}`;
  return{userText:`这个 ${host} 窗口接收消息的连接文件不见了（可能被系统清理删掉），消息发不进去，会话本身正常`,
    action:{owner:'user' as const,text:`空闲时退出这个 ${host} 窗口，在原目录${command}，积压的消息会自动补发`}};
}

function roomResumeStep(name:string){
  return `Tell the user to exit ${name} when it is idle, then resume its original session from its original directory. The exact command is in the status of ${name}'s own window.`;
}


export function missingClaudeInboxModelText(peer:SocketTarget,self=false):string{
  const subject=self?"Your Claude inbox socket path is missing; you cannot receive partner messages.":
    (peer.roomName?peer.roomName+' (Claude)':'Claude partner')+' inbox socket path missing (possibly OS temporary cleanup); its process is alive.';
  const action=peer.owner==='nxbridge'?(peer.recoveryHeld?'Check recovery for the original Claude session.':'nxbridge attempts a bounded same-session restart at safe idle.'):
    peer.roomName?roomResumeStep(peer.roomName):
    `Tell the user to exit ${self?'this':'that'} Claude window at idle, then use its original launch in its cwd ${peer.sessionId?'with --resume '+peer.sessionId:'to resume the original session'}.`;
  return`${subject} ${action} Safely unsent messages flush after re-registration; messages kept, do not resend. Uncertain sends are never replayed.`;
}
export function missingCodexSocketModelText(peer:SocketTarget,self=false):string{
  const subject=self?'Your Codex protected socket pathname is missing; new native connections cannot reach this process.':
    (peer.roomName?peer.roomName+' (Codex)':'Codex partner')+' protected socket pathname is missing (possibly OS temporary cleanup); its process is alive.';
  const action=peer.owner==='nxbridge'?(peer.recoveryHeld?'Check recovery for the original Codex session.':'nxbridge attempts a bounded same-session restart only with verified idle work and its original attested live connection; inspect recovery if held.'):
    peer.roomName?roomResumeStep(peer.roomName):
    `Tell the user to exit ${self?'this':'that'} Codex window at idle, then in its original cwd and launch environment ${peer.sessionId?'run codex --no-daemon resume '+peer.sessionId:'resume the original session'}.`;
  return`${subject} ${action} Messages are kept; do not resend. Uncertain sends are never replayed.`;
}
const delays=[1000,2000,4000,8000,15000,30000,60000];
const key=(id:string)=>'runtimeIncident:'+id;
const transient=(value:IncidentStatus)=>value.layer==='transport'&&value.causeClass==='transient';
interface Probe {scope:string;row?:string}
type Target=NonNullable<ReturnType<typeof runtimeTarget>>;
const scopeAt=(target:Target,peer:Peer,endpoint:Endpoint)=>
  runtimeStamp(memberStamp(peer,target.member,target.binding,endpoint),endpoint.deliveryRevision);

type Cause=Pick<IncidentStatus,'code'|'layer'|'causeClass'|'userText'>&{message?:string;action:IncidentAction};
export function faultCause(error:unknown,host?:Host,endpoint?:Endpoint):Cause{
  const code=String((error as {code?:unknown})?.code??'unknown'),message=describeError(error);
  const label=host?hostLabel(host):undefined;
  const blocked=(causeClass:'auth'|'human'|'configuration',userText:string,text:string,model:string):Cause=>({
    code,layer:causeClass==='auth'?'protocol':'integration',causeClass,userText,message:model,action:{owner:'user',text},
  });
  if(error instanceof LaunchEntryError){
    const copy=launchEntryText(error.entry,'room');
    return blocked('configuration',copy.zh,copy.zh,copy.en);
  }
  const guidance=claudeLaunchGuidance(code,claudeLaunchFacts(error).claude??{configHome:endpoint?.configHome,inbound:endpoint?.nativeInbound});
  if(guidance){
    if(code==='claude_policy_unverified')return{code,layer:'integration',causeClass:'unknown',userText:guidance.zh,message:guidance.en,action:{owner:'runtime',text:guidance.en}};
    return blocked(code==='claude_background_unavailable'?'configuration':'human',guidance.zh,guidance.zh,guidance.en);
  }
  if(['native_thread_wedged','native_thread_unconfirmed','owned_subscription_waiting'].includes(code))return{code,layer:'native',causeClass:'unknown',userText:message,action:{owner:code==='native_thread_wedged'?'user':'runtime',text:message}};
  if(code==='reply_socket_conflict')return{code,layer:'transport',causeClass:'configuration',userText:'回执地址被占用，消息尚未提交。',action:{owner:'model',text:'Keep the queued originals. Do not resend or remove the occupied file.'}};
  if(code==='payload_too_large')return{code,layer:'protocol',causeClass:'unknown',userText:'原生消息超过大小保护，连接已关闭，正在降频核验。',action:{owner:'runtime',text:'使用有界请求重新核验连接，不重复拉取全量历史。'}};
  if(/payload|response_too_large|WS_ERR_UNSUPPORTED_MESSAGE_LENGTH|1009/.test(code)||/max(?:imum)?.*(?:payload|message).*size|unsupported.*message.*length/i.test(message))return{code,layer:'protocol',causeClass:'payload',userText:'原生响应超过大小保护，已停止重复读取。',action:{owner:'model',text:'Report the protocol size fault once; continue independent work.'}};
  if(code==='token_missing')return blocked('auth','Codex 远程连接缺少令牌',
    '请在启动环境中设置 hosts.codex.auth_token_env 指定的环境变量，不要把令牌发到对话里。','Remote Codex token missing. The user sets the variable named by hosts.codex.auth_token_env. Never ask for its value.');
  if(/auth(?!ority)|token_missing|401|403/i.test(code)){
    const command=host==='claude'?'claude auth login':host==='codex'?'codex login':undefined;
    return blocked('auth',(label??'原生宿主')+' 连接认证失败',command?'如使用账号登录，请在原配置环境运行 '+command+'。使用自定义服务时请核对服务凭据和权限。':'请在原配置环境重新登录并核对服务权限。',
      (label??'Native host')+' authentication failed. '+(command?'For account login the user runs '+command+'. ':'')+'For a custom service the user checks credentials and access.');
  }
  if(code==='trust_required')return blocked('human','Codex 插件尚未获得信任',trustStepZh('原配置')+'。','The '+trustStepEn('the original configuration')+'.');
  if(code==='workspace_untrusted')return blocked('human','原项目还没获得信任','用原来的配置在项目目录打开 '+(label??'宿主')+'，核对原生信任提示。','The user reviews workspace trust in the original '+(label??'native')+' window.');
  if(['permission_denied','consent_required'].includes(code))return blocked('human','原生宿主需要用户确认权限','在原生窗口核对权限提示。','The user reviews the permission prompt in the native window.');
  if(code==='invalid_endpoint')return blocked('configuration','Codex 服务地址无效','请把 hosts.codex.endpoint 改为 unix://、ws:// 或 wss:// 地址。','The user fixes hosts.codex.endpoint (unix://, ws:// or wss://).');
  if(code==='bootstrap_policy_unsupported')return blocked('configuration','Codex 不支持严格启动策略','更新 Codex，或用 nxbridge setup --codex-command 指定支持的入口。','Strict startup unsupported. The user updates Codex or selects a compatible launcher.');
  if(code==='bootstrap_required')return blocked('configuration','还没确认后台能独立启动','请在独立的 PowerShell 窗口运行 nxbridge bootstrap。','Independent startup unverified. Run nxbridge bootstrap once. If refused, the user runs it from an independent PowerShell window.');
  if(host&&['launch_command_missing','launch_command_invalid','command_missing'].includes(code))return blocked('configuration',label+' 启动命令不可用',
    `请将 hosts.${host}.command 的第一项改为程序完整路径。这项设置优先于 hosts.${host}.binary。`,`The user sets the executable path in hosts.${host}.command, which overrides hosts.${host}.binary.`);
  if(host&&code.endsWith('profile_missing'))return blocked('configuration',label+' 原启动环境不可用',
    `请恢复原配置和工程目录。若程序已移走，可运行 nxbridge config set hosts.${host}.binary <程序完整路径>。`,
    `The user restores the original configuration and working directories or fixes hosts.${host}.binary if the executable moved.`);
  if(/config|bootstrap|profile_missing|command_missing/.test(code)){

    const key=message.match(/\bhosts\.(?:codex|claude|agy)\.(?:binary|command|home|endpoint|auth_token_env)\b/)?.[0];
    const file=key??(host==='claude'?'Claude 的 settings.json 或 .claude.json':host==='codex'?'Codex 的 config.toml':'nxbridge 的 config.toml');
    return blocked('configuration','启动配置无法使用','请核对'+file+'，修复后会自动重试。','The user checks '+(key??(label??'nxbridge')+' configuration')+'. Automatic retry after backoff.');
  }
  if(/invalid_json|protocol|invalid_response|-3260[012]|schema/.test(code))return{code,layer:'protocol',causeClass:'protocol',userText:'原生协议无法兼容，已停止相同请求。',action:{owner:'model',text:'Report the protocol compatibility fault once; do not repeat the same request.'}};
  if(/timeout|disconnect|ECONN|EPIPE|ETIMEDOUT|unreachable|offline|attach_failed/.test(code))return{code,layer:'transport',causeClass:'transient',userText:'搭档连接暂时中断，消息已保留，后台正在退避重连。',action:{owner:'runtime',text:'后台自动重连；结果不明的发送不重放。'}};
  return{code,layer:'delivery',causeClass:'unknown',userText:'搭档投递尚未确认，消息已保留，正在核验。',action:{owner:'runtime',text:'核验原编号的投递结果。'}};
}


export class RuntimeIncidents {
  private readonly probes=new Map<string,Probe>();
  constructor(private storage:Store,private now=Date.now){}
  scope(peer:Peer,endpoint?:Endpoint):string{
    return runtimeStamp(memberStamp(peer,this.storage.cooperationFor(peer.id),this.storage.bindings.current(peer.id),endpoint),endpoint?.deliveryRevision);
  }
  current(peer:Peer,endpoint?:Endpoint):IncidentStatus|undefined{
    if(!endpoint?.active)return;
    const value=this.storage.setting<Incident>(key(peer.id));
    if(!value||value.closed||runtimeStable(value,this.now()))return;
    const target=runtimeTarget(this.storage,peer.id);
    if(!target||value.scope!==target.scope||value.scope!==scopeAt(target,peer,endpoint))return;
    const {scope:_scope,successAt,closed:_closed,...status}=value;

    if(successAt!==undefined)status.since=successAt;
    return status;
  }
  canAttempt(peer:Peer,endpoint?:Endpoint,recheck?:(at:number)=>void):boolean{
    const value=this.current(peer,endpoint);if(!value)return true;

    if(missingPath(value.code))return true;

    if(peer.host==='claude'&&peer.owner==='nxbridge'&&
      ['claude_bypass_disabled','claude_inbound_restricted','claude_policy_unverified'].includes(value.code))return true;
    const now=this.now();
    if(value.state==='recovering'||now<value.lastFailureAt||(value.retryAt??Infinity)<=now)return true;
    if(value.retryAt!==undefined)recheck?.(value.retryAt);
    return false;
  }
  canProbe(peer:Peer,endpoint:Endpoint):boolean{
    return this.probeable(this.current(peer,endpoint));
  }
  private probeable(i:IncidentStatus|undefined):boolean{
    return !!i&&i.state!=='recovering'&&(missingPath(i.code)||transient(i)&&!unsettledCount(this.storage.incomingDeliveryCounts(i.peerId)));
  }
  beginProbe(peer:Peer,endpoint:Endpoint|undefined,scope:string):Probe|undefined{
    if(!endpoint?.active)return;
    const target=runtimeTarget(this.storage,peer.id);
    if(!target||target.changing||target.scope!==scope||target.peer.owner!==peer.owner)return;
    const probe={scope,row:this.storage.rawSetting(key(peer.id))};
    this.probes.set(peer.id,probe);return probe;
  }
  private probeTarget(peer:Peer,probe:Probe){
    const target=runtimeTarget(this.storage,peer.id);

    if(target&&!target.changing&&target.peer.owner===peer.owner&&target.scope===probe.scope&&
      this.storage.rawSetting(key(peer.id))===probe.row)return target;
  }

  canInspect(peer:Peer,probe:Probe):boolean{
    if(this.probes.get(peer.id)!==probe)return false;
    const target=this.probeTarget(peer,probe);
    if(!target||target.member.paused)return false;
    const value=this.storage.setting<Incident>(key(peer.id));
    return !!value&&!value.closed&&value.scope===target.scope&&this.probeable(value);
  }
  finishProbe(peer:Peer,probe:Probe|undefined,issue?:string,verified=false):void{
    if(!probe||this.probes.get(peer.id)!==probe)return;
    this.probes.delete(peer.id);
    if(!issue&&!verified)return;
    this.storage.transaction(()=>{
      const target=this.probeTarget(peer,probe);if(!target)return;
      if(issue)this.failed(target.peer,target.endpoint,new BridgeError(issue,issue==='claude_inbox_missing'?
        'Claude inbox socket pathname missing':'Codex protected socket target pathname missing'),[],'probe');
      else{
        const value=this.storage.setting<Incident>(key(peer.id));
        if(value&&!value.closed&&value.scope===target.scope&&this.probeable(value))this.recover(target,value);
      }
    });
  }
  private invalidateProbe(id:string):void{
    const probe=this.probes.get(id);
    if(probe)this.storage.afterCommit('runtime_probe_superseded',()=>{if(this.probes.get(id)===probe)this.probes.delete(id);});
  }
  failed(peer:Peer,endpoint:Endpoint|undefined,error:unknown,messageIds:string[]=[],source:'delivery'|'probe'='delivery'):IncidentStatus{
    const target=runtimeTarget(this.storage,peer.id);
    const identity=target&&endpoint?scopeAt(target,peer,endpoint):this.scope(peer,endpoint);
    const before=this.storage.setting<Incident>(key(peer.id)),now=this.now(),cause=faultCause(error,peer.host,endpoint);
    const same=before&&!before.closed&&before.scope===identity&&!runtimeStable(before,now);
    const valid=endpoint?.active&&target?.scope===identity&&!target.changing;
    if(valid)this.invalidateProbe(peer.id);

    if(same&&before.state==='blocked'&&missingPath(cause.code)&&
      (before.code===cause.code||!missingPath(before.code))){
      const {scope:_scope,...status}=before;
      return status;
    }
    if(missingPath(cause.code)){
      const claude=cause.code==='claude_inbox_missing';
      Object.assign(cause,{layer:'transport',causeClass:'configuration'},peer.owner==='user'?missingSocketUserStep(cause.code,peer.sessionId):{
        userText:`后台 ${claude?'Claude':'Codex'} 接收消息的连接文件不见了（可能被系统清理删掉），正在空闲时自动重启恢复`,
        action:{owner:'runtime',text:claude?'在安全空闲点自动恢复同一会话；待发消息保留，结果不明的发送不重放。':'只在核验原连接和全部工作空闲后恢复同一会话；待发消息保留，结果不明的发送不重放。'}});
    }
    const attempts=(same?before.attempts:0)+1,since=same&&before.code===cause.code?before.since:now;
    const value:Incident={id:same?before.id:randomUUID(),peerId:peer.id,scope:identity,...cause,state:['transient','unknown'].includes(cause.causeClass)?'observing':'blocked',since,lastFailureAt:now,attempts,
      message:cause.message??(cause.code==='reply_socket_conflict'?describeError(error):'Partner operation has not succeeded ('+cause.code+').'),
      affectedMessageIds:cause.code==='reply_socket_conflict'?messageIds:messageIds.slice(0,3)};
    value.retryAt=now+(source==='delivery'&&target?.member.kind==='room'?10000:
      value.state==='observing'?delays[Math.min(attempts-1,delays.length-1)]!:900000);
    if(!valid)return value;
    this.storage.setSetting(key(peer.id),value);this.storage.event('runtime.incident.failed',{peerId:peer.id,incidentId:value.id,layer:value.layer,causeClass:value.causeClass,code:value.code,attempts,retryAt:value.retryAt});return value;
  }
  succeeded(peer:Peer,endpoint?:Endpoint):void{
    if(!endpoint?.active)return;
    const target=runtimeTarget(this.storage,peer.id);
    if(target&&!target.changing&&target.scope===scopeAt(target,peer,endpoint))this.recover(target);
  }
  confirmReceipt(group:string,recipient:string,proof:DeliveryScope):boolean{
    const target=runtimeTarget(this.storage,recipient);
    if(!target||target.member.id!==group||target.changing||
      target.scope!==runtimeStamp(proof.recipient,proof.recipientRevision))return false;
    this.recover(target);
    return true;
  }
  private recover({peer,scope}:Target,value=this.storage.setting<Incident>(key(peer.id))):void{
    this.invalidateProbe(peer.id);
    if(!value||value.closed||value.scope!==scope)return;
    const now=this.now();
    if(runtimeStable(value,now)){this.storage.deleteSetting(key(peer.id));return;}
    if(value.successAt!==undefined&&value.successAt<=now)return;
    const {action:_action,retryAt:_retry,...rest}=value;
    this.storage.setSetting(key(peer.id),{...rest,successAt:now,state:'recovering',
      userText:'搭档投递通道已恢复，正在观察稳定性。',message:'Delivery transport recovered. Observing stability.'});
  }
  list(peers:{peer:Peer;endpoint?:Endpoint}[]):IncidentStatus[]{return peers.flatMap(({peer,endpoint})=>{const value=this.current(peer,endpoint);return value?[value]:[];});}
}
