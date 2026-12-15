import {spawn,execFile,type ChildProcess} from 'node:child_process';
import {promisify} from 'node:util';
import {accessSync,constants,existsSync,statSync} from 'node:fs';
import path from 'node:path';
import {BridgeError} from '../shared/errors.js';
import type {Host,BridgeConfig} from '../types.js';
import {selectHostLaunch,verifyLaunchImages,type HostLaunch} from '../hosts/host-launch.js';
import {acquireHostControl,hostControlFailure} from '../hosts/host-control.js';
import {beginTestControl,finishTestControl} from './test-processes.js';
import {executeContainedCommand} from './contained-command.js';
import {claudeLaunchArgs} from '../broker/profiles/profile-arguments.js';
import {bridgeHome} from '../shared/local-paths.js';
import {loadConfig} from '../config/load.js';
import {remainingTime} from '../shared/time-budget.js';
import {environmentPath,launchDirectories} from './environment.js';
import {windowsNpmEntry} from './windows/npm-shim.js';
const execute=promisify(execFile);
export interface Executable { command: string; prefix: string[] }

const javascript=/\.(?:c?js|mjs)$/i;
const shellShim=/\.(?:cmd|bat|ps1)$/i;
const windowsNative=/\.(?:exe|com)$/i;
function runnable(file:string):boolean{
  try{

    if(process.platform==='win32'&&path.extname(file)&&!windowsNative.test(file)&&!javascript.test(file))return false;
    if(!statSync(file,{throwIfNoEntry:false})?.isFile())return false;
    accessSync(file,javascript.test(file)?constants.R_OK:constants.X_OK);
    return true;
  }catch{return false;}
}
function searchDirectories(pathValue:string,env:NodeJS.ProcessEnv){

  const dirs=pathValue.split(path.delimiter).map(dir=>dir.replace(/^"(.+)"$/,'$1')).filter(dir=>path.isAbsolute(dir));
  return new Set([...dirs,...launchDirectories(env).filter(dir=>path.isAbsolute(dir)),path.dirname(process.execPath)]);
}


export function resolveConfiguredCommand(host:Host,argv:string[],env:NodeJS.ProcessEnv,kind:'command'|'binary'='command'):Executable{
  const [name,...args]=argv,key=`hosts.${host}.${kind}`;
  if(!name?.trim()||name.includes('\0'))throw new BridgeError('launch_command_invalid',`${key} 需要有效的程序名或完整路径。`);
  const shim=shellShim.test(name);
  let file:string|undefined;
  if(path.isAbsolute(name)||/[\\/]/.test(name))file=path.resolve(name);
  else{
    const append=process.platform==='win32'&&!shim&&!windowsNative.test(name)&&!javascript.test(name);
    const extensions=append?['.exe','.js','.mjs','.cjs']:[''];
    for(const dir of searchDirectories(environmentPath(env),env)){
      const candidate=path.join(dir,name);

      if((shim||append&&path.extname(name))&&existsSync(candidate)){file=candidate;break;}
      if(shim)continue;
      file=extensions.map(ext=>candidate+ext).find(runnable);
      if(file)break;
    }
  }
  if(shim){
    file=process.platform==='win32'&&file?windowsNpmEntry(host,file):undefined;
    if(!file)throw new BridgeError('cli_shim',key+' 请指定包装脚本背后的原生程序或 JavaScript 入口。');
  }
  const missing=kind==='binary'?'launch_profile_missing':'launch_command_missing';
  if(!file||!runnable(file)){
    const present=file&&existsSync(file);
    throw new BridgeError(present?'launch_command_invalid':missing,`${key} 指定的程序${present?'不能执行':'不存在'}：${name}。请检查这个配置项，改用可执行程序的完整路径。`);
  }
  const resolved=resolveCli(host,file);
  return{command:resolved.command,prefix:[...resolved.prefix,...args]};
}

export function resolveCli(host: Host, configured?: string,source:string|NodeJS.ProcessEnv=process.env): Executable {
  if (configured) {
    if (javascript.test(configured)) return { command: process.execPath, prefix: [path.resolve(configured)] };
    if (shellShim.test(configured)) throw new BridgeError('cli_shim', '请指定原生可执行文件或 npm 包的 JavaScript 入口，避免 shell 包装和参数转义。');
    return { command: configured, prefix: [] };
  }
  const env=typeof source==='string'?process.env:source;
  for (const directory of searchDirectories(typeof source==='string'?source:environmentPath(env),env)) {
    const executable = path.join(directory, process.platform === 'win32' ? `${host}.exe` : host);
    if (runnable(executable)) return { command: executable, prefix: [] };
    if (process.platform === 'win32'&&host!=='agy') {
      const arch=process.arch==='arm64'?'aarch64':'x86_64';
      const native = path.join(directory, 'node_modules', host === 'claude' ? '@anthropic-ai/claude-code/bin/claude.exe' : `@openai/codex/node_modules/@openai/codex-win32-${process.arch}/vendor/${arch}-pc-windows-msvc/bin/codex.exe`);
      if (runnable(native)) return { command: native, prefix: [] };
      const js = path.join(directory, 'node_modules', host === 'codex' ? '@openai/codex/bin/codex.js' : '@anthropic-ai/claude-code/cli.js');
      if (runnable(js)) return { command: process.execPath, prefix: [js] };
    }
  }
  throw new BridgeError('cli_missing', `未找到 ${host}，请安装官方 CLI 或配置 hosts.${host}.binary。`);
}

