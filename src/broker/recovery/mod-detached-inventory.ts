import {readdirSync} from 'node:fs';
import path from 'node:path';
import {claudeChild} from '../../hosts/claude/claude-child.js';
import type {SessionRecord} from '../../hosts/claude/claude-inbox.js';
import {matchesModSource,type OwnedModRefresh} from '../../integration/mod/owned-mod-refresh.js';
import {nativeOwnership} from '../../process/owned-native.js';
import {ownedProcesses,predatesLinuxBoot} from '../../process/owned-processes.js';
import {readJson,sameDirectory} from '../../shared/files.js';
import type {Store} from '../../storage/store.js';
import type {Endpoint} from '../../types.js';
import {currentMemberEndpoint} from '../rooms/member-facts.js';
import {sessionHistoryKey,type HistoryProof} from './session-history.js';
import {activeTakeoverMember} from './takeover-custody.js';
import type {Takeover} from './takeover.js';

type Registration=Pick<SessionRecord,'kind'|'status'|'unwatched'>&{pid:number;procStart:string;pidConfirmed:boolean};


function registrations(configHome:string,sessionId:string){
  const directory=path.join(configHome,'sessions'),rows:Registration[]=[];
  let complete=true;
  try{
    for(const entry of readdirSync(directory,{withFileTypes:true})){
      if(!/^[1-9]\d*\.json$/.test(entry.name))continue;
      if(!entry.isFile()){complete=false;continue;}
      try{
        const record=readJson<SessionRecord>(path.join(directory,entry.name));
        if(!record?.sessionId||typeof record.sessionId!=='string'){complete=false;continue;}
        if(record.sessionId!==sessionId)continue;
        const pid=Number(entry.name.slice(0,-5)),procStart=record.procStartFt??record.procStart;
        if(!Number.isSafeInteger(pid)||record.pid!==undefined&&record.pid!==pid||typeof procStart!=='string'||!procStart){
          complete=false;continue;
        }
        rows.push({pid,procStart,pidConfirmed:record.pid===pid,kind:record.kind,status:record.status,unwatched:record.unwatched});
      }catch{complete=false;}
    }
  }catch(error){if((error as NodeJS.ErrnoException).code!=='ENOENT')complete=false;}
  return{rows,complete};
}

function route(ep:Endpoint){
  return [ep.peerId,ep.mode,ep.address,ep.epoch,ep.bindingEpoch,ep.pid,ep.procStart,ep.generationFormat,ep.native,
    ep.configHome,ep.configHomeExplicit,ep.pendingContext,ep.managedSessionId,ep.nativeSession,ep.nativeHealth,ep.nativeBackground];
}


export function detachedModInventory({store,home}:{store:Store;home:string},id:string,refresh:OwnedModRefresh){
  const {sessionId,source,replacement,stopActuator}=refresh;
  const peer=store.getPeer(id),member=store.cooperationFor(id),lease=store.setting<Takeover>('takeover:'+id);
  const adopted=!!(peer&&lease?.adopted&&lease.kind==='remote'&&!lease.wait&&activeTakeoverMember(store,lease,peer));
  const original=store.endpoints(id).filter(ep=>matchesModSource(source,ep)||replacement&&matchesModSource(replacement,ep));
  const configHome=refresh.affinity?.configHome??original.find(ep=>matchesModSource(source,ep))?.configHome;
  const matchesHome=(directory?:string)=>!!(configHome&&directory&&sameDirectory(configHome,directory));
  const observed=store.setting<HistoryProof>(sessionHistoryKey(id));
  const history=observed?.host==='claude'&&observed.sessionId===sessionId?observed:undefined;
  const endpoint=peer?.sessionId===sessionId&&peer.host==='claude'?currentMemberEndpoint(store,peer):undefined;
  const endpoints=store.peersForSession('claude',sessionId).filter(row=>row.kind==='root'||row.kind==='fork')
    .flatMap(row=>store.activeEndpoints(row.id)).filter(ep=>!ep.configHome||matchesHome(ep.configHome));
  const bindings=store.bindings.all().filter(row=>row.active&&row.host==='claude'&&row.sessionId===sessionId&&matchesHome(row.configHome));
  const sessions=configHome&&path.isAbsolute(configHome)?registrations(configHome,sessionId):{rows:[],complete:false};
  let complete=sessions.complete;
  const read=<T>(fn:()=>T)=>{try{return fn();}catch{complete=false;return;}};
  const native=read(()=>nativeOwnership(home,id,{includePreviousBoot:true})),child=read(()=>claudeChild(home,id));
  const registry=read(()=>ownedProcesses(home));
  if(registry?.recordIssues?.length)complete=false;
  const records=(registry?.records??[]).filter(row=>['claude-worker','claude-child','claude-native'].includes(row.role)&&
    !predatesLinuxBoot(row.bootId)&&(!row.configHome||matchesHome(row.configHome))&&
    (row.sessionId===sessionId||row.peerId===id&&(!row.sessionId||
      !!row.handle&&row.handle===(stopActuator?.kind==='native'?stopActuator.handle:refresh.stopHandle)||
      !!row.proof?.launchId&&[refresh.nativeLaunchId,refresh.workerLaunchId,stopActuator?.launchId].includes(row.proof.launchId))));
  if(endpoints.some(ep=>!(ep.native??ep).pid||!(ep.native??ep).procStart))complete=false;
  if(original.some(ep=>ep.configHome&&!matchesHome(ep.configHome)||ep.managedSessionId&&ep.managedSessionId!==sessionId))complete=false;
  const paths=original.flatMap(ep=>ep.nativeSession?.transcriptPath?[ep.nativeSession.transcriptPath]:[]);
  const stamp=JSON.stringify([peer&&[peer.id,peer.host,peer.owner,peer.sessionId,peer.kind,peer.enabled,peer.state,peer.stateSince,peer.activityAt],
    member,lease&&{...lease,nextObservation:undefined},adopted,store.setting('managedAdopted:'+id),history,configHome,
    original.map(route),endpoint&&route(endpoint),endpoints.map(route),
    bindings.map(b=>[b.peerId,b.key,b.epoch,b.pid,b.procStart,b.transitioning,b.transitionReason]),
    sessions.rows,complete,native,child&&{...child,updatedAt:undefined},records]);
  return{peer,member,lease,adopted,configHome,history,paths,endpoint,endpoints,bindings,
    sessions:sessions.rows,complete,native,child,records,stamp};
}

export type DetachedModInventory=ReturnType<typeof detachedModInventory>;
