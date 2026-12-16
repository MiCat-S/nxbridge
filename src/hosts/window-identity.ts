import path from 'node:path';
import {readFileSync,realpathSync,statSync} from 'node:fs';
import {claudeBinaryImage} from '../process/claude-entry.js';
import {isCodexForegroundImage,isStandaloneClaudeImage} from '../process/host-entry.js';
import {nativeOwnership} from '../process/owned-native.js';
import {codexPackageImage} from './codex/codex-package.js';
import {readDarwinApplication} from '../process/posix/darwin-native.js';
import {codexDedicatedEndpointArguments,codexOptionsWithValues,compareGeneration,generationFormat,processArguments,processIdentity,type ProcessIdentity} from '../process/process.js';
import type {Host} from '../types.js';
import {agyProcessMode} from './agy/foreground-process.js';
import type {WindowLease,WindowProcess} from './window-evidence.js';

export function windowProcess(identity:ProcessIdentity):WindowProcess{
  return{pid:identity.pid,procStart:identity.startedAt,generationFormat};
}
export function matchesWindowProcess(saved:WindowProcess|undefined,current:ProcessIdentity|undefined):boolean{
  if(!saved||!current||saved.pid!==current.pid||['Z','X'].includes(current.state??''))return false;
  const ticks=process.platform==='win32'&&/^\d+$/.test(current.startedAt)?String(BigInt(current.startedAt)+504911232000000000n):undefined;
  return compareGeneration(saved.procStart,saved.generationFormat,{generation:current.startedAt,ticks,localTicks:current.procStart})==='alive';
}

const claudeOptions=new Set(['--model','--settings','--effort','--permission-mode','--agent','--add-dir','--plugin-dir',
  '--system-prompt','--append-system-prompt','--system-prompt-file','--append-system-prompt-file','--mcp-config',
  '--allowedTools','--disallowedTools','--tools','--name','-n','--setting-sources','--debug-file']);
const helpers=new Set(['--version','-V','--help','-h','--print','-p','--bg','--bg-pty-host','--fork-session','--background','--sdk-url']);


