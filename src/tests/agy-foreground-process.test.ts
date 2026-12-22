import assert from 'node:assert/strict';
import {mkdirSync,writeFileSync} from 'node:fs';
import path from 'node:path';
import test,{type TestContext} from 'node:test';
import {agyConfigHome,agyPluginActive,agyProcessMode,verifyAgyForegroundProcess,type AgyProcessReader} from '../hosts/agy/foreground-process.js';
import {windowArguments} from '../hosts/window-identity.js';
import type {ProcessIdentity} from '../process/process.js';
import {CLI_PATH} from '../shared/package-location.js';
import {windowsTool} from '../shared/windows-tools.js';
import {modelTraces} from './support/model-traces.js';
import {temporary} from './support/temporary.js';

type Entry='mcp'|'hook';
type View={mode:string;verified:boolean;interactive:boolean;takeover:boolean;enabled:boolean};
const windows=process.platform==='win32';
const lease={id:'接管',kind:'child',sessionId:'S'} as const;


function fixture(t:TestContext,kind:Entry){
  const home=temporary(t),volta=path.join(home,'.volta');
  const env:NodeJS.ProcessEnv={HOME:home,USERPROFILE:home,VOLTA_HOME:volta,NXBRIDGE_AGY_GLOBAL_PLUGIN:'1'};
  const image=path.join(home,windows?'agy.exe':'agy'),shim=path.join(volta,'bin',windows?'node.exe':'node');
  mkdirSync(path.dirname(shim),{recursive:true});
  for(const file of [image,shim])writeFileSync(file,'',{mode:0o755});
  const args=kind==='hook'?['agy-hook']:['mcp','--host','agy'];
  const plugin=['node','./bridge.cjs',...args],runtime=[process.execPath,'--no-warnings',CLI_PATH,...args];
  const host=[image],shell=windows?windowsTool('cmd.exe'):'/bin/sh';
  const chain:ProcessIdentity[]=[],argv:string[][]=[],queries:number[]=[];
  const add=(part:string)=>{
    const row=(file:string,command:string[])=>{
      const index=chain.length,pid=process.pid+index;
      if(index)chain[index-1]!.parentPid=pid;
      chain.push({pid,parentPid:0,startedAt:'代次'+index,image:file,name:path.basename(file)});
      argv.push(command);
    };
    switch(part){
      case 'child':return row(process.execPath,plugin);
      case 'launcher':argv[0]=runtime;return row(process.execPath,plugin);
      case 'shim':return row(shim,[shim,...argv.at(-1)!.slice(1)]);
      case 'shell':return row(shell,windows?['cmd','/d','/c','node','./bridge.cjs','agy-hook']:['sh','-c','node ./bridge.cjs agy-hook']);
      case 'host':return row(image,host);
      case 'nested':return row(process.execPath,['node','other.js',...args]);
      default:assert.fail(part);
    }
  };
  add('child');
  const reader:AgyProcessReader={
    ancestors:async(pid,depth)=>{
      assert.equal(pid,process.pid);
      queries.push(depth??1);
      return chain.slice(0,depth);
    },
    argv:async row=>argv[row.pid-process.pid]!,
  };
  const verify=(expected=image,deadline?:number)=>verifyAgyForegroundProcess(kind,process.pid,'代次0',expected,agyConfigHome(env),deadline,reader,env);
  return {add,env,argv,verify,chain,reader,queries,host,home,shim};
}

for(const [name,frames] of modelTraces<View>('agyForegroundIdentity'))test('agyForegroundIdentity 生产回放 '+name,async t=>{
  const kind=frames[0]!.event as Entry;
  const {add,env,verify,reader,host}=fixture(t,kind);
  let bound:boolean|undefined;
  for(const [step,{event,state}] of frames.entries()){
    switch(event){
      case 'mcp':case 'hook':break;
      case 'host':case 'launcher':case 'shim':case 'shell':case 'nested':add(event);break;
      case 'inline':env.NXBRIDGE_AGY_ACP_INLINE='1';break;
      case 'disabled':delete env.NXBRIDGE_AGY_GLOBAL_PLUGIN;break;
      case 'bound':case 'unbound':bound=event==='bound';break;
      default:host.push(event);
    }
    const verified=await verify(),active=await agyPluginActive(kind,env,undefined,reader);
    const interactive=verified?.interactive??false;
    const view:View={mode:agyProcessMode(host),verified:!!verified,interactive,
      takeover:interactive&&bound!==undefined&&windowArguments(lease,'agy',host,bound),
      enabled:kind==='hook'?active&&!!verified:active};
    assert.deepEqual(view,state,name+' #'+step+' '+event);
  }
});

