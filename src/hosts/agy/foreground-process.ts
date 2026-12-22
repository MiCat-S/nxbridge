import path from 'node:path';
import {statSync} from 'node:fs';
import {processAncestors,processArguments,type ProcessIdentity} from '../../process/process.js';
import {remainingTime} from '../../shared/time-budget.js';
import {directoryKey} from '../../shared/files.js';
import {CLI_PATH} from '../../shared/package-location.js';
import {windowsTool} from '../../shared/windows-tools.js';
import {matchesExecutableImage,matchesOfficialHookShell} from './hook-bundle.js';
import {agyContextPreferences} from './context-policy.js';
import {agyProcessMode} from './process-mode.js';
import {nativeAgyImage} from './native-installation.js';

export {agyProcessMode} from './process-mode.js';

export const agyConfigHome=(env=process.env)=>path.dirname(agyContextPreferences(env).settingsFile);
type Entry='hook'|'mcp';

export interface AgyProcessReader {
  ancestors:typeof processAncestors;
  argv:typeof processArguments;
}
const os:AgyProcessReader={ancestors:processAncestors,argv:processArguments};
const nodeName=/^node(?:\.exe)?$/i,hostName=/^agy(?:\.exe)?$/i;
const managerName=/^(?:volta-shim|mise|proto(?:-shim)?|asdf)(?:\.exe)?$/i;
const shellImage=(image:string)=>process.platform==='win32'?matchesExecutableImage(image,windowsTool('cmd.exe')):
  /^\/(?:usr\/)?bin\/(?:da|ba|a|z)?sh$/.test(image)||matchesExecutableImage(image,'/bin/sh');

function nodeInvocation(image:string,args:string[]){
  return !!args[0]&&nodeName.test(path.basename(image))&&
    (nodeName.test(args[0])||path.isAbsolute(args[0])&&matchesExecutableImage(args[0],image));
}


function nodeShims(configHome:string,env:NodeJS.ProcessEnv){
  const home=path.resolve(configHome,'../..'),windows=process.platform==='win32';
  const directories=[
    path.join(env.VOLTA_HOME??path.join(home,'.volta'),'bin'),
    path.join(env.MISE_DATA_DIR??path.join(home,'.local','share','mise'),'shims'),
    path.join(env.PROTO_HOME??path.join(home,'.proto'),'shims'),
    path.join(env.ASDF_DATA_DIR??path.join(home,'.asdf'),'shims'),
  ];
  if(windows&&env.LOCALAPPDATA)directories.push(path.join(env.LOCALAPPDATA,'Volta','bin'));
  return directories.filter(dir=>path.isAbsolute(dir)).map(dir=>path.join(dir,windows?'node.exe':'node'))
    .filter(alias=>{try{return statSync(alias,{throwIfNoEntry:false})?.isFile();}catch{return false;}});
}

function transparentNode(image:string,args:string[],forwarded:string[],shims:string[]){
  if(!args[0]||!nodeName.test(path.basename(args[0]))||args.length!==forwarded.length||
    args.some((value,index)=>index>0&&value!==forwarded[index]))return false;
  return shims.some(shim=>matchesExecutableImage(image,shim)&&
    (nodeName.test(args[0]!)||path.isAbsolute(args[0]!)&&matchesExecutableImage(args[0],shim)));
}

function officialShell(row:ProcessIdentity,argv:string[]):boolean{

  const command='node ./bridge.cjs agy-hook';
  const normalized=process.platform==='win32'&&argv.slice(-3).join(' ')===command?[...argv.slice(0,-3),command]:argv;
  return matchesOfficialHookShell({name:path.basename(row.image!)},normalized,{hookCommand:command});
}

function matchesEntry(argv:string[],kind:Entry,configHome:string,runtime=false):boolean{
  const args=kind==='hook'?['agy-hook']:['mcp','--host','agy'];
  const index=runtime&&argv[1]==='--no-warnings'?2:1;
  const script=argv[index];
  if(!script||argv.length!==index+1+args.length||!args.every((arg,i)=>arg===argv[index+i+1]))return false;
  if(runtime)return path.isAbsolute(script)&&(matchesExecutableImage(script,CLI_PATH)||kind==='mcp'&&
    matchesExecutableImage(script,path.join(path.dirname(CLI_PATH),'mcp-entry.mjs')));
  return script==='./bridge.cjs'||script==='.\\bridge.cjs'||path.isAbsolute(script)&&
    matchesExecutableImage(script,path.join(configHome,'..','config','plugins','nxbridge','bridge.cjs'));
}


