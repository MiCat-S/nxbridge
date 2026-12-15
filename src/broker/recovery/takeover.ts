import { randomUUID } from 'node:crypto';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {readLinuxProcess} from '../../process/posix/posix-process.js';
import {readWindowsJobMembers,readWindowsJobState} from '../../process/windows/windows-hook-identity.js';
import {containerCompletionFile,windowsCompletionMatches} from '../../process/owned-processes.js';
import {bridgeHome} from '../../shared/local-paths.js';
import type { Store } from '../../storage/store.js';
import type { Endpoint, Peer, RegisterInput } from '../../types.js';
import {BridgeError,RuntimeRecoveryHold} from '../../shared/errors.js';
import { processArguments, codexAppServerArguments, generationFormat, liveProcess, processAncestors, processIdentity, probeProcesses } from '../../process/process.js';
import { registrationWindow,windowKey } from '../../integration/hooks/session-bindings.js';
import {requireMemberEnabled} from '../member-control.js';
import { hostingRecord, writeHosting } from './session-hosting.js';
import {sameDirectory} from '../../shared/files.js';
import {matchingCodexForegroundWindows} from '../../hosts/codex/codex-foreground.js';
import {codexDeliveryHoldText} from '../delivery/codex-delivery-hold-text.js';
import type {TakeoverPermissionEvidence} from '../../hosts/takeover-permission.js';
import type {TakeoverPermissions} from './takeover-permission.js';
import type {PartnerProfiles} from '../profiles/partner-profile.js';
import {closeAgyForeground,recordClosedAgyGeneration} from '../rooms/agy-closure.js';

export interface Takeover {id:string;peerId:string;pairId:string;cooperationKind?:'room'|'pair';membershipId?:string|null;sessionId:string;kind:'remote'|'child';startedAt:number;endpoint?:Endpoint;foreground?:{pid:number;procStart:string};controller?:{pid:number;procStart:string};handle?:string;nextObservation?:number;handoffId?:string;adopted?:{endpoint?:Endpoint;retirementChecked?:boolean};permissionBaseline?:TakeoverPermissionEvidence;
  agy?:{configHome:string;ready?:true;wrapper?:true;release?:true;gated?:true;group?:number;job?:WindowJob;endpointEpoch?:string;bindingEpoch?:string};
  claude?:{generation:string;ready:boolean};
}
interface WindowJob {name:string;holder:{pid:number;startedAt:string}}
export async function dedicatedGroup(pid:number):Promise<number|undefined>{
  if(pid<=1)return;
  const group=process.platform==='linux'?readLinuxProcess(pid,false)?.group:
    Number((await promisify(execFile)('/bin/ps',['-p',String(pid),'-o','pgid='],{timeout:2000})).stdout.trim());
  return group===pid?group:undefined;
}
function windowGroupEnded(group:number):boolean{

  try{process.kill(-group,0);return false;}
  catch(error){return (error as NodeJS.ErrnoException).code==='ESRCH';}
}
export function takeoverMembershipMatches(store:Store,lease:Takeover):boolean{
  const membership=store.cooperationFor(lease.peerId);
  return membership?.id===lease.pairId&&(lease.membershipId===undefined?
    membership.kind==='pair'||membership.legacyMember===true:membership.membershipId===lease.membershipId);
}
export type TakeoverReturn='ended'|'not_started';
const key=(peerId:string)=>'takeover:'+peerId;
function matchesRemoteCodexTakeover(store:Store,lease:Takeover,peer:Peer,endpoint:Endpoint):boolean{
  const original=lease.endpoint,native=endpoint.native??endpoint,held=original?.native??original;

  return lease.kind==='remote'&&lease.peerId===peer.id&&lease.sessionId===peer.sessionId&&takeoverMembershipMatches(store,lease)
    &&original?.mode==='app-server'&&original.address===endpoint.address&&original.epoch===endpoint.epoch
    &&original.bindingEpoch===endpoint.bindingEpoch&&!!endpoint.runtimeId&&original.runtimeId===endpoint.runtimeId
    &&!!native.pid&&!!native.procStart&&held?.pid===native.pid&&held.procStart===native.procStart;
}

export function observedCodexTakeoverWindow(store:Store,peer:Peer,endpoint:Endpoint):boolean{
  const lease=store.setting<Takeover>(key(peer.id));
  return endpoint.mode==='app-server'&&!!lease?.foreground&&matchesRemoteCodexTakeover(store,lease,peer,endpoint);
}

