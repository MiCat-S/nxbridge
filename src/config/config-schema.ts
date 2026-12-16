import path from 'node:path';
import { z } from 'zod';
import {BridgeError,type ConfigurationLocation} from '../shared/errors.js';
import {DEFAULT_CONFIG,DEFAULT_RETENTION} from './defaults.js';
import {type BridgeConfig} from '../types.js';
import {LOG_MAX_BYTES_CEILING} from '../storage/logs.js';
import {HOST_METADATA,HOSTS} from '../shared/host-metadata.js';
import {environmentIssue,launchArgs,launchCommand,launchEnvironment,launchHome,launchPath} from './launch-options.js';

export interface ConfigField {key:string;internal:string;schema:z.ZodType;expected:string;safe:boolean;immutable?:boolean}
const positive=z.number().int().positive().max(Number.MAX_SAFE_INTEGER),duration=positive.max(2147483647),nonempty=z.string().min(1);
const profileName=z.string().refine(value=>value.trim().length>0);
const field=(key:string,internal:string,schema:z.ZodType,expected:string,safe=false):ConfigField=>({key,internal,schema,expected,safe});
export const CONFIG_FIELDS:ConfigField[]=[
  {...field('schema_version','version',z.literal(1),'1'),immutable:true},
  field('collaboration.implicit','implicit',z.enum(['on-demand','never']),'on-demand 或 never'),
  field('collaboration.compatibility_wake','compatibilityWake',z.enum(['notify','strict']),'notify 或 strict'),
  field('collaboration.subagent_send','subagentSend',z.enum(['allow-verified','deny']),'allow-verified 或 deny'),
  field('collaboration.sync_tip_minutes','syncTipMinutes',z.number().int().nonnegative().max(2147483647),'0～2147483647 的整数分钟，0 关闭',true),
  field('collaboration.passive_wake_minutes','passiveWakeMinutes',duration,'1～2147483647 的整数分钟（默认 30）'),
  field('collaboration.passive_wake_messages','passiveWakeMessages',duration,'1～2147483647 的整数条数（默认 7）'),
  field('collaboration.context_tip_tokens','contextTipTokens',z.array(positive).max(16).refine(values=>values.every((value,index)=>index===0||value>values[index-1]!)),'最多 16 个严格递增的正整数 token 阈值，空数组关闭上下文提醒',true),
  field('collaboration.idle_notice_minutes','idleNoticeMinutes',z.number().int().nonnegative().max(2147483647),'0～2147483647 的整数分钟，0 关闭，小于 5 按 5 计',true),
  field('collaboration.completion_wake_limit','completionWakeLimit',z.number().int().nonnegative().max(2147483647),'0～2147483647 的整数，0 关闭自动完成干预'),
  field('collaboration.t3_auto_unpair','t3AutoUnpair',z.boolean(),'true 或 false（默认 false）'),
  field('questions.timeout_ms','questionTimeoutMs',duration,'1～2147483647 的整数毫秒',true),
  field('hosts.claude.sdk_user_prompt','claudeSdkUserPrompt',z.boolean(),'true 或 false（默认 false）'),
  ...HOSTS.flatMap(host=>[
    field(`hosts.${host}.enabled`,`enabledHosts.${host}`,z.boolean(),'true 或 false（默认 true）；设为 false 后，组房间时不再拉这个宿主的成员，已有成员不会被唤醒'),
    field(`hosts.${host}.binary`,HOST_METADATA[host].binaryKey,launchPath,'非空程序路径，不能含 NUL'),
    field(`hosts.${host}.command`,HOST_METADATA[host].commandKey,launchCommand,'首项为程序名或路径的字符串数组，各项不能含 NUL'),
    field(`hosts.${host}.args`,`${host}Args`,launchArgs(host),'最多 64 个不含 NUL 的会话参数字符串'),
    field(`hosts.${host}.env`,`${host}Env`,launchEnvironment,'环境变量表，名称只用字母、数字、下划线且不能以数字开头，值为不含 NUL 的字符串'),
  ]),
  field('hosts.agy.rooms','agyRooms',z.boolean(),'旧开关，等同 hosts.agy.enabled；两个都设了以 hosts.agy.enabled 为准'),
  field('partners.agy.model','partnerProfiles.agy.model',profileName,'非空的模型名称'),
  field('partners.agy.effort','partnerProfiles.agy.effort',z.union([profileName,z.number().finite()]),'推理强度名称或数值'),
  field('partners.agy.profile_source','partnerProfiles.agy.source',z.enum(['recommended','host','frozen']),'recommended、host 或 frozen'),
  ...(['codex','claude'] as const).flatMap(host=>[
    field(`hosts.${host}.home`,HOST_METADATA[host].homeKey,launchHome,'配置目录的绝对路径或以 ~ 开头的用户目录路径，不能含 NUL'),
    field(`partners.${host}.model`,`partnerProfiles.${host}.model`,profileName,'非空的模型名称（宿主接受的名称或别名）'),
    field(`partners.${host}.effort`,`partnerProfiles.${host}.effort`,z.union([profileName,z.number().finite()]),'非空的推理强度名称（如 high）或数值'),
    field(`partners.${host}.profile_source`,`partnerProfiles.${host}.source`,z.enum(['recommended','host','frozen']),'recommended、host 或 frozen'),
  ]),
  field('partners.codex.service_tier','partnerProfiles.codex.serviceTier',nonempty,'档位名（如 standard、fast、ultrafast）'),
  field('hosts.codex.endpoint','codexEndpoint',nonempty,'非空端点地址'),
  field('hosts.codex.auth_token_env','codexAuthTokenEnv',z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/),'保存凭据的环境变量名'),

  ...Object.keys(DEFAULT_RETENTION).map(key=>field('retention.'+key.replace(/[A-Z]/g,value=>'_'+value.toLowerCase()),'retention.'+key,key==='logBackups'?z.number().int().nonnegative().max(10):key==='maintenanceIntervalMs'?duration:positive,key==='logBackups'?'0～10 的整数，0 不保留旧日志':key==='logMaxBytes'?`正整数（超过 ${LOG_MAX_BYTES_CEILING/1024/1024} MiB 按 ${LOG_MAX_BYTES_CEILING/1024/1024} MiB 计）`:'正整数')),
];
export const configValue=(value:unknown,key:string):unknown=>key.split('.').reduce<unknown>((parent,part)=>parent&&typeof parent==='object'&&!Array.isArray(parent)&&Object.hasOwn(parent,part)?(parent as Record<string,unknown>)[part]:undefined,value);
export function withConfigValue(document:Record<string,unknown>,key:string,value:unknown):Record<string,unknown>{
  if(value===undefined&&configValue(document,key)===undefined)return document;
  const copy=(item:Record<string,unknown>)=>Object.setPrototypeOf({...item},Object.getPrototypeOf(item)) as Record<string,unknown>;
  const result=copy(document),parts=key.split('.');let current=result;
  for(const part of parts.slice(0,-1)){current[part]=copy(current[part] as Record<string,unknown>??{});current=current[part] as Record<string,unknown>;}
  if(value===undefined)delete current[parts.at(-1)!];else current[parts.at(-1)!]=value;
  return result;
}
export function configurationField(key:string):ConfigField{
  const value=CONFIG_FIELDS.find(field=>field.key===key);if(!value)throw new BridgeError('config_key_unknown',`未知配置项 ${key}；用 nxbridge config list 查看可用键名。`);return value;
}
export interface ConfigurationIssue {zh:string;en:string}
export type {ConfigurationLocation} from '../shared/errors.js';
export type ReportIssue=(issue:ConfigurationIssue,location?:string,key?:string)=>void;

