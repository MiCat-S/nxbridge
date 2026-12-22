import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {existsSync,readFileSync,renameSync,unlinkSync,writeFileSync} from 'node:fs';
import path from 'node:path';
import test,{type TestContext} from 'node:test';
import {setTimeout as delay} from 'node:timers/promises';
import {requireMemberEnabled} from '../broker/member-control.js';
import {openAgyWindow} from '../broker/recovery/agy-handoff.js';
import {Takeovers,type Takeover} from '../broker/recovery/takeover.js';
import {replayClosedAgyGenerations} from '../broker/rooms/agy-closure.js';
import {AgyHolderStream,type AgyHolderLease} from '../hosts/agy/holder-stream.js';
import {pinAgyTranscriptRoot} from '../hosts/agy/hook-bundle.js';
import {AgyRuntimeRecords,encodeTranscriptRoot} from '../hosts/agy/runtime-record.js';
import {gatedWindow,windowMode} from '../hosts/window-gate.js';
import type {WindowClaim,WindowProcess} from '../hosts/takeover-window.js';
import {containerCompletionFile,prepareProcessRegistry} from '../process/owned-processes.js';
import {generationFormat,processIdentity,type probeProcesses} from '../process/process.js';
import {atomicJson} from '../shared/files.js';
import {fixture} from './support/broker-fixture.js';
import {overrideEnvironment} from './support/environment.js';
import {modelTraces} from './support/model-traces.js';
import {registration} from './support/registration.js';
import {windowRequest} from './support/takeover-controller.js';
import {readOnlyNodeFixture} from './support/temporary.js';

interface LeaseState {
  mode:string;origin:string;phase:string;settled:boolean;backendClosed:boolean;foregroundClosed:boolean;opaque:boolean;
}
type Frames={event:string;state:LeaseState}[];

function setup(t:TestContext){
  const {store,broker,c}=fixture(t,{agyBinary:process.execPath,agyRooms:true}),{home,config}=broker;
  if(!process.env.NXBRIDGE_TEST_SCOPE||!process.env.NXBRIDGE_PROCESS_REGISTRY)
    t.after(overrideEnvironment({NXBRIDGE_PROCESS_REGISTRY:path.join(home,'registry')}));
  const sessionId=randomUUID(),peer=store.updatePeer(store.placeholder('agy',home).id,{sessionId,state:'ready'}),{id}=peer;
  const room=store.rooms.create([c.id,id]),scope={roomId:room.id,memberId:id,membershipId:store.rooms.membership(room.id,id)!.id};
  const records=new AgyRuntimeRecords(home),generation=randomUUID(),original={pid:process.pid,startedAt:'1'};
  records.set({version:1,scope,generation,sessionId,cwd:home,executable:process.execPath,process:original,phase:'ready',
    transcriptRoot:encodeTranscriptRoot(pinAgyTranscriptRoot(home))});
  store.saveEndpoint({peerId:id,epoch:generation,runtimeId:generation,mode:'agy-acp',address:'后台',active:true,
    pid:original.pid,procStart:original.startedAt,seenAt:Date.now()});
  const input=(native:WindowProcess)=>registration('agy',sessionId,{cwd:home,endpoint:{mode:'agy-foreground',address:'窗口',
    epoch:randomUUID(),configHome:home,...native,nativeSession:{interactive:true}}});
  const closed=()=>records.set({...records.get(scope)!,phase:'closed'});
  const returned=()=>store.events().filter(row=>row.type==='takeover.returned').length;
  const pending=(epoch:string)=>{
    const {message}=store.rooms.accept({roomId:room.id,expectedRevision:room.revision,senderId:c.id,callId:randomUUID(),
      body:'该代次已提交',addressees:[{peerId:id,replyRequired:true}]});
    const copy=store.rooms.deliveryFor(message.id,id)!;
    assert.ok(store.rooms.claim(copy,epoch));assert.ok(store.rooms.transition(copy,'unknown'));
    return()=>{
      assert.equal(store.rooms.delivery(copy)?.state,'unknown');
      return !!store.setting<Record<string,unknown>>('roomPastDelivery:'+message.id)?.[scope.membershipId];
    };
  };
  return{home,config,store,peer,id,sessionId,scope,records,generation,input,closed,returned,pending};
}
type Fixture=ReturnType<typeof setup>;

