import {closeSync,fstatSync,openSync,readSync} from 'node:fs';
import path from 'node:path';

const TAIL_BYTES=64*1024;
const MAX_RESET_SECONDS=(8_640_000_000_000_000-30_000)/1000;

export function claudeResetMillis(seconds:unknown):number|undefined{
  if(typeof seconds==='number'&&Number.isInteger(seconds)&&seconds>0&&seconds<=MAX_RESET_SECONDS)return seconds*1000;
}

export function claudeTranscriptQuota(file:string,sessionId:string,errorId:string):{resetAt?:number}|undefined{
  if(!path.isAbsolute(file)||path.basename(file)!==sessionId+'.jsonl')return;
  let fd:number;
  try{fd=openSync(file,'r');}
  catch(error){if((error as NodeJS.ErrnoException).code==='ENOENT')return;throw error;}
  try{
    const size=fstatSync(fd).size,offset=Math.max(0,size-TAIL_BYTES),bytes=Buffer.alloc(size-offset);
    const length=readSync(fd,bytes,0,bytes.length,offset),lines=bytes.toString('utf8',0,length).split('\n');
    if(offset)lines.shift();
    for(const line of lines.reverse()){
      if(!line.includes(errorId))continue;
      let row;
      try{row=JSON.parse(line);}catch(error){if(error instanceof SyntaxError)continue;throw error;}
      if(row?.uuid!==errorId||row.type!=='assistant'||row.sessionId!==sessionId||row.isSidechain)continue;
      if(row.apiError!=='usage_limit_reached'||row.isApiErrorMessage!==true)return {};
      return {resetAt:claudeResetMillis(row.apiErrorParams?.rate_limit_info?.resetsAt)??claudeResetMillis(row.quotaLimits?.resetsAt)};
    }
  }finally{closeSync(fd);}
}
