import {accessSync,constants,statSync} from 'node:fs';
import type {Store} from '../../storage/store.js';
import {formationActivationKey} from '../../storage/settings.js';
import type {BridgeConfig,Host,LaunchProfileAffinity,Peer} from '../../types.js';
import type {RoomFormationReceipt} from '../../shared/room-formation.js';
import type {AgyHostOps,AgyMemberScope} from '../../hosts/agy/contracts.js';
import {AgyRuntimeRecords,scopeKey,type AgyRuntimeRecord} from '../../hosts/agy/runtime-record.js';
import {selectHostLaunch,assertLaunchPreconditions,type HostLaunch} from '../../hosts/host-launch.js';
import {sessionLaunchEntry} from '../../hosts/session-launch.js';
import {LaunchEntryError,launchEntryText,MissingRecordedHome,recordedHomeText} from '../../shared/launch-entry.js';
import {authorizeRoomDaemonWake} from '../../hosts/codex/daemon-wake.js';
import {probeProcesses} from '../../process/process.js';
import {BridgeError} from '../../shared/errors.js';
import {directoryKey,sameDirectory} from '../../shared/files.js';
import {memberEnabled} from '../member-control.js';
import {ownedPartnerRestoreHold,ownedPartnerRestoreState,partnerConfigHome} from '../pairing/pair-restore.js';
import {archivedTranscript} from '../recovery/takeover-transcript.js';
import {hasProfile,type PartnerProfiles} from '../profiles/partner-profile.js';
import {resolveProfileDefaults} from '../profiles/frozen-profile.js';
import {agyExecutable} from './agy-runtime.js';
import {closeAgyForeground,recordClosedAgyGeneration} from './agy-closure.js';
import {agyOpeningStatus,hasAgyReceipt,recreation,restoreAgyReceipt} from './agy-receipt.js';
import {hostEnabled} from '../../config/host-enabled.js';
import {detachedFormationLaunch,finishDetachedFormationLaunch,formationActivation,nextFormationRetry,recordFormationFailure,reserveFormationActivation,scopedDetachedFormationLaunches,type FormationActivation}
  from './formation-activation.js';
import type {RoomFormationActivationRecord,RoomFormationHostPolicy,RoomFormationInventory,RoomFormationInventoryRequest,
  RoomFormationLogin,RoomFormationObservedCandidate,RoomFormationPreviousMember,RoomFormationResumeOwnership} from './formation.js';

interface HostPorts {
  store:Store;
  config:BridgeConfig;
  home:string;
  profiles:PartnerProfiles;
  agy:Pick<AgyHostOps,'previousProcessState'|'restoreReceipt'|'openingGeneration'>&Partial<Pick<AgyHostOps,'ownedSession'>>;
  prepareMember(peer:Peer):Promise<void>;
  launchHeld(peer:Peer,activation:FormationActivation):boolean;
  activateAgy(peer:Peer):void;
  wake():void;
  hostEnabled?(host:Host):boolean;
}

const hosts:readonly Host[]=['claude','codex','agy'];
const errorCode=(error:unknown)=>String((error as {code?:unknown})?.code??'formation_launch_failed');
const absent=(error:unknown)=>['ENOENT','ENOTDIR','cli_missing','launch_command_missing','agy_unavailable'].includes(errorCode(error));
type SettledAgyRecord=(scope:AgyMemberScope)=>Promise<AgyRuntimeRecord|'unverified'|undefined>;

function checkProgram(filename:string,script=false):void{
  if(!statSync(filename).isFile())throw new BridgeError('formation_program_unverified','宿主启动入口不是可用的程序文件。');
  accessSync(filename,script||process.platform==='win32'?constants.R_OK:constants.X_OK);
}

function checkEntry(launch:HostLaunch):void{
  checkProgram(launch.executable.command);
  const script=launch.executable.command===process.execPath&&launch.executable.prefix[0];
  if(script&&/\.(?:c?js|mjs)$/i.test(script))checkProgram(script,true);
}


export class RoomFormationHosts {
  private readonly records:AgyRuntimeRecords;
  private readonly starting=new Map<string,Promise<boolean>>();

  constructor(private readonly ports:HostPorts){this.records=new AgyRuntimeRecords(ports.home);}
  get pending():boolean{return this.starting.size>0;}
  async drain():Promise<void>{await Promise.allSettled(this.starting.values());}