export function locatedIssue(issue:ConfigurationIssue,location?:string,key?:string):ConfigurationIssue{
  return{zh:(location?location+'：':'')+(key?key+' ':'')+issue.zh+'。',
    en:(location?path.basename(location)+' ':'')+(key?key+'. ':'')+issue.en+'.'};
}


export const rejectIssue=(editing=false):ReportIssue=>(issue,location,key)=>{
  const match=location&&path.basename(location).match(/^(.+):(\d+):\d+$/);
  const configLocation:ConfigurationLocation|undefined=match?{file:match[1]!,line:Number(match[2]),...(key?{key}:{})}:undefined;
  let message:ConfigurationIssue;
  if(editing&&configLocation){
    const {file,line}=configLocation,name=key?' '+key:'';
    message={zh:'未保存：'+file+' 第 '+line+' 行'+name+' 有误（'+issue.zh+'）。先改正这一行，再运行这条命令。',
      en:'Nothing saved. Check '+file+' on line '+line+(key?' ('+key+')':'')+'. '+issue.en+'. Ask the user to fix that line before retrying this command.'};
  }else message=locatedIssue(issue,location,key);
  throw Object.assign(new BridgeError('invalid_config',message.zh),{model_message:message.en,...(configLocation?{configLocation}:{})});
};