async function invocation(kind:Entry,pid:number,procStart:string|undefined,reader:AgyProcessReader,limit:()=>number){
  let origin=procStart;
  for(let depth=32;;depth=Math.min(depth*2,0x7fffffff)){
    const snapshot=await reader.ancestors(pid,depth,limit());
    const first=snapshot[0];
    if(!first||first.pid!==pid||origin!==undefined&&first.startedAt!==origin||
      !matchesExecutableImage(first.image,process.execPath))return;
    origin=first.startedAt;
    const seen=new Set<number>();
    for(const [index,row] of snapshot.entries()){
      if(!row.image||!path.isAbsolute(row.image)||!row.startedAt||row.pid<=0||seen.has(row.pid)||
        index>0&&snapshot[index-1]!.parentPid!==row.pid||row.state==='Z'||row.state==='X')return;
      seen.add(row.pid);
      if(index===0)continue;
      const name=path.basename(row.image);
      if(hostName.test(name))return snapshot.slice(0,index+1);
      if(!nodeName.test(name)&&!managerName.test(name)&&
        !(kind==='hook'&&shellImage(row.image)))return;
    }
    if(snapshot.length<depth||!snapshot.at(-1)?.parentPid||depth===0x7fffffff)return;
  }
}


export async function verifyAgyForegroundProcess(kind:Entry,pid:number,procStart:string|undefined,expectedImage:string|((image:string)=>string|undefined),
  configHome:string,deadline=performance.now()+10000,reader:AgyProcessReader=os,env=process.env){
  const limit=()=>remainingTime(deadline,10000);
  const chain=await invocation(kind,pid,procStart,reader,limit);
  if(!chain)return;
  const child=chain[0]!,host=chain.at(-1)!;
  const image=typeof expectedImage==='string'?expectedImage:expectedImage(directoryKey(host.image!));
  if(!image||!matchesExecutableImage(host.image,image))return;

  const args=await Promise.all(chain.map(row=>reader.argv(row,limit())));
  limit();
  const entry=args[0]!;
  if(!nodeInvocation(child.image!,entry))return;
  const runtime=matchesEntry(entry,kind,configHome,true);
  if(!runtime&&!matchesEntry(entry,kind,configHome))return;
  let launcher=false,shell=false,shims:string[]|undefined;
  for(let index=1;index<chain.length-1;index++){
    const parent=chain[index]!,argv=args[index]!;
    if(shell)return;
    if(kind==='hook'&&shellImage(parent.image!)){
      if(!officialShell(parent,argv))return;
      shell=true;
    }else if(runtime&&!launcher&&nodeInvocation(parent.image!,argv)&&matchesEntry(argv,kind,configHome)){
      launcher=true;
    }else if(!transparentNode(parent.image!,argv,args[index-1]!,shims??=nodeShims(configHome,env)))return;
  }
  if(runtime!==launcher||kind==='hook'&&process.platform==='win32'&&!shell)return;
  const mode=agyProcessMode(args.at(-1)!);
  if(mode==='interactive'||mode==='headless')return{host,child,image,interactive:mode==='interactive'};
}


export async function agyPluginActive(kind:Entry,env:NodeJS.ProcessEnv=process.env,deadline?:number,reader:AgyProcessReader=os):Promise<boolean>{
  if(env.NXBRIDGE_AGY_GLOBAL_PLUGIN!=='1'||env.NXBRIDGE_AGY_ACP_INLINE==='1')return false;
  if(kind==='hook')return true;
  try{

    return !!await verifyAgyForegroundProcess(kind,process.pid,undefined,nativeAgyImage,agyConfigHome(env),
      deadline??performance.now()+3500,reader,env);
  }catch{return false;}
}