function deferred<T=void>(){
  let resolve!:(value:T)=>void;
  const promise=new Promise<T>(done=>resolve=done);
  return{promise,resolve};
}
function barrier(){
  const reached=deferred(),resume=deferred();
  return{reached:reached.promise,resume:resume.resolve,pause:()=>{reached.resolve();return resume.promise;}};
}
async function until(check:()=>boolean|Promise<boolean>,reason:string){
  const end=Date.now()+10000;
  while(!await check()){assert.ok(Date.now()<end,reason);await delay(30);}
}


function frontend({home,sessionId}:Fixture,leaseId:string){
  const command=path.join(home,process.platform==='win32'?'agy.exe':'agy'),file=path.join(home,'窗口');
  readOnlyNodeFixture(command);
  const source="const fs=require('node:fs');fs.writeFileSync('就绪',String(process.pid));fs.renameSync('就绪','窗口');"+
    "const timer=setInterval(()=>{if(fs.existsSync('关闭'))clearInterval(timer);},20);setTimeout(()=>process.exit(9),30000).unref();";
  const claim=deferred<WindowClaim>(),allow=deferred<boolean>();
  const work=gatedWindow(command,['--eval='+source,'--','--conversation',sessionId],home,process.env,home,leaseId,
    async(foreground,windows_job)=>{
      claim.resolve({foreground,windows_job,window_mode:windowMode('agy',command,[])});
      if(!await allow.promise)throw Error('夹具未获放行');
    });
  let ended=false;
  void work.then(()=>{ended=true;},()=>{ended=true;});
  return{
    entry:()=>Promise.race([claim.promise,work.then(()=>assert.fail('登记前入口已退出'))]),
    start:async()=>{
      allow.resolve(true);
      await until(()=>ended||existsSync(file),'启动门未放行');
      if(ended)assert.fail('夹具过早退出，状态码 '+await work);
      const native=await processIdentity(Number(readFileSync(file,'utf8')));
      return{pid:native.pid,procStart:native.startedAt,generationFormat};
    },
    stop:()=>{allow.resolve(false);writeFileSync(path.join(home,'关闭'),'','utf8');return work;},
  };
}

