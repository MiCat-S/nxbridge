import {createHash} from 'node:crypto';
import {environmentValue} from '../../process/environment.js';
import {directoryKey,sameDirectory} from '../../shared/files.js';
import {BridgeError} from '../../shared/errors.js';
import type {BridgeConfig} from '../../types.js';
import {selectHostLaunch,type HostLaunch} from '../host-launch.js';
import {sameLiteralPath,type LaunchProfileAffinity} from '../launch-profiles.js';
import type {ManagedRuntime} from '../managed-runtimes.js';


export function codexLaunchCommandKey(launch:Pick<HostLaunch,'executable'|'sessionArgs'|'envKeys'> & Partial<Pick<HostLaunch,'env'>>):string{
  const args=launch.sessionArgs??[];
  const env=[...(launch.envKeys??[])].sort().map(key=>[key,environmentValue(launch.env??{},key)]);
  const command=args.length||env.length?[launch.executable,args,env]:launch.executable;
  return createHash('sha256').update(JSON.stringify(command)).digest('hex');
}


export function sameCodexLogin(original:{configHome:string;configHomeExplicit?:boolean;configHomeKey?:string},home:string,explicit?:boolean):boolean{
  const key=directoryKey(home);
  return (original.configHomeKey===undefined||original.configHomeKey===key)&&
    (original.configHome===home||directoryKey(original.configHome)===key)&&(original.configHomeExplicit===undefined||
    original.configHomeExplicit===explicit&&sameLiteralPath(original.configHome,home));
}


export function requireCodexHome(home:string,key?:string):void{
  if(key!==undefined&&directoryKey(home)!==key)
    throw new BridgeError('original_home_changed','原 Codex 配置目录的链接指向已改变，请恢复原目录后重试。');
}


export function codexControlLaunch(home:string,config:BridgeConfig,source:LaunchProfileAffinity&Pick<ManagedRuntime,'configHome'|'sessionId'>,cwd?:string):HostLaunch{
  const {configHome,configHomeExplicit,sessionId,executable,profileId,profileSource}=source;
  if(configHome)requireCodexHome(configHome,source.configHomeKey);
  return selectHostLaunch('codex',configHome?{...config,codexHome:undefined}:config,
    {home,cwd,configHome,configHomeExplicit,sessionId,executable,profileId,profileSource});
}


export function codexObservedHome(original:string|undefined,observed:string):string{
  return original&&sameDirectory(original,observed)?original:observed;
}
