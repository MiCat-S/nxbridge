import {lstatSync,readdirSync,unlinkSync} from 'node:fs';
import path from 'node:path';
import {z} from 'zod';
import {atomicJson,readJson,sameDirectory} from '../../shared/files.js';
import type {AgyNativeReplyReceipt,AgyPromptReceipt} from './contracts.js';
import type {AgyCustodySnapshot} from './custody.js';
import type {AgyNativeHolder} from './holder-transport-native.js';
import type {AgyHolderDescriptor} from './holder-transport-channel.js';
import {scopeSchema,unavailable} from './holder-process-record.js';
import {stopReasonOf} from './protocol.js';
import {scopeKey} from './runtime-record.js';

const prefix='agy-results-';
const fileFor=(home:string,generation:string)=>path.join(home,'run',prefix+z.uuid().parse(generation)+'.json');
const number=z.number().int().nonnegative();
const archive=z.object({
  version:z.literal(1),home:z.string(),scope:scopeSchema,generation:z.uuid(),sessionId:z.string().min(1).optional(),
  lease:number,ack:number,issued:number,lastCommand:number,
  prompts:z.array(z.object({id:number,producedOutput:z.boolean(),modelResponse:z.literal(true).optional(),stopReason:z.string().optional(),rejected:z.boolean()})),
  replies:z.array(z.object({id:number,requestSeq:number,written:z.boolean()})),
});
type Archive=z.infer<typeof archive>;


export function agyUninstalled(home:string):boolean|undefined{
  try{return readJson<{disabled?:boolean}>(path.join(home,'setup-state.json')).disabled===true;}
  catch{return;}
}


export function archiveIfDisabled(d:AgyHolderDescriptor,native:AgyNativeHolder):boolean{
  const {home,scope,generation}=d;
  const run=path.join(home,'run');
  if(!agyUninstalled(home))return false;
  if(!lstatSync(run,{throwIfNoEntry:false}))return true;
  const {lease,ack,issued,lastCommand}=native.stream.state;
  const row:Archive={version:1,home,scope,generation,sessionId:native.sessionId,lease,ack,issued,lastCommand,prompts:[],replies:[]};
  for(const event of native.stream.unconfirmed()){
    if(event.kind==='inbound')continue;
    for(const command of event.kind==='exit'?event.commands:[event.command]){
      const {id,producedOutput}=command;
      if(command.kind==='prompt'&&event.kind!=='written'){
        const stopReason=event.kind==='result'?stopReasonOf(event.value.result):undefined;
        const rpc=event.kind==='result'?event.value.error?.rpc?.rpcCode:undefined;
        row.prompts.push({id,producedOutput,modelResponse:command.modelResponse,stopReason,rejected:!command.activity&&(rpc===-32601||rpc===-32602)});
      }
      if(command.kind==='reply')row.replies.push({id,requestSeq:command.requestSeq,written:event.kind==='written'});
    }
  }

  try{atomicJson(fileFor(home,generation),row);}
  catch(error){if((error as NodeJS.ErrnoException).code!=='ENOENT'||lstatSync(run,{throwIfNoEntry:false}))throw error;}
  return true;
}


export function terminalResults(home:string,snapshot:AgyCustodySnapshot){
  const {generation,scope,sessionId}=snapshot,file=fileFor(home,generation);
  const stat=lstatSync(file,{throwIfNoEntry:false});
  if(!stat)return;
  if(!stat.isFile()||process.platform!=='win32'&&(stat.uid!==process.getuid!()||(stat.mode&0o077)!==0))throw unavailable();
  const row=archive.parse(readJson(file));

  const unopened=!row.sessionId&&!row.prompts.length&&!row.replies.length&&!snapshot.prompt&&!snapshot.requests.length;
  if(row.generation!==generation||scopeKey(row.scope)!==scopeKey(scope)||!sameDirectory(row.home,home)||
    sessionId&&sessionId!==row.sessionId&&!unopened||row.ack>snapshot.ack||row.issued<snapshot.ack)throw unavailable();
  const missing=(id:number)=>id===row.lastCommand+1;
  return{
    sessionId:row.sessionId,
    prompt(id:number):AgyPromptReceipt{
      if(missing(id))return{state:'not_submitted',code:'agy_not_received'};
      const result=row.prompts.find(prompt=>prompt.id===id);
      const stopReason=stopReasonOf(result);
      if(stopReason)return{state:'observed',stopReason,producedOutput:result?.producedOutput,...(result?.modelResponse?{modelResponse:true as const}:{})};
      if(result?.rejected)return{state:'not_processed',code:'agy_not_processed'};
      return{state:'unknown',code:'agy_disconnected',producedOutput:result?.producedOutput};
    },
    reply(id:number,key:string):AgyNativeReplyReceipt{
      if(missing(id))return{state:'not_submitted',code:'agy_not_received'};
      const written=row.replies.some(reply=>reply.id===id&&key===generation+'-'+reply.requestSeq&&reply.written);
      return written?{state:'submitted'}:{state:'unknown',code:'agy_disconnected'};
    },
    remove:()=>unlinkSync(file),
  };
}


export function pruneTerminalResults(home:string,retained:(generation:string)=>boolean):void{
  const run=path.join(home,'run');
  if(!lstatSync(run,{throwIfNoEntry:false}))return;
  for(const file of readdirSync(run)){
    if(!file.startsWith(prefix)||!file.endsWith('.json'))continue;
    const generation=file.slice(prefix.length,-5);
    if(z.uuid().safeParse(generation).success&&!retained(generation))unlinkSync(path.join(run,file));
  }
}