test('新选项可能消费下一项，不能借它掩盖控制命令、打印模式或指定会话',()=>{
  for(const mask of ['--','--model','-m','--project','-p','--print','--prompt-interactive','--log-file']){
    const prefix=['agy','--future',mask];
    for(const word of ['acp','--remote-agent','--remote-agent=cloud','plugin','help','version','--login','--logout','--status','--status=json']){
      const argv=[...prefix,word,'--resume=S'];
      assert.ok(['unsupported','acp'].includes(agyProcessMode(argv)));
      assert.equal(windowArguments(lease,'agy',argv,true),false);
    }
    for(const bound of [true,false])assert.equal(windowArguments(lease,'agy',[...prefix,'--resume=T'],bound),false);
    for(const selector of ['-cT','-rT'])assert.equal(windowArguments(lease,'agy',[...prefix,selector],true),false);
    for(const output of ['--print','-p正文'])assert.equal(agyProcessMode([...prefix,output]),'headless');
  }
  for(const selector of ['--conversation','-c','-r','--resume'])for(const bound of [true,false]){
    const accept=(...args:string[])=>windowArguments(lease,'agy',['agy',...args],bound);
    assert.equal(accept(selector,'S'),true);
    assert.equal(accept(selector+'=S'),true);
    assert.equal(accept(selector,'S',selector,'S'),false);
    assert.equal(accept(selector,'T'),false);
    assert.equal(accept('--future',selector,'S'),false);
    assert.equal(accept('--resume','--model','S'),false);
    assert.equal(accept('--future','--resume=S'),false);
  }
  assert.equal(agyProcessMode(['agy','--resume','--model','acp','.','--','--remote-agent']),'interactive');
  for(const value of ['-p正文','-cT','-rT','--status']){
    assert.equal(windowArguments(lease,'agy',['agy','--model',value],true),true);
    assert.equal(windowArguments(lease,'agy',['agy','--',value],true),true);
  }
  assert.equal(agyProcessMode(['agy','--future=value','hello','--print','acp']),'headless');
  assert.equal(agyProcessMode(['agy',...Array<string>(5000).fill('--future'),'acp']),'acp');
});

test('从已知子进程扩展到宿主，长转发链不读取宿主外的参数',async t=>{
  const {add,verify,chain,reader,queries}=fixture(t,'mcp');
  for(let i=0;i<37;i++)add('shim');
  add('host');add('nested');
  const calls=t.mock.method(reader,'argv');
  assert.equal((await verify())?.host.pid,chain.at(-2)!.pid);
  assert.ok(queries.at(-1)!>37);
  assert.ok(calls.mock.calls.every(call=>call.arguments[0]!.pid!==chain.at(-1)!.pid));
  chain[0]!.startedAt='另一代';
  assert.equal(await verify(),undefined);
});

test('同名转发器、断链、夹带脚本、重复外壳和未核实的宿主均不能获得前台身份',async t=>{
  const {add,home,verify,argv,chain,shim}=fixture(t,'hook');
  for(const part of ['launcher','shim','shell','host'])add(part);
  assert.equal((await verify())?.interactive,true);
  assert.equal(await verify(path.join(home,'foreign','agy')),undefined);
  const parent=chain[2]!,next=parent.parentPid;
  parent.parentPid++;
  assert.equal(await verify(),undefined);
  parent.parentPid=next;
  parent.image=path.join(home,'foreign',path.basename(shim));
  assert.equal(await verify(),undefined);
  parent.image=shim;
  argv[2]!.push('--extra');
  assert.equal(await verify(),undefined);
  argv[2]!.pop();
  argv[1]![1]='foreign.cjs';
  assert.equal(await verify(),undefined);
  const duplicate=fixture(t,'hook');
  for(const part of ['shell','shell','host'])duplicate.add(part);
  assert.equal(await duplicate.verify(),undefined);
  await assert.rejects(verify(undefined,performance.now()-1),{code:'timeout'});
});
