import { lstatSync, renameSync, unlinkSync } from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { managedMarker } from '../../install/installation.js';
import { currentLinuxBootId } from '../../process/owned-processes.js';
import { ownedProcessState } from '../../process/process-stop.js';
import { BridgeError } from '../../shared/errors.js';
import { atomicJson, directoryKey, readJson, sameDirectory } from '../../shared/files.js';
import { stateDirectory } from '../../storage/state-directory.js';
import {runtimeFor,type ManagedRuntime} from '../managed-runtimes.js';
import type {CodexRuntimeRoute} from './codex-lineage.js';
import {requireCodexHome,sameCodexLogin} from './codex-launch.js';
import {restartProfileUnreadableStatus} from './codex-hook-text.js';
import { assertRestartProfileCurrent, planCodexResume, requireExactRestartProfile, verifyRestartProfileCurrent, type SessionProfile, type SessionProfileReadOptions } from './codex-session-profile.js';
import {acceptedTakeoverProfile,restartTakeoverEvidence} from './codex-takeover-permission.js';
import type {AcceptedTakeoverPermission,TakeoverPermissionEvidence} from '../takeover-permission.js';

type RestartGeneration={sourceId:string;pid:number;procStart:string;bootId?:string;generationFormat?:ManagedRuntime['generationFormat']};
interface RestartProfile extends RestartGeneration {
  version:1;owner:string;peerId:string;configHome:string;configHomeExplicit?:boolean;configHomeKey?:string;profile:SessionProfile;recycle?:true;
  stopSource?:RestartGeneration;
}
export const codexRestartProfilePath=(home:string,peerId:string)=>path.join(home,'run','codex-restart-'+createHash('sha256').update(peerId).digest('hex')+'.json');

const unreadable=restartProfileUnreadableStatus();
class DamagedRestartProfile extends BridgeError {
  readonly model_message=unreadable.en;
  constructor(readonly recoverable:boolean){
    super('restart_profile_unverified',unreadable.zh);
  }
}

function readRestartProfile(home:string,peerId:string):RestartProfile|undefined{
  try{
    const value=readJson<RestartProfile>(codexRestartProfilePath(home,peerId));
    const source=(item:RestartGeneration)=>typeof item?.sourceId==='string'&&item.sourceId&&
      Number.isSafeInteger(item.pid)&&item.pid>0&&typeof item.procStart==='string'&&item.procStart;
    const profile=value?.profile;
    if(value?.version!==1||value.owner!==managedMarker(home)||value.peerId!==peerId||typeof value.configHome!=='string'||!value.configHome||
      value.configHomeExplicit!==undefined&&typeof value.configHomeExplicit!=='boolean'||
      value.configHomeKey!==undefined&&(typeof value.configHomeKey!=='string'||!path.isAbsolute(value.configHomeKey))||
      !source(value)||value.stopSource!==undefined&&!source(value.stopSource)||typeof profile?.sessionId!=='string'||!profile.sessionId||
      profile.verified!==true||profile.complete!==true||!profile.settings||typeof profile.settings!=='object'||Array.isArray(profile.settings)||
      (!profile.live&&value.recycle!==true))throw new DamagedRestartProfile(value?.version===1&&value.owner===managedMarker(home)&&value.peerId===peerId||!value);
    return value;
  }catch(error){
    if((error as NodeJS.ErrnoException).code==='ENOENT')return;

    if(error instanceof DamagedRestartProfile)throw error;
    throw new DamagedRestartProfile(error instanceof SyntaxError);
  }
}

type RestartSource={runtimeId?:string;pid?:number|null;procStart?:string|null;configHome?:string};
const latestStopSource=(profile:RestartProfile):RestartGeneration=>profile.stopSource??profile;
const sameSource=(saved:RestartGeneration,source:RestartSource)=>saved.sourceId===source.runtimeId&&saved.pid===source.pid&&saved.procStart===source.procStart;
function matchingRestartSource(home:string,peerId:string,sessionId:string,source:RestartSource):{profile:RestartProfile;source:RestartGeneration}|undefined{
  if(!source.runtimeId||!source.pid||!source.procStart)return;
  const previous=readRestartProfile(home,peerId);
  if(previous?.profile.sessionId!==sessionId||source.configHome&&!sameDirectory(previous.configHome,source.configHome))return;
  const known=[previous,...(previous.stopSource?[previous.stopSource]:[])].find(saved=>sameSource(saved,source));
  if(known)return{profile:previous,source:known};
}

export function codexRestartHold(home:string,peerId:string,sessionId:string):'restart_incomplete'|'restart_profile_unverified'|undefined{
  try{return readRestartProfile(home,peerId)?.profile.sessionId===sessionId?'restart_incomplete':undefined;}
  catch{return 'restart_profile_unverified';}
}
export function codexRestartPending(home:string,peerId:string,sessionId:string):boolean{
  return !!codexRestartHold(home,peerId,sessionId);
}
export function codexRestartSourceId(home:string,peerId:string,sessionId:string):string|undefined{
  const previous=readRestartProfile(home,peerId);return previous?.profile.sessionId===sessionId?previous.sourceId:undefined;
}