  policies(peer:Peer,context?:'send'):RoomFormationHostPolicy[]{
    return hosts.map(host=>{
      const enabled=this.ports.hostEnabled?.(host)!==false&&hostEnabled(this.ports.config,host);
      let installed=false,canCreate=false,creationReasonCode:string|undefined,defaultProfile:RoomFormationHostPolicy['defaultProfile'];
      let creationIssue:RoomFormationHostPolicy['creationIssue'],restoreOriginalLogin=false;
      if(enabled)try{
        const {config,home}=this.ports;
        if(host==='agy')checkProgram(agyExecutable(config,home));
        else{
          const launch=selectHostLaunch(host,config,{home,cwd:peer.cwd});
          checkEntry(launch);
          installed=true;
          assertLaunchPreconditions(launch);
        }
        installed=true;
        defaultProfile=resolveProfileDefaults(home,config,host).profile;
        canCreate=true;
      }catch(error){
        if(error instanceof LaunchEntryError)creationIssue=launchEntryText(error.entry,context==='send'?undefined:'selection');
        if(error instanceof MissingRecordedHome){
          creationIssue=recordedHomeText(host,error.missingHome);
          restoreOriginalLogin=true;
        }
        if(!absent(error))installed=true;
        if(installed||creationIssue)creationReasonCode=errorCode(error);
      }
      return{host,installed,enabled,canAttach:true,canCreate,canAutoCreate:this.ports.config.implicit!=='never',
        defaultProfile,creationReasonCode,...(creationIssue?{creationIssue}:{}),...(restoreOriginalLogin?{restoreOriginalLogin}:{}),
        requiresResumeOwnership:host==='agy'};
    });
  }

  private launchProof(peer:Peer){
    const saved=this.ports.store.setting<LaunchProfileAffinity&{sessionId:string}>('managedLaunchProof:'+peer.id);
    return saved?.sessionId===peer.sessionId?saved:undefined;
  }


  private originalLogin(peer:Peer):RoomFormationLogin|undefined{
    const {store,home,config}=this.ports,{host,sessionId,cwd}=peer;
    if(host==='agy'||!sessionId)return;
    const configHome=partnerConfigHome(store,peer);
    if(!configHome||ownedPartnerRestoreHold(store,peer,configHome))return;
    const saved=this.launchProof(peer),configHomeKey=directoryKey(configHome);
    if(saved?.configHomeKey&&saved.configHomeKey!==configHomeKey)return;
    try{
      const launch=sessionLaunchEntry(host,config,{...saved,home,cwd,sessionId,configHome},entry=>{
        checkEntry(entry);assertLaunchPreconditions(entry);
      });
      if(!launch||launch.configHome!==configHome||launch.configHomeExplicit===undefined||
        saved?.configHomeExplicit!==undefined&&saved.configHomeExplicit!==launch.configHomeExplicit)return;
      return{configHome,configHomeKey,configHomeExplicit:launch.configHomeExplicit};
    }catch{return;}
  }

  private async settledAgyRecord(scope:AgyMemberScope):Promise<AgyRuntimeRecord|'unverified'|undefined>{
    try{
      const {store,agy}=this.ports;
      if(agyOpeningStatus(store,scope)?.receivedSid||hasAgyReceipt(store,scope)||recreation(store,scope)){
        if(!restoreAgyReceipt(store,agy,scope))return'unverified';
      }
      const record=this.records.get(scope);
      if(record&&(record.phase!=='closed'||record.process)){
        if(await this.ports.agy.previousProcessState(scope)!=='dead'||!this.records.current(record))return'unverified';
      }

      if(agyOpeningStatus(store,scope)?.receivedSid||hasAgyReceipt(store,scope))return'unverified';
      if(record){

        const key=formationActivationKey(scope.memberId),entry=store.setting<FormationActivation>(key);
        if(entry?.kind==='new'&&!entry.submissionTracked&&entry.state!=='submitted'&&entry.roomId===scope.roomId&&
          entry.membershipId===scope.membershipId&&store.cooperationFor(scope.memberId)?.membershipId!==entry.membershipId)
          store.deleteSetting(key);
      }
      return record;
    }catch(error){if(error instanceof BridgeError||absent(error))return'unverified';throw error;}
  }

