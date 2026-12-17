import {modStaleNotice,reloadStatusView,type ModReloadEvidence} from '../../integration/mod/mod-reload.js';
import {MOD_REVISION} from '../../mod-revision.js';
import {applyStatusVisibility,QUIET_MS} from '../../shared/status-visibility.js';
import {currentMemberEndpoint} from '../rooms/member-facts.js';
import {compactKey,reloadInboxHeld,reloadWindowBusy} from './mod-inbox.js';
import type {DeliveryHealth} from './delivery.js';
import type {Store} from '../../storage/store.js';
import type {Peer} from '../../types.js';
import type {StatusProblem} from '../../integration/room-copy.js';

type Copy={zh:string;en:string};
export interface ModStatus {
  state?:string;
  since?:number;
  user_step?:string;
  retrying?:boolean;
  quiet?:boolean;
  status_text?:Copy;
}
const missing={zh:'还未核实 Claude 插件连接。',en:'Claude plugin connection unverified.'};
const waiting={zh:'正在等待加载新版 Claude 插件。',en:'Waiting for the updated Claude plugin.'};


export function modProblem(peerId:string,code:string,row:ModStatus,now=Date.now()):StatusProblem{
  const user=row.state==='user'||!!row.user_step;
  const problem:StatusProblem={member_id:peerId,code,owner:user?'user':'auto',since:row.since,
    ...(row.status_text??(code==='mod_missing'?missing:waiting))};
  if(row.quiet!==undefined)return{...problem,quiet:row.quiet};
  if(user||code==='claude_mod_restart'&&!row.state||row.state==='failed'&&!row.retrying)return problem;
  return applyStatusVisibility(problem,{since:row.since,quietWithoutSince:true},now);
}


export function modIntegrationIssue(peer:Peer,code:string,row:ModStatus,includeMessage:boolean,now=Date.now()){
  const {zh,en,quiet=false}=modProblem(peer.id,code,row,now);
  const {status_text:_copy,...progress}=row;
  return{peerId:peer.id,host:peer.host,code,...progress,quiet,
    ...(!quiet?{status_text:{zh,en},human_message:zh,model_message:en,...(includeMessage?{message:zh}:{})}:{})};
}

export function missingModStatus(since:number){return{state:'waiting',since,status_text:missing};}


export function staleModStatus(store:Store,notices:DeliveryHealth,peer:Peer,evidence:ModReloadEvidence,now=Date.now()){
  const {since,scope}=evidence;
  const endpoint=now-since>=QUIET_MS?currentMemberEndpoint(store,peer):undefined;
  const held=!!endpoint&&(!!store.setting(compactKey(peer.id))||reloadInboxHeld(store,notices,peer,endpoint));
  const candidate=modStaleNotice(store,peer,since,MOD_REVISION,now,scope,held)?.tier;
  const busy=held||reloadWindowBusy(endpoint);
  const outcome=reloadStatusView(store,peer,evidence,MOD_REVISION,false,now,busy).integrationReloadOutcome;
  const legacy=outcome&&'legacy'in outcome&&outcome.legacy;
  const state=peer.owner==='user'&&(legacy||candidate===3||outcome?.user_step)?'user':'waiting';
  const row={since,state,...(outcome?.user_step?{user_step:outcome.user_step}:{}),
    status_text:{zh:outcome?.human_message??waiting.zh,en:outcome?.model_message??waiting.en}};
  const tier=!candidate||modProblem(peer.id,'mod_stale',row,now).quiet?undefined:peer.owner==='nxbridge'?3:candidate;
  return{row,tier};
}
