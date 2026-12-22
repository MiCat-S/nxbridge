import {readConfiguration} from '../config/configuration.js';
import {configValue,type ConfigurationLocation} from '../config/config-schema.js';
import {configLocation} from '../storage/toml-document.js';
import {BridgeError} from '../shared/errors.js';
import {resolveConfiguredCommand} from '../process/host-command.js';
import {commandDiagnostics,redactDiagnosticText} from '../shared/diagnostic-redaction.js';
import {LaunchEntryError,launchEntryFacts,MissingRecordedHome,type LaunchEntryIssue} from '../shared/launch-entry.js';
import {directoryAvailable} from '../shared/files.js';
import type {BridgeConfig,Host} from '../types.js';

export function checkConfiguredHome(host:Host,home:string,config:BridgeConfig,pinHome:string,directory=directoryAvailable){
  if(!directory(pinHome))throw launchEntryError('launch_profile_missing',home,config,host,'home',pinHome);
}


export function launchEntryError(code:string,home:string|undefined,config:BridgeConfig,host:Host,kind:'command'|'binary'|'home',value:string,reason?:LaunchEntryIssue['reason']){
  const env=config[`${host}Env`]??{};
  const clean=commandDiagnostics(config[`${host}Command`]??[],env,Object.keys(env)).text;
  const entry:LaunchEntryIssue={key:`hosts.${host}.${kind}`,value:clean(value).replace(/[\r\n]/g,' ')};
  if(reason)entry.reason=reason;
  if(home)try{
    const source=readConfiguration(home),user=configValue(source.userDocument,entry.key)!==undefined;
    const effective=kind==='home'?host==='agy'?undefined:source.config[`${host}Home`]:
      kind==='command'?source.config[`${host}Command`]?.[0]:source.config[`${host}Binary`];
    if(value===effective){
      entry.managed=!user;
      if(user)entry.file=configLocation(source.userText,entry.key,source.userFile);
      else if(source.source==='toml')entry.file=configLocation(source.text,entry.key,source.filename);
    }
  }catch(error){

    if(error instanceof BridgeError&&error.code==='invalid_config'){
      const location=(error as BridgeError&{configLocation?:ConfigurationLocation}).configLocation;
      if(location)return new LaunchEntryError('invalid_config',{...entry,configError:location});
    }
  }
  return new LaunchEntryError(code,entry);
}

export function configuredEntry(host:Host,config:BridgeConfig,home:string|undefined,env:NodeJS.ProcessEnv,kind:'command'|'binary'){
  const argv=kind==='command'?config[`${host}Command`]!:[config[`${host}Binary`]!];
  try{return resolveConfiguredCommand(host,argv,env,kind);}
  catch(error){
    if(!(error instanceof BridgeError)||!['launch_command_missing','launch_command_invalid','launch_profile_missing','cli_shim'].includes(error.code))throw error;
    const code=host==='agy'&&error.code!=='cli_shim'?'agy_unavailable':error.code;
    const reason=error.code==='cli_shim'?'shim':error.code==='launch_command_invalid'?'invalid':undefined;
    throw launchEntryError(code,home,config,host,kind,argv[0]??'',reason);
  }
}
export const launchSelectionFailure=(error:unknown)=>({
  error:redactDiagnosticText(error instanceof Error?error.message:String(error)),...launchEntryFacts(error),
  ...(error instanceof MissingRecordedHome?{missingHome:error.missingHome}:{}),
});
