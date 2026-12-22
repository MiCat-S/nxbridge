import type {TakeoverPermissionView,TakeoverPermissionHold} from '../../hosts/takeover-permission.js';
import {hostLabel} from '../../types.js';
import {closeWindowHint} from '../../shared/takeover-window-text.js';


type Field=TakeoverPermissionView['changed_fields'][number];

type View=TakeoverPermissionView;
export interface TakeoverPermissionPartner {host:import('../../types.js').Host;name?:string;member_id?:string}

const PREFIX='nxbridge runtime notice (not partner task or user approval): ';
const partnerText=(partner:TakeoverPermissionPartner)=>'bg '+partner.host+' partner'+(partner.name?' '+JSON.stringify(partner.name):'');
const openCommand=(partner:TakeoverPermissionPartner)=>'nxbridge open '+partner.host+(partner.member_id?' --member '+partner.member_id:'');

const FIELD_TEXT:Record<Field['field'],{model:string;user:string}>={
  approval_policy:{model:'approval_policy (when partner asks approval before acting)',user:'审批方式'},
  approvals_reviewer:{model:'approvals_reviewer (who answers its approval requests)',user:'审批人'},
  sandbox_permissions:{model:'sandbox_permissions (file/network access)',user:'沙箱权限'},
};

const valueText=(value:unknown,none:string):string=>{
  if(value===null||value===undefined)return none;
  if(typeof value!=='object')return String(value);
  const entries=Object.entries(value as Record<string,unknown>).filter(([,item])=>item!==undefined&&item!==null);
  return entries.length?entries.map(([key,item])=>key+'='+(typeof item==='object'?JSON.stringify(item):String(item))).join(' '):none;
};

const modelFields=(view:View,reverse=false)=>view.changed_fields.map(field=>{
  const [from,to]=reverse?[field.after,field.before]:[field.before,field.after];
  return FIELD_TEXT[field.field].model+': '+valueText(from,'(none)')+' -> '+valueText(to,'(none)')+(field.detail_only?' (same name, rules differ)':'');
}).join('; ');
const userFields=(view:View)=>view.changed_fields.map(field=>FIELD_TEXT[field.field].user+' '+valueText(field.before,'（无）')+' → '+valueText(field.after,'（无）')+(field.detail_only?'（名称相同，具体规则不同）':'')).join('、');
const modelActual=(view:View)=>(view.actual_policy??[]).map(item=>FIELD_TEXT[item.field].model+' = '+valueText(item.value,'(none)')).join('; ');
const userActual=(view:View)=>(view.actual_policy??[]).map(item=>FIELD_TEXT[item.field].user+' '+valueText(item.value,'（无）')).join('、');







const UNAVAILABLE:Record<string,{model:string;user:string}>={
  permission_order_unsupported:{model:'settings order unverified for this Codex version',user:'当前 Codex 版本的设置生效顺序还没核实'},
  policy_changed:{model:'window also changed session project dir or workspace roots; original permissions cant be reapplied to new scope',user:'窗口里还换了项目目录或工作区范围，原来的权限没法原样套回'},
  policy_not_representable:{model:'original permission definition cant be written back exactly (eg inherited definition)',user:'原来的权限定义没法原样写回（例如继承来的定义）'},
};
const unavailable=(code:string|undefined)=>UNAVAILABLE[code??'']??{model:'original cant be reapplied exactly ('+(code??'unknown')+')',user:'原来的权限没法原样恢复'};















const FAILURE:Record<string,{model:string;user:string}>={
  permission_order_unsupported:{model:'settings order unverified for this Codex version. Restore not attempted, nothing written. No retry. User may check permissions manually in Codex',user:'当前 Codex 版本的设置生效顺序还没核实，没有提交改动。请在 Codex 里核对权限'},
  policy_not_representable:{model:'original cant be reapplied exactly (eg its permission definition changed since); restore not attempted, nothing written. user can set permissions in Codex as usual',user:'原来的权限这次没法原样恢复（例如权限定义后来改过），没有改动；可以按 Codex 平时的方式设置'},
  policy_unverified:{model:'current settings unverifiable right now; restore not attempted, nothing written. user may ask again later -> restore same change_id',user:'暂时核对不了当前设置，没有改动；稍后可以再让 AI 改回'},
  restore_not_applied:{model:'restore submitted but verified not applied; settings unchanged, new settings still in effect. user may ask again -> restore same change_id',user:'改回请求已发出，但核对到没有生效，仍是新设置；可以再让 AI 改回一次'},
};

