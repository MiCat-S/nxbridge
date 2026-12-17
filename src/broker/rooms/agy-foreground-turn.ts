import {randomUUID} from 'node:crypto';
import {agyInvocationEnded,anchorAgyInvocation,type AgyInvocationAnchor} from '../../hosts/agy/hook-bundle.js';
import {decodeTranscriptRoot,encodeTranscriptRoot,type StoredAgyTranscriptRoot} from '../../hosts/agy/runtime-record.js';
import type {PatrolReads} from '../../hosts/codex/codex-patrol-reads.js';
import {hookBudget} from '../../shared/time-budget.js';
import {memberStamp,runtimeStamp} from '../../storage/effect-scope.js';
import type {Store} from '../../storage/store.js';
import type {Endpoint,Peer} from '../../types.js';
import {memberEnabled} from '../member-control.js';
import type {AgyForegroundContext,AgyForegroundHook} from './agy-foreground.js';
import {currentMemberEndpoint} from './member-facts.js';


interface Scope {window:string;membershipId:string|null}
export interface AgyHookTicket extends Scope {id?:string}
interface Turn extends Scope {
  id:string;
  startedAt?:number;
  clock?:number;
  invocation?:number;
  initialSteps?:number;
  anchor?:AgyInvocationAnchor;
  root?:StoredAgyTranscriptRoot;
  wait?:{since:number;clock:number;clockNs?:string};
}
const key=(id:string)=>'agyForegroundTurn:'+id;
const scope=(store:Store,peer:Peer,endpoint:Endpoint):Scope=>({
  window:runtimeStamp(memberStamp(peer,undefined,store.bindings.current(peer.id),endpoint),endpoint.deliveryRevision),
  membershipId:store.cooperationFor(peer.id)?.membershipId??null,
});
const matches=(a:Scope,b:Scope)=>a.window===b.window&&a.membershipId===b.membershipId;


export function captureAgyStop(store:Store,sessionId:string):AgyHookTicket|undefined{
  const peer=store.find('agy',sessionId);
  const endpoint=peer&&currentMemberEndpoint(store,peer);
  if(peer&&endpoint?.mode==='agy-foreground'&&memberEnabled(store,peer))
    return{...scope(store,peer,endpoint),id:store.setting<Turn>(key(peer.id))?.id};
}

export function currentAgyTicket(store:Store,peer:Peer,endpoint:Endpoint,ticket:AgyHookTicket):boolean{
  return matches(scope(store,peer,endpoint),ticket)&&store.setting<Turn>(key(peer.id))?.id===ticket.id;
}


export function admitAgyHook(store:Store,context:Omit<AgyForegroundContext,'ticket'>,continueTurn?:{ticket:AgyHookTicket;commit():void}):AgyHookTicket|undefined{
  const {peer,input,endpoint,transcriptRoot}=context;
  if(!memberEnabled(store,peer))return;
  const at=scope(store,peer,endpoint),saved=store.setting<Turn>(key(peer.id));
  if((input.event==='PreInvocation'||input.event==='Stop')&&saved?.window===at.window&&older(input,saved))return;
  const prior={...at,id:saved?.id};
  if(input.event!=='PreInvocation'&&!continueTurn)return prior;
  if(!['busy','ready'].includes(peer.state))return continueTurn?undefined:prior;

  if(!continueTurn&&saved&&matches(saved,at)&&input.initial_num_steps!==undefined&&
    saved.invocation===input.invocation_num&&(saved.initialSteps??saved.anchor?.floor)===input.initial_num_steps)return prior;
  const turn:Turn={...at,id:randomUUID(),startedAt:input.started_at,clock:input.monotonic_start_ms,
    invocation:input.invocation_num,initialSteps:input.initial_num_steps,root:encodeTranscriptRoot(transcriptRoot),
    anchor:anchorAgyInvocation(input.transcript_path,input.conversation_id,transcriptRoot,input.initial_num_steps)};
  return store.transaction(()=>{
    if(continueTurn&&!currentAgyTicket(store,peer,endpoint,continueTurn.ticket))return;
    if(peer.state==='ready')store.updatePeer(peer.id,{state:'busy'});
    store.setSetting(key(peer.id),turn);
    continueTurn?.commit();
    return{...at,id:turn.id};
  });
}