export function foregroundMatchesTakeover(value:Takeover,host:Peer['host'],args:string[]):boolean{
  if(host==='agy')return false;
  if(codexAppServerArguments(args))return false;
  if(host==='codex'&&value.kind==='remote')return !!value.endpoint&&args.some((arg,index)=>arg==='--remote='+value.endpoint!.address||arg==='--remote'&&args[index+1]===value.endpoint!.address);
  return value.handle?args.includes('attach')&&args.includes(value.handle):args.includes(value.sessionId)&&args.some(arg=>['--resume','--session-id'].includes(arg));
}
async function observeForeground(store:Store,value:Takeover,host:Peer['host']):Promise<Takeover['foreground'][]|undefined>{
  if(host==='agy')return;
  const rows=[...new Map([
    ...store.bindings.all().filter(binding=>binding.host===host&&binding.sessionId===value.sessionId).map(binding=>({pid:binding.pid,startedAt:binding.procStart})),
    ...store.endpoints(value.peerId).flatMap(endpoint=>endpoint.native?[{pid:endpoint.native.pid,startedAt:endpoint.native.procStart}]:!endpoint.daemon&&endpoint.mode!=='app-server'&&endpoint.pid&&endpoint.procStart?[{pid:endpoint.pid,startedAt:endpoint.procStart}]:[])
  ].map(row=>[row.pid+':'+row.startedAt,row])).values()];
  const states=await probeProcesses(rows.map(row=>({pid:row.pid,procStart:row.startedAt})));if(states.includes('unknown'))return;
  const candidates=await Promise.allSettled(rows.filter((_row,index)=>states[index]==='alive').map(async row=>{const native=await processIdentity(row.pid),args=await processArguments(native,1500);if(native.startedAt!==row.startedAt)throw new BridgeError('process_identity_unknown','前台观察期间原生代次改变。');return foregroundMatchesTakeover(value,host,args)?{pid:native.pid,procStart:native.startedAt}:undefined;}));
  if(candidates.some(result=>result.status==='rejected'))return;
  return candidates.flatMap(result=>result.status==='fulfilled'&&result.value?[result.value]:[]);
}

