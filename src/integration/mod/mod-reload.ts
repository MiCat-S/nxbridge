import {QUIET_MS} from '../../shared/status-visibility.js';
import type {Peer} from '../../types.js';
import {MOD_RELOAD_SETTLE_MS,occupied,reloadAction,reloadRecord,unconfirmedLimit,
  type ModReloadEvidence,type ModReloadRecord,type ReloadAction,type ReloadBlocker,type ReloadCommand,type SettingStore} from './mod-reload-ledger.js';
export {MOD_RELOAD_SETTLE_MS,MOD_RELOAD_STABLE_MS,MOD_RELOAD_UNKNOWN_LIMIT,RELOAD_BLOCKERS,RELOAD_RESULTS,RELOAD_TRIGGERS,
  clearReloadCommand,expireReload,modReloadNeedsRecovery,reconcileReload,recordReloadAttempt,reloadAction,reloadBlocked,
  reloadCommand,reloadCommandPending,type ModReloadEvidence,type ReloadAction,type ReloadCommand,type ReloadSource,type ReloadUpdate} from './mod-reload-ledger.js';

export const MOD_RELOAD_ATTEMPT_MS=30_000;
export const MOD_STALE_NOTICE_MS=180_000;
export const RELOAD_COMMAND_PENDING=(name:string)=>({
  zh:name+'（Claude）的插件重载指令还没执行完，消息投递和空闲重启先等着，消息都还在。它执行完或原进程退出后会自动继续，不用操作。',
  en:'Plugin reload command for '+name+' (Claude) still pending. Deliveries + idle restart wait, msgs kept. Resumes on completion or source exit. No user action.',
});

export const CLAUDE_OLD_MOD_STEP={
  zh:'想用上新版：在独立终端运行 nxbridge update 重新同步 Claude 插件。',
  en:'To load the new version, run nxbridge update in an independent terminal to sync the Claude plugin again.',
};

const RELOAD_STILL_OLD={
  zh:'插件已重载，但本窗口仍在用旧版；可能是 Claude 的插件缓存没有更新。',
  en:'The reload ran and this window still uses the old plugin. The Claude plugin cache may be out of date.',
};

export type VersionReloadOutcome={kind:'unknown'|'unavailable'|'executed'|'unconfirmed_limit';text?:string;legacy?:true;policy?:true};
interface ReloadStatus {
  integrationAction?:ReloadAction;
  integrationReloadCommand?:Pick<ReloadCommand,'attemptId'|'targetRevision'|'completedAt'|'leaseId'|'legacy'>;
  integrationReloadOutcome?:(VersionReloadOutcome|{kind:'pending'})&{targetRevision:string;human_message?:string;model_message?:string;user_step?:'/reload-plugins'};
}

export function reloadOutcome(store:SettingStore,peerId:string,targetRevision:string,evidence?:ModReloadEvidence,now=Date.now()):VersionReloadOutcome|undefined{
  const record=reloadRecord(store,peerId,now);
  if(record?.targetRevision===targetRevision&&(!evidence||record.scope===evidence.scope))return outcomeFor(record);
}
function outcomeFor(record:ModReloadRecord):VersionReloadOutcome|undefined{
  const progress=record.progress;
  const detail=progress&&progress.kind!=='waiting'&&progress.text?{text:progress.text}:{};
  if(progress?.kind==='unknown'&&unconfirmedLimit(progress))return{kind:'unconfirmed_limit',...detail};
  if(progress?.kind==='reserved'||progress?.kind==='unknown')return{kind:'unknown',...detail};
  if(progress?.kind==='executed'||progress?.kind==='unavailable')return{kind:progress.kind,...detail,...(progress.policy?{policy:true}:{})};
  if(record.attemptedAt!==undefined)return{kind:'unconfirmed_limit',legacy:true};
}

export function reloadOutcomeModelText(outcome:VersionReloadOutcome|undefined,owner:Peer['owner'],sessionId?:string|null):string|undefined{
  if(!outcome||outcome.kind==='unknown')return;
  if(owner==='nxbridge')return;
  const resume=sessionId&&/^[a-zA-Z0-9_-]+$/.test(sessionId)?' (claude --resume '+sessionId+')':'';
  if(outcome.kind==='executed')
    return RELOAD_STILL_OLD.en+' '+CLAUDE_OLD_MOD_STEP.en;

  if(outcome.kind==='unavailable')return outcome.policy
    ?'Claude does not allow automatic plugin reload in this session. Tell the user: type /reload-plugins when this window is idle.'
    :'This Claude session does not support automatic plugin reload; the new plugin loads when the session next starts. To use it now, tell the user: reopen the session'+resume+'.';

  return (outcome.legacy?'The plugin reload result is unconfirmed.':'The plugin reload result is unconfirmed after three attempts. Automatic retries have stopped.')+
    ' Tell the user: reopen this Claude session'+resume+' to load the new plugin.';
}

