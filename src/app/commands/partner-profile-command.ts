import { administrativeTarget } from '../../broker/pairing/admin-target.js';
import { brokerCall } from '../../ipc/ipc.js';
import {BridgeError} from '../../shared/errors.js';
import {hostLabel,type Host,type ModelProfile} from '../../types.js';
import {PROFILE_SOURCE_LABELS} from '../../integration/mcp/presentation.js';

export async function partnerProfileCommand(args:string[]):Promise<unknown>{
  const rawHost=typeof args[0]==='string'?args[0].trim().toLowerCase():'';
  const host:Host=rawHost==='codex'||rawHost==='claude'?rawHost:rawHost==='agy'||rawHost==='gemini'?'agy':(()=>{throw new BridgeError('invalid_arguments','用法：nxbridge partner-profile codex|claude|agy [目标] [--model <模型>] [--effort <推理强度>] [--service-tier <档位>] [--reset] [--json]');})();
  const target:string[]=[],profile:ModelProfile={};let reset=false;
  for(let index=1;index<args.length;index++){
    const flag=args[index]!;
    if(flag==='--json')continue;
    if(flag==='--reset'){if(reset)throw new BridgeError('invalid_arguments','--reset 不能重复。');reset=true;continue;}
    const value=args[++index];if(!value||value.startsWith('--'))throw new BridgeError('invalid_arguments','参数缺少值：'+flag);
    if(flag==='--model'||flag==='--effort'||flag==='--service-tier'){
      const field=flag==='--model'?'model':flag==='--effort'?'effort':'serviceTier';
      if(field==='serviceTier'&&host!=='codex')throw new BridgeError('invalid_arguments','--service-tier 仅用于 Codex。');
      if(profile[field]!==undefined)throw new BridgeError('invalid_arguments','参数不能重复：'+flag);profile[field]=value;}
    else if(['--pair','--member','--session'].includes(flag))target.push(flag,value);
    else throw new BridgeError('invalid_arguments','未知参数：'+flag);
  }
  if(reset&&Object.keys(profile).length)throw new BridgeError('invalid_arguments','--reset 不能与 --model、--effort 或 --service-tier 同用。');
  return brokerCall('partner.profile',{...await administrativeTarget(target),host,...profile,action:reset?'reset':Object.keys(profile).length?'set':'get'},{mutation:reset||Object.keys(profile).length>0});
}

type DisplayProfile=Omit<ModelProfile,'serviceTier'>&{serviceTier?:string|null};
interface ProfileView {host:Host;effective:DisplayProfile;requested?:DisplayProfile;status:'pending'|'applied'|'failed'|'unknown'|'host';delivery_held?:boolean;warnings?:string[];verification_pending?:boolean;source?:'defaults'|'explicit';sources?:Record<string,string>;session_id?:string|null;error?:{code:string;message:string};tier_notice?:{message:string};tier_diagnostic?:{message:string};queued?:boolean;queued_request?:DisplayProfile}
const describe=(profile:DisplayProfile|undefined,sources?:Record<string,string>)=>[['model','模型'],['effort','推理强度'],['serviceTier','服务档位']].flatMap(([key,label])=>{
  const value=profile?.[key as keyof DisplayProfile];if(value===undefined)return[];
  const source=PROFILE_SOURCE_LABELS[sources?.[key!]??''];return[`${label} ${value??'未确认'}${source?'（'+source+'）':''}`];
}).join('，');
const reason=(view:ProfileView)=>(view.error?.message??'原因未知').trim().replace(/[。.]+$/,'');

export function formatPartnerProfile(view:ProfileView&{failure_text?:{zh:string}}):string{
  const host='后台 '+hostLabel(view.host);
  if(view.queued){
    const next=describe(view.queued_request),current=describe(view.effective)||'当前设置尚未确认';
    return host+'：'+current+'。\n'+(next?'新选择（'+next+'）':'清除单独选择的请求')+'已排队，等上次设置核对完再处理。消息照常收发。\n';
  }
  if(view.status==='failed'&&view.failure_text)return host+'：'+view.failure_text.zh+'\n';
  const tier=view.tier_notice??view.tier_diagnostic;
  const sources=view.warnings?.length?undefined:tier?{...view.sources,serviceTier:''}:view.sources;
  const current=describe(view.effective,view.status==='applied'&&!view.verification_pending?sources:undefined)||'搭档尚未报告生效设置',requested=describe(view.requested,view.sources);
  const state=view.status==='host'?'没有单独指定，按默认设置。':!requested?'没有单独指定；当前会话保持上面的设置。'
    :view.status==='applied'&&view.verification_pending?`正在重新核对${requested}是否仍然生效，消息继续投递。`
    :view.status==='applied'?(view.warnings?.length?`已记录${requested}，当前实际设置以上面的宿主回报为准，消息继续投递。`:tier?'已提交指定设置。':view.source==='explicit'?'这是为它指定的设置，已生效。':'按默认设置，已生效。')
    :view.status==='pending'?(view.session_id?`已记下${requested}，本轮结束后再应用，消息继续投递。`:`已记下${requested}，它启动时就用这个设置。`)
    :view.status==='unknown'?`指定的设置（${requested}）尚未确认生效，nxbridge 会继续核对。消息照常收发。`
    :`修改（${requested}）尚未确认生效。${reason(view)}。消息继续投递。`;
  return [host+'：'+current+'。',state,tier?.message,...view.warnings??[]].filter(Boolean).join('\n')+'\n';
}
