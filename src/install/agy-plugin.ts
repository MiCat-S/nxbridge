import {mkdtempSync,rmSync} from 'node:fs';
import path from 'node:path';
import type {BridgeConfig} from '../types.js';
import {inspectAgyHost} from '../hosts/agy/launch.js';
import {executeContainedCommand} from '../process/contained-command.js';
import {launchEnvironment} from '../hosts/launch-env.js';
import {agyPluginCommand,agyPluginDirectory,readAgyPlugin,type AgyPluginRun} from '../hosts/agy/plugin.js';
import {BridgeError} from '../shared/errors.js';
import {remainingTime} from '../shared/time-budget.js';
import {windowsDirectoryBusy} from '../process/windows/windows-hook-identity.js';
import {inspectAgyDirectory,inspectAgyListing,removeAgyDirectory,stageAgyPlugin} from './agy-plugin-files.js';
import type {AgyPluginTicket} from './agy-plugin-ticket.js';

type Probe=(paths:readonly string[])=>Promise<boolean>;
export interface AgyPluginControl {run:AgyPluginRun;directory:string;version:string;previouslyInstalled?:boolean;busy?:Probe;forInstall?:()=>AgyPluginControl}

export function configuredAgyDirectory(config:BridgeConfig){
  return agyPluginDirectory(launchEnvironment('agy',config,process.env));
}

export async function nativeAgyPlugin(config:BridgeConfig,controlHome:string,deadline?:number,home=controlHome):Promise<AgyPluginControl|undefined>{

  const cwd=process.cwd(),host=await inspectAgyHost(config,home,cwd,
    (file,args,options)=>executeContainedCommand(file,args,{...options,home:controlHome}),'plugin',remainingTime(deadline,5000));
  if(host.state!=='available')return;
  const env=launchEnvironment('agy',config,process.env),directory=agyPluginDirectory(env);

  const control=(owner:string):AgyPluginControl=>({
    run:agyPluginCommand(host.executable,owner,cwd,env,undefined,remainingTime(deadline,5000)),
    directory,version:host.version,busy:nativeProbe(owner,directory),
  });
  return controlHome===home?control(home):{...control(controlHome),forInstall:()=>control(home)};
}

function nativeProbe(home:string,directory:string):Probe|undefined{
  if(process.platform==='win32')return paths=>windowsDirectoryBusy(home,directory,paths);
}

interface PluginFailure {
  code?:number|string;nativeCode?:number;syscall?:string;stderr?:string;message?:string;killed?:boolean;signal?:string;
  ownershipError?:unknown;
}
const denied=(directory:string)=>new BridgeError('agy_plugin_access_denied','没有权限改动 '+directory+'。');

function sharingConflict(failure:PluginFailure,text:string){
  return failure.nativeCode===32||failure.nativeCode===33||failure.code==='EBUSY'||
    /\b(?:EBUSY|ERROR_(?:SHARING|LOCK)_VIOLATION|(?:sharing|lock) violation|Win(?:32 )?Error (?:32|33))\b/i.test(text)||
    /\b(?:device or resource busy|being used by another process|another process has locked)\b/i.test(text)||
    /另一个程序(?:正在使用此文件|已锁定文件的一部分)/.test(text);
}


export async function agyDirectoryBusy(home:string,directory:string,probe=nativeProbe(home,directory)){
  const {files,folders}=inspectAgyDirectory(directory,home);
  if(!probe)return false;
  try{return await probe([...folders,...files]);}catch(error){
    const failure=(error??{}) as PluginFailure;
    if(failure.code==='agy_plugin_access_denied')throw denied(directory);

    if(!(error instanceof BridgeError)&&!failure.syscall?.startsWith('spawn ')&&
      !failure.killed&&!failure.signal&&failure.code!=='ETIMEDOUT'&&sharingConflict(failure,failure.message??''))return true;
    throw new BridgeError('agy_plugin_probe_failed','未能核实 Gemini 插件目录能否移动，本次没有改动插件。');
  }
}