export function pendingCodexRestartLogin(home:string,peerId:string,sessionId:string):{configHome:string;configHomeExplicit:boolean}|undefined{
  const previous=readRestartProfile(home,peerId);
  if(previous?.profile.sessionId!==sessionId)return;
  requireCodexHome(previous.configHome,previous.configHomeKey);

  if(previous.configHomeExplicit!==undefined||previous.configHomeKey===undefined)
    return{configHome:previous.configHome,configHomeExplicit:previous.configHomeExplicit??true};
}
export function pendingCodexRestartSource(home:string,peerId:string,sessionId:string,source:RestartSource):boolean{
  const match=matchingRestartSource(home,peerId,sessionId,source);return !!match&&sameSource(latestStopSource(match.profile),source);
}


export async function intactCodexRestartSource(home:string,peerId:string,sessionId:string,source:CodexRuntimeRoute,identityMigration=false):Promise<boolean>{
  if(!source.runtimeId||!source.pid||!source.procStart)return false;
  const intact=()=>{
    const runtime=runtimeFor(home,{id:source.runtimeId,endpoint:source.address})?.value;

    const check=runtime?.sessionVerification;
    if(check&&(!identityMigration||check.restartSourceId!==undefined||check.sessionId!==sessionId||check.profile.sessionId!==sessionId))return false;
    return!!runtime&&runtime.owner===managedMarker(home)&&runtime.kind==='owned'&&runtime.state==='ready'&&runtime.peerId===peerId&&runtime.sessionId===sessionId
      &&runtime.pid===source.pid&&runtime.procStart===source.procStart&&!readRestartProfile(home,peerId);
  };
  if(!intact()||await ownedProcessState({pid:source.pid,startedAt:source.procStart})!=='alive')return false;
  return intact();
}


export async function stoppedCodexRestartSource(home:string,peerId:string,sessionId:string,source:{runtimeId?:string;pid?:number|null;procStart?:string|null;configHome?:string}):Promise<boolean>{
  if(!source.runtimeId||!source.pid||!source.procStart)return false;
  const matches=()=>matchingRestartSource(home,peerId,sessionId,source);
  let previous:ReturnType<typeof matchingRestartSource>;try{previous=matches();}catch{return false;}
  if(!previous)return false;
  const boot=currentLinuxBootId(),dead=!!previous.source.bootId&&!!boot&&previous.source.bootId!==boot||await ownedProcessState({pid:source.pid,startedAt:source.procStart,generationFormat:previous.source.generationFormat})==='dead';
  return dead&&!!matches();
}


export async function exitedRestartProfileSource(home:string,peerId:string,sessionId:string):Promise<{runtimeId:string;pid:number;procStart:string;configHome:string}|undefined>{
  const previous=readRestartProfile(home,peerId);if(previous?.profile.sessionId!==sessionId)return;
  const stopped=latestStopSource(previous),source={runtimeId:stopped.sourceId,pid:stopped.pid,procStart:stopped.procStart,configHome:previous.configHome};
  if(await stoppedCodexRestartSource(home,peerId,sessionId,source)&&pendingCodexRestartSource(home,peerId,sessionId,source))return source;
}

export function pendingRestartTakeoverEvidence(home:string,peerId:string,sessionId:string):TakeoverPermissionEvidence|undefined{
  const previous=readRestartProfile(home,peerId);
  if(previous?.profile.sessionId!==sessionId)return;
  const evidence=restartTakeoverEvidence(previous.profile);
  if(!evidence)throw new BridgeError('restart_profile_unverified','无法核验重启档案的权限引用。');
  return evidence;
}