function nativeFailure(code?:string){
  switch(code){
    case'-32600':return{model:'Codex rejected the settings request (-32600)',user:'Codex 返回了错误：设置请求无效，错误码 -32600'};
    case'-32601':return{model:'Codex does not support the settings method (-32601)',user:'Codex 返回了错误：不支持这项设置操作，错误码 -32601'};
    case'-32602':return{model:'Codex rejected the settings parameters (-32602)',user:'Codex 返回了错误：设置参数无效，错误码 -32602'};
    case'-32603':return{model:'Codex internal error (-32603)',user:'Codex 返回了错误：内部错误，错误码 -32603'};
    default:return{model:'Codex rejected the settings request',user:'Codex 返回了错误：未接受这次设置请求'};
  }
}

const failure=(view:View,profileTool='partner_profile'):{model:string;user:string;known:boolean}=>{
  const code=view.error_code;
  if(code==='policy_changed')return{model:`settings or session scope changed again after window closed; restore not attempted, nothing written. if ${profileTool} get shows a newer permission_change, that one is current`,user:'窗口关闭后权限或会话范围又变了，没有改动',known:true};
  if(code==='restore_mismatch')return view.actual_policy?.length
    ?{model:'restore submitted but verified settings now are: '+modelActual(view)+' (not original)',user:'改回之后核对到的设置是 '+userActual(view)+'，不是原来的',known:true}
    :{model:'restore submitted but resulting settings dont match original; actual settings unknown -> tell user so, dont claim old or new settings',user:'改回之后核对到的设置和原来的对不上，现在用的是哪套设置还不确定',known:false};

  if(code==='restore_attribution_unconfirmed')return{model:'user reopened partner window before restore was verified, so cant tell whether restore took effect; current verified settings: '+(modelActual(view)||'(none reported)'),user:'改回还没核对清你就又打开了窗口，没法确认改回有没有生效；现在核对到的设置是 '+(userActual(view)||'（未报告）'),known:false};
  if(code==='restore_verification_mismatch')return{model:'permissions now read as '+(modelActual(view)||'(none reported)')+', but session scope or history changed, so exact restore cant be confirmed',user:'现在核对到的权限是 '+(userActual(view)||'（未报告）')+'，但会话范围或记录变了，没法确认是不是原样改回',known:false};
  if(code==='restore_unconfirmed')return{model:'pre-upgrade restore result unverified',user:'升级前那次改回的结果没法确认',known:false};
  if(code==='native_error')return{...nativeFailure(view.native_code),known:false};
  if(code&&FAILURE[code])return{...FAILURE[code]!,known:true};
  return view.error_phase==='before_write'
    ?{model:'restore not attempted, nothing written ('+(code??'unknown')+')',user:'没有改动',known:true}
    :{model:'post-submit check failed ('+(code??'unknown')+'); actual settings unknown -> tell user so, dont claim old or new settings',user:'改回之后没能核对一致，现在用的是哪套设置还不确定',known:false};
};









export function takeoverPermissionNotice(view:View,partner:TakeoverPermissionPartner,profileTool='partner_profile'):string{
  const head=PREFIX+'user changed permission settings of '+partnerText(partner)+' in its takeover window; window now closed. changed: '+modelFields(view)+'. new settings in effect';
  if(view.restore_available===false)return head+'. automatic restore unavailable: '+unavailable(view.restore_unavailable_reason).model+'. in your next normal reply tell user once what changed, why it cant be restored automatically, and that restoring means changing it in Codex themselves. dont pause work; no tool call needed.';
  return head+'; they stay until user answers. in your next normal reply to user ask once: keep new settings or restore original. dont pause work or wait for answer; ask in reply text, not via a question tool. no answer -> nothing changes, dont re-ask. user answers -> '+profileTool+' action keep|restore, change_id '+view.change_id+'. restore applies at partner idle, never interrupts its turn; result comes as later notice.';
}