async function inventory({run,directory}:AgyPluginControl,home:string,allowEmpty=true){
  const record=await readAgyPlugin(run);
  const {kind}=inspectAgyDirectory(directory,home,record,allowEmpty);
  return {record,unlisted:!record&&kind==='owned'};
}

export async function preflightAgyPlugin(control:AgyPluginControl,home:string,source:string){
  const {record:existing,unlisted}=await inventory(control,home);
  try{
    await control.run(['validate','--strict','--json',path.join(source,'plugins','agy')]);
  }catch{

    throw Object.assign(new BridgeError('agy_plugin_invalid','Gemini 的 nxbridge 插件没有通过 agy plugin validate --strict 校验。'),{enabled:existing?.enabled});
  }
  return{version:control.version,validated:true,installed:!!existing,enabled:existing?.enabled,unlisted};
}


function refusedWrite(failure:PluginFailure){
  if(failure.killed||failure.signal||failure.code==='ETIMEDOUT')return;
  const message=failure.syscall==='rename'?failure.message??'':typeof failure.code==='number'&&failure.code!==0?
    /moving the installed plugin\b[^\r\n]*/i.exec(failure.stderr??'')?.[0]:undefined;
  if(message===undefined)return;
  if(sharingConflict(failure,message))return 'busy';
  if(failure.code==='EACCES'||failure.code==='EPERM'||
    /\b(?:EACCES|EPERM|permission denied|operation not permitted|access (?:is )?denied)\b|拒绝访问|操作不被允许/i.test(message))return 'denied';
}

