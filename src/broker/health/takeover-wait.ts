import {hostLabel,type Peer} from '../../types.js';
import type {StatusProblem} from '../../integration/room-copy.js';
import {QUIET_MS} from '../../shared/status-visibility.js';
import {BridgeError} from '../../shared/errors.js';
import {closeWindowHint,takeoverWindowText,type TakeoverWindowIdentity} from '../../shared/takeover-window-text.js';
import {compareWindowScope,currentWindowScope,type WindowScope} from '../../process/window-scope.js';
import type {Takeover} from '../recovery/takeover.js';
export type {TakeoverWindowIdentity} from '../../shared/takeover-window-text.js';

const wslName=(distro?:string)=>distro&&/^[\p{L}\p{N}][\p{L}\p{N}_. -]{0,63}$/u.test(distro)?'WSL '+distro:'WSL';
export function takeoverCommandDomain():string{
  return process.platform==='win32'?'Windows':process.platform==='darwin'?'macOS':
    process.env.WSL_DISTRO_NAME?wslName(process.env.WSL_DISTRO_NAME):'Linux';
}


export function takeoverWindowIdentity(lease:Pick<Takeover,'startedAt'|'window'|'foreground'|'adopted'>,
  local:WindowScope|undefined=currentWindowScope()):TakeoverWindowIdentity|undefined{
  const {window,startedAt}=lease;
  if(lease.adopted||window?.protocol==='adopted'||window?.notStarted||!lease.foreground&&!window?.entry&&!window?.natives.length||
    !Number.isSafeInteger(startedAt)||startedAt<=0||Number.isNaN(new Date(startedAt).getTime()))return;
  const identity:TakeoverWindowIdentity={opened_at:startedAt};
  const scope=window?.scope,location=compareWindowScope(scope,local);
  if(scope&&(location==='cross-machine'||location==='distro')){
    identity.origin=scope.domain==='wsl2'?wslName(scope.distro):({windows:'Windows',linux:'Linux',darwin:'macOS'})[scope.domain];
    if(location==='cross-machine')identity.other_machine=true;
  }
  return identity;
}


export function takeoverAcquisitionError(peer:Pick<Peer,'id'|'host'|'name'>,lease:Takeover,offer?:{token?:string;observing?:boolean;notify?:boolean}){
  const name=peer.name.replace(/[\p{Cc}\p{Cf}]/gu,' ');
  const identity=takeoverWindowIdentity(lease),window=identity&&takeoverWindowText(name,identity);
  const scope=lease.window?.scope,boot=scope?.bootId&&!lease.window?.previousClaudeBinding&&!lease.foreign?.length&&
    peer.host!=='codex'&&compareWindowScope(scope,currentWindowScope())==='same';
  const label=hostLabel(peer.host),foreign=lease.foreign?.length??0;
  const later='后来打开的 '+foreign+' 个窗口',original=window?.zh??name+' 之前的接管窗口';
  const target=foreign?(lease.conflictOnly?name+' '+later:original+'和'+later):original;
  const originalEn=window?.en??'the takeover window for '+JSON.stringify(name);
  const en=foreign?(lease.conflictOnly?'the later windows for '+JSON.stringify(name):originalEn+' and all later windows'):originalEn;
  let user_text=target+'还没确认关闭，所以暂时不能重新加入、配对或切换会话，以免两边同时写同一个会话。';
  let model_message='Rejoin, pairing or session switch refused to prevent concurrent writes. '+en+' not confirmed closed.';
  if(offer?.observing){
    user_text+='已收到关窗确认。nxbridge 正在核对原会话是否连续 2 分钟没有新写入，请勿重复确认。';
    model_message+=' The user already confirmed closure. Checking for 2 minutes without new writes. Do not ask again.';
  }else if(offer?.token){
    const domain=takeoverCommandDomain(),cmd='nxbridge confirm-closed --member '+peer.id+' --lease '+offer.token;
    user_text+='如果'+(foreign&&(!lease.conflictOnly||foreign>1)?'这些窗口都':'那个窗口')+'已经关了，可以由你本人在 '+domain+
      ' 的独立终端运行 '+cmd+' 确认。nxbridge 核实原会话连续 2 分钟没有新写入后，可以重试刚才的操作。';
    model_message+=' Only if '+(foreign?'all those windows are':'that window is')+' closed, the user may run '+cmd+' in an independent terminal on '+domain+
      '. Relay the command to the user. Never run it yourself. nxbridge checks for 2 minutes without new writes.';
  }else{
    user_text+='nxbridge 能确认'+(foreign?'这些窗口都':'那个窗口')+'退出后会自动放开'+(boot?'，最晚在电脑重启后':'')+'。需要的话可以先加入一个新的 '+label+' 成员。';
    model_message+=' Auto-clears on proven exit'+(boot?' (at latest after reboot)':'')+'. A new '+label+' member can be added meanwhile.';
  }
  if(offer?.notify){
    user_text+='核对通过后会通知发起这次操作的 AI 重试。';
    model_message+=' If still working on the same request, wait for the result. Retry that operation only if cleared.';
  }
  return Object.assign(new BridgeError('foreground_active',user_text),{user_text,model_message});
}