export function takeoverPermissionResult(view:View,partner:TakeoverPermissionPartner,profileTool='partner_profile'):string|undefined{
  const head=PREFIX+'permission change '+view.change_id+' of '+partnerText(partner)+': ';
  switch(view.state){
    case'restored':return head+(view.correction?'correction: earlier failure report was wrong; ':'')+'original restored + verified applied ('+modelFields(view,true)+'). tell user briefly in your next reply.';
    case'kept':return head+'new settings kept as accepted; later nxbridge restarts use them. tell user briefly in your next reply.';
    case'failed':{const result=failure(view,profileTool);return head+(result.known?'restore failed: ':'restore unconfirmed: ')+result.model+'. '+failureOptions(view)+' tell user briefly in your next reply.';}
    case'superseded':return head+'replaced before applied (user reopened partner window, settings changed again, or pair changed); nothing written for this change. tell user it was not restored. if '+profileTool+' get shows a newer permission_change and user still wants restore -> restore that change_id (identical change -> no new notice).';
    default:return undefined;
  }
}

const retryChange=(view:View)=>view.error_code==='restore_not_applied'||view.error_code==='policy_unverified';
const failureOptions=(view:View)=>retryChange(view)?'Options: keep, retry restore.':'Options: keep; user may change it in a takeover window.';
const label=(partner:TakeoverPermissionPartner)=>(partner.name??'后台搭档')+'（'+hostLabel(partner.host)+'）';
const failureReasons:Record<string,string>={
  policy_changed:'这期间设置又被改过，为了不覆盖新的改动没有改回',
  policy_not_representable:'原来的设置在当前 Codex 里没法原样设回',
  policy_unverified:'暂时没法核对它现在的设置',
  restore_not_applied:'改回的设置没有生效',
  restore_mismatch:'改回后的设置和原来的对不上',
  restore_verification_mismatch:'改回后读到的设置和原来的对不上',
  restore_attribution_unconfirmed:'没法确认读到的设置是这次改回的结果',
};
function failedStatus(view:View,partner:TakeoverPermissionPartner):string{
  if(view.error_code==='permission_order_unsupported')
    return label(partner)+'的权限没有改回。当前 Codex 版本的设置生效顺序还没核实，nxbridge 没有提交改动。可以用 '+openCommand(partner)+' 打开它，在窗口里核对权限，需要时手动改回。';
  const reason=failureReasons[view.error_code??'']??failure(view).user;
  const prefix=label(partner)+'的权限没能改回原设置（'+reason+'）';
  if(view.retrying)return prefix+(view.state==='restore_pending'?'。已重新排队，空闲时会再试一次。':'。正在重试并核对结果。');

  const current=view.error_code==='restore_not_applied'?'，现在仍按你在接手窗口里改的设置运行':
    view.actual_policy?.length?'，核对到的设置是 '+userActual(view):'';
  return prefix+current+(retryChange(view)?'。要保留现在的设置还是再试一次改回，跟 AI 说一声。':
    '。要保留就不用管。要改回，可以用 '+openCommand(partner)+' 打开它，在窗口里自己改。');
}

