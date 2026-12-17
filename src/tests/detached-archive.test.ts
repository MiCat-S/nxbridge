import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import path from 'node:path';
import test from 'node:test';
import {Broker,type Adapters} from '../broker/coordinator.js';
import {archiveDetached,detachedArchive,hasDetachedConflict,relinquishDetached} from '../broker/recovery/detached-archive.js';
import {Takeovers,type Takeover} from '../broker/recovery/takeover.js';
import {AgyForegroundBindings} from '../broker/rooms/agy-foreground.js';
import {DEFAULT_CONFIG} from '../config/defaults.js';
import {newTakeoverWindow,prepareWindowScope} from '../hosts/takeover-window.js';
import type {verifiedWindowProcess} from '../hosts/window-identity.js';
import {generationFormat,type probeProcesses} from '../process/process.js';
import {processRetirementsKey} from '../storage/process-retirements.js';
import {Store} from '../storage/store.js';
import {fixture,lifecycle} from './support/broker-fixture.js';
import {FakeAdapter} from './support/fake-adapter.js';
import {modelTraces} from './support/model-traces.js';
import {registration} from './support/registration.js';
import {temporaryDirectory} from './support/temporary.js';

const entry={pid:54101,procStart:'旧入口',generationFormat},outside={pid:54102,procStart:'外窗',generationFormat};
const original={pid:54103,procStart:'自有后台',generationFormat};
const verify:typeof verifiedWindowProcess=async(_lease,_host,row)=>row;
const route=(home:string)=>({...original,mode:'app-server' as const,address:'ws://127.0.0.1:54103',
  configHome:home,epoch:randomUUID(),runtimeId:randomUUID()});


for(const [name,frames] of modelTraces<{phase:string}>('detachedWindow')){
  const acquired=frames.findIndex(({state})=>['joined','switched'].includes(state.phase));
  if(acquired<0)continue;
  test('离房旧租约在新资格下的退役和窗口登记 '+name,async t=>{
    await prepareWindowScope();
    const tmp=temporaryDirectory(),home=tmp.directory,file=path.join(home,'归档.db');
    const config={...DEFAULT_CONFIG,implicit:'never' as const,claudeHome:home,codexHome:home,
      codexBinary:process.execPath,claudeBinary:process.execPath};
    const sender=registration('claude','发起者'),sessionId=randomUUID(),endpoint=route(home);
    let store=new Store(file),controllerDead=false,foreignDead=false;
    const probe:typeof probeProcesses=async rows=>rows.map(p=>p.pid===entry.pid?controllerDead?'dead':'unknown':
      p.pid===outside.pid?foreignDead?'dead':'alive':'alive');
    const adapters:FakeAdapter[]=[];
    const start=()=>{
      const codex=new FakeAdapter();adapters.push(codex);
      const broker=new Broker(store,config,{codex,claude:new FakeAdapter()} as unknown as Adapters,home);
      const {takeovers}=broker as unknown as {takeovers:Takeovers};
      const mock=takeovers as unknown as {probe:typeof probeProcesses;verify:typeof verifiedWindowProcess};
      t.mock.method(mock,'probe',probe);t.mock.method(mock,'verify',verify);
      return{broker,takeovers};
    };
    let {broker,takeovers}=start();
    t.after(async()=>{await broker.stop();store.close();await tmp.cleanup();});
    const c=store.register(sender),{id}=store.register(registration('codex',sessionId,{endpoint}));
    const peer=store.updatePeer(id,{owner:'nxbridge'}),pair=store.pair(c.id,id);
    const lease=takeovers.begin(peer,store.endpoint(id));
    store.setSetting('takeover:'+id,{...lease,foreground:entry,
      window:{...newTakeoverWindow('legacy'),entry,mode:'direct'},wait:{reason:'missing',since:0,token:randomUUID()}});
    store.unpair(pair.id);
    const life=()=>lifecycle(broker);
    store.setSetting(processRetirementsKey,{[id]:{attempts:2,nextAt:0}});
    const record=()=>detachedArchive(store,id,lease.id);
    const acquire=(event:string)=>store.transaction(()=>{
      archiveDetached(store,takeovers.get(id)!,home);
      store.deleteSetting('takeover:'+id);
      if(event==='switch')store.updatePeer(id,{sessionId:randomUUID()});
      else if(event==='restorePair')store.restorePair(pair.id);
      else store.pair(c.id,id);
    });
    const report=()=>takeovers.remoteWindow(sessionId,endpoint.address,outside,endpoint.runtimeId);
    for(const [index,{event,state}] of frames.slice(acquired).entries()){
      const where=name+' / '+index+' / '+event;
      if(!index)acquire(event);
      else switch(event){
        case'switch':store.updatePeer(id,{sessionId:randomUUID()});break;
        case'registered':await report();break;
        case'foreignExit':foreignDead=true;await life().returnTakeover(id,lease.id);break;
        case'relinquish':
          store.transaction(()=>relinquishDetached(store,store.peer(id)));
          if(store.peer(id).sessionId===sessionId)await report();
          break;
        case'restart':
          await broker.stop();store.close();store=new Store(file);({broker,takeovers}=start());
          await life().reconcileRetirementsAtStartup();break;
        case'stop':await life().releaseOwned([id]);break;
        case'exit':
          controllerDead=foreignDead=true;
          assert.equal(await life().returnTakeover(id,lease.id),true,where);
          life().scheduleDueRetirements();await life().waitForRelease(id);break;
        case'resumePermit':case'claimHandoff':case'restoreBaseline':case'transfer':case'closeHistory':break;
        default:assert.fail('未回放的归档事件 '+where);
      }
      const held=state.phase!=='exited';
      assert.equal(!!record(),held,where);
      assert.equal(life().retirementHeld(id),held,where);
      assert.equal(life().retirements()[id]?.attempts,held?2:undefined,where);
      assert.equal(life().deliveryActivationHold(id),state.phase==='conflict'?'takeover_unverified':undefined,where);
      assert.equal(hasDetachedConflict(store,id,sessionId,home),['conflict','oldConflict'].includes(state.phase),where);
      assert.equal(store.setting('takeoverResumed:'+id),undefined,where);
      assert.equal(store.setting('agyForegroundResume:'+id),undefined,where);
      assert.equal(store.setting('takeoverPermission:'+id),undefined,where);
      assert.doesNotMatch(JSON.stringify(record()??{}),/"(detached|token|request|wait|permissionBaseline|assertedAt)"/,where);
      assert.ok(adapters.every(adapter=>!adapter.runtimeReleased&&!adapter.released.length&&!adapter.created.length),where);
    }
    assert.equal(store.events().filter(row=>row.type==='takeover.archive_exited').length,1);
    assert.ok(!store.events().some(row=>row.type==='takeover.returned'||row.type==='takeover.resumed'));
  });
}

