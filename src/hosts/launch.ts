import { brokerCall } from '../ipc/ipc.js';
import {bridgeHome} from '../shared/local-paths.js';
import {loadConfig} from '../config/load.js';
import {runCli} from '../process/host-command.js';
import {sameDirectory} from '../shared/files.js';
import {managedRemoteAuthentication,managedRuntimes,runtimeFor} from './managed-runtimes.js';
import { connectAppServer } from './codex/adapter.js';
import { codexServerVersion } from './codex/codex-client-identity.js';
import {BridgeError,DeliveryError,describeError} from '../shared/errors.js';
import {type Host} from '../types.js';
import { selectHostLaunch, spawnSelectedHost, type HostLaunch } from './host-launch.js';
import type { TargetSelector } from '../broker/pairing/admin-target.js';
import { codexOptionsWithValues, processIdentity, liveProcess, generationFormat } from '../process/process.js';
import { externalTerminalOrigin } from './user-origin.js';
import { randomUUID } from 'node:crypto';
import type {ChildProcess} from 'node:child_process';
import { claudeLaunchArgs, claudeProfileArgs, claudeProfileSettings } from '../broker/profiles/profile-arguments.js';
import {HOST_METADATA,memberDisplayName} from '../shared/host-metadata.js';
import {gatedWindow,windowMode,windowId} from './window-gate.js';
import {retryWindowCommand,type WindowAction,type WindowSelector} from './window-command.js';
import type {WindowProcess,WindowReport} from './takeover-window.js';
export {gatedWindow as gatedAgyWindow};
import {restartCodexClient} from './codex/codex-restart-client.js';
import type {CodexOpenRestart} from './codex/codex-open.js';
import type {CodexRuntimeRoute} from './codex/codex-lineage.js';
import path from 'node:path';
import {agyWindowLaunch} from './agy/launch.js';
import {agyContextPreferences} from './agy/context-policy.js';
import {prependWindowsSystem32} from './agy/hook-bundle.js';
import {foregroundEnvironment} from '../process/environment.js';
import type {AgyWindow} from './agy/contracts.js';

interface LaunchSelection { mode:'native'|'remote';endpoint?:string;tokenEnv?:string }
const commands=new Set(['agents','exec','e','review','app-server','remote-control','app','mcp','plugin','login','logout','features','queue','completion','sandbox','debug','apply','a','cloud','update','doctor','archive','delete','unarchive','migrate-rollouts','migrate-nfs-db','exec-server','help']);
export function resumeThreadArgument(args:string[]):string|undefined{
  let resume=false;
  for(let i=0;i<args.length;i++){const arg=args[i]!;if(arg==='--')break;if(arg==='resume'){resume=true;continue;}if(arg==='fork'||arg==='--last')return;
    const equal=arg.indexOf('='),short=/^-[Cmcpsai].+/.test(arg),key=short?arg.slice(0,2):equal>=0?arg.slice(0,equal):arg;
    if(codexOptionsWithValues.has(key)){if(equal<0&&!short)i++;continue;}if(resume&&!arg.startsWith('-'))return/^[a-f0-9-]{36}$/i.test(arg)?arg:undefined;
  }
}

export function launchMode(args:string[]):LaunchSelection{
  let endpoint:string|undefined,tokenEnv:string|undefined;
  for(let i=0;i<args.length;i++){
    const arg=args[i]!;if(arg==='--')break;
    if(['--help','-h','--version','-V'].includes(arg)||commands.has(arg))return{mode:'native'};
    const eq=arg.indexOf('='),short=/^-[Cmcpsai].+/.test(arg),key=short?arg.slice(0,2):eq>=0?arg.slice(0,eq):arg;
    if(codexOptionsWithValues.has(key)){
      const value=short?arg.slice(2).replace(/^=/,''):eq>=0?arg.slice(eq+1):args[++i];
      if(value===undefined)throw new BridgeError('invalid_arguments',`${key} 缺少参数。`);
      if(key==='--remote')endpoint=value;
      if(key==='--remote-auth-token-env')tokenEnv=value;
    }
  }

  if(endpoint)return{mode:'remote',endpoint,...(tokenEnv?{tokenEnv}:{})};
  return{mode:'native'};
}

export function tokenFromEnvironment(name?:string):string|undefined{
  if(!name)return undefined;
  const token=process.env[name];if(!token)throw new BridgeError('token_missing',`缺少环境变量 ${name}。`);return token;
}

