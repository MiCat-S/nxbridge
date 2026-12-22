import {randomUUID} from 'node:crypto';
import type {RpcClient,RpcMessage} from '../../ipc/rpc.js';
import {compareWindowScope,currentWindowScope} from '../../process/window-scope.js';
import {probeProcesses} from '../../process/process.js';
import {BridgeError,DeliveryError} from '../../shared/errors.js';
import type {TakeoverRestoreIntent} from '../takeover-permission.js';
import type {ManagedRuntime} from '../managed-runtimes.js';
import {codexServerVersion} from './codex-client-identity.js';





const orderedVersions=new Set(['0.164.0','0.166.0','0.167.2','0.170.0','0.177.3','0.177.4']);
const disabled='turn settings updates require the step_model_switching feature';
const unavailable=()=>new BridgeError('policy_unverified','原写入连接或设置处理顺序尚未核实。');
export function requirePermissionOrder(rpc:RpcClient):void{
  if(!orderedVersions.has(codexServerVersion(rpc)??''))
    throw new BridgeError('permission_order_unsupported','当前 Codex 版本的设置处理顺序尚未核实，无法自动恢复权限。');
}


export function permissionRejection(error:DeliveryError|NonNullable<RpcMessage['error']>):string|undefined{
  const uncertain=error instanceof DeliveryError?error.uncertain:(error.data as {uncertain?:boolean}|undefined)?.uncertain;
  const code=String(error.code);
  return !uncertain&&/^-[0-9]+$/.test(code)?code:undefined;
}

type Writer=NonNullable<TakeoverRestoreIntent['writer']>;
export function permissionWriter(runtime:ManagedRuntime,connection:string):Writer{
  if(!runtime.pid||!runtime.procStart)throw unavailable();
  return {runtimeId:runtime.id,pid:runtime.pid,procStart:runtime.procStart,generationFormat:runtime.generationFormat,
    scope:currentWindowScope(),connection};
}
export async function permissionWriterExited(intent:TakeoverRestoreIntent):Promise<boolean>{
  const writer=intent.writer;
  if(!writer?.procStart||!Number.isSafeInteger(writer.pid)||writer.pid<=0)return false;
  const scope=compareWindowScope(writer.scope,currentWindowScope());
  if(scope==='reboot')return true;
  return scope==='same'&&(await probeProcesses([writer]))[0]==='dead';
}


export function canOrderPermission(intent:TakeoverRestoreIntent,runtime:ManagedRuntime,connection:string,sole:boolean):boolean{
  const writer=intent.writer;
  if(!writer)return sole;
  return writer.runtimeId===runtime.id&&writer.pid===runtime.pid&&writer.procStart===runtime.procStart&&
    (writer.connection===connection||!!(intent.enqueued||intent.rejected)&&compareWindowScope(writer.scope,currentWindowScope())==='same');
}




export async function drainPermissionQueue(rpc:RpcClient,threadId:string,beforeSend:()=>void):Promise<void>{
  requirePermissionOrder(rpc);
  try{
    const result=await rpc.request('turn/settings/update',{threadId,turnId:'nxbridge-order-'+randomUUID()},{timeout:3000,beforeSend});
    if(result?.status!=='targetUnavailable')throw unavailable();
  }catch(error){
    if(!(error instanceof DeliveryError&&!error.uncertain&&error.code==='-32600'&&error.message===disabled))throw error;
  }
  beforeSend();
}
