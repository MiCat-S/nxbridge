import {randomUUID} from 'node:crypto';
import path from 'node:path';
import {z} from 'zod';
import {requireHostEnabled} from '../../config/host-enabled.js';
import type {AgyTranscriptRoot} from '../../hosts/agy/contracts.js';
import {agyConfigHome,verifyAgyForegroundProcess,type AgyProcessReader} from '../../hosts/agy/foreground-process.js';
import {pinAgyTranscriptRoot,readExplicitAgyInput,refreshPinnedTranscriptRoot,resolveSafeAgyTranscriptPath,type AgyExplicitInput} from '../../hosts/agy/hook-bundle.js';
import {agyLaunch} from '../../hosts/agy/launch.js';
import {rememberAgyImage} from '../../hosts/agy/native-installation.js';
import {launchEnvironment} from '../../hosts/launch-env.js';
import {registrationWindow,windowKey} from '../../integration/hooks/session-bindings.js';
import {generationFormat,probeProcesses} from '../../process/process.js';
import {agyPickupStep} from '../../hosts/agy/pickup-receipt.js';
import {AgyRuntimeRecords} from '../../hosts/agy/runtime-record.js';
import {assertAgyPluginEnabled} from '../../hosts/agy/plugin.js';
import {sameDirectory} from '../../shared/files.js';
import {neutralRuleCapability} from '../../shared/member-rule-capability.js';
import {takeoverMembershipMatches,type Takeovers} from '../recovery/takeover.js';
import {detachedArchives} from '../recovery/detached-archive.js';
import {requireMemberEnabled} from '../member-control.js';
import {processStartWallClock} from '../../process/process-wall-time.js';
import {BridgeError} from '../../shared/errors.js';
import {hookClockMs,remainingTime} from '../../shared/time-budget.js';
import type {Store} from '../../storage/store.js';
import type {Actor,BridgeConfig,Endpoint,Peer,RegisterInput,WindowIdentity} from '../../types.js';
import {currentMemberEndpoint} from './member-facts.js';
import {closeAgyForeground,recordClosedAgyGeneration} from './agy-closure.js';
import {admitAgyHook,AgyForegroundPatrol,captureAgyStop,currentAgyTicket,type AgyHookTicket} from './agy-foreground-turn.js';
import type {PatrolReads} from '../../hosts/codex/codex-patrol-reads.js';
import {agyHookDeadlines} from './agy-midturn.js';

const text=z.string().min(1),index=z.number().int().nonnegative(),pid=z.number().int().positive();
const session=z.string().regex(/^[a-zA-Z0-9_-]+$/);
const toolName=z.string().regex(/^[a-zA-Z0-9_-]+$/);
const hookSchema=z.object({
  event:z.enum(['SessionStart','PreInvocation','PostInvocation','Stop']),
  hook_pid:pid,started_at:z.number().positive(),monotonic_start_ms:z.number().finite().nonnegative().optional(),
  conversation_id:session,root_conversation_id:session.optional(),
  transcript_path:text,cwd:text.refine(value=>path.isAbsolute(value)),model_name:text.optional(),
  invocation_num:index.optional(),initial_num_steps:index.optional(),continuation_active:z.boolean().optional(),
  stop_reason:text.optional(),
});
const mcpSchema=z.object({
  bridge_pid:pid,bridge_proc_start:text,conversation_id:session,root_conversation_id:session,
  artifacts_dir:text,progress_token:text.refine(token=>agyPickupStep(token)!==undefined),tool_name:toolName,form_supported:z.boolean(),
});
export type AgyForegroundHook=z.infer<typeof hookSchema>;
export interface AgyForegroundContext{
  peer:Peer;actor:Actor;endpoint:Endpoint;input:AgyForegroundHook;transcriptRoot:AgyTranscriptRoot;
  explicitInput?:AgyExplicitInput;claimDeadline:number;ticket:AgyHookTicket;
}

