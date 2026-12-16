import { createInterface } from 'node:readline/promises';
import { stdin, stdout } from 'node:process';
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

const confirmTerminal='请本人在状态提示所列系统的独立交互终端运行完整命令，不能在 AI 窗口里执行。';
interface Confirmation {confirmed:true;window?:string}
export function confirmClosedText(result:Confirmation):string{
  if(!result.window)return '已记录你对这次关窗的确认。nxbridge 还会自动核对原会话能否接续。';
  return '已记录你的关窗确认（'+terminalText(result.window)+'）。nxbridge 会连续观察 2 分钟。重新核实会话身份，确认没有活跃窗口或未决操作后，后台会自动恢复。';
}

export async function confirmClosedCommand(args:readonly string[],{origin=externalTerminalOrigin,call=brokerCall}:
  {origin?:()=>Promise<TerminalOrigin|undefined>;call?:typeof brokerCall}={}){
  const member=args.indexOf('--member'),lease=args.indexOf('--lease');
  if(args.length!==4||!(member===0&&lease===2||member===2&&lease===0)||
      [args[1],args[3]].some(value=>!value||value.startsWith('-')||/\s/.test(value)))
    throw new BridgeError('invalid_arguments','用法：'+CONFIRM_CLOSED_HELP);
  const terminal_origin=await origin().catch(error=>{throw new BridgeError('user_terminal_required',describeError(error)+' '+confirmTerminal);});
  if(!terminal_origin?.tty)throw new BridgeError('user_terminal_required',confirmTerminal);
  try{
    const result=await call<Confirmation>('open.confirm-closed',
      {peer_id:args[member+1],lease_token:args[lease+1],terminal_origin},{mutation:true});
    if(result?.confirmed!==true)throw new DeliveryError('takeover_confirmation_unavailable','没有收到关窗确认的回执。',true);
    return result;
  }catch(error){
    if(error instanceof DeliveryError&&error.uncertain)
      throw new DeliveryError(error.code,error.message+' 这次确认可能已记录，请勿重复运行原命令。',true);
    if(error instanceof BridgeError){
      if(error.code==='user_terminal_required')throw new BridgeError(error.code,error.message+' '+confirmTerminal);
      if(error.code==='takeover_confirmation_unavailable'||error.code==='unknown_method'){
        const reason=error.code==='unknown_method'?'当前后台服务尚不支持确认关窗。':error.message;
        throw new BridgeError('takeover_confirmation_unavailable',reason+' 如果最新状态仍有提示，请在提示指定的系统（如 Windows 或对应的 WSL 发行版）的独立终端运行其中的命令。只有确认窗口已经关掉时再运行。已无提示就不用再确认。');
      }
    }
    throw error;
  }
}
