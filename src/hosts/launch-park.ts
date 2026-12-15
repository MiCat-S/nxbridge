import path from 'node:path';
import { readFileSync, statSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { restoreLogin, latestLaunchObservations, profileState, type LaunchProfileAffinity } from './launch-profiles.js';
import { launchEnvironment,launchOptionsKey } from './launch-env.js';
import { resolveConfiguredCommand } from '../process/host-command.js';
import { neutralEnvironment } from '../process/environment.js';
import { desktopHostImages, relaunchHostImage } from './host-image.js';
import { sameHostImage,selectHostLaunch } from './host-launch.js';
import { executableStamp, launchPrefixFiles, sessionEvidenceFile } from './session-launch.js';
import {sameDirectory} from '../shared/files.js';
import {HOST_METADATA} from '../shared/host-metadata.js';
import type { BridgeConfig, Peer } from '../types.js';
import { claudeBypassPrerequisite,deterministicLaunchFailure, launchReadFailureNeedsRecheck,localClaudePrerequisite } from './launch-failure.js';
import {claudeBypassRootUnsupported,claudeLaunchPrerequisite,claudeProjectTrust,linuxRoot} from './claude/claude-autonomy.js';
import {claudeRootDiagnostic} from '../shared/claude-launch-text.js';
import {CLAUDE_RESUME_FLAG_HOLD} from './claude/claude-resume.js';
export { deterministicLaunchFailure, launchReadFailureNeedsRecheck } from './launch-failure.js';

export interface LaunchPark {code:string;fingerprint:string;configHome?:string;proof?:LaunchProfileAffinity}
const fileStamp=(file:string|undefined)=>{if(!file)return null;try{const s=statSync(file);return[file,s.size,s.mtimeMs];}catch{return[file,'missing'];}};
const codexConfigInputs=(home:string,cwd:string)=>{
  const files=[fileStamp(path.join(home,'config.toml'))];

  for(let directory=path.resolve(cwd);;directory=path.dirname(directory)){
    files.push(fileStamp(path.join(directory,'.codex','config.toml')));
    if(path.dirname(directory)===directory)break;
  }
  return files;
};
const claudePrerequisites=(home:string,cwd:string)=>{
  try{const value=JSON.parse(readFileSync(path.join(home,'.claude.json'),'utf8').replace(/^\uFEFF/,''));return[value.hasCompletedOnboarding,claudeProjectTrust(value.projects,cwd),value.bypassPermissionsModeAccepted];}
  catch(error){return[(error as NodeJS.ErrnoException).code??'invalid'];}
};

export function launchInputFingerprint(home:string,config:BridgeConfig,peer:Pick<Peer,'host'|'sessionId'|'cwd'>,configHome:string,proof:LaunchProfileAffinity={},code?:string):string{
  if(claudeBypassPrerequisite(code)){
    if(claudeBypassRootUnsupported())return claudeRootDiagnostic(code)?code!:'claude_bypass_root_env';
    if(claudeRootDiagnostic(code)&&!linuxRoot())return '';

    try{
      const launch=selectHostLaunch('claude',config,{home,cwd:peer.cwd,...(peer.sessionId?{...proof,sessionId:peer.sessionId,configHome}:{})});
      if(claudeRootDiagnostic(code))return claudeBypassRootUnsupported(launch.env)?code!:'';
      if(!sameDirectory(launch.configHome,configHome))return 'home_changed';
      return claudeLaunchPrerequisite(configHome,peer.cwd,launch.env).code??'';
    }catch{return 'selection_changed';}
  }
  const overrides=launchOptionsKey(peer.host,config);
  const metadata=peer.host==='agy'?undefined:HOST_METADATA[peer.host];
  const binary=peer.host==='agy'?config.agyBinary:config[metadata!.binaryKey],command=metadata?config[metadata.commandKey]:config.agyCommand,pinHome=metadata?config[metadata.homeKey]:undefined;
  const entry=command?.[0]??binary,files=launchPrefixFiles(command?.slice(1)??[],peer.cwd);
  if(entry){
    const direct=path.isAbsolute(entry)||/[\\/]/.test(entry);
    if(direct)files.push(path.resolve(entry));
    if(!direct||process.platform==='win32'&&/\.cmd$/i.test(entry))try{

      const found=resolveConfiguredCommand(peer.host,[entry],direct?{}:launchEnvironment(peer.host,config,neutralEnvironment().env));
      files.push(found.command,...found.prefix);
    }catch{                     }
  }
  if(code===CLAUDE_RESUME_FLAG_HOLD){
    return createHash('sha256').update(JSON.stringify([peer.host,peer.sessionId,peer.cwd,configHome,config.claudeHome,config.claudeBinary,command,
      ...[...files,proof.executable].filter((value):value is string=>!!value).map(executableStamp),...(overrides?[overrides]:[])])).digest('hex');
  }
  const state=profileState(home),login=restoreLogin(state,peer.host,{...proof,sessionId:peer.sessionId??undefined,configHome});
  const all=[...latestLaunchObservations(state),...state.profiles].filter(login.matches);
  const exact=all.filter(value=>value.sourceSession===peer.sessionId),records=exact.length?exact:proof.executable?all.filter(value=>value.id===proof.profileId||sameHostImage(value.exe,proof.executable!,peer.host)):all;
  const {source}=login;
  if(source&&!records.includes(source))records.push(source);
  const executables=[proof.executable,...files,...records.map(value=>value.exe)].filter((value):value is string=>!!value);
  let history:unknown;try{history=fileStamp(peer.sessionId?sessionEvidenceFile(peer.host,configHome,peer.sessionId):undefined);}catch(error){history=[(error as {code?:string}).code??'history_unavailable'];}
  const successors=executables.map(value=>desktopHostImages(value,peer.host)).map(value=>value?[value.version,value.images.map(executableStamp)]:null);
  const present=(directory:string)=>{try{return statSync(directory).isDirectory();}catch{return false;}};
  const input=[peer.host,peer.sessionId,peer.cwd,configHome,pinHome,binary,command,[proof.executable,proof.profileId,...(proof.profileSource?[proof.profileSource]:[])],present(peer.cwd),present(configHome),records.map(value=>[value.id,value.exe,value.version,value.capturedAt]),executables.flatMap(value=>[executableStamp(value),executableStamp(relaunchHostImage(value,peer.host))]),successors,history,peer.host==='codex'?codexConfigInputs(configHome,peer.cwd):claudePrerequisites(configHome,peer.cwd),fileStamp(path.join(configHome,'settings.json')),fileStamp(path.join(home,'run','background-state.json'))];
  if(overrides)input.push(overrides);
  if(proof.configHomeExplicit!==undefined)input.push(proof.configHomeExplicit);
  return createHash('sha256').update(JSON.stringify(input)).digest('hex');
}
export function parkLaunchFailure(error:unknown,home:string,config:BridgeConfig,peer:Pick<Peer,'host'|'sessionId'|'cwd'>,configHome:string,proof:LaunchProfileAffinity={}):LaunchPark|undefined{

  const prerequisite=localClaudePrerequisite(error);
  if(prerequisite)return prerequisite;
  if(!deterministicLaunchFailure(error)||launchReadFailureNeedsRecheck((error as {code?:string})?.code))return;
  const inputs={configHome,proof:{...(proof.executable?{executable:proof.executable}:{}),...(proof.profileId?{profileId:proof.profileId}:{}),...(proof.profileSource?{profileSource:proof.profileSource}:{}),
    ...(proof.configHomeExplicit!==undefined?{configHomeExplicit:proof.configHomeExplicit}:{}),...(proof.configHomeKey?{configHomeKey:proof.configHomeKey}:{})}};
  const code=(error as {code:string}).code;
  return{code,...inputs,fingerprint:launchInputFingerprint(home,config,peer,inputs.configHome,inputs.proof,code)};
}