export function windowNpmEntry(host:'codex'|'claude',entry:string|undefined,compiled=false):string|undefined{
  if(!entry||!path.isAbsolute(entry))return;
  const name=host==='codex'?'@openai/codex':'@anthropic-ai/claude-code';
  const bin=host==='codex'?'bin/codex.js':compiled?'bin/'+path.basename(entry):'cli.js';
  try{
    const script=realpathSync.native(entry);
    if(!script.replaceAll('\\','/').endsWith('/'+name+'/'+bin))return;
    const manifest=JSON.parse(readFileSync(path.join(script.slice(0,-bin.length),'package.json'),'utf8'));
    const declared=typeof manifest.bin==='string'?manifest.bin:manifest.bin?.[host];
    if(manifest.name===name&&typeof declared==='string'&&declared.replace(/^\.\//,'')===bin)return script;
  }catch{                          }
}


export function windowArguments(lease:WindowLease,host:Host,argv:string[],bound=false):boolean{
  if(!argv[0])return false;
  if(host==='agy')return agyProcessMode(argv,{sessionId:lease.sessionId,bound})==='interactive';
  let remote:string|undefined,session:string|undefined,command:string|undefined;
  for(let i=1;i<argv.length;i++){
    const arg=argv[i]!;
    if(arg==='--')break;
    if(!arg.startsWith('-')){
      if(!command)command=arg;
      else if(!session)session=arg;
      continue;
    }
    const equal=arg.indexOf('='),key=equal<0?arg:arg.slice(0,equal);
    const value=()=>equal<0?argv[++i]:arg.slice(equal+1);
    if(host==='codex'){
      if(['--help','-h','--version','-V','--last','--fork'].includes(key))return false;
      if(key==='--remote'){
        if(remote!==undefined)return false;
        remote=value();if(!remote)return false;
      }else if(codexOptionsWithValues.has(key))value();
    }else{
      if(helpers.has(key))return false;
      if(['--resume','-r','--session-id'].includes(key)){
        if(lease.handle||session!==undefined)return false;
        session=value();if(!session)return false;
      }else if(claudeOptions.has(key))value();
    }
  }
  if(host==='codex'){
    if(command&&command!=='resume'||remote&&remote!==lease.endpoint?.address)return false;
    if(command==='resume'&&session!==lease.sessionId)return false;
    return bound||!!remote&&command==='resume'&&session===lease.sessionId;
  }
  if(lease.handle)return command==='attach'&&session===lease.handle;
  return (!command||bound)&&(!session?bound:session===lease.sessionId);
}


export function windowShim(file:string):boolean{
  const dir=path.dirname(file),parent=path.basename(dir);
  if(parent==='shims'||parent==='bin'&&['.volta','.proto','.mise'].includes(path.basename(path.dirname(dir))))return true;
  if([process.env.VOLTA_HOME,process.env.PROTO_HOME,process.env.MISE_DATA_DIR]
    .some(root=>root&&path.resolve(root,'bin')===dir))return true;
  const info=statSync(file);
  if(info.nlink<2)return false;
  return ['mise','proto','proto-shim','volta-shim','asdf'].some(name=>{
    const other=statSync(path.join(dir,name),{throwIfNoEntry:false});
    return other&&other.dev===info.dev&&other.ino===info.ino;
  });
}


export function windowImageArguments(lease:WindowLease,host:Host,image:string,argv:string[],bound=false):boolean{
  if(!path.isAbsolute(image))return false;
  const name=path.basename(image);
  if(host==='claude'&&/^node(?:js)?(?:\.exe)?$/i.test(name)){
    const entry=windowNpmEntry(host,argv[argv[1]==='--'?2:1]);
    return !!entry&&windowArguments(lease,host,[entry,...argv.slice(argv[1]==='--'?3:2)],bound);
  }
  const native=host==='claude'?claudeBinaryImage(image):host==='agy'?/^agy(?:\.exe)?$/i.test(name):isCodexForegroundImage(image);
  return native&&windowArguments(lease,host,argv,bound);
}


async function remoteImage(lease:WindowLease,host:Host,image:string,home:string):Promise<boolean>{
  const {endpoint}=lease,source=endpoint?.native??endpoint;
  if(host==='claude'){
    if(!lease.handle)return false;

    if(/^node(?:js)?$/.test(path.basename(image))||isStandaloneClaudeImage(image)||windowNpmEntry(host,image,true))return true;
    if(!endpoint)return false;
    const owner=nativeOwnership(home,endpoint.peerId);
    return !!owner&&owner.phase==='bound'&&!owner.releasedToUser&&owner.sessionId===lease.sessionId&&
      owner.handle===lease.handle&&owner.nativeImage===image&&!!owner.native&&
      owner.native.pid===source?.pid&&owner.native.startedAt===source.procStart;
  }
  if(host!=='codex'||endpoint?.mode!=='app-server'||!endpoint.address)return false;
  if(codexPackageImage(image))return true;
  if(!source?.pid||!source.procStart||!endpoint.runtimeId)return false;
  const server=await processIdentity(source.pid,{deadline:performance.now()+2000});
  if(!matchesWindowProcess({pid:source.pid,procStart:source.procStart,generationFormat:source.generationFormat},server))return false;
  const app=process.platform==='darwin'?await readDarwinApplication(server.pid,2000):undefined;
  return (app?realpathSync.native(app.image):server.image)===image&&
    codexDedicatedEndpointArguments(app?.args??await processArguments(server,2000),endpoint.address);
}

export async function verifiedWindowProcess(lease:WindowLease,host:Host,candidate:WindowProcess,bound=false,remoteExitHome?:string):Promise<WindowProcess|undefined>{
  try{
    const identity=await processIdentity(candidate.pid,{deadline:performance.now()+2000});
    if(!matchesWindowProcess(candidate,identity))return;
    let image=identity.image,args:string[];
    if(process.platform==='darwin'){
      const app=await readDarwinApplication(identity.pid,2000);
      if(!path.isAbsolute(app.image))return;
      image=realpathSync.native(app.image);args=app.args;
    }else{
      if(!image)return;
      args=await processArguments(identity,2000);
    }
    if(!windowImageArguments(lease,host,image,args,remoteExitHome===undefined&&bound))return;
    if(process.platform!=='win32'&&windowShim(image))return;
    if(remoteExitHome!==undefined&&!await remoteImage(lease,host,image,remoteExitHome))return;

    if(process.platform==='darwin'){

      const app=await readDarwinApplication(identity.pid,2000);
      if(!path.isAbsolute(app.image)||realpathSync.native(app.image)!==image||
        app.args.length!==args.length||app.args.some((arg,i)=>arg!==args[i]))return;
    }
    const current=await processIdentity(candidate.pid,{deadline:performance.now()+2000});
    if(matchesWindowProcess(windowProcess(identity),current)&&(process.platform==='darwin'||current.image===image))return windowProcess(current);
  }catch{                              }
}