interface InteractiveOptions {cwd?:string;sessionId?:string;configHome?:string;configHomeExplicit?:boolean;launch?:HostLaunch}
async function prepareInteractive(host:Host,args:string[],options?:InteractiveOptions){
  const authentication=host==='codex'?await managedRemoteAuthentication(bridgeHome(),args):{args,env:{}},selection=options?.launch??selectHostLaunch(host,loadConfig(),{...options,foreground:true});
  Object.assign(selection.env,authentication.env);
  if(host==='codex'){
    const index=args.indexOf('--remote'),endpoint=index>=0?args[index+1]:args.find(arg=>arg.startsWith('--remote='))?.slice(9);
    if(endpoint)try{if(runtimeFor(bridgeHome(),{endpoint})){
      const [server,current]=await Promise.all([connectAppServer(endpoint,loadConfig(),undefined,bridgeHome(),{readOnly:true,launch:selection}).then(async rpc=>{try{return codexServerVersion(rpc);}finally{await rpc.close();}}),runCli('codex',['--version'],{launch:selection,timeout:3000})]);
      const version=/\b(\d+\.\d+\.\d+(?:-[\w.-]+)?(?:\+[\w.-]+)?)\b/.exec(current)?.[1];
      if(server&&version&&server!==version)process.stderr.write(`nxbridge：此会话仍在 Codex ${server} 后台中，当前窗口为 ${version}；本次继续接入原会话。请先结束原后台工作，再按原方式恢复会话以使用当前版本。\n`);}
    }catch{                                  }
  }
  return{selection,args:authentication.args};
}
export async function interactive(host:Host,args:string[],onStarted?:(child:ChildProcess)=>Promise<void>,options?:InteractiveOptions):Promise<number>{
  const prepared=await prepareInteractive(host,args,options);
  const child=spawnSelectedHost(prepared.selection,prepared.args,{stdio:'inherit',windowsHide:false});
  return new Promise((resolve,reject)=>{let started=Promise.resolve();child.once('error',reject);child.once('spawn',()=>{if(onStarted){started=onStarted(child);void started.catch(()=>{});}});child.once('exit',code=>{void started.then(()=>resolve(code??1),reject);});});
}

export async function launchCodex(args:string[]):Promise<number>{
  const config=loadConfig(),home=bridgeHome(),selected=launchMode(args),sessionId=resumeThreadArgument(args),launchProfile=selectHostLaunch('codex',config,{foreground:true,...(process.env.CODEX_HOME?{configHome:process.env.CODEX_HOME}:{})});
  let endpoint=selected.endpoint;

  if(sessionId&&!endpoint){
    let target:any;
    try{if(managedRuntimes(home).some(({value})=>value.state==='ready'&&value.pid&&liveProcess(value.pid)&&value.configHome&&sameDirectory(value.configHome,launchProfile.configHome))){
      target=await brokerCall<any>('hosting.resolve',{session_id:sessionId,home:launchProfile.configHome,loaded_only:true});
    }}catch(error){process.stderr.write('nxbridge：后台会话归属暂无法核验，使用官方恢复：'+String(error)+'\n');}
    if(target?.unavailable)throw new BridgeError('background_retiring',target.unavailable);
    if(target?.endpoint){if(target.member_id&&target.owner==='nxbridge')return openPartner('codex',{peer_id:target.member_id,session_id:sessionId},args);endpoint=target.endpoint;}
  }
  if(!endpoint)return interactive('codex',args,undefined,{launch:launchProfile});
  const launch=selected.endpoint?args:['--remote',endpoint,...args];
  let foreground:WindowProcess|undefined;
  try{return await interactive('codex',launch,async child=>{
    const identity=await processIdentity(child.pid!);foreground={pid:identity.pid,procStart:identity.startedAt,generationFormat};

    try{await brokerCall('codex.foreground.started',{endpoint,...(sessionId?{session_id:sessionId}:{}),foreground},{timeout:5000,mutation:true});await brokerCall('codex.connect',{endpoint,...(selected.endpoint?{bearerToken:tokenFromEnvironment(selected.tokenEnv)}:{})},{timeout:15000});if(sessionId)await brokerCall('codex.foreground.prepare',{endpoint,session_id:sessionId,cwd:launchProfile.cwd,home:launchProfile.configHome},{timeout:15000,mutation:true});}
    catch(error){process.stderr.write('nxbridge：原生窗口已启动，通信观察暂未连接：'+String(error)+'\n');}
  },{launch:launchProfile});}
  finally{
    if(foreground)try{await brokerCall('codex.foreground.end',{endpoint,...(sessionId?{session_id:sessionId}:{}),foreground},{mutation:true,timeout:15000});}catch(error){process.stderr.write('nxbridge：原窗口退出状态待核验：'+String(error)+'\n');}
    if(sessionId&&!selected.endpoint)process.stderr.write(`nxbridge：再次恢复原会话请运行 codex resume ${sessionId}。\n`);
  }
}