async function current(t:TestContext,f:Fixture,frames:Frames){
  const {store,peer,id,home,config,generation,scope,sessionId}=f,{controller}=await windowRequest();
  const plugin=barrier(),reserved=barrier(),submitted=barrier(),confirm=barrier(),backendPast=f.pending(generation);
  let state:'alive'|'unknown'|'dead'='alive',submissions=0;
  const restart=()=>{
    const leases=new Takeovers(store,undefined,undefined,undefined,undefined,undefined,home);
    leases.agyState=async (requested:typeof scope)=>{assert.deepEqual(requested,scope);return state;};
    return leases;
  };
  let leases=restart(),lease!:Takeover,window:ReturnType<typeof frontend>|undefined,foregroundPast:(()=>boolean)|undefined;
  const owner=leases,release=owner.reserveOpen(id),authorize=()=>requireMemberEnabled(store,peer);

  const opening=openAgyWindow(peer,controller,false,{store,config,home,takeovers:owner,authorize,windowGate:true,
    runtime:{closeForTakeover:async(route,interrupt,guard)=>{
      assert.deepEqual(route,{...scope,generation,sessionId});assert.equal(interrupt,false);
      await reserved.pause();guard({});submissions++;await submitted.pause();
    }},
    adapter:{previousProcessState:async()=>{await confirm.pause();return state;}},
  },plugin.pause).finally(release);
  const reach=(point:ReturnType<typeof barrier>)=>Promise.race([point.reached,opening.then(()=>assert.fail('提前发布了窗口'))]);
  const held=()=>leases.get(id),patrol=()=>leases.returned(id,lease.id);
  try{
    for(const {event,state:expected} of frames){
      switch(event){
        case'init':break;
        case'agy':await reach(plugin);assert.equal(held(),undefined);break;
        case'secondOpen':assert.throws(()=>owner.reserveOpen(id),{code:'foreground_active'});break;
        case'reserve':plugin.resume();await reach(reserved);lease=held()!;assert.ok(lease.agy&&!lease.agy.ready);break;
        case'revoke':store.updatePeer(id,{enabled:false});break;
        case'submit':
          reserved.resume();
          if(store.peer(id).enabled===false){
            await assert.rejects(opening,{code:'member_disabled'});assert.equal(submissions,0);
          }else{
            await reach(submitted);lease=held()!;
            assert.equal(lease.agy?.stopping?.generation,generation);
            assert.equal(submissions,1);
          }
          break;
        case'patrol':
          if(expected.phase==='uncertain'){
            t.mock.timers.enable({apis:['Date'],now:Date.now()});
            assert.equal(await patrol(),false);
            const pending=leases.wait(id);
            assert.equal(pending?.reason,'stopping');assert.equal(pending?.token,undefined);
            t.mock.timers.tick(301000);state='alive';
            assert.equal(await patrol(),false);assert.deepEqual(leases.wait(id),pending);
          }else if(expected.phase==='stopping')assert.equal(await patrol(),false);
          else if(expected.settled)assert.equal(await patrol(),true);
          else await patrol();
          break;
        case'not_started':
          assert.equal(await leases.returned(id,lease.id,{controller,outcome:'not_started'}),false);break;
        case'remote':assert.throws(()=>leases.begin(peer,store.endpoint(id)),{code:'foreground_active'});break;
        case'restart':case'reboot':
          leases=restart();state='unknown';
          assert.equal(held()?.id,lease.id);break;
        case'backendDead':state='dead';break;
        case'stopConfirmed':
          state='dead';
          if(leases===owner){submitted.resume();await reach(confirm);}
          else{

            f.closed();replayClosedAgyGenerations(store,home);
            assert.equal(store.endpoint(id),undefined);
          }
          break;
        case'publish':
          if(leases!==owner){
            await assert.rejects(leases.claimAgy(id,lease.id,controller),{code:'session_changed'});
            assert.ok(held()&&!held()?.agy?.ready);
          }else{
            confirm.resume();
            assert.equal((await opening).leaseId,lease.id);
            lease=held()!;assert.ok(lease.agy?.ready);
            assert.equal(store.endpoint(id),undefined);assert.ok(backendPast());
            window=frontend(f,lease.id);
          }
          break;
        case'wrongController':
          await assert.rejects(leases.admit({...lease,controller:{...controller,procStart:'1'}},await window!.entry(),authorize),
            {code:'window_gate_failed'});
          assert.equal(held()?.foreground,undefined);break;
        case'staleClaim':
          await assert.rejects(leases.claimAgy(id,randomUUID(),(await window!.entry()).foreground),{code:'session_changed'});
          assert.equal(held()?.foreground,undefined);break;
        case'claim':await leases.admit(lease,await window!.entry(),authorize);assert.ok(held()?.window?.entry);break;
        case'register':{
          const native=await window!.start();
          assert.equal((await leases.registration(f.input(native)))?.id,id);
          assert.equal(held()?.verifiedNative?.pid,native.pid);
          assert.equal(held()?.agy?.bindingEpoch,store.bindings.current(id)!.epoch);
          foregroundPast=f.pending(store.bindings.current(id)!.epoch);
          break;
        }
        case'staleVerdict':assert.equal(await leases.returned(id,randomUUID()),false);break;
        case'active':
          assert.equal(await patrol(),false);
          assert.equal(held()?.verifiedNative?.pid,store.endpoint(id)!.pid);break;
        case'exited':
          assert.equal(await window!.stop(),0);window=undefined;
          await until(patrol,'原窗口退出且容器清空后仍未归还租约');break;
        default:assert.fail('尚未回放的 Gemini 接管事件 '+event);
      }
      if(expected.phase==='stopping'||expected.phase==='uncertain')assert.ok(held()&&!held()?.agy?.ready);
      if(expected.phase==='registered'){
        assert.equal(store.endpoint(id)?.epoch,held()?.agy?.endpointEpoch);assert.equal(foregroundPast!(),false);
      }
    }
    const last=frames.at(-1)!.state;
    assert.equal(!!held(),!last.settled);assert.equal(f.returned(),Number(last.settled));
    assert.equal(f.records.get(scope)?.phase==='closed',last.backendClosed);
    assert.equal(backendPast(),last.backendClosed);
    assert.equal(foregroundPast?.()??false,last.foregroundClosed);
    assert.equal(store.endpoint(id)?.epoch,last.backendClosed?undefined:generation);
    assert.equal(store.bindings.current(id),undefined);
    if(leases!==owner&&!last.foregroundClosed){

      submitted.resume();confirm.resume();
      await assert.rejects(opening,{code:'session_changed'});assert.equal(submissions,1);
      assert.equal(held(),undefined);assert.equal(f.returned(),1);
    }
  }finally{
    plugin.resume();reserved.resume();submitted.resume();confirm.resume();
    await opening.catch(()=>{});
    await window?.stop().catch(()=>{});
  }
}

