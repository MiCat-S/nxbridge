import { createHash } from 'node:crypto';
import { realpathSync } from 'node:fs';
import path from 'node:path';
import { sameCodexRecycleGeneration, isCodexRecycleTransientObservation, recycleEvidenceReadFailure, recycleReadInterruption, type CodexRecycleEvidence, type CodexRecycleGeneration, type CodexRecycleHolder, type CodexRecycleLaunch, type CodexRecycleTrigger, type CodexRecycleWork } from '../../broker/recovery/codex-recycle.js';
import { removeOwnedSocket } from '../../ipc/home.js';
import type { RpcClient } from '../../ipc/rpc.js';
import { currentLinuxBootId, ownedProcesses, ownedRecordState, predatesLinuxBoot, retireDeadOwnedProcess, type OwnedProcessRecord } from '../../process/owned-processes.js';
import { ownedDrainWait, ownedProcessState, stopOwnedProcess } from '../../process/process-stop.js';
import { groupSnapshot } from '../../process/posix/mcp-groups.js';
import { generationFormat, nativeConfigHome, type ProcessIdentity } from '../../process/process.js';
import { assertRuntimeWorkloadIdle, createMcpWorkload, ownedWindowsConsoleInfrastructure } from '../../process/runtime-workload.js';
import { BridgeError } from '../../shared/errors.js';
import { sameDirectory } from '../../shared/files.js';
import type { Endpoint, Peer } from '../../types.js';
import { managedRuntimeNativeState, managedRuntimeState, removeManagedRuntime, runtimeFor, type ManagedRuntime } from '../managed-runtimes.js';
import type { CodexThread } from './adapter.js';
import { catalogCodexThreads } from './codex-evidence.js';
import { codexServerVersion } from './codex-client-identity.js';
import { hostVersion } from '../host-version.js';
import { verifyCodexNativeGeneration, verifyDedicatedCodex } from './codex-isolation.js';
import { codexParent, codexSubagent } from './codex-lineage.js';
import { loadedCodexThreads, type probeCodexRecycleQueue } from './codex-runtime-work.js';
import { codexMcpCommandContext, codexMcpWorkload, codexWorkloadCommands, codexWorkloadSources } from './codex-workload.js';
import { codexRestartSourceId, prepareRestartProfile } from './codex-restart-profile.js';
import { timeCodexRestart } from './codex-restart-timing.js';
import { assertSessionProfileAvailable, builtinCodexPermission, codexCollaborationContext, normalizedPermission, planCodexResume, readSessionProfile, settleSessionProfile, verifyRestartProfileCurrent, withPersistedCodexPermission, type SessionProfile } from './codex-session-profile.js';

export type CodexRecycleObservation =
  | { evidence:Extract<CodexRecycleEvidence,{kind:'available'}>; runtime:ManagedRuntime; profile:SessionProfile; recheckGroups?:()=>Promise<void> }
  | { evidence:Exclude<CodexRecycleEvidence,{kind:'available'}>; runtime?:undefined; profile?:undefined };
interface CollectOptions {
  home:string; peer:Peer; endpoint:Endpoint; trigger:CodexRecycleTrigger;
  connect:(endpoint:string)=>Promise<RpcClient>;
  preflight:(runtime:ManagedRuntime,profile:SessionProfile,args:Record<string,unknown>,rpc:RpcClient)=>Promise<void>;
  probeWork?:(rpc:RpcClient,id:string,runtime:ManagedRuntime)=>ReturnType<typeof probeCodexRecycleQueue>;
  hasHeldInput?:()=>boolean;
}
const authorityError=()=>new BridgeError('codex_recycle_owner_unverified','没有确认该专用后台仍由 nxbridge 独占，已保留原会话。');
const lineageError=()=>new BridgeError('codex_recycle_lineage_unverified','没能从原生全局目录核对完整的会话父链，已保留原会话。');
const profileError=()=>new BridgeError('owned_profile_unverified','未能核对原后台 Codex 的完整设置，已保留原会话和消息。');
const terminal=new Set(['completed','failed','interrupted']);

export function codexRecycleRuntimeGeneration(runtime:ManagedRuntime):CodexRecycleGeneration {
  if(!runtime.pid||!runtime.procStart)throw authorityError();
  return {runtimeId:runtime.id,endpoint:runtime.endpoint,pid:runtime.pid,procStart:runtime.procStart,bootId:runtime.bootId,generationFormat:runtime.generationFormat};
}