const unverified=()=>new BridgeError('agy_mcp_unverified','无法核验 Gemini 主窗口、会话或本次工具调用。');
const subagent=()=>new BridgeError('subagent_denied','Gemini 子代理只能向父代理汇报。');
interface Invocation {
  epoch:string;
  floor:number;
  consumed:Set<number>;
}
const lastToolStep=(sessionId:string)=>'agyLastToolStep:'+sessionId;


export class AgyForegroundBindings {
  constructor(private store:Store,private config:BridgeConfig,private home:string,private takeovers:Takeovers,
    private revision:()=>string|undefined,private checkPlugin=assertAgyPluginEnabled,private probe=probeProcesses){}

  async register(input:RegisterInput,deadline?:number,image?:string):Promise<Peer>{
    const window=registrationWindow(input)!;
    const key=windowKey(window),prior=this.store.bindings.get(key);
    const fresh=!prior?.active||prior.sessionId!==input.sessionId;
    if(fresh){
      const launch=agyLaunch(this.config,this.home,image);
      if(image&&launch.expectedNativeImage!==image)throw unverified();
      await this.checkPlugin(launch,this.home,input.cwd,true,launchEnvironment('agy',this.config,process.env),remainingTime(deadline,5000));
    }
    input.endpoint={...input.endpoint,...neutralRuleCapability(this.revision()),nativeSession:{...input.endpoint.nativeSession,agyImage:image}};
    const peer=await this.bind(input,window,key);

    if(fresh&&image&&input.endpoint.nativeSession?.interactive&&peer.owner==='user'&&!this.config.agyBinary&&!this.config.agyCommand)
      this.store.faults.sync('agy_foreground_launch',()=>rememberAgyImage(this.home,window.configHome,image));
    return peer;
  }

  private async bind(input:RegisterInput,window:WindowIdentity,key:string):Promise<Peer>{
    const bound=this.store.bindings.get(key);
    const current=this.store.find('agy',input.sessionId);
    if(current)requireMemberEnabled(this.store,current);
    if(bound?.active){
      const peer=this.store.peer(bound.peerId);
      requireMemberEnabled(this.store,peer);
      if(peer.owner==='nxbridge'&&peer.sessionId!==input.sessionId)
        throw new BridgeError('session_changed','临时接管只适用于原 Gemini 会话。');
    }
    const held=()=>new BridgeError('foreground_active','Gemini 原会话仍由另一进程持有，或尚未确认该进程退出。');

    if(current&&(this.takeovers.get(current.id)||this.store.setting('takeoverResumed:'+current.id))||
      detachedArchives(this.store).some(row=>!row.relinquished&&row.host==='agy'&&row.sessionId===input.sessionId&&
        sameDirectory(row.configHome,window.configHome))){
      if(bound?.active&&bound.peerId!==current?.id)throw held();
      const transferred=await this.takeovers.registration(input);
      if(!transferred)throw held();
      return transferred;
    }
    if(!current)return this.store.register(input);
    if(current.owner!=='user')throw held();
    const holder=()=>this.store.bindings.current(current.id)??this.store.bindings.all()
      .filter(row=>row.peerId===current.id&&row.sessionId===input.sessionId).sort((a,b)=>b.observedAt-a.observedAt)[0];
    const old=holder();
    if(old?.active&&old.key===key)return this.store.register(input);
    const membership=this.store.cooperationFor(current.id);
    if(!old||!sameDirectory(current.cwd,input.cwd)||!sameDirectory(old.configHome,window.configHome)||bound?.active||
      (await this.probe([{...old,generationFormat}]))[0]!=='dead')throw held();
    const latest=this.store.peer(current.id);
    if(latest.owner!=='user'||latest.sessionId!==input.sessionId||holder()?.epoch!==old.epoch||
      !this.store.membershipMatches(current.id,membership)||this.store.bindings.get(key)?.active||this.takeovers.get(current.id))throw held();
    requireMemberEnabled(this.store,latest);
    return this.store.transaction(()=>{
      const endpoints=this.store.endpoints(current.id);
      for(const endpoint of endpoints){
        if(endpoint.mode==='agy-foreground'&&endpoint.bindingEpoch===old.epoch&&
          endpoint.pid===old.pid&&endpoint.procStart===old.procStart)
          closeAgyForeground(this.store,membership?.membershipId,endpoint,old.sessionId);
        else if(endpoint.active)throw held();
      }
      return this.store.adopt(current.id,input);
    });
  }

