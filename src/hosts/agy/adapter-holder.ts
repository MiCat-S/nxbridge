import path from 'node:path';
import {ownedProcessState} from '../../process/process-stop.js';
import {refreshPinnedTranscriptRoot} from './hook-bundle.js';
import {agyHolderBroker,agyHolderBuild,discoverAgyHolder,launchAgyHolder} from './holder-process.js';
import {connectAgyHolder,type AgyHolderWire,type AgyWireValue} from './holder-wire.js';
import type {AgyHolderQuery} from './holder-stream.js';
import {AgyHolderExitUnverified,type AgyCustodySnapshot,type AgyReattachOptions} from './custody.js';
import type {Runtime} from './adapter-runtime.js';
import {restoreAgyTools} from './background-tools.js';
import {detached,unverified} from './adapter-custody.js';
import {decodeTranscriptRoot,type AgyRuntimeRecord} from './runtime-record.js';

export async function launchHolder(input:Parameters<typeof launchAgyHolder>[0]){
  const descriptor=await launchAgyHolder(input);
  const wire=await connectAgyHolder({...descriptor,broker:agyHolderBroker(input.home),currentBuildId:agyHolderBuild()});
  return{wire,owned:descriptor.native};
}

export async function attachHolder(home:string,record:AgyRuntimeRecord|undefined,snapshot:AgyCustodySnapshot,
  {access}:AgyReattachOptions,check:()=>void,save:(snapshot:AgyCustodySnapshot)=>void):Promise<AgyHolderWire|undefined>{
  const {scope,generation}=snapshot;

  if(!record||record.startFence||record.generation!==generation||record.ownerMode!=='acp'||!record.process?.startedAt||
    !Number.isSafeInteger(record.process.pid)||record.process.pid<=0||snapshot.sessionId&&record.sessionId!==snapshot.sessionId)throw unverified();
  const descriptor=await discoverAgyHolder(home,scope,generation,snapshot.holder);
  check();
  if(!descriptor){
    if(await ownedProcessState(record.process)==='dead')return;
    throw new AgyHolderExitUnverified();
  }
  if(record.process.pid!==descriptor.native.pid||record.process.startedAt!==descriptor.native.startedAt||
    record.process.generationFormat!==descriptor.native.generationFormat)throw unverified();
  const wire=await connectAgyHolder({...descriptor,access,broker:agyHolderBroker(home),currentBuildId:agyHolderBuild()});
  try{
    check();
    const current=wire.snapshot;
    if(current.ack>snapshot.ack||snapshot.ack>current.issued||
      record.sessionId&&current.sessionId&&current.sessionId!==record.sessionId)throw unverified();
    if(current.closed&&current.issued===current.ack){
      if(!await wire.retire())throw unverified();
      return;
    }
    if(!current.sessionId){

      if(!current.closed&&(access==='evidence'||current.tools.length)||current.pending||current.permissions||snapshot.prompt)throw unverified();
      if(current.issued>current.ack){
        await new Promise<void>((resolve,reject)=>wire.activate({
          onDetached:()=>reject(detached()),
          onEvent:async event=>{
            check();
            if(event.seq>snapshot.ack)save({...snapshot,ack:event.seq});
            await wire.confirm(event.seq);
            if(event.seq===current.issued)resolve();
          },
        }));
      }
      if(!await wire.retire())throw unverified();
      return;
    }
    if(!snapshot.capabilities)throw unverified();
    return wire;
  }catch(error){wire.detach();throw error;}
}

export function recoveredRuntime(record:AgyRuntimeRecord,snapshot:AgyCustodySnapshot,wire:AgyHolderWire):Runtime{
  const original=decodeTranscriptRoot(record.transcriptRoot);
  if(!original)throw unverified();
  const transcriptRoot=refreshPinnedTranscriptRoot(original),state=wire.snapshot;
  const contextPreferences={settingsFile:path.join(original.rawRoot,'settings.json'),override:snapshot.contextOverride};
  return{
    record,wire,contextPreferences,transcriptRoot,capabilities:snapshot.capabilities,
    configuredBaseUrl:snapshot.customProvider?null:undefined,
    customLaunch:snapshot.customLaunch,expectedNativeImage:snapshot.expectedNativeImage,pinnedAcpHost:snapshot.pinnedAcpHost,
    native:new Map(),options:[...snapshot.options],profileOptionsKnown:snapshot.profileOptionsKnown,profileStale:true,
    modelUnverified:snapshot.modelUnverified,compactOffered:snapshot.compactOffered,compactUsage:snapshot.compactUsage,
    turnUsage:snapshot.turnUsage,recoveryPending:snapshot.recoveryPending,
    state:'held',enabled:state.access==='control',closing:false,configuring:false,cancelling:false,promptSent:false,
    opening:false,replaying:false,idleProof:state.idleProof,
    backgroundTools:restoreAgyTools(state.tools),completedTools:new Set(state.completedTools),
  };
}


export function verifyCommand(proof:AgyHolderQuery<AgyWireValue>,id:number,reply?:{key:string;generation:string}):void{
  const event='event'in proof?proof.event:undefined;
  const command='command'in proof?proof.command:event?.kind==='exit'?event.commands.find(item=>item.id===id):
    event&&'command'in event?event.command:undefined;
  if(!command||command.id!==id||!(reply?
    command.kind==='reply'&&reply.key===reply.generation+'-'+command.requestSeq:
    command.kind==='prompt'))throw unverified();
}