function owners(home:string,old:CodexRecycleGeneration) {
  const {records,notes}=ownedProcesses(home);
  const related=records.filter(record=>record.proof.launchId===old.runtimeId
    ||record.identity.pid===old.pid&&record.identity.startedAt===old.procStart
    ||record.native?.pid===old.pid&&record.native.startedAt===old.procStart);
  if(notes.length||related.some(record=>record.releasedToUser||record.proof.launchId!==old.runtimeId))throw authorityError();
  return related;
}

function exactOld(home:string,old:CodexRecycleGeneration) {
  const record=runtimeFor(home,{id:old.runtimeId});
  if(record){
    const runtime=record.value;
    if(!runtime.dedicated||runtime.kind!=='owned'||runtime.endpoint!==old.endpoint||runtime.pid!==old.pid
      ||runtime.procStart!==old.procStart||runtime.bootId!==old.bootId)throw authorityError();
  }
  return record;
}


export async function readCodexRecycleScope(rpc:RpcClient,rootId:string,options:{
  registry?:Set<string>;ownedRootRollout?:SessionProfile;
}={}):Promise<{loaded:Set<string>;threads:Map<string,CodexThread>;originalRootOmitted:boolean}> {
  const loaded=options.registry??await loadedCodexThreads(rpc);
  let complete=false;
  const threads=await catalogCodexThreads(rpc,new Set([...loaded,rootId]),{independent:true,ancestorThreadId:rootId,onComplete:()=>{complete=true;}});
  let root=threads.get(rootId),originalRootOmitted=false;
  const rollout=options.ownedRootRollout,meta=rollout?.meta;

  if(!root&&loaded.has(rootId)&&complete&&rollout?.verified&&rollout.complete&&rollout.file&&rollout.sessionId===rootId
    &&meta?.id===rootId&&meta.session_id===rootId&&!meta.parent_thread_id&&!meta.attached_thread
    &&typeof meta.cwd==='string'&&(!meta.thread_source||meta.thread_source==='user')&&['cli','vscode','exec','mcp','appServer','app_server'].includes(meta.source)){
    root={id:rootId,cwd:meta.cwd,path:rollout.file};threads.set(rootId,root);originalRootOmitted=true;
  }
  if(!root||codexSubagent(root)||[...loaded].some(id=>!threads.has(id)))throw lineageError();
  for(const id of loaded){
    if(id===rootId)continue;
    let current=threads.get(id)!;
    const seen=new Set<string>();
    while(current.id!==rootId){
      if(seen.size>=64||seen.has(current.id))throw lineageError();
      seen.add(current.id);
      if(!codexSubagent(current))throw new BridgeError('shared_runtime','同一后台还有其他根会话，已保留原会话。');
      const parent=codexParent(current);
      if(!parent)throw lineageError();
      let row=threads.get(parent);
      if(!row){
        row=(await catalogCodexThreads(rpc,new Set([parent]),{independent:true,ancestorThreadId:rootId})).get(parent);
        if(!row)throw lineageError();
        threads.set(parent,row);
      }
      current=row;
    }
  }
  return {loaded,threads,originalRootOmitted};
}

interface ThreadWork { active?:string; recent?:number; unknown?:string }
interface TurnSummary {id?:string;status?:string}
export async function latestTurn(rpc:RpcClient,id:string):Promise<TurnSummary|null|undefined>{
  try{
    const {data}=await timeCodexRestart('native_turn_summary',()=>rpc.request('thread/turns/list',{threadId:id,limit:1,sortDirection:'desc',itemsView:'summary'},{timeout:3000}));
    return Array.isArray(data)?data[0]??null:undefined;
  }catch{return undefined;}
}

export async function readCodexRecycleThreadWork(rpc:RpcClient,thread:CodexThread,profile:SessionProfile,loaded:boolean,originalRootOmitted=false,
  observed?:{latest:TurnSummary|null|undefined}):Promise<ThreadWork> {
  if(thread.status?.activeFlags?.some(flag=>/approval|input|question/i.test(flag)))
    throw new BridgeError('codex_recycle_native_wait','原线程正在等待原生审批或输入，已保留原会话。');
  const latest=observed?observed.latest:await latestTurn(rpc,thread.id),history=profile.turn;
  if(latest===undefined)return {unknown:'turns_unavailable'};
  if(latest?.status==='inProgress'||history?.state==='running'){
    const active=latest?.status==='inProgress'?latest.id:history?.id;
    const recent=history?.state==='running'&&history.id===active?
      Math.max(history.at,profile.rolloutWork?.lastWorkAt??0):undefined;
    return typeof active==='string'&&active?{active,recent}:{unknown:'turn_identity_unavailable'};
  }
  if(!latest?.status||!terminal.has(latest.status)||!latest.id||!profile.complete||!profile.verified||history?.id!==latest.id){
    return {unknown:'terminal_history_unavailable'};
  }
  if(profile.rolloutWork&&profile.rolloutWork.lastWorkOffset>profile.rolloutWork.turnOffset){
    return {unknown:'rollout_work_after_turn',recent:profile.rolloutWork.lastWorkAt};
  }
  if(thread.status?.activeFlags?.length||loaded&&!originalRootOmitted&&thread.status?.type!=='idle'
    ||!loaded&&thread.status?.type&&!['idle','notLoaded'].includes(thread.status.type))return {unknown:'thread_state_unavailable'};
  return {};
}