  private async agyOwnership(previous:RoomFormationPreviousMember,settled:SettledAgyRecord):Promise<RoomFormationResumeOwnership|'unverified'|'formation_launch_pending'|undefined>{
    const {peer,membership}=previous,scope={roomId:membership.roomId,membershipId:membership.id,memberId:peer.id};
    if(this.ports.store.setting('takeover:'+peer.id))return'unverified';
    const record=await settled(scope);
    if(!peer.sessionId)return record==='unverified'?'formation_launch_pending':undefined;
    if(!record||record==='unverified'||record.sessionId!==peer.sessionId||
      !sameDirectory(record.cwd,peer.cwd))return'unverified';
    if(peer.owner==='user'){
      const binding=this.ports.store.bindings.current(peer.id);
      if(record.ownerMode!=='foreground'||binding&&(binding.pid!==record.process?.pid||binding.procStart!==record.process.startedAt))return'unverified';
    }
    return{...scope,generation:record.generation,sessionId:record.sessionId,sourceState:record.phase==='closed'?'closed':'dead'};
  }

  async observeAgyLaunches(peer:Peer,previous:readonly RoomFormationPreviousMember[]=[],roomId?:string){
    const {store}=this.ports;
    const checks=new Map<string,ReturnType<SettledAgyRecord>>();
    const settled:SettledAgyRecord=scope=>{
      const key=scopeKey(scope),existing=checks.get(key);if(existing)return existing;
      const check=this.settledAgyRecord(scope);checks.set(key,check);return check;
    };
    const [ownership]=await Promise.all([Promise.all(previous.map(value=>this.agyOwnership(value,settled))),
      ...scopedDetachedFormationLaunches(store,peer.id,'agy',roomId).map(async({peer,entry})=>{
      const record=await settled({roomId:entry.roomId,membershipId:entry.membershipId,memberId:peer.id});
      if(!record||record==='unverified')return;
      const status=agyOpeningStatus(store,record.scope);
      const preparing=(record.phase==='starting'||record.phase==='retrying')&&
        status?.openingGeneration===entry.creationRuntimeId&&status?.preparingGeneration===record.generation;
      if((record.sessionId||!entry.creationRuntimeId||entry.creationRuntimeId===record.generation||preparing)&&
        detachedFormationLaunch(store,peer.id)?.creationRuntimeId===entry.creationRuntimeId&&
        this.records.current(record))finishDetachedFormationLaunch(store,peer.id,entry);
    })]);
    return ownership;
  }

  async observe(input:RoomFormationInventoryRequest):Promise<RoomFormationInventory>{
    const {store}=this.ports,{policy}=input,candidates:RoomFormationObservedCandidate[]=[];
    let complete=true,skippedHistory=false;
    const checks=input.attachable.map(peer=>{

      const endpoint=store.endpoint(peer.id),process=endpoint?.native??endpoint;
      return{peer,...(process?.pid&&process.procStart?{identity:{pid:process.pid,procStart:process.procStart,generationFormat:process.generationFormat}}:{})};
    });
    if(checks.some(value=>!value.identity))complete=false;
    const identified=checks.flatMap(({peer,identity})=>identity?[{peer,identity}]:[]);
    const waiting=new Set<Promise<void>>();

    const original=policy.restoreOriginalLogin||input.selected?.kind==='restore'&&input.selected.login;
    let current:RoomFormationInventory['current'];
    const previous=policy.host==='agy'?[]:input.previous.map(({peer,membership})=>({
      peer,membership,state:original?undefined:ownedPartnerRestoreState(store,peer,undefined,true,waiting)
    }));
    const [states,agy]=await Promise.all([
      probeProcesses(identified.map(value=>value.identity)),
      policy.host==='agy'?this.observeAgyLaunches(input.peer,input.previous,input.room?.id):[],
      Promise.all(waiting),
    ]);
    for(const [index,{peer}] of identified.entries()){
      if(states[index]==='alive')candidates.push({kind:'attach',peerId:peer.id});
      if(states[index]==='unknown')complete=false;
    }
    for(const {peer,membership,state:before} of previous){
      if(original){
        const login=this.originalLogin(peer);
        if(!login)continue;
        const history=await archivedTranscript(store,peer,login.configHome,login.configHomeKey);
        if(!history){skippedHistory=true;continue;}
        candidates.push({kind:'restore',peerId:peer.id,membershipId:membership.id,login});
        if(input.selected)current=()=>{
          try{return history.current()&&JSON.stringify(this.originalLogin(store.peer(peer.id)))===JSON.stringify(login);}
          catch{return false;}
        };
        continue;
      }
      const state=before==='unverified'&&waiting.size?ownedPartnerRestoreState(store,peer):before;
      if(state==='resumable')candidates.push({kind:'restore',peerId:peer.id,membershipId:membership.id});
      if(state==='unverified')skippedHistory=true;
    }
    if(agy.some(ownership=>ownership==='formation_launch_pending'))return{complete:false,candidates:[],reasonCode:'formation_launch_pending'};
    for(const [index,ownership] of agy.entries()){
      if(ownership==='unverified'){
        if(!candidates.some(value=>value.peerId===input.previous[index]!.peer.id))skippedHistory=true;
      }
      else if(ownership&&ownership!=='formation_launch_pending')candidates.push({kind:'restore',peerId:input.previous[index]!.peer.id,
        membershipId:ownership.membershipId,ownership});
    }
    return{complete,candidates,...(current?{current}:{}),...(!complete?{reasonCode:'inventory_unverified'}:skippedHistory?{reasonCode:'history_unverified'}:{})};
  }

