import path from 'node:path';
import {agyContextPreferences} from '../../hosts/agy/context-policy.js';
import {agyLaunch} from '../../hosts/agy/launch.js';
import {launchEnvironment} from '../../hosts/launch-env.js';
import {assertAgyPluginEnabled} from '../../hosts/agy/plugin.js';
import {AgyRuntimeRecords,closedAgyRoute,decodeTranscriptRoot,sameAgyHolder} from '../../hosts/agy/runtime-record.js';
import {recordClosedAgyGeneration} from '../rooms/agy-closure.js';
import type {AgyHostOps,AgyWindow} from '../../hosts/agy/contracts.js';
import type {AgyRoomRuntime} from '../rooms/agy-runtime.js';
import type {Store} from '../../storage/store.js';
import {windowTransferGuard} from '../../storage/membership-effects.js';
import type {BridgeConfig,Peer} from '../../types.js';
import {requireHostEnabled} from '../../config/host-enabled.js';
import {requireMemberEnabled} from '../member-control.js';
import {probeProcesses} from '../../process/process.js';
import {sameDirectory} from '../../shared/files.js';
import {BridgeError} from '../../shared/errors.js';
import {dedicatedGroup,type Takeovers,type Takeover} from './takeover.js';

interface AgyHandoff {
  store:Store;
  config:BridgeConfig;
  home:string;
  takeovers:Takeovers;
  runtime:Pick<AgyRoomRuntime,'closeForTakeover'>;
  adapter:Pick<AgyHostOps,'previousProcessState'>;
  release?:true;
  windowGate?:boolean;
  authorize():void;
}


export async function openAgyWindow(peer:Peer,controller:Takeover['controller'],interrupt:boolean,
  {store,config,home,takeovers,runtime,adapter,authorize,release,windowGate}:AgyHandoff,checkPlugin=assertAgyPluginEnabled,probe=probeProcesses):Promise<AgyWindow>{
  const membership=store.cooperationFor(peer.id);
  if(peer.host!=='agy'||peer.owner!=='nxbridge'||membership?.kind!=='room'||!membership.membershipId||!peer.sessionId)
    throw new BridgeError('session_missing','只能打开已有原会话的 Gemini 后台成员。');
  if(release){
    requireHostEnabled(config,'agy');
    const current=store.peer(peer.id);
    requireMemberEnabled(store,current);
    if(current.state==='paused'||membership.paused)
      throw new BridgeError('session_changed','Gemini 成员或房间已暂停，未转交后台归属。');
  }
  const checkRelease=release?windowTransferGuard(store,peer.id):undefined;
  if(!controller||(await probe([controller]))[0]!=='alive')
    throw new BridgeError('process_identity_unknown','无法核验 Gemini 窗口的启动进程。');
  const scope={memberId:peer.id,roomId:membership.id,membershipId:membership.membershipId};
  const records=new AgyRuntimeRecords(home),record=records.get(scope);
  if(!record?.process||record.sessionId!==peer.sessionId||!sameDirectory(record.cwd,peer.cwd))
    throw new BridgeError('agy_session_unverified','无法确认 Gemini 后台原会话的归属。');
  const select=()=>agyLaunch(config,home,config.agyCommand?undefined:record.executable||undefined),launch=select();
  const configHome=decodeTranscriptRoot(record.transcriptRoot)?.realRoot??path.dirname(agyContextPreferences(process.env).settingsFile);
  const guard=(lease?:Takeover)=>{
    authorize();
    if(!lease)checkRelease?.();
    const current=store.peer(peer.id),holder=records.get(scope);
    if(!takeovers.agyOpenCurrent(peer.id,lease,holder?.generation)||current.owner!=='nxbridge'||
      current.sessionId!==peer.sessionId||!store.membershipMatches(peer.id,membership)||
      !sameAgyHolder(record,holder)||launch.launchKey!==select().launchKey)
      throw new BridgeError('session_changed','Gemini 的会话、启动配置或房间已改变，未打开另一窗口。');
    return holder;
  };

  let group:number|undefined;
  if(!windowGate&&process.platform!=='win32'&&launch.customLaunch){
    group=await dedicatedGroup(controller.pid);
    if(!group){
      const command=release?'nxbridge release agy':'nxbridge open agy';
      throw new BridgeError('user_terminal_required',`没有接手：${command} 需要在交互终端里直接运行，不能经由其他脚本转发。后台 Gemini 没有受影响。请在新的终端窗口里直接运行：${command} --member ${peer.id}${interrupt?' --interrupt':''}`);
    }
  }
  await checkPlugin(launch,home,peer.cwd,true,launchEnvironment('agy',config,process.env));
  guard();
  let lease=takeovers.begin(peer,store.endpoint(peer.id),undefined,controller,undefined,undefined,
    {configHome,release,gated:true,group,sourceGeneration:record.generation,...(launch.customLaunch?{wrapper:true}:{})},windowGate);
  const route={...scope,generation:record.generation,sessionId:peer.sessionId};
  try{
    await runtime.closeForTakeover(route,interrupt,submission=>{
      const holder=guard(lease);
      if(submission)lease=takeovers.stoppingAgy(lease,{...route,...submission,ownerMode:holder.ownerMode,
        process:holder.process,bindingEpoch:holder.bindingEpoch});
    });
    if(await adapter.previousProcessState(scope)!=='dead')
      throw new BridgeError('agy_previous_unresolved','尚未确认 Gemini 的上一个进程退出，未打开另一个窗口。');
    const closed={...guard(lease),phase:'closed' as const};
    records.set(closed);
    store.transaction(()=>{
      recordClosedAgyGeneration(store,closedAgyRoute(closed)!);
      if(store.activeEndpoints(peer.id).length||store.bindings.current(peer.id))
        throw new BridgeError('session_changed','Gemini 已登记另一持有者，未打开新窗口。');
      if(peer.state!=='paused')store.updatePeer(peer.id,{state:'offline'});
      takeovers.readyAgy(lease);
    });
    return{peer:store.peer(peer.id),leaseId:lease.id,configHome,launchKey:launch.launchKey,gated:true,window_gate:windowGate,
      ...(launch.expectedNativeImage?{nativeImage:launch.expectedNativeImage}:{})};
  }catch(error){
    takeovers.cancelUnpublishedAgy(lease);
    throw error;
  }
}