  record(peer:Peer,root?:AgyTranscriptRoot):void{
    if(peer.host!=='agy')return;
    const membership=this.store.cooperationFor(peer.id);
    if(membership?.kind!=='room'||!membership.membershipId)return;
    const endpoint=currentMemberEndpoint(this.store,peer);
    if(endpoint?.mode==='agy-foreground')new AgyRuntimeRecords(this.home).foreground({
      memberId:peer.id,roomId:membership.id,membershipId:membership.membershipId},peer,endpoint,root,
      route=>recordClosedAgyGeneration(this.store,route));
  }

  takeoverPickup(peer:Peer,endpoint:Endpoint):boolean{
    const lease=this.takeovers.get(peer.id);
    return endpoint.mode==='agy-foreground'&&!!lease?.agy?.ready&&!lease.passive&&lease.assertedAt===undefined&&lease.sessionId===peer.sessionId&&
      lease.foreground?.pid===endpoint.pid&&lease.foreground?.procStart===endpoint.procStart&&takeoverMembershipMatches(this.store,lease);
  }
}


export class AgyForeground {
  private readonly invocations=new Map<string,Invocation>();
  private readonly turns=new Map<string,{epoch:string;id:string;step:number;messages:Set<string>}>();
  private readonly patrol=new AgyForegroundPatrol();
  private pin?:AgyTranscriptRoot;
  prune(endpoints:readonly Endpoint[]):void{
    this.patrol.prune(endpoints);
    if(!this.invocations.size&&!this.turns.size)return;
    const active=new Set(endpoints.filter(e=>e.active&&e.mode==='agy-foreground').map(e=>e.bindingEpoch));
    for(const [id,invocation]of this.invocations)if(!active.has(invocation.epoch))this.invocations.delete(id);
    for(const [id,turn]of this.turns)if(!active.has(turn.epoch))this.turns.delete(id);
  }

  reconcile(peerId:string,reads:PatrolReads):boolean{
    if(!this.patrol.probe(this.store,peerId,reads))return false;
    this.clearTurn(peerId);
    return true;
  }

  private clearTurn(peerId:string){
    this.patrol.forget(peerId);
    this.turns.delete(peerId);
    this.invocations.delete(peerId);
  }
  constructor(private readonly store:Store,private readonly config:BridgeConfig,
    private readonly register:(input:RegisterInput,deadline:number,root:AgyTranscriptRoot,image:string)=>Peer|Promise<Peer>,
    private readonly configHome=agyConfigHome(),private readonly reader?:AgyProcessReader){}

  private root(){
    return this.pin=this.pin?refreshPinnedTranscriptRoot(this.pin):pinAgyTranscriptRoot(this.configHome);
  }

  private async window(kind:'hook'|'mcp',pid:number,procStart?:string,deadline?:number){
    requireHostEnabled(this.config,'agy');
    const verified=await verifyAgyForegroundProcess(kind,pid,procStart,
      image=>agyLaunch(this.config,undefined,image).expectedNativeImage,this.configHome,deadline,this.reader);
    if(!verified)throw unverified();
    const {host,child,image,interactive}=verified;
    const window:WindowIdentity={host:'agy',configHome:this.configHome,pid:host.pid,procStart:host.startedAt};
    return{window,key:windowKey(window),child,interactive,image};
  }

