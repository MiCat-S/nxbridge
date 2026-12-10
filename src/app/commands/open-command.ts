import { createInterface } from 'node:readline/promises';
import { stdin, stdout } from 'node:process';
import { administrativeTarget, type TargetSelector } from '../../broker/pairing/admin-target.js';
import { brokerCall } from '../../ipc/ipc.js';
import { terminalText } from '../../integration/mcp/presentation.js';
import {BridgeError} from '../../shared/errors.js';
import {HOST_METADATA} from '../../shared/host-metadata.js';
import {type Host} from '../../types.js';

export interface OpenCandidate {member_id:string;name:string;partner_name:string;session_id:string;cwd:string}
/** Room member an untargeted terminal open would choose from; absent from brokers older than this field. */
export interface OpenMember {member_id:string;name:string;host:Host;cwd:string}


export async function openTarget(host:Host,args:string[]):Promise<TargetSelector|undefined>{
  const selected=await administrativeTarget(args);
  return Object.keys(selected).length?selected:defaultOpenTarget(host);
}

/** Target for a plain `nxbridge open <host>` outside any window; undefined = user cancelled. */
export async function defaultOpenTarget(host:Host):Promise<TargetSelector|undefined>{
  const {candidates,members}=await brokerCall<{candidates:OpenCandidate[];members?:OpenMember[]}>('open.candidates',{cwd:process.cwd()});
  if(host==='codex'&&candidates.length===1)return{peer_id:candidates[0]!.member_id};
  if(host==='codex'&&candidates.length){
    stdout.write(terminalText('这个项目有多个等待人工处理的后台 Codex：\n'+candidates.map((row,index)=>`  ${index+1}. Codex「${row.name}」 ↔ Claude「${row.partner_name}」`).join('\n'))+'\n');
    if(!stdin.isTTY)throw new BridgeError('open_selection_required','请在这个项目的交互终端运行 nxbridge open codex，按编号选择要恢复的会话。');
    return choose(candidates.map(row=>row.member_id),'nxbridge open codex');
  }
  const label=HOST_METADATA[host].label,choices=(members??[]).filter(row=>row.host===host);
  // None or one: the broker resolves the default member itself (or reports that there is none).
  if(choices.length<2)return{};
  const lines=choices.map(row=>`${label}「${row.name}」 · ${row.cwd}`);
  if(!stdin.isTTY)throw new BridgeError('target_required',`有多个可打开的 ${label}，请加 --member 指定：`+choices.map((row,index)=>`${lines[index]}：--member ${row.member_id}`).join('；')+'。');
  stdout.write(terminalText(`有多个可打开的 ${label}：\n`+lines.map((line,index)=>`  ${index+1}. ${line}`).join('\n'))+'\n');
  return choose(choices.map(row=>row.member_id),`nxbridge open ${host}`);
}

async function choose(memberIds:string[],rerun:string):Promise<TargetSelector|undefined>{
  const input=createInterface({input:stdin,output:stdout});
  try{
    const answer=(await input.question('输入编号，直接回车取消：')).trim();if(!answer)return;
    const memberId=/^[1-9]\d*$/.test(answer)?memberIds[Number(answer)-1]:undefined;
    if(!memberId)throw new BridgeError('invalid_selection',`编号无效，未打开任何会话；请重新运行 ${rerun}。`);
    return{peer_id:memberId};
  }finally{input.close();}
}
