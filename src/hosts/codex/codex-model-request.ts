import path from 'node:path';
import {statSync} from 'node:fs';
import type { DatabaseSync } from 'node:sqlite';
import { createRequire } from 'node:module';
import type { TurnHealth } from '../../broker/health/turn-health.js';
import {imageAdmissionRejection, type ImageAdmissionRejection} from '../../shared/image-admission.js';
import {providerCause} from '../../shared/provider-cause.js';
import {redactDiagnosticText} from '../../shared/diagnostic-redaction.js';

export interface ModelRequestStatus {
  state:'retrying'|'failed'|'succeeded';kind:'http'|'auth'|'quota'|'network'|'timeout'|'request';
  statusCode?:number;at:number;source:'native-log'|'app-server';attempt?:number;blocking?:boolean;since?:number;
  imageRejection?:ImageAdmissionRejection;
}

function codexHttpStatus(error:unknown):number|undefined{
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

function logGeneration(file:string):string|undefined{
  const part=(name:string)=>{
    const stat=statSync(name,{bigint:true,throwIfNoEntry:false});
    if(!stat)return '';
    if(stat.ino)return [stat.dev,stat.ino,stat.size,stat.mtimeNs,stat.ctimeNs].join(':');
  };
  const main=part(file),wal=part(file+'-wal');
  if(main&&wal!==undefined)return main+'/'+wal;
}
function closeLog(db:DatabaseSync):void{
  try{db.close();}catch{                             }
}
type LogProbe='passive'|'diagnostic'|'retry'|'failed'|'completed';
interface LogObservation {at:number;probe:LogProbe;value?:ModelRequestStatus;completedAt?:number;generation?:string}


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
  read(home:string,sessionId:string,turnId:string,pid:number,completedAt?:number,probe:LogProbe|{progressAt:number}=completedAt===undefined?'diagnostic':'completed'):ModelRequestStatus|undefined{
    const key=JSON.stringify([home,sessionId,turnId,pid]),cached=this.cache.get(key),now=Date.now();
    if(typeof probe==='object'){

      if(!cached?.value||cached.value.at<probe.progressAt)return;
      if(cached.value.state==='succeeded')return cached.value;
      probe='diagnostic';
    }

    if(cached&&now>=cached.at){
      if(cached.completedAt!==undefined&&completedAt===cached.completedAt)return cached.value;
      if(cached.completedAt===undefined&&now-cached.at<MODEL_LOG_INTERVAL_MS&&(cached.probe===probe||probe==='passive'))return cached.value;
    }
    let db:DatabaseSync|undefined,value:ModelRequestStatus|undefined,settled:number|undefined,generation:string|undefined;
    try{
      const file=path.join(home,'logs_2.sqlite');

      if(probe==='passive'&&process.platform!=='win32'){
        generation=logGeneration(file);
        if(generation&&cached?.generation===generation&&now>=cached.at&&now-cached.at<30000&&
          (!cached.value||cached.value.state==='succeeded'))return cached.value;
      }
      const {DatabaseSync}=createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite');
      db=this.connections?.get(home)??new DatabaseSync(file,{readOnly:true,timeout:50});
      this.connections?.set(home,db);

      const rows=db.prepare(`SELECT ts,ts_nanos,target,process_uuid,
        CASE WHEN target IN ('codex_http_client::client','codex_core::session::turn') AND instr(process_uuid,?)=1
          THEN feedback_log_body END AS feedback_log_body
        FROM logs WHERE thread_id=? ORDER BY ts DESC,ts_nanos DESC,id DESC LIMIT 256`).iterate('pid:'+pid+':',sessionId);
      for(const row of rows){
        if(row.feedback_log_body==null)continue;
        value=modelRequestLog(row as unknown as LogRow,turnId,pid);if(value)break;
      }

      if(completedAt!==undefined&&now-completedAt>=MODEL_LOG_INTERVAL_MS)settled=completedAt;
    }catch{generation=undefined;}finally{if(db&&!this.connections)closeLog(db);}
    this.cache.delete(key);
    if(this.cache.size>=64){

      let oldest=this.cache.keys().next().value!;
      for(const [id,entry] of this.cache)if(entry.completedAt!==undefined||!entry.value||entry.value.state==='succeeded'){oldest=id;break;}
      this.cache.delete(oldest);
    }
    this.cache.set(key,{at:now,probe,value,completedAt:settled,generation});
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
  const cause=request.kind==='auth'?'模型服务拒绝了登录凭据':request.kind==='quota'?'模型服务限流或额度不足':request.statusCode&&request.statusCode>=500?`模型服务暂时不可用（返回 ${request.statusCode}）`:request.statusCode?`模型服务返回 ${request.statusCode}`:request.kind==='timeout'?'模型请求超时':request.kind==='request'?'模型请求失败':'连不上模型服务';
  return `${cause}，${request.state==='failed'?'本轮已停止':request.state==='succeeded'?'最近请求已成功':'正在等待重试'}（最近一次 ${new Date(request.at).toLocaleTimeString('zh-CN',{hour12:false})}）`;
}

type ModelHealth=Pick<TurnHealth,'state'|'modelRequest'|'error'>;


function serviceRejection(error:string|undefined){
  const start=error?.indexOf('{')??-1;
  if(start<0)return;
  try{
    const value=JSON.parse(error!.slice(start));
    const status=value?.status??value?.error?.status;
    if(!Number.isInteger(status)||status<400||status>599)return;
    const message=value?.error?.message??value?.message;
    return{status,newerClient:typeof message==='string'&&/requires a newer version of Codex/i.test(message)};
  }catch{return;}
}

export function providerStatusCause(health:ModelHealth|undefined):{zh:string;en:string;failed:boolean}|undefined{
  const request=health?.modelRequest;
  if(health?.state!=='failed'){
    if(request?.state==='retrying'&&request.blocking===true)return{...providerCause(request),failed:false};
    if(health?.state===undefined&&request?.state==='failed'&&request.blocking===true)return{...providerCause(request),failed:true};
    return;
  }
  const rejection=serviceRejection(health.error);
  if(rejection?.newerClient)return{
    zh:`模型服务返回 ${rejection.status}，说当前模型要求更新版本的 Codex；持续出现就需要升级 Codex 或换用其他模型`,
    en:`model service returned ${rejection.status}: this model requires a newer Codex version; update Codex or change models if it persists`,failed:true,
  };
  if(request?.state==='failed')return{...providerCause(request),failed:true};
  if(rejection){
    const statusCode=rejection.status,kind=statusCode===429?'quota':[401,403].includes(statusCode)?'auth':'http';
    return{...providerCause({kind,statusCode}),failed:true};
  }
  const detail=health.error&&redactDiagnosticText(health.error).replace(/\s+/g,' ').trim().slice(0,240);
  return{zh:detail||'原因未知',en:detail||'cause unknown',failed:true};
}