export async function preparePartnerOpen(host:Host,options:TargetSelector&{interrupt?:boolean},controller:{pid:number;procStart:string},home=bridgeHome()):Promise<any>{
  const origin=await externalTerminalOrigin(),request_id=randomUUID();
  const request=async(selector:TargetSelector,refused?:CodexRuntimeRoute)=>{
    const waiting=host==='claude'&&process.stderr.isTTY?setTimeout(()=>process.stderr.write('正在打开后台 Claude（最多约 1 分半）…\n'),3000):undefined;
    try{

      return await brokerCall<any>('open',{...selector,host,interrupt:options.interrupt??false,request_id,terminal_origin:origin,
        controller:{...controller,generationFormat},window_gate:true,...(host==='agy'?{agy_gate:true}:{}),
        ...(refused?{hook_restart_refused:refused}:{})},{home,timeout:host==='claude'?90000:40000});
    }finally{clearTimeout(waiting);}
  };
  let result=await request(options);
  if(host!=='codex'||!result.hookRestart)return result;
  const refresh=result.hookRestart as CodexOpenRestart,target={peer_id:refresh.peer_id,pair_id:refresh.pair_id,session_id:refresh.session_id,
    ...(refresh.membership_id?{expected_membership_id:refresh.membership_id}:{})};
  process.stderr.write('nxbridge：先按原会话重启后台 Codex，加载新的 hooks 信任（会话和历史保留）…\n');
  let refused=false;
  try{
    const result=await restartCodexClient({...target,expected_runtime:refresh.runtime,preserve_pause:true},home);
    if(result.restarted===false){refused=true;process.stderr.write('nxbridge：'+result.text+'\n');}
  }
  catch(error){
    if((error as {restartPhase?:string})?.restartPhase!=='before_stop')throw error;
    refused=true;process.stderr.write('nxbridge：'+describeError(error)+'\n');
  }
  try{result=await request(target,refused?refresh.runtime:undefined);}
  catch(error){if((error as {code?:string})?.code==='session_changed')throw new BridgeError('session_changed','后台 Codex 刚换了运行时，请重新运行同一条命令。');throw error;}
  if(result.hookRestart)throw new BridgeError('hooks_restart_required',result.notice);
  return result;
}

export async function launchAgyWindow(window:AgyWindow,target:WindowSelector={}):Promise<number>{
  return launchPartnerWindow('agy',window,undefined,'release',target);
}

export async function openPartner(host:Host,options:TargetSelector&{interrupt?:boolean}={},codexArgs?:string[]):Promise<number>{
  const controller=await processIdentity(process.pid);
  const window=await preparePartnerOpen(host,options,{pid:controller.pid,procStart:controller.startedAt});
  return launchPartnerWindow(host,window,codexArgs,'open',options);
}

