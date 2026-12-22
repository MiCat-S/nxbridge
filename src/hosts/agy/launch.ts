import {createHash} from 'node:crypto';
import type {BridgeConfig,Peer} from '../../types.js';
import {assertLaunchArgs} from '../../config/launch-options.js';
import {configuredEntry} from '../launch-entry-error.js';
import {LaunchEntryError,type LaunchEntryIssue} from '../../shared/launch-entry.js';
import {BridgeError} from '../../shared/errors.js';
import {executeContainedCommand} from '../../process/contained-command.js';
import {environmentPath,neutralEnvironment,neutralEnvironmentAsync} from '../../process/environment.js';
import {commandDiagnostics} from '../../shared/diagnostic-redaction.js';
import {launchEnvironment,launchOptionsKey} from '../launch-env.js';
import type {AgyWindow} from './contracts.js';
import {matchesExecutableImage,prependWindowsSystem32} from './hook-bundle.js';
import {installedAgy,nativeAgyEntries,nativeAgyImage,preferredAgyImage} from './native-installation.js';
import {agyCommandKey} from './runtime-record.js';

export interface AgyLaunch {
  executable:string;
  prefix:readonly string[];
  args:readonly string[];
  launchKey:string;
  customLaunch:boolean;
  expectedNativeImage?:string;
  matchesLegacyKey?:(saved:string)=>boolean;
}
type AgyEntrySource='command'|'binary'|'path';


function discoveryEnvironment(config:BridgeConfig,base:NodeJS.ProcessEnv):NodeJS.ProcessEnv{
  if(process.platform==='win32'){
    const persistent=environmentPath(neutralEnvironment().env),local=environmentPath(base);
    if(persistent&&local!==persistent)base={...base,PATH:[local,persistent].filter(Boolean).join(';')};
  }
  return launchEnvironment('agy',config,base);
}


export function selectAgy(config:BridgeConfig,env:NodeJS.ProcessEnv,home?:string,preferred?:string):AgyLaunch{
  const args=config.agyArgs??[];
  assertLaunchArgs('agy',args);
  const command=config.agyCommand&&configuredEntry('agy',config,home,env,'command');
  const direct=command&&nativeAgyImage(command.command);
  const binary=!direct&&config.agyBinary?configuredEntry('agy',config,home,env,'binary'):undefined;
  const expectedNativeImage=direct??(binary?nativeAgyImage(binary.command):
    installedAgy(env,preferred??(home?preferredAgyImage(home,env):undefined)));
  const entry=command??binary;
  const executable=entry?.command??expectedNativeImage;
  if(!executable)throw new BridgeError('agy_unavailable','找不到 Gemini（agy）程序。装在非默认位置的话，请运行 nxbridge config set hosts.agy.binary <agy 的完整路径>。');

  const customLaunch=!!command||!!binary?.prefix.length;
  const selected={executable,prefix:entry?.prefix??[],args,customLaunch,expectedNativeImage};
  const options=launchOptionsKey('agy',config);
  const launchKey=agyCommandKey(selected,options);
  if(options||args.length||!expectedNativeImage)return{...selected,launchKey};

  const matchesLegacyKey=(saved:string)=>{
    if(agyCommandKey({executable,prefix:selected.prefix})===saved)return true;
    if(!entry)for(const {file,image} of nativeAgyEntries(env))
      if(image===expectedNativeImage&&agyCommandKey({executable:file,prefix:selected.prefix})===saved)return true;
    return false;
  };
  return Object.defineProperty({...selected,launchKey},'matchesLegacyKey',{value:matchesLegacyKey});
}

export function sameAgyLaunch(saved:string|undefined,launch:AgyLaunch|undefined):boolean{
  return !!saved&&!!launch&&(saved===launch.launchKey||!!launch.matchesLegacyKey?.(saved));
}

export function agyLaunch(config:BridgeConfig,home?:string,preferred?:string):AgyLaunch{
  return selectAgy(config,launchEnvironment('agy',config,neutralEnvironment().env),home,preferred);
}