export class Takeovers {
  agyBound?:(peer:Peer,lease:Takeover)=>void;
  permissions?:Pick<TakeoverPermissions,'opened'|'foregroundMayHaveOpened'|'returned'>;
  profiles?:Pick<PartnerProfiles,'foregroundReturned'>;
  constructor(private store:Store,private probe=probeProcesses,private observe=(value:Takeover,host:Peer['host'])=>observeForeground(store,value,host),private sessionState?:(peer:Peer)=>Promise<'alive'|'dead'|'unknown'>,private alive=liveProcess,private ancestors=processAncestors,private home=bridgeHome()){}
  get(id:string):Takeover|undefined{return this.store.setting(key(id));}
  allowsCodexSubscription(peer:Peer,endpoint:Endpoint):boolean{
    const lease=this.get(peer.id);if(!lease)return true;
    return matchesRemoteCodexTakeover(this.store,lease,peer,endpoint);
  }
  async codexSubscriptionGuard(peer:Peer,endpoint:Endpoint):Promise<()=>void>{
    const lease=this.get(peer.id),native=endpoint.native??endpoint;
    const holders=()=>{const current=this.get(peer.id);return[...(current?.foreground?[current.foreground]:[]),
      ...matchingCodexForegroundWindows(this.store,endpoint.address,peer.sessionId??undefined).filter(window=>window.sessionId===peer.sessionId).map(window=>window.foreground)];};
    const same=(left:NonNullable<Takeover['foreground']>,right:NonNullable<Takeover['foreground']>)=>left.pid===right.pid&&left.procStart===right.procStart;
    const held=()=>{throw new RuntimeRecoveryHold('takeover_unverified',codexDeliveryHoldText('takeover_unverified').status);};
    let holder:Takeover['foreground'];
    const guard=()=>{
      const current=this.store.peer(peer.id),active=this.store.endpoint(peer.id);
      if(!lease||this.get(peer.id)?.id!==lease.id||!this.allowsCodexSubscription(current,endpoint)
        ||active&&!this.allowsCodexSubscription(current,active)||!holder||!holders().some(value=>same(value,holder!))||!this.alive(holder.pid))held();
    };
    if(!lease||!native.pid||!native.procStart||!this.allowsCodexSubscription(peer,endpoint))held();
    const candidates=[...new Map(holders().map(value=>[value.pid+':'+value.procStart,value])).values()];
    if(!candidates.length)held();
    const states=await this.probe([...candidates,{pid:native.pid!,procStart:native.procStart!}]);
    if(states.at(-1)!=='alive')held();
    holder=candidates.find((_value,index)=>states[index]==='alive');guard();return guard;
  }
  async registration(input:RegisterInput):Promise<Peer|undefined>{
    const window=registrationWindow(input);if(!window||input.kind==='subagent')return;
    const candidates=this.store.peers().filter(peer=>peer.host===input.host&&peer.sessionId===input.sessionId).flatMap(peer=>{
      const lease=this.get(peer.id);
      if(lease?.kind!=='child'||lease.adopted||lease.sessionId!==input.sessionId||!takeoverMembershipMatches(this.store,lease))return[];
      if(lease.claude&&!lease.claude.ready)return[];
      if(input.host==='agy'){
        if(!lease.agy?.ready||lease.agy.gated&&!lease.foreground||!sameDirectory(lease.agy.configHome,window.configHome)||!sameDirectory(peer.cwd,input.cwd))
          throw new BridgeError('foreground_active','Gemini 尚未完成原会话交接。');
      }else if(!this.store.endpoints(peer.id).some(endpoint=>endpoint.configHome&&sameDirectory(endpoint.configHome,window.configHome)))return[];
      return[{peer,lease}];
    });
    if(!candidates.length)return;
    if(candidates.length!==1)throw new BridgeError('foreground_active','同一会话有多个接管记录，未改写归属。');
    const {peer,lease}=candidates[0]!,holder=lease.foreground??lease.controller;
    const binding=this.store.bindings.current(peer.id);
    if(!lease.agy&&(binding?.sessionId===input.sessionId&&binding.pid===window.pid&&binding.procStart===window.procStart&&sameDirectory(binding.configHome,window.configHome)||this.store.endpoints(peer.id).some(endpoint=>endpoint.active&&endpoint.pid===window.pid&&endpoint.procStart===window.procStart&&endpoint.configHome&&sameDirectory(endpoint.configHome,window.configHome))))return;
    if(!holder)return;
    const chain=await this.ancestors(window.pid,16);
    if(chain[0]?.startedAt!==window.procStart||!chain.some(identity=>identity.pid===holder.pid&&identity.startedAt===holder.procStart)){
      if(lease.agy)throw new BridgeError('foreground_active','该 Gemini 会话已交给另一个窗口。');
      return;
    }
    const current=this.get(peer.id),currentHolder=current?.foreground??current?.controller;
    if(!current)return;
    if(current?.id!==lease.id||this.store.peer(peer.id).sessionId!==input.sessionId||!takeoverMembershipMatches(this.store,lease))throw new BridgeError('session_changed','接管核验期间会话或房间已经改变。');
    if(!currentHolder||!chain.some(identity=>identity.pid===currentHolder.pid&&identity.startedAt===currentHolder.procStart))throw new BridgeError('foreground_active','接管启动身份已经改变，未接纳其他窗口。');

    const agy=current.agy;
    if(agy)return this.store.transaction(()=>{
      requireMemberEnabled(this.store,peer);
      const occupied=this.store.bindings.get(windowKey(window));
      if(occupied?.active&&occupied.peerId!==peer.id)throw new BridgeError('session_changed','核验期间该窗口已登记其他成员。');
      const foreground={pid:window.pid,procStart:window.procStart};
      const adopted=this.store.adopt(peer.id,input);
      const bound={...current,foreground,agy:{...agy,wrapper:undefined,job:undefined,group:undefined,
        endpointEpoch:input.endpoint.epoch,bindingEpoch:this.store.bindings.current(peer.id)?.epoch}};
      this.store.setSetting(key(peer.id),bound);
      if(bound.agy.release)this.agyBound?.(adopted,bound);
      return this.store.peer(adopted.id);
    });
    const adopted=this.store.adopt(peer.id,input);this.store.updatePeer(peer.id,{owner:'nxbridge'});return this.store.peer(adopted.id);
  }
  begin(peer:Peer,endpoint?:Endpoint,handoffId?:string,controller?:Takeover['controller'],handle?:string,permissionBaseline?:TakeoverPermissionEvidence,agy?:Takeover['agy']):Takeover{
    const pair=this.store.cooperationFor(peer.id);if(!pair||!peer.sessionId)throw new BridgeError('session_changed','接管目标已改变。');
    if(this.get(peer.id))throw new BridgeError('foreground_active','原接管仍未结束，请返回已经打开的窗口。');
    const value:Takeover={id:randomUUID(),peerId:peer.id,pairId:pair.id,cooperationKind:pair.kind,membershipId:pair.membershipId,sessionId:peer.sessionId,kind:handoffId||agy?'child':'remote',startedAt:Date.now(),endpoint,handoffId,controller,handle,permissionBaseline,agy};
    return this.store.transaction(()=>{
      this.permissions?.opened(value,peer);
      this.store.setSetting(key(peer.id),value);this.store.event('takeover.requested',{peerId:peer.id,leaseId:value.id,sessionId:peer.sessionId});return value;
    });
  }
  beginClaude(peer:Peer,handoffId:string,controller:Takeover['controller'],generation:string):Takeover{
    return this.store.transaction(()=>{
      const lease=this.begin(peer,undefined,handoffId,controller);
      lease.claude={generation,ready:false};
      this.store.setSetting(key(peer.id),lease);return lease;
    });
  }
  readyClaude(lease:Takeover):void{
    const current=this.get(lease.peerId);
    if(current?.id!==lease.id||!current.claude)throw new BridgeError('handoff_changed','Claude 接管记录已经改变。');
    current.claude.ready=true;this.store.setSetting(key(lease.peerId),current);
  }
  readyAgy(value:Takeover):void{
    this.store.setSetting(key(value.peerId),{...value,agy:{...value.agy,ready:true}});
  }
  async claimAgy(peerId:string,id:string,foreground:NonNullable<Takeover['foreground']>,job?:WindowJob):Promise<void>{
    const lease=this.get(peerId);

    const released=()=>this.store.peer(peerId).owner==='user'&&!!this.store.bindings.current(peerId)&&
      hostingRecord(this.store,this.store.peer(peerId))?.released;
    if(!lease&&!job&&released())return;
    if(lease?.id!==id||!lease.agy?.ready||!lease.controller)throw new BridgeError('session_changed','本次 Gemini 接管已经失效。');
    const chain=await this.ancestors(foreground.pid,16);
    if(chain[0]?.startedAt!==foreground.procStart||!chain.some(row=>row.pid===lease.controller!.pid&&row.startedAt===lease.controller!.procStart))
      throw new BridgeError('process_identity_unknown','无法确认 Gemini 窗口由本次接管启动。');
    if(lease.agy.gated){
      if(lease.foreground||foreground.pid===lease.controller.pid)throw new BridgeError('foreground_active','接管需要独立且未登记的启动进程。');
      const identity={pid:foreground.pid,startedAt:foreground.procStart};
      if(process.platform==='win32'){
        if(!job||!(await readWindowsJobMembers(job.name,identity)).some(row=>row.pid===identity.pid&&row.startedAt===identity.startedAt)||
          await readWindowsJobState(job.name,identity,job.holder)!=='alive')
          throw new BridgeError('process_identity_unknown','无法确认 Gemini 接管进程所属的 Job。');
      }
      this.claim(peerId,id,foreground,process.platform==='win32'?job:undefined);
      return;
    }

    const current=this.get(peerId);
    if(!current&&released())return;
    if(current?.id===id&&current.foreground&&!current.agy?.wrapper)return;
    this.claim(peerId,id,foreground);
  }
  claim(peerId:string,id:string,foreground:{pid:number;procStart:string},job?:WindowJob):void{
    const value=this.get(peerId),peer=this.store.peer(peerId);
    if(!value||value.id!==id||peer.sessionId!==value.sessionId||!takeoverMembershipMatches(this.store,value))throw new BridgeError('session_changed','接管目标已改变，未改写后台归属。');
    if(value.claude&&!value.claude.ready||value.agy&&!value.agy.ready||value.foreground&&(value.foreground.pid!==foreground.pid||value.foreground.procStart!==foreground.procStart))throw new BridgeError('foreground_active','此次接管尚未就绪或已登记另一窗口。');
    this.store.transaction(()=>{
      const claimed={...value,foreground,...(job?{agy:{...value.agy!,job}}:{})};
      if(!value.foreground)this.permissions?.foregroundMayHaveOpened(claimed,peer);
      this.store.setSetting(key(peerId),claimed);this.store.event('takeover.spawned',{peerId,leaseId:id,pid:foreground.pid});
    });
  }
  async returned(peerId:string,id:string,outcome?:TakeoverReturn,
    settle?:(lease:Takeover,peer:Peer,exited:{foreground?:Takeover['foreground'];endpoint?:Endpoint})=>void):Promise<boolean>{
    const value=this.get(peerId);if(!value)return true;if(value.id!==id)return false;
    if(value.agy){

      if(value.foreground){
        if((await this.probe([{...value.foreground,generationFormat}]))[0]!=='dead')return false;
      }else if(!outcome&&(!value.controller||(await this.probe([{...value.controller,generationFormat}]))[0]!=='dead'))return false;
      if(value.agy.ready&&(value.foreground||outcome!=='not_started')){
        if(!value.foreground){

          if(!value.agy.gated||outcome)return false;
        }else if(value.agy.job){
          const {name,holder}=value.agy.job;
          if(!windowsCompletionMatches(containerCompletionFile(this.home,value.id),{windowsJob:name,windowsHolder:holder}))return false;
        }else if(value.agy.wrapper&&(!value.agy.group||!windowGroupEnded(value.agy.group)))return false;
      }
      const current=this.get(peerId),{foreground,agy}=value;
      if(current?.id!==id||current.membershipId!==value.membershipId||current.pairId!==value.pairId||current.sessionId!==value.sessionId||
        !current.agy||current.agy.endpointEpoch!==agy.endpointEpoch||current.agy.bindingEpoch!==agy.bindingEpoch||
        current.agy.ready!==agy.ready||current.agy.wrapper!==agy.wrapper||current.foreground?.pid!==foreground?.pid||
        current.foreground?.procStart!==foreground?.procStart)return false;
      return this.store.transaction(()=>{
        const peer=this.store.peer(peerId);
        const original=agy.ready&&takeoverMembershipMatches(this.store,value)&&peer.sessionId===value.sessionId;
        if(original&&foreground){
          if(agy.endpointEpoch){

            try{
              recordClosedAgyGeneration(this.store,{memberId:peerId,membershipId:value.membershipId,sessionId:value.sessionId,
                ownerMode:'foreground',generation:agy.endpointEpoch,bindingEpoch:agy.bindingEpoch,
                process:{pid:foreground.pid,startedAt:foreground.procStart,generationFormat}});
            }catch(error){
              if(error instanceof BridgeError&&error.code==='session_changed')return false;
              throw error;
            }
          }else{

            for(const ep of this.store.endpoints(peerId))
              if(ep.mode==='agy-foreground'&&ep.pid===foreground.pid&&ep.procStart===foreground.procStart&&
                ep.bindingEpoch&&this.store.bindings.context(peerId,ep.bindingEpoch)?.sessionId===value.sessionId)
                closeAgyForeground(this.store,value.membershipId,ep,value.sessionId);
          }
        }
        if(current.membershipId)this.store.rooms.recordSettlement(current.membershipId);
        this.store.setSetting(key(peerId),null);
        if(original&&!this.store.activeEndpoints(peerId).length&&!this.store.bindings.current(peerId)){
          if(peer.state!=='paused')this.store.updatePeer(peerId,{state:'offline'});
          if(peer.owner==='nxbridge'&&foreground)this.profiles?.foregroundReturned(current,peer);
        }
        this.store.event('takeover.returned',{peerId,leaseId:id,backend:agy.ready?'dead':'unknown'});
        return true;
      });
    }
    const backend=value.endpoint?.pid&&value.endpoint.procStart?{pid:value.endpoint.pid,procStart:value.endpoint.procStart}:undefined;
    const identityKey=(holder:Takeover['foreground'])=>holder?holder.pid+':'+holder.procStart:'';
    const windows=()=>value.kind==='remote'&&value.endpoint?matchingCodexForegroundWindows(this.store,value.endpoint.address,value.sessionId):[];
    const holderSet=()=>windows().map(window=>JSON.stringify([identityKey(window.foreground),window.sessionId])).sort().join('|'),before=holderSet();
    const others=[...new Map(windows().map(window=>window.foreground).filter(holder=>identityKey(holder)!==identityKey(value.foreground)).map(holder=>[identityKey(holder),holder])).values()];
    const identities=[...(value.foreground?[value.foreground]:[]),...others,...(backend?[backend]:[])];

    const states=identities.every(native=>this.alive(native.pid))?identities.map(()=>'alive' as const):await this.probe(identities);
    const tui=value.foreground?states[0]:undefined,server=backend?states.at(-1):undefined;
    if(server!=='dead'&&states.slice(value.foreground?1:0,(value.foreground?1:0)+others.length).some(state=>state!=='dead'))return false;
    let observedAbsent=false;
    if(!value.foreground&&!outcome&&(value.adopted||value.controller&&Date.now()-value.startedAt>=5000)&&(value.nextObservation??0)<=Date.now()){
      const latest=this.get(peerId);
      if(latest?.id!==id||latest.foreground)return false;
      latest.nextObservation=Date.now()+30000;this.store.setSetting(key(peerId),latest);
      if(!value.adopted&&value.controller){
        const [controller]=await this.probe([{...value.controller,generationFormat}]);
        const active=this.get(peerId);
        if(controller!=='dead'||active?.id!==id||active.foreground)return false;
      }
      const matches=await this.observe(value,this.store.peer(peerId).host);if(!matches)return false;
      const active=this.get(peerId);
      if(active?.id!==id||active.foreground)return false;
      if(matches.length===1){this.claim(peerId,id,matches[0]!);return false;}

      observedAbsent=matches.length===0&&await this.sessionState?.(this.store.peer(peerId))==='dead';
    }
    if(tui!=='dead'&&!(outcome&&!value.foreground)&&!observedAbsent&&!(value.kind==='remote'&&server==='dead'))return false;
    const current=this.get(peerId);

    if(current?.id!==id||current.claude?.ready!==value.claude?.ready||identityKey(current.foreground)!==identityKey(value.foreground)||holderSet()!==before)return false;
    this.store.transaction(()=>{
      const peer=this.store.peer(peerId);

      const native=value.endpoint?.native;
      settle?.(current,peer,{foreground:tui==='dead'?value.foreground:undefined,
        endpoint:server==='dead'&&(!native||native.pid===backend?.pid&&native.procStart===backend.procStart)?value.endpoint:undefined});
      if(current.membershipId)this.store.rooms.recordSettlement(current.membershipId);
      this.store.setSetting(key(peerId),null);

      const observed=!!current.foreground||windows().some(window=>window.sessionId===current.sessionId);
      const couldHaveOpened=observed||outcome!=='not_started';
      if(couldHaveOpened&&!current.foreground)this.permissions?.foregroundMayHaveOpened(current,peer);
      if(couldHaveOpened)this.permissions?.returned(current,peer);
      if(couldHaveOpened)this.profiles?.foregroundReturned(current,peer);
      if(hostingRecord(this.store,peer)?.verificationTakeoverId===id)
        writeHosting(this.store,peer,{verifying:false,verificationRuntimeId:undefined,verificationEndpoint:undefined,verificationTakeoverId:undefined,verificationError:undefined});
      this.store.event('takeover.returned',{peerId,leaseId:id,backend:server??'unknown'});
    });return true;
  }
}


