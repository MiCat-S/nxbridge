import { lstatSync, realpathSync, statSync } from 'node:fs';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { launchDiagnostics, launchEnvironmentProfile, type HostLaunch } from '../host-launch.js';
import { codexLaunchCommandKey } from './codex-launch.js';
import { hostControlResult } from '../../shared/host-control-error.js';
import {runCli} from '../../process/host-command.js';
import { codexArguments, codexDedicatedEndpointArguments, processIdentity, type ProcessIdentity } from '../../process/process.js';
import {BridgeError,describeError} from '../../shared/errors.js';
import { proveUnixCodexSocket } from '../../ipc/unix-socket.js';
import { ownedContainerComplete, ownedProcesses, ownedRecordPredatesBoot } from '../../process/owned-processes.js';
import type { ManagedRuntime } from '../managed-runtimes.js';

const capabilities=new Map<string,Promise<{authenticatedWebsocket:boolean}>>();
const restoreCapabilities=new Map<string,Promise<void>>();
export const CODEX_RESTORE_BOOTSTRAP=['-c','default_permissions="nxbridge_bootstrap"','-c','permissions.nxbridge_bootstrap.filesystem={":root"="none"}','-c','permissions.nxbridge_bootstrap.network.enabled=false','-c','approval_policy="on-request"'];

export function codexRuntimeArguments(launch:HostLaunch,runtime:Pick<ManagedRuntime,'peerId'|'sessionId'|'endpoint'>,tokenFile?:string):string[]{
  return [...launch.executable.prefix,...(runtime.peerId?launch.sessionArgs??[]:[]),'--no-daemon',
    ...(runtime.peerId&&runtime.sessionId?CODEX_RESTORE_BOOTSTRAP:[]),
    '-c','check_for_update_on_startup=false','-c','thread_unload_delay_secs=0','app-server','--listen',runtime.endpoint,
    ...(tokenFile?['--ws-auth','capability-token','--ws-token-file',tokenFile]:[])];
}
const execute=promisify(execFile);
export function restoreBootstrapKey(launch:HostLaunch):string|undefined{
  const {command,prefix}=launch.executable;

  if(!path.isAbsolute(command)&&!/[\\/]/.test(command))return;
  const stamp=(file:string)=>{
    const resolved=realpathSync.native(path.resolve(launch.cwd,file)),stat=statSync(resolved,{bigint:true});
    return [resolved,stat.dev.toString(),stat.ino.toString(),stat.size.toString(),stat.mtimeNs.toString(),stat.ctimeNs.toString()];
  };
  try{

    const entries=prefix.filter(value=>!value.startsWith('-')&&(path.isAbsolute(value)||/^\.{1,2}[\\/]/.test(value)||/\.(?:c?js|mjs)$/i.test(value)));
    return createHash('sha256').update(JSON.stringify([codexLaunchCommandKey(launch),launch.configHome,launch.configHomeExplicit,
      launch.cwd,launchEnvironmentProfile(launch)?.version,stamp(command),...entries.map(stamp)])).digest('hex');
  }
  catch{return undefined;}
}
export function bootstrapPolicyRejected(error:unknown):boolean{
  const native=hostControlResult(error);
  const diagnostic=String(native?.stderr??'');
  return typeof native?.code==='number'&&native.code!==0&&!native.signal&&!/TOML parse|parse error|invalid TOML|unterminated/i.test(diagnostic)&&/\bnxbridge_bootstrap\b/i.test(diagnostic)&&/unknown|unexpected (?:argument|field|option)|unrecognized|unsupported|not found|does not exist|not supported|invalid (?:value|type|argument|permission profile)/i.test(diagnostic);
}

export async function requireRestoreBootstrap(launch:HostLaunch):Promise<void>{
  const key=restoreBootstrapKey(launch);
  let work=key?restoreCapabilities.get(key):undefined;
  if(!work){
    work=runCli('codex',['--no-daemon',...CODEX_RESTORE_BOOTSTRAP,'features','list'],{launch,timeout:8000}).then(()=>{},error=>{
      if(key)restoreCapabilities.delete(key);
      if(!bootstrapPolicyRejected(error))throw error;
      const diagnostic=launchDiagnostics(launch);
      throw Object.assign(new BridgeError('bootstrap_policy_unsupported',`所选 Codex ${diagnostic.command[0]}（${diagnostic.text(launch.profile?.version??'版本未知')}）拒绝命名权限启动配置。请更新此 Codex，或用 nxbridge setup --codex-command 指定支持的入口；检测到入口更新后会重新核验，也可显式重试 nxbridge adopt codex。原消息继续保留。原因：${describeError(error).slice(0,600)}`),{bootstrapProbeKey:key});
    });if(key)restoreCapabilities.set(key,work);
  }
  return work;
}

