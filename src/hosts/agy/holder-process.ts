import {spawn} from 'node:child_process';
import {randomBytes} from 'node:crypto';
import type {Socket} from 'node:net';
import path from 'node:path';
import {z} from 'zod';
import {socketDirectory} from '../../ipc/home.js';
import {localRpcServer} from '../../ipc/ipc.js';
import {cleanInstanceEnvironment} from '../../process/environment.js';
import {processOwnershipEnvironment,rememberOwnedChild,type OwnedProcessRecord} from '../../process/owned-processes.js';
import {generationFormat} from '../../process/process.js';
import type {OwnedIdentity} from '../../process/process-stop.js';
import {launchIndependentWindows} from '../../process/windows/windows-background.js';
import {CLI_PATH} from '../../shared/package-location.js';
import {remainingTime} from '../../shared/time-budget.js';
import type {AgyMemberScope} from './contracts.js';
import {agyHolderBroker,agyHolderBuild,authorized,identitySchema,launchId,sameIdentity,scopeSchema,unavailable,type AgyHolderDescriptor} from './holder-process-record.js';
import type {openAgyStdio} from './stdio.js';

export {agyHolderBroker,agyHolderBuild,discoverAgyHolder,type AgyBrokerIdentity,type AgyHolderDescriptor} from './holder-process-record.js';
export const BOOTSTRAP_ENV='NXBRIDGE_AGY_HOLDER_BOOTSTRAP';
export const BOOTSTRAP_MS=30000;
export const bootstrapTicket=z.object({address:z.string().min(1),secret:z.string().regex(/^[a-f0-9]{64}$/)});
type AgyHolderLaunch=Parameters<typeof openAgyStdio>[0]&{scope:AgyMemberScope;generation:string;signal?:AbortSignal};

async function spawnHolder(home:string,generation:string,ticket:string,deadline:number):Promise<OwnedProcessRecord|undefined>{

  const env={...cleanInstanceEnvironment(process.env).env,...processOwnershipEnvironment(),
    NXBRIDGE_HOME:home,[BOOTSTRAP_ENV]:ticket};
  const args=['--no-warnings',CLI_PATH,'agy-holder'],id=launchId(generation);
  if(process.platform==='win32')return launchIndependentWindows({
    home,executable:process.execPath,args,cwd:home,env,logfile:path.join(home,'run','agy-holder.log'),
    role:'host-control',launchId:id,deadline,
  });
  const child=spawn(process.execPath,args,{cwd:home,env,stdio:'ignore',detached:true,shell:false});
  await new Promise<void>((resolve,reject)=>{child.once('spawn',resolve);child.once('error',reject);});
  child.unref();
  return rememberOwnedChild(home,child,'host-control',{},id);
}

export async function launchAgyHolder(input:AgyHolderLaunch):Promise<AgyHolderDescriptor>{
  const {generation,signal,authorize,executable,prefix,args,cwd,env,addDirs}=input;
  const home=path.resolve(input.home),scope=scopeSchema.parse(input.scope);
  if(!z.uuid().safeParse(generation).success||!path.isAbsolute(executable)||!path.isAbsolute(cwd))throw unavailable();
  const broker=agyHolderBroker(home),buildId=agyHolderBuild(),deadline=performance.now()+BOOTSTRAP_MS;
  const check=()=>{
    signal?.throwIfAborted();
    remainingTime(deadline,BOOTSTRAP_MS);
    if(!authorized(home,broker))throw unavailable();
    authorize?.();
  };
  check();
  const nonce=randomBytes(10).toString('hex'),secret=randomBytes(32).toString('hex'),token=randomBytes(32).toString('hex');
  const address=process.platform==='win32'?'\\\\.\\pipe\\nxb-agb-'+nonce:path.join(await socketDirectory(home),'a-'+nonce+'.s');
  const ticket=JSON.stringify({address,secret});
  let finish!:(native:OwnedIdentity)=>void,fail!:(error:unknown)=>void;
  const ready=new Promise<OwnedIdentity>((resolve,reject)=>{finish=resolve;fail=reject;});
  void ready.catch(()=>{});
  let registration:Promise<OwnedProcessRecord|undefined>,connected:Socket|undefined;
  const endpoint=localRpcServer(secret,async(method,params,socket)=>{
    const record=await registration;
    if(!record)throw unavailable();
    if(method==='configure'&&!connected){
      const identity=identitySchema.safeParse(params);
      if(!identity.success||!sameIdentity(record.identity,identity.data))throw unavailable();
      connected=socket;
      socket.once('close',()=>fail(unavailable()));
      try{check();}catch(error){fail(error);throw unavailable();}
      return {generation,scope,buildId,broker,recordId:record.id,token,launch:{executable,prefix,args,cwd,env,addDirs}};
    }
    if(method==='ready'&&socket===connected){
      const native=identitySchema.safeParse(params);
      if(!native.success)throw unavailable();
      finish(native.data);
      return {};
    }
    throw unavailable();
  },true);
  await endpoint.listen(address);
  const abort=()=>fail(unavailable()),timer=setTimeout(abort,Math.max(0,deadline-performance.now()));
  signal?.addEventListener('abort',abort,{once:true});
  try{
    check();

    registration=spawnHolder(home,generation,ticket,deadline);
    const record=await registration;
    if(!record)throw unavailable();
    const native=await ready;
    check();
    const {pid,startedAt}=record.identity;
    return {home,scope,generation,buildId,token,holder:{pid,startedAt,generationFormat},native};
  }finally{
    clearTimeout(timer);
    signal?.removeEventListener('abort',abort);
    await endpoint.close();
  }
}
