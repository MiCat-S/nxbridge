import path from 'node:path';
import {z} from 'zod';
import {connectLocalRpc} from '../../ipc/ipc.js';
import {generationFormat,processIdentity} from '../../process/process.js';
import {bridgeHome} from '../../shared/local-paths.js';
import {remainingTime} from '../../shared/time-budget.js';
import {BOOTSTRAP_ENV,BOOTSTRAP_MS,bootstrapTicket} from './holder-process.js';
import {agyHolderBuild,authorized,brokerSchema,publishHolder,requireHolderRecord,scopeSchema,unavailable} from './holder-process-record.js';
import {serveAgyHolder} from './holder-transport.js';
import {openAgyStdio} from './stdio.js';

const settings=z.object({
  recordId:z.uuid(),generation:z.uuid(),scope:scopeSchema,buildId:z.string().min(1),
  broker:brokerSchema,token:z.string().regex(/^[0-9a-f]{64}$/),
  launch:z.object({
    executable:z.string().refine(path.isAbsolute),prefix:z.array(z.string()).optional(),cwd:z.string().refine(path.isAbsolute),
    env:z.record(z.string(),z.string()),addDirs:z.array(z.string()).optional(),args:z.array(z.string()).optional(),
  }),
});

function takeTicket(){
  const input=process.env[BOOTSTRAP_ENV];
  delete process.env[BOOTSTRAP_ENV];
  try{return bootstrapTicket.parse(JSON.parse(input??''));}catch{throw unavailable();}
}


export async function runAgyHolder():Promise<void>{
  const {address,secret}=takeTicket(),home=bridgeHome(),deadline=performance.now()+BOOTSTRAP_MS;
  const budget=()=>remainingTime(deadline,BOOTSTRAP_MS);
  const self=await processIdentity(process.pid,{deadline});
  const holder={pid:self.pid,startedAt:self.startedAt,generationFormat};
  const channel=await connectLocalRpc(address,secret,budget());
  let wire:Awaited<ReturnType<typeof openAgyStdio>>|undefined;
  let server:Awaited<ReturnType<typeof serveAgyHolder>>|undefined;
  let unpublish:(()=>void)|undefined,orphan:NodeJS.Timeout|undefined;
  let terminate:(()=>void)|undefined;
  try{
    const result=settings.safeParse(await channel.request('configure',holder,{timeout:budget()}));
    if(!result.success)throw unavailable();
    const {recordId,generation,scope,buildId,broker,token,launch}=result.data;
    if(agyHolderBuild()!==buildId)throw unavailable();
    requireHolderRecord(home,recordId,generation,holder);
    const authorize=()=>{
      budget();
      if(channel.closed||!authorized(home,broker))throw unavailable();
    };

    wire=await openAgyStdio({...launch,home,authorize});
    const identity=await processIdentity(wire.child.pid!,{deadline});
    if(wire.closed||identity.parentPid!==holder.pid)throw unavailable();
    const native={pid:identity.pid,startedAt:identity.startedAt,generationFormat};
    const descriptor={home,generation,scope,buildId,token,holder,native};
    let finish!:()=>void,fail!:(error:unknown)=>void,accepted=false;
    const closed=new Promise<void>((resolve,reject)=>{finish=resolve;fail=reject;});
    authorize();
    server=await serveAgyHolder({...descriptor,wire,authorize:owner=>authorized(home,owner),onClosed:finish,
      accepted:()=>{accepted=true;clearTimeout(orphan);}});
    if(process.platform!=='win32'){

      terminate=()=>{void server!.close().catch(fail);};
      process.on('SIGTERM',terminate);
      process.on('SIGINT',terminate);
    }
    authorize();
    unpublish=publishHolder(descriptor,recordId);

    if(!accepted)orphan=setTimeout(()=>{if(!accepted)void server!.close().catch(fail);},BOOTSTRAP_MS);
    await channel.request('ready',native,{timeout:budget()}).catch(()=>{});
    channel.close();
    await closed;
  }catch{
    if(server)await server.close();
    else await wire?.close();
    throw unavailable();
  }finally{
    if(terminate){process.off('SIGTERM',terminate);process.off('SIGINT',terminate);}
    clearTimeout(orphan);
    channel.close();
    unpublish?.();
  }
}