export function prepareRestartProfile(home:string,runtime:ManagedRuntime,profile:SessionProfile,options:{recycle?:true;legacy?:true}={}):()=>void{
  if(options.recycle)planCodexResume(profile.sessionId,profile,profile.settings.cwd??'',{exact:true});
  else requireExactRestartProfile(profile);
  if(runtime.kind!=='owned'&&!(options.legacy&&runtime.kind==='legacy')||!runtime.peerId||!runtime.configHome||!runtime.pid||!runtime.procStart
    ||runtime.sessionId&&runtime.sessionId!==profile.sessionId)
    throw new BridgeError('restart_profile_unverified','无法精确保存原会话的实时权限及运行设置，未自动停止原进程。');
  const value:RestartProfile={version:1,owner:managedMarker(home),peerId:runtime.peerId,configHome:runtime.configHome,configHomeExplicit:runtime.configHomeExplicit,
    configHomeKey:runtime.configHomeKey??directoryKey(runtime.configHome),
    sourceId:runtime.id,pid:runtime.pid,procStart:runtime.procStart,generationFormat:runtime.generationFormat,bootId:runtime.bootId??currentLinuxBootId(),profile,...(options.recycle?{recycle:true as const}:{})};
  return()=>{
    requireCodexHome(value.configHome,value.configHomeKey);
    const previous=readRestartProfile(home,value.peerId);
    let next=value;
    if(previous?.profile.sessionId===profile.sessionId&&!sameSource(previous,{runtimeId:runtime.id,pid:runtime.pid,procStart:runtime.procStart})){

      const latest=runtime.sessionVerification?undefined:runtimeFor(home,{id:runtime.id,endpoint:runtime.endpoint})?.value;
      const verification=runtime.sessionVerification??(latest?.kind===runtime.kind&&latest.owner===runtime.owner&&latest.peerId===runtime.peerId&&
        latest.sessionId===runtime.sessionId&&latest.pid===runtime.pid&&latest.procStart===runtime.procStart&&
        latest.configHome&&sameDirectory(latest.configHome,runtime.configHome!)?latest.sessionVerification:undefined);
      const bound=verification?.sessionId===profile.sessionId&&verification.restartSourceId===previous.sourceId;
      if(!sameCodexLogin(previous,value.configHome,value.configHomeExplicit)||!bound&&!sameSource(latestStopSource(previous),{runtimeId:runtime.id,pid:runtime.pid,procStart:runtime.procStart}))
        throw new BridgeError('restart_profile_unverified','原会话上一次自动重启的配置尚未核验，未自动停止当前进程。');
      assertRestartProfileCurrent(bound?verification!.profile:previous.profile,profile,{exact:true});

      next={...previous,stopSource:{sourceId:runtime.id,pid:runtime.pid!,procStart:runtime.procStart!,generationFormat:runtime.generationFormat,bootId:value.bootId}};
    }
    const filename=codexRestartProfilePath(home,value.peerId);stateDirectory(path.dirname(filename),0o700);atomicJson(filename,next);
  };
}

export async function pendingRestartVerification(home:string,peerId:string,sessionId:string,configHome:string,accepted?:AcceptedTakeoverPermission,options:SessionProfileReadOptions&{configHomeExplicit?:boolean;source?:RestartSource;readCurrent?:()=>Promise<SessionProfile|undefined>;exact?:true}={}):Promise<ManagedRuntime['sessionVerification']>{
  const previous=readRestartProfile(home,peerId);
  if(!previous||previous.profile.sessionId!==sessionId)return;
  if(!sameCodexLogin(previous,configHome,options.configHomeExplicit))
    throw new BridgeError('original_home_changed','自动重启时需要沿用原 Codex 配置目录及 CODEX_HOME 设置方式，未切换登录。');
  const boot=currentLinuxBootId();
  const stopped=latestStopSource(previous),surviving=options.source&&sameSource(stopped,options.source);
  if(!surviving&&(!stopped.bootId||!boot||stopped.bootId===boot)&&await ownedProcessState({pid:stopped.pid,startedAt:stopped.procStart,generationFormat:stopped.generationFormat})!=='dead')
    throw new BridgeError('runtime_launch_unconfirmed','自动重启的原 Codex 进程尚未核验退出，未启动替代进程。');
  const profile=await acceptedTakeoverProfile(previous.profile,accepted);
  const current=await verifyRestartProfileCurrent(profile,{...options,allowCompressed:!surviving,exact:options.exact??previous.recycle,current:await options.readCurrent?.()});
  return{sessionId,profile:current,restartSourceId:previous.sourceId};
}


export function completeRestartProfile(home:string,runtime:ManagedRuntime):void{
  const verification=runtime.sessionVerification;
  if(!runtime.peerId||!runtime.configHome||!verification?.restartSourceId)return;
  const filename=codexRestartProfilePath(home,runtime.peerId);
  let previous:RestartProfile|undefined;
  try{previous=readRestartProfile(home,runtime.peerId);}
  catch(error){

    if(!(error instanceof DamagedRestartProfile&&error.recoverable)||runtime.kind!=='owned'||runtime.owner!==managedMarker(home)
      ||runtime.id===verification.restartSourceId||runtime.sessionId!==verification.sessionId||verification.profile.sessionId!==verification.sessionId
      ||!verification.profile.complete||!verification.profile.verified||!lstatSync(filename).isFile())throw error;
    renameSync(filename,filename+'.damaged-'+randomUUID());
    return;
  }
  if(!previous||previous.sourceId!==verification.restartSourceId||previous.profile.sessionId!==verification.sessionId
    ||previous.sourceId===runtime.id||latestStopSource(previous).sourceId===runtime.id||!sameCodexLogin(previous,runtime.configHome,runtime.configHomeExplicit))return;
  unlinkSync(filename);
}