  private current(key:string,sessionId:string,callId:string){
    const binding=this.store.bindings.get(key);
    if(!binding?.active||binding.transitioning||binding.sessionId!==sessionId)throw unverified();
    const peer=this.store.peer(binding.peerId),endpoint=currentMemberEndpoint(this.store,peer);
    if(peer.kind!=='root'||peer.host!=='agy'||peer.sessionId!==sessionId||endpoint?.mode!=='agy-foreground'||
      endpoint.bindingEpoch!==binding.epoch)throw unverified();
    const actor:Actor={host:'agy',memberId:peer.id,sessionId,callId,binding:{key,epoch:binding.epoch}};
    return{peer,actor,endpoint};
  }

  private observeTurn(input:AgyForegroundHook,actor:Actor,root:AgyTranscriptRoot,interactive:boolean){
    const {epoch}=actor.binding!,peerId=actor.memberId!;
    let explicitInput:AgyExplicitInput|undefined;
    const boundary=input.event==='SessionStart'||input.event==='PreInvocation'&&input.invocation_num===0;
    if(boundary||input.event==='Stop')this.clearTurn(peerId);
    if(interactive&&input.event==='PreInvocation'&&input.invocation_num===0&&!input.continuation_active&&input.initial_num_steps){
      const step=input.initial_num_steps-1,key='agyExplicitStep:'+input.conversation_id;

      if(step>(this.store.setting<number>(key)??-1))
        explicitInput=readExplicitAgyInput(input.transcript_path,input.conversation_id,root,input.initial_num_steps);
      if(explicitInput){
        this.store.setSetting(key,step);
        this.turns.set(peerId,{epoch,id:'user:'+step,step,messages:new Set()});
      }
    }
    const turn=this.turns.get(peerId);
    if(turn?.epoch===epoch)actor.turnId=turn.id;
    if(input.event==='PreInvocation'){
      const floor=input.initial_num_steps;
      if(floor===undefined)this.invocations.delete(peerId);
      else{

        const prior=this.invocations.get(peerId);
        if(prior?.epoch!==epoch||floor>prior.floor){
          const last=this.store.setting<number>(lastToolStep(input.conversation_id))??-1;
          this.invocations.set(peerId,{epoch,floor:Math.max(floor,last+1),consumed:new Set()});
        }
      }
    }

    return explicitInput;
  }


  observedTasks(peer:Peer,receipt:string,ids:readonly string[]):void{
    const turn=this.turns.get(peer.id),step=agyPickupStep(receipt);
    if(!turn||step===undefined||step<=turn.step||currentMemberEndpoint(this.store,peer)?.bindingEpoch!==turn.epoch)return;
    for(const id of ids)turn.messages.add(id);
  }

  currentUserTurn(peer:Peer,actor:Actor):boolean{
    const turn=this.turns.get(peer.id);
    return !!turn&&turn.epoch===actor.binding?.epoch&&turn.id===actor.turnId;
  }
  currentTasks(peer:Peer,actor:Actor):string[]{
    return this.currentUserTurn(peer,actor)?[...this.turns.get(peer.id)!.messages]:[];
  }

