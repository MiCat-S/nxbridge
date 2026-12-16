import {redactDiagnosticText} from '../../shared/diagnostic-redaction.js';

interface ServiceError {status?:number;type?:string;code?:string|number;message?:string}


const metadata=/\b(?:url|uri|host|headers?|body|authorization|cookie|(?:api[ _-]?)?key|token|secret|password|(?:(?:request|trace|(?:cch[_ -])?session|ray)[_ -]?)?id|x-[\w-]{1,64}|[\w-]{1,64}[_-](?:token|key|secret|id|cookie|password))["']?\s*[:：=]/i;
const privateValue=/\b(?:bearer|basic)\s+\S|\b(?:[a-z][\w+.-]{0,31}:\/\/|www\.|sk[-_]|eyJ[\w-]*\.[\w-]+\.)|\b[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}/i;

export function diagnosticReason(value:unknown,limit:number):string|undefined{
  if(typeof value!=='string')return;
  const text=value.slice(0,limit+256).replace(/[\s\p{Cc}\p{Cf}]+/gu,' ').trim();
  const prefix=text.split(metadata,1)[0]!.split(privateValue,1)[0]!;
  const reason=prefix===text?text:prefix.replace(/[\s,，;；(（["']+$/,'');

  if(!reason||/^\[|[<>{}@]|\[已隐藏\]|[a-z\d_+/=-]{32,}|\/\/|(?:\d+\.){3}\d+|\b[\w-]+\.[a-z]{2,}\b/i.test(reason)||redactDiagnosticText(reason)!==reason)return;
  return reason.slice(0,limit).replace(/[\uD800-\uDBFF]$/,'');
}

const httpError=(value:unknown):value is number=>typeof value==='number'&&Number.isInteger(value)&&value>=400&&value<=599;
const diagnosticCode=(value:unknown)=>typeof value==='string'&&/^[a-z][a-z_0-9]{0,63}$/i.test(value)?value:undefined;


export function serviceError(error:string|undefined):ServiceError|undefined{
  if(!error)return;
  const native=/^\s*unexpected status ([45]\d\d)\b/i.exec(error);
  const api=/^\s*API Error:\s*([45]\d\d)\b\s*:?\s*(?=\{)/i.exec(error);
  let status=native||api?Number((native??api)![1]):undefined,message:unknown,type:string|undefined,code:string|number|undefined;
  const body=native?/^[^:,\r\n]*:\s*([\s\S]*)$/.exec(error)?.[1]??'':error.slice(api?.[0].length??0).trimStart();
  const start=body.indexOf('{');
  if(native&&start<0)message=body;
  else{

    if(start<0||start>0&&!/^[^<>{}\[\]\r\n]+[:：]\s*$/.test(body.slice(0,start)))return native?{status}:undefined;

    const end=body.lastIndexOf('}')+1;
    const suffix=body.slice(end).trimStart().replace(/^[,，(（]\s*/,'');
    if(!end||suffix&&suffix.search(metadata)!==0)return{status};
    try{
      const value=JSON.parse(body.slice(start,end));
      const inner=value?.status??value?.error?.status;
      if(httpError(inner)){
        if(status&&status!==inner)return{status};
        status=inner;
      }
      message=value?.error?.message??value?.message;
      type=diagnosticCode(value?.error?.type);
      const rawCode=value?.error?.code??value?.code;
      code=Number.isSafeInteger(rawCode)?rawCode:diagnosticCode(rawCode);
    }catch{return{status};}
  }
  const detail=diagnosticReason(message,140);
  return{status,type,code,message:detail&&!/^(?:[45]\d\d\s+)?(?:Service Unavailable|Bad Gateway|Internal Server Error|Gateway Timeout)[.!]?$/i.test(detail)?detail:undefined};
}


export function codexTurnError(message:unknown,httpStatus?:number):string|undefined{
  const error=typeof message==='string'?serviceError(message):undefined;
  if(!error&&!httpError(httpStatus))return diagnosticReason(message,1200);
  const status=httpError(httpStatus)?httpStatus:error?.status;
  const mismatch=error?.status!==undefined&&status!==error.status;
  const detail=mismatch||status&&[401,403,429].includes(status)?undefined:error?.message;
  if(!status&&!detail&&!error?.code&&!error?.type)return;
  return JSON.stringify({status,error:{type:error?.type,code:error?.code,message:detail}});
}