type RecycleScope=Awaited<ReturnType<typeof readCodexRecycleScope>>;
interface WorkInput {
  home:string;cwd:string;rpc:RpcClient;runtime:ManagedRuntime;native:ProcessIdentity;records:OwnedProcessRecord[];
  scope:RecycleScope;profile:SessionProfile;probeWork?:CollectOptions['probeWork'];
}


async function familyWork({rpc,runtime,probeWork}:WorkInput,scope:RecycleScope,root:SessionProfile){
  const {loaded,threads,originalRootOmitted}=scope;
  const items=await Promise.all([...threads.keys()].sort().map(async id=>{
    const thread=threads.get(id)!,isRoot=id===root.sessionId,present=loaded.has(id);
    const [latest,profile]=await Promise.all([latestTurn(rpc,id),isRoot?root:readSessionProfile(thread.path,id,{trackWork:true})]);
    const result=await readCodexRecycleThreadWork(rpc,thread,profile,present,isRoot&&originalRootOmitted,{latest});

    const queue=present?await probeWork?.(rpc,id,runtime)??'unknown':'idle';
    const facts=[id,codexParent(thread),present,thread.path,thread.status?.type,isRoot&&originalRootOmitted,
      latest?.id,latest?.status,profile.turn?.id,profile.turn?.state,result.unknown,queue];
    return {facts,queue,...result};
  }));

  const key=createHash('sha256').update(JSON.stringify(items.map(item=>item.facts))).digest('hex');
  return {key,items,idle:items.every(item=>!item.active&&!item.unknown&&item.queue==='idle'),changed:items.some(item=>item.queue==='changed')};
}

const holderKey=(process:ProcessIdentity)=>process.pid+':'+process.startedAt;
function holderOf(candidate:ProcessIdentity):CodexRecycleHolder{
  if(!Number.isSafeInteger(candidate.pid)||candidate.pid<=0||!candidate.startedAt)
    throw new BridgeError('process_census_incomplete','后代缺少可供核验退出的进程代次。');
  const image=candidate.image?path.basename(candidate.image):candidate.name;
  const role=/^[\w.+-]{1,64}$/.test(image)?image.toLowerCase():'unknown';
  return {pid:candidate.pid,procStart:candidate.startedAt,generationFormat,role,parentPid:candidate.parentPid,image:candidate.image};
}


async function recycleServices({home,cwd,rpc,runtime,native}:WorkInput,sources:typeof codexWorkloadSources,configuredOnly:boolean){
  const commands=await codexWorkloadCommands(home,runtime,cwd,rpc,sources.inventory);
  const processes={...sources.processes,arguments:(candidate:ProcessIdentity)=>sources.processes.arguments(candidate).catch(()=>[])};

  if(configuredOnly)return createMcpWorkload(native,commands,await codexMcpCommandContext(home,runtime,native,cwd,sources.path),undefined,processes);
  return codexMcpWorkload(home,runtime,cwd,native,commands,{...sources,processes});
}


