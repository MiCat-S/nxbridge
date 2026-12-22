import {lstatSync,realpathSync} from 'node:fs';
import type {Store} from '../../storage/store.js';
import path from 'node:path';
import type {Endpoint,Peer,RegisterInput} from '../../types.js';
import {registrationWindow,windowKey} from '../../integration/hooks/session-bindings.js';
import {permissionWritePending} from '../../storage/membership-effects.js';
import {sameDirectory} from '../../shared/files.js';
import {memberEnabled} from '../member-control.js';
import {BridgeError} from '../../shared/errors.js';
import {closeVerifiedEndpoint,sameNativeEndpoint} from '../lifecycle/closed-generation.js';
import {resumeAgyAfterAssertion} from './agy-resume.js';
import {archivedClaude} from './detached-archive.js';
import {custodySnapshot} from './takeover-custody.js';
import type {Takeover} from './takeover.js';
import type {takeoverTranscript} from './takeover-transcript.js';

type Sample=NonNullable<Awaited<ReturnType<typeof takeoverTranscript>>>;
export type ResumedSession=Pick<Takeover,'peerId'|'pairId'|'membershipId'|'sessionId'|'startedAt'|'cooperationKind'> & {
  leaseId:string;configHome:string;backend?:Endpoint;assertedAt:number;
};


export function resumedClaudeRegistration(store:Store,input:RegisterInput){
  const window=registrationWindow(input);
  if(!window||input.host!=='claude'||input.endpoint.daemon||!['claude-inbox','embedded'].includes(input.endpoint.mode))return;
  const native=input.endpoint.native;
  if(native&&(native.pid!==window.pid||native.procStart!==window.procStart))return;
  const candidate=()=>{
    let found:Pick<ResumedSession,'peerId'|'sessionId'|'leaseId'|'configHome'>|undefined;
    for(const peer of store.peersForSession('claude',input.sessionId)){
      if(store.setting('takeover:'+peer.id))return;
      const marker=store.setting<ResumedSession>('takeoverResumed:'+peer.id)??archivedClaude(store,peer,window.configHome);
      if(!marker||marker.sessionId!==input.sessionId||peer.owner!=='nxbridge'||!sameDirectory(marker.configHome,window.configHome))continue;
      if(found||marker.peerId!==peer.id||!memberEnabled(store,peer)||store.setting('managedSessionConflict:'+peer.id)||
        store.setting('managedAdopted:'+peer.id)||permissionWritePending(store,peer.id))return;
      found=marker;
    }
    if(!found)return;
    const binding=store.bindings.get(windowKey(window));
    if(binding?.active&&(binding.peerId!==found.peerId||binding.sessionId!==input.sessionId))return;
    return found;
  };
  const marker=candidate(),member=marker&&store.cooperationFor(marker.peerId);
  if(!marker||!member)return;
  const unchanged=custodySnapshot(store,marker.peerId);
  return{peerId:marker.peerId,guard(){
    const current=candidate(),binding=store.bindings.current(marker.peerId);

    if(current?.peerId!==marker.peerId||current.leaseId!==marker.leaseId||!store.membershipMatches(marker.peerId,member)||
      !unchanged()&&(binding?.key!==windowKey(window)||binding.transitioning))
      throw new BridgeError('session_changed','后台登记期间原会话、托管归属或接管记录已经改变。');
  }};
}


export class QuietTakeovers {
  private samples=new Map<string,{file:string;stamp:string;since:number;last:number;wall:number;assertion?:string}>();
  reset(id:string){this.samples.delete(id);}
  observe(id:string,sample:Sample,assertion?:string){
    const now=performance.now(),wall=Date.now(),prior=this.samples.get(id);
    if(!prior||prior.assertion!==assertion){
      this.samples.set(id,{file:sample.file,stamp:sample.stamp,since:now,last:now,wall,assertion});
      return 'observing';
    }
    if(prior.file!==sample.file||prior.stamp!==sample.stamp||now<prior.last||wall<prior.wall||now-prior.last>45_000){
      this.reset(id);
      return 'active';
    }
    prior.last=now;prior.wall=wall;
    return now-prior.since>=120_000?'ready':'observing';
  }
}

export function resumeAfterAssertion(store:Store,home:string,lease:Takeover,peer:Peer,sample:Sample,
  handback?: (lease:Takeover,peer:Peer)=>void):void{
  const {peerId,sessionId,adopted,endpoint}=lease;
  const changed=()=>new BridgeError('handoff_changed','原窗口的交接记录已改变，未恢复后台。');
  if(lease.agy)resumeAgyAfterAssertion(store,home,lease,peer);
  else if(lease.handoffId){
    if(!handback)throw changed();
    handback(lease,peer);
  }else if(adopted){
    if(!endpoint)throw changed();
    const current=store.endpoints(peerId).find(ep=>ep.epoch===endpoint.epoch);
    if(current&&!sameNativeEndpoint(current,endpoint))throw changed();

    closeVerifiedEndpoint(store,undefined,endpoint,sessionId);
    store.updatePeer(peerId,{owner:'nxbridge',...(!store.activeEndpoints(peerId).length?{state:'offline'}:{})});
    store.setSetting('managedAdopted:'+peerId,null);
  }
  const marker:ResumedSession={peerId,sessionId,leaseId:lease.id,configHome:sample.configHome,
    startedAt:lease.startedAt,assertedAt:lease.assertedAt!,pairId:lease.pairId,cooperationKind:lease.cooperationKind,
    membershipId:lease.membershipId,backend:adopted?adopted.endpoint:lease.claude?.endpoint??endpoint};
  store.setSetting('takeoverResumed:'+peerId,marker);
  store.setSetting('takeover:'+peerId,null);
  store.event('takeover.resumed',{peerId,leaseId:lease.id});
}

export function settlementCause(error:unknown){
  const {code,errcode}=error as {code?:string;errcode?:number}??{};
  if(code==='ENOSPC'||code==='SQLITE_FULL'||code==='ERR_SQLITE_ERROR'&&errcode===13)return 'space';
  if(code==='EACCES'||code==='EPERM')return 'access';
  if(code==='handoff_changed'||code==='session_changed')return 'mismatch';
  return 'unknown';
}


export function settlementDirectory(error:unknown,home:string,lease:Takeover){
  const file=(error as NodeJS.ErrnoException|undefined)?.path;
  if(typeof file!=='string'||!path.isAbsolute(file))return;

  let target:string|undefined,parent:string;
  try{
    if(lstatSync(file,{throwIfNoEntry:false}))target=realpathSync.native(file);
    parent=target?path.dirname(target):realpathSync.native(path.dirname(file));
  }catch{return;}
  const roots=[lease.agy?.configHome,lease.claude?.target?.configHome,lease.claude?.foreground?.configHome,
    lease.endpoint?.configHome,lease.adopted?.endpoint?.configHome,home];
  for(const root of roots){
    if(!root||!path.isAbsolute(root)||/[\p{Cc}\p{Cf}]/u.test(root))continue;
    let directory:string;
    try{directory=realpathSync.native(root);}catch{continue;}
    if(!/[\p{Cc}\p{Cf}]/u.test(directory)&&(path.relative(directory,parent)===''||
      target&&path.relative(directory,target)===''))return directory;
  }
}