const blockerText:Record<ReloadBlocker,{zh:string;en:string}>={subagent:{zh:'后台子代理',en:'subagent'},teammate:{zh:'后台队友',en:'teammate'},workflow:{zh:'后台工作流',en:'workflow'},unknown:{zh:'后台任务',en:'task'}};
export const reloadBlockerLabel=(blocker:ReloadBlocker,language:'zh'|'en'='zh')=>blockerText[blocker][language];
type ReloadPeer=Pick<Peer,'id'|'owner'|'sessionId'|'state'>;
const verificationDue=(state:Peer['state'],at:number,now:number)=>state!=='busy'&&now-at>=MOD_RELOAD_SETTLE_MS;
function reloadOutcomeHumanText(outcome:VersionReloadOutcome|undefined,peer:ReloadPeer,since:number,now:number,record:ModReloadRecord|undefined,manual:boolean):string|undefined{
  if(!outcome||outcome.kind==='unknown'){
    if(now-since<QUIET_MS)return;
    const blocked=record?.blocked;
    if(blocked&&!blocked.cleared)return '新版插件要等'+reloadBlockerLabel(blocked.kind)+'结束后才能加载。'+
      (peer.owner==='user'&&blocked.turns>=3?'也可以在空闲时输入 /reload-plugins 加载。':'');
    if(outcome)return '尚未确认新版插件是否已加载。'+(manual?'可在空闲时输入 /reload-plugins。':'');
    if(!manual||record?.progress)return '新版插件正在等待安全的加载时机。';
    return '本窗口仍在用旧版插件。要现在加载新版，请在空闲时输入 /reload-plugins。';
  }
  const {kind}=outcome;

  if(peer.owner==='nxbridge')return;
  if(kind==='executed')return RELOAD_STILL_OLD.zh+CLAUDE_OLD_MOD_STEP.zh;
  const resume=peer.sessionId&&/^[a-zA-Z0-9_-]+$/.test(peer.sessionId)?'（终端里可运行 claude --resume '+peer.sessionId+'）':'';
  if(kind==='unavailable')return outcome.policy
    ?'Claude 不允许插件在这个会话里自动重载，请在空闲时输入 /reload-plugins 加载新版插件。'
    :'这个 Claude 会话不支持插件自动重载，新版插件会在会话下次启动时加载；想马上用新版，请重开这个会话'+resume+'。';
  return (outcome.legacy?'插件是否已重载尚未确认':'连续 3 次没能确认插件已重载，不再自动重试')+'；请重开这个会话'+resume+'，新版插件会随之加载。';
}

function waitingStep(elapsed:number){
  const minutes=Math.floor(elapsed/60_000);
  const [age,unit,en]=minutes<60?[minutes,'分钟','min']:minutes<1440?[Math.floor(minutes/60),'小时','h']:[Math.floor(minutes/1440),'天','d'];
  return {user_step:'/reload-plugins' as const,
    human_message:`这个窗口还没能自动换上新版 nxbridge 插件（已等 ${age} ${unit}）。空闲时输入 /reload-plugins 就能换上，消息不受影响。`,
    model_message:`Updated nxbridge plugin not loaded in this window after ${age} ${en}. Type /reload-plugins when idle (messages unaffected).`};
}

export function reloadStatusView(store:SettingStore,peer:ReloadPeer,evidence:ModReloadEvidence|undefined,targetRevision:string,offer:boolean,now=Date.now(),busy=false):ReloadStatus{
  const view:ReloadStatus={};
  const action=offer?reloadAction(store,peer.id,evidence,targetRevision,now):undefined;
  if(action)view.integrationAction=action;
  const record=reloadRecord(store,peer.id,now),command=record?.command;

  if(command&&!command.legacy){
    const {attemptId,targetRevision,completedAt,leaseId}=command;
    view.integrationReloadCommand={attemptId,targetRevision,completedAt,leaseId};
  }
  if(!evidence)return view;
  const current=record?.targetRevision===targetRevision&&record.scope===evidence.scope?record:undefined;
  const outcome=current&&outcomeFor(current);
  if(occupied(record)){
    view.integrationReloadOutcome={kind:'unknown',targetRevision};
    return view;
  }

  const manual=peer.owner==='user'&&peer.state==='ready'&&!busy;
  if(current?.progress?.kind==='waiting'&&!current.blocked&&manual&&now-evidence.since>=QUIET_MS){
    view.integrationReloadOutcome={kind:'pending',targetRevision,...waitingStep(now-evidence.since)};
    return view;
  }

  const checking=peer.owner==='user'&&current?.progress?.kind==='executed'&&!verificationDue(peer.state,current.progress.at,now);
  const humanMessage=checking?RELOAD_STILL_OLD.zh:reloadOutcomeHumanText(outcome,peer,evidence.since,now,current,manual);
  const modelMessage=checking?RELOAD_STILL_OLD.en:reloadOutcomeModelText(outcome,peer.owner,peer.sessionId);
  view.integrationReloadOutcome={...(outcome??{kind:'pending' as const}),targetRevision,
    ...(humanMessage?{human_message:humanMessage}:{}),...(modelMessage?{model_message:modelMessage}:{})};
  return view;
}







export function modStaleNotice(store:SettingStore,peer:Pick<Peer,'id'|'state'>,staleSince:number,targetRevision:string|undefined,now=Date.now(),scope?:string,held=false):{tier:3|4}|undefined{
  const record=reloadRecord(store,peer.id,now);
  if(occupied(record))return;
  const current=record&&record.targetRevision===targetRevision&&(scope===undefined||record.scope===scope)?record:undefined;

  if(current?.offeredAt===undefined)return !held&&now-staleSince>=MOD_STALE_NOTICE_MS?{tier:4}:undefined;
  const progress=current.progress;
  if(progress?.kind==='unavailable'||unconfirmedLimit(progress))return{tier:3};
  const settled=progress?.kind==='executed'?progress.at:current.attemptedAt;
  if(settled!==undefined)return verificationDue(peer.state,settled,now)?{tier:3}:undefined;
  if(!progress&&now-current.offeredAt>=MOD_RELOAD_ATTEMPT_MS)return{tier:4};
}