export async function installAgyPlugin(control:AgyPluginControl,home:string,runtime:string,ticket?:AgyPluginTicket){
  const {directory}=control,staging=mkdtempSync(path.join(home,'agy-plugin-'));
  let before:Awaited<ReturnType<typeof readAgyPlugin>>;
  const pending=(reason:'removed'|'checkPlugin'|'busy'|'retry'|'denied')=>({host:'agy',mode:'deferred' as const,
    reason,paths:[directory],contentChanged:false,enabled:before?.enabled});
  const checkBusy=async()=>{
    if(!control.busy)return;
    try{
      if(await agyDirectoryBusy(home,directory,control.busy)){ticket?.defer('busy');return pending('busy');}
    }catch(error){
      if(!ticket||!(error instanceof BridgeError)||error.code!=='agy_plugin_probe_failed')throw error;
      ticket.defer('retry','probe');return pending('retry');
    }
  };
  try{
    const current=stageAgyPlugin(staging,home,runtime);
    const observe=async()=>{
      const {record,unlisted}=await inventory(control,home);
      before=record;
      const blocked=ticket?.observe(record?.enabled,unlisted);
      if(blocked)return pending(blocked);
      if(ticket?.repairing&&record&&inspectAgyListing(home,directory,record)!=='incomplete'){
        ticket.complete(record.enabled);
        return {host:'agy',mode:'unchanged',enabled:record.enabled,paths:[directory],contentChanged:false} as const;
      }
    };
    const blocked=await observe();
    if(blocked)return blocked;
    const contentChanged=!before||!current(directory);
    if(contentChanged){
      if(control.busy||ticket?.repairing){
        const refusal=await checkBusy();
        if(refusal)return refusal;
        const changed=await observe();
        if(changed)return changed;
      }

      ticket?.mark();
      let invoked=false;
      try{
        if(!before){
          const refusal=await checkBusy();
          if(refusal)return refusal;
          const {record:listed,unlisted}=await inventory(control,home);

          if(unlisted&&!ticket?.repairing)return pending('busy');
          if(listed){

            before=listed;ticket?.observe(listed.enabled);
            return pending('busy');
          }
        }
        const guard=()=>{
          try{
            ticket?.check();
            if(ticket?.repairing&&before){
              if(inspectAgyListing(home,directory,before)!=='incomplete')throw new BridgeError('setup_changed','补装前 Gemini 插件已经改变。');
            }else if(inspectAgyDirectory(directory,home,before).kind==='owned'&&!before&&!ticket?.repairing){
              throw new BridgeError('setup_changed','安装前 Gemini 插件目录已经改变。');
            }
          }
          catch(error){invoked=false;throw error;}
        };
        guard();
        invoked=true;
        try{await control.run(['install',staging],guard);}
        catch(error){
          const failure=(error??{}) as PluginFailure;

          if(!invoked)throw failure.ownershipError instanceof BridgeError?failure.ownershipError:error;
          const refusal=refusedWrite(failure);
          if(refusal==='busy'||refusal==='denied'&&!ticket){invoked=false;return pending(refusal);}
          const rejected=failure.syscall?.startsWith('spawn ')&&['ENOENT','ENOEXEC','EACCES','EPERM'].includes(String(failure.code));
          const timeout=failure.code==='ETIMEDOUT';
          const failed=!failure.signal&&!failure.killed&&(typeof failure.code==='number'&&failure.code!==0||failure.syscall==='rename');

          if(ticket&&(rejected||timeout||failed)){
            const {kind}=inspectAgyDirectory(directory,home);
            if(rejected||!before&&(kind==='empty'||kind==='absent')||
              (before||ticket.repairing)&&kind==='owned'&&!current(directory)){
              ticket.defer('retry',timeout?'timeout':'cli');return pending('retry');
            }
          }
          throw error;
        }

        if(ticket){
          const {kind}=inspectAgyDirectory(directory,home);
          if(!current(directory)){
            if((before||ticket.repairing)&&kind==='owned'){ticket.defer('retry','incomplete');return pending('retry');}
            throw new BridgeError('agy_plugin_unverified','Gemini 未能确认插件文件已写入，安装记录已保留。');
          }
          ticket.acknowledged();
        }
      }finally{if(!invoked)ticket?.unwritten();}
    }
    let {record:installed}=await inventory(control,home);
    if(!installed||!current(directory))throw new BridgeError('agy_plugin_unverified','Gemini 未能确认插件已更新，安装记录已保留。');

    if(contentChanged&&before?.enabled===false&&installed.enabled){
      const guard=()=>{ticket?.check();inspectAgyDirectory(directory,home,installed);};
      guard();
      await control.run(['disable','nxbridge'],guard);
      ({record:installed}=await inventory(control,home));
      if(installed?.enabled!==false||!current(directory))
        throw new BridgeError('agy_plugin_unverified','未能确认 Gemini 插件仍处于停用状态。');
    }
    ticket?.complete(installed.enabled);
    return{host:'agy',mode:contentChanged?before?'official-update':'install':'unchanged',
      enabled:installed.enabled,paths:[directory],contentChanged} as const;
  }catch(error){
    if(!ticket||!(error instanceof BridgeError)||error.code!=='agy_plugin_access_denied')throw error;
    ticket.defer('denied');return pending('denied');
  }finally{rmSync(staging,{recursive:true,force:true,maxRetries:3});}
}

interface RegisteredAgyPlugin {directory:string;configured:string;busy?:Probe}
export async function uninstallAgyPlugin(control:AgyPluginControl|undefined,home:string,registered?:RegisteredAgyPlugin){
  const directory=control?.directory??registered?.configured;
  if(!directory||registered&&(path.relative(registered.directory,directory)!==''||
    path.relative(registered.configured,directory)!==''))
    throw new BridgeError('launch_home_changed','Gemini 插件目录与原安装记录不同，未操作其他用户目录。');
  const allowEmpty=!!(registered||control?.previouslyInstalled);
  const probe=control?control.busy:registered?.busy??nativeProbe(home,directory);
  if(probe&&await agyDirectoryBusy(home,directory,probe))
    throw new BridgeError('agy_plugin_unverified','Gemini 的 nxbridge 插件目录仍在使用，已保留安装记录。');
  const listed=control&&(await inventory(control,home,allowEmpty)).record;
  if(control&&listed){
    await control.run(['uninstall','nxbridge'],()=>{inspectAgyDirectory(directory,home,listed);});
    if(inspectAgyDirectory(directory,home,undefined,allowEmpty).kind==='owned')
      throw new BridgeError('agy_plugin_unverified','Gemini 的 nxbridge 插件目录仍在，已保留安装记录。');
  }
  removeAgyDirectory(directory,home,allowEmpty);
}
