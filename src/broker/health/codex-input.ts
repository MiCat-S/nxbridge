import type {Store} from '../../storage/store.js';
import {codexWindowScope} from '../../storage/effect-scope.js';
import type {Endpoint,Peer} from '../../types.js';
import {currentLinuxBootId,predatesLinuxBoot} from '../../process/owned-processes.js';
import {currentRecoveryScope,type ManagedIncident} from '../recovery/managed-recovery.js';
import {codexRuntimeEndpoint,type CodexRuntimeRoute} from '../../hosts/codex/codex-lineage.js';
import {codexPromptEvidence} from '../../hosts/codex/codex-prompt-evidence.js';
import type {CodexThread} from '../../hosts/codex/adapter.js';
import {codexThreadIdle,codexThreadState} from '../../hosts/codex/codex-thread-state.js';
import {codexTurnSummaryPage} from '../../hosts/codex/codex-evidence.js';
import {codexUserWindow} from '../../types.js';
import type {PatrolReads} from '../../hosts/codex/codex-patrol-reads.js';
import {currentMemberEndpoint} from '../rooms/member-facts.js';
import type {TurnHealth} from './turn-health.js';
import {learnRoomNoticeNative,roomNoticeTurn} from './room-notice-turn.js';

export interface CodexInputWait {kind:'image'|'interrupt'|'observation';since:number;work?:'message'|'reply'}
export interface CodexRecoveryFence {
  sessionId:string;endpointEpoch:string;pairId:string;membershipId?:string|null;turnId:string;requestId?:string;
  route?:CodexRuntimeRoute;acknowledged?:boolean;providerIssue?:boolean;interruptScope?:string;
  rootId?:string;rootScope?:string;direct?:boolean;
}
interface Input {
  group?:string;kind?:string;membershipId?:string|null;
  scope:string;turnId?:string;startedAt:number;

  observation?:{since:number;missing:number;anchor?:string|null};
  reconnect?:string;
  prompt?:true;

  provider?:{scope:string;retry?:true}|null;
  terminal?:'ready'|'interrupted';
  wait?:{kind:'image'|'interrupt';since:number;file?:string};
}
const key=(id:string)=>'codexInput:'+id;


export function codexInputScope(store:Store,peer:Peer,endpoint:Endpoint):string{
  return codexWindowScope(store,peer,endpoint,currentLinuxBootId());
}


export function codexRecoveryInterrupt(store:Store,peer:Peer,endpoint:Endpoint,turnId:string|undefined,
  source:'hook'|'adapter'|'rollout'):boolean{
  if(!turnId)return false;
  const fence=store.setting<CodexRecoveryFence>('codexRecoveryFence:'+peer.id);
  if(!fence||fence.turnId!==turnId||fence.sessionId!==peer.sessionId||fence.endpointEpoch!==endpoint.epoch||
    fence.route&&!codexRuntimeEndpoint(endpoint,fence.route,'route'))return false;
  const owner=store.cooperationFor(fence.rootId??peer.id);
  if(!owner||fence.pairId!==owner.id||fence.membershipId!==undefined&&fence.membershipId!==owner.membershipId)return false;
  if(fence.interruptScope&&fence.interruptScope!==codexInputScope(store,peer,endpoint))return false;

  if(source==='rollout')return !!(fence.direct&&fence.route&&fence.interruptScope&&
    fence.rootId===peer.id&&fence.rootScope===fence.interruptScope);
  if(!fence.rootId)return true;
  const root=store.getPeer(fence.rootId),rootEndpoint=root&&store.endpoint(root.id);
  return !!(root&&rootEndpoint&&codexInputScope(store,root,rootEndpoint)===fence.rootScope);
}

interface Ports {
  active:(id:string)=>boolean;
  health:(peer:Peer,endpoint:Endpoint)=>TurnHealth|undefined;
  patrol:()=>PatrolReads;
  recovery:(id:string)=>ManagedIncident|undefined;
  resumed:(peer:Peer)=>void;
  cancelled:(id:string)=>void;
}


export class CodexInput {
  private readonly reading=new Set<string>();
  private readonly retryAfter=new Map<string,number>();

  private readonly candidates=new WeakMap<object,{turnId:string;scope:string;since:number;missing:number}>();
  constructor(private readonly store:Store,private readonly ports:Ports){}

