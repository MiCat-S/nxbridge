import {lstatSync,unlinkSync} from 'node:fs';
import path from 'node:path';
import {z} from 'zod';
import {managedMarker,matchesManagedMarker} from '../../install/installation.js';
import {runtimeManifest} from '../../install/runtime-install.js';
import {probeBrokerOwner} from '../../ipc/broker-owner.js';
import {installationEnabled} from '../../ipc/ipc.js';
import {agyHolderCapabilityFile,ownedProcessById,ownedProcesses,ownedRecordState,ownedRecordMatchesGeneration,removeAgyHolderCapability} from '../../process/owned-processes.js';
import {generationFormat,probeProcesses} from '../../process/process.js';
import {ownedProcessState,type OwnedIdentity} from '../../process/process-stop.js';
import {BridgeError} from '../../shared/errors.js';
import {atomicJson,readJson,sameDirectory} from '../../shared/files.js';
import {CLI_PATH} from '../../shared/package-location.js';
import {VERSION} from '../../version.js';
import type {AgyMemberScope} from './contracts.js';
import {AgyHolderExitUnverified} from './custody.js';
import type {AgyBrokerIdentity,AgyHolderDescriptor} from './holder-transport.js';

export type {AgyBrokerIdentity,AgyHolderDescriptor};

export const identitySchema=z.object({pid:z.number().int().positive(),startedAt:z.string().min(1),generationFormat:z.literal(generationFormat)});
export const scopeSchema=z.object({roomId:z.string().min(1),memberId:z.string().min(1),membershipId:z.string().min(1)});
export const brokerSchema=z.object({pid:z.number().int().positive(),startedAt:z.string().min(1),generation:z.string().min(1)});
export const descriptorSchema=z.object({
  home:z.string().min(1),generation:z.uuid(),buildId:z.string().min(1),scope:scopeSchema,
  token:z.string().regex(/^[0-9a-f]{64}$/),holder:identitySchema,native:identitySchema,
});

const referenceSchema=z.object({
  version:z.literal(1),owner:z.string(),pid:z.number().int().positive(),generation:z.string().min(1),
  generationFormat:z.literal(generationFormat),native:identitySchema,buildId:z.string().min(1),recordId:z.uuid(),
});
export const unavailable=()=>new BridgeError('agy_holder_unverified','Gemini 持有进程或本次控制权无法核验，保留原会话。');
let buildId:string|undefined;
export function agyHolderBuild():string{
  if(!buildId)buildId=CLI_PATH.endsWith('.mjs')?runtimeManifest()?.buildId:'dev-'+VERSION;
  if(!buildId)throw unavailable();
  return buildId;
}
export const launchId=(generation:string)=>'agy-holder:'+generation;
export const sameIdentity=(a:OwnedIdentity,b:OwnedIdentity)=>a.pid===b.pid&&a.startedAt===b.startedAt;

function currentBroker(home:string):AgyBrokerIdentity|undefined{
  const {state,owner}=probeBrokerOwner(home);
  if(state!=='held'||!owner||owner.state!=='starting'&&owner.state!=='serving')return;
  return {pid:owner.pid,startedAt:owner.startedAt,generation:owner.generation};
}


export function agyHolderBroker(home:string):AgyBrokerIdentity{
  const broker=currentBroker(home);
  if(!broker||broker.pid!==process.pid)throw unavailable();
  return broker;
}

export function authorized(home:string,broker:AgyBrokerIdentity):boolean{
  try{
    const current=currentBroker(home);
    return !!current&&sameIdentity(current,broker)&&current.generation===broker.generation&&installationEnabled(home);
  }catch{return false;}
}

export function requireHolderRecord(home:string,recordId:string,generation:string,holder:OwnedIdentity):void{
  const record=ownedProcessById(home,recordId);
  if(!record||record.role!=='host-control'||record.releasedToUser||record.proof.kind!=='spawn'||
    record.proof.launchId!==launchId(generation)||!ownedRecordMatchesGeneration(record,holder)||
    process.platform==='win32'&&(!record.windowsIndependent||!record.windowsJob||!record.windowsHolder))throw unavailable();
}


const referenceFile=(home:string,generation:string)=>path.join(home,'run','runtime-agy-'+generation+'.json');