export async function runCli(host: Host, args: string[], options: { cwd?: string; timeout?: number; deadline?:number; env?: NodeJS.ProcessEnv; config?: BridgeConfig;sessionId?:string;home?:string;launch?:import('../hosts/host-launch.js').HostLaunch;beforeSpawn?:()=>void|Promise<void>;commitBackground?:(exe:Executable)=>void;onBackgroundRefused?:()=>void;onSpawn?:()=>void } = {}): Promise<string> {
  const source=options.launch??selectHostLaunch(host,options.config??loadConfig(options.home),{cwd:options.cwd,sessionId:options.sessionId,home:options.home});
  const selection={...source,env:options.env??source.env,cwd:options.cwd??source.cwd};
  const verified=await verifyLaunchImages(selection,image=>runSelectedCli(host,['--version'],{...selection,executable:{command:image,prefix:[]}},{...options,timeout:8000,beforeSpawn:undefined,onSpawn:undefined}));
  if(verified!==undefined&&args.length===1&&args[0]==='--version')return verified;
  return runSelectedCli(host,args,selection,options);
}

async function runSelectedCli(host:Host,args:string[],selection:HostLaunch,options:NonNullable<Parameters<typeof runCli>[2]>):Promise<string>{
  const exe=selection.executable;
  const release=await acquireHostControl(exe.command,options.deadline);
  let control:Awaited<ReturnType<typeof beginTestControl>>;
  try{
    control=host==='claude'?await beginTestControl(options.home??bridgeHome(),selection.configHome):undefined;
    const guard=options.beforeSpawn,background=args.includes('--bg');

    if(background)await guard?.();
    const settings={cwd:options.cwd??selection.cwd,env:options.env??selection.env,timeout:remainingTime(options.deadline,options.timeout??15000),maxBuffer:8*1024*1024};
    const prefix=background&&host==='claude'&&selection.sessionArgs?.length?claudeLaunchArgs(exe.prefix,selection.sessionArgs,settings.cwd):exe.prefix;
    const argv=host==='claude'?claudeLaunchArgs(prefix,args,settings.cwd):[...prefix,...args];
    let refusal:{error:unknown}|undefined;
    const refuse=(error:unknown):never=>{refusal={error};throw error;};
    try{

      if(!background)return(await executeContainedCommand(exe.command,argv,{...settings,role:args[0]==='--version'?'version':'command',deadline:options.deadline,home:options.home??bridgeHome(),onSpawn:options.onSpawn,
        beforeSpawn:guard&&(()=>{try{return guard()?.catch(refuse);}catch(error){return refuse(error);}})})).stdout;

      try{options.commitBackground?.(exe);}catch(error){return refuse(error);}
      const pending=execute(exe.command,argv,{...settings,windowsHide:true,encoding:'utf8'});
      pending.child.once('spawn',()=>options.onSpawn?.());

      pending.child.once('error',()=>{if(!pending.child.pid)options.onBackgroundRefused?.();});
      pending.child.stdin?.end();
      return(await pending).stdout;
    }catch(error){if(refusal)throw refusal.error;throw hostControlFailure(host,argv,error,settings.env,selection.envKeys);}
  }finally{try{await finishTestControl(control);}catch(error){process.stderr.write('隔离进程归属登记未完成：'+String(error)+'\n');}release();}
}

export function spawnCli(host: Host, args: string[], options: Parameters<typeof spawn>[2] = {}, config = loadConfig(),home?:string): ChildProcess {
  const selection=selectHostLaunch(host,config,{cwd:typeof options?.cwd==='string'?options.cwd:undefined,home}),exe=selection.executable;
  const argv=host==='claude'?claudeLaunchArgs(exe.prefix,args,typeof options?.cwd==='string'?options.cwd:selection.cwd):[...exe.prefix,...args];
  return spawn(exe.command,argv,{ windowsHide: true, cwd:selection.cwd,env:selection.env,...options, shell: false });
}
