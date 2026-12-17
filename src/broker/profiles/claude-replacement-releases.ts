import type {Peer} from '../../types.js';
import type {Store} from '../../storage/store.js';
import {nativeOwnership} from '../../process/owned-native.js';
import {BridgeError} from '../../shared/errors.js';
import {QUIET_MS} from '../../shared/status-visibility.js';
import type {StatusProblem} from '../../integration/room-copy.js';
import type {BrokerLifecycleCoordinator} from '../lifecycle/coordinator.js';
import {RETIREMENT_RECHECK_MS} from '../recovery/retirement-state.js';
import {custody,custodyFamily,matchesRelease,policyFor,receipt,releaseOf,retirement,stageKey,superseded,transferred,
  type Replacement,type ReplacementRelease} from './claude-replacement-ledger.js';

type Lifecycle=Pick<BrokerLifecycleCoordinator,'reconcileUnregisteredCreation'|'queueRetirements'|'retirements'>;

export function releaseText(target:string,old:boolean){
  const command='nxbridge retire --member '+target;
  return {zh:(old?'原来的后台 Claude 已离开房间':'更换用的新后台 Claude 没有入房')+
    '，退出情况仍在核实。需要立即复核时，在独立终端运行 '+command+'。',
    en:(old?'The previous Claude left the room.':'The staged Claude did not join the room.')+
      ' Exit is unconfirmed. For an immediate recheck the user can run '+command+' in a separate terminal.'};
}

export function offline(store:Store,id:string){
  return store.getPeer(id)?.state==='offline'&&!store.activeEndpoints(id).length&&!store.cooperationFor(id);
}


export class ClaudeReplacementReleases {
  private readonly next=new Map<string,number>();
  constructor(private store:Store,private home:string,private lifecycle:Lifecycle){}

  reserved(peer:Peer){
    return this.store.faults.map('replacement_claim',this.store.settingKeys(custodyFamily),k=>k,
      k=>this.store.setting<ReplacementRelease>(k)).some(claim=>claim&&claim.phase!=='releaseOld'&&
        claim.old===peer.id&&claim.session===peer.sessionId);
  }

  status(now=Date.now()):StatusProblem[]{
    return this.store.faults.map('replacement_status',this.store.settingKeys(custodyFamily),k=>k,k=>{
      const release=this.store.setting<ReplacementRelease>(k);
      if(!release||transferred(this.store,release)||now-release.since<QUIET_MS)return[];
      return [{code:'claude_replacement_retirement',owner:'auto' as const,member_id:release.target,since:release.since,
        ...releaseText(release.target,release.phase==='releaseOld')}];
    }).flat();
  }

  private retain(release:ReplacementRelease){
    const {target,id}=release,k=custody(target),prior=this.store.setting<ReplacementRelease>(k);
    if(prior&&prior.id!==id||transferred(this.store,release))return;
    if(release.receipt&&offline(this.store,target))return;
    this.store.setSetting(k,{...release,...prior});
  }

  detach(op:Replacement){
    if(op.stage&&['submitted','checking','waiting','discarding','retiring'].includes(op.phase))
      this.retain(releaseOf(this.store,op));
  }


  repair(active:ReadonlySet<string>){
    const {store}=this;
    const keys=['claudeReplacementStage','claudeReplacementRetire','claudeReplacementReceipt'].flatMap(f=>store.settingKeys(f));
    for(const k of keys)store.faults.sync('replacement_orphan:'+k,()=>{
      const id=store.setting<string>(k),target=k.split(':')[1]!;
      if(!id||active.has(id))return;
      store.transaction(()=>{
        const stage=store.setting(stageKey(target))===id,retire=store.setting(retirement(target))===id;
        if(stage||retire){
          const session=store.getPeer(target)?.sessionId??undefined,policy=stage?policyFor(store,target):undefined;
          const saved=store.claudeRetirement(target)?.reservation;
          this.retain({id,target,since:store.settingUpdatedAt(k)??Date.now(),
            phase:stage?(retire&&session?'releaseStage':'checkLaunch'):'releaseOld',
            targetSession:saved?.sessionId??policy?.sessionId??session,launchId:saved?.launchId??policy?.creationRuntimeId,
            reservation:policy?.reservation,receipt:retire&&store.setting(receipt(target))===id?true:undefined});
        }
        for(const marker of [stageKey(target),retirement(target),receipt(target)])
          if(store.setting(marker)===id)store.deleteSetting(marker);
      });
    });
  }

  private async advance(release:ReplacementRelease,force:boolean){
    const {store}=this,{target,id}=release,k=custody(target);
    if(transferred(store,release)||release.receipt&&offline(store,target)){
      store.deleteSetting(k);this.next.delete(id);return;
    }
    let peer=store.getPeer(target);
    if(!peer||release.receipt||superseded(store,release))return;
    if(release.phase==='checkLaunch'){
      if(!peer.sessionId){
        if(!force&&(this.next.get(id)??0)>Date.now())return;
        this.next.set(id,Date.now()+RETIREMENT_RECHECK_MS);
        const authorize=()=>{
          if(store.setting<ReplacementRelease>(k)?.id!==id||transferred(store,release)||superseded(store,release)||!this.submissionMatches(release))
            throw new BridgeError('session_changed','更换时的原生启动预约已经变化，未接续后台。');
        };
        if(!this.submissionMatches(release))return;
        await this.lifecycle.reconcileUnregisteredCreation(peer,'continue',authorize);
        if(store.setting<ReplacementRelease>(k)?.id!==id||transferred(store,release))return;
        peer=store.peer(target);
        if(!peer.sessionId){

          if(offline(store,target)){store.deleteSetting(k);this.next.delete(id);}
          return;
        }
      }
      if(peer.sessionId===release.session)return;
      release={...release,phase:'releaseStage',targetSession:peer.sessionId};
    }else if(this.lifecycle.retirements()[target])return;
    if(!matchesRelease(store,this.home,release))return;
    this.next.delete(id);
    store.transaction(()=>{
      if(store.setting<ReplacementRelease>(k)?.phase!==release.phase)store.setSetting(k,release);
      if(!this.lifecycle.retirements()[target])this.lifecycle.queueRetirements([target]);
    });
  }

  submissionMatches(release:ReplacementRelease){
    const {target,launchId,reservation}=release,policy=policyFor(this.store,target);
    const native=nativeOwnership(this.home,target,{includePreviousBoot:true});
    return !!launchId&&native?.peerId===target&&!native.releasedToUser&&native.id===launchId&&
      policy?.creationRuntimeId===launchId&&policy.reservation===reservation&&native.submission?.reservation===reservation;
  }

  async tick(target?:string){
    const keys=target?[custody(target)]:this.store.settingKeys(custodyFamily);
    for(const k of keys)await this.store.faults.run('replacement_release:'+k,async()=>{
      const release=this.store.setting<ReplacementRelease>(k);
      if(release&&custody(release.target)===k)await this.advance(release,!!target);
    });
  }
}