export async function agyHolderExited(home:string,generation:string):Promise<boolean>{
  if(!z.uuid().safeParse(generation).success)return false;
  if(lstatSync(referenceFile(home,generation),{throwIfNoEntry:false}))return false;
  const registry=ownedProcesses(home);
  if(registry.notes.length)return false;
  for(const record of registry.records)if(record.proof?.launchId===launchId(generation)&&
    (!record.identity?.startedAt||await ownedProcessState(record.identity)!=='dead'))return false;
  return true;
}

export function publishHolder(d:AgyHolderDescriptor,recordId:string):()=>void{
  const {home,generation,holder}=d,reference=referenceFile(home,generation);
  atomicJson(agyHolderCapabilityFile(home,recordId),d,{exclusive:true});
  try{
    atomicJson(reference,{version:1,owner:managedMarker(home),pid:holder.pid,generation:holder.startedAt,
      generationFormat,native:d.native,entry:CLI_PATH,buildId:d.buildId,recordId},{exclusive:true});
  }catch(error){removeAgyHolderCapability(home,recordId);throw error;}
  return ()=>{
    removeAgyHolderCapability(home,recordId);
    try{
      if(readJson<{recordId:string}>(reference).recordId===recordId)unlinkSync(reference);
    }catch(error){if((error as NodeJS.ErrnoException).code!=='ENOENT')throw error;}
  };
}

function privateDescriptor(home:string,recordId:string):AgyHolderDescriptor{

  try{
    const file=agyHolderCapabilityFile(home,recordId),stat=lstatSync(file);
    if(stat.isFile()&&(process.platform==='win32'||stat.uid===process.getuid!()&&(stat.mode&0o077)===0))
      return descriptorSchema.parse(readJson(file));
  }catch{                            }
  throw unavailable();
}


export async function discoverAgyHolder(home:string,scope:AgyMemberScope,generation:string,expected?:OwnedIdentity):Promise<AgyHolderDescriptor|undefined>{
  if(!z.uuid().safeParse(generation).success)return;
  const broker=agyHolderBroker(home),file=referenceFile(home,generation);
  const stat=lstatSync(file,{throwIfNoEntry:false});

  const missing=async()=>{

    if(expected){
      if(await ownedProcessState(expected)==='dead')return;
      throw new AgyHolderExitUnverified();
    }
    const registry=ownedProcesses(home);
    const matching=registry.records.filter(record=>record.proof?.launchId===launchId(generation));

    if(!matching.length&&registry.notes.length)throw new BridgeError('agy_holder_registry_unverified','无法读取 Gemini 持有进程的归属记录。');
    for(const record of matching)if(await ownedRecordState(record)!=='dead')throw new AgyHolderExitUnverified();
    return undefined;
  };
  if(!stat)return missing();
  if(!stat.isFile())throw unavailable();
  let reference:unknown;
  try{reference=readJson(file);}
  catch(error){if((error as NodeJS.ErrnoException).code==='ENOENT')return missing();throw error;}
  const parsed=referenceSchema.safeParse(reference);
  if(!parsed.success||!matchesManagedMarker(parsed.data.owner,home))throw unavailable();
  const ref=parsed.data,holder={pid:ref.pid,startedAt:ref.generation};
  if(expected&&!sameIdentity(expected,holder))throw unavailable();

  const [controller,native]=await probeProcesses([holder,ref.native].map(({pid,startedAt})=>({pid,procStart:startedAt,generationFormat})),3000);
  if(controller==='dead'&&native==='dead')return;
  if(controller!=='alive'||native==='unknown')throw new AgyHolderExitUnverified();
  if(!authorized(home,broker))throw unavailable();
  const d=privateDescriptor(home,ref.recordId);
  if(!sameDirectory(d.home,home)||d.generation!==generation||d.buildId!==ref.buildId||!sameIdentity(d.holder,holder)||!sameIdentity(d.native,ref.native)||
    d.scope.roomId!==scope.roomId||d.scope.memberId!==scope.memberId||d.scope.membershipId!==scope.membershipId)throw unavailable();
  requireHolderRecord(home,ref.recordId,generation,d.holder);
  return d;
}
