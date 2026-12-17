import {randomUUID} from 'node:crypto';
import {matchesModRefreshMember,modLaunchUnsettled,modStopUnsettled,writeOwnedModRefresh,type OwnedModRefresh} from '../../integration/mod/owned-mod-refresh.js';
import {QUIET_MS} from '../../shared/status-visibility.js';
import {BridgeError} from '../../shared/errors.js';
import {claudeTurnWindow,type Store} from '../../storage/store.js';
import type {Peer} from '../../types.js';
import {ConditionClock} from '../health/condition-clock.js';
import type {Takeover} from './takeover.js';
import type {PermissionState} from './takeover-permission-state.js';
import {activeTakeoverMember} from './takeover-custody.js';
import {QuietTakeovers} from './takeover-resume.js';
import {observeDetachedMod,type DetachedModEvidence,type DetachedModOwned,type DetachedModSubject} from './mod-detached-evidence.js';
import {detachedModStatus,modBackgroundLabel} from '../health/mod-detached-status.js';

interface Grant {
  scope:string;
  token?:string;
  assertion?:string;
  busy?:true;
  busySince?:number;
  stamp?:string;
}
interface StopProgress {
  target:string;
  attempts:number;
  retryAt:number;

  receipt?:true;
  receiptSince?:number;
  reviewAt?:number;
  manual?:{scope:string;handle?:string;stamp?:string;checking?:boolean};
}
interface Trial {
  action:string;
  witnesses?:DetachedModSubject['witnesses'];
  grant?:Grant;
  stopped?:true;
  stop?:StopProgress;
  live?:boolean;
  rejected?:true;
}
interface Watch extends DetachedModSubject {
  releasedAt:number;
  stamp?:string;
  conflictAt?:number;
  unaccounted?:true;
  grant?:Grant;
}
interface Ledger {pending?:Trial;watches:Watch[];turn?:string}
interface Patrol {due:number;verifiedUntil?:number}
type Ports={
  store:Store;home:string;
  clock?:ConditionClock;
  enabled:(id:string)=>boolean;
  paused:(id:string)=>boolean;
  wake:(id:string)=>void;
  background:(id:string,work:()=>Promise<void>)=>void;
  stop:(peer:Peer,subject:DetachedModSubject,sample:DetachedModEvidence,claim:(idleAt?:number,handle?:string)=>boolean,review:boolean)=>Promise<void>;
};
const key=(id:string)=>'modDetached:'+id;
const stamp=(sample:DetachedModEvidence)=>sample.transcript&&JSON.stringify([sample.transcript.file,sample.transcript.stamp]);
const onset=(refresh:OwnedModRefresh)=>refresh.operationSince??refresh.launchPendingSince??(modStopUnsettled(refresh)?refresh.stopPendingSince:undefined)??refresh.at;

const token=()=>{const id=randomUUID();return id.slice(0,14)+'8'+id.slice(15);};
export const detachedModToken=(value:string)=>value[14]==='8';

function action(refresh:OwnedModRefresh){
  return JSON.stringify([refresh.scope,refresh.sessionId,refresh.roomId,refresh.membershipId,refresh.source,
    refresh.stopActuator,refresh.nativeLaunchId,refresh.workerLaunchId,onset(refresh)]);
}

function pending(store:Store,peer:Peer):DetachedModSubject|undefined{
  const refresh=store.setting<OwnedModRefresh>('modReloadRestart:'+peer.id);
  if(!refresh?.committed||matchesModRefreshMember(refresh,peer,store.cooperationFor(peer.id)))return;
  const kind=modLaunchUnsettled(refresh)?'launch':modStopUnsettled(refresh)?'stop':undefined;
  if(kind)return{kind,refresh,scope:refresh.actionScope};
}

export function detachedModConflict(store:Pick<Store,'setting'>&Partial<Pick<Store,'getPeer'>>,id:string,sessionId?:string|null){
  const watches=store.setting<Ledger>(key(id))?.watches;
  if(!watches?.length)return false;
  const session=sessionId??store.getPeer?.(id)?.sessionId;
  return watches.some(w=>w.refresh.sessionId===session&&w.conflictAt!==undefined);
}

function stopTarget(owned:DetachedModOwned){
  const identity=(p?:{pid:number;startedAt:string})=>p&&[p.pid,p.startedAt];
  const {native,bootId}=owned.proof;
  return JSON.stringify([bootId,identity(native),owned.kind,...(owned.kind==='native'?[owned.proof.id,owned.proof.handle]:
    [owned.proof.launchId,identity(owned.proof.worker),identity(owned.proof.wrapper)])]);
}