  private current(peer:Peer,endpoint:Endpoint):Input|undefined{
    const prior=this.store.setting<Input>(key(peer.id));
    if(prior&&prior.scope===codexInputScope(this.store,peer,endpoint))return prior;
  }
  private frame(peer:Peer,endpoint:Endpoint,turnId:string|undefined,startedAt:number):Input{
    const member=this.store.cooperationFor(peer.id);
    return{scope:codexInputScope(this.store,peer,endpoint),turnId,startedAt,
      group:member?.id,kind:member?.kind,membershipId:member?.membershipId};
  }

  learnNative(peer:Peer,before:Endpoint,after:Endpoint):void{
    learnRoomNoticeNative(this.store,peer,before,after);
    const saved=this.current(peer,before);

    if(saved&&!saved.wait)this.store.setSetting(key(peer.id),{...saved,scope:codexInputScope(this.store,peer,after)});
  }


  disconnected(peer:Peer,endpoint:Endpoint):void{
    const native=endpoint.native??endpoint;
    if(!codexUserWindow(peer)||endpoint.daemon||endpoint.runtimeId||!native.pid||!native.procStart)return;
    const saved=this.current(peer,endpoint);
    if(!saved||saved.wait)return;
    const reconnect=codexInputScope(this.store,peer,{...endpoint,deliveryRevision:undefined});
    this.store.setSetting(key(peer.id),{...saved,reconnect});
  }

  reconnected(peer:Peer,endpoint:Endpoint):void{
    if(!codexUserWindow(peer)||!endpoint.deliveryRevision||endpoint.daemon||endpoint.runtimeId)return;
    const saved=this.store.setting<Input>(key(peer.id));
    if(!saved?.reconnect||saved.reconnect!==codexInputScope(this.store,peer,{...endpoint,deliveryRevision:undefined}))return;

    this.store.setSetting(key(peer.id),{...saved,reconnect:undefined,scope:codexInputScope(this.store,peer,endpoint),
      ...(saved.kind==='room'&&saved.turnId?{provider:null}:{})});
  }

  beginObservation(peer:Peer,endpoint:Endpoint):void{
    if(!codexUserWindow(peer)||endpoint.mode!=='app-server'||endpoint.daemon||peer.state==='paused')return;
    const prior=this.current(peer,endpoint);
    if(prior?.wait)return;
    const active=peer.state==='busy'||peer.state==='needsHuman';
    if(active&&prior?.observation)return;

    const current=prior??this.frame(peer,endpoint,this.ports.health(peer,endpoint)?.turnId,0);
    const anchor=prior?.observation?.anchor===undefined?current.turnId??null:prior.observation.anchor;

    const missing=active&&prior?.turnId&&!prior.terminal?0:(prior?.observation?.missing??0)+1;
    this.store.setSetting(key(peer.id),{...current,observation:{since:prior?.observation?.since??Date.now(),missing,anchor}});
  }


  idle(peer:Peer,endpoint:Endpoint):void{
    if(!codexUserWindow(peer)||endpoint.mode!=='app-server'||endpoint.daemon||peer.state==='paused')return;
    const saved=this.current(peer,endpoint);
    if(!saved?.turnId||saved.wait||saved.terminal||saved.observation)return;
    this.store.setSetting(key(peer.id),{...saved,observation:{since:Date.now(),missing:0,anchor:saved.turnId}});
  }

  observing(peer:Peer,endpoint:Endpoint,includeOpenTurn=false):boolean{
    if(!codexUserWindow(peer)||endpoint.mode!=='app-server'||endpoint.daemon)return false;
    const saved=this.store.setting<Input>(key(peer.id));

    return !!saved&&!!(saved.observation||includeOpenTurn&&saved.turnId&&!saved.terminal)&&saved.scope===codexInputScope(this.store,peer,endpoint);
  }


