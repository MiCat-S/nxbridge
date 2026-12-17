import { createInterface } from 'node:readline/promises';
import { stdin, stdout } from 'node:process';
import { setTimeout as delay } from 'node:timers/promises';
import { administrativeTarget, type TargetSelector } from '../../broker/pairing/admin-target.js';
import { brokerCall } from '../../ipc/ipc.js';
import { terminalText } from '../../integration/mcp/presentation.js';
import {BridgeError,DeliveryError,describeError} from '../../shared/errors.js';
import {externalTerminalOrigin,type TerminalOrigin} from '../../hosts/user-origin.js';
import {CONFIRM_CLOSED_HELP} from '../help.js';
import {hostLabel,type Host} from '../../types.js';

export interface OpenCandidate {member_id:string;name:string;partner_name:string;session_id:string|null;cwd:string}
export interface OpenCandidatesResult {candidates:OpenCandidate[];reason?:'needs_human'|'background'}

export function formatOpenCandidateList(host:Host,candidates:readonly OpenCandidate[],interrupt=false):string{
  const hostName=hostLabel(host);
  const suffix=host!=='codex'&&interrupt?' --interrupt':'';
  return candidates.map((row,index)=>
    `  ${index+1}. ${hostName}「${row.name}」${row.partner_name?` ↔ ${row.partner_name}`:''} · ${row.cwd} · nxbridge open ${host} --member ${row.member_id}${suffix}`
  ).join('\n');
}

export async function selectOpenCandidate(
  host:Host,
  result:OpenCandidatesResult,
  {interrupt=false,isTty=Boolean(stdin.isTTY),write=(text:string)=>{stdout.write(text);},prompt}:
  {interrupt?:boolean;isTty?:boolean;write?:(text:string)=>void;prompt?:(question:string)=>Promise<string>}={},
):Promise<TargetSelector|undefined>{
  const {candidates,reason}=result;
  if(!candidates.length)return{};
  if(candidates.length===1)return{peer_id:candidates[0]!.member_id};
  const hostName=hostLabel(host);
  const list=formatOpenCandidateList(host,candidates,interrupt);
  const prefix=reason==='needs_human'?`这个项目有多个等待人工处理的后台 ${hostName}`:`这个项目有多个可切到前台的后台 ${hostName}`;
  if(!isTty)throw new BridgeError('open_selection_required',terminalText(`${prefix}，请运行下面其中一条命令：\n${list}`));
  write(terminalText(`${prefix}：\n${list}`)+'\n');
  let answer='';
  if(prompt){
    answer=(await prompt('输入编号，直接回车取消：')).trim();
  }else{
    const input=createInterface({input:stdin,output:stdout});
    try{answer=(await input.question('输入编号，直接回车取消：')).trim();}
    finally{input.close();}
  }
  if(!answer)return;
  const candidate=/^[1-9]\d*$/.test(answer)?candidates[Number(answer)-1]:undefined;
  if(!candidate)throw new BridgeError('invalid_selection',`编号无效，未打开任何会话；请重新运行 nxbridge open ${host}。`);
  return{peer_id:candidate.member_id};
}


export async function openTarget(host:Host,args:string[],interrupt=false):Promise<TargetSelector|undefined>{
  const selected=await administrativeTarget(args);
  if(Object.keys(selected).length)return selected;
  const result=await brokerCall<OpenCandidatesResult>('open.candidates',{cwd:process.cwd(),host,include_all:true});
  if(!result.candidates.length)return selected;
  return selectOpenCandidate(host,result,{interrupt});
}

const confirmTerminal='请本人在提示所列系统的独立交互终端运行完整命令，不能在 AI 窗口里执行。';
type CheckStatus='observing'|'ready'|'active'|'unavailable';
type WaitResult=Exclude<CheckStatus,'observing'>|'interrupted'|'timeout';
interface ConfirmationReply {confirmed:true;window?:string;expired?:true;already_handled?:true;detached?:{receipt:string;name:string;notify:boolean}}
interface Confirmation extends Omit<ConfirmationReply,'detached'> {detached?:{name:string;notify:boolean;status:'observing'|WaitResult}}
export function confirmClosedText(result:Confirmation):string{
  if(result.expired)return '这条确认命令已经失效。请运行 nxbridge status，按里面最新给出的命令确认。';
  if(result.already_handled)return '这一步已经处理过了，不需要再操作。';
  if(result.detached){
    const {name,status}=result.detached;
    const retry='请再运行一次刚才被拒绝的加入、配对或切换会话命令。';
    switch(status){
      case'observing':return '已记录。nxbridge 会核对原会话是否连续 2 分钟没有新写入。如果发起操作的 AI 仍在处理同一请求，会收到核对结果，通过后可重试原操作。发现新写入就会停止核对。';
      case'ready':return '核对通过，'+terminalText(name)+' 的原窗口不再阻止这次操作。'+retry;
      case'active':return '核对期间发现原会话又有活动，所以仍不能加入。请关掉原来的窗口后重试刚才被拒绝的操作。如果需要再次确认，请使用新提示中的命令。';
      case'unavailable':return '这次确认已失效（原窗口、成员身份或未决操作有变化）。请再运行一次刚才被拒绝的命令，按新的提示操作。';
      case'interrupted':case'timeout':return '确认已记录，'+(status==='timeout'?'终端等待已超时':'已退出等待')+'。nxbridge 会继续核对原会话是否连续 2 分钟没有新写入。之后'+retry+'如果仍被拒绝，提示会说明原因。';
    }
  }
  if(!result.window)return '已记录你对这次关窗的确认。nxbridge 还会自动核对原会话能否接续。';
  return '已记录你的关窗确认（'+terminalText(result.window)+'）。nxbridge 会连续观察 2 分钟。重新核实会话身份，确认没有活跃窗口或未决操作后，后台会自动恢复。';
}