function stopAttempts(row:Trial,subject:DetachedModSubject){
  return row.stop?.attempts??(row.stopped?subject.kind==='launch'&&!subject.refresh.replacement?3:1:0);
}


export class DetachedModControl {
  private readonly quiet=new QuietTakeovers();
  private readonly next=new Map<string,Patrol>();
  private readonly refreshing=new Map<string,{again:boolean}>();
  private readonly stopping=new Set<string>();
  private readonly clock:ConditionClock;
  constructor(private readonly ports:Ports,private readonly observe=observeDetachedMod){
    this.clock=ports.clock??new ConditionClock(ports.store);
  }

  private read(id:string):Ledger{return this.ports.store.setting<Ledger>(key(id))??{watches:[]};}

  reserveSuccessor(peer:Peer,launchId:()=>string|undefined){
    const ledger=this.read(peer.id),watches=ledger.watches.filter(w=>w.refresh.sessionId===peer.sessionId);
    if(!watches.length)return;
    const reserved=launchId();
    if(!reserved)return;
    let changed=false;
    for(const watch of watches){
      const ids=watch.successors??=[];

      if(!ids.includes(reserved)){ids.push(reserved);changed=true;}
    }
    if(changed)this.save(peer.id,ledger);
  }

  shouldPatrol(id:string){
    const {store}=this.ports,ledger=store.setting<Ledger>(key(id));
    if(!ledger||ledger.pending)return !!ledger;
    const sessionId=store.getPeer(id)?.sessionId;
    return ledger.watches.some(w=>w.refresh.sessionId===sessionId);
  }
  registration(id:string,sessionId:string){
    const {store}=this.ports,ledger=store.setting<Ledger>(key(id));
    if(ledger&&(ledger.watches.some(row=>row.refresh.sessionId===sessionId)||
      ledger.pending&&store.setting<OwnedModRefresh>('modReloadRestart:'+id)?.sessionId===sessionId))
      store.afterCommit('mod_registration',()=>{
        if(store.getPeer(id)?.sessionId===sessionId)this.activity(id,false);
      });
  }

  activity(id:string,changed=true){
    if(changed){
      this.quiet.reset(id);this.next.delete(id);
      const ledger=this.read(id);
      if(ledger.pending?.stop?.manual){
        delete ledger.pending.stop.manual;this.save(id,ledger);
      }
    }
    const active=this.refreshing.get(id);
    if(active){active.again=true;return;}
    if(this.ports.paused(id))return;
    this.ports.background(id,async()=>{
      const request={again:false};
      this.refreshing.set(id,request);
      try{
        do{
          await Promise.resolve();
          request.again=false;
          const peer=this.ports.store.getPeer(id);
          if(!peer||this.ports.paused(id))return;
          await this.patrol(peer);
        }while(request.again);
      }finally{this.refreshing.delete(id);}
    });
  }
  private save(id:string,ledger:Ledger){
    const {store}=this.ports;
    if(!ledger.pending&&!ledger.watches.length){store.deleteSetting(key(id));this.next.delete(id);}
    else store.setSetting(key(id),ledger);
  }
  private scope(peer:Peer){
    const {store,enabled}=this.ports,id=peer.id,member=store.cooperationFor(id);
    if(!member||member.paused||!enabled(id)||!peer.sessionId)return;
    const lease=store.setting<Takeover>('takeover:'+id);
    if(lease&&(!lease.adopted||lease.kind!=='remote'||lease.wait||!activeTakeoverMember(store,lease,peer)))return;
    const binding=store.bindings.current(id);
    if(binding?.transitioning)return;
    return JSON.stringify([member.id,member.membershipId,peer.owner,peer.sessionId,binding?.epoch,lease?.id,
      store.setting<{id:string}>('memberHookBoundary:'+id)?.id]);
  }
  private selection(peer:Peer,ledger:Ledger){
    const watch=ledger.watches.find(w=>w.refresh.sessionId===peer.sessionId&&w.conflictAt!==undefined);
    if(watch)return{subject:watch,trial:watch,conflict:true,since:watch.conflictAt!};
    const subject=pending(this.ports.store,peer);
    if(!subject)return;
    const trial=ledger.pending?.action===action(subject.refresh)?ledger.pending:undefined;
    return{subject:{...subject,witnesses:trial?.witnesses},trial,conflict:false,since:onset(subject.refresh)};
  }
  status(peer:Peer){
    const hold=this.selection(peer,this.read(peer.id));
    if(!hold)return;
    const now=this.clock.read().now,ticket=this.next.get(peer.id);
    const scope=this.scope(peer);
    if(!scope)return;
    const {trial,subject,since,conflict}=hold,grant=trial?.grant?.scope===scope?trial.grant:undefined;
    const progress=trial&&'action'in trial?trial.stop:undefined;
    const hint=!conflict&&progress?.manual?.scope===scope&&subject.refresh.sessionId===peer.sessionId&&
      !this.ports.paused(peer.id)?progress.manual:undefined;
    const manual=hint&&(hint.checking&&!this.stopping.has(peer.id)?{unverified:true}:
      now<(progress?.reviewAt??0)&&performance.now()<(ticket?.verifiedUntil??0)?hint:{checking:true});
    if(!conflict&&!manual&&now-since<QUIET_MS)return;
    return detachedModStatus(peer,subject.refresh,since,{conflict,token:grant?.token,observing:!!grant?.assertion,now,manual,
      busy:grant?.busy,busySince:grant?.busySince,live:!!trial&&('action' in trial?trial.live:!!trial.witnesses?.length),
      rejected:!!trial&&'action' in trial&&trial.rejected});
  }