export async function collectCodexRecycleWork(input:WorkInput,sources=codexWorkloadSources){
  const {rpc,native,records,scope,profile}=input,io=sources.processes;
  const before=await familyWork(input,scope,profile);
  const candidates=new Map<string,CodexRecycleHolder>(),services=new Set<string>(),detached=new Set<string>();
  let incomplete=false,recheckGroups:(()=>Promise<void>)|undefined;
  const discover=()=>recycleServices(input,sources,!before.idle).catch(()=>undefined);
  let inspected=before.idle,servicesProof=before.idle?await discover():undefined;
  try{
    if(io.platform==='win32'&&!records.some(owner=>owner.windowsJob))incomplete=true;
    await assertRuntimeWorkloadIdle({native,owners:records,infrastructure:async(candidate,context)=>{
      if(ownedWindowsConsoleInfrastructure(candidate,context)&&await io.state(candidate)==='alive')return true;
      const key=holderKey(candidate),prior=candidates.get(key),holder=holderOf(candidate);

      if(context.inContainer&&(!prior||prior.inContainer))holder.inContainer=true;
      candidates.set(key,holder);
      if(!before.idle&&(context.inContainer||io.platform==='win32'))return true;
      if(!inspected){inspected=true;servicesProof=await discover();}
      try{
        if(servicesProof&&await servicesProof.infrastructure(candidate,context)){
          if(before.idle)services.add(key);
          if(!context.inContainer)detached.add(key);
        }
      }catch(error){
        if(before.idle)throw error;

        incomplete=true;
      }
      return true;
    }},io);
    const mcp=servicesProof;
    if(mcp&&detached.size){
      const groups=await mcp.recheck();
      for(const proof of groups)for(const member of proof.members){
        const key=holderKey(member),holder=candidates.get(key)??holderOf(member);
        if(!before.idle&&!holder.inContainer&&(detached.has(key)||!candidates.has(key)))
          holder.mcpGroup={pid:proof.root.pid,procStart:proof.root.startedAt,session:proof.session};
        delete holder.inContainer;
        if(member.pid===proof.group)holder.session=proof.session;
        if(before.idle&&!candidates.has(key))services.add(key);
        candidates.set(key,holder);detached.add(key);
      }
      recheckGroups=async()=>{
        for(const proof of await mcp.recheck()){
          const prior=groups.find(group=>holderKey(group.root)===holderKey(proof.root)&&group.session===proof.session);
          if(!prior||proof.members.some(member=>!prior.members.some(old=>holderKey(old)===holderKey(member))))
            throw new BridgeError('codex_recycle_work_changed','停止前独立 MCP 组的归属或成员已改变，已保留原会话。');
        }
      };
    }
  }catch{incomplete=true;}
  const refreshed=await readCodexRecycleScope(rpc,profile.sessionId,{ownedRootRollout:profile});
  const current=await readSessionProfile(profile.file,profile.sessionId,{trackWork:true});
  await verifyRestartProfileCurrent(profile,{exact:true,current});
  const after=await familyWork(input,refreshed,current);
  const work:CodexRecycleWork={activeTurnIds:[],roles:[],unresolved:[],progress:'idle',threadFacts:before.key};
  if(before.changed||after.changed||before.key!==after.key){work.census='changed';work.unresolved.push('thread_work_changed');}
  if(incomplete){work.census='incomplete';work.unresolved.push('process_scope_unavailable');}
  for(const item of [...before.items,...after.items]){
    if(item.active)work.activeTurnIds.push(item.active);
    if(item.unknown)work.unresolved.push(item.unknown);
    if(item.queue!=='idle')work.unresolved.push(item.queue==='pending'?'native_work_pending':'native_work_unavailable');
    if(item.recent!==undefined)work.lastProgressAt=Math.max(work.lastProgressAt??0,item.recent);
  }
  work.activeTurnIds=[...new Set(work.activeTurnIds)];
  work.unresolved=[...new Set(work.unresolved)];
  const idle=before.idle&&after.idle&&before.key===after.key;
  for(const [key,holder] of candidates){
    if(!idle||!services.has(key))(work.unattested??=[]).push(holder);
    else if(detached.has(key))(work.detached??=[]).push(holder);
  }
  work.roles=[...new Set(work.unattested?.map(holder=>holder.role))].sort();
  if(work.activeTurnIds.length||work.roles.length||work.unresolved.length)work.progress='unknown';
  return {work,recheckGroups};
}

export function codexRecycleSettingsKey(args:Record<string,unknown>,profile:SessionProfile,runtime:ManagedRuntime):string {

  const context:Record<string,unknown>={...args,config:{...args.config as object}};
  delete context.model;delete context.serviceTier;delete (context.config as Record<string,unknown>).model_reasoning_effort;
  return createHash('sha256').update(JSON.stringify([context,normalizedPermission(profile.settings.permissionProfile),
    codexCollaborationContext(profile.settings.collaborationMode),profile.settings.disabledPluginIds,
    runtime.configHome,runtime.executable,runtime.version,runtime.profileId,runtime.launchMethod,runtime.launchCommandKey,
    ...(runtime.profileSource?[runtime.profileSource]:[]),...(runtime.configHomeExplicit===undefined?[]:[runtime.configHomeExplicit]),
    ...(runtime.configHomeKey?[runtime.configHomeKey]:[])])).digest('hex');
}

