import path from 'node:path';
import type {Executable} from '../../process/host-command.js';
import {BridgeError} from '../../shared/errors.js';
import {directoryAvailable,directoryKey,sameDirectory} from '../../shared/files.js';
import {launchEnvironmentProfile,sameHostImage,type HostLaunch} from '../host-launch.js';
import {launchProfileSource,sameLaunchProfileSource,sameLiteralPath,type LaunchProfileAffinity,type LaunchProfileSource} from '../launch-profiles.js';

export interface ClaudeLaunchAffinity extends LaunchProfileAffinity {configHome?:string}
export interface ClaudeWorkerSelection {
  workerExecutable:string;

  workerProfile:{id:string;source?:LaunchProfileSource}|null;
}


export function claudeLaunchExecutable({command,prefix}:Executable):string{
  const entry=prefix[prefix[0]==='--'?1:0];
  if((command===process.execPath||/^node(?:js)?(?:\.exe)?$/i.test(path.basename(command)))&&
    entry&&path.isAbsolute(entry)&&/\.[cm]?js$/i.test(entry))return entry;
  return command;
}

export function claudeLaunchAffinity(launch:HostLaunch){
  const profile=launchEnvironmentProfile(launch);
  return{configHome:launch.configHome,configHomeExplicit:launch.configHomeExplicit,executable:claudeLaunchExecutable(launch.executable),
    profileId:profile?.id,profileSource:launchProfileSource(profile)};
}


export function matchesClaudeLaunchAffinity(original:ClaudeLaunchAffinity|undefined,proof:ClaudeLaunchAffinity,worker?:Partial<ClaudeWorkerSelection>):boolean{
  if(!original?.configHome||!proof.configHome||!sameDirectory(original.configHome,proof.configHome)||
    original.configHomeExplicit!==undefined&&(original.configHomeExplicit!==proof.configHomeExplicit||!sameLiteralPath(original.configHome,proof.configHome)))return false;
  const profile=worker?.workerProfile;
  if(profile!==undefined){
    if(!worker?.workerExecutable||profile?.id!==proof.profileId||
      (profile?.source||proof.profileSource)&&!sameLaunchProfileSource(profile?.source,proof.profileSource))return false;
  }else if(original.profileId&&original.profileId!==proof.profileId)return false;
  if(worker?.workerExecutable!==undefined)return !!worker.workerExecutable&&proof.executable===worker.workerExecutable;
  return !original.executable||!!proof.executable&&sameHostImage(original.executable,proof.executable,'claude');
}


export function requireClaudeLogin(saved:ClaudeLaunchAffinity,actual:Pick<ClaudeLaunchAffinity,'configHome'|'configHomeExplicit'>):void{
  if(saved.configHomeKey&&(!actual.configHome||actual.configHome!==saved.configHome||
    saved.configHomeExplicit!==undefined&&actual.configHomeExplicit!==saved.configHomeExplicit||
    !directoryAvailable(actual.configHome)||directoryKey(actual.configHome)!==saved.configHomeKey))
    throw new BridgeError('original_home_changed','Claude 的配置目录或登录方式已改变。原任务已保留，请恢复原会话的登录设置。');
}


export function claudeRestoreAffinity(...sources:(ClaudeLaunchAffinity|undefined)[]):ClaudeLaunchAffinity{
  const original:ClaudeLaunchAffinity={};
  for(const source of sources){
    if(!source)continue;
    if(original.configHome&&source.configHome&&!sameLiteralPath(original.configHome,source.configHome)){
      if(!sameDirectory(original.configHome,source.configHome))throw new BridgeError('original_home_changed','Claude 启动记录所在目录与原会话不同，已保留原会话。');
      continue;
    }
    original.configHome??=source.configHome;
    if(original.configHomeExplicit!==undefined&&source.configHomeExplicit!==undefined&&original.configHomeExplicit!==source.configHomeExplicit)continue;
    original.configHomeExplicit??=source.configHomeExplicit;
    if(original.executable||original.profileId||original.profileSource)continue;
    const {executable,profileId,profileSource}=source;
    Object.assign(original,{executable,profileId,profileSource});
  }
  for(const source of sources)if(source?.configHomeKey){
    requireClaudeLogin(source,original);
    original.configHomeKey=source.configHomeKey;
  }
  return original;
}
