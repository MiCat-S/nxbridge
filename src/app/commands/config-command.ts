import { configurationField } from '../../config/config-schema.js';
import {backupWarning} from '../../config/config-recovery.js';
import { configurationStatus, writeConfiguration } from '../../config/configuration.js';
import { brokerCall } from '../../ipc/ipc.js';
import {BridgeError} from '../../shared/errors.js';

export async function configurationCommand(home:string,args:string[]):Promise<unknown>{
  const [action,key,input]=args;
  const usage=()=>new BridgeError('invalid_arguments','用法：nxbridge config list；config get <键名>；config set <键名> <值>；config unset <键名>。数值、command 和 args 数组、env 对象使用 JSON，字符串可直接传入。设置 env 会整个替换原来的变量表。');
  if(action==='--help'&&args.length===1)return{usage:usage().message,files:'自动保存写 config.managed.toml，手写 config.toml 优先。',notice:'命令行可直接设置或清除配置。通过 config 工具提出的敏感变更仍由用户在原生窗口确认。'};
  if(action==='list'&&args.length===1)return configurationStatus(home);
  if(action==='get'&&args.length===2&&key){configurationField(key);const status=configurationStatus(home);return{file:status.file,userFile:status.userFile,warnings:status.warnings,...(status.problem?{problem:status.problem}:{}),...status.entries.find(entry=>entry.key===key),...(key.startsWith('partners.')?{partner_defaults:status.partner_defaults,...(Object.keys(status.frozen_profiles).length?{frozen_profiles:status.frozen_profiles}:{})}:{})};}
  if((action!=='set'&&action!=='unset')||!key||args.length!==(action==='set'?3:2))throw usage();
  let value:unknown;
  if(action==='set'){try{value=JSON.parse(input!);}catch{value=input;}}
  const {backupFailed:localBackupFailed,...result}=writeConfiguration(home,[{key,value}],'terminal');
  let applied=false,backupFailed=false,notice:string;
  try{
    await brokerCall('reload',{}, {home,start:false,mutation:true,timeout:2000});
    applied=true;
    notice='保存成功，协调器已读取新配置，受此配置阻止的恢复会重新核验。启动项对后续启动生效。';
  }catch(error){

    const code=(error as {code?:string}).code;
    applied=code==='config_backup_failed';
    backupFailed=applied||!!localBackupFailed;
    if(applied)notice='保存成功，协调器已读取新配置。';
    else if(code==='invalid_config')notice='已保存，但协调器发现配置有误。请运行 nxbridge config list 查看并修正。';
    else if(code==='ENOENT'||code==='ECONNREFUSED')notice='已保存。未能连接当前协调器，下次启动时会读取新配置。';
    else notice='已保存。协调器暂时没有回应，稍后会自动读取新配置，不需要你操作。';
    if(backupFailed)notice+=backupWarning(home);
  }
  return{...result,entry:configurationStatus(home).entries.find(entry=>entry.key===key),applied,...(backupFailed?{backupFailed:true}:{}),notice};
}
