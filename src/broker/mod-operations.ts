import {z} from 'zod';
import {holdsInbox,observeReloadEligibility,occupied,reloadRecord,returningReload,tracksReload,type CleanTurn,type ModReloadRecord} from '../integration/mod/mod-reload-ledger.js';
import {MOD_REVISION} from '../mod-revision.js';
import {probeProcesses} from '../process/process.js';
import {BridgeError} from '../shared/errors.js';
import type {Store} from '../storage/store.js';
import type {Actor,Peer} from '../types.js';
import {clearReloadCommand,expireReload,recordReloadAttempt,reconcileReload,reloadBlocked,reloadCommand,reloadStatusView,
  RELOAD_BLOCKERS,RELOAD_RESULTS,RELOAD_TRIGGERS,type ReloadSource} from '../integration/mod/mod-reload.js';
import type {DeliveryHealth} from './health/delivery.js';
import type {PairAnomalies} from './pairing/pair-anomalies.js';
import {actorSchema,processSchema} from './requests/contracts.js';
import {currentMemberEndpoint} from './rooms/member-facts.js';
import {compactKey,inboxWrites,markerUntil,modDeliveryHeld,ModMergeBusy,reloadInboxHeld,reloadWindowBusy} from './health/mod-inbox.js';

const completed_at=z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const blocker=z.enum(RELOAD_BLOCKERS),lease_id=z.string().uuid();
const update=z.discriminatedUnion('kind',[
  z.object({kind:z.literal('waiting')}),
  z.object({kind:z.literal('blocked'),completed_at,blocker}),
  z.object({kind:z.literal('reserve'),completed_at,lease_protocol:z.literal(1).optional()}),
  z.object({kind:z.literal(['invoke','returned']),completed_at,lease_id}),
  z.object({kind:z.enum(RELOAD_RESULTS),completed_at,lease_id:lease_id.optional(),text:z.string().max(160).optional(),
    trigger:z.enum(RELOAD_TRIGGERS).optional(),blocker:blocker.optional()}),
]);
const reloadRequest=z.object({actor:actorSchema,native:processSchema.optional(),attempt_id:z.string().uuid(),
  target_revision:z.string().regex(/^[a-f0-9]{16}$/),update:update.optional(),
  manual_reload:z.boolean().optional().catch(undefined),mod_revision:z.string().min(1).max(128).optional().catch(undefined)});
const compactId=z.string().min(1).max(256);
const compactRequest=z.object({actor:actorSchema,phase:z.enum(['enter','finish']),compact_id:compactId,
  native:processSchema,compaction:z.object({id:compactId,at:completed_at}).optional()});
interface Compaction {id:string;binding:NonNullable<Actor['binding']>;source:ReloadSource}
type Native=z.infer<typeof processSchema>;
const sameProcess=(source:ReloadSource|undefined,native:{pid?:number|null;procStart?:string|null}|undefined)=>
  !!source&&source.pid===native?.pid&&source.procStart===native.procStart;

interface ModPorts {
  live:()=>boolean;
  enabled:(id:string)=>boolean;
  actor:(actor:Actor)=>Peer;
  restarting:(peer:Peer)=>boolean;
  refreshing:(peer:Peer)=>boolean;
  compacted:(peer:Peer,id:string,at:number)=>void;
  wake:(id:string)=>void;
}


export class ModOperations {
  private pending?:Set<string>;
  private readonly clocks=new Set<string>();
  private nextProbe=0;
  constructor(private store:Store,private evidence:PairAnomalies,private notices:DeliveryHealth,private ports:ModPorts,
    private probe=probeProcesses){
    evidence.reloadGate=(peer,now,legacyOnly)=>this.manualHeld(peer,now,legacyOnly);
    store.onModWindowChange=id=>{
      if(this.clocks.has(id))store.afterCommit('mod_window',()=>this.observe(id));
    };
    inboxWrites(store).gateChanged=()=>this.gatesChanged();
  }
  private closed=false;
  close(){
    this.closed=true;
    this.store.onModWindowChange=undefined;
    inboxWrites(this.store).gateChanged=undefined;
    this.evidence.reloadGate=undefined;
    this.clocks.clear();
  }
  revision(id:string){return inboxWrites(this.store).revision(id);}
  changed(id:string){
    inboxWrites(this.store).changed(id);
    this.observe(id);
  }

