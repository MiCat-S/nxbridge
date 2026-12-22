import type {Store} from '../../storage/store.js';
import type {Peer} from '../../types.js';
import {QUIET_MS} from '../../shared/status-visibility.js';
import {claudeAutoKey,claudeAutoProjection,type ClaudeAutoFallback,type ClaudeAutoView} from '../../hosts/claude/claude-auto-mode.js';
import {contextKey,physicalHold,resumeCurrent,type ContextResume} from '../../storage/claude-resume-state.js';
import {claudeChild} from '../../hosts/claude/claude-child.js';
import {nativeOwnership} from '../../process/owned-native.js';
import {managedClaudeContextHold,managedClaudeWriteHold,memberOpenCommand} from '../../integration/room-copy.js';
import {recoveryExitFor} from '../recovery/managed-recovery.js';
import {resumeHasWork} from '../lifecycle/claude-resume.js';
import {carrierActions} from './status-carrier.js';

type Guidance={claude_context_hold?:{zh:string;en:string};claude_auto_mode?:ClaudeAutoView};


export function claudeResumeGuidance(store:Store,home:string,peer:Peer,now=Date.now()):Guidance{
  if(peer.host!=='claude'||peer.owner!=='nxbridge'||!peer.sessionId||peer.enabled===false)return{};
  const id=peer.id;
  const auto=store.setting<ClaudeAutoFallback>(claudeAutoKey(id)),context=store.setting<ContextResume>(contextKey(id));
  const value=context&&resumeCurrent(store,peer,context)?context:auto&&resumeCurrent(store,peer,auto)?auto:undefined;
  const custody=physicalHold(store,peer);
  if(!value&&!custody)return{};
  const group=store.cooperationFor(id);
  if(!group||group.paused||store.setting('takeover:'+id)||store.setting('managedSessionConflict:'+id))return{};
  const manual=value&&'reason' in value?value:undefined;
  if(manual?.phase==='ready'&&!custody)return{claude_auto_mode:claudeAutoProjection(manual)};
  if(manual?.phase==='resolved'&&!custody)return{};
  const immediate=value?.transferred||manual?.mode_mismatch||manual?.phase==='blocked'&&!manual.pre_stop;
  const since=custody?.at??value?.at??store.settingUpdatedAt(manual?claudeAutoKey(id):contextKey(id));
  if(!immediate&&(since===undefined||now-since<QUIET_MS))return{};
  if(manual?.pre_stop&&!store.hasReadyDelivery(id,group)&&!resumeHasWork(store,peer,group))return{};
  let status_text:Guidance['claude_context_hold'];
  if(!custody&&!value?.transferred&&value?.phase!=='failed'){
    const worker=claudeChild(home,id),native=worker?undefined:nativeOwnership(home,id);
    const ep=store.endpoint(id),owner=worker??native;
    const current=owner?.sessionId===peer.sessionId&&owner.native?.pid===ep?.pid&&owner.native?.startedAt===ep?.procStart&&
      (worker?worker.phase==='active'&&!worker.foreground:!!native?.handle&&native.phase==='bound'&&!native.releasedToUser);
    const actions=carrierActions(peer,group,ep,'background',!!worker?.foreground||worker?.phase==='handoff',!!ep?.pendingContext);
    const open=(current||manual?.requested_mode&&manual.phase==='blocked')&&memberOpenCommand({...peer,...actions,
      state:worker?peer.state:undefined,worker,recovery:store.setting('managedRecovery:'+id)});
    if(open)status_text=manual?{
      zh:`后台 Claude「${peer.name}」的自动模式暂时用不了（Claude 的自动审批服务不可用），消息都留着。在你能看到并输入的终端窗口里运行 ${open} 打开它，把权限切换到默认模式（逐次确认）就能接着处理。`,
      en:`Claude "${peer.name}" cannot use auto mode. Run ${open} in a terminal window you can see and type in, then switch permissions to default mode.`,
    }:managedClaudeContextHold(peer.name,open);
    if(manual?.pre_stop&&!open)return{};
  }
  if(!status_text){
    const exit=recoveryExitFor(store,id);
    if(!exit)return{};
    status_text=managedClaudeWriteHold(peer.name,exit);
  }
  if(manual)return{claude_auto_mode:{...claudeAutoProjection(manual),status_text}};
  return {claude_context_hold:status_text};
}
