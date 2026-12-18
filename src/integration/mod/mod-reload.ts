import {QUIET_MS} from '../../shared/status-visibility.js';
import {manualReloadAdvice} from './mod-capabilities.js';
import type {Peer} from '../../types.js';
import {eligibleElapsed,MOD_RELOAD_SETTLE_MS,occupied,reloadAction,reloadRecord,unconfirmedLimit,
  type ModReloadEvidence,type ModReloadRecord,type ReloadAction,type ReloadBlocker,type ReloadCommand,type SettingStore} from './mod-reload-ledger.js';
export {MOD_RELOAD_SETTLE_MS,MOD_RELOAD_STABLE_MS,MOD_RELOAD_UNKNOWN_LIMIT,RELOAD_BLOCKERS,RELOAD_RESULTS,RELOAD_TRIGGERS,
  clearReloadCommand,expireReload,modReloadNeedsRecovery,reconcileReload,recordReloadAttempt,reloadAction,reloadBlocked,
  reloadCommand,reloadCommandPending,type ModReloadEvidence,type ReloadAction,type ReloadCommand,type ReloadSource,type ReloadUpdate} from './mod-reload-ledger.js';

export const RELOAD_COMMAND_PENDING=(name:string)=>({
  zh:name+'（Claude）的插件重载指令还没执行完，消息投递和空闲重启先等着，消息都还在。它执行完或原进程退出后会自动继续，不用操作。',
  en:'Plugin reload command for '+name+' (Claude) still pending. Deliveries + idle restart wait, msgs kept. Resumes on completion or source exit. No user action.',
});

export const CLAUDE_OLD_MOD_STEP={
  zh:'想用上新版：在 AI 工具之外的普通终端运行 nxbridge update 重新同步 Claude 插件。',
  en:'To load the new version, run nxbridge update in a normal terminal outside AI tools to sync the Claude plugin again.',
};

const RELOAD_STILL_OLD={
  zh:'插件已重载，但本窗口仍在用旧版；可能是 Claude 的插件缓存没有更新。',
  en:'The reload ran and this window still uses the old plugin. The Claude plugin cache may be out of date.',
};

export type VersionReloadOutcome={kind:'unknown'|'unavailable'|'executed'|'unconfirmed_limit';text?:string;legacy?:true;policy?:true};
interface ReloadStatus {
  integrationAction?:ReloadAction;
  integrationReloadCommand?:Pick<ReloadCommand,'attemptId'|'targetRevision'|'completedAt'|'leaseId'|'legacy'>;
  integrationReloadOutcome?:(VersionReloadOutcome|{kind:'pending'})&{targetRevision:string;human_message?:string;model_message?:string;user_step?:'/reload-plugins';clean_boundary?:true};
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

function outcomeText(outcome:VersionReloadOutcome,manualReload?:boolean){
  if(outcome.kind==='executed')return{
    zh:RELOAD_STILL_OLD.zh+CLAUDE_OLD_MOD_STEP.zh,
    en:RELOAD_STILL_OLD.en+' '+CLAUDE_OLD_MOD_STEP.en,
  };

  if(outcome.kind==='unavailable'&&!outcome.policy&&manualReload!==true)return{
    zh:'这个 Claude 会话不支持插件自动重载，新版插件会在会话下次启动时加载。',
    en:'This Claude session does not support automatic plugin reload; the new plugin loads when the session next starts.',
  };
  const hint=manualReloadAdvice(manualReload);
  if(outcome.kind==='unavailable')return{
    zh:'Claude 不允许插件在这个会话里自动重载。'+hint.zh,
    en:'Claude does not allow automatic plugin reload in this session. '+hint.en,
  };
  return{
    zh:(outcome.legacy?'插件是否已重载尚未确认。':'连续 3 次没能确认插件已重载，不再自动重试。')+hint.zh,
    en:(outcome.legacy?'The plugin reload result is unconfirmed. ':'The plugin reload result is unconfirmed after three attempts. Automatic retries have stopped. ')+hint.en,
  };
}

export function reloadOutcomeModelText(outcome:VersionReloadOutcome|undefined,owner:Peer['owner'],manualReload?:boolean):string|undefined{
  if(outcome&&outcome.kind!=='unknown'&&owner==='user')return outcomeText(outcome,manualReload).en;
}

const blockerText:Record<ReloadBlocker,{zh:string;en:string}>={subagent:{zh:'后台子代理',en:'subagent'},teammate:{zh:'后台队友',en:'teammate'},workflow:{zh:'后台工作流',en:'workflow'},unknown:{zh:'后台任务',en:'task'}};
export const reloadBlockerLabel=(blocker:ReloadBlocker,language:'zh'|'en'='zh')=>blockerText[blocker][language];
type ReloadPeer=Pick<Peer,'id'|'owner'|'sessionId'|'state'>;

function manualStep(zh:string,en:string,supported?:boolean){
  const hint=manualReloadAdvice(supported);
  return{...(supported===true?{user_step:'/reload-plugins' as const}:{}),
    human_message:zh+hint.zh+'消息不受影响。',model_message:en+' '+hint.en+' Messages are unaffected.'};
}
function waitingStep(elapsed:number,supported?:boolean){
  const minutes=Math.floor(elapsed/60_000);
  const [age,unit,en]=minutes<60?[minutes,'分钟','min']:minutes<48*60?[Math.floor(minutes/60),'小时','h']:[Math.floor(minutes/1440),'天','d'];
  return manualStep(`这个窗口还没能自动换上新版 nxbridge 插件（已等 ${age} ${unit}）。`,
    `Updated nxbridge plugin not loaded in this window after ${age} ${en}.`,supported);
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
  const result:NonNullable<ReloadStatus['integrationReloadOutcome']>={...(outcome??{kind:'pending'}),targetRevision};
  view.integrationReloadOutcome=result;

  if(peer.owner!=='user'||peer.state!=='ready'||busy||current?.blocked&&!current.blocked.cleared)return view;
  if(outcome&&outcome.kind!=='unknown'){
    if(current?.progress?.kind==='executed'&&now-current.progress.at<MOD_RELOAD_SETTLE_MS)return view;
    const text=outcomeText(outcome,evidence.manualReload);
    result.human_message=text.zh;
    result.model_message=text.en;
  }else if(evidence.legacyOnly)view.integrationReloadOutcome={...result,...manualStep('这个窗口的 nxbridge 插件版本较旧，不能自动换新。',
    "This window's nxbridge plugin is too old to update itself.",evidence.manualReload)};
  else if(current?.eligibility?.firstCleanAt!==undefined){
    result.clean_boundary=true;
    const elapsed=eligibleElapsed(current.eligibility,now,evidence);
    if(elapsed>=QUIET_MS)view.integrationReloadOutcome={...result,...waitingStep(elapsed,evidence.manualReload)};
  }
  return view;
}


export function modStaleNotice(store:SettingStore,peer:Pick<Peer,'id'|'state'>,staleSince:number,targetRevision:string|undefined,
  now=Date.now(),scope?:string):{tier:3}|undefined{
  if(peer.state!=='ready'||now<staleSince)return;
  const record=reloadRecord(store,peer.id,now);
  if(!record||occupied(record)||record.targetRevision!==targetRevision||scope!==undefined&&record.scope!==scope)return;
  const phase=record.progress;
  if(phase?.kind==='unavailable'||unconfirmedLimit(phase))return{tier:3};
  const settled=phase?.kind==='executed'?phase.at:record.attemptedAt;
  if(settled!==undefined&&now-settled>=MOD_RELOAD_SETTLE_MS)return{tier:3};
}
