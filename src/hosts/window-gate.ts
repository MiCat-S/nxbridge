import {embeddedSource} from "../shared/embedded-source.js";
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {closeSync,openSync,readSync,realpathSync,statSync} from 'node:fs';
import path from 'node:path';
import {containerCompletionFile,prepareProcessRegistry} from '../process/owned-processes.js';
import {generationFormat,processIdentity} from '../process/process.js';
import {readMcpProcesses} from '../process/posix/mcp-groups.js';
import {assignGatedWindowsJob} from '../process/windows/windows-hook-identity.js';
import {isCodexForegroundImage} from '../process/host-entry.js';
import {claudeBinaryImage} from '../process/claude-entry.js';
import {windowNpmEntry,windowShim} from './window-identity.js';
import {BridgeError} from '../shared/errors.js';
import type {Host} from '../types.js';
import type {WindowProcess,WindowMode} from './takeover-window.js';

export const windowId=/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;


export function windowMode(host:Host,command:string,prefix:readonly string[],customLaunch=false):WindowMode{
  if(process.platform==='win32')return'opaque';
  let fd:number|undefined;
  try{
    const actual=realpathSync.native(command),name=path.basename(actual);
    const script=/^node(?:js)?$/.test(name)?prefix[prefix[0]==='--'?1:0]:actual;
    if(host!=='agy'&&windowNpmEntry(host,script))return host==='codex'?'sync':'direct';
    if(customLaunch||windowShim(command)||actual!==command&&windowShim(actual))return'opaque';
    if(name!==host&&!(host==='claude'&&claudeBinaryImage(actual))&&!(host==='codex'&&isCodexForegroundImage(actual)))return'opaque';
    if(!statSync(actual).isFile())return'opaque';
    fd=openSync(actual,'r');
    const magic=Buffer.alloc(4);
    if(readSync(fd,magic,0,4,0)===4&&[0x7f454c46,0xfeedface,0xfeedfacf,0xcefaedfe,0xcffaedfe,
      0xcafebabe,0xbebafeca,0xcafebabf,0xbfbafeca].includes(magic.readUInt32BE()))return'direct';
  }catch{                              }
  finally{if(fd!==undefined)closeSync(fd);}
  return'opaque';
}


const gate=                                 embeddedSource("javascript", `
  const abort=()=>process.exit(0);
  process.once('disconnect',abort);
  process.once('message',({command,args,env})=>{
    process.off('disconnect',abort);
    if(process.platform!=='win32')process.execve(command,[command,...args],env);
    else {
      const child=require('node:child_process').spawn(command,args,{env,stdio:'inherit',shell:false});
      child.once('error',error=>{process.stderr.write('nxbridge：窗口启动失败，'+error.code+'\\n');process.exitCode=1;});
      child.once('exit',code=>{process.exitCode=code??1;});
    }
  });
  if(process.argv[1]==='report')process.send(process.pid);
`);

async function prepareGate(cwd:string){
  const windows=process.platform==='win32';

  const terminal=!windows&&!!process.stdin.isTTY;
  const monitor=terminal&&(await readMcpProcesses([process.pid]))[0]?.group!==process.pid;
  const options={cwd,detached:!windows&&!terminal,env:windows?{SystemRoot:process.env.SystemRoot}:{},
    stdio:['inherit','inherit','inherit','ipc'] as ['inherit','inherit','inherit','ipc']};
  const args=['--no-warnings','-e',gate];
  if(monitor){

    const control=                         embeddedSource("sh", `"$@"
exit "$?"`);
    return{monitor,start:()=>spawn('/bin/bash',['--noprofile','--norc','-m','-c',control,'nxbridge',process.execPath,...args,'report'],options)};
  }
  return{monitor,start:()=>spawn(process.execPath,args,options)};
}

interface GateProgress {
  spawned():void;
  waited(entry:WindowProcess):void;
}


export async function gatedWindow(command:string,args:string[],cwd:string,env:NodeJS.ProcessEnv,home:string,leaseId:string,
  claim:(identity:WindowProcess,job?:Awaited<ReturnType<typeof assignGatedWindowsJob>>)=>Promise<void>,
  progress?:GateProgress):Promise<number>{
  if(!windowId.test(leaseId))throw new BridgeError('window_gate_failed','接管记录编号无效。');
  const {start,monitor}=await prepareGate(cwd),child=start();

  const ready=monitor?once(child,'message',{signal:AbortSignal.timeout(10_000)}):once(child,'spawn').then(()=>[child.pid]);
  const exit=once(child,'exit');
  child.once('spawn',()=>progress?.spawned());
  try{
    const [pid]=await Promise.race([ready,exit.then(()=>[])]);
    if(!Number.isSafeInteger(pid)||pid<=1)throw new BridgeError('window_gate_failed','启动进程在登记前退出。');
    const identity=await processIdentity(pid);
    const entry={pid:identity.pid,procStart:identity.startedAt,generationFormat};
    let job;
    if(process.platform==='win32'){
      await prepareProcessRegistry(home);
      job=await assignGatedWindowsJob(identity,containerCompletionFile(home,leaseId),'passive');
    }
    await claim(entry,job);
    await new Promise<void>((resolve,reject)=>child.send({command,args,env},error=>error?reject(error):resolve()));
    if(child.connected)child.disconnect();
    const [code,signal]=await exit;

    if(signal===null&&typeof code==='number'&&code>=0&&code<128)progress?.waited(entry);
    return code??1;
  }finally{if(child.connected)child.disconnect();}
}