export function agyWindowLaunch(config:BridgeConfig,window:Pick<AgyWindow,'nativeImage'>,base:NodeJS.ProcessEnv){
  const env=discoveryEnvironment(config,base);
  const launch=selectAgy(config,env,undefined,typeof window.nativeImage==='string'?window.nativeImage:undefined);
  if(window.nativeImage&&launch.expectedNativeImage!==window.nativeImage)
    throw new BridgeError('session_changed','这个终端找不到后台用的 Gemini 程序。请把 '+String(window.nativeImage).replace(/[\\/][^\\/]*$/,'')+' 加入这个终端的 PATH 后重试。');
  return {...launch,env};
}

export function agyLaunchFingerprint(config:BridgeConfig,peer:Pick<Peer,'model'|'effort'>):string{

  const key=launchOptionsKey('agy',config);
  return createHash('sha256').update(JSON.stringify([config.agyCommand,config.agyBinary,peer.model,peer.effort,...(key?[key]:[])])).digest('hex');
}

export type AgyHostDiagnostic=
  | {state:'disabled'}
  | {state:'not_installed';reason?:'configured_entry_missing';source?:AgyEntrySource;executable?:string}
  | {state:'available';version:string;executable:string}
  | {state:'unverified';reason:'configured_entry_invalid';entry:LaunchEntryIssue}
  | {state:'unverified';reason:'custom_command'|'version_failed'|'roster_unavailable';executable?:string};


export async function inspectAgyHost(config:BridgeConfig,home:string,cwd:string,
  execute:typeof executeContainedCommand=executeContainedCommand,purpose:'host'|'plugin'='host',timeout=5000):Promise<AgyHostDiagnostic>{
  let launch:AgyLaunch,env:NodeJS.ProcessEnv;
  try{
    env=discoveryEnvironment(config,process.env);
    launch=selectAgy(config,env,home);
  }catch(error){
    if(error instanceof LaunchEntryError&&(error.entry.reason||error.entry.configError))
      return{state:'unverified',reason:'configured_entry_invalid',entry:error.entry};
    if(error instanceof LaunchEntryError)return{state:'not_installed',source:error.entry.key==='hosts.agy.command'?'command':'binary',
      reason:'configured_entry_missing',executable:error.entry.value};
    if(error instanceof BridgeError&&error.code==='agy_unavailable')return{state:'not_installed',source:'path'};
    return {state:'unverified',reason:'version_failed'};
  }
  const executable=launch.expectedNativeImage;
  try{
    if(!executable||purpose==='host'&&(launch.prefix.length||!matchesExecutableImage(launch.executable,executable)))
      return {state:'unverified',reason:'custom_command',executable:launch.executable};
    const {stdout,stderr}=await execute(executable,['--version'],{
      role:'version',cwd,home,env:prependWindowsSystem32(env),timeout,maxBuffer:16*1024,
    });
    const diagnostics=commandDiagnostics([...launch.prefix,...launch.args],env,Object.keys(config.agyEnv??{}));
    const version=diagnostics.text((stdout.trim()||stderr.trim()).split(/\r?\n/,1)[0]??'').slice(0,160);
    if(version)return {state:'available',version,executable};
  }catch{                               }
  return {state:'unverified',reason:'version_failed',executable};
}

export async function readAgyUsage(config:BridgeConfig,home:string,cwd:string,image?:string,
  execute:typeof executeContainedCommand=executeContainedCommand):Promise<unknown>{
  const launch=agyLaunch(config,home,image);
  if(launch.customLaunch||!launch.expectedNativeImage||image&&launch.expectedNativeImage!==image)return;
  const base=(await neutralEnvironmentAsync({NXBRIDGE_HOME:home},true)).env;
  const env=launchEnvironment('agy',config,base);
  if(Object.entries(env).some(([key,value])=>value&&
    /^(?:GEMINI_API_KEY|GOOGLE_API_KEY|AGY_ADC_AUTH|GOOGLE_GENAI_USE_VERTEXAI|GOOGLE_CLOUD_PROJECT|GOOGLE_CLOUD_LOCATION|GOOGLE_APPLICATION_CREDENTIALS|(?:GEMINI|GOOGLE|AGY).*BASE_URL)$/i.test(key)))return;
  const {stdout}=await execute(launch.expectedNativeImage,['usage','--json'],{
    role:'agy-usage',cwd,home,env:prependWindowsSystem32(env),timeout:15000,maxBuffer:256*1024});
  return JSON.parse(stdout);
}
