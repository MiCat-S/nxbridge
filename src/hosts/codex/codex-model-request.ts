import {fileWork,readBytesByFamily} from '../../shared/workload.js';
import path from 'node:path';
import {statSync} from 'node:fs';
import type { DatabaseSync } from 'node:sqlite';
import { createRequire } from 'node:module';
import type { TurnHealth } from '../../broker/health/turn-health.js';
import type {ImageAdmissionRejection} from '../../shared/image-admission.js';
import {providerCause} from '../../shared/provider-cause.js';
import {diagnosticReason,serviceError} from './codex-service-error.js';

export interface ModelRequestStatus {
  state:'retrying'|'failed'|'succeeded';kind:'http'|'auth'|'quota'|'network'|'timeout'|'request';
  statusCode?:number;at:number;source:'native-log'|'app-server';attempt?:number;blocking?:boolean;since?:number;
  imageRejection?:ImageAdmissionRejection;

  terminal?:true;
}

export function codexHttpStatus(error:unknown):number|undefined{
  const info=(error as {codexErrorInfo?:Record<string,{httpStatusCode?:number}>}|null)?.codexErrorInfo;
  return info?.httpConnectionFailed?.httpStatusCode??info?.responseStreamConnectionFailed?.httpStatusCode??
    info?.responseStreamDisconnected?.httpStatusCode??info?.responseTooManyFailedAttempts?.httpStatusCode;
}


export function codexLoginRejection(error:unknown):TurnHealth['loginRejection']{
  const status=codexHttpStatus(error);
  if(status===401||status===403)return status;
  if((error as {codexErrorInfo?:unknown}|null)?.codexErrorInfo==='unauthorized')return 'authentication_failed';
}