test('旧控制器回执只清理原租约，另一份未退出租约和现任接管都保留',async t=>{
  await prepareWindowScope();
  const {broker,store,x,c}=fixture(t),life=lifecycle(broker),{takeovers}=broker as unknown as {takeovers:Takeovers};
  const pair=store.pair(c.id,x.id),peer=store.updatePeer(x.id,{owner:'nxbridge'});
  const controller={pid:54104,procStart:'控制器',generationFormat};
  const first=takeovers.begin(peer,store.endpoint(x.id),undefined,controller,undefined,undefined,undefined,true);
  store.unpair(pair.id);
  const second:Takeover={...first,id:randomUUID(),window:{...newTakeoverWindow('legacy'),entry,mode:'direct'}};
  store.transaction(()=>{
    archiveDetached(store,first,broker.home);archiveDetached(store,second,broker.home);
    store.deleteSetting('takeover:'+x.id);store.restorePair(pair.id);
  });
  const current=takeovers.begin(peer,store.endpoint(x.id));
  const probe:typeof probeProcesses=async rows=>rows.map(row=>row.pid===controller.pid?'alive':'unknown');
  t.mock.method(takeovers as unknown as {probe:typeof probeProcesses},'probe',probe);
  assert.equal(await life.returnTakeover(x.id,first.id,'not_started'),false);
  assert.equal(await life.returnTakeover(x.id,first.id,{outcome:'not_started',controller:{...controller,procStart:'错误'}}),false);
  assert.equal(await life.returnTakeover(x.id,first.id,{outcome:'not_started',controller}),true);
  assert.equal(detachedArchive(store,x.id,first.id),undefined);
  assert.equal(detachedArchive(store,x.id,second.id)?.id,second.id);
  assert.equal(takeovers.get(x.id)?.id,current.id);
  assert.equal(life.retirementHeld(x.id),true);
});

test('归档后才排队的退役预约不能随成员再次切换会话',async t=>{
  await prepareWindowScope();
  const {store,broker,c,x,codex}=fixture(t),life=lifecycle(broker),id=x.id;
  const {takeovers}=broker as unknown as {takeovers:Takeovers};
  const peer=store.updatePeer(id,{owner:'nxbridge'}),pair=store.pair(c.id,id),sessionId=randomUUID();
  const lease=takeovers.begin(peer,store.endpoint(id));
  store.unpair(pair.id);
  store.transaction(()=>{
    archiveDetached(store,{...lease,window:{...newTakeoverWindow('legacy'),entry,mode:'direct'}},broker.home);
    store.deleteSetting('takeover:'+id);store.updatePeer(id,{sessionId});
  });
  assert.deepEqual(life.queueRetirements([id]),[id]);
  assert.equal(life.retirements()[id]?.takeoverSessionId,sessionId);
  store.updatePeer(id,{sessionId:randomUUID()});
  const dead:typeof probeProcesses=async rows=>rows.map(()=>'dead');
  t.mock.method(takeovers as unknown as {probe:typeof probeProcesses},'probe',dead);
  assert.equal(await life.returnTakeover(id,lease.id),true);
  life.scheduleDueRetirements();await life.waitForRelease(id);
  assert.equal(life.retirements()[id],undefined);
  assert.ok(!codex.runtimeReleased&&!codex.released.length);
});

