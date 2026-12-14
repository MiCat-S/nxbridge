import {closeSync,fstatSync,lstatSync,openSync,readSync,readdirSync} from 'node:fs';
import path from 'node:path';
import {claudePtyHistoryMatches} from './claude-resume.js';


const initialMetadata=new Set(['custom-title','agent-name','agent-color','agent-setting','permission-mode']);
export function emptyClaudeHistory(configHome:string,sessionId:string,transcript?:string):string|undefined{
  if(!/^[a-f0-9-]{36}$/i.test(sessionId))return;
  const projects=path.join(configHome,'projects');
  try{
    let file:string|undefined;
    for(const dir of readdirSync(projects,{withFileTypes:true})){
      if(!dir.isDirectory())continue;
      const candidate=path.join(projects,dir.name,sessionId+'.jsonl');
      const info=lstatSync(candidate,{throwIfNoEntry:false});
      if(!info)continue;
      if(file||!info.isFile()||info.size>64*1024)return;
      file=candidate;
    }
    if(!file||!claudePtyHistoryMatches(file,transcript??file,configHome,sessionId))return;
    const fd=openSync(file,'r');
    try{
      const info=fstatSync(fd);
      if(!info.isFile()||info.size>64*1024)return;
      const data=Buffer.alloc(info.size);
      if(readSync(fd,data,0,data.length,0)!==data.length||fstatSync(fd).size!==data.length)return;
      const body=data.toString('utf8');
      if(body&&!body.endsWith('\n'))return;
      for(const line of body.split('\n')){
        if(!line.trim())continue;
        const row=JSON.parse(line);
        if(!initialMetadata.has(row?.type)||row.sessionId!==sessionId)return;
      }
      return JSON.stringify([file,info.dev,info.ino,info.mtimeMs,body]);
    }finally{closeSync(fd);}
  }catch{return;}
}