const imageCode=/^(?:invalid_(?:base64_)?image(?:_url|_format|_data|_size)?|unsupported_image(?:_format)?|image_too_(?:large|small))$/i;
const imageReasons=[
  /\b(?:invalid|malformed|unsupported|unrecognized|(?:does not|doesn't) (?:support|accept)|cannot (?:use|accept|process))\s+['"]?(?:input[_ -]?image|image_url|images?|vision inputs?)\b(?!\s+generation)/i,
  /\b(?:model (?:does not|doesn't) support vision|could not process (?:the )?images?)\b(?=\s*(?:[.!?,;:]|$))/i,
  /\binvalid content type[.:]\s*['"]?image_url['"]? is only supported by certain models\b/i,
  /\b(?:input[_ -]?image|image_url|images?|vision)(?:\s+(?:inputs?|format|data|type|content))?\s+(?:(?:is|are) )?(?:invalid|malformed|unsupported|not supported|too large|must be)\b/i,
  /\binvalid value:\s*['"](?:input_image|image_url)['"]|does not represent a valid image\b/i,
];

function imageFailure(status:unknown,reason:unknown,code?:unknown):ImageAdmissionRejection|undefined{
  if(status!==400&&status!==415&&status!==422)return;
  if(typeof code==='string'&&imageCode.test(code)||typeof reason==='string'&&imageReasons.some(test=>test.test(reason)))return{status};
}


interface ProviderError {message?:unknown;code?:unknown;type?:unknown;status?:unknown}
function providerError(value:{error?:unknown;detail?:unknown}|null):ProviderError|undefined{
  const error=value?.error;
  if(error&&typeof error==='object'&&!Array.isArray(error))
    return error as ProviderError;
  if(typeof error==='string')return{message:error};
  if(error==null&&typeof value?.detail==='string')return{message:value.detail};
}

export function codexImageRejection(error:unknown):ImageAdmissionRejection|undefined{
  if(!error||typeof error!=='object')return;
  const value=error as {message?:unknown;additionalDetails?:unknown;codexErrorInfo?:string|Record<string,{httpStatusCode?:number}>};
  const message=typeof value.message==='string'?value.message:'';
  const info=value.codexErrorInfo;
  if(info==='unauthorized')return;
  const fallback=/^unexpected status (\d{3})\b/i.exec(message);
  let status=codexHttpStatus(error)??(fallback?Number(fallback[1]):undefined);
  const causes:{message?:unknown;code?:unknown;inferred?:number}[]=[];
  for(const raw of [message,value.additionalDetails]){
    if(typeof raw!=='string')continue;
    const body=raw.split(/, (?:url|request id|cf-ray|auth error(?: code)?): /i,1)[0]!.trim();
    const start=body.indexOf('{');
    if(start>=0){
      try{
        const data=JSON.parse(body.slice(start)),cause=providerError(data);
        status??=data?.status??cause?.status;
        if(!cause)continue;

        const inferred=info==='other'&&start===0&&cause.type==='invalid_request_error'?400:undefined;
        causes.push({message:cause.message,code:cause.code,inferred});
      }catch{                       }
    }else causes.push({message:body});
  }

  for(const cause of causes){
    const rejected=imageFailure(status??(info==='badRequest'?400:cause.inferred),cause.message,cause.code);
    if(rejected)return rejected;
  }
}
interface LogRow {ts:number;ts_nanos:number;target:string;process_uuid:string;feedback_log_body:string}


export function modelRequestLog(row:LogRow,turnId:string,pid:number):ModelRequestStatus|undefined{
  if(row.target!=='codex_http_client::client'&&row.target!=='codex_core::session::turn')return;
  if(!row.process_uuid.startsWith('pid:'+pid+':'))return;
  const text=row.feedback_log_body,turns=[...text.matchAll(/\bturn(?:\.id|_id)="?([a-zA-Z0-9_-]+)/g)].map(match=>match[1]);
  if(!turns.length||turns.some(id=>id!==turnId))return;
  const at=row.ts*1000+Math.floor(row.ts_nanos/1e6);
  if(!Number.isFinite(at))return;

  if(row.target==='codex_core::session::turn'){
    const error=/(?:^|:\s*)Turn error:\s*(\{.*\})\s*$/s.exec(text);if(!error)return;
    try{
      const value=JSON.parse(error[1]!);
      const cause=providerError(value);
      if(value?.type!=='error'||!cause||!Number.isInteger(value.status)||value.status<400||value.status>=600)return;
      const imageRejection=imageFailure(value.status,cause.message,cause.code);
      return{state:'failed',kind:[401,403].includes(value.status)?'auth':value.status===429?'quota':'http',statusCode:value.status,at,source:'native-log',...(imageRejection?{imageRejection}:{})};
    }catch{return;}
  }
  if(row.target!=='codex_http_client::client'||!text.includes('api.path="/responses"'))return;
  const event=text.slice(text.lastIndexOf('}:')+2).split(/\b(?:headers|body)=/)[0]!;
  const status=/^\s*Request completed method=POST .*?\bstatus=(\d{3})\b/.exec(event);
  if(status){
    const code=Number(status[1]);if(code<200||code>=600)return;
    return{state:code<400?'succeeded':'retrying',kind:[401,403].includes(code)?'auth':code===429?'quota':'http',statusCode:code,at,source:'native-log'};
  }
  if(/^\s*Request failed\b/.test(event)){
    if(/\b(?:TimedOut|Timeout|is_timeout=true)\b/.test(event))return{state:'retrying',kind:'timeout',at,source:'native-log'};
    if(/\b(?:Connect|is_connect=true|ConnectionRefused|Dns)\b/.test(event))return{state:'retrying',kind:'network',at,source:'native-log'};
    return{state:'retrying',kind:'request',at,source:'native-log'};
  }
}

export const MODEL_LOG_INTERVAL_MS=5000;
const FULL_LOG_INTERVAL_MS=30000;

function logFile(file:string,passive:boolean):{identity?:string;generation?:string}{
  const main=statSync(file,{bigint:true,throwIfNoEntry:false});
  if(!main?.ino)return {};
  const identity=[main.dev,main.ino,main.birthtimeNs].join(':');

  if(!passive||process.platform==='win32')return {identity};
  const wal=statSync(file+'-wal',{bigint:true,throwIfNoEntry:false});
  if(wal&&!wal.ino)return {identity};
  return {identity,generation:[identity,main.size,main.mtimeNs,main.ctimeNs,wal?.dev,wal?.ino,wal?.size,wal?.mtimeNs,wal?.ctimeNs].join(':')};
}
function closeLog(db:DatabaseSync):void{
  try{db.close();}catch{                             }
}


function readLogWindow(db:DatabaseSync,sessionId:string,turnId:string,pid:number,previous='[]'){
  fileWork.codexLogQueries++;
  const rows=db.prepare(`SELECT e.id,e.ts,e.ts_nanos,b.target,b.process_uuid,
    CASE WHEN b.target IN ('codex_http_client::client','codex_core::session::turn') AND instr(b.process_uuid,?)=1
      THEN b.feedback_log_body END AS feedback_log_body
    FROM logs e LEFT JOIN logs b ON b.thread_id=e.thread_id AND b.id=CASE
      WHEN json_array(e.id,e.ts,e.ts_nanos) IN (SELECT value FROM json_each(?)) THEN NULL ELSE e.id END
    WHERE e.thread_id=? ORDER BY e.ts DESC,e.ts_nanos DESC,e.id DESC LIMIT 256`).iterate('pid:'+pid+':',previous,sessionId);
  let value:ModelRequestStatus|undefined;
  const keys:number[][]=[];
  for(const row of rows){
    if(row.feedback_log_body!=null){
      if(typeof row.feedback_log_body==='string')readBytesByFamily.codexLogsDb+=Buffer.byteLength(row.feedback_log_body);
      value=modelRequestLog(row as unknown as LogRow,turnId,pid);if(value)break;
    }
    if(typeof row.id==='number'&&typeof row.ts==='number'&&typeof row.ts_nanos==='number')keys.push([row.id,row.ts,row.ts_nanos]);
  }

  return {value,keys:keys.length>1?JSON.stringify(keys.slice(1)):undefined};
}

type LogProbe='passive'|'diagnostic'|'retry'|'failed'|'completed';
interface SkippedRows {identity:string;checkedAt:number;keys:string}
interface LogObservation {at:number;probe:LogProbe;value?:ModelRequestStatus;completedAt?:number;generation?:string;skipped?:SkippedRows}


export class CodexModelRequests {
  private cache=new Map<string,LogObservation>();
  private connections?:Map<string,DatabaseSync>;

  batch<T>(work:()=>T):T{
    if(this.connections)return work();
    const connections=this.connections=new Map<string,DatabaseSync>();
    try{return work();}
    finally{
      this.connections=undefined;
      for(const db of connections.values())closeLog(db);
    }
  }
  read(home:string,sessionId:string,turnId:string,pid:number,completedAt?:number,probe:LogProbe|'cached'|{progressAt:number}=completedAt===undefined?'diagnostic':'completed',explicit=false,until?:number):ModelRequestStatus|undefined{
    const key=JSON.stringify([home,sessionId,turnId,pid]),cached=this.cache.get(key),now=Date.now();

    if(probe==='cached'||until!==undefined&&now>=until)return cached?.value;
    if(typeof probe==='object'){

      if(!cached?.value||cached.value.at<probe.progressAt)return;
      if(cached.value.state==='succeeded')return cached.value;
      probe='diagnostic';
    }

    if(cached&&now>=cached.at){
      if(cached.completedAt!==undefined&&completedAt===cached.completedAt)return cached.value;
      const checkedAt=explicit&&cached.skipped?cached.skipped.checkedAt:cached.at;
      if(cached.completedAt===undefined&&now-checkedAt<MODEL_LOG_INTERVAL_MS&&(cached.probe===probe||probe==='passive'))return cached.value;
    }
    let db:DatabaseSync|undefined,value:ModelRequestStatus|undefined,settled:number|undefined,generation:string|undefined,skipped:SkippedRows|undefined;
    try{
      const file=path.join(home,'logs_2.sqlite');
      const info=logFile(file,probe==='passive');
      generation=info.generation;
      if(generation&&cached?.generation===generation&&now>=cached.at&&now-(cached.skipped?.checkedAt??cached.at)<FULL_LOG_INTERVAL_MS&&
        (!cached.value||cached.value.state==='succeeded'))return cached.value;
      const previous=!explicit&&cached?.probe===probe&&now>=cached.at&&cached.skipped&&cached.skipped.identity===info.identity&&
        now-cached.skipped.checkedAt<FULL_LOG_INTERVAL_MS?cached.skipped:undefined;
      const {DatabaseSync}=createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite');
      db=this.connections?.get(home)??new DatabaseSync(file,{readOnly:true,timeout:50});
      this.connections?.set(home,db);
      const result=readLogWindow(db,sessionId,turnId,pid,previous?.keys);
      value=result.value;

      if(completedAt!==undefined){
        if(now-completedAt>=MODEL_LOG_INTERVAL_MS)settled=completedAt;
      }else if(info.identity&&result.keys)skipped={identity:info.identity,checkedAt:previous?.checkedAt??now,keys:result.keys};
    }catch{generation=undefined;}finally{if(db&&!this.connections)closeLog(db);}
    this.cache.delete(key);
    if(this.cache.size>=64){

      let oldest=this.cache.keys().next().value!;
      for(const [id,entry] of this.cache)if(entry.completedAt!==undefined||!entry.value||entry.value.state==='succeeded'){oldest=id;break;}
      this.cache.delete(oldest);
    }
    this.cache.set(key,{at:now,probe,value,completedAt:settled,generation,skipped});
    return value;
  }
}

export function providerBlocked(health:TurnHealth|undefined):boolean{
  const request=health?.modelRequest;
  return !!request&&request.state==='retrying'&&request.at>=health!.lastProgressAt&&!['ready','failed','needsHuman'].includes(health!.state)&&!health!.tools.length;
}
export function withModelRequest(health:TurnHealth,request:ModelRequestStatus|undefined):TurnHealth{
  if(!request)return health;
  const result:TurnHealth={...health,modelRequest:{...request,...(request.state==='failed'?{terminal:true}:{}),
    state:request.state!=='retrying'?request.state:health.state==='failed'||request.at<health.lastProgressAt||health.state==='ready'?'failed':'retrying'}};

  if(health.state==='failed'&&request.state==='failed'&&(request.statusCode===401||request.statusCode===403))result.loginRejection=request.statusCode;
  if(result.loginRejection){
    if(result.imageRejection)result.error=typeof result.loginRejection==='number'?'HTTP '+result.loginRejection:result.loginRejection;
    delete result.imageRejection;
    delete result.bridgeImagesPaused;
  }else{
    if(!result.imageRejection&&health.state==='failed'&&request.state==='failed'&&request.imageRejection)result.imageRejection=request.imageRejection;
    if(result.imageRejection)result.error='模型服务拒绝了图片输入';
  }
  result.modelRequest!.blocking=providerBlocked(result);return result;
}
export function modelRequestText(request:ModelRequestStatus):string{
  const cause=request.kind==='auth'?'模型服务拒绝了登录凭据':request.kind==='quota'?'模型服务限流或额度不足':request.statusCode&&request.statusCode>=500&&request.state==='retrying'?`模型服务暂时不可用（返回 ${request.statusCode}）`:request.statusCode?`模型服务返回 ${request.statusCode}`:request.kind==='timeout'?'模型请求超时':request.kind==='request'?'模型请求失败':'连不上模型服务';
  return `${cause}，${request.state==='failed'?'本轮已停止':request.state==='succeeded'?'最近请求已成功':'正在等待重试'}（最近一次 ${new Date(request.at).toLocaleTimeString('zh-CN',{hour12:false})}）`;
}

type ModelHealth=Pick<TurnHealth,'state'|'modelRequest'|'error'|'imageRejection'|'bridgeImagesPaused'>;


export function codexImageFailure(pause:boolean,open?:string){
  return {
    zh:'模型服务拒收了图片输入。'+(pause?
      'nxbridge 已停止往这个会话发新图片（只针对当前模型和服务），文字和图片引用照常送达。为避免误删新内容，没有自动撤回。'+
      '会话记录里的旧图片还会随历史再次发送，所以可能继续失败。请'+
      (open?'在你能看到并输入的终端窗口里运行 '+open+' 打开原会话，用 /model':'在原会话里用 /model')+
      ' 换一个能接收这些图片的模型，看一眼进度再继续。没有合适的模型就等服务恢复。':
      '会话记录里的旧图片还会随历史再次发送。'),
    en:'The model service rejected image input. '+(pause?
      'nxbridge paused new inline images for this session on this model and provider. Text and image refs are still delivered. No automatic rollback, which could delete new work. '+
      'Earlier images are resent with history, so turns may keep failing. The user can '+
      (open?'open the original session with '+open+' in a terminal window they can see and type in, then use /model':'use /model in the original session')+
      ' to pick a model that accepts these images, check progress and continue. If none is available, wait for service recovery.':
      'Earlier images may be resent with history.'),
    failed:true,
  };
}


export function codexImageNotice(pause:boolean):string{
  return codexImageFailure(pause).en+' Do not resend or request a retry. Take over urgent work.'+
    (pause?' Recovery needs the user. Their status row has the steps, so mention it only if asked.':' Tell the user to check the original Codex window.');
}


export function failureStatus(health:ModelHealth|undefined){
  const request=health?.modelRequest?.state==='failed'?health.modelRequest:undefined;
  const rejected=serviceError(health?.error);
  const status=request?request.statusCode:rejected?.status;
  const kind=status===429?'quota':status===401||status===403?'auth':request?.kind??(status?'http':undefined);
  const matched=!rejected?.status||status===rejected.status;
  const detail=kind==='http'&&matched?rejected?.message:undefined;
  const error=!kind?(rejected?rejected.message:diagnosticReason(health?.error,300)):undefined;
  return{status,kind,type:matched?rejected?.type:undefined,detail,error};
}

export function providerStatusCause(health:ModelHealth|undefined):{zh:string;en:string;failed:boolean}|undefined{
  const request=health?.modelRequest;
  if(health?.state!=='failed'){
    if(request?.state==='retrying'&&request.blocking===true)return{...providerCause(request),failed:false};
    if(health?.state===undefined&&request?.state==='failed'&&request.blocking===true)return{...providerCause(request),failed:true};
    return;
  }
  if(health.bridgeImagesPaused&&health.imageRejection)return codexImageFailure(true);
  const {status,kind,detail,error}=failureStatus(health);
  if(status&&detail&&/requires a newer version of Codex/i.test(detail))return{
    zh:`模型服务返回 ${status}，说当前模型要求更新版本的 Codex；持续出现就需要升级 Codex 或换用其他模型`,
    en:`model service returned ${status}: this model requires a newer Codex version; update Codex or change models if it persists`,failed:true,
  };
  if(kind==='http'&&status&&(detail||status>=500))return{
    zh:`模型服务返回 ${status}`+(detail?'：'+detail:''),
    en:`model service returned ${status}`+(detail?': '+detail:''),failed:true,
  };
  if(kind)return{...providerCause({kind,statusCode:status}),failed:true};
  return{zh:error?.slice(0,240)||'原因未知',en:error?.slice(0,240)||'cause unknown',failed:true};
}
