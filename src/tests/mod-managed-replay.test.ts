import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {once} from 'node:events';
import test,{type TestContext} from 'node:test';
import {RoomRuntime} from '../broker/rooms/runtime.js';
import type {OwnedModRefresh} from '../integration/mod/owned-mod-refresh.js';
import {reloadAction} from '../integration/mod/mod-reload.js';
import {MOD_REVISION} from '../mod-revision.js';
import {nativeOwnership,saveNativeOwnership} from '../process/owned-native.js';
import {processIdentity} from '../process/process.js';
import {BridgeError,DeliveryError} from '../shared/errors.js';
import {VERSION} from '../version.js';
import {lifecycle} from './support/broker-fixture.js';
import {backgroundFixture,fixtureHandle,fixtureNative,modHooks,REV} from './support/mod-background.js';
import {modelTraces} from './support/model-traces.js';
import {registration} from './support/registration.js';

type Frame={
  refresh:string;stops:number;launches:number;tracked:boolean;leased:boolean;inbox:string;
  row:{code:string;since:number;visible:boolean;timed:boolean};
};
type Background=ReturnType<typeof backgroundFixture>;
type Boundary='cache'|'preflight'|'stop'|'exit'|'launch'|'launched';
type Issue={peerId:string;code:string;since:number;quiet?:boolean;human_message?:string;model_message?:string};


async function liveSource(t:TestContext,f:Background){
  const child=spawn(process.execPath,['-e','process.stdin.resume()'],{windowsHide:true,stdio:['pipe','ignore','ignore']});
  const exit=once(child,'exit');
  const end=async()=>{if(!child.stdin.writableEnded)child.stdin.end();await exit;};
  t.after(end);await once(child,'spawn');
  const {pid,startedAt:procStart}=await processIdentity(child.pid!),id=f.peer.id;
  const ep={...f.store.endpoint(id)!,pid,procStart};
  f.store.saveEndpoint(ep);f.store.bindings.save({...f.store.bindings.current(id)!,pid,procStart});f.bind(ep);
  return end;
}

function signal(){
  let release!:()=>void;
  const wait=new Promise<void>(yes=>{release=yes;});
  return{wait,release};
}


function controls(f:Background,loseFirstReceipt:boolean){
  const {peer,store,broker,adapter}=f,id=peer.id,life=lifecycle(broker);
  const hooks=modHooks(broker),sync=hooks.modCacheSync,wake=adapter.wake;
  const source=store.endpoint(id)!;
  let arrived=signal(),pending:{point:Boundary;resume:()=>void}|undefined,work=Promise.resolve();
  let closing=false,exited=false,successor=false;
  const pause=async(point:Boundary)=>{
    const returned=signal();
    pending={point,resume:returned.release};arrived.release();
    await returned.wait;
    if(closing)throw new BridgeError('handoff_retry','结束回放');
  };
  hooks.modCacheSync=async(home,check)=>{await pause('cache');return sync(home,check);};
  adapter.preflightRestart=async()=>{await pause('preflight');return f.profile;};
  adapter.release=async(target,beforeStop,control)=>{
    control?.guard();
    if(!control?.observeStopOnly){
      const commit=await beforeStop?.({status:'idle',pid:source.pid,id:fixtureHandle});
      await pause('stop');commit?.();f.stops.push(target);
      if(loseFirstReceipt&&f.stops.length===1)throw new DeliveryError('timeout','首次停止无回执',true);
      await pause('exit');
    }
    if(!exited)throw new BridgeError('claude_native_retirement_waiting','原预约尚未退出');
    control?.settled?.({native:{pid:source.pid!,startedAt:source.procStart!},recordIds:[]});
  };
  adapter.wake=async(...args)=>{
    if(successor){

      const input=(await adapter.discover(peer.sessionId!))!;
      store.adopt(id,input);f.bind(store.endpoint(id)!,randomUUID());return;
    }
    await pause('launch');await wake(...args);await pause('launched');
  };
  async function patrol(){
    await life.schedulePairedRecovery(id,false);
    await life.modRefreshWork(id);
  }
  const step=async()=>{
    arrived=signal();
    if(pending){pending.resume();pending=undefined;}
    else work=patrol();
    await Promise.race([work,arrived.wait]);
  };
  return{
    point:()=>pending?.point,step,
    reconnected(){successor=true;},
    async exit(){exited=true;await step();},
    async close(){closing=true;pending?.resume();await work;},
  };
}