  async confirm(id:string,value:string,authorize:()=>void){
    const {store,paused}=this.ports;
    const stale=()=>{

      const peer=store.getPeer(id),refresh=store.setting<OwnedModRefresh>('modReloadRestart:'+id);
      const held=peer&&(paused(id)||this.selection(peer,this.read(id))||
        refresh?.committed&&refresh.phase!=='ready'&&matchesModRefreshMember(refresh,peer,store.cooperationFor(id))||
        store.setting<Takeover>('takeover:'+id)||store.setting('managedSessionConflict:'+id)||
        store.setting<PermissionState>('takeoverPermission:'+id)?.inFlight);
      return held?{confirmed:true,expired:true}:{confirmed:true,already_handled:true};
    };
    const peer=store.getPeer(id);
    if(!peer||paused(id))return stale();
    const ledger=this.read(id),hold=this.selection(peer,ledger),grant=hold?.trial?.grant;
    if(!hold||grant?.token!==value||this.scope(peer)!==grant.scope||this.clock.read().now-hold.since<QUIET_MS)return stale();
    const sample=await this.observe(this.ports,peer,hold.subject);
    return store.transaction(()=>{
      authorize();
      const current=store.getPeer(id),latest=this.read(id),target=current&&this.selection(current,latest);
      if(!current||paused(id)||target?.trial?.grant?.token!==value||this.scope(current)!==grant.scope||
        action(target.subject.refresh)!==action(hold.subject.refresh)||!sample.current())return stale();
      if(!this.available(sample,target.conflict)||!sample.transcript||grant.stamp&&grant.stamp!==stamp(sample)){
        if(sample.witnesses?.length)target.trial.witnesses=sample.witnesses;
        if('action' in target.trial)target.trial.live=sample.live==='other'||sample.live==='owned';
        delete target.trial.grant;
        this.save(id,latest);
        return stale();
      }
      target.trial.grant={scope:grant.scope,assertion:randomUUID(),stamp:stamp(sample)};
      this.quiet.reset(id);
      this.save(id,latest);
      this.next.delete(id);
      return{confirmed:true,window:modBackgroundLabel(current,target.subject.refresh)};
    });
  }
  private available(sample:DetachedModEvidence,conflict:boolean){
    return (!sample.exit||conflict&&sample.exit!=='reboot')&&sample.live!=='owned'&&sample.live!=='other'&&['none','idle'].includes(sample.foreground);
  }
  private advance(id:string,grant:Grant|undefined,scope:string|undefined,sample:DetachedModEvidence,since:number){
    const current=stamp(sample),busy=sample.foreground==='busy';
    if(grant&&grant.scope!==scope){this.quiet.reset(id);grant=undefined;}
    if(!scope||sample.live==='other'||sample.live==='owned'||sample.foreground==='conflict'){
      this.quiet.reset(id);return{rejected:!!grant?.assertion};
    }
    if(busy||!current||sample.foreground==='unknown'){
      this.quiet.reset(id);
      if(grant?.assertion)return{grant:{...grant,...(busy?{stamp:undefined,busy:true as const,busySince:grant.busySince??this.clock.read().now}:
        {busy:undefined,busySince:undefined})}};
      return{};
    }
    if(grant?.stamp&&grant.stamp!==current){
      this.quiet.reset(id);return{rejected:!!grant.assertion};
    }
    if(grant?.assertion){
      const ready=this.quiet.observe(id,sample.transcript!,grant.assertion)==='ready';
      return{ready,grant:{...grant,busy:undefined,busySince:undefined,stamp:current}};
    }
    if(this.clock.read().now-since>=QUIET_MS)return{grant:grant??{scope,token:token(),stamp:current}};
    return{};
  }