  async hook(raw:unknown,connected?:()=>boolean):Promise<AgyForegroundContext|undefined>{
    const input=hookSchema.parse(raw),sessionId=input.conversation_id;
    if(input.root_conversation_id&&input.root_conversation_id!==sessionId)throw subagent();

    if(input.monotonic_start_ms!==undefined&&input.monotonic_start_ms>hookClockMs())delete input.monotonic_start_ms;
    const stop=input.event==='Stop'?captureAgyStop(this.store,sessionId):undefined;
    const {request:deadline,verifiedClaim}=agyHookDeadlines(input);
    const {window,key,child,interactive,image}=await this.window('hook',input.hook_pid,undefined,deadline);
    const started=(await processStartWallClock())(child.startedAt);
    if(started===undefined)throw unverified();
    const boundaryStartedAt=Math.min(started,input.started_at,Date.now());
    const transcriptRoot=this.root();
    const transcriptPath=resolveSafeAgyTranscriptPath(input.transcript_path,sessionId,transcriptRoot);
    if(!transcriptPath)throw unverified();
    input.transcript_path=transcriptPath;
    input.started_at=boundaryStartedAt;
    if(connected?.()===false)return;
    remainingTime(deadline,Infinity);
    const prior=this.store.bindings.get(key);
    const start=input.event==='SessionStart'||input.event==='PreInvocation'&&input.invocation_num===0;
    if(start){
      const same=prior?.active&&prior.sessionId===sessionId?this.store.endpoint(prior.peerId):undefined;
      const epoch=same?.mode==='agy-foreground'&&same.bindingEpoch===prior?.epoch?same.epoch:randomUUID();
      const registered=await this.register({host:'agy',sessionId,cwd:input.cwd,kind:'root',name:'Gemini',replyContract:1,
        contextStart:true,contextReason:input.event==='SessionStart'?'reset':'switch',boundaryStartedAt,
        memberRulesProducer:true,endpoint:{mode:'agy-foreground',address:'agy:'+epoch,epoch,runtimeId:epoch,
          pid:window.pid,procStart:window.procStart,generationFormat,configHome:this.configHome,roomCapability:interactive?1:undefined,
          mcpForm:false,nativeSession:{transcriptPath,interactive}}},deadline,transcriptRoot,image);
      if(connected?.()===false||registered.sessionId!==sessionId||performance.now()>=deadline)return;
    }else if(!prior?.active||!this.store.bindings.acceptsBoundary(prior,sessionId,boundaryStartedAt))throw unverified();
    const current=this.current(key,sessionId,randomUUID());
    if(current.endpoint.nativeSession?.interactive!==interactive)throw unverified();

    if(input.event==='Stop'&&(!stop||!currentAgyTicket(this.store,current.peer,current.endpoint,stop)))return;
    const context={...current,input,transcriptRoot,claimDeadline:verifiedClaim(started)};
    const ticket=admitAgyHook(this.store,context);
    if(!ticket)return;

    const explicitInput=ticket.repeated?undefined:this.observeTurn(input,current.actor,transcriptRoot,interactive);
    if(input.model_name)this.store.observeRuntimeModel(current.peer,input.model_name,boundaryStartedAt);
    return{...context,ticket,explicitInput};
  }

  async mcp(raw:unknown):Promise<{actor:Actor;peer:Peer;interactive:boolean}>{
    const input=mcpSchema.parse(raw);
    if(input.conversation_id!==input.root_conversation_id)throw subagent();
    const {key,interactive}=await this.window('mcp',input.bridge_pid,input.bridge_proc_start);
    const {actor,peer,endpoint}=this.current(key,input.conversation_id,input.progress_token);
    const root=this.root(),transcript=endpoint.nativeSession?.transcriptPath;
    if(endpoint.nativeSession?.interactive!==interactive||!transcript||
      !resolveSafeAgyTranscriptPath(transcript,input.conversation_id,root)||!path.isAbsolute(input.artifacts_dir)||
      ![root.rawRoot,root.realRoot].some(base=>!path.relative(path.join(base,'brain',input.conversation_id),input.artifacts_dir)))throw unverified();

    const step=agyPickupStep(input.progress_token)!;
    const invocation=this.invocations.get(peer.id);
    if(!invocation)throw Object.assign(unverified(),{model_message:"This step's call can't be verified yet (e.g. after an nxbridge restart). Retry on your next step. Nothing was sent."});
    if(invocation.epoch!==endpoint.bindingEpoch||step<invocation.floor||invocation.consumed.has(step))throw unverified();
    const last=lastToolStep(input.conversation_id);
    if(step>(this.store.setting<number>(last)??-1))this.store.setSetting(last,step);
    invocation.consumed.add(step);
    const turn=this.turns.get(peer.id);
    if(turn?.epoch===invocation.epoch&&step>turn.step)actor.turnId=turn.id;
    const bridge={pid:input.bridge_pid,procStart:input.bridge_proc_start};

    if(endpoint.bridge?.pid!==bridge.pid||endpoint.bridge.procStart!==bridge.procStart||endpoint.mcpForm!==false)
      this.store.saveEndpoint({...endpoint,bridge,mcpForm:false});
    return{actor,peer,interactive};
  }
}
