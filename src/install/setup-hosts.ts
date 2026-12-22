import path from 'node:path';
import {existsSync,lstatSync} from 'node:fs';
import {BridgeError,describeError} from '../shared/errors.js';
import {HOST_METADATA,MARKETPLACE_HOSTS,type PluginHost as Host} from '../shared/host-metadata.js';
import {type BridgeConfig} from '../types.js';
import {selectFromProfiles,type HostLaunch} from '../hosts/host-launch.js';
import {launchProfiles} from '../hosts/launch-profiles.js';
import {launchEnvironment} from '../hosts/launch-env.js';
import {agyPluginDirectoryAbsent,readAgyPlugin} from '../hosts/agy/plugin.js';
import type {AgyPluginControl} from './agy-plugin.js';
import {resolveCli,runCli} from '../process/host-command.js';
import {neutralEnvironment} from '../process/environment.js';
import type {SetupServices} from './setup.js';
import {readJson,sameDirectory} from '../shared/files.js';
import {managedMarker,matchesManagedMarker} from './installation.js';
import {fileHashes,pluginFileHashes,type InstallReceipt} from './runtime-install.js';

export type MarketHomes=Partial<Record<Host,string>>;
export const subsetEntry='runtime-setup-hosts.mjs';


export async function collectHostProbes<T>(probes:Promise<T>[]){
  return (await Promise.allSettled(probes)).map(result=>{
    if(result.status==='rejected')throw result.reason;
    return result.value;
  });
}

function marketplaceLaunch(home:string,host:Host,config:BridgeConfig,automatic:boolean):HostLaunch{
  const profiles=launchProfiles(home,host);
  try{return selectFromProfiles(profiles,config,{});}
  catch(error){
    if(!automatic||!(error instanceof BridgeError)||error.code!=='launch_profile_missing')throw error;


    const retained=config[HOST_METADATA[host].homeKey],picked=retained?undefined:profiles.choose(process.cwd());
    const directory=retained??picked?.configHome??picked?.profile?.configHome;
    const present=(file:string)=>lstatSync(file,{throwIfNoEntry:false})!==undefined;
    if(!directory||present(directory)||profiles.state.profiles.some(profile=>
      profile.host===host&&!profile.kind&&!profile.owned&&present(profiles.image(profile.exe))))throw error;

    resolveCli(host,undefined,launchEnvironment(host,config,neutralEnvironment().env));
    throw error;
  }
}


export async function probeMarketplaces(home:string,config:BridgeConfig,services:Pick<SetupServices,'run'|'codexDirectory'|'claudeDirectory'>,
  input:Partial<SetupServices>,controlHome?:string,resuming?:MarketHomes,requested:BridgeConfig=config){
  const launches:Partial<Record<Host,HostLaunch>>={};
  const targets=resuming?MARKETPLACE_HOSTS.filter(host=>resuming[host]):MARKETPLACE_HOSTS;
  const failed=(host:Host,error:unknown)=>{
    const metadata=HOST_METADATA[host],code=error instanceof BridgeError?error.code:'launch_probe_unavailable';
    const name=config[metadata.commandKey]?.[0]??config[metadata.binaryKey]??host;
    const cause=code==='launch_command_invalid'?'设置的启动命令格式无效':['launch_command_missing','cli_missing'].includes(code)?`找不到程序 ${name}`:code==='launch_profile_missing'?'程序或配置目录已不存在':describeError(error);
    const remedy=resuming?`这次没有改动任何文件，上次没装完的安装保持原样。在 ${path.join(home,'config.toml')} 里加上下面两行，再运行同样的命令接着安装：\n[hosts.${host}]\nbinary = "<程序完整路径>"`:`还没有写入任何文件。用 --${host}-command <程序完整路径> 指定程序后，重新运行 setup。`;
    return new BridgeError(code,`setup 需要运行 ${host} 来登记插件，但${cause}。${remedy}`);
  };
  const automatic=(host:Host)=>!resuming&&!requested[HOST_METADATA[host].homeKey]&&!config[HOST_METADATA[host].commandKey]&&!config[HOST_METADATA[host].binaryKey];
  const absent=(host:Host,error:unknown)=>automatic(host)&&error instanceof BridgeError&&error.code==='cli_missing';

  if(!input.run){
    for(const host of targets){
      let launch:HostLaunch;
      try{launch=marketplaceLaunch(home,host,config,automatic(host));}
      catch(error){if(absent(host,error))continue;throw failed(host,error);}
      launches[host]=launch;
      const key=`${host}Directory` as const;
      if(!input[key])services[key]=launch.configHome;
    }
    services.run=(host,args)=>runCli(host,args,{config,home:controlHome??home,timeout:30000,launch:launches[host]});
  }
  const seen=await collectHostProbes(targets.filter(host=>input.run||launches[host]).map(async host=>{
    try{
      return{host,version:(await services.run(host,['--version'])).trim()};
    }catch(error){
      if(input.run&&absent(host,error))return;
      throw failed(host,error);
    }
  }));
  const versions=seen.filter(row=>row!==undefined);
  return{launches,versions,hosts:versions.map(row=>row.host)};
}