  observation(peer:Peer,endpoint:Endpoint){
    const saved=this.current(peer,endpoint);
    if(!saved?.observation)return;
    const {since,missing}=saved.observation;
    const anchor=saved.observation.anchor===undefined?saved.turnId:saved.observation.anchor;
    const turnIds=[...new Set([anchor,saved.turnId,this.ports.health(peer,endpoint)?.turnId].filter((id):id is string=>!!id))];
    return{since,turnIds,accept:(thread:CodexThread,confirm:(mode?:'health')=>boolean,subscription?:object)=>{
      const turns=thread.turns,turn=turns?.at(-1);
      if(!turns?.length||!codexTurnSummaryPage({data:turns})||thread.id!==peer.sessionId)return false;

      if(turn.status==='inProgress'?thread.status?.type!=='active':!codexThreadIdle(thread))return false;
      if(turnIds.some(id=>!turns.some(row=>row.id===id)))return false;
      if(anchor&&turns.length-1-turns.findIndex(row=>row.id===anchor)<missing)return false;
      const current=this.store.peer(peer.id),route=currentMemberEndpoint(this.store,current);
      if(!route||current.state==='paused'||!this.ports.active(current.id)||
        JSON.stringify(this.current(current,route))!==JSON.stringify(saved))return false;
      if(!anchor){

        if(!subscription||!missing||turn.status!=='inProgress'||!['busy','needsHuman'].includes(current.state)||
          saved.turnId&&saved.turnId!==turn.id||!confirm('health'))return false;
        this.candidates.set(subscription,{turnId:turn.id,scope:saved.scope,since,missing});
        return 'health' as const;
      }
      if(!confirm())return false;
      this.store.transaction(()=>{
        const next=turn.id===saved.turnId?saved:this.frame(current,route,turn.id,Date.now());
        this.store.setSetting(key(peer.id),{...next,observation:turn.status==='inProgress'?{since,missing:0,anchor:turn.id}:undefined});
        if(turn.status==='interrupted')this.interrupt(current,route,turn.id,route.address,'adapter');
        else{
          if(turn.status!=='inProgress')this.terminal(current,route,turn.id,'ready');
          const state=codexThreadState(thread);
          if(current.state!==state)this.store.updatePeer(current.id,{state});
        }
      });
      return true;
    }};
  }


  liveEnd(peer:Peer,endpoint:Endpoint,subscription:object,turnId:string):void{
    const candidate=this.candidates.get(subscription);
    if(!candidate||candidate.turnId!==turnId)return;
    const saved=this.current(peer,endpoint);
    if(saved?.scope!==candidate.scope||saved.observation?.since!==candidate.since||
      saved.observation.missing!==candidate.missing||saved.turnId&&saved.turnId!==turnId)return;
    this.candidates.delete(subscription);
    this.started(peer,endpoint,turnId);
  }

  status(peer:Peer):CodexInputWait|undefined{
    if(peer.host!=='codex')return;
    const saved=this.store.setting<Input>(key(peer.id));
    const wait=saved?.wait??(saved?.observation&&peer.state==='ready'?{kind:'observation' as const,since:saved.observation.since}:undefined);
    if(!saved||!wait||wait.kind==='image'&&peer.pauseReason!=='interrupted')return;
    const endpoint=currentMemberEndpoint(this.store,peer);
    if(!endpoint)return;
    const {kind,since}=wait;
    if(saved.scope===codexInputScope(this.store,peer,endpoint)){
      if(kind==='image')return{kind,since};

      if(!saved.group)return;
      if(this.store.deliveryIssueFacts(saved.group,peer.id).some(m=>['accepted','sending','runtimeQueued','held','unknown'].includes(m.state)))
        return{kind,since,work:'message'};
      const requested=saved.kind==='room'?this.store.roomHealthReplies(saved.group,peer.id).some(row=>row.recipient===peer.id):
        this.store.expectedReplyFacts(saved.group,peer.id,0,1).length>0;
      if(requested)return{kind,since,work:'reply'};
      return;
    }

    if(kind==='image')return{kind,since:Date.now()};
  }

  matches(peer:Peer,endpoint:Endpoint,turnId:string|undefined,startedAt?:number):boolean{
    const prior=this.current(peer,endpoint);
    if(prior)return !prior.observation?.missing&&prior.turnId===turnId&&(!prior.prompt||startedAt===undefined||startedAt>=prior.startedAt);
    const health=this.ports.health(peer,endpoint);

    return !health||health.nativeStartedAt===undefined||health.turnId===turnId;
  }

