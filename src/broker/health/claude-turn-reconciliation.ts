import {childCall,claudeChild,claudeChildGeneration,type ClaudeChildRecord} from '../../hosts/claude/claude-child.js';
import {assertClaudeSession} from '../../hosts/claude/claude-session.js';
import type {PatrolReads} from '../../hosts/codex/codex-patrol-reads.js';
import {probeProcesses} from '../../process/process.js';
import {isCurrentLinuxBoot} from '../../process/owned-processes.js';
import {aboveClaudeTurnFloor} from '../../shared/claude-turn.js';
import {BridgeError} from '../../shared/errors.js';
import {effectEndpoint} from '../../storage/effect-scope.js';
import type {Store} from '../../storage/store.js';
import type {Endpoint,Peer} from '../../types.js';
import {sessionHistoryKey,type HistoryProof} from '../recovery/session-history.js';
import {currentMemberEndpoint} from '../rooms/member-facts.js';
import {ClaudeTurnTail} from './claude-turn-tail.js';
import type {ForegroundHealth} from './foreground-health.js';
import {memberConditionScope} from './member-conditions.js';
import {inboxWrites} from './mod-inbox.js';
import {SILENCE_MS,type TurnHealth} from './turn-health.js';

const key=(id:string)=>'claudeTurnObservation:'+id;
interface Observation {scope:string;revision:string;idle?:true;progress?:number;unreadable?:true}
interface Proof {kind:'idle'|'unreadable'|'progress';at?:number;current?:()=>boolean}
interface Hooks {
  stopped():boolean;
  enabled(id:string):boolean;
  startupPending?(id:string):boolean;
  restoring?(id:string):boolean;
  modDeliveryHeld?(peer:Peer):boolean;
  claudeObservation(id:string):()=>boolean;
}
const revision=(h?:TurnHealth)=>h&&[h.turnId,h.turnSeq,h.turnFloor,h.terminal,h.waitRevision,h.lastEventAt,h.lastProgressAt,
  h.nativeStartedAt,h.observedProgressAt,h.progressEvidence,h.deliveryTurn,h.source,h.state,h.tools,
  h.retry?.since,h.retry?.attempt,h.completion,h.humanRequests?.map(r=>r.id)];
const waiting=(h?:TurnHealth)=>h&&(h.tools.length||h.humanRequests?.length||h.state==='needsHuman');
const sameWorker=(child:ClaudeChildRecord,peer:Peer,endpoint:Endpoint)=>{
  const native=endpoint.native??endpoint;
  return child.phase==='active'&&!child.foreground&&!child.handoffId&&child.peerId===peer.id&&child.sessionId===peer.sessionId&&
    !!child.worker?.pid&&!!child.worker.startedAt&&!!child.address&&child.configHome===endpoint.configHome&&
    !!child.native&&child.native.pid===native.pid&&child.native.startedAt===native.procStart&&
    (!native.generationFormat||!child.native.generationFormat||native.generationFormat===child.native.generationFormat);
};


export class ClaudeTurnReconciliation {
  private readonly tail:ClaudeTurnTail;
  private processes=probeProcesses;
  private status=(child:ClaudeChildRecord)=>childCall(this.home,child,'status',{},1000);
  constructor(private readonly store:Store,private readonly home:string,private readonly foreground:ForegroundHealth,
    private readonly observedChild:(id:string)=>ClaudeChildRecord|undefined,
    private readonly workerHealth:(peer:Peer,child:ClaudeChildRecord)=>TurnHealth|undefined,
    private readonly hooks:Hooks,reads:PatrolReads){
    this.tail=new ClaudeTurnTail(reads);
  }
  prune(peers:ReadonlyMap<string,unknown>){this.tail.prune(peers);}
  private scope(peer:Peer,endpoint:Endpoint){
    const member=this.store.cooperationFor(peer.id);
    if(member)return JSON.stringify([memberConditionScope(this.store,peer,member,endpoint),endpoint.deliveryRevision,
      endpoint.configHome,endpoint.configHomeExplicit,(endpoint.native??endpoint).generationFormat]);
  }
  changed(id:string){
    const saved=this.store.setting<Observation>(key(id));
    if(!saved)return;
    const peer=this.store.getPeer(id),endpoint=peer&&effectEndpoint(this.store,peer,this.store.bindings.current(id));
    if(!peer||!endpoint||saved.scope!==this.scope(peer,endpoint))this.store.deleteSetting(key(id));
  }

