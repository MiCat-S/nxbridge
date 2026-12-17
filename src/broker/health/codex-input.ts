import type {Store} from '../../storage/store.js';
import {memberStamp} from '../../storage/effect-scope.js';
import type {Endpoint,Peer} from '../../types.js';
import {currentLinuxBootId,predatesLinuxBoot} from '../../process/owned-processes.js';
import {currentRecoveryScope,type ManagedIncident} from '../recovery/managed-recovery.js';
import {codexRuntimeEndpoint,type CodexRuntimeRoute} from '../../hosts/codex/codex-lineage.js';
import {codexPromptEvidence} from '../../hosts/codex/codex-prompt-evidence.js';
import type {PatrolReads} from '../../hosts/codex/codex-patrol-reads.js';
import {currentMemberEndpoint} from '../rooms/member-facts.js';
import type {TurnHealth} from './turn-health.js';

export interface CodexInputWait {kind:'image'|'interrupt';since:number;work?:'message'|'reply'}
export interface CodexRecoveryFence {
  sessionId:string;endpointEpoch:string;pairId:string;membershipId?:string|null;turnId:string;requestId?:string;
  route?:CodexRuntimeRoute;acknowledged?:boolean;providerIssue?:boolean;interruptScope?:string;
}
interface Input {
  group?:string;kind?:string;membershipId?:string|null;
  scope:string;turnId:string;startedAt:number;
  prompt?:true;
  terminal?:'ready'|'interrupted';
  wait?:CodexInputWait&{file?:string};
}
const key=(id:string)=>'codexInput:'+id;


export function codexInputScope(store:Store,peer:Peer,endpoint:Endpoint):string{
  const native=endpoint.native??endpoint;
  const lease=store.setting<{id:string}>('takeover:'+peer.id);
  return JSON.stringify([memberStamp(peer,store.cooperationFor(peer.id),store.bindings.current(peer.id),endpoint),
    peer.owner,endpoint.mode,endpoint.address,endpoint.daemon?.address,endpoint.deliveryRevision,endpoint.configHome,
    endpoint.pid,endpoint.procStart,native.generationFormat,currentLinuxBootId(),lease?.id,store.rawSetting('memberHookBoundary:'+peer.id)]);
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
  constructor(private readonly store:Store,private readonly ports:Ports){}

  private current(peer:Peer,endpoint:Endpoint):Input|undefined{
    const prior=this.store.setting<Input>(key(peer.id));
    if(prior&&prior.scope===codexInputScope(this.store,peer,endpoint))return prior;
  }
  private frame(peer:Peer,endpoint:Endpoint,turnId:string,startedAt:number):Input{
    const member=this.store.cooperationFor(peer.id);
    return{scope:codexInputScope(this.store,peer,endpoint),turnId,startedAt,
      group:member?.id,kind:member?.kind,membershipId:member?.membershipId};
  }

  status(peer:Peer):CodexInputWait|undefined{
    if(peer.host!=='codex')return;
    const saved=this.store.setting<Input>(key(peer.id));
    if(!saved?.wait||saved.wait.kind==='image'&&peer.pauseReason!=='interrupted')return;
    const endpoint=currentMemberEndpoint(this.store,peer);
    if(!endpoint)return;
    const {kind,since}=saved.wait;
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
    if(prior)return prior.turnId===turnId&&(!prior.prompt||startedAt===undefined||startedAt>=prior.startedAt);
    const health=this.ports.health(peer,endpoint);

    return !health||health.nativeStartedAt===undefined||health.turnId===turnId;
  }

  started(peer:Peer,endpoint:Endpoint,turnId:string):void{
    if(peer.kind==='subagent'||!turnId)return;
    const prior=this.current(peer,endpoint);
    if(prior?.turnId===turnId)return;
    const next=this.frame(peer,endpoint,turnId,Date.now());
    if(prior?.wait?.kind==='image'&&peer.pauseReason==='interrupted')next.wait={kind:'image',since:prior.wait.since};
    this.store.setSetting(key(peer.id),next);
  }

  prompt(peer:Peer,endpoint:Endpoint,turnId:string,startedAt:number,file?:string):boolean{
    const prior=this.current(peer,endpoint),same=prior?.turnId===turnId;
    if(same?prior.prompt||prior.terminal:prior&&startedAt<=prior.startedAt)return false;
    const next=this.frame(peer,endpoint,turnId,startedAt);
    next.prompt=true;
    if(file)next.wait={kind:'image',file,since:prior?.wait?.kind==='image'?prior.wait.since:Date.now()};
    this.store.setSetting(key(peer.id),next);
    return true;
  }

  interrupt(peer:Peer,endpoint:Endpoint,turnId:string|undefined,address:string|undefined,
    source:'hook'|'adapter',startedAt?:number):boolean{
    if(peer.pauseReason==='restart_incomplete'||address!==undefined&&address!==endpoint.address||
      !this.matches(peer,endpoint,turnId,startedAt))return false;
    const incident=this.ports.recovery(peer.id),stage=incident?.recycle;
    const stop=stage?.phase==='held'?stage.paused:stage;
    const attempt=stop?.phase==='stop_requested'&&stop.signal==='possibly_submitted'||stop?.phase==='stopped'&&stop.drainUntil!==undefined?
      stop.attempt:undefined;
    const membership=this.store.cooperationFor(peer.id),native=endpoint.native??endpoint,old=attempt?.old;
    const signal=!!(attempt&&old&&incident&&incident.state!=='closed'&&incident.sessionId===peer.sessionId&&
      peer.owner==='nxbridge'&&currentRecoveryScope(incident,membership)&&!predatesLinuxBoot(old.bootId)&&
      endpoint.address===old.endpoint&&endpoint.runtimeId===old.runtimeId&&native.pid===old.pid&&native.procStart===old.procStart&&
      (!old.generationFormat||native.generationFormat===old.generationFormat)&&
      (attempt.interruptScope?attempt.interruptScope===codexInputScope(this.store,peer,endpoint):!endpoint.deliveryRevision));
    const fence=this.store.setting<CodexRecoveryFence>('codexRecoveryFence:'+peer.id);
    const explicit=!!(turnId&&fence?.turnId===turnId&&fence.sessionId===peer.sessionId&&fence.endpointEpoch===endpoint.epoch&&
      (!fence.route||codexRuntimeEndpoint(endpoint,fence.route,'route'))&&
      (!fence.interruptScope||fence.interruptScope===codexInputScope(this.store,peer,endpoint))&&
      fence.pairId===membership?.id&&(fence.membershipId===undefined||fence.membershipId===membership.membershipId));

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
    if(current.terminal!==terminal||current.wait!==wait)this.store.setSetting(key(peer.id),{...current,wait,terminal});
  }

  async reconcile(peer:Peer):Promise<void>{
    const id=peer.id,saved=this.store.setting<Input>(key(id));
    if(!saved?.wait||!this.ports.active(id))return;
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