async function launchPartnerWindow(host:Host,window:Awaited<ReturnType<typeof preparePartnerOpen>>,codexArgs:string[]|undefined,action:WindowAction,selector:WindowSelector):Promise<number>{
  const {peer,endpoint,handle,mode,handoffId,leaseId,notice,resume,modelProfile}=window;
  if(!peer.sessionId)throw new BridgeError('partner_starting','搭档尚未就绪。');
  const own=await processIdentity(process.pid),controller={pid:own.pid,procStart:own.startedAt,generationFormat};
  const target={peer_id:peer.id,session_id:peer.sessionId,handoff_id:handoffId,lease_id:leaseId};
  const label=memberDisplayName({...peer,host})+'（'+HOST_METADATA[host].label+'）',cmd=retryWindowCommand(action,{...peer,host},selector,process.argv.slice(2));
  let report:WindowReport|undefined={outcome:'not_started',controller};
  let completed=false;
  const run=async(command:string,prefix:readonly string[],args:string[],cwd:string,env:NodeJS.ProcessEnv,customLaunch:boolean)=>{
    let claiming=false;
    try{
      const code=await gatedWindow(command,args,cwd,env,bridgeHome(),leaseId,async(foreground,windows_job)=>{
        claiming=true;
        await brokerCall('open.claim',{...target,foreground,windows_job,window_mode:windowMode(host,command,prefix,customLaunch)},{mutation:true});
      },{spawned:()=>{report=undefined;},waited:entry=>{report={outcome:'waited',entry,controller};}});
      completed=true;return code;
    }catch(error){
      const code=(error as NodeJS.ErrnoException)?.code;
      if(claiming&&error instanceof BridgeError&&!(error instanceof DeliveryError)&&
        !['window_gate_failed','window_claim_failed','timeout','disconnected'].includes(error.code))throw error;
      const reason=process.platform==='win32'?'无法确认 Windows 作业对象和启动进程':'无法确认终端进程组和启动进程';
      const claimFailed=claiming&&code!=='window_gate_failed';
      const issue=claimFailed
        ?new BridgeError('window_claim_failed',`没能确认 ${label} 的接管窗口已经登记好，为了不重复打开，这次没有再开。如果窗口已经打开，照常用就行；没打开的话，过一会儿再运行一次 ${cmd}。`)
        :new BridgeError('window_gate_failed',`没能打开 ${label} 的接管窗口：系统不允许 nxbridge 核对窗口里实际运行的程序（${reason}）。为了不让同一个会话在两处同时运行，这次没有打开；后台照常工作，消息不受影响。需要它做什么，照常通过对话里的 AI 转告它即可。`);
      const model_message=claimFailed
        ?'Takeover registration unconfirmed for '+label+'. No duplicate launch. If a window opened, use it. Otherwise the user may rerun '+cmd+' later.'
        :'Takeover not opened for '+label+'. The OS could not verify the launch process. Background and messages unaffected. Use room messages.';
      throw Object.defineProperty(Object.assign(issue,{model_message}),'cause',{value:error});
    }
  };
  try{
    const gated=window.window_gate===true||window.window_gate===undefined&&host==='agy'&&window.gated===true;
    if((leaseId||host==='agy'||peer.owner!=='user')&&(!windowId.test(leaseId)||!gated))
      throw Object.assign(new BridgeError('window_gate_unavailable',`nxbridge 后台服务还是旧版，暂时没法安全地打开 ${label} 的接管窗口，这次没有打开。后台服务空闲时会自动换成新版，过几分钟再运行一次 ${cmd}。后台照常工作，消息不受影响。`),
        {model_message:'Takeover not opened for '+label+'. Outdated coordinator upgrades at idle. Background and messages unaffected. User reruns '+cmd+' in a few minutes.'});
    if(host==='agy'){
      const launch=agyWindowLaunch(loadConfig(),window,foregroundEnvironment(process.env).env),{env}=launch;
      const configHome=path.dirname(agyContextPreferences(env).settingsFile);
      if(launch.launchKey!==window.launchKey||!sameDirectory(window.configHome,configHome))
        throw new BridgeError('session_changed','终端的 Gemini 程序或会话目录与原后台不一致，未打开其他会话。');
      return await run(launch.executable,launch.prefix,[...launch.prefix,'--conversation',peer.sessionId],peer.cwd,prependWindowsSystem32(env),launch.customLaunch);
    }
    const original={cwd:peer.cwd,sessionId:peer.sessionId,configHome:endpoint?.configHome,configHomeExplicit:endpoint?.configHomeExplicit};
    let args:string[];
    if(mode==='child'){
      if(notice)process.stderr.write(notice+'\n');
      const profile=modelProfile??{},settings=claudeProfileSettings(profile);
      args=[resume?'--resume':'--session-id',peer.sessionId,...(Object.keys(settings).length?['--settings',JSON.stringify(settings)]:[]),...claudeProfileArgs(profile)];
    }else if(host==='claude')args=['attach',handle];
    else if(endpoint?.mode==='app-server')args=['--remote',endpoint.address,'--cd',peer.cwd,...(codexArgs??['resume',peer.sessionId])];
    else throw new BridgeError('embedded_active','已有 embedded 窗口不能同时恢复成第二个运行时。请先释放原窗口，再用 nxbridge codex resume <ID> 冷恢复。');

    if(!leaseId)return await interactive(host,args,async child=>{
      const identity=await processIdentity(child.pid!);
      await brokerCall('open.claim',{...target,foreground:{pid:identity.pid,procStart:identity.startedAt,generationFormat}},{mutation:true});
    },original);
    const {selection,args:authenticated}=await prepareInteractive(host,args,original),{command,prefix}=selection.executable;
    return await run(command,prefix,host==='claude'?claudeLaunchArgs(prefix,authenticated,selection.cwd):[...prefix,...authenticated],
      selection.cwd,selection.env,selection.method==='command');
  }finally{

    if(leaseId)try{
      const result=await brokerCall<{returned:boolean;reason?:'opaque'}>('open.return',{...target,window_report:report,
        ...(report?.outcome==='not_started'?{foreground_outcome:'not_started'}:report?{foreground_ended:true}:{})},{mutation:true});
      if(result.returned&&host==='codex'&&report?.outcome==='waited')
        process.stderr.write(`nxbridge：再次打开此搭档请运行 nxbridge open codex --member ${peer.id}。\n`);
      else if(!result.returned&&completed&&result.reason==='opaque'){
        process.stderr.write(`nxbridge：没能确认 ${label}的接管窗口已经关闭，后台先停着，会话和消息都还在，不会重发。如果窗口已经关了，稍后运行 nxbridge status，按里面给出的确认步骤操作一次，后台就会接着处理。\n`);
      }
    }catch(error){process.stderr.write(`nxbridge：接管归还待核对：${String(error)}\n`);}
  }
}