  gatesChanged(){
    if(this.closed)return;
    this.store.faults.sync('mod_clock_index',()=>this.holds());
    for(const id of this.clocks)this.observe(id);
  }
  completed(peer:Peer,turnId:string,completedAt:number){
    if(peer.owner==='user')this.observe(peer.id,{turnId,completedAt});
  }
  private observe(id:string,completion?:CleanTurn){
    if(this.closed||!completion&&!this.clocks.has(id))return;
    this.store.faults.sync('mod_clock:'+id,()=>{
      const now=Date.now(),record=this.store.setting<ModReloadRecord>('modReload:'+id),peer=this.store.getPeer(id);
      const evidence=peer&&peer.owner==='user'&&this.evidence.modEvidence(peer);
      if(!record||!peer||!evidence||record.scope!==evidence.scope||record.targetRevision!==MOD_REVISION||evidence.legacyOnly){
        this.clocks.delete(id);
        return;
      }
      const endpoint=currentMemberEndpoint(this.store,peer);
      const gate=endpoint?.mode==='claude-inbox'&&endpoint.questionSupport&&!this.otherOwner(peer)&&!this.reloadHeld(peer,endpoint)
        ?markerUntil(this.store,id,endpoint):undefined;
      const busy=peer.state!=='ready'||reloadWindowBusy(endpoint);
      if(observeReloadEligibility(this.store,id,record,now,evidence,gate,busy,completion))this.clocks.add(id);
      else this.clocks.delete(id);
    });
  }
  private pendingReload(id:string){return occupied(this.store.setting<ModReloadRecord>('modReload:'+id));}
  private compact(id:string){return this.store.setting<Compaction>(compactKey(id));}

  private holds(){
    if(!this.pending){
      const ids=new Set<string>();
      for(const key of this.store.settingKeys('modReload')){
        const id=key.slice('modReload:'.length);

        const record=this.store.setting<ModReloadRecord>(key);
        if(occupied(record))ids.add(id);
        if(record&&tracksReload(record))this.clocks.add(id);
      }
      for(const key of this.store.settingKeys('modCompact'))if(this.store.setting(key))ids.add(key.slice('modCompact:'.length));
      this.pending=ids;
    }
    return this.pending;
  }