export function legacyDocument(value:Record<string,unknown>,report:ReportIssue=rejectIssue()):Record<string,unknown>{
  for(const prefix of ['retention','partnerProfiles','partnerProfiles.codex','partnerProfiles.claude','partnerProfiles.agy']){
    const item=configValue(value,prefix);
    if(item!==undefined&&(!item||typeof item!=='object'||Array.isArray(item)))report({zh:'必须是配置对象',en:'Use a JSON object'},undefined,prefix);
  }
  let document:Record<string,unknown>={};for(const field of CONFIG_FIELDS){const item=configValue(value,field.internal);if(item!==undefined)document=withConfigValue(document,field.key,item);}return document;
}
function valueIssue(field:ConfigField,value:unknown,issue:z.core.$ZodIssue):{name?:string;zh:string;en:string}{
  if(field.key.endsWith('.args')&&issue.code==='custom')return{zh:issue.message,en:String(issue.params?.en)};
  if(field.schema===launchEnvironment)return environmentIssue(field.key,value,issue);
  const expected:Record<string,string>={
    home:'Use an absolute configuration directory or a path starting with ~',
    binary:'Use a nonempty executable name or path',command:'Use a string array starting with an executable name or path',
    args:'Use an array of up to 64 strings without NUL characters',
    enabled:'Use true or false',implicit:'Use on-demand or never',compatibility_wake:'Use notify or strict',subagent_send:'Use allow-verified or deny',
  };
  return{zh:'应为'+field.expected,en:expected[field.key.split('.').at(-1)!]??'Invalid value'};
}


export function normalizeConfiguration(document:Record<string,unknown>,where:(key:string)=>string,report:ReportIssue=rejectIssue()){
  let config:Record<string,unknown>={...DEFAULT_CONFIG,retention:{...DEFAULT_RETENTION}};
  const invalid=(key:string,reason:{name?:string;zh:string;en:string})=>{
    const location=where(reason.name?key+'.'+reason.name:key);
    report(reason,location,key);
    document=withConfigValue(document,key,undefined);
  };
  for(const field of CONFIG_FIELDS){
    const parts=field.key.split('.');
    for(let i=1;i<parts.length;i++){
      const prefix=parts.slice(0,i).join('.'),value=configValue(document,prefix);
      if(value!==undefined&&(!value||typeof value!=='object'||Array.isArray(value)||value instanceof Date))
        invalid(prefix,{zh:'必须是 TOML 表',en:'Use a TOML table'});
    }
    const value=configValue(document,field.key);if(value===undefined)continue;
    const checked=field.schema.safeParse(value);
    if(!checked.success){
      invalid(field.key,valueIssue(field,value,checked.error.issues[0]!));
      continue;
    }
    config=withConfigValue(config,field.internal,checked.data);
  }
  const unknown:string[][]=[];
  const matches=(field:ConfigField,parts:string[])=>parts.every((part,index)=>field.key.split('.')[index]===part);
  const walk=(value:Record<string,unknown>,prefix:string[]=[])=>{for(const [key,item]of Object.entries(value)){const parts=[...prefix,key];if(CONFIG_FIELDS.some(field=>matches(field,parts)&&field.key.split('.').length===parts.length))continue;if(CONFIG_FIELDS.some(field=>matches(field,parts))&&item&&typeof item==='object'&&!Array.isArray(item)&&!(item instanceof Date))walk(item as Record<string,unknown>,parts);else unknown.push(parts);}};walk(document);
  return{config:config as unknown as BridgeConfig,document,unknown};
}