function originalRollout(runtime:ManagedRuntime,file:string|undefined):string|undefined {
  if(!file)return;
  const home=realpathSync.native(path.resolve(runtime.configHome!)),named=realpathSync.native(path.resolve(file)),relative=path.relative(home,named);
  if(path.isAbsolute(relative)||relative.startsWith('..'+path.sep)||!['sessions','archived_sessions'].includes(relative.split(path.sep)[0]!))throw profileError();
  return named;
}

export function planExactCodexRecycle(profile:SessionProfile,cwd:string):Record<string,unknown> {
  const {args}=planCodexResume(profile.sessionId,profile,cwd,{exact:true});
  const {settings,live}=profile;
  if(typeof settings.cwd!=='string'||!sameDirectory(settings.cwd,cwd)||typeof settings.modelProvider!=='string'
    ||!settings.modelProvider||!Array.isArray(settings.runtimeWorkspaceRoots)||!settings.runtimeWorkspaceRoots.every((root:unknown)=>typeof root==='string')
    ||!settings.permissionProfile)throw profileError();

  if(profile.activePermission&&profile.activePermission.id!==args.permissions)throw profileError();
  if(args.permissions&&(!live?.activePermissionProfile?.id||!builtinCodexPermission(String(args.permissions))
    &&!profile.livePermissionConfig?.['permissions.'+String(args.permissions)]))throw profileError();
  if(live?.activePermissionProfile?.id!==undefined&&live.activePermissionProfile.id!==args.permissions)throw profileError();
  return args;
}