export function recordManagedAdoption(store:Store,peer:Peer,input:RegisterInput,original?:Endpoint):void{
  if(peer.host==='codex'&&hostingRecord(store,peer)?.released){writeHosting(store,peer,{phase:undefined,verified:true,reason:undefined});return;}
  if(store.setting(key(peer.id)))throw new BridgeError('foreground_active','原接管尚未结束，未覆盖其租约。');
  const pair=store.cooperationFor(peer.id);if(!pair||!peer.sessionId)throw new BridgeError('session_changed','原房间已改变。');

  const window=registrationWindow(input),endpoint=window?store.activeEndpoints(peer.id).find(ep=>
    ep.mode===input.endpoint.mode&&ep.address===input.endpoint.address&&ep.pid===window.pid&&ep.procStart===window.procStart&&
    ep.configHome&&sameDirectory(ep.configHome,window.configHome)):store.endpoint(peer.id);
  const lease:Takeover={id:randomUUID(),peerId:peer.id,pairId:pair.id,membershipId:pair.membershipId,sessionId:peer.sessionId,kind:'remote',startedAt:Date.now(),...(endpoint?{endpoint}:{}),...(window?{foreground:{pid:window.pid,procStart:window.procStart}}:{}),adopted:{endpoint:original}};
  store.setSetting(key(peer.id),lease);store.setSetting('managedAdopted:'+peer.id,{at:Date.now(),sessionId:peer.sessionId});store.event('takeover.adopted',{peerId:peer.id,leaseId:lease.id,sessionId:peer.sessionId});
}