export interface TakeoverWait {
  since:number;
  reason:'missing'|'opaque'|'cross-machine'|'distro'|'legacy'|'stopping'|'settleFailed'|'asserted'|'foreign';
  readiness?:'active'|'unreadable'|'observing'|'blocked'|'paused'|'revoked'|'window';
  foreignCount?:number;
  includeOriginal?:boolean;
  directory?:string;
  failures?:number;
  cause?:'access'|'space'|'mismatch'|'unknown';

  token?:string;
  domain:string;
  window?:TakeoverWindowIdentity;
}

type Member=Pick<Peer,'name'|'host'>&{member_id:string};
const exitReason={
  missing:'找不到它的退出记录',
  opaque:'它是经包装脚本启动的，看不到里面实际运行的程序',
  'cross-machine':'它开在另一台机器上',
  distro:'它开在另一个 WSL 发行版里',
  legacy:'它是旧版 nxbridge 打开的，没有留下退出记录',
};
const readinessReason={
  paused:{zh:'成员已暂停',en:'The member is paused.'},
  window:{zh:'原来的窗口还开着',en:'The previous window is still open.'},
  revoked:{zh:'原成员或会话归属已改变',en:'The original member or session owner changed.'},
  active:{zh:'原会话仍有活动',en:'The original session still shows activity.'},
  unreadable:{zh:'暂时读不到原会话的记录',en:'The original session record is temporarily unreadable.'},
  observing:{zh:'nxbridge 正在连续观察 2 分钟，核对原会话有没有新的活动',en:'Watching the original session for two uninterrupted minutes without new activity.'},
  blocked:{zh:'原会话的身份或未决操作还没核实清楚',en:'Session identity or pending operations still need verification.'},
};
function settlementFailure(wait:TakeoverWait){
  const where=wait.directory?'（'+wait.directory+'）':'';
  switch(wait.cause){
    case'access':return{zh:'无法读写原会话目录'+where,step:'请恢复你对这个目录的读写权限',
      en:'Cannot access the session directory'+(wait.directory?' '+JSON.stringify(wait.directory):'')+'. User step: restore read/write access. Run nxbridge doctor if unclear.'};
    case'space':return{zh:'磁盘空间不足',step:'请腾出一些空间',en:'Disk full. User step: free disk space. Run nxbridge doctor if unclear.'};
    case'mismatch':return{zh:'交还记录和实际会话对不上，这是 nxbridge 自己的问题，不用改任何文件',
      en:'Return records disagree with the session. Run nxbridge doctor. Do not ask the user to edit files.'};
    default:return{zh:'多次核对仍未查明原因',en:'Cause still unknown. Run nxbridge doctor.'};
  }
}


export function immediateTakeoverStep(wait:TakeoverWait|undefined):boolean{
  return wait?.reason==='foreign'||wait?.reason==='opaque'&&!!wait.token;
}