interface StopState {
  phase:string;numbered:boolean;history:boolean;record:string;fileClosed:boolean;displaced:boolean;
  occupied:boolean;fenced:boolean;draining:boolean;sent:boolean;
}

for(const [name,frames] of modelTraces<StopState>('takeoverAgyStop')){
  test('Gemini 接管停止的写前记录、只读取证与跨代结算 '+name,async t=>{
    const f=setup(t),{store,peer,id,home,scope,generation,sessionId,records}=f;
    const saved=records.get(scope)!,endpoint=store.endpoint(id)!,past=f.pending(generation);
    const route={...scope,generation,sessionId,process:saved.process};
    const stream=new AgyHolderStream(generation),first=stream.attach({generation,lease:0})!;
    const command={holder:{pid:60102,startedAt:'2'},id:1,lease:first.lease};
    const permit=stream.query(first,command.id);
    assert.ok(permit.state==='not_received');
    let observer:AgyHolderLease|undefined;
    const successor={...saved,generation:randomUUID(),process:{pid:process.pid+1,startedAt:'3'}};
    let event='',previous:'alive'|'unknown'|'dead'='alive';
    const observe=()=>{

      if(event==='successor'){records.set(successor);return 'dead' as const;}
      if(event==='changedDuringProbe')records.set({...saved,phase:'held'});
      return previous;
    };
    const probe:typeof probeProcesses=async rows=>{
      assert.deepEqual(rows,[{pid:saved.process!.pid,procStart:saved.process!.startedAt,generationFormat:undefined}]);
      return [observe()];
    };
    const restart=()=>{
      const leases=new Takeovers(store,probe,undefined,undefined,undefined,undefined,home);
      leases.agyState=async requested=>{
        assert.deepEqual(requested,scope);
        assert.equal(records.get(scope)?.generation,generation);
        return observe();
      };
      leases.agyStopNotReceived=async requested=>{
        assert.deepEqual(requested.command,command);
        return event==='notReceived'&&!!observer&&stream.query(observer,command.id).state==='not_received';
      };
      return leases;
    };
    const owner=restart(),release=owner.reserveOpen(id);
    let leases=owner,lease=owner.begin(peer,endpoint,undefined,undefined,undefined,undefined,
      {configHome:home,gated:true,sourceGeneration:generation},true);
    const patrol=()=>leases.returned(id,lease.id);
    for(const frame of frames){
      event=frame.event;
      const {state}=frame,done=state.phase==='done';
      switch(event){
        case'init':case'cancel':assert.equal(await patrol(),false);break;
        case'send':assert.equal(owner.agyOpenCurrent(id,lease,generation),state.sent);break;
        case'accepted':

          assert.equal(stream.begin(permit,{kind:'request'}),state.occupied);
          break;
        case'fence':observer=stream.attach(first,'evidence');assert.ok(observer);break;
        case'transferAck':
          assert.equal(stream.complete(command.id,{}),state.draining);
          assert.equal(await patrol(),done);break;
        case'released':
          assert.ok(stream.complete(command.id,{}));
          assert.ok(stream.acknowledge(first,stream.state.issued));
          assert.equal(stream.query(first,command.id).state,'released');
          assert.equal(await patrol(),false);break;
        case'guardFailed':case'error':owner.cancelUnpublishedAgy(lease);release();break;
        case'submit':case'direct':
          if(state.displaced){
            assert.throws(()=>owner.stoppingAgy(lease,route),{code:'session_changed'});
            assert.throws(()=>owner.readyAgy(owner.get(id)!),{code:'session_changed'});
          }else lease=owner.stoppingAgy(lease,{...route,command:event==='submit'?command:undefined});
          break;
        case'restart':leases=restart();break;
        case'lateSend':assert.throws(()=>owner.stoppingAgy(lease,route),{code:'session_changed'});break;
        case'missing':renameSync(path.join(home,'run','agy-members'),path.join(home,'run','旧存根'));break;
        case'inconsistent':records.set({...saved,process:{...saved.process!,startedAt:'不一致'}});break;
        case'same':records.set(saved);assert.equal(owner.agyOpenCurrent(id,lease,generation),false);break;
        case'successor':
          if(leases===owner)records.set(successor);
          store.deactivate(id,generation);
          store.saveEndpoint({...endpoint,epoch:successor.generation,runtimeId:successor.generation,
            pid:successor.process.pid,procStart:successor.process.startedAt});
          assert.equal(await patrol(),false);
          if(leases===owner)release();
          break;
        case'changedDuringProbe':
          previous='dead';assert.equal(await patrol(),false);
          assert.equal(records.get(scope)?.phase,'held');
          records.set(saved);break;
        case'commitFailed':{
          previous='dead';
          const fault=t.mock.method(store.rooms,'recordClosedGeneration',()=>{throw Error('结算失败');});
          await assert.rejects(patrol(),/结算失败/);fault.mock.restore();
          assert.equal(leases.wait(id)?.reason,'settleFailed');
          break;
        }
        case'alive':case'unknown':case'dead':previous=event;assert.equal(await patrol(),done);break;
        case'patrol':case'notReceived':case'wrongNumber':case'wrongHolder':case'priorLease':
        case'unverified':case'otherSession':
          assert.equal(await patrol(),done);break;
        default:assert.fail('尚未回放的停止事件 '+event);
      }
      const held=leases.get(id);
      assert.equal(!!observer,state.fenced,event);
      assert.equal(!!held,!done,event);
      assert.equal(!!held?.agy?.stopping,state.phase==='stopping',event);
      if(held){
        assert.deepEqual(held.agy?.stopping?.command,state.numbered?command:undefined,event);
        assert.equal(!!held.agy?.displaced,state.displaced,event);
      }
      assert.equal(f.returned(),Number(done),event);
      assert.equal(past(),state.history,event);
      const file=records.get(scope);
      assert.equal(file?.phase==='closed',state.fileClosed,event);
      if(state.record==='missing')assert.equal(file,undefined);
      if(state.record==='successor')assert.deepEqual(file,successor);
      assert.equal(store.endpoint(id)?.epoch,state.displaced?successor.generation:state.history?undefined:generation,event);
    }
  });
}