function older(input:AgyForegroundHook,turn:Turn){
  return input.monotonic_start_ms!==undefined&&turn.clock!==undefined?
    input.monotonic_start_ms<turn.clock||input.event==='Stop'&&input.monotonic_start_ms===turn.clock:input.started_at<(turn.startedAt??0);
}


const elapsedMs=(start:bigint)=>Number(process.hrtime.bigint()-start)/1e6;
function startWait(){
  const clock=process.hrtime.bigint();

  return{since:Date.now(),clock:Number(clock)/1e6,clockNs:String(clock)};
}


export function agyForegroundWait(store:Store,peer:Peer){
  if(peer.host!=='agy'||peer.state!=='busy'||!memberEnabled(store,peer))return;
  const turn=store.setting<Turn>(key(peer.id));
  if(!turn?.wait||!turn.membershipId)return;
  const endpoint=currentMemberEndpoint(store,peer);
  if(endpoint?.mode!=='agy-foreground'||!matches(scope(store,peer,endpoint),turn))return;
  const {since,clock,clockNs}=turn.wait;
  return{since,elapsed:elapsedMs(BigInt(clockNs??Math.round(clock*1e6)))};
}


export class AgyForegroundPatrol {
  private tails=new Map<string,{id:string;stamp:string;at:bigint;checked?:true}>();
  forget(id:string){this.tails.delete(id);}
  prune(endpoints:readonly Endpoint[]){
    if(!this.tails.size)return;
    const active=new Set(endpoints.filter(e=>e.active&&e.mode==='agy-foreground').map(e=>e.peerId));
    for(const id of this.tails.keys())if(!active.has(id))this.forget(id);
  }
  probe(store:Store,id:string,reads:PatrolReads):boolean{
    const peer=store.getPeer(id),endpoint=peer&&currentMemberEndpoint(store,peer);
    if(peer?.host!=='agy'||!peer.sessionId||peer.state!=='busy'||!memberEnabled(store,peer)||
      endpoint?.mode!=='agy-foreground'||!endpoint.bindingEpoch)return false;
    const at=scope(store,peer,endpoint),saved=store.setting<Turn>(key(id));

    const turn:Turn=saved&&matches(saved,at)?saved:{...at,id:randomUUID()};
    const root=decodeTranscriptRoot(turn.root);
    const candidate=this.tails.get(id);
    const ended=turn.anchor&&root&&agyInvocationEnded(turn.anchor,peer.sessionId,root,(stamp,bytes)=>{
      if(!candidate||candidate.id!==turn.id||candidate.stamp!==stamp){
        this.tails.set(id,{id:turn.id,stamp,at:process.hrtime.bigint()});
        return false;
      }
      return !candidate.checked&&elapsedMs(candidate.at)>=hookBudget('agy','Stop').hostSeconds*1000&&
        reads.claim(bytes,'agy-foreground:'+id,true)===bytes;
    });
    if(candidate&&ended===false)candidate.checked=true;
    if(!ended&&turn.wait)return false;
    return store.transaction(()=>{
      const current=store.getPeer(id),ep=current&&currentMemberEndpoint(store,current);
      if(current?.state!=='busy'||!memberEnabled(store,current)||ep?.mode!=='agy-foreground'||
        !currentAgyTicket(store,current,ep,{...at,id:saved?.id}))return false;
      if(!ended){
        store.setSetting(key(id),{...turn,wait:startWait()} satisfies Turn);
        return false;
      }
      store.updatePeer(id,{state:'ready'});
      return true;
    });
  }
}
