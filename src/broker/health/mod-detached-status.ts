import {terminalStopCommand,type OwnedModRefresh} from '../../integration/mod/owned-mod-refresh.js';
import type {Peer} from '../../types.js';
import {takeoverCommandDomain} from './takeover-wait.js';
import {QUIET_MS} from '../../shared/status-visibility.js';

function startTime(refresh:OwnedModRefresh){
  const at=refresh.backgroundStartedAt;
  if(!at||at<0||!Number.isFinite(new Date(at).getTime()))return '';
  return new Date(at).toTimeString().slice(0,5);
}
function startLabel(refresh:OwnedModRefresh,english=false){
  const time=startTime(refresh);
  return !time?'':english?' (started '+time+')':'（'+time+' 启动）';
}
export function modBackgroundLabel(peer:Peer,refresh:OwnedModRefresh){
  return peer.name+' 之前的后台进程'+startLabel(refresh);
}

interface Progress {
  conflict:boolean;token?:string;observing?:boolean;busy?:boolean;busySince?:number;live?:boolean;rejected?:boolean;
  now:number;manual?:{handle?:string;checking?:boolean;unverified?:boolean};
}
export function detachedModStatus(peer:Peer,refresh:OwnedModRefresh,since:number,info:Progress){
  const label=modBackgroundLabel(peer,refresh),name=peer.name;
  const background='Earlier background process for '+name+startLabel(refresh,true);
  const cmd=info.token&&'nxbridge confirm-closed --member '+peer.id+' --lease '+info.token;
  const where=takeoverCommandDomain();
  const step=cmd?'在 '+where+' 的独立终端运行 `'+cmd+'`':'';
  const action=cmd?'run `'+cmd+'` in a separate '+where+' terminal':'';
  const stop=terminalStopCommand(info.manual?.handle);
  const windowsTime=process.platform==='win32'&&info.manual&&!stop&&startTime(refresh);
  const status_text=info.manual?.unverified?{
    zh:'后台 Claude「'+name+'」'+startLabel(refresh)+'没能自动停下，nxbridge 也确认不了它是否还在工作，消息都留着。方便时先保存手头的工作，再重启电脑，重启后会自动继续。',
    en:background+' could not be stopped automatically. Its workload is unconfirmed. Messages held. When convenient, save your work and restart the computer. Delivery resumes automatically.',
  }:info.manual?.checking?{
    zh:label+'没能自动停下，nxbridge 正在重新核对它的状态，核对完会告诉你怎么处理。消息都留着。',
    en:background+' could not be stopped automatically. Checking its status before suggesting what to do. Messages held.',
  }:info.manual?{
    zh:'后台 Claude「'+name+'」'+startLabel(refresh)+'没能自动停下，消息都留着。'+
      (stop?'请在 '+where+' 的独立终端运行 `'+stop+'` 停掉它。':'它没有窗口，方便时重启电脑'+
        (windowsTime?'，或在任务管理器里结束 '+windowsTime+' 启动的 Claude 进程':'')+'。')+'停下后会自动继续。',
    en:background+' could not be stopped automatically. Messages held. '+
      (stop?'Run `'+stop+'` in a separate '+where+' terminal.':'It has no window. Restart the computer when convenient'+
        (windowsTime?' or use Task Manager to end the Claude process started at '+windowsTime:'')+'.')+' Resumes when it exits.',
  }:info.observing?info.busy?{
    zh:name+' 的前台窗口正在使用这个会话。空闲后会重新观察 2 分钟，消息先留着。',
    en:name+' is using this session. The 2-minute quiet check restarts when idle. Messages held.',
  }:{
    zh:name+' 已收到你的确认。nxbridge 正在观察 2 分钟，期间没有动静就会自动继续，消息先留着。',
    en:name+' confirmation received. Watching for 2 min of quiet, then resumes automatically. Messages held.',
  }:info.live?{
    zh:info.conflict?name+' 恢复后又发现其他进程在使用这段对话。nxbridge 已暂停投递，消息都留着，等它们退出后会自动继续。':
      label+'还在运行，现在不能确认关闭。它退出或电脑重启后会自动继续，消息都留着。',
    en:info.conflict?'Other processes are using '+name+' again. Messages held until they exit.':
      background+' is still running. Resumes after it exits or reboot. Messages held.',
  }:info.conflict?{
    zh:'恢复后发现 '+name+' 的会话又有来源不明的写入。为免写乱，nxbridge 先停下自己这边，消息都留着，不会重发。'+
      (cmd?'确定之前的后台进程'+startLabel(refresh)+'已经关掉的话，请'+step+' 再确认一次。':'正在自动核对。'),
    en:name+' had new activity after recovery. Messages held, nothing resent. '+(cmd?'If sure the earlier process'+startLabel(refresh,true)+' is gone, '+action+'.':'Checking automatically.'),
  }:info.rejected?{
    zh:'确认没有生效，观察期间'+label+'又有动静。等它结束后会自动继续。'+(cmd?'之后确定已关闭，可以'+step+' 再确认一次。':''),
    en:'Confirmation not applied. Activity seen while watching '+name+'. Resumes after it ends.'+(cmd?' If sure it is closed, '+action+'.':''),
  }:{
    zh:label+'，nxbridge 没能确认它已经退出。为免同一段对话被写两次，消息和新版插件都先等着。'+
      (cmd?'如果你确定它已经不在运行（比如电脑重启过，或已在任务管理器里结束），请'+step+' 确认一次，之后 2 分钟没有动静就会自动继续。':'nxbridge 会继续自动核对。'),
    en:background+' may still be running. Messages and plugin update wait to avoid a double writer. '+
      (cmd?'If sure it is gone, '+action+'. Resumes after 2 min of quiet.':'Checking automatically.'),
  };

  const quiet=!!info.observing&&(!info.busy||info.busySince===undefined||info.now-info.busySince<QUIET_MS);
  return{state:info.conflict?'conflict':'detached',since,target_revision:refresh.targetRevision,quiet,
    hold_code:info.conflict?'session_conflict':'claude_mod_restart_pending',reason:status_text.zh,
    user_step:stop??cmd,status_text,readiness:info.observing?info.busy?'active':'observing':undefined};
}
