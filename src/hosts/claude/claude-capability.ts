import {fileWork} from '../../shared/workload.js';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {atomicJson,readJson} from '../../shared/files.js';
import { commandDiagnostics, redactDiagnosticText } from '../../shared/diagnostic-redaction.js';
import {BridgeError,describeError} from '../../shared/errors.js';
import {type BridgeConfig} from '../../types.js';
import {launchOptionsKey} from '../launch-env.js';

export interface ClaudeBackgroundCapability {available:boolean;checkedAt:number;mode?:'native'|'child'|'unsupported';notice?:string;error?:string}
export const CLAUDE_BACKGROUND_NOTICE='当前 Claude 启动命令无法控制后台会话，前台协作仍可用。请在同一工作目录按平时的方式打开 Claude；等待中的消息会保留，窗口登记后继续投递。';
export const CLAUDE_CHILD_NOTICE='后台 Claude（托管子进程）；等待审批或问题时运行 nxbridge open claude 接管，工作中可用 nxbridge open claude --interrupt。接管会中断当前轮并拒绝尚未完成的审批，需在前台重新提出该操作。';
export {CLAUDE_LAUNCH_DIAGNOSTICS,CLAUDE_UNRESOLVED_LAUNCH_NOTICE} from '../../shared/claude-launch-text.js';
export function claudeBackgroundMode(capability?:Pick<ClaudeBackgroundCapability,'available'>,platform:NodeJS.Platform=process.platform):'native'|'child'|'unsupported'{return capability?.available===false?platform==='linux'?'child':'unsupported':'native';}
export function claudeConfigDiagnostics(config:BridgeConfig){
  return commandDiagnostics([...(config.claudeCommand??[]),...(config.claudeArgs??[])],config.claudeEnv??{},Object.keys(config.claudeEnv??{}));
}
function describe(value:ClaudeBackgroundCapability,config?:BridgeConfig):ClaudeBackgroundCapability{
  const mode=claudeBackgroundMode(value);
  const error=typeof value.error==='string'&&value.error&&(config?claudeConfigDiagnostics(config).text(value.error):redactDiagnosticText(value.error));
  return{available:value.available,checkedAt:value.checkedAt,mode,...(error?{error}:{}),...(mode==='child'?{notice:CLAUDE_CHILD_NOTICE}:mode==='unsupported'?{notice:'此平台尚不支持托管 Claude 子进程。'+CLAUDE_BACKGROUND_NOTICE}:{})};
}

const filename=(home:string)=>path.join(home,'claude-background-v2.json');
const legacyFilename=(home:string)=>path.join(home,'claude-background.json');
const binding=(config:BridgeConfig)=>({commandKey:createHash('sha256').update(JSON.stringify(config.claudeCommand??[])).digest('hex'),
  launchOptionsKey:launchOptionsKey('claude',config),binary:config.claudeBinary??null,configHome:config.claudeHome??null});
export const claudeLaunchKey=(config:BridgeConfig)=>JSON.stringify(binding(config));
type CapabilityReceipt=ClaudeBackgroundCapability&{version:number;commandKey?:string;launchOptionsKey?:string;command?:string[];binary?:string|null;configHome:string|null};
function legacyCommand(args:string[]):string[]{

  let hideNext=false;
  return args.map(arg=>{
    if(hideNext){hideNext=false;return '[已隐藏]';}
    if(!/^--?(?:api[-_]?key|auth(?:orization)?(?:[-_]?token)?|access[-_]?token|bearer[-_]?token|token|password|secret)(?:=|$)/i.test(arg))return arg;
    const equals=arg.indexOf('=');if(equals>=0)return arg.slice(0,equals+1)+'[已隐藏]';
    hideNext=true;return arg;
  });
}

export async function probeClaudeBackground(run:(args:string[])=>Promise<string>,config?:BridgeConfig):Promise<ClaudeBackgroundCapability>{
  try{const agents=JSON.parse(await run(['agents','--json','--all']));if(!Array.isArray(agents))throw Error('后台清单不是数组');return describe({available:true,checkedAt:Date.now()});}
  catch(error){return describe({available:false,checkedAt:Date.now(),error:describeError(error)},config);}
}
export function saveClaudeBackground(home:string,config:BridgeConfig,result:ClaudeBackgroundCapability):void{
  atomicJson(filename(home),{version:2,...binding(config),...describe(result,config)});
}
function readCapability(file:string,config:BridgeConfig):CapabilityReceipt|undefined{
  try{
    const value=readJson<CapabilityReceipt>(file);
    if(typeof value.available==='boolean'&&Number.isFinite(value.checkedAt)&&(value.binary??null)===(config.claudeBinary??null)&&value.configHome===(config.claudeHome??null))return value;
  }catch{return;}
}
export function claudeBackground(home:string,config:BridgeConfig):ClaudeBackgroundCapability|undefined{
  fileWork.claudeCapabilityChecks++;
  const current=readCapability(filename(home),config),legacy=readCapability(legacyFilename(home),config);
  const expected=binding(config);
  const matchingCurrent=current?.version===2&&current.commandKey===expected.commandKey&&current.launchOptionsKey===expected.launchOptionsKey?current:undefined;
  const matchingLegacy=!expected.launchOptionsKey&&legacy?.version===1&&JSON.stringify(legacy.command)===JSON.stringify(legacyCommand(config.claudeCommand??[]))?legacy:undefined;

  const latest=matchingCurrent&&(!matchingLegacy||matchingCurrent.checkedAt>=matchingLegacy.checkedAt)?matchingCurrent:matchingLegacy;
  return latest&&describe(latest,config);
}
export function requireClaudeBackground(home:string,config:BridgeConfig):void{
  if(claudeBackgroundMode(claudeBackground(home,config))==='unsupported')throw new BridgeError('claude_background_unavailable','此平台尚不支持托管 Claude 子进程。'+CLAUDE_BACKGROUND_NOTICE);
}