  started(peer:Peer,endpoint:Endpoint,turnId:string,providerScope?:string):void{
    if(!turnId)return;
    const prior=this.current(peer,endpoint);

    if(peer.kind==='subagent'){
      if(prior&&prior.turnId!==turnId)this.store.deleteSetting(key(peer.id));
      return;
    }
    if(prior?.turnId===turnId){

      const clear=prior.observation?.missing&&prior.observation.anchor!==turnId;
      const learn=prior.kind==='room'&&prior.provider===undefined&&!prior.terminal;
      if(clear||learn)this.store.setSetting(key(peer.id),{...prior,...(clear?{observation:undefined}:{}),
        ...(learn?{provider:providerScope?{scope:providerScope}:null}:{})});
      return;
    }
    const next=this.frame(peer,endpoint,turnId,Date.now());
    if(next.kind==='room')next.provider=providerScope?{scope:providerScope}:null;

    if(next.kind==='room'&&next.group&&prior?.turnId&&peer.owner==='nxbridge')this.store.rooms.followups.started(next.group,peer.id);
    if(prior?.wait?.kind==='image'&&peer.pauseReason==='interrupted')next.wait={kind:'image',since:prior.wait.since};
    this.store.setSetting(key(peer.id),next);
  }

  providerTurn(peer:Peer,endpoint:Endpoint,turnId:string,retry:boolean){
    const current=this.current(peer,endpoint);
    if(!current?.provider||current.turnId!==turnId||current.terminal||current.observation?.missing)return;
    if(retry&&!current.provider.retry)this.store.setSetting(key(peer.id),{...current,provider:{...current.provider,retry:true}});
    return current.provider;
  }

  prompt(peer:Peer,endpoint:Endpoint,turnId:string,startedAt:number,file?:string):boolean{
    const prior=this.current(peer,endpoint),same=prior?.turnId===turnId;
    if(same?prior!.prompt||prior!.terminal:prior&&startedAt<=prior.startedAt)return false;
    if(roomNoticeTurn(this.store,peer,turnId,{kind:'start'})==='stale')return false;
    const next=this.frame(peer,endpoint,turnId,startedAt);
    next.prompt=true;
    if(same&&prior?.provider!==undefined)next.provider=prior.provider;

    if(prior?.observation)next.observation=prior.observation;
    if(file)next.wait={kind:'image',file,since:prior?.wait?.kind==='image'?prior.wait.since:Date.now()};
    this.store.setSetting(key(peer.id),next);
    return true;
  }

  interrupt(peer:Peer,endpoint:Endpoint,turnId:string|undefined,address:string|undefined,
    source:'hook'|'adapter',startedAt?:number):boolean{
    if(peer.pauseReason==='restart_incomplete'||address!==undefined&&address!==endpoint.address||
      !this.matches(peer,endpoint,turnId,startedAt))return false;

    if(this.current(peer,endpoint)?.terminal==='interrupted')return false;
    const incident=this.ports.recovery(peer.id),stage=incident?.recycle;
    const stop=stage?.phase==='held'?stage.paused:stage;
    const attempt=stop?.phase==='stop_requested'&&stop.signal==='possibly_submitted'||stop?.phase==='stopped'&&stop.drainUntil!==undefined?
      stop.attempt:undefined;
    const native=endpoint.native??endpoint,old=attempt?.old;
    const signal=!!(attempt&&old&&incident&&incident.state!=='closed'&&incident.sessionId===peer.sessionId&&
      peer.owner==='nxbridge'&&currentRecoveryScope(incident,this.store.cooperationFor(peer.id))&&!predatesLinuxBoot(old.bootId)&&
      endpoint.address===old.endpoint&&endpoint.runtimeId===old.runtimeId&&native.pid===old.pid&&native.procStart===old.procStart&&
      (!old.generationFormat||native.generationFormat===old.generationFormat)&&
      (attempt.interruptScope?attempt.interruptScope===codexInputScope(this.store,peer,endpoint):!endpoint.deliveryRevision));
    const explicit=codexRecoveryInterrupt(this.store,peer,endpoint,turnId,source);

    if(!explicit&&(address===undefined&&(source==='adapter'||signal)||signal&&!turnId)){
      if(turnId)this.uncertain(peer,endpoint,turnId);
      return false;
    }
    const recovered=explicit||!!(turnId&&signal&&attempt!.decision.work.activeTurnIds.includes(turnId));
    if(turnId)this.terminal(peer,endpoint,turnId,recovered?'recovered':'interrupted');
    if(recovered)return false;
    this.ports.cancelled(peer.id);
    this.store.updatePeer(peer.id,{state:'paused',pauseReason:'interrupted'});
    return true;
  }

  private uncertain(peer:Peer,endpoint:Endpoint,turnId:string):void{
    const prior=this.current(peer,endpoint)??this.frame(peer,endpoint,turnId,Date.now());
    if(!prior.wait&&!prior.terminal)this.store.setSetting(key(peer.id),{...prior,wait:{kind:'interrupt',since:Date.now()}});
  }

