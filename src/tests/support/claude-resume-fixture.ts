import type {TestContext} from 'node:test';
import {lifecycle} from './broker-fixture.js';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { Store } from '../../storage/store.js';
import { Broker, type Adapters } from '../../broker/coordinator.js';
import {DEFAULT_CONFIG} from '../../config/defaults.js';
import {type RegisterInput} from '../../types.js';
import {ensureHome} from '../../ipc/home.js';
import { FakeAdapter } from './fake-adapter.js';
import { registration } from './registration.js';
import { temporary } from './temporary.js';
import {mkdirSync,writeFileSync} from 'node:fs';
import {saveNativeOwnership,type NativeOwnership} from '../../process/owned-native.js';
import {processIdentity} from '../../process/process.js';
import {closeVerifiedEndpoint} from '../../broker/lifecycle/closed-generation.js';

export async function claudeResumeFixture(t:TestContext,options:{context?:boolean;room?:boolean;exited?:boolean}={}){
  const home=temporary(t);await ensureHome(home);const store=new Store(':memory:'),claude=new FakeAdapter(),codex=new FakeAdapter();
  const start=()=>new Broker(store,DEFAULT_CONFIG,{claude,codex} as unknown as Adapters,home);
  let broker=start();
  const restart=async()=>{await broker.stop();broker=start();};
  t.after(async()=>{await broker.stop();store.close();});
  const source=registration('claude',randomUUID(),{state:'ready'});Object.assign(source.endpoint,{configHome:path.join(home,'claude'),nativePermission:{mode:'auto',permission:'prompting',observedAt:1},nativeAutoMode:{observedAt:2,unavailable:{at:2,tool:'Agent'}},nativeBackground:{tasks:0,crons:0,observedAt:3},nativeHealth:{turnId:'done',state:'ready',tools:[],lastEventAt:3,lastProgressAt:3}});
  if(options.context){
    source.endpoint.procStart=(await processIdentity(process.pid)).startedAt;
    if(options.exited)source.endpoint.pid=1800000000;
    delete source.endpoint.nativeAutoMode;
  }
  const c=store.register(source),x=store.register(registration('codex','sender'));store.updatePeer(c.id,{owner:'nxbridge'});const pair=store.pair(c.id,x.id);
  if(options.room)store.rooms.adoptPair(pair.id,store.rooms.room(pair.id)!.revision);
  const proof:NativeOwnership={version:1,id:randomUUID(),home,peerId:c.id,configHome:source.endpoint.configHome!,phase:'bound',createdAt:1,handle:'11111111',sessionId:c.sessionId!,native:{pid:source.endpoint.pid!,startedAt:source.endpoint.procStart!}};saveNativeOwnership(proof);
  const sessions=path.join(proof.configHome,'sessions'),projects=path.join(proof.configHome,'projects','test');
  mkdirSync(sessions,{recursive:true});mkdirSync(projects,{recursive:true});
  writeFileSync(path.join(sessions,process.pid+'.json'),JSON.stringify({sessionId:proof.sessionId,pid:process.pid,procStart:proof.native!.startedAt,kind:'bg',unwatched:true}),'utf8');
  writeFileSync(path.join(projects,c.sessionId+'.jsonl'),JSON.stringify({sessionId:c.sessionId,type:'user'})+'\n','utf8');
  let launches=0,stops=0;
  const target: RegisterInput={...registration('claude',randomUUID(),{state:'ready'}),contextReason:'fork',endpoint:{...source.endpoint,epoch:'new-generation',pid:process.pid+1,procStart:'new-generation',nativePermission:{mode:'default',permission:'prompting',observedAt:4},nativeAutoMode:{observedAt:4}}};
  const agent={status:'idle',pid:proof.native!.pid,id:proof.handle};
  const closeSource=()=>{
    closeVerifiedEndpoint(store,store.cooperationFor(c.id)?.membershipId,store.endpoint(c.id)!,c.sessionId);
    store.updatePeer(c.id,{state:'offline'});
  };
  const targetProof=(id=randomUUID() as string):NativeOwnership=>({...proof,id,sessionId:target.sessionId,handle:'22222222',
    native:{pid:target.endpoint.pid!,startedAt:target.endpoint.procStart!},submission:{stage:'submitted',cwd:c.cwd,attempt:1,submittedAt:Date.now()}});
  (claude as any).cleanupNativeRetirement=()=>{};
  (claude as any).preflightRestart=async()=>{};
  (claude as any).assertIdleWorkload=async()=>{};
  (claude as any).release=async(_peer:unknown,guard:Function,control:any)=>{
    const commit=await guard(agent);commit?.();stops++;
    control.settled?.({native:proof.native,recordIds:[]});
  };
  (claude as any).createManualCopy=async(_peer:unknown,_source:unknown,guard:Function,onIntent:Function)=>{
    guard();
    const next=targetProof();
    saveNativeOwnership({...next,phase:'intent',sessionId:undefined,handle:undefined,native:undefined,submission:{stage:'prepared',cwd:c.cwd,attempt:1}});
    onIntent(next.id);guard();launches++;
    saveNativeOwnership(next);store.register(target);return target.sessionId;
  };
  (claude as any).manualCopyRegistration=async()=>target;
  const sweep=()=> lifecycle(broker).sweepClaudeAuto() as Promise<void>;
  return{home,store,get broker(){return broker;},restart,claude,c:store.peer(c.id),x,pair,source,proof,target,sweep,agent,targetProof,closeSource,counts:()=>({launches,stops})};
}