  reserve(record:RoomFormationActivationRecord):void{
    const {store,profiles}=this.ports;
    if(record.kind==='attach'){authorizeRoomDaemonWake(store,record.peer);return;}
    if(record.kind==='restore'&&record.login)
      store.setSetting('managedLaunchProof:'+record.peer.id,{...this.launchProof(record.peer),sessionId:record.peer.sessionId,...record.login});
    if(record.kind==='restore'&&record.peer.host==='agy'&&record.peer.owner==='user'){

      const proof=record.ownership,holder=proof&&this.records.get(proof),binding=store.bindings.current(record.peer.id);
      const changed=()=>new BridgeError('formation_changed','原 Gemini 窗口已经改变，请重新核对成员。');
      if(!proof||proof.memberId!==record.peer.id||proof.sessionId!==record.peer.sessionId||
        holder?.ownerMode!=='foreground'||holder.generation!==proof.generation||holder.sessionId!==proof.sessionId||!holder.process||
        binding&&(binding.pid!==holder.process.pid||binding.procStart!==holder.process.startedAt||
          holder.bindingEpoch&&binding.epoch!==holder.bindingEpoch))throw changed();
      const endpoint=store.endpoint(record.peer.id);
      if(endpoint&&endpoint.epoch!==proof.generation){

        if(!binding||binding.epoch!==holder.bindingEpoch||endpoint.mode!=='agy-foreground'||
          endpoint.bindingEpoch!==binding.epoch||endpoint.pid!==binding.pid||endpoint.procStart!==binding.procStart)throw changed();
        closeAgyForeground(store,proof.membershipId,endpoint,binding.sessionId);
      }
      recordClosedAgyGeneration(store,{...proof,ownerMode:'foreground',process:holder.process,bindingEpoch:holder.bindingEpoch??binding?.epoch});
      store.updatePeer(record.peer.id,{owner:'nxbridge',state:'offline'});
    }
    reserveFormationActivation(store,record);
    if(record.kind==='new'){
      const explicit=record.requestedProfile;
      if(explicit&&hasProfile(explicit))profiles.set(record.peer,explicit);
      else profiles.initialize(record.peer);
    }
  }

  committed(_receipt:RoomFormationReceipt,_activations:RoomFormationActivationRecord[]):void{this.ports.wake();}

  poll(only?:string):void{
    const {store,prepareMember,activateAgy,wake}=this.ports;
    const selected=only&&store.rooms.roomFor(only);
    for(const room of only?selected?[selected]:[]:store.rooms.activeGroups()){
      if(room.paused)continue;
      for(const member of store.rooms.members(room.id)){
        if(only&&member.peerId!==only)continue;
        const peer=store.getPeer(member.peerId);
        if(!peer||!memberEnabled(store,peer)||['paused','needsHuman'].includes(peer.state)||
          !hostEnabled(this.ports.config,peer.host)||this.ports.hostEnabled?.(peer.host)===false||this.starting.has(peer.id))continue;
        const activation=formationActivation(store,peer.id);
        if(!activation||this.ports.launchHeld(peer,activation))continue;
        if(peer.host==='agy'){activateAgy(peer);continue;}
        const start=Promise.resolve().then(()=>store.faults.run('room_formation_activation:'+peer.id,async()=>{
          try{await prepareMember(peer);}catch(error){

            if(errorCode(error)==='handoff_retry')return;
            const current=formationActivation(store,peer.id),fresh=store.getPeer(peer.id);
            if(!current||current.launchPark||current.planId!==activation.planId||current.membershipId!==activation.membershipId||!fresh||
              !memberEnabled(store,fresh)||['paused','needsHuman'].includes(fresh.state)||store.cooperationFor(peer.id)?.paused)return;
            recordFormationFailure(store,fresh,current,error,nextFormationRetry(current));
          }
        })).finally(()=>{this.starting.delete(peer.id);wake();});
        this.starting.set(peer.id,start);
      }
    }
  }
}