function status(f:Background,state:Frame,start:number,step:string){
  const view=f.broker.status(f.actor(f.x,'查看插件更新')) as {integrationIssues:Issue[]};
  const issue=view.integrationIssues.find(row=>row.peerId===f.peer.id&&['mod_stale','mod_missing','claude_mod_restart'].includes(row.code));
  assert.equal(issue?.code,state.row.code==='nxbridge update'?'claude_mod_restart':state.row.code,step);
  assert.equal(issue!.since-start,state.row.since,step);
  assert.equal(!issue!.quiet,state.row.visible,step);
  assert.equal(/已持续 \d+ 分钟/.test(issue!.human_message??''),state.row.timed,step);
  assert.equal(/ongoing for \d+ min/.test(issue!.model_message??''),state.row.timed,step);
}

const traces=modelTraces<Frame>('modReload').filter(([,frames])=>frames.some(frame=>frame.event==='managed'));
assert.ok(traces.length);
for(const [name,frames] of traces)test('Quint 托管 Claude 插件更新回放 '+name,async t=>{
  const start=Date.now();
  t.mock.timers.enable({apis:['Date'],now:start});
  const includes=(event:string)=>frames.some(frame=>frame.event===event);
  const f=backgroundFixture(t,includes('room')||includes('rejoin')?'room':'pair');
  const {broker,store,peer,group}=f,id=peer.id,life=lifecycle(broker),health=broker.deliveryHealth;
  const port=broker as unknown as {handoff?:'draining'|'sealed'|'acquiring'};
  const ep=()=>store.endpoint(id)!;
  const sourceExit=includes('retryStop')?await liveSource(t,f):undefined;
  const inbound={policy:'accept' as const,observedAt:start};
  const original={...ep(),nativeInbound:inbound};
  store.saveEndpoint(original);
  const discover=f.adapter.discover;
  f.adapter.discover=async(...args)=>{
    const input=(await discover(...args))!;

    return{...input,endpoint:{...input.endpoint,nativeInbound:inbound,roomCapability:1 as const,
      modRevision:undefined,modVersion:undefined}};
  };
  const ctl=controls(f,!!sourceExit),record=()=>store.setting<OwnedModRefresh>('modReloadRestart:'+id);
  const retryDue=()=>{
    const wait=(record()?.retryAt??0)-Date.now();
    if(wait>0){t.mock.timers.tick(wait);f.beat();}
  };
  const active=()=>store.peer(id);
  const offer=()=>reloadAction(store,id,broker.pairAnomalies.modStale(active())?.evidence,MOD_REVISION);
  let action:ReturnType<typeof offer>,lease:string|undefined,completed_at=0;
  const report=(update?:object)=>broker.dispatch('mod.reload.attempt',{actor:f.actor(active(),'回放'),attempt_id:action!.attemptId,
    target_revision:MOD_REVISION,update}) as Promise<{recorded:boolean;leaseId?:string}>;
  let route='',question='',message='';
  const room=new RoomRuntime(store,f.claude,{allowed:p=>!life.blocksDeliveryActivation(p.id),recover:async()=>{},
    body:m=>m.body,codexDirectCapable:()=>false,codexTransport:()=>assert.fail('不向 Codex 投递'),wakeCodex:async()=>false,wake:()=>{}});
  const observed=()=>{
    const copy=store.rooms.deliveryFor(message,id)!;
    if(copy.state==='accepted')store.rooms.claim(copy,ep().bindingEpoch!);
    store.rooms.transition(copy,'contextObserved');
  };
  const submit=async(step:string)=>{
    if(route==='notice'){
      assert.ok(health.prepare(group.id,id,message),step);
      assert.ok(health.submissionOpen(group.id,id),step);return;
    }
    if(!message)message=route==='pair'?store.accept(store.pairFor(id)!,f.x,step,step).id:
      store.rooms.accept({roomId:group.id,senderId:f.x.id,callId:step,body:step,
        expectedRevision:store.rooms.room(group.id)!.revision,addressees:[{peerId:id,replyRequired:false}]}).message.id;
    if(route==='room'){room.poll({only:id});await room.routeReady(id,()=>false);}
    else await broker.pump();
  };
  let stopped=0,started=0;
  try{
    for(const [index,{event,state}] of frames.entries()){
      const step=name+'['+index+'] '+event;
      if(/^ms\d+$/.test(event))t.mock.timers.tick(Number(event.slice(2)));
      else switch(event){
        case'init':store.updatePeer(id,{owner:'user'});f.beat();break;
        case'managed':store.updatePeer(id,{owner:'nxbridge'});f.beat();break;
        case'beat':f.beat();break;
        case'legacy':action=offer();await assert.rejects(report(),{code:'reload_protocol_required'},step);break;
        case'cleanTurn':completed_at=Date.now();break;
        case'probeStatus':case'probeTurn':action=offer();break;
        case'reserve':
          if(action)lease=(await report({kind:'reserve',completed_at,lease_protocol:1})).leaseId;
          assert.equal(!!lease,state.leased,step);break;
        case'accepted':assert.ok(lease,step);break;
        case'invoke':assert.ok((await report({kind:'invoke',completed_at,lease_id:lease})).recorded,step);break;
        case'executed':assert.ok(modHooks(broker).modOperationBlocked(peer),step);break;
        case'report':assert.ok((await report({kind:'executed',completed_at,lease_id:lease,trigger:'turn'})).recorded,step);break;
        case'arm':{

          store.updatePeer(id,{state:'busy'});await ctl.step();store.updatePeer(id,{state:'ready'});
          break;
        }
        case'resync':
          retryDue();await ctl.step();
          assert.equal(ctl.point(),state.refresh==='syncing'?'cache':undefined,step);break;
        case'synced':case'syncBusy':case'locked':case'syncUnavailable':{
          const before=store.rawSetting('modReloadRestart:'+id);
          f.cache.result=event==='synced'?{status:'synced',generation:'安装'}:
            {status:event==='syncBusy'?'busy':event==='locked'?'locked':'unavailable'};
          await ctl.step();
          if(port.handoff||active().enabled===false)assert.equal(store.rawSetting('modReloadRestart:'+id),before,step);
          else if(event==='synced')assert.equal(ctl.point(),'preflight',step);
          else if(event==='syncBusy'||event==='locked'){
            assert.equal(f.state()?.hold_code,event==='locked'?'claude_mod_sync_locked':'claude_mod_sync_pending',step);
            assert.equal(f.state()?.user_step,undefined,step);
          }
          break;
        }
        case'preflight':
          if(!ctl.point()){retryDue();await ctl.step();}
          if(ctl.point()==='cache')await ctl.step();
          if(ctl.point()==='preflight')await ctl.step();
          if(!state.tracked)assert.equal(ctl.point(),'stop',step);
          break;
        case'stop':case'retryStop':{

          const blocker=['scheduled','question','unverified','workflow'].includes(frames[index-1]?.event??'');
          if(blocker)retryDue();
          await ctl.step();
          if(blocker)assert.equal(ctl.point(),undefined,step);
          break;
        }
        case'originalGone':{
          const current=ep(),binding=store.bindings.current(id),detached=record()?.detached;
          await sourceExit?.();await ctl.exit();
          if(detached){
            await ctl.step();assert.deepEqual(ep(),current,step);assert.deepEqual(store.bindings.current(id),binding,step);
          }
          break;
        }
        case'launch':
          if(ctl.point()!=='launched')await ctl.step();break;
        case'launched':
          if(ctl.point()==='launched'){

            const launch=record()!.nativeLaunchId;
            assert.ok(launch,step);
            f.bind({...original,pid:fixtureNative.pid,procStart:fixtureNative.startedAt},launch);
            await ctl.step();await ctl.step();
          }
          break;
        case'verifyOld':
          if(ep().modRevision!==MOD_REVISION){
            store.saveEndpoint({...ep(),modRevision:REV,modVersion:VERSION});f.beat();await ctl.step();
          }else{
            f.beat();assert.equal(ep().modRevision,MOD_REVISION,step);
          }
          break;
        case'verifyNew':case'newVersion':
          if(event==='newVersion'&&record()?.phase==='failed'&&record()?.code==='claude_mod_stop_unconfirmed')ctl.reconnected();
          f.publishCurrent();broker.pairAnomalies.integration(active(),{mod:true,modVersion:VERSION,modRevision:MOD_REVISION});
          if(event==='verifyNew'||!record()?.committed||record()?.servingPriorMod)await ctl.step();
          break;
        case'turn':store.updatePeer(id,{state:'busy'});break;
        case'watching':f.publishNative(ep(),{unwatched:false});break;
        case'scheduled':store.saveEndpoint({...ep(),nativeBackground:{tasks:0,crons:1,observedAt:Date.now()}});break;
        case'question':{
          const request=await broker.dispatch('question.create',{actor:f.actor(f.x,'问题'),to:id,
            questions:[{id:'a',header:'确认',question:'是否继续？'}]}) as {request_id:string};
          question=request.request_id;message=store.question(question).messageId;break;
        }
        case'unverified':store.saveEndpoint({...ep(),nativeHealth:undefined});break;
        case'workflow':store.saveEndpoint({...ep(),nativeBackground:{tasks:1,crons:0,observedAt:Date.now()}});break;
        case'idle':
          if(question){store.saveQuestion({...store.question(question),status:'cancelled'});observed();question='';message='';}
          store.updatePeer(id,{state:'ready'});store.saveEndpoint({...f.idle(ep()),nativeInbound:inbound});f.publishNative(ep());break;
        case'disable':case'enable':store.updatePeer(id,{enabled:event==='enable'});break;
        case'adopt':store.updatePeer(id,{owner:'user'});break;
        case'rebind':store.adopt(id,registration('claude','替代会话',{state:'ready',endpoint:{
          ...ep(),epoch:randomUUID(),procStart:fixtureNative.startedAt,bindingEpoch:undefined}}));f.beat();break;
        case'rejoin':store.rooms.leave(group.id,id);store.rooms.join(group.id,id);break;
        case'settleDetached':{
          const proof=nativeOwnership(broker.home,id)!;
          saveNativeOwnership({...proof,phase:'failed'});await ctl.step();await ctl.step();break;
        }
        case'drain':port.handoff='draining';break;
        case'seal':port.handoff='sealed';break;
        case'acquire':port.handoff='acquiring';break;
        case'resume':port.handoff=undefined;break;
        case'pair':case'room':route=event;break;
        case'notice':route=event;message=step;assert.ok(health.enqueue(group.id,id,{id:step,state:'pending',message:'回放通知',wake:false}));break;
        case'submit':
          await submit(step);
          if(route!=='notice')assert.equal(f.claude.delivered.some(m=>m.id===message),!!state.inbox,step);
          break;
        case'observed':
          if(route==='notice')health.outcome(group.id,id,message,'submitted');else observed();
          message='';route='';break;
        case'read':break;
        case'mismatch':assert.equal(f.starts.length,0,step);break;
        default:assert.fail('未知托管回放事件 '+step);
      }

      const prior=frames[index-1]?.state;
      stopped+=Math.max(0,state.stops-(prior?.stops??0));started+=Math.max(0,state.launches-(prior?.launches??0));
      assert.deepEqual([f.stops.length,f.starts.length],[stopped,started],step);
      assert.equal(life.blocksDeliveryActivation(id),state.tracked,step);
      if(state.stops)assert.equal(record()?.stopAttempts,state.stops,step);
      if(state.launches){
        assert.equal(f.starts[0]?.peer.sessionId,peer.sessionId,step);
        assert.equal(f.starts[0]?.affinity?.configHome,broker.home,step);
      }
      const phase=f.state()?.state;
      if(event==='verifyNew')assert.equal(phase,'ready',step);
      if(state.refresh==='update'){
        assert.equal(phase,'failed',step);assert.match(f.state()?.user_step??'',/nxbridge update/,step);
      }else if(!state.refresh&&state.row.code==='claude_mod_restart')assert.equal(phase,'detached',step);
      else if(!state.refresh||active().enabled===false)assert.ok(!phase||phase==='ready',step);
      else if(['waiting','syncing','prepared'].includes(state.refresh))assert.equal(phase,'waiting',step);
      else if(state.refresh==='stopping'&&phase==='failed')assert.equal(record()?.code,'claude_mod_stop_unconfirmed',step);
      else assert.equal(phase,state.refresh,step);
      if(event==='read'||event==='arm'&&state.refresh||state.row.visible&&event==='ms1'||state.refresh==='update')status(f,state,start,step);
    }
  }finally{await ctl.close();port.handoff=undefined;await room.stop();}
});
