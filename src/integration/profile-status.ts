import {memberIsForeground,statusMemberName} from '../shared/host-metadata.js';
import {redactDiagnosticText} from '../shared/diagnostic-redaction.js';
import {QUIET_MS} from '../shared/status-visibility.js';
import {hostLabel,type ModelProfile} from '../types.js';

export interface ProfileStatus {
  status?:string;delivery_held?:boolean;queued?:boolean;paused_by_room?:boolean;
  at?:number;unknown_at?:number;failed_at?:number;error?:{code?:string;message?:string};
  requested?:ModelProfile;effective?:{model?:string|null;effort?:string|number|null;serviceTier?:string|null};
  differing_fields?:readonly ('model'|'effort')[];
  failure_text?:{zh:string;en:string};warnings?:readonly string[];
  tier_notice?:{message:string;requested?:string;reported?:string|null;saved?:string};
}

interface Member {
  host?:string;owner?:string;name?:string;label?:string;enabled?:boolean;host_enabled?:boolean;
  in_foreground?:boolean;user_window?:string;worker?:{phase?:string};
  partner_profile?:ProfileStatus;
}

const clean=(value:unknown)=>redactDiagnosticText(String(value)).replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu,' ').slice(0,120);
const subject=(member:Member)=>'「'+statusMemberName(member)+'」';
const acceptEn='Ask the AI in the original window to choose another setting or keep this one by resetting the member’s profile.';


export function standingProfileIssue(member:Member){
  const view=member.partner_profile;
  if(!view||view.queued||view.delivery_held)return;
  const who=subject(member),accept='要换别的设置，或就用现在的，告诉 AI 一声就行（比如“'+statusMemberName(member)+' 就用现在的设置”）。';
  if(view.status==='failed'&&view.failure_text)return {
    code:'profile_failed',since:view.failed_at,
    zh:who+view.failure_text.zh+accept,en:who+' '+view.failure_text.en+' '+acceptEn,
  };
  if(view.status!=='applied'||!view.warnings?.length)return;
  const fields=view.differing_fields??(['model','effort'] as const).filter(key=>
    view.requested?.[key]!==undefined&&view.requested[key]!==view.effective?.[key]);
  const values=(which:'requested'|'effective',en=false)=>fields.map(key=>{
    const value=view[which]?.[key],label=en?key:key==='model'?'模型':'推理强度';
    return label+' '+(value==null?(en?'unconfirmed':'未确认'):clean(value));
  }).join(en?', ':'，');
  const comparison=fields.length?'你选的是'+values('requested')+'，当前显示的是'+values('effective')+'。':'';
  const details=fields.length?' Requested '+values('requested',true)+'. Host reports '+values('effective',true)+'.':'';
  return {
    code:'profile_warning',
    zh:who+'现在用的设置和你选的不一样。'+comparison+'消息照常收发。'+accept,
    en:who+' is using different settings.'+details+' '+acceptEn+' Delivery continues.',
  };
}

export function tierIssueText(view:NonNullable<ProfileStatus['tier_notice']>){
  const requested=view.requested===undefined?'':' Requested '+clean(view.requested)+'.';
  const reported=view.reported!=null?'Codex reports '+clean(view.reported)+'.':view.saved?
    'Codex saved '+clean(view.saved)+' but has not confirmed the active tier.':'Codex has not reported the active tier.';
  return {zh:view.message,en:'Service tier.'+requested+' '+reported};
}

export function unknownProfileText(member:Member){
  const {host}=member,label=host==='agy'||host==='codex'||host==='claude'?hostLabel(host):'';
  const name=statusMemberName(member),prefix=name.toLowerCase()===label.toLowerCase()?'':label;
  return {
    zh:'还没确认 '+prefix+'「'+name+'」是否已换成你选的设置，nxbridge 会继续核对，消息照常收发。',
    en:(prefix?prefix+' ':'')+name+' has not confirmed the requested settings. nxbridge will keep checking. Delivery continues.',
  };
}


export function legacyProfileLines(member:Member,now=Date.now()){
  const view=member.partner_profile;
  if(!view||member.owner==='user'||memberIsForeground(member)||member.enabled===false||member.host_enabled===false)return [];
  const lines:string[]=[];
  if(member.host==='codex'&&view.tier_notice&&(!view.status||view.status==='applied'))lines.push(view.tier_notice.message);
  const issue=standingProfileIssue(member);
  if(issue)lines.push(issue.zh);
  else if(!view.queued&&!view.status&&view.warnings?.length)lines.push(...new Set(view.warnings));
  else if(view.status==='unknown'&&now-(view.unknown_at??view.at??now)>=QUIET_MS)
    lines.push(unknownProfileText(member).zh);
  else if(view.status==='pending'&&!view.paused_by_room&&view.at!==undefined&&now-view.at>=QUIET_MS)
    lines.push(subject(member)+'的模型设置将在空闲时更新，消息照常收发。');
  else if(!view.queued&&view.status==='failed'&&view.requested)
    lines.push(subject(member)+'没能确认是否已换成指定设置，消息照常收发。');
  else if(view.delivery_held&&view.status==='applied')
    lines.push(subject(member)+'的模型设置还要核对，消息照常收发。');
  return lines;
}