export async function requireDedicatedCodex(launch:HostLaunch,home?:string):Promise<{authenticatedWebsocket:boolean}>{
  const key=restoreBootstrapKey(launch);
  let work=key?capabilities.get(key):undefined;
  if(!work){
    work=runCli('codex',['--no-daemon','app-server','--help'],{launch,home,timeout:8000}).then(help=>({authenticatedWebsocket:/--ws-auth\b/.test(help)&&/--ws-token-file\b/.test(help)}),error=>{if(key)capabilities.delete(key);if(/(?:unexpected argument|unrecognized (?:option|argument)|unknown option).{0,30}--no-daemon/i.test(String(error)))throw new BridgeError('dedicated_mode_unsupported','所选 Codex 不支持专用 App Server；请在原窗口恢复同一会话，并用 nxbridge status 核对。');throw error;});
    if(key)capabilities.set(key,work);
  }
  return work;
}
export async function verifyDedicatedCodexArguments(endpoint:string,native:ProcessIdentity):Promise<void>{
  const args=await codexArguments(native),subcommand=args.indexOf('app-server');
  if(subcommand<0||!args.slice(0,subcommand).includes('--no-daemon')||!codexDedicatedEndpointArguments(args,endpoint))throw new BridgeError('shared_backend','原生 App Server 没有可核验的专用模式，未授权停止共享后台。');
}
type RuntimeGeneration=Partial<Pick<ManagedRuntime,'id'|'kind'|'pid'|'procStart'|'peerId'>>;
const unownedRuntime=()=>new BridgeError('unowned_runtime','没法确认后台 Codex 是不是原来那个进程。');
function sameOwnedImage(saved:string,current:string):boolean{
  const expected=path.normalize(saved),observed=path.normalize(current);
  if(process.platform==='win32')return expected.toLowerCase()===observed.toLowerCase();

  return expected===observed||process.platform==='linux'&&expected===observed.replace(/ \(deleted\)$/,'');
}


export async function verifyCodexNativeGeneration({id,kind,pid,procStart,peerId}:RuntimeGeneration,home:string):Promise<ProcessIdentity>{
  if(!pid||!procStart)throw unownedRuntime();
  const native=await processIdentity(pid);
  if(native.startedAt!==procStart)throw unownedRuntime();
  if(/^codex(?:\.exe)?$/i.test(native.name))return native;
  if(!native.image||kind!=='owned'||!id)throw unownedRuntime();
  const receipts=ownedProcesses(home).records.filter(record=>record.role==='codex-runtime'&&record.proof.kind==='spawn'&&record.proof.launchId===id&&record.peerId===peerId&&
    record.native?.pid===pid&&record.native.startedAt===procStart&&(process.platform==='win32'?record.windowsJob&&record.windowsHolder:record.posixGroup&&record.posixControl));
  const [owned]=receipts;
  if(receipts.length!==1||!owned||owned.releasedToUser||ownedRecordPredatesBoot(owned)||ownedContainerComplete(owned))throw unownedRuntime();

  if(!owned.nativeImage&&process.platform==='win32')return native;
  if(!owned.nativeImage||!sameOwnedImage(owned.nativeImage,native.image))throw unownedRuntime();
  return native;
}
export async function verifyDedicatedCodex(endpoint:string,native:ProcessIdentity):Promise<void>{
  await verifyDedicatedCodexArguments(endpoint,native);
  if(endpoint.startsWith('unix://')){
    const filename=path.resolve(endpoint.slice(7));let stat;
    try{stat=lstatSync(filename);}catch(error){
      if(process.platform!=='win32'||!['EACCES','EPERM'].includes((error as NodeJS.ErrnoException).code??''))throw error;

      const {stdout}=await execute('fsutil.exe',['reparsepoint','query',filename],{windowsHide:true,timeout:5000,encoding:'utf8'});
      if(!/0x80000023\b/i.test(stdout))throw new BridgeError('shared_backend','Windows socket 的原生类型无法核验，未授权停止。');return;
    }
    if(process.platform==='win32'){
      if(stat.isSymbolicLink())throw new BridgeError('shared_backend','Windows socket 指向另一个后台，未授权停止共享后台。');
    }else await proveUnixCodexSocket(filename,native);
  }
}
