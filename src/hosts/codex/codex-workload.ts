import {loadConfig} from '../../config/load.js';
import type {RpcClient} from '../../ipc/rpc.js';
import {cleanInstanceEnvironment,environmentPath} from '../../process/environment.js';
import {runCli} from '../../process/host-command.js';
import type {ProcessIdentity} from '../../process/process.js';
import {codexNativeHelperInfrastructure,createMcpWorkload,mcpCommands,nativeMcpPath,nxbridgeMcpCommands,
  nxbridgeRuntimeInfrastructure,pluginMcpCommands,workloadArguments,workloadProcesses,type McpCommand,type McpCommandContext} from '../../process/runtime-workload.js';
import {profileMatchesLogin,profileState} from '../launch-profiles.js';
import type {ManagedRuntime} from '../managed-runtimes.js';
import {codexControlLaunch} from './codex-launch.js';
import {timeCodexRestart} from './codex-restart-timing.js';

export async function codexMcpCommandContext(home:string,saved:ManagedRuntime,native:ProcessIdentity,cwd:string,readPath=nativeMcpPath):Promise<McpCommandContext>{
  let environment=saved.launchEnvironment;

  if(!environment){
    const launchProfile=saved.profileId?profileState(home).profiles.find(value=>value.host==='codex'&&value.id===saved.profileId&&!value.kind&&!value.owned&&
      value.capturedAt<=saved.createdAt&&profileMatchesLogin(value,saved.configHome,saved.configHomeExplicit)):undefined;
    const captured=launchProfile?cleanInstanceEnvironment(launchProfile.env).env:undefined;
    if(captured)environment={path:environmentPath(captured),pathExt:Object.entries(captured).find(([key])=>key.toUpperCase()==='PATHEXT')?.[1]};
  }
  return{cwd,path:await readPath(native)??environment?.path,pathExt:environment?.pathExt};
}


async function readInventory(home:string,runtime:ManagedRuntime,cwd:string):Promise<unknown>{
  const config=loadConfig(home),launch=codexControlLaunch(home,config,runtime,cwd);
  return JSON.parse(await runCli('codex',['plugin','list','--json'],{home,cwd,config,launch,timeout:10000}));
}

export const codexWorkloadSources={inventory:readInventory,path:nativeMcpPath,processes:workloadProcesses};


export async function codexWorkloadCommands(home:string,runtime:ManagedRuntime,cwd:string,rpc:RpcClient,inventory=readInventory):Promise<McpCommand[]>{
  const {config}=await timeCodexRestart('native_config',()=>rpc.request('config/read',{cwd},{timeout:3000}));
  const commands=mcpCommands(config?.mcp_servers),directory=runtime.configHome;
  if(directory){
    commands.push(...nxbridgeMcpCommands(home,'codex',directory));
    if(config?.features?.plugins!==false){
      const installed=await inventory(home,runtime,cwd).catch(()=>undefined);
      commands.push(...pluginMcpCommands(installed,directory));
    }
  }
  return commands;
}

export async function codexMcpWorkload(home:string,runtime:ManagedRuntime,cwd:string,native:ProcessIdentity,commands:readonly McpCommand[],sources=codexWorkloadSources){
  const context=await codexMcpCommandContext(home,runtime,native,cwd,sources.path),read=workloadArguments(sources.processes);
  return createMcpWorkload(native,commands,context,async root=>
    await codexNativeHelperInfrastructure(native,root,read)||await nxbridgeRuntimeInfrastructure(home,root,read,'codex'),sources.processes);
}
