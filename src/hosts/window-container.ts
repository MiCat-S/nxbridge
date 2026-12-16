import {lstatSync,unlinkSync} from 'node:fs';
import path from 'node:path';
import {containerCompletionFile,ownedProcesses,purgeableOrphanCompletion,windowsCompletionMatches} from '../process/owned-processes.js';
import {groupSnapshot,readMcpProcesses} from '../process/posix/mcp-groups.js';
import {probeProcesses,type ProcessIdentity} from '../process/process.js';
import {readWindowsJobMembers,readWindowsJobState} from '../process/windows/windows-hook-identity.js';
import {compareWindowScope,currentWindowScope} from '../process/window-scope.js';
import {windowId} from './window-gate.js';
import {matchesWindowProcess} from './window-identity.js';
import type {ProcessState,TakeoverWindow,WindowContainer,WindowJob,WindowLease,WindowProcess} from './window-evidence.js';

function exclusivePath(home:string,id:string,file:string):boolean{
  const owners=ownedProcesses(home);
  return !owners.notes.length&&!owners.records.some(row=>row.id===id||
    row.completionFile&&path.resolve(row.completionFile).toLowerCase()===file.toLowerCase());
}
function jobReceipt(home:string,id:string,job:WindowJob,empty=false):boolean|undefined{
  if(!windowId.test(id))return;
  const file=containerCompletionFile(home,id);
  try{
    const received=windowsCompletionMatches(file,{windowsJob:job.name,windowsHolder:job.holder});

    if((received||empty)&&!exclusivePath(home,id,file))return;
    return received;
  }catch{return;}
}


export async function jobMembers(job:WindowJob,entry:WindowProcess):Promise<ProcessIdentity[]>{
  const root={pid:entry.pid,startedAt:entry.procStart};
  const rows=await readWindowsJobMembers(job.name,root,2500);
  return await readWindowsJobState(job.name,root,job.holder,2500)==='alive'?rows:[];
}

const groupState=(group:number):WindowContainer['inspection']=>{
  if(!Number.isSafeInteger(group)||group<=1)return'unknown';
  try{process.kill(-group,0);return'busy';}
  catch(error){return(error as NodeJS.ErrnoException).code==='ESRCH'?'empty':'unknown';}
};

export async function groupMembers(window:TakeoverWindow,controller?:WindowProcess,only?:WindowProcess):Promise<ProcessIdentity[]>{
  const {entry,group}=window;
  if(!entry||!group||!controller||window.lostAnchor||group<=1)return[];
  const anchor=group===controller.pid?controller:group===entry.pid?entry:undefined;
  if(!anchor)return[];
  const anchors=[...new Set([controller.pid,anchor.pid])];
  const anchored=async()=>{
    const rows=await readMcpProcesses(anchors);
    const row=rows.find(value=>value.pid===anchor.pid&&value.group===group);
    if(matchesWindowProcess(anchor,row)&&matchesWindowProcess(controller,rows.find(value=>value.pid===controller.pid)))return row;
  };
  const before=await anchored();
  if(!before)return[];
  const rows=only?await readMcpProcesses([only.pid]):await groupSnapshot([group]);
  if((await anchored())?.session!==before.session)return[];
  return rows.filter(row=>row.group===group&&row.session===before.session&&row.pid!==controller.pid&&row.pid!==entry.pid);
}

export async function inspectWindowContainer(home:string,id:string,window:TakeoverWindow,holder:ProcessState):Promise<WindowContainer>{
  const {group,job,entry}=window;
  if(!job){
    const inspection=group&&process.platform!=='win32'?groupState(group):'unknown';
    const missingJob=process.platform==='win32'&&window.protocol==='gated';
    return{kind:missingJob?'opaque':window.mode??'opaque',holder:'none',inspection,waited:window.waited};
  }
  const box:WindowContainer={kind:'job',inspection:'unknown',holder,recorded:!!entry};
  if(!entry||process.platform!=='win32')return box;
  if(holder!=='dead')try{
    const state=await readWindowsJobState(job.name,{pid:entry.pid,startedAt:entry.procStart},job.holder,2000);
    if(state==='alive'||state==='dead'){
      box.inspection=state==='alive'?'busy':'empty';
      box.holder='alive';
    }
  }catch{                               }
  if(box.inspection!=='busy'){
    box.receipt=jobReceipt(home,id,job,box.inspection==='empty');
    box.recorded=box.receipt!==undefined;
  }
  return box;
}


export function cleanWindowReceipt(home:string,lease:WindowLease):void{
  if(process.platform!=='win32'||!windowId.test(lease.id))return;
  const {window,id}=lease,job=window?.job??lease.agy?.job;
  if(!job&&(window?.protocol!=='gated'||window.entry||window.legacy))return;
  const file=containerCompletionFile(home,id);
  function clean(attempt:number){
    if(containerCompletionFile(home,id)!==file)return;
    if(window?.scope&&!['same','reboot'].includes(compareWindowScope(window.scope,currentWindowScope())))return;
    try{
      const stat=lstatSync(file,{throwIfNoEntry:false});
      if(!stat){
        if(attempt<6)setTimeout(()=>clean(attempt+1),100*2**attempt).unref();
        else if(attempt===6&&job){

          void probeProcesses([{pid:job.holder.pid,procStart:job.holder.startedAt,generationFormat:'win-filetime'}])
            .then(([state])=>{
              if(state==='alive')setTimeout(()=>clean(6),30_000).unref();
              else clean(7);
            },()=>clean(7));
        }
        return;
      }
      if(!stat.isFile()||!stat.size||stat.nlink!==1||
        !(job?jobReceipt(home,id,job):purgeableOrphanCompletion(file)&&exclusivePath(home,id,file)))return;
      const latest=lstatSync(file);
      if(latest.dev===stat.dev&&latest.ino===stat.ino&&latest.mtimeMs===stat.mtimeMs)unlinkSync(file);
    }catch{                                      }
  }
  clean(0);
}