function imported(f:Fixture,gated:boolean){
  const {home,id,scope,sessionId,store}=f;
  const controller={pid:62001,procStart:'201'},native={pid:62002,procStart:'202'};
  const lease:Takeover={id:randomUUID(),peerId:id,pairId:scope.roomId,cooperationKind:'room',membershipId:scope.membershipId,
    kind:'child',sessionId,startedAt:Date.now(),controller,agy:{configHome:home,ready:true,gated:gated?true:undefined}};
  f.closed();replayClosedAgyGenerations(store,home);
  store.setSetting('takeover:'+id,lease);
  let owner:'alive'|'dead'|'unknown'='alive',client:'dead'|'unknown'='unknown';
  const probe:typeof probeProcesses=async rows=>rows.map(row=>row.pid===controller.pid?owner:row.pid===native.pid?client:'dead');
  const restart=()=>new Takeovers(store,probe,undefined,undefined,undefined,async()=>[
    {pid:native.pid,startedAt:native.procStart,name:'agy',parentPid:controller.pid},
    {pid:controller.pid,startedAt:controller.procStart,name:'启动器',parentPid:1},
  ],home);
  return{lease,native,restart,control:(state:typeof owner)=>{owner=state;},exit:()=>{client=owner='dead';}};
}

async function legacy(f:Fixture,frames:Frames){
  const {home,id,store}=f,last=frames.at(-1)!.state,gated=last.origin==='oldGated';
  const {lease,native,restart,control,exit}=imported(f,gated);
  const job={name:'Global\\nxbridge-job-'+randomUUID().replaceAll('-',''),holder:{pid:62003,startedAt:'203'}};
  const file=containerCompletionFile(home,lease.id);
  let leases=restart(),binding:string|undefined,past:(()=>boolean)|undefined;
  const held=()=>leases.get(id),check=()=>leases.returned(id,lease.id);
  for(const {event,state} of frames){
    switch(event){
      case'init':case'importOldJob':case'importLegacyAgy':break;
      case'backendDead':assert.equal(store.endpoint(id),undefined);assert.equal(await check(),false);break;
      case'ended':assert.equal(await leases.returned(id,lease.id,'ended'),false);break;
      case'claim':leases.claim(id,lease.id,{pid:62004,procStart:'204'},job);break;
      case'register':{
        const input=f.input(native);
        if(gated){

          const old=held()!;
          store.adopt(id,input);
          store.setSetting('takeover:'+id,{...old,foreground:native,agy:{...old.agy!,
            endpointEpoch:input.endpoint.epoch,bindingEpoch:store.bindings.current(id)!.epoch}});
        }else assert.equal((await leases.registration(input))?.id,id);
        binding=store.bindings.current(id)!.epoch;
        past=f.pending(binding);
        assert.equal(held()?.agy?.bindingEpoch,binding);break;
      }
      case'opaque':{
        const old=held()!;
        store.setSetting('takeover:'+id,{...old,agy:{...old.agy!,job:undefined}});
        leases=restart();break;
      }
      case'unknown':control('unknown');assert.equal(await check(),false);break;
      case'not_started':control('dead');assert.equal(await leases.returned(id,lease.id,'not_started'),false);break;
      case'patrol':assert.equal(await check(),false);break;
      case'restart':case'reboot':
        control('dead');leases=restart();
        assert.equal(await check(),false);assert.equal(held()?.window?.scope,undefined);break;
      case'revoke':store.updatePeer(id,{enabled:false});break;
      case'exited':{
        exit();assert.equal(await check(),false,'只有 PID 退出不能代替原 Job 的回执');
        if(process.platform!=='win32')break;
        await prepareProcessRegistry(home);
        const receipt={version:2,activeProcesses:0,job:job.name,holderPid:job.holder.pid,holderStartedAt:job.holder.startedAt};
        try{
          atomicJson(file,{...receipt,holderStartedAt:'204'});
          assert.equal(await check(),false,'同名 Job 的其他持有者不得结清');
          atomicJson(file,receipt);leases=restart();
          assert.equal(await check(),state.settled);
          assert.equal(existsSync(file),!state.settled);
        }finally{if(existsSync(file))unlinkSync(file);}
        break;
      }
      default:assert.fail('尚未回放的 Gemini 升级事件 '+event);
    }
    if(binding){
      assert.equal(past!(),state.foregroundClosed,event);
      assert.equal(store.bindings.current(id)?.epoch,state.foregroundClosed?undefined:binding,event);
      assert.equal(store.endpoint(id)?.pid,state.foregroundClosed?undefined:native.pid,event);
      assert.equal(held()?.id,state.settled?undefined:lease.id,event);
    }
  }
  assert.equal(await check(),last.settled);
  assert.equal(f.returned(),Number(last.settled));
}

for(const [name,frames] of modelTraces<LeaseState>('takeoverLease')){
  const last=frames.at(-1)!.state;
  if(last.mode!=='agy')continue;
  const needsJob=last.origin==='oldGated'&&!last.opaque;
  test('Gemini 临时接管的发布、重启与归还 '+name,{skip:needsJob&&process.platform!=='win32'},async t=>{
    const f=setup(t);
    if(last.origin==='current')await current(t,f,frames);
    else await legacy(f,frames);
  });
}

for(const gated of [true,false])test('旧版 Gemini 未登记入口时控制器退出，'+(gated?'有门可归还':'无门仍须等待'),async t=>{
  const f=setup(t),{lease,control,restart}=imported(f,gated);
  control('unknown');
  assert.equal(await restart().returned(f.id,lease.id,'not_started'),false);
  control('dead');
  const leases=restart();
  assert.equal(await leases.returned(f.id,lease.id),gated);
  assert.equal(leases.get(f.id)?.id,gated?undefined:lease.id);
  assert.equal(f.returned(),Number(gated));
});
