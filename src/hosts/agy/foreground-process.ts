import path from 'node:path';
import {processAncestors,processArguments,type ProcessIdentity} from '../../process/process.js';
import {remainingTime} from '../../shared/time-budget.js';
import {directoryKey} from '../../shared/files.js';
import {CLI_PATH} from '../../shared/package-location.js';
import {windowsTool} from '../../shared/windows-tools.js';
import {matchesExecutableImage,matchesOfficialHookShell} from './hook-bundle.js';
import {agyContextPreferences} from './context-policy.js';

export const agyConfigHome=()=>path.dirname(agyContextPreferences(process.env).settingsFile);
type Entry='hook'|'mcp';
type ProcessMode='interactive'|'headless'|'acp'|'unsupported';
const optionValues=new Set(['add-dir','agent','conversation','r','resume','effort','i','prompt-interactive','input-format',
  'json-schema','log-file','mode','model','output-format','p','print','prompt','print-timeout','project','settings']);


export function agyProcessMode(argv:readonly string[],target?:{sessionId:string;bound:boolean}):ProcessMode{
  if(!argv[0])return'unsupported';
  let headless=false,matched=false;
  for(let i=1;i<argv.length;i++){
    const arg=argv[i]!;
    if(!arg.startsWith('-'))return arg==='acp'?'acp':'unsupported';
    const name=arg.replace(/^-{1,2}/,'').split('=',1)[0]!;
    if(name==='remote-agent')return'unsupported';
    if(target&&(name==='conversation'||name==='r'||name==='resume')){
      const session=arg.includes('=')?arg.slice(arg.indexOf('=')+1):argv[i+1];
      if(matched||session!==target.sessionId)return'unsupported';
      matched=true;
    }
    if(name==='p'||name==='print'||name==='prompt')headless=true;

    if(optionValues.has(name)&&!arg.includes('='))i++;
  }
  return headless?'headless':target&&!target.bound&&!matched?'unsupported':'interactive';
}

export interface AgyProcessReader {
  ancestors:typeof processAncestors;
  argv:typeof processArguments;
}
const os:AgyProcessReader={ancestors:processAncestors,argv:processArguments};
const nodeImage=(row:ProcessIdentity)=>/^node(?:\.exe)?$/i.test(path.basename(row.image??''));
const shellImage=(row:ProcessIdentity)=>process.platform==='win32'?matchesExecutableImage(row.image,windowsTool('cmd.exe')):
  /^(?:da|ba|a|z)?sh$/i.test(path.basename(row.image??''));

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
  if(runtime)return matchesExecutableImage(script,CLI_PATH)||kind==='mcp'&&
    matchesExecutableImage(script,path.join(path.dirname(CLI_PATH),'mcp-entry.mjs'));
  return script==='./bridge.cjs'||script==='.\\bridge.cjs'||path.isAbsolute(script)&&
    matchesExecutableImage(script,path.join(configHome,'..','config','plugins','nxbridge','bridge.cjs'));
}


export async function verifyAgyForegroundProcess(kind:Entry,pid:number,procStart:string|undefined,expectedImage:string|((image:string)=>string|undefined),
  configHome:string,deadline?:number,reader:AgyProcessReader=os){
  const limit=()=>remainingTime(deadline,10000);
  const chain=await reader.ancestors(pid,4,limit());
  const child=chain[0];
  if(!child||child.pid!==pid||procStart!==undefined&&child.startedAt!==procStart||
    !matchesExecutableImage(child.image,process.execPath))return;
  const launcher=chain[1]&&nodeImage(chain[1])?chain[1]:undefined;
  const parent=chain[launcher?2:1];
  const shell=kind==='hook'&&parent&&shellImage(parent)?parent:undefined;
  if(kind==='hook'&&process.platform==='win32'&&!shell)return;
  const host=chain[1+Number(!!launcher)+Number(!!shell)];
  if(!host?.image||!path.isAbsolute(host.image))return;
  const image=typeof expectedImage==='string'?expectedImage:expectedImage(directoryKey(host.image));
  if(!image||!matchesExecutableImage(host.image,image))return;
  const [childArgs,launcherArgs,shellArgs,hostArgs]=await Promise.all([
    reader.argv(child,limit()),launcher&&reader.argv(launcher,limit()),shell&&reader.argv(shell,limit()),reader.argv(host,limit()),
  ]);
  if(!matchesEntry(childArgs,kind,configHome,!!launcher)||launcherArgs&&!matchesEntry(launcherArgs,kind,configHome)||
    shell&&(!shellArgs||!officialShell(shell,shellArgs)))return;
  const mode=agyProcessMode(hostArgs);
  if(mode==='interactive'||mode==='headless')return{host,child,image,interactive:mode==='interactive'};
}


export async function agyPluginActive(kind:Entry,env:NodeJS.ProcessEnv=process.env,deadline?:number,reader:AgyProcessReader=os):Promise<boolean>{

  if(env.NXBRIDGE_AGY_GLOBAL_PLUGIN!=='1'||env.NXBRIDGE_AGY_ACP_INLINE==='1')return false;

  if(kind==='hook')return true;
  try{
    const limit=()=>remainingTime(deadline,3500);
    const chain=await reader.ancestors(process.pid,4,limit());
    let index=1;
    if(chain[index]&&nodeImage(chain[index]!))index++;
    const host=chain[index];
    if(!host?.image)return false;
    const args=await reader.argv(host,limit());
    if(![host.image,args[0]].some(file=>file&&/^agy(?:\.exe)?$/i.test(path.basename(file))))return false;
    const mode=agyProcessMode(args);
    return mode==='interactive'||mode==='headless';
  }catch{return false;}
}