export async function collectCodexRecycleEvidence(options:CollectOptions):Promise<CodexRecycleObservation> {
  const {home,peer,endpoint,trigger}=options,id=peer.sessionId;
  let eligible=trigger!=='loaded_unleased',rpc:RpcClient|undefined,loaded: Set<string>|undefined;
  let evidenceSource='catalog';
  try{
    if(!eligible){
      if(!id)return {evidence:{kind:'natural'}};
      rpc=await options.connect(endpoint.address);
      loaded=await loadedCodexThreads(rpc);
      if(!loaded.has(id))return {evidence:{kind:'natural'}};
      const summaries=await Promise.all([...loaded].map(thread=>latestTurn(rpc!,thread)));
      eligible=summaries.some(turn=>turn?.status==='inProgress'&&typeof turn.id==='string'&&!!turn.id)&&(options.hasHeldInput?.()??true);
      if(!eligible)return {evidence:{kind:'natural',...(summaries.every(turn=>turn?.status&&terminal.has(turn.status))?{idleLoaded:true}:{})}};
    }
    evidenceSource='托管运行时归属记录';
    const runtime=endpoint.runtimeId?runtimeFor(home,{id:endpoint.runtimeId})?.value:undefined,nativeEndpoint=endpoint.native??endpoint;
    if(!id||peer.host!=='codex'||peer.owner!=='nxbridge'||!['root','fork'].includes(peer.kind)||endpoint.peerId!==peer.id||endpoint.mode!=='app-server'||endpoint.daemon
      ||endpoint.processKind==='foreground'||endpoint.nativeSession?.interactive
      ||!runtime||runtime.kind!=='owned'||runtime.state!=='ready'||!runtime.dedicated||runtime.peerId!==peer.id||runtime.sessionId!==id
      ||runtime.endpoint!==endpoint.address||runtime.pid!==nativeEndpoint.pid||runtime.procStart!==nativeEndpoint.procStart
      ||!runtime.configHome||!runtime.executable||!runtime.launchMethod||endpoint.configHome&&!sameDirectory(runtime.configHome,endpoint.configHome))
      throw authorityError();
    const old=codexRecycleRuntimeGeneration(runtime),records=owners(home,old);
    if(!records.some(record=>record.role==='codex-runtime'&&record.peerId===peer.id&&record.configHome&&sameDirectory(record.configHome,runtime.configHome!)
      &&(record.native?.pid===old.pid&&record.native.startedAt===old.procStart||record.identity.pid===old.pid&&record.identity.startedAt===old.procStart)))
      throw authorityError();
    evidenceSource='process';
    const native=await verifyCodexNativeGeneration(runtime,home);
    await verifyDedicatedCodex(runtime.endpoint,native);
    const observedHome=await nativeConfigHome(native,'codex');
    if(observedHome&&!sameDirectory(observedHome,runtime.configHome))throw new BridgeError('original_home_changed','当前原生后台与记录的原配置目录不一致。');
    evidenceSource='catalog';
    rpc??=await options.connect(runtime.endpoint);
    const version=codexServerVersion(rpc);
    if(!version||runtime.version&&hostVersion(runtime.version)!==version)throw new BridgeError('profile_version_unsupported','原原生代次未能确认原安装版本。');
    runtime.version=version;
    loaded??=await loadedCodexThreads(rpc);
    if(!loaded.has(id)&&trigger!=='cold_exhausted')return {evidence:{kind:'natural'}};
    evidenceSource='rollout';
    const savedFile=originalRollout(runtime,endpoint.nativeSession?.transcriptPath),savedRollout=savedFile?await settleSessionProfile(()=>readSessionProfile(savedFile,id,{trackWork:true}),performance.now()+5000):undefined;

    if(savedRollout)assertSessionProfileAvailable(savedRollout);
    evidenceSource='catalog';
    const scope=await readCodexRecycleScope(rpc,id,{registry:loaded,ownedRootRollout:savedRollout});
    const {threads,originalRootOmitted}=scope;
    evidenceSource='rollout';
    const root=threads.get(id)!,file=originalRollout(runtime,root.path)??savedFile;
    if(!file||savedFile&&!sameDirectory(savedFile,file)||!sameDirectory(root.cwd,peer.cwd))throw profileError();
    const persisted=savedRollout??await settleSessionProfile(()=>readSessionProfile(file,id,{trackWork:true}),performance.now()+5000);
    evidenceSource='profile';
    const profile=withPersistedCodexPermission(persisted);
    if(!profile.file||!sameDirectory(profile.file,file)||profile.sessionId!==id)throw profileError();
    await verifyRestartProfileCurrent(profile,{exact:true,current:persisted});
    const args=planExactCodexRecycle(profile,peer.cwd);
    await options.preflight(runtime,profile,args,rpc);

    evidenceSource='history';
    const {work,recheckGroups}=await collectCodexRecycleWork({home,cwd:peer.cwd,rpc,runtime,native,records,scope,profile:persisted,probeWork:options.probeWork});
    return {runtime,profile,recheckGroups,evidence:{kind:'available',old,profile:{sourceId:codexRestartSourceId(home,peer.id,id)??runtime.id,sessionId:id,file,settingsKey:codexRecycleSettingsKey(args,profile,runtime),lineage:originalRootOmitted?'saved_rollout':'native_catalog',
      launch:{executable:runtime.executable,version,configHome:runtime.configHome,configHomeExplicit:runtime.configHomeExplicit,configHomeKey:runtime.configHomeKey,
        method:runtime.launchMethod,profileId:runtime.profileId,profileSource:runtime.profileSource,commandKey:runtime.launchCommandKey}},work}};
  }catch(error){
    if(recycleReadInterruption(error))throw error;
    if(!eligible&&!(error instanceof BridgeError&&isCodexRecycleTransientObservation(error.code)))return {evidence:{kind:'natural'}};
    return {evidence:recycleEvidenceReadFailure(evidenceSource,error)};
  }finally{rpc?.close();}
}

export function persistCodexRecycleProfile(home:string,observation:Extract<CodexRecycleObservation,{runtime:ManagedRuntime}>):void {
  prepareRestartProfile(home,observation.runtime,observation.profile,{recycle:true})();
}

export async function inspectCodexRecycleOld(home:string,old:CodexRecycleGeneration):Promise<'alive'|'dead'|'unknown'> {
  const record=exactOld(home,old);
  const boot=currentLinuxBootId();
  if(old.bootId&&boot&&old.bootId!==boot)return 'dead';
  if(record)return managedRuntimeNativeState(home,record.value);
  return ownedProcessState({pid:old.pid,startedAt:old.procStart,generationFormat:old.generationFormat});
}

export async function stopCodexRecycleOld(home:string,old:CodexRecycleGeneration,deadline:number,markSignal:()=>void,force=false,prepareSignal?:()=>Promise<void>):Promise<void> {
  const record=exactOld(home,old);
  const boot=currentLinuxBootId();
  if(old.bootId&&boot&&old.bootId!==boot)throw authorityError();
  if(!record||!owners(home,old).length)throw authorityError();
  const native=await verifyCodexNativeGeneration(record.value,home);
  await verifyDedicatedCodex(record.value.endpoint,native);
  await stopOwnedProcess(native,{deadline,force,prepareSignal,beforeSignal:()=>{
    if(Date.now()>=deadline||!exactOld(home,old)||!owners(home,old).length)throw authorityError();
    markSignal();
  }});
}