  terminal(peer:Peer,endpoint:Endpoint,turnId:string,result:'ready'|'interrupted'|'recovered'):void{
    const prior=this.current(peer,endpoint);
    if(prior&&prior.turnId!==turnId||prior?.terminal==='interrupted')return;
    if(!prior&&result!=='interrupted')return;
    const current=prior??this.frame(peer,endpoint,turnId,Date.now());
    const wait=result==='ready'&&current.wait?.kind==='image'?current.wait:undefined;
    const terminal=result==='interrupted'?'interrupted':'ready';
    if(current.terminal!==terminal||current.wait!==wait||current.observation)this.store.setSetting(key(peer.id),{...current,wait,terminal,observation:undefined});
  }

  async reconcile(peer:Peer,retryObservation?:()=>void):Promise<void>{
    const id=peer.id,saved=this.store.setting<Input>(key(id));
    if(saved?.observation&&retryObservation){
      const now=Date.now();
      if((this.retryAfter.get(id)??0)>now||!this.ports.active(id))return;
      const current=this.store.peer(id),route=currentMemberEndpoint(this.store,current);
      if(!route)return;
      if(saved.scope!==codexInputScope(this.store,current,route)){this.store.deleteSetting(key(id));return;}

      if(current.state==='ready'&&saved.observation.anchor===null)return;

      this.retryAfter.set(id,now+(current.state==='ready'||saved.observation.missing?5000:30000));
      retryObservation();
      return;
    }
    if(!saved?.observation)this.retryAfter.delete(id);
    if(!saved?.wait||!saved.turnId||!this.ports.active(id))return;
    peer=this.store.peer(id);
    if(!peer.sessionId)return;
    const endpoint=currentMemberEndpoint(this.store,peer);
    if(!endpoint)return;
    if(saved.wait.kind==='image'&&peer.pauseReason!=='interrupted'){
      this.store.deleteSetting(key(id));return;
    }
    if(saved.scope!==codexInputScope(this.store,peer,endpoint)){
      if(saved.wait.kind==='image')this.store.setSetting(key(id),{...this.frame(peer,endpoint,saved.turnId,Date.now()),
        wait:{kind:'image',since:Date.now()}});
      else this.store.deleteSetting(key(id));
      return;
    }
    if(saved.wait.kind==='interrupt'){
      const observed=this.ports.health(peer,endpoint);
      if(observed?.turnId!==saved.turnId||observed.lastEventAt<saved.wait.since)return;
      if(observed.completion==='interrupted')this.interrupt(peer,endpoint,saved.turnId,endpoint.address,'adapter');
      else if(['completed','failed'].includes(observed.completion??''))this.terminal(peer,endpoint,saved.turnId,'ready');
      return;
    }
    const file=saved.wait.file;
    const token=JSON.stringify([saved.scope,saved.turnId,saved.startedAt]);
    if(!file||this.reading.has(token))return;
    this.reading.add(token);
    try{
      const evidence=await codexPromptEvidence({transcriptPath:file,sessionId:peer.sessionId,turnId:saved.turnId},this.ports.patrol());
      if(!evidence||!this.ports.active(id))return;
      this.store.transaction(()=>{
        const current=this.store.peer(id),active=currentMemberEndpoint(this.store,current);
        if(!active)return;
        const input=this.current(current,active);
        if(!input||input.wait?.kind!=='image'||input.scope!==saved.scope||input.turnId!==saved.turnId||
          input.startedAt!==saved.startedAt||current.pauseReason!=='interrupted')return;
        const health=this.ports.health(current,active);
        const known=health?.turnId===input.turnId?health:undefined;
        const interrupted=evidence.terminal==='interrupted'||known?.completion==='interrupted';
        const terminal=interrupted?'interrupted':input.terminal??evidence.terminal;
        this.store.setSetting(key(id),{...input,terminal,wait:undefined});
        if(interrupted){this.ports.cancelled(id);return;}
        if(!evidence.image)return;
        const state=known?.state==='needsHuman'?'needsHuman':terminal||known?.state==='ready'||known?.state==='failed'?'ready':'busy';
        const resumed=this.store.updatePeer(id,{state,activityAt:Date.now()});
        this.ports.resumed(resumed);
      });
    }finally{this.reading.delete(token);}
  }
}