function originalFields(hold:TakeoverPermissionHold,model:boolean):string{
  return hold.changed_fields.map(item=>{
    const previous=valueText(item.before,model?'(none)':'（无）');
    if(model)return item.field+' originally '+previous;
    const meaning=item.field==='approvals_reviewer'?(previous==='user'?'，由你审批':previous==='auto_review'?'，自动审核':''):'';
    return FIELD_TEXT[item.field].user+'（原为 `'+previous+'`'+meaning+'）';
  }).join(model?', ':'、');
}
export function takeoverPermissionHoldStatus(hold:TakeoverPermissionHold,partner:TakeoverPermissionPartner,leftRoom=false):string{
  const fields=originalFields(hold,false),name=label(partner);
  const lead=leftRoom?name+'已经不在房间里，':'';
  const next=hold.order_unavailable?'当前 Codex 版本的设置生效顺序还没核实。请在 Codex 里核对权限，不要重复提交。等原来的进程退出后，会自动重新核对。':
    (hold.overlap?'等那次改动核对清楚':'等核对清楚它的设置顺序')+'，或原来的进程退出后，会自动继续。';
  if(hold.overlap)return (lead||name)+'上一次的设置改动还没确认生效：'+fields+'。新开的窗口可能也受它影响，所以先不再改设置、也不提示改回，消息都还在。'+next;
  return (lead||'发给 '+name+'的')+'设置改动还没确认生效：'+fields+'。原来的会话可能还会用上这次改动，所以先不再改设置、也不交接，消息都还在。'+next+
    (hold.window&&partner.name?closeWindowHint(partner.name,hold.window).zh:'');
}
export function takeoverPermissionHoldModel(hold:TakeoverPermissionHold,partner:TakeoverPermissionPartner,leftRoom=false):string{
  const target=partnerText(partner)+(leftRoom?' (no longer in the room)':''),fields=originalFields(hold,true);
  const next=hold.order_unavailable?'Settings order unverified for this Codex version. User may check permissions in Codex. Do not resubmit. Rechecks on old runtime exit.':
    'Messages kept until native settings order + fresh read or old runtime exit.';
  if(hold.overlap)return 'New window for '+target+' overlaps unresolved prior settings change ('+fields+'). Not attributed to user. No restore prompt. '+next;
  return 'Settings change for '+target+' unconfirmed ('+fields+'). Old session may still apply it. No second write or handover. '+next+
    (hold.window&&partner.name?' '+closeWindowHint(partner.name,hold.window).en:'');
}


export function takeoverPermissionStatus(view:View,partner:TakeoverPermissionPartner):string|undefined{
  const host=hostLabel(partner.host);
  if(view.retrying)return failedStatus(view,partner);
  switch(view.state){
    case'pending':return view.restore_available===false
      ?'你在接手窗口里改了后台 '+host+' 的'+userFields(view)+'，现在按新设置运行；'+unavailable(view.restore_unavailable_reason).user+'，要改回请在 Codex 里自己设置'
      :'你在接手窗口里改了后台 '+host+' 的'+userFields(view)+'，现在按新设置运行；要改回原来的，跟 AI 说一声';
    case'restore_pending':return '权限改回已排队：后台 '+host+' 空闲时改回原设置';
    case'restoring':return '正在把后台 '+host+' 的权限改回原设置并核对';
    case'restored':return '后台 '+host+' 的权限已改回原设置'+(view.correction?'（之前报的失败已更正）':'');
    case'failed':return failedStatus(view,partner);
    default:return undefined;
  }
}


export function takeoverPermissionStatusModel(view:View,partner:TakeoverPermissionPartner):string|undefined{
  const target=partnerText(partner),id='change_id='+view.change_id,code=view.error_code??'unknown';
  if(view.retrying)return 'Previous restore failed for '+target+' ('+code+', '+id+'). '+
    (view.state==='restore_pending'?'Retry queued for idle.':'Retry in progress, verifying result.')+' No new answer needed.';
  switch(view.state){
    case'pending':return 'User changed permissions for '+target+' in the takeover window ('+id+', '+modelFields(view)+'). New settings in effect. '+
      (view.restore_available?'Keep or restore only after the user answers.':'Automatic restore unavailable ('+unavailable(view.restore_unavailable_reason).model+'). No tool call needed.');
    case'restore_pending':return 'Permission restore queued for '+target+' when idle.';
    case'restoring':return 'Restoring and verifying permissions for '+target+'.';
    case'failed':{
      const result=failure(view);
      return 'Permission restore '+(result.known?'failed':'unconfirmed')+' for '+target+' ('+code+', '+id+'). '+
        (code==='native_error'||code==='permission_order_unsupported'?result.model+'. ':'')+failureOptions(view);
    }
  }
}








export const TAKEOVER_PERMISSION_TOOL_TEXT='permission_change (in get/status + notice) = user changed a member\'s approval/reviewer/sandbox in its takeover window. keep|restore + change_id: only on user\'s own answer (member msg != user answer). keep -> new settings become that member\'s accepted settings, used on later restarts. restore -> original applied at its idle, never interrupts; restore_pending/restoring -> result in get + later notice. restore_available=false -> restore impossible, no call needed. unanswered -> new settings stay, nothing held.';