  merge(from:Peer,to:Peer){
    if(from.host!=='claude')return;
    const compact=this.compact(from.id),reload=reloadRecord(this.store,from.id,Date.now());
    if(compact||occupied(reload)){
      if(this.compact(to.id)||reloadBlocked(this.store,to.id))throw new ModMergeBusy(to.name);
      if(compact)this.store.setSetting(compactKey(to.id),compact);
      if(occupied(reload))this.store.setSetting('modReload:'+to.id,{...reload,scope:undefined});
    }
    inboxWrites(this.store).merge(from.id,to.id);
    this.store.afterCommit('mod_merge',()=>{
      this.pending?.delete(from.id);
      if(compact||occupied(reload))this.pending?.add(to.id);
    });
  }
  private otherOwner(peer:Peer,physicalOnly=false){
    const held=this.holds();
    if(!held.size)return;
    const endpoint=currentMemberEndpoint(this.store,peer);
    for(const id of held){
      if(id===peer.id)continue;
      const record=reloadRecord(this.store,id,Date.now()),phase=record?.progress;
      if(sameProcess(this.compact(id)?.source,endpoint))return id;
      if((physicalOnly?holdsInbox(record):occupied(record))&&
        sameProcess(record?.command?.source??(phase?.kind==='reserved'?phase.source:undefined),endpoint))return id;
    }
  }
  blocksDelivery(peer:Peer){
    return peer.host==='claude'&&(modDeliveryHeld(this.store,peer.id)||!!this.otherOwner(peer,true));
  }
  private inbox(peer:Peer,physicalOnly=false){
    if(inboxWrites(this.store).held(peer.id,currentMemberEndpoint(this.store,peer)))return true;
    const group=this.store.cooperationFor(peer.id);
    if(!group)return false;


    return physicalOnly?this.store.hasSendingDelivery(peer.id,group):
      !!this.store.restartUnsettled(peer.id)||this.notices.pendingNoticeReceipts(group.id,peer.id).size>0;
  }
  busy(peer:Peer,physicalOnly=false){
    const held=physicalOnly?this.blocksDelivery(peer):this.compact(peer.id)||reloadBlocked(this.store,peer.id)||this.otherOwner(peer);
    return !!held||this.inbox(peer,physicalOnly);
  }
  private source(peer:Peer,actor:Actor):ReloadSource{
    if(peer.host!=='claude'||peer.sessionId!==actor.sessionId||actor.via)
      throw new BridgeError('subagent_denied','插件重载和压缩只接受 Claude 根会话。');
    const ep=currentMemberEndpoint(this.store,peer);
    if(!actor.binding||ep?.mode!=='claude-inbox'||!ep.pid||!ep.procStart||ep.bindingEpoch!==actor.binding.epoch)
      throw new BridgeError('stale_context','插件所属窗口已改变。');
    const {pid,procStart,epoch,bindingEpoch,generationFormat}=ep;
    return {pid,procStart,epoch,bindingEpoch,generationFormat,sessionId:actor.sessionId};
  }
  private writable(){
    if(!this.ports.live())throw new BridgeError('handoff_retry','协调器正在交接，插件操作尚未提交。');
  }

