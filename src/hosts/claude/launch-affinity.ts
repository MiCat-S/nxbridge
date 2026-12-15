import path from 'node:path';
import type {Executable} from '../../process/host-command.js';
import {BridgeError} from '../../shared/errors.js';
import {sameDirectory} from '../../shared/files.js';
import {launchEnvironmentProfile,type HostLaunch} from '../host-launch.js';
import {launchProfileSource,sameLiteralPath,type LaunchProfileAffinity} from '../launch-profiles.js';

export interface ClaudeLaunchAffinity extends LaunchProfileAffinity {configHome?:string}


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
  return original;
}
