import {mkdirSync,writeFileSync} from 'node:fs';
import path from 'node:path';
import type {TestContext} from 'node:test';
import {AgyForeground,AgyForegroundBindings} from '../../broker/rooms/agy-foreground.js';
import {Takeovers} from '../../broker/recovery/takeover.js';
import type {AgyProcessReader} from '../../hosts/agy/foreground-process.js';
import {processIdentity,type ProcessIdentity} from '../../process/process.js';
import {windowsTool} from '../../shared/windows-tools.js';
import {Store} from '../../storage/store.js';
import type {BridgeConfig} from '../../types.js';
import {temporary} from './temporary.js';

const windows=process.platform==='win32';


export async function agyForegroundFixture(t:TestContext,shared?:Store){
  const home=temporary(t),store=shared??new Store(':memory:'),configHome=path.join(home,'.gemini','antigravity-cli');
  if(!shared)t.after(()=>store.close());
  const executable=path.join(home,windows?'agy.exe':'agy');
  writeFileSync(executable,'',{mode:0o755});
  const config={agyBinary:executable} as BridgeConfig;

  const host={image:executable,pid:process.ppid,parentPid:0,startedAt:'host',name:'agy'};
  const shell={image:windows?windowsTool('cmd.exe'):'/bin/sh',pid:902,parentPid:host.pid,startedAt:'shell',name:windows?'cmd.exe':'sh'};
  const bridge={...await processIdentity(process.pid),image:process.execPath,parentPid:host.pid};
  const args={host:[executable],shell:windows?['cmd','/c','node','./bridge.cjs','agy-hook']:['sh','-c','node ./bridge.cjs agy-hook'],
    hook:['node','./bridge.cjs','agy-hook'],mcp:['node','./bridge.cjs','mcp','--host','agy']};
  const hookPid=901;
  const reader:AgyProcessReader={
    ancestors:async pid=>{
      const startedAt=windows?String(BigInt(Date.now()+11644473600000)*10000n):
        process.platform==='darwin'?new Date().toUTCString().slice(0,-4):'999999999999';
      return pid===hookPid?[{...bridge,pid,parentPid:shell.pid,startedAt},shell,host]:[bridge,host];
    },
    argv:async(row:ProcessIdentity)=>row.pid===host.pid?args.host:row.pid===shell.pid?args.shell:row.pid===hookPid?args.hook:args.mcp,
  };
  let holder:'alive'|'dead'|'unknown'='alive';
  const bind=(store:Store)=>new AgyForegroundBindings(store,config,home,new Takeovers(store),()=>undefined,async()=>{},async()=>[holder]);
  const bindings=bind(store);
  const broker=(current=store)=>{
    const owner=current===store?bindings:bind(current);
    return new AgyForeground(current,config,(input,deadline,_root,image)=>owner.register(input,deadline,image),configHome,reader);
  };
  const foreground=broker();
  const session=(id:string)=>{
    const artifacts=path.join(configHome,'brain',id),logs=path.join(artifacts,'.system_generated','logs');
    mkdirSync(logs,{recursive:true});
    const transcript=path.join(logs,'transcript.jsonl');
    writeFileSync(transcript,'');
    const hook={hook_pid:hookPid,conversation_id:id,cwd:home,transcript_path:transcript};
    const event=(event:string,extra:object={})=>({...hook,event,started_at:Date.now(),...extra});
    const pre=(initial_num_steps=17)=>event('PreInvocation',{invocation_num:1,initial_num_steps});
    const call={bridge_pid:bridge.pid,bridge_proc_start:bridge.startedAt,conversation_id:id,root_conversation_id:id,
      artifacts_dir:artifacts,progress_token:'trajectory:17',tool_name:'status',form_supported:true};
    const meta={'antigravity.google/conversation_id':id,'antigravity.google/root_conversation_id':id,
      'antigravity.google/artifacts_dir':artifacts,progressToken:call.progress_token};
    return{event,pre,call,meta,transcript};
  };
  return{store,home,host,args,session,reader,foreground,broker,bindings,config,
    previous:(state:typeof holder)=>{holder=state;}};
}