export async function onlyGemini(control:AgyPluginControl|undefined){
  if(!control)return insufficientHosts([],'unavailable');
  try{
    const record=await readAgyPlugin(control.run);
    return insufficientHosts([],record?.enabled===false?'plugin_disabled':'available');
  }catch{
    return insufficientHosts([],agyPluginDirectoryAbsent(control.directory)?'available':'unverified');
  }
}

export function insufficientHosts(markets:Host[],gemini:'available'|'disabled'|'plugin_disabled'|'unverified'|'unavailable'){
  const names=markets.map(host=>HOST_METADATA[host].label).join('、');
  const found=[names,gemini==='available'?'Gemini（agy）':''].filter(Boolean).join('、')||'无';
  const missing=MARKETPLACE_HOSTS.filter(host=>!markets.includes(host)).map(host=>HOST_METADATA[host].label);
  const issue={available:'',disabled:'配置已关闭',plugin_disabled:'插件已停用',unverified:'插件状态未能核实',unavailable:'未找到或无法核实版本'}[gemini];
  const unavailable=[...missing,...(issue?['Gemini（agy，'+issue+'）']:[])].join('、');
  const available=found==='无'?'暂未检测到可用宿主':`已检测到 ${found}`;
  const zh=`安装 nxbridge 至少需要两种宿主。${available}。当前不可用的宿主有${unavailable}。请安装或重新启用所需宿主，登录后再运行 nxbridge setup。`;
  return Object.assign(new BridgeError('setup_hosts_required',zh),{status_text:{zh}});
}


export function installationReceipt(home:string,buildId:string,root:string,hosts:Host[],
  caches:{host:Host;directory:string}[],notes:string[]):InstallReceipt{
  const held=MARKETPLACE_HOSTS.filter(host=>!hosts.includes(host));
  const ignored=held.flatMap(host=>host==='codex'?['plugins/codex','.nxbridge-payload/codex','.agents/plugins']:['plugins/claude','.claude-plugin']);
  const files=fileHashes(root,ignored);
  const roots:InstallReceipt['roots']=[{directory:root,files}];
  let prior:InstallReceipt['roots']=[];
  if(held.length){
    const file=path.join(home,'install-manifest.json');
    if(existsSync(file))try{
      const receipt=readJson<InstallReceipt>(file);
      if(matchesManagedMarker(receipt.owner,home)&&Array.isArray(receipt.roots))prior=receipt.roots;
    }catch{                          }
    const market=prior.find(row=>typeof row?.directory==='string'&&sameDirectory(row.directory,root));
    for(const [file,hash] of Object.entries(market?.files??{})){
      if(ignored.some(dir=>file.startsWith(dir+'/')))files[file]=hash;
    }
  }
  for(const cache of caches){
    if(hosts.includes(cache.host)){
      roots.push({directory:cache.directory,files:pluginFileHashes(cache.directory,cache.host)});
      continue;
    }
    const last=prior.find(row=>typeof row?.directory==='string'&&sameDirectory(row.directory,cache.directory));
    if(last)roots.push({directory:cache.directory,files:last.files});
    else notes.push(`缺少 ${HOST_METADATA[cache.host].label} 缓存的原安装清单，未重新登记其中的文件。恢复程序后请重新运行 nxbridge setup。`);
  }
  return{owner:managedMarker(home),buildId,roots};
}