test('切换后的 Gemini 旧会话登记只约束原目录，不另建成员，转交另一目录也不解除它',async t=>{
  const {store,broker,c}=fixture(t,{agyRooms:true,agyBinary:process.execPath}),home=broker.home;
  const takeovers=new Takeovers(store,undefined,undefined,verify,undefined,undefined,home);
  const bindings=new AgyForegroundBindings(store,broker.config,home,takeovers,()=>undefined,async()=>{});
  const configHome=path.join(home,'旧目录'),nextHome=path.join(home,'新目录'),sessionId=randomUUID(),epoch=randomUUID();
  const peer=store.updatePeer(store.placeholder('agy',home).id,{sessionId,state:'offline'});
  const room=store.rooms.create([c.id,peer.id]);
  const lease=takeovers.begin(peer,undefined,undefined,undefined,undefined,undefined,{configHome,ready:true});
  store.rooms.leave(room.id,peer.id);
  store.transaction(()=>{
    archiveDetached(store,lease,configHome);
    store.deleteSetting('takeover:'+peer.id);store.updatePeer(peer.id,{sessionId:randomUUID()});
  });
  const input=registration('agy',sessionId,{cwd:home,contextStart:true,contextReason:'reset',
    endpoint:{...outside,mode:'agy-foreground',address:'agy:'+epoch,epoch,runtimeId:epoch,configHome}});
  await assert.rejects(bindings.register(input),{code:'foreground_active'});
  assert.equal(store.find('agy',sessionId),undefined);
  assert.equal(takeovers.get(peer.id),undefined);
  assert.equal(hasDetachedConflict(store,peer.id,sessionId,configHome),true);
  assert.equal(hasDetachedConflict(store,peer.id,sessionId,nextHome),false);
  store.transaction(()=>relinquishDetached(store,store.updatePeer(peer.id,{sessionId}),nextHome));
  assert.equal(takeovers.get(peer.id),undefined);
  assert.equal(hasDetachedConflict(store,peer.id,sessionId,configHome),true);
});

test('外窗异步取证跨过重入，同代重报阻止旧读数放行，自有后继和其他目录不产生冲突',async t=>{
  await prepareWindowScope();
  const {store,broker,c,x}=fixture(t),home=broker.home,id=x.id,ep=route(home);
  const previous=store.endpoint(id)!;
  store.saveEndpoint({...previous,...ep,epoch:previous.epoch});
  const pair=store.pair(c.id,id),peer=store.updatePeer(id,{owner:'nxbridge'});
  let entered=false,stale=false;
  const check:typeof verifiedWindowProcess=async(_lease,_host,row)=>{
    if(!entered){
      entered=true;
      store.transaction(()=>{
        archiveDetached(store,leases.get(id)!,home);
        store.deleteSetting('takeover:'+id);store.restorePair(pair.id);
      });
    }
    return row;
  };
  const probe:typeof probeProcesses=async rows=>{
    if(stale){stale=false;await register();}
    return rows.map(p=>p.pid===outside.pid?'dead':'unknown');
  };
  const leases=new Takeovers(store,probe,undefined,check,undefined,undefined,home);
  const lease=leases.begin(peer,store.endpoint(id));
  store.unpair(pair.id);
  const register=()=>leases.remoteWindow(peer.sessionId!,ep.address,outside,ep.runtimeId);
  await register();
  assert.ok(entered&&leases.get(id)?.archivedConflict);
  stale=true;assert.equal(await leases.inspectArchive(id,lease.id),false);
  assert.ok(leases.get(id)?.archivedConflict);
  assert.equal(await leases.inspectArchive(id,lease.id),false);
  assert.equal(leases.get(id),undefined);
  await leases.remoteWindow(peer.sessionId!,ep.address,original,ep.runtimeId);
  await leases.remoteWindow(peer.sessionId!,ep.address,outside,randomUUID());
  await leases.remoteWindow(randomUUID(),ep.address,outside,ep.runtimeId);
  await leases.registration(registration('codex',peer.sessionId!,{endpoint:{...ep,...outside,mode:'embedded',configHome:path.join(home,'别处')}}),{});
  assert.equal(leases.get(id),undefined);
  store.transaction(()=>relinquishDetached(store,peer));
  await register();
  assert.equal(leases.get(id),undefined);
  assert.ok(detachedArchive(store,id,lease.id)?.relinquished);
});