  private snapshot(peer:Peer,raw:TurnHealth,child?:ClaudeChildRecord){
    const id=peer.id,binding=this.store.bindings.current(id);

    if(binding?.active&&peer.sessionId&&!this.store.bindings.acceptsBoundary(binding,peer.sessionId,raw.lastEventAt))return null;
    const endpoint=currentMemberEndpoint(this.store,peer);
    if(!peer.sessionId||endpoint?.mode!=='claude-inbox'||!endpoint.configHome||!binding?.active||binding.host!=='claude'||
      endpoint.managedSessionId&&endpoint.managedSessionId!==peer.sessionId||
      child&&!sameWorker(child,peer,endpoint))return;
    const {pid,procStart,generationFormat}=endpoint.native??endpoint;
    if(!pid||!procStart||pid!==binding.pid||procStart!==binding.procStart)return;
    const scope=this.scope(peer,endpoint);
    if(!scope||this.store.cooperationFor(id)?.paused)return;
    const start=this.store.setting<number>('claudeTurnStart:'+id),mod=endpoint.nativeHealth;
    const stamp=JSON.stringify([start,endpoint.claudeTurnFloor,endpoint.claudeTurnSettled,endpoint.nativeSession?.transcriptPath,
      revision(mod),child&&claudeChildGeneration(child),child?.human?.kind,revision(child?.health)]);

    const native=child&&mod?.source==='native-mod'&&mod.lastEventAt>=Math.max(raw.lastEventAt,start??0)&&
      (mod.turnSeq===undefined||aboveClaudeTurnFloor(mod,endpoint.claudeTurnFloor))?this.foreground.get(peer,endpoint):undefined;
    const health=native??raw;
    const saved=this.store.setting<Observation>(key(id));
    const previous=saved?.scope===scope&&saved.revision===stamp?saved:undefined;
    return{peer,endpoint,sessionId:peer.sessionId,home:endpoint.configHome,process:{pid,procStart,generationFormat},
      child,raw,health,scope,revision:stamp,previous,start};
  }

  private effective({health,peer,previous}:Snapshot):TurnHealth|undefined{
    if(!previous)return health;

    if(previous.idle&&peer.state==='ready')return;
    if(previous.progress!==undefined&&previous.progress>health.lastProgressAt){
      const at=previous.progress;
      health={...health,lastProgressAt:at,lastEventAt:at,observedProgressAt:at,progressEvidence:true,retry:undefined,
        state:Date.now()-at>=SILENCE_MS?'silent':'running'};
    }
    return previous.unreadable?{...health,progressEvidence:false}:health;
  }

  view(peer:Peer,raw:TurnHealth,child?:ClaudeChildRecord):TurnHealth|undefined{
    if(raw.state!=='silent'&&raw.state!=='networkRetrying'&&!(child&&raw.state==='ready'&&peer.state==='busy'))return raw;
    if(peer.state==='offline'||peer.state==='paused')return;
    const snapshot=this.snapshot(peer,raw,child);
    return snapshot===null?undefined:snapshot?this.effective(snapshot):raw;
  }

  private ticket(id:string,commit=false){
    const peer=this.store.getPeer(id);
    if(!peer||peer.host!=='claude'||!['root','fork'].includes(peer.kind)||!['busy','ready'].includes(peer.state)||
      this.hooks.stopped()||!this.hooks.enabled(id)||this.hooks.startupPending?.(id)||this.hooks.restoring?.(id))return;
    const child=peer.owner==='nxbridge'?(commit?claudeChild(this.home,id):this.observedChild(id)):undefined;
    if(child&&(child.phase!=='active'||child.human))return;
    const worker=child&&this.workerHealth(peer,child),raw=worker??this.foreground.get(peer);
    if(!raw||waiting(raw)||raw.state!=='silent'&&raw.state!=='networkRetrying'&&
      !(worker&&peer.state==='busy'&&raw.state==='ready'&&raw.completion!=='interrupted'))return;
    const observation=this.snapshot(peer,raw,child);
    if(!observation)return;
    const {endpoint,previous,start}=observation,health=this.effective(observation);
    if(!health||waiting(health)||waiting(endpoint.nativeHealth)||health.state==='failed'||health.terminal||
      health.turnSeq!==undefined&&!aboveClaudeTurnFloor(health,endpoint.claudeTurnFloor)||
      health.state==='ready'&&health!==worker||this.hooks.modDeliveryHeld?.(peer))return;
    const boundary=Math.max(health.lastProgressAt,health.lastEventAt,health.observedProgressAt??0,health.nativeStartedAt??0,
      health.deliveryTurn?.at??0,start??0,endpoint.nativeHealth?.lastEventAt??0);
    if(Date.now()-boundary<SILENCE_MS)return;
    const proof=this.store.setting<HistoryProof>(sessionHistoryKey(id));
    const history=proof?.host==='claude'&&proof.sessionId===peer.sessionId?proof:undefined;
    const stamp=JSON.stringify([observation.scope,observation.revision,previous,peer.state,peer.stateSince,peer.kind,
      inboxWrites(this.store).revision(id),history]);
    return{...observation,health,stamp,boundary,history};
  }