const retirementSources={inspectOld:inspectCodexRecycleOld,state:ownedProcessState,groups:groupSnapshot};

function retirementOwners(home:string,old:CodexRecycleGeneration,deadline?:number){
  const record=exactOld(home,old),scope=owners(home,old);
  return {record,scope,probes:Promise.all(scope.map(owner=>ownedRecordState(owner,{deadline})))};
}

function inMcpGroup(holder:CodexRecycleHolder,leader:CodexRecycleHolder){
  const group=holder.mcpGroup;
  return group?.pid===leader.pid&&group.procStart===leader.procStart&&group.session===leader.session;
}


async function holderStates(holders:CodexRecycleHolder[],deadline:number|undefined,io:typeof retirementSources){
  const states=await Promise.all(holders.map(holder=>io.state({pid:holder.pid,startedAt:holder.procStart,generationFormat:holder.generationFormat},{deadline})));
  const leaders=holders.filter((holder,index)=>holder.session!==undefined&&states[index]==='dead');
  if(leaders.length){
    const members=await io.groups(leaders.map(leader=>leader.pid),[],deadline).catch(()=>undefined);
    for(const leader of leaders){
      const group=members?.filter(member=>member.group===leader.pid&&member.session===leader.session);

      const covered=group?.every(member=>holders.some((holder,index)=>states[index]==='alive'&&holder.pid===member.pid
        &&holder.procStart===member.startedAt&&inMcpGroup(holder,leader)));
      if(!group||!covered&&!group.some(member=>member.pid===leader.pid&&member.startedAt!==leader.procStart))
        states[holders.indexOf(leader)]='unknown';
    }
  }
  return states;
}


export async function checkCodexRecycleHolders(home:string,old:CodexRecycleGeneration,guard:()=>void,work?:CodexRecycleWork,drainUntil=0,
  io:typeof retirementSources&{owners?:typeof retirementOwners}=retirementSources) {
  const drain=ownedDrainWait(drainUntil);
  const holders=predatesLinuxBoot(old.bootId)?[]:[...work?.unattested??[],...work?.detached??[]];
  const groups=holders.filter(holder=>inMcpGroup(holder,holder));

  let deadline=drain.current();
  for(;;){
    guard();
    const {record,scope,probes}=(io.owners??retirementOwners)(home,old,deadline);
    const [ownersState,states]=await Promise.all([probes,holderStates(holders,deadline,io)]);
    const unattested=states.slice(0,work?.unattested?.length??0);
    const leftover=unattested.filter(state=>state==='alive').length;
    const remaining=scope.filter((_,index)=>ownersState[index]!=='dead'),unverified=states.some(state=>state!=='dead');
    const runtimeState=!unverified&&!remaining.length&&record?await managedRuntimeState(home,record.value,undefined,deadline):undefined;
    if(!unverified&&!remaining.length&&(!runtimeState||runtimeState==='dead'))return {record,scope};

    const owner=remaining.length===1?remaining[0]:undefined,runtime=record?.value;
    const supervised=owner?.role==='codex-runtime'&&owner.proof.kind==='spawn'&&runtime
      &&owner.peerId===runtime.peerId&&owner.identity.pid===runtime.wrapperPid&&owner.identity.startedAt===runtime.wrapperProcStart
      &&owner.native?.pid===old.pid&&owner.native.startedAt===old.procStart
      &&(owner.posixGroup&&owner.posixControl||owner.windowsJob&&owner.windowsHolder);
    const contained=supervised&&runtime?.peerId&&ownersState.includes('alive');
    const draining=!unverified?supervised:states.every((state,index)=>{
      if(state!=='alive')return state==='dead';
      const holder=holders[index]!;
      return index>=unattested.length||contained&&holder.inContainer===true||groups.some(leader=>inMcpGroup(holder,leader));
    });
    const detached=unverified&&unattested.every(state=>state==='dead');
    if((draining||detached)&&(deadline=await drain.next())!==undefined)continue;
    throw Object.assign(new BridgeError('codex_recycle_old_holder','原后台还有未核验结束的监督进程或后代，暂停恢复同一会话。'),{
      leftover,cleanupProcesses:[...new Map([
        ...remaining.map(owner=>({pid:owner.identity.pid,procStart:owner.identity.startedAt})),
        ...holders.filter((_,index)=>states[index]!=='dead').map(({pid,procStart})=>({pid,procStart})),
        ...(runtimeState&&runtimeState!=='dead'&&record?.value.wrapperPid&&record.value.wrapperProcStart
          ?[{pid:record.value.wrapperPid,procStart:record.value.wrapperProcStart}]:[]),
      ].map(process=>[JSON.stringify([process.pid,process.procStart]),process])).values()].sort((a,b)=>a.pid-b.pid||a.procStart.localeCompare(b.procStart)),oldHolderEvidence:{
        owners:scope.map((owner,index)=>({role:owner.role,pid:owner.identity.pid,procStart:owner.identity.startedAt,
          container:owner.posixGroup?'posix_group':owner.windowsJob?'windows_job':undefined,state:ownersState[index]})),
        unattested:holders.slice(0,unattested.length).map(({pid,procStart,role,parentPid,inContainer,mcpGroup},index)=>({pid,procStart,role,parentPid,inContainer,mcpGroup,state:states[index]})),
        detached:holders.slice(unattested.length).map(({pid,procStart,role,parentPid,session},index)=>({pid,procStart,role,parentPid,session,state:states[index+unattested.length]})),
        runtime:record&&{state:runtimeState??'not_checked',nativeExited:record.value.nativeExited,wrapperPid:record.value.wrapperPid,wrapperProcStart:record.value.wrapperProcStart}
      }
    });
  }
}


