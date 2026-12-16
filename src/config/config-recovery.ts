import {existsSync,readFileSync,unlinkSync} from 'node:fs';
import path from 'node:path';
import {isDeepStrictEqual} from 'node:util';
import {atomicWriteText} from '../storage/atomic-file.js';
import {HOSTS} from '../shared/host-metadata.js';
import type {BridgeConfig} from '../types.js';
import {configValue,legacyDocument,normalizeConfiguration,type ConfigurationIssue} from './config-schema.js';
import {hostEnabled} from './host-enabled.js';
import type {ConfigurationDocument} from './configuration.js';

export interface ConfigurationProblem extends ConfigurationIssue {code:'config_error';owner:'user';backupFailed?:true}
export interface EffectiveConfiguration extends ConfigurationDocument {
  problem?:ConfigurationProblem;
  fallback?:'last-good'|'valid-fields';
}
export interface RecoveryOptions {remember?:boolean;previous?:BridgeConfig}

const snapshot=(home:string)=>path.join(home,'config-last-good.json');
export const backupWarning=(home:string)=>'无法更新上次有效配置的备份。请检查 '+home+' 的写入权限后运行 nxbridge reload。';
function savedConfiguration(home:string):BridgeConfig|undefined{
  try{
    const saved=JSON.parse(readFileSync(snapshot(home),'utf8'));
    if(saved?.version!==1||saved.config?.version!==1)return;

    const checked=normalizeConfiguration(legacyDocument(saved.config),()=>'').config;
    if(isDeepStrictEqual(checked,saved.config))return checked;
  }catch{                                }
}


export function rememberConfiguration(home:string,config:BridgeConfig|undefined):ConfigurationProblem|undefined{
  const file=snapshot(home);
  try{

    if(config)atomicWriteText(file,JSON.stringify({version:1,config})+'\n');
    else if(existsSync(file))unlinkSync(file);
  }catch{
    return{owner:'user',code:'config_error',backupFailed:true,
      zh:'当前配置已生效，但'+backupWarning(home),
      en:'Settings are active, but nxbridge could not update its startup backup. Check write access to '+home+' and run nxbridge reload.'};
  }
}


function restrict(previous:BridgeConfig,current:ConfigurationDocument):BridgeConfig{
  const next=current.config,config={...previous};
  const explicit=(key:string)=>configValue(current.userDocument,key)!==undefined||configValue(current.document,key)!==undefined;
  if(next.implicit==='never')config.implicit='never';
  if(next.compatibilityWake==='strict')config.compatibilityWake='strict';
  if(next.subagentSend==='deny')config.subagentSend='deny';
  if(explicit('hosts.claude.sdk_user_prompt')&&next.claudeSdkUserPrompt===false)config.claudeSdkUserPrompt=false;
  if(explicit('collaboration.t3_auto_unpair')&&next.t3AutoUnpair===false)config.t3AutoUnpair=false;
  if(explicit('collaboration.completion_wake_limit'))config.completionWakeLimit=Math.min(next.completionWakeLimit,config.completionWakeLimit);
  for(const host of HOSTS)if(!hostEnabled(next,host))config.enabledHosts={...config.enabledHosts,[host]:false};
  if(next.agyRooms===false&&!hostEnabled(next,'agy'))config.agyRooms=false;
  return config;
}

export function effectiveConfiguration(home:string,current:ConfigurationDocument,issue:ConfigurationIssue|undefined,options:RecoveryOptions):EffectiveConfiguration{
  if(!issue){
    const problem=options.remember&&rememberConfiguration(home,current.source==='default'?undefined:current.config);
    return problem?{...current,problem}:current;
  }
  const previous=options.previous??savedConfiguration(home);
  const config=previous?restrict(previous,current):current.config;

  if(options.remember&&previous&&!isDeepStrictEqual(previous,config))rememberConfiguration(home,config);
  const problem:ConfigurationProblem={owner:'user',code:'config_error',
    zh:issue.zh.replace(/(config(?:\.managed)?\.(?:toml|json)):(\d+):\d+[： ]?/,'$1 第 $2 行 ')+(previous?'改好之前继续使用上次有效配置；这次新关掉的宿主或新加的限制已经生效。':'其他设置照常生效，写错的那一项暂时沿用自动保存的设置或默认值。')+'请改正并保存，nxbridge 会自动重读。',
    en:issue.en+' '+(previous?'Last valid settings remain active. New restrictions and disabled hosts still apply.':'Valid settings remain active. Invalid fields use lower-priority settings or defaults.')+' Correct and save the file to reload automatically.'};
  return{...current,config,problem,fallback:previous?'last-good':'valid-fields'};
}