  async patrol(peer:Peer,scheduled=false){
    const {store,paused}=this.ports,id=peer.id;
    const ledger=this.read(id),subject=pending(store,peer);
    if(!subject&&!ledger.pending&&!ledger.watches.some(w=>w.refresh.sessionId===peer.sessionId))return false;
    const due=this.next.get(id),now=performance.now();
    const held=()=>!!pending(store,store.getPeer(id)??peer)||detachedModConflict(store,id);

    if(paused(id)||this.stopping.has(id)||scheduled&&(this.refreshing.has(id)||due&&now<due.due&&due.due-now<=10_000))return held();
    const ticket:Patrol={due:now+10_000,verifiedUntil:due?.verifiedUntil};
    this.next.set(id,ticket);
    const scope=this.scope(peer),before=JSON.stringify(ledger);
    const trial=subject&&ledger.pending?.action===action(subject.refresh)?ledger.pending:undefined;

    const watches=ledger.watches.filter(w=>w.refresh.sessionId===peer.sessionId);
    const rows:DetachedModSubject[]=[...watches];
    if(subject)rows.push({...subject,witnesses:trial?.witnesses});
    const samples=await Promise.all(rows.map(row=>this.observe(this.ports,peer,row)));
    const current=()=>{
      const member=store.getPeer(id);
      return this.next.get(id)===ticket&&!!member&&!paused(id)&&this.scope(member)===scope&&JSON.stringify(pending(store,member))===JSON.stringify(subject)&&
        JSON.stringify(this.read(id))===before&&samples.every(sample=>sample.current());
    };
    let stop:{sample:DetachedModEvidence;target:string;review:boolean}|undefined;
    store.transaction(()=>{
      if(!current()){this.quiet.reset(id);return;}
      const turn=ledger.turn;

      const writer=(sample:DetachedModEvidence)=>peer.sessionId&&sample.writer&&claudeTurnWindow(peer.sessionId,sample.writer);
      const ended=(sample:DetachedModEvidence)=>turn&&sample.foreground==='idle'&&turn===writer(sample)&&sample.transcript;
      const busy=samples.find(sample=>sample.foreground==='busy'&&sample.writer);
      if(busy)ledger.turn=writer(busy)||undefined;
      else if(samples.some(sample=>sample.foreground==='none'||sample.foreground==='idle'&&(sample.transcript||writer(sample)!==turn)))delete ledger.turn;
      const afterTurn=(grant?:Grant)=>grant?.assertion?{...grant,stamp:undefined}:undefined;
      const prior=held(),at=this.clock.sample().now;
      let conflict=false;
      const active=watches.filter((watch,index)=>{
        const sample=samples[index]!;

        if(sample.activeSuccessors&&watch.successors){
          const latest=watch.successors.at(-1),activeIds=sample.activeSuccessors;
          watch.successors=watch.successors.filter(id=>id===latest||activeIds.has(id));
        }
        const writing=stamp(sample),foreign=!!sample.witnesses?.length;

        if(sample.foreground==='busy')delete watch.stamp;
        else if(ended(sample)){delete watch.stamp;watch.grant=afterTurn(watch.grant);}
        if(sample.foreground!=='busy'&&!foreign&&writing&&watch.stamp&&writing!==watch.stamp)watch.unaccounted=true;
        if(sample.exit&&!foreign&&(!watch.unaccounted||sample.exit==='reboot'))return false;
        if(sample.foreground!=='busy'&&writing)watch.stamp=writing;
        watch.witnesses=sample.witnesses;
        if(foreign||watch.unaccounted){
          watch.conflictAt??=at;

          const result=conflict?{}:this.advance(id,watch.grant,scope,sample,watch.conflictAt);
          watch.grant=result.grant;
          if(result.ready){delete watch.unaccounted;delete watch.conflictAt;delete watch.grant;this.quiet.reset(id);}
          else conflict=true;
        }else{delete watch.conflictAt;delete watch.grant;}
        return true;
      });
      ledger.watches=ledger.watches.filter(w=>w.refresh.sessionId!==peer.sessionId).concat(active);
      if(subject){
        const sample=samples.at(-1)!,{refresh}=subject;
        const grant=ended(sample)?afterTurn(trial?.grant):trial?.grant;
        const result=sample.exit||conflict?{}:this.advance(id,grant,scope,sample,onset(refresh));
        if(sample.exit||result.ready){
          writeOwnedModRefresh(store,id,null);
          delete ledger.pending;
          if(!conflict)this.quiet.reset(id);
          if(result.ready||sample.witnesses?.length)ledger.watches.push({...subject,releasedAt:at,successors:[],stamp:stamp(sample),
            witnesses:sample.witnesses,conflictAt:sample.witnesses?.length?at:undefined});
        }else{
          const row:Trial=trial??{action:action(refresh)};
          row.grant=result.grant;
          row.live=sample.live==='other'||sample.live==='owned';
          row.witnesses=sample.witnesses;
          if(result.rejected)row.rejected=true;
          if(result.grant?.assertion)delete row.rejected;
          ledger.pending=row;
          const received=sample.receipt&&sample.receipt!=='unverified'?sample.receipt:undefined;
          const candidate=received??sample.owned,target=candidate&&stopTarget(candidate);
          const attempts=stopAttempts(row,subject);
          if(sample.receipt){
            const saved=row.stop??={target:target??'',attempts,retryAt:0};
            saved.receipt=true;
            if(received&&target){
              saved.target||=target;
              if(saved.target===target)saved.receiptSince??=at;
            }
          }
          const progress=row.stop,review=!!progress?.receipt||attempts>=3;

          if(!scope||conflict||!target||progress&&progress.target!==target||
            review&&peer.sessionId!==refresh.sessionId||progress?.receipt&&!received){
            if(progress)delete progress.manual;
            delete ticket.verifiedUntil;
          }else{
            const manual=progress?.manual;
            if(progress?.reviewAt!==undefined&&at<progress.reviewAt){

              if(!manual||manual.scope!==scope||manual.stamp!==stamp(sample))
                progress.manual={scope,checking:true,stamp:stamp(sample)};
              ticket.verifiedUntil=performance.now()+30_000;
            }else if(at>=(progress?.receipt?(progress.receiptSince??at)+120_000:progress?.retryAt??0)){
              stop={sample,target,review};

              if(review){
                const saved=row.stop??={target,attempts,retryAt:0};
                saved.reviewAt=at+QUIET_MS;
                saved.manual={scope,checking:true,stamp:stamp(sample)};
                delete ticket.verifiedUntil;
              }
            }
          }
        }
      }else delete ledger.pending;
      if(JSON.stringify(ledger)!==before){
        this.clock.save(at);
        this.save(id,ledger);
      }
      if(prior!==held()){
        store.deliveryChanged(id);
        store.afterCommit('mod_detached',()=>this.ports.wake(id));
      }
    });
    if(stop&&subject&&scope){
      const {sample:checked,target,review}=stop,observedAt=performance.now();
      const claim=(idleAt=observedAt,handle?:string)=>store.transaction(()=>{
        const member=store.getPeer(id),latest=this.read(id);
        const row=latest.pending,at=this.clock.sample().now;
        if(!member||paused(id)||scope!==this.scope(member)||this.next.get(id)!==ticket||performance.now()-idleAt>5000||JSON.stringify(subject)!==JSON.stringify(pending(store,member))||
          !row||row.action!==action(subject.refresh)||row.stop&&(row.stop.target!==target||!review&&(row.stop.receipt||at<row.stop.retryAt))||
          detachedModConflict(store,id)||!checked.current())throw new BridgeError('session_changed','原后台归属或请求已经改变，未提交停止。');
        const previous=stopAttempts(row,subject);
        if(review){
          if(!row.stop?.reviewAt||at>=row.stop.reviewAt)throw new BridgeError('session_changed','原后台的空闲核验已经过期。');
          row.stop.manual={scope,handle,stamp:stamp(checked)};
          row.stop.reviewAt=at+QUIET_MS;
          ticket.verifiedUntil=performance.now()+30_000;
          this.clock.save(at);
          this.save(id,latest);
          return false;
        }
        if(previous>=3)return false;
        const attempts=previous+1;
        row.stopped=true;
        row.stop={attempts,target,retryAt:at+15000*attempts};
        this.clock.save(at);
        this.save(id,latest);
        return true;
      });
      this.stopping.add(id);
      try{await this.ports.stop(peer,subject,checked,claim,review);}
      finally{this.stopping.delete(id);}
    }
    return held();
  }
}