interface ConfirmOptions {
  origin?:()=>Promise<TerminalOrigin|undefined>;
  call?:typeof brokerCall;
  write?:(text:string)=>void;
  wait?:(ms:number,signal:AbortSignal)=>Promise<void>;
}


async function waitForConfirmation(peer_id:string,receipt:string,{call=brokerCall,
  write=text=>{if(stdout.isTTY)stdout.write(text+'\n');},wait=(ms,signal)=>delay(ms,undefined,{signal})}:ConfirmOptions):Promise<WaitResult>{
  const controller=new AbortController(),interrupt=()=>controller.abort(),{signal}=controller;
  const started=performance.now(),deadline=started+180_000;
  let nextReport=started+30_000;
  process.once('SIGINT',interrupt);
  try{
    write('确认已记录。nxbridge 正在核对原会话是否连续 2 分钟没有新写入。按 Ctrl+C 可退出等待，核对会继续。');
    while(!signal.aborted){
      const remaining=deadline-performance.now();
      if(remaining<=0)return 'timeout';
      await wait(Math.min(5000,remaining),signal);
      if(signal.aborted)break;
      if(performance.now()>=deadline)return 'timeout';
      const result=await call<{status:CheckStatus}>('open.confirmation-status',{peer_id,receipt},
        {start:false,mutation:false,timeout:3000,deadline}).catch(()=>undefined);
      if(signal.aborted)break;
      if(result?.status==='ready'||result?.status==='active'||result?.status==='unavailable')return result.status;
      const now=performance.now();
      if(now>=nextReport){
        write('已等待 '+Math.floor((now-started)/1000)+' 秒，nxbridge 仍在核对。');
        nextReport=now+30_000;
      }
    }
    return 'interrupted';
  }catch(error){
    if(signal.aborted)return 'interrupted';
    throw error;
  }finally{process.off('SIGINT',interrupt);}
}


export async function confirmClosedCommand(args:readonly string[],options:ConfirmOptions={}):Promise<Confirmation>{
  const {origin=externalTerminalOrigin,call=brokerCall}=options;
  const member=args.indexOf('--member'),lease=args.indexOf('--lease');
  if(args.length!==4||!(member===0&&lease===2||member===2&&lease===0)||
      [args[1],args[3]].some(value=>!value||value.startsWith('-')||/\s/.test(value)))
    throw new BridgeError('invalid_arguments','用法：'+CONFIRM_CLOSED_HELP);
  const terminal_origin=await origin().catch(error=>{throw new BridgeError('user_terminal_required',describeError(error)+' '+confirmTerminal);});
  if(!terminal_origin?.tty)throw new BridgeError('user_terminal_required',confirmTerminal);
  const peer_id=args[member+1]!;
  let result:ConfirmationReply;
  try{
    result=await call<ConfirmationReply>('open.confirm-closed',
      {peer_id,lease_token:args[lease+1],terminal_origin},{mutation:true});
    if(result?.confirmed!==true)throw new DeliveryError('takeover_confirmation_unavailable','没有收到关窗确认的回执。',true);
  }catch(error){
    if(error instanceof DeliveryError&&error.uncertain)
      throw new DeliveryError(error.code,error.message+' 这次确认可能已记录，请勿重复运行原命令。',true);
    if(error instanceof BridgeError){
      if(error.code==='user_terminal_required')throw new BridgeError(error.code,error.message+' '+confirmTerminal);
      if(error.code==='takeover_confirmation_unavailable'||error.code==='unknown_method'){
        const reason=error.code==='unknown_method'?'当前后台服务尚不支持确认关窗。':error.message;
        throw new BridgeError('takeover_confirmation_unavailable',reason+' 请查看最新状态，已离房的成员请重试刚才被拒绝的操作。只有确认窗口已经关掉时，才在新提示指定的系统（如 Windows 或对应的 WSL 发行版）的独立终端运行其中的命令。已无提示就不用再确认。');
      }
    }
    throw error;
  }
  if(result.expired)return{confirmed:true,expired:true};
  if(result.already_handled)return{confirmed:true,already_handled:true};
  if(!result.detached)return {confirmed:true,...(result.window?{window:result.window}:{})};
  const {name,notify,receipt}=result.detached;
  const status=notify?'observing':await waitForConfirmation(peer_id,receipt,options);
  return {confirmed:true,detached:{name,notify,status}};
}