  private async evidence(t:Ticket):Promise<Proof|undefined>{
    const {child,health,peer,endpoint,sessionId,home,boundary}=t;
    if(child){
      const began=Date.now(),reply=await this.status(child);

      const fresh=reply.bootId===undefined&&isCurrentLinuxBoot(child.bootId)?{...reply,bootId:child.bootId}:reply;
      const value=fresh.health;
      if(!sameWorker(fresh,peer,endpoint)||claudeChildGeneration(fresh)!==claudeChildGeneration(child)||
        !(fresh.updatedAt>=Math.max(began,child.updatedAt)&&fresh.updatedAt<=Date.now())||fresh.human||waiting(value))return;
      if(value){
        if(!child.health||value.turnId!==child.health.turnId||value.lastEventAt<child.health.lastEventAt||
          value.lastEventAt>fresh.updatedAt||value.lastProgressAt>value.lastEventAt)return;
        const sameTurn=value.turnId===health.turnId&&value.turnId===t.raw.turnId;
        if(value.retry||value.completion==='interrupted'||!['running','silent','ready'].includes(value.state))return;
        if(value.state==='ready'&&sameTurn&&value.lastEventAt>=boundary)return{kind:'idle'};
        if(sameTurn&&value.observedProgressAt===value.lastProgressAt&&value.lastProgressAt>boundary)
          return{kind:'progress',at:value.lastProgressAt};
        if(value.state==='running'||value.lastEventAt>boundary)return;
      }else if(child.health)return;
    }
    const status=()=>{
      const record=assertClaudeSession(home,sessionId,t.process);
      if(record.pid!==t.process.pid||record.messagingSocketPath&&record.messagingSocketPath!==endpoint.address)return;
      return record.status;
    };
    const state=status();
    if(state!=='idle'&&state!=='busy')return;
    const sample=await this.tail.read(peer.id,sessionId,health.turnId,home,endpoint.nativeSession?.transcriptPath,t.history);
    if(sample===null)return;
    if(!sample)return{kind:'unreadable'};
    const {row}=sample;
    if(row.kind==='other'||row.kind==='idle'&&state!=='idle'||row.kind==='progress'&&state!=='busy')return;
    if('at'in row&&!(row.at>boundary&&row.at<=Date.now()))return;
    return{...row,kind:row.kind,current:()=>sample.current()&&status()===state};
  }

  async check(id:string){
    const current=this.hooks.claudeObservation(id);
    if(!current())return;
    const ticket=this.ticket(id);
    if(!ticket)return;
    let proof:Proof|undefined;
    try{
      const worker=ticket.child?.worker;
      const states=await this.processes([ticket.process,...(worker?[{pid:worker.pid,procStart:worker.startedAt,generationFormat:worker.generationFormat}]:[])]);
      if(!current()||this.hooks.stopped()||states.includes('dead')||this.ticket(id)?.stamp!==ticket.stamp)return;
      proof=states.includes('unknown')?{kind:'unreadable'}:await this.evidence(ticket);
    }catch(error){
      if(error instanceof BridgeError&&error.code==='session_changed')return;
      proof={kind:'unreadable'};
    }
    if(!proof||!current()||this.hooks.stopped()||proof.kind==='unreadable'&&ticket.previous?.unreadable)return;
    const result=proof;
    this.store.transaction(()=>{
      if(!current()||this.ticket(id,true)?.stamp!==ticket.stamp)return;
      try{if(result.current&&!result.current())return;}catch{return;}
      const next:Observation={scope:ticket.scope,revision:ticket.revision,...(result.kind==='idle'?{idle:true}:
        result.kind==='progress'?{progress:result.at}:{unreadable:true,progress:ticket.previous?.progress})};
      this.store.setSetting(key(id),next);
      if(next.idle&&ticket.peer.state==='busy')this.store.updatePeer(id,{state:'ready'});
    });
  }
}

type Snapshot=NonNullable<ReturnType<ClaudeTurnReconciliation['snapshot']>>;
type Ticket=NonNullable<ReturnType<ClaudeTurnReconciliation['ticket']>>;