export async function retireCodexRecycleOld(home:string,old:CodexRecycleGeneration,guard:()=>void,work?:CodexRecycleWork,drainUntil=0,onRetire?:()=>void,io=retirementSources):Promise<string|undefined> {
  if(await io.inspectOld(home,old)!=='dead')throw authorityError();
  const {record,scope}=await checkCodexRecycleHolders(home,old,guard,work,drainUntil,io);
  guard();
  onRetire?.();
  for(const owner of scope){
    if(!owners(home,old).some(current=>current.id===owner.id))continue;
    guard();
    await retireDeadOwnedProcess(owner,'codex-recycle',()=>{
      guard();
      if(!owners(home,old).some(current=>current.id===owner.id&&current.windowsHolder?.pid===owner.windowsHolder?.pid
        &&current.windowsHolder?.startedAt===owner.windowsHolder?.startedAt))throw authorityError();
    });
  }
  if(record){guard();const note=await removeOwnedSocket(home,record.value.endpoint);guard();removeManagedRuntime(record);return note;}
}

export async function inspectCodexRecycleLaunch(home:string,peer:Pick<Peer,'id'|'sessionId'>,intent:CodexRecycleLaunch,expected?:CodexRecycleGeneration):Promise<
  {kind:'matched';fresh:CodexRecycleGeneration;sourceId?:string}|{kind:'unstarted'|'absent'|'unknown'}
> {
  const record=runtimeFor(home,{id:intent.runtimeId});
  const {records,notes}=ownedProcesses(home);
  if(notes.length)return {kind:'unknown'};
  if(!record){
    if(!expected)return {kind:records.some(owner=>owner.proof.launchId===intent.runtimeId)?'unknown':'unstarted'};

    if(await inspectCodexRecycleOld(home,expected)!=='dead')return {kind:'unknown'};
    try{await checkCodexRecycleHolders(home,expected,()=>{});}
    catch(error){if(error instanceof BridgeError)return {kind:'unknown'};throw error;}
    return {kind:'absent'};
  }
  const runtime=record.value;
  if(runtime.kind!=='owned'||runtime.peerId!==peer.id||runtime.sessionId!==peer.sessionId)return {kind:'unknown'};
  if(expected&&(!runtime.pid||!runtime.procStart||!sameCodexRecycleGeneration(codexRecycleRuntimeGeneration(runtime),expected)))return {kind:'unknown'};

  if(await managedRuntimeState(home,runtime,records)==='dead')return {kind:'absent'};
  if(!runtime.dedicated||!runtime.pid||!runtime.procStart||await managedRuntimeNativeState(home,runtime)!=='alive')return {kind:'unknown'};
  const fresh=codexRecycleRuntimeGeneration(runtime),scope=owners(home,fresh);
  if(!scope.some(owner=>owner.peerId===peer.id&&(owner.native?.pid===fresh.pid&&owner.native.startedAt===fresh.procStart
    ||owner.identity.pid===fresh.pid&&owner.identity.startedAt===fresh.procStart)))return {kind:'unknown'};
  await verifyDedicatedCodex(runtime.endpoint,await verifyCodexNativeGeneration(runtime,home));
  const proof=runtime.sessionVerification;
  return {kind:'matched',fresh,sourceId:proof&&proof.sessionId===peer.sessionId?proof.restartSourceId:undefined};
}
