import {lstatSync} from 'node:fs';
import path from 'node:path';
import {ownsFile,type ManagedFile} from '../../install/installation.js';
import {ownsRuntime} from '../../install/runtime-install.js';
import {processArguments,processIdentity} from '../../process/process.js';
import {readJson} from '../../shared/files.js';
import {CLI_PATH} from '../../shared/package-location.js';
import {BridgeError} from '../../shared/errors.js';
import {memberDisplayName} from '../../shared/host-metadata.js';
import {hostLabel,type Peer} from '../../types.js';
import {retryWindowCommand,type WindowAction,type WindowSelector} from '../../hosts/window-command.js';
import type {TerminalOrigin} from '../../hosts/user-origin.js';

type Request=WindowSelector&{controller?:{pid:number;procStart:string};terminal_origin?:TerminalOrigin};

function knownEntry(home:string,entry:string):boolean{
  if(!path.isAbsolute(entry)||path.resolve(entry)!==entry||/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(entry))return false;
  if(entry===CLI_PATH)return true;
  if(path.basename(entry)==='nxbridge.mjs')return ownsRuntime(home,path.dirname(entry))&&lstatSync(entry).isFile();
  if(path.basename(entry)!=='nxbridge.cjs')return false;
  const known=entry===path.join(home,'bin','nxbridge.cjs')||
    readJson<{managedFiles?:ManagedFile[]}>(path.join(home,'setup-state.json')).managedFiles?.some(file=>file.file===entry);
  return !!known&&lstatSync(entry).isFile()&&ownsFile(entry,home);
}


async function launcher(home:string,action:WindowAction,{controller,terminal_origin:origin}:Request,read:typeof processArguments){
  if(!origin?.tty||action==='open'&&(controller?.pid!==origin.pid||controller.procStart!==origin.procStart))return;
  try{
    const identity=await processIdentity(origin.pid,{deadline:performance.now()+1500});
    if(identity.startedAt!==origin.procStart||!/^node(?:js|\.exe)?$/i.test(path.basename(identity.image??'')))return;
    const argv=await read(identity,1500);
    const index=argv[1]==='--no-warnings'?2:1,entry=argv[index];
    const resume=action==='open'&&argv[index+1]==='codex'&&argv[index+2]==='resume';
    if(!entry||argv[index+1]!==action&&!resume||!knownEntry(home,entry))return;
    return{entry,args:argv.slice(index+1)};
  }catch{return;}
}

export async function outdatedWindowLauncher(home:string,action:WindowAction,peer:Peer,request:Request,read=processArguments){
  const client=await launcher(home,action,request,read),cmd=retryWindowCommand(action,peer,request,client?.args);
  const name=memberDisplayName(peer),host=hostLabel(peer.host);
  const where=client?'（这个终端用的是 '+client.entry+'）':'';
  const target=name+'（'+host+'）';
  const outcome=action==='release'
    ?'没法安全地把 '+target+'的会话交给你自己的窗口。会话仍由 nxbridge 托管'
    :'没法安全地打开 '+target+'的接管窗口，这次没有打开。后台照常工作';
  const message='这个终端里的 nxbridge 还是旧版，'+outcome+'，消息不受影响。'+where+'新开一个终端，再运行一次 '+cmd+'。';
  const model_message=(action==='release'?'Release':'Takeover')+' refused for '+JSON.stringify(name)+' ('+host+'). Outdated nxbridge launcher'+
    (client?' at '+client.entry:'')+'. '+(action==='release'?'Session still managed by nxbridge. Messages unaffected.':'Background and messages unaffected.')+
    ' User opens a new terminal and reruns '+cmd+'.';
  return Object.assign(new BridgeError('window_gate_unavailable',message),{model_message});
}
