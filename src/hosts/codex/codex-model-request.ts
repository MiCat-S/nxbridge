import path from 'node:path';
import {statSync} from 'node:fs';
import type { DatabaseSync } from 'node:sqlite';
import { createRequire } from 'node:module';
import type { TurnHealth } from '../../broker/health/turn-health.js';
import {imageAdmissionRejection, type ImageAdmissionRejection} from '../../shared/image-admission.js';
import {providerCause} from '../../shared/provider-cause.js';
import {diagnosticReason,serviceError} from './codex-service-error.js';

export interface ModelRequestStatus {
  state:'retrying'|'failed'|'succeeded';kind:'http'|'auth'|'quota'|'network'|'timeout'|'request';
  statusCode?:number;at:number;source:'native-log'|'app-server';attempt?:number;blocking?:boolean;since?:number;
  imageRejection?:ImageAdmissionRejection;
}

export function codexHttpStatus(error:unknown):number|undefined{
  const info=(error as {codexErrorInfo?:Record<string,{httpStatusCode?:number}>}|null)?.codexErrorInfo;
  return info?.httpConnectionFailed?.httpStatusCode??info?.responseStreamConnectionFailed?.httpStatusCode??
    info?.responseStreamDisconnected?.httpStatusCode??info?.responseTooManyFailedAttempts?.httpStatusCode;
}


export function codexLoginRejection(error:unknown):TurnHealth['loginRejection']{
  if(codexHttpStatus(error)===401)return 401;
  if((error as {codexErrorInfo?:unknown}|null)?.codexErrorInfo==='unauthorized')return 'authentication_failed';
}

export function codexImageRejection(error:unknown):ImageAdmissionRejection|undefined{
  if(!error||typeof error!=='object')return;
  const value=error as {message?:unknown;additionalDetails?:unknown};
  const message=typeof value.message==='string'?value.message:'';
  const details=typeof value.additionalDetails==='string'?value.additionalDetails:'';
  const status=codexHttpStatus(error)??Number(/^unexpected status (400|415|422)\b/i.exec(message)?.[1]);
  return imageAdmissionRejection(status,message+' '+details);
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
      if(value?.type!=='error'||!value.error||typeof value.error!=='object'||Array.isArray(value.error)||!Number.isInteger(value.status)||value.status<400||value.status>=600)return;
      const imageRejection=imageAdmissionRejection(value.status,value.error.message);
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
  read(home:string,sessionId:string,turnId:string,pid:number,completedAt?:number,probe:LogProbe|{progressAt:number}=completedAt===undefined?'diagnostic':'completed',explicit=false):ModelRequestStatus|undefined{
    const key=JSON.stringify([home,sessionId,turnId,pid]),cached=this.cache.get(key),now=Date.now();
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
  const result:TurnHealth={...health,modelRequest:{...request,state:request.state!=='retrying'?request.state:health.state==='failed'||request.at<health.lastProgressAt||health.state==='ready'?'failed':'retrying'}};

  if(health.state==='failed'&&request.state==='failed'&&request.statusCode===401)result.loginRejection=401;
  if(!result.imageRejection&&health.state==='failed'&&request.state==='failed'&&request.imageRejection)result.imageRejection=request.imageRejection;
  result.modelRequest!.blocking=providerBlocked(result);return result;
}
export function modelRequestText(request:ModelRequestStatus):string{
  const cause=request.kind==='auth'?'模型服务拒绝了登录凭据':request.kind==='quota'?'模型服务限流或额度不足':request.statusCode&&request.statusCode>=500&&request.state==='retrying'?`模型服务暂时不可用（返回 ${request.statusCode}）`:request.statusCode?`模型服务返回 ${request.statusCode}`:request.kind==='timeout'?'模型请求超时':request.kind==='request'?'模型请求失败':'连不上模型服务';
  return `${cause}，${request.state==='failed'?'本轮已停止':request.state==='succeeded'?'最近请求已成功':'正在等待重试'}（最近一次 ${new Date(request.at).toLocaleTimeString('zh-CN',{hour12:false})}）`;
}

type ModelHealth=Pick<TurnHealth,'state'|'modelRequest'|'error'>;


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
