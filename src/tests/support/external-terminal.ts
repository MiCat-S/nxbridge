import type {TestContext} from 'node:test';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {processIdentity} from '../../process/process.js';
import {recordOwnedProcess,releaseOwnedProcess,type OwnedProcessRecord} from '../../process/owned-processes.js';
import type {TerminalOrigin} from '../../hosts/user-origin.js';
import {temporary} from './temporary.js';

export async function withExternalTerminal(t:TestContext,run:(value:TerminalOrigin)=>Promise<void>){
  const identity=await processIdentity(process.pid);

  const home=temporary(t),launcher=spawn(process.execPath,['-e',"const{spawn}=require('node:child_process');const c=spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{windowsHide:true,detached:true,stdio:'ignore'});c.unref();c.on('spawn',()=>process.send(c.pid));process.on('message',()=>process.exit());"],{windowsHide:true,stdio:['ignore','ignore','ignore','ipc']}),closed=once(launcher,'close');
  let proof:OwnedProcessRecord|undefined;
  try{
    const [pid]=await once(launcher,'message'),external=await processIdentity(pid);
    proof=await recordOwnedProcess(home,{role:'host-control',identity:external,parent:identity,proof:{kind:'spawn'}});
    launcher.send('退出');await closed;
    await run({pid:external.pid,procStart:external.startedAt,tty:true});
  }finally{
    if(launcher.exitCode===null&&launcher.signalCode===null)launcher.kill();
    await closed;
    if(proof)await releaseOwnedProcess(proof);
  }
}