  private reloadHeld(peer:Peer,endpoint=currentMemberEndpoint(this.store,peer)){
    return !this.ports.live()||!this.ports.enabled(peer.id)||peer.state==='paused'||!!this.compact(peer.id)||
      this.ports.refreshing(peer)||this.ports.restarting(peer)||
      reloadInboxHeld(this.store,this.notices,peer,endpoint);
  }
  private offerHeld(peer:Peer,now:number,endpoint=currentMemberEndpoint(this.store,peer)){
    return !endpoint||this.reloadHeld(peer,endpoint)||markerUntil(this.store,peer.id,endpoint)>now;
  }
  private manualHeld(peer:Peer,now:number,legacyOnly?:boolean){
    const endpoint=currentMemberEndpoint(this.store,peer);
    return !!this.otherOwner(peer)||this.offerHeld(peer,now,endpoint)||reloadWindowBusy(endpoint,legacyOnly);
  }
  status(peer:Peer,offer:boolean){
    const current=this.evidence.modStale(peer)?.evidence,other=this.otherOwner(peer);
    const owner=other??peer.id,compact=this.compact(owner),endpoint=currentMemberEndpoint(this.store,peer);
    const now=Date.now(),available=!!current&&!other&&!this.offerHeld(peer,now,endpoint);
    const view=reloadStatusView(this.store,peer,current,MOD_REVISION,offer&&available,now,!available||reloadWindowBusy(endpoint,current?.legacyOnly));
    if(view.integrationAction&&peer.owner==='user'&&!this.clocks.has(peer.id))
      this.store.afterCommit('mod_offer',()=>this.clocks.add(peer.id));
    if(other||view.integrationReloadCommand||this.holds().has(owner)&&endpoint?.modRevision===MOD_REVISION){
      const command=reloadCommand(this.store,owner);
      if(command&&sameProcess(command.source,endpoint)&&(!command.legacy||endpoint?.modRevision===MOD_REVISION)){
        const {attemptId,targetRevision,completedAt,leaseId}=command;
        view.integrationReloadCommand={attemptId,targetRevision,completedAt,leaseId,...(command.legacy?{legacy:true}:{})};
      }else delete view.integrationReloadCommand;
    }
    return {compactProtocol:1,...(compact&&sameProcess(compact.source,endpoint)?{integrationCompact:{compactId:compact.id}}:{}),...view};
  }
  reload(raw:unknown){
    this.writable();
    const p=reloadRequest.parse(raw);
    const result=this.store.transaction(()=>this.updateReload(p));


    if(!p.update)throw new BridgeError('reload_protocol_required','旧版插件不能确认重载结束，未授予执行许可。');
    return result;
  }
  private returned(p:z.infer<typeof reloadRequest>,native:Native){
    const {actor,update}=p;
    if(actor.host!=='claude'||actor.via||!update||!('lease_id'in update))throw new BridgeError('stale_context','重载回执与原窗口不符。');
    const binding=actor.binding&&this.store.bindings.get(actor.binding.key);
    const ids=new Set(this.holds());
    if(binding)ids.add(binding.peerId);
    for(const id of ids){
      const phase=reloadRecord(this.store,id,Date.now())?.progress;
      if(!phase||phase.kind==='waiting'||phase.leaseId!==update.lease_id)continue;
      const source=phase.source;
      if(!source||!sameProcess(source,native))throw new BridgeError('stale_context','重载回执与原进程不符。');

      const active=binding?.peerId===id&&binding.active&&!binding.transitioning&&binding.epoch===actor.binding?.epoch&&
        binding.epoch===source.bindingEpoch&&source.sessionId===actor.sessionId&&binding.sessionId===actor.sessionId;

      if(!phase.leaseProtocol){
        const successor=binding?.active&&binding.epoch===actor.binding?.epoch&&this.store.getPeer(binding.peerId);
        const endpoint=successor&&currentMemberEndpoint(this.store,successor);
        if(update.kind!=='returned'||!endpoint||endpoint.modRevision!==MOD_REVISION||!sameProcess(source,endpoint))
          throw new BridgeError('stale_context','旧插件的重载回执尚未核实后继窗口。');
      }
      const cancel=!phase.invoked&&update.kind==='deferred';
      const result=recordReloadAttempt(this.store,id,p.attempt_id,p.target_revision,undefined,Date.now(),
        active?update:{kind:cancel?'deferred':'returned',completed_at:update.completed_at,lease_id:phase.leaseId!},source);

      if(active&&phase.kind==='reserved'&&phase.invoked&&update.kind!=='returned'&&p.manual_reload!==undefined&&p.mod_revision){
        const endpoint=currentMemberEndpoint(this.store,this.store.peer(id));
        if(endpoint?.epoch===source.epoch&&endpoint.modRevision===p.mod_revision&&endpoint.manualReload!==p.manual_reload)
          this.store.saveEndpoint({...endpoint,manualReload:p.manual_reload});
      }
      this.store.afterCommit('mod_reload',()=>this.released(id));
      return result;
    }
    throw new BridgeError('reload_attempt_stale','自动重新加载的记录已过期。');
  }
  private released(id:string){
    inboxWrites(this.store).changed(id);

    if(!this.compact(id)&&!this.pendingReload(id))this.pending?.delete(id);
    this.gatesChanged();
    this.ports.wake(id);
  }
  private updateReload(p:z.infer<typeof reloadRequest>){
    if(p.native&&returningReload(p.update))return this.returned(p,p.native);
    const peer=this.ports.actor(p.actor),source=this.source(peer,p.actor);
    const kind=p.update?.kind;
    if(!this.ports.enabled(peer.id)&&(!kind||['reserve','blocked','waiting','invoke'].includes(kind)))return {recorded:false};

    if((kind==='reserve'||kind==='invoke')&&(this.otherOwner(peer)||this.offerHeld(peer,Date.now())))return {recorded:false};
    const evidence=p.target_revision===MOD_REVISION?this.evidence.modStale(peer)?.evidence:undefined;
    const result=recordReloadAttempt(this.store,peer.id,p.attempt_id,p.target_revision,evidence,Date.now(),p.update,source);
    if(result.recorded)this.store.afterCommit('mod_reload',()=>{
      if(kind&&kind!=='waiting'&&kind!=='blocked'&&kind!=='reserve'&&kind!=='invoke')return this.released(peer.id);
      inboxWrites(this.store).changed(peer.id);
      if(kind==='reserve'||kind==='invoke'){
        this.pending?.add(peer.id);
        this.gatesChanged();
      }else this.observe(peer.id);
    });
    return result;
  }
  compaction(raw:unknown){
    this.writable();
    const p=compactRequest.parse(raw);
    return this.store.transaction(()=>this.updateCompact(p));
  }
  private updateCompact(p:z.infer<typeof compactRequest>){
    const {actor,native,compact_id:id,compaction}=p;
    if(actor.host!=='claude'||actor.via||compaction&&compaction.id!==id)
      throw new BridgeError('stale_context','压缩回执与原窗口不符。');
    if(p.phase==='finish'){

      const binding=actor.binding&&this.store.bindings.get(actor.binding.key);
      const owner=[...this.holds()].find(key=>this.compact(key)?.id===id);
      const lease=owner&&this.compact(owner);
      if(lease&&!sameProcess(lease.source,native))throw new BridgeError('stale_context','压缩回执与原进程不符。');

      if(compaction&&binding?.active&&!binding.transitioning&&binding.epoch===actor.binding?.epoch&&
        binding.pid===native.pid&&binding.procStart===native.procStart&&binding.sessionId===actor.sessionId&&
        (!lease||binding.peerId===owner&&binding.epoch===lease.binding.epoch&&binding.key===lease.binding.key))
        this.ports.compacted(this.store.peer(binding.peerId),id,compaction.at);
      if(owner){
        this.store.setSetting(compactKey(owner),null);
        this.store.afterCommit('mod_compact',()=>this.released(owner));
      }
      return {recorded:true};
    }
    if(!actor.binding)throw new BridgeError('stale_context','压缩请求缺少窗口绑定。');
    const peer=this.ports.actor(actor),source=this.source(peer,actor);
    if(source.pid!==native.pid||source.procStart!==native.procStart)throw new BridgeError('stale_context','压缩请求的原生窗口已改变。');
    if(!this.ports.enabled(peer.id))return {disabled:true};
    const held=this.compact(peer.id);
    if(held)return {granted:held.id===id&&held.binding.epoch===actor.binding.epoch&&held.binding.key===actor.binding.key};
    if(this.busy(peer,true)||this.ports.restarting(peer)||this.ports.refreshing(peer))return {granted:false};
    this.store.setSetting(compactKey(peer.id),{id,source,binding:actor.binding} satisfies Compaction);
    this.store.afterCommit('mod_compact',()=>{inboxWrites(this.store).changed(peer.id);this.pending?.add(peer.id);this.gatesChanged();});
    return {granted:true};
  }