export function takeoverWaitProblem(member:Member,wait:TakeoverWait,now:number,leftRoom=false,rejoined=false):StatusProblem{
  const {reason,since,window}=wait,quiet=!immediateTakeoverStep(wait)&&now-since<QUIET_MS;
  const host=hostLabel(member.host),name=member.name+'（'+host+'）';
  const lead=rejoined?name+'之前离开过房间，':leftRoom?name+'已经不在房间里，':'';
  const target=JSON.stringify(member.name)+' ('+host+(rejoined?', rejoined after leaving':leftRoom?', no longer in the room':'')+')';
  let zh:string,en:string;
  const failures=wait.failures??0;
  const readiness=leftRoom&&reason==='asserted'?'revoked':wait.readiness;
  const detail=!quiet&&failures>=3&&(reason==='settleFailed'||reason==='asserted'&&readiness==='observing')?settlementFailure(wait):undefined;
  if(detail){
    zh=lead+'还没能把'+(lead?'':' '+name+'的')+'原会话交还后台：'+detail.zh+'。已自动重试 '+failures+' 次，消息都还在，不会重发。'+
      (detail.step?detail.step+'，之后会自动接着处理。':'会继续自动重试。');
    en='Could not complete takeover return for '+target+'. '+detail.en+' '+failures+' automatic retries. Session and messages kept without replay. Retrying automatically.';
  }else if(reason==='foreign'||reason==='asserted'){
    const original=window&&takeoverWindowText(member.name,window);
    const zhWindow=original?'上次接手的是'+original.zh+'。':'';
    const enWindow=original?' The previous takeover used '+original.en+'.':'';
    if(reason==='foreign'){
      const multiple=(wait.foreignCount??1)>1;
      zh=(lead||name)+'又在原来的窗口里打开了，已停下后台这边，避免两边同时写。'+
        (multiple?'关掉这些窗口':'关掉那个窗口')+(leftRoom?'后会自动重新核对。':'后会自动接着处理。')+zhWindow;
      en='An external window registered again for '+target+'.'+enWindow+' nxbridge paused its own sends to avoid concurrent writes. Session and messages kept without replay. Close '+
        (multiple?'those windows':'that window')+' for automatic rechecking.';
      if(wait.token&&!leftRoom){
        const cmd='nxbridge confirm-closed --member '+member.member_id+' --lease '+wait.token;
        const which=wait.includeOriginal?(original?.zh??'原来的窗口')+'和后来又打开的窗口都':multiple?'后来打开的窗口都':'后来打开的那个窗口';
        zh+='如果'+which+'已经关了，可以由你本人在 '+wait.domain+' 的独立终端运行 '+cmd+' 确认，nxbridge 再核对 2 分钟没有新写入后会自动接着处理。';
        en+=' If '+(wait.includeOriginal?(original?.en??'the original window')+' and all later windows are':multiple?'all later windows are':'that later window is')+
          ' closed, only the user may run '+cmd+' in an independent terminal on '+wait.domain+'. nxbridge re-observes 2 min, then resumes. Never run it yourself.';
      }
    }else{
      const check=readiness?readinessReason[readiness]:{zh:'还在核实原会话能否接续',en:'Checking whether the original session can resume.'};
      zh=lead+'已收到你的关窗确认。'+zhWindow;
      en='The user reported the takeover window closed for '+target+'.'+enWindow+' '+check.en+' Session and messages kept without replay.';
      if(readiness==='paused'){
        zh+=name+'已暂停，恢复后会接着核对。';
        en+=' Rechecks when the member resumes.';
      }else if(readiness==='window'){
        zh+='原来的窗口还开着。请关掉原来的窗口，之后会自动接着处理。';
        en+=' Close the previous window for automatic rechecking.';
      }else if(readiness!=='revoked'){
        zh+='还没能核实 '+name+'原来的会话可以安全接续（'+check.zh+'），所以先不启动，会话和消息都还在，不会重发。nxbridge 会自动定期重新核对，核实后自动继续，不用再操作。';
        en+=' Rechecks periodically and continues automatically after verification. No further user action needed.';
      }
    }
    if(readiness==='revoked'){
      zh+='原来的确认已经失效。需要等到能独立核实原窗口已退出，新的成员不能沿用这次确认。';
      en+=' Prior confirmation revoked. Waiting for independent exit evidence. A successor cannot use that confirmation.';
    }
  }else if(reason==='stopping'){
    zh=lead+'还没确认'+(lead?'':name)+'原来的后台已经停下，所以先不另开、也不重复停止，消息都还在，不会重发。等它回报已停下或进程退出后，会自动接着处理。';
    en='Stop of the previous worker for '+target+' is unconfirmed. No second stop or launch. Messages kept without replay. Rechecks on its stop receipt or process exit.';
  }else if(reason==='settleFailed'){
    zh=lead+'还没能把'+(lead?'':name+'的')+'原会话交还后台。会话记录暂时无法读取或核对不上，消息都还在，不会重发。nxbridge 会在下次检查时自动重试。';
    en='Could not complete takeover return for '+target+'. Session records unavailable or inconsistent. Messages kept without replay. Retrying automatically on the next check.';
  }else{
    const machine=reason==='cross-machine'||reason==='distro';
    const trigger=machine?'能再次读到原来'+(reason==='distro'?'那个发行版':'那台机器')+'的状态时':'它退出或收到新的退出记录时';
    const hint=window&&closeWindowHint(member.name,window);
    zh=lead+'没能确认'+(lead?'原来的':name+'的')+'接管窗口已经关闭（'+exitReason[reason]+'）'+
      '，后台先停着，会话和消息都还在，不会重发。'+(hint?.zh??trigger+'会自动重新核对。');
    en='Takeover exit unverified for '+target+' ('+reason+'). Background paused. Session and messages kept without replay. '+
      (hint?.en??(machine?'Rechecks when the original system is reachable.':'Rechecks on exit or new exit evidence.'));
    if(!quiet&&wait.token&&!leftRoom){
      const command='nxbridge confirm-closed --member '+member.member_id+' --lease '+wait.token;
      zh+='只有确认窗口已经关掉时再运行这条命令。请本人在 '+wait.domain+' 的独立终端运行 '+command+'。nxbridge 仍会核对会话能否接续。';
      en+=' After verifying the window is closed, only the user may run '+command+' in an independent terminal on '+wait.domain+'. Never run it yourself. Readiness checks still apply.';
    }
  }
  return{member_id:member.member_id,code:leftRoom?'detached_takeover_wait':'takeover_wait',owner:'user',since,quiet,zh,en};
}

export function detachedTakeoverProblem(member:Pick<Peer,'id'|'name'|'host'>,wait:TakeoverWait,now=Date.now(),rejoined=false):StatusProblem{
  return takeoverWaitProblem({member_id:member.id,host:member.host,name:member.name},wait,now,true,rejoined);
}