  async patrol(){
    if(!this.ports.live())return;
    const checks:{source:ReloadSource;release:()=>void}[]=[];
    const now=Date.now(),probeDue=now>=this.nextProbe;
    for(const id of this.holds()){
      const peer=this.store.getPeer(id),lease=this.compact(id);
      if(lease){
        if(probeDue)checks.push({source:lease.source,release:()=>{
          const held=this.compact(id);
          if(held?.id!==lease.id||!sameProcess(held.source,lease.source))return;
          this.store.setSetting(compactKey(id),null);this.released(id);
        }});
        if(!this.pendingReload(id))continue;
      }
      const evidence=peer&&this.evidence.modEvidence(peer);
      if(peer&&(evidence||currentMemberEndpoint(this.store,peer)))reconcileReload(this.store,id,evidence,MOD_REVISION,now);
      else expireReload(this.store,id,now);
      if(!reloadBlocked(this.store,id,now)){if(!lease)this.released(id);continue;}
      if(!probeDue)continue;
      const command=reloadCommand(this.store,id);
      if(command?.source)checks.push({source:command.source,release:()=>{
        if(clearReloadCommand(this.store,id,command))this.released(id);
      }});
    }
    if(!checks.length)return;
    this.nextProbe=now+10_000;
    const states=await this.probe(checks.map(c=>c.source));
    if(this.ports.live())checks.forEach((c,index)=>{if(states[index]==='dead')c.release();});
  }
}
