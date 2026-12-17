import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import {Broker,type Adapters} from '../broker/coordinator.js';
import {Takeovers} from '../broker/recovery/takeover.js';
import {returnRemoteCustody} from '../broker/recovery/takeover-custody.js';
import {DEFAULT_CONFIG} from '../config/defaults.js';
import {formatGlobalStatus} from '../integration/mcp/presentation.js';
import {saveNativeOwnership} from '../process/owned-native.js';
import {BridgeError} from '../shared/errors.js';
import {processRetirementsKey} from '../storage/process-retirements.js';
import {Store} from '../storage/store.js';
import {fixture,lifecycle} from './support/broker-fixture.js';
import {FakeAdapter} from './support/fake-adapter.js';
import {modelTraces} from './support/model-traces.js';
import {registration} from './support/registration.js';
import {historicalMembership} from './support/takeover-membership.js';
import {temporaryDirectory} from './support/temporary.js';

interface Patrol {
  scope:string;enabled:boolean;paused:boolean;condition:string;age:number;asserted:boolean;attempts:number;reservation:string;
}
const oldWait={attempts:3,nextAt:Number.MAX_SAFE_INTEGER,code:'foreground_active',error:'接管窗口仍存活，未回收后台。'};

for(const [name,frames] of modelTraces<Patrol>('takeoverPatrol')){
  if(!frames.some(frame=>frame.state.reservation==='pending'))continue;
  test('接管巡检逐帧核验退役预约 '+name,async t=>{
    t.mock.timers.enable({apis:['Date'],now:Date.now()});
    const tmp=temporaryDirectory(),home=tmp.directory,file=path.join(home,'retirement.db');
    const config={...DEFAULT_CONFIG,implicit:'never' as const,codexHome:home,claudeHome:home,
      codexBinary:process.execPath,claudeBinary:process.execPath};
    let store=new Store(file),attempts=0,completed=0,confirm=false;
    const start=()=>{
      const codex=new FakeAdapter();
      t.mock.method(codex,'releaseRuntime',async()=>{
        if(confirm){completed++;return;}
        attempts++;throw new BridgeError('runtime_release_pending','原代次尚未退出。');
      });
      return new Broker(store,config,{codex,claude:new FakeAdapter()} as unknown as Adapters,home);
    };
    let broker=start();
    t.after(async()=>{await broker.stop();store.close();await tmp.cleanup();});
    const manager=()=>lifecycle(broker),controller={pid:31001,procStart:'原启动器'};
    let controllerDead=false;
    const leases=()=>new Takeovers(store,async rows=>rows.map(row=>
      controllerDead&&row.pid===controller.pid&&row.procStart===controller.procStart?'dead':'unknown'),undefined,undefined,()=>false,undefined,home);
    const c=store.register(registration('claude','c')),x=store.register(registration('codex','x')),id=x.id;
    const peer=store.updatePeer(id,{owner:'nxbridge',state:'ready'}),pair=store.pair(c.id,id);
    const lease=leases().begin(peer,store.endpoint(id),undefined,controller,undefined,undefined,undefined,true);
    const pending=()=>manager().retirements()[id];
    const sweep=async()=>{manager().scheduleDueRetirements();await manager().waitForRelease(id);};
    let waitingSince:number|undefined,assertedAt:number|undefined;
    for(const {event,state} of frames){
      switch(event){
        case'init':break;
        case'detached':store.unpair(pair.id);break;
        case'retire':await manager().releaseOwned(manager().queueRetirements([id]));break;
        case'legacyWait':
          if(!pending()){

            attempts=2;store.setSetting(processRetirementsKey,{[id]:oldWait});
          }
          break;
        case'paused':store.updatePeer(id,{state:'paused',pauseReason:'interrupted'});break;
        case'resumed':store.updatePeer(id,{state:'ready'});break;
        case'disabled':case'enabled':store.updatePeer(id,{enabled:event==='enabled'});break;
        case'unknown':assert.equal(await leases().returned(id,lease.id),false);break;
        case'defer':case'settleFailed':leases().noteWaiting(leases().get(id)!,'settleFailed');break;
        case'almost':t.mock.timers.tick(299999);break;
        case'tick':t.mock.timers.tick(waitingSince===undefined?1:waitingSince+300_000-Date.now());break;
        case'hour':t.mock.timers.tick(3600000);break;
        case'asserted':{
          assert.equal(await leases().returned(id,lease.id),false);
          const token=leases().wait(id)?.token;assert.ok(token);
          assertedAt=Date.now();
          await leases().confirmClosed(id,token,()=>{});break;
        }
        case'settled':controllerDead=true;assert.equal(await leases().returned(id,lease.id),true);break;
        case'rejoined':
          historicalMembership(store,id,()=>store.pair(c.id,id));
          manager().cancelRetirements([id]);break;
        case'restart':
          await broker.stop();store.close();store=new Store(file);broker=start();
          await manager().reconcileRetirementsAtStartup();break;
        case'failure':case'retired':
          confirm=event==='retired';
          t.mock.timers.tick(120001);break;
        default:assert.fail('未回放的退役事件 '+event);
      }

      if(event==='failure'||event==='retired'||manager().retirementHeld(id)||store.cooperationFor(id)||!state.enabled)await sweep();
      const active=store.cooperationFor(id),member=store.peer(id),record=pending(),where=name+' / '+event;
      assert.equal(active?.id===pair.id?'current':active?'rejoined':'detached',state.scope,where);
      assert.equal(member.enabled!==false,state.enabled,where);
      assert.equal(member.state==='paused',state.paused,where);
      const patrol=leases(),current=patrol.get(id),held=state.condition!=='settled';
      if(state.age===0)waitingSince??=Date.now();
      assert.equal(manager().retirementHeld(id),held,where);
      assert.equal(current?.id,held?lease.id:undefined,where);
      assert.equal(current?.assertedAt,state.asserted?assertedAt:undefined,where);
      const wait=patrol.wait(id);
      assert.equal(wait?.since,state.age<0?undefined:waitingSince,where);
      if(state.asserted){

        assert.equal(wait?.reason,'asserted',where);
        assert.equal(wait?.token,undefined,where);
        assert.deepEqual(patrol.wait(id,'member'),state.scope==='current'?wait:undefined,where);
        const text=formatGlobalStatus(broker.status());
        assert.equal(text.split('已收到你的关窗确认').length,active?2:1,where);
        if(!active)assert.throws(()=>store.pair(c.id,id),{code:'foreground_active',message:/还没确认关闭.*不能重新加入.*自动放开.*新的 Codex 成员/},where);
        assert.doesNotMatch(text,/confirm-closed/,where);
      }
      assert.equal(attempts,state.attempts,where);
      if(record)assert.equal(record.attempts,state.attempts,where);
      assert.equal(completed,state.reservation==='done'?1:0,where);
      assert.equal(record?'pending':completed?'done':active&&active.id!==pair.id?'cancelled':'none',state.reservation,where);
    }
    const last=frames.at(-1)!.state;
    const returns=store.events().filter(row=>row.type==='takeover.returned').map(row=>row.data);
    assert.deepEqual(returns,last.condition==='settled'?[{peerId:id,leaseId:lease.id,backend:'unknown'}]:[]);
    assert.equal(store.setting('takeoverAsserted:'+id),undefined);
    if(last.reservation==='pending'&&last.condition==='settled'&&last.enabled&&last.attempts<3){
      confirm=true;await sweep();assert.equal(completed,1);assert.equal(pending(),undefined);
    }
  });
}

for(const legacy of [false,true])test('原接管允许同会话登记，阻止重新配对和恢复 '+(legacy?'旧库':'房间库'),t=>{
  const {store,c,x}=fixture(t,{},undefined,legacy);
  const member=store.updatePeer(x.id,{owner:'nxbridge'}),pair=store.pair(c.id,x.id),leases=new Takeovers(store);
  const lease=leases.begin(member,store.endpoint(x.id));
  assert.equal(store.adopt(x.id,registration('codex',x.sessionId!)).id,x.id);
  assert.throws(()=>store.adopt(x.id,registration('codex','另一会话')),{code:'foreground_active'});
  store.unpair(pair.id);
  assert.throws(()=>store.restorePair(pair.id),{code:'foreground_active'});
  assert.equal(store.candidateWindows('codex',x.cwd).some(p=>p.id===x.id),false);
  store.updatePeer(x.id,{sessionId:'旧版本已经切换的会话'});
  assert.throws(()=>store.pair(c.id,x.id),{code:'foreground_active'});
  assert.equal(leases.get(x.id)?.id,lease.id);
  const other=store.register(registration('codex','独立成员'));
  assert.equal(store.pair(c.id,other.id).codex,other.id);
});

test('原成员接管期间仍可原位升级房间，离房后不能借旧租约重新加入',t=>{
  const {store,c,x}=fixture(t),pair=store.pair(c.id,x.id);
  const lease=new Takeovers(store).begin(store.updatePeer(x.id,{owner:'nxbridge'}),store.endpoint(x.id));
  const next=store.register(registration('agy','第三位'));
  store.rooms.promotePair(pair.id,next.id,store.rooms.room(pair.id)!.revision);
  assert.equal(store.cooperationFor(x.id)?.membershipId,lease.membershipId);
  store.rooms.leave(pair.id,x.id);
  assert.throws(()=>store.rooms.join(pair.id,x.id),{code:'foreground_active'});
  assert.throws(()=>store.rooms.create([x.id]),{code:'foreground_active'});
  assert.equal(store.cooperationFor(x.id),undefined);
});

test('临时接续的成员离开时只预约原后台，归属确实交还才回收',async t=>{
  const {broker,store,c,x,codex}=fixture(t),life=lifecycle(broker),id=x.id,pair=store.pair(c.id,id);
  const endpoint=store.endpoint(id)!,lease={...new Takeovers(store).begin(x,endpoint),adopted:{endpoint}};
  store.setSetting('takeover:'+id,lease);store.unpair(pair.id);
  assert.deepEqual(life.queueRetirements([c.id,id]),[]);
  store.setSetting('managedAdopted:'+id,{leaseId:lease.id,sessionId:x.sessionId,at:lease.startedAt});
  const queued=life.queueRetirements([c.id,id]);assert.deepEqual(queued,[id]);
  await life.releaseOwned(queued);assert.equal(life.retirements()[id]?.attempts,0);
  assert.equal(codex.runtimeReleased,false);
  store.transaction(()=>{
    returnRemoteCustody(store,lease,store.peer(id));
    store.setSetting('takeover:'+id,null);
  });
  assert.equal(store.peer(id).owner,'nxbridge');
  life.scheduleDueRetirements();await life.waitForRelease(id);
  assert.equal(codex.runtimeReleased,true);assert.equal(life.retirements()[id],undefined);
});

test('接管中的 Claude 退役不抢占原生停止权，显式请求也保留原额度',async t=>{
  const {broker,store,c,x,claude}=fixture(t),life=lifecycle(broker),id=c.id,source=store.bindings.current(id)!;
  const member=store.updatePeer(id,{owner:'nxbridge'}),pair=store.pair(id,x.id);
  saveNativeOwnership({version:1,id:pair.id,home:broker.home,peerId:id,configHome:broker.home,phase:'bound',
    sessionId:member.sessionId!,createdAt:Date.now(),handle:'2f173bb0',native:{pid:source.pid,startedAt:source.procStart}});
  new Takeovers(store).begin(member,store.endpoint(id));
  store.setSetting(processRetirementsKey,{[id]:{attempts:2,nextAt:0}});
  await broker.dispatch('unpair',{pair_id:pair.id});await life.waitForRelease(id);
  const queued=life.retirements()[id];assert.equal(queued?.attempts,2);assert.equal(queued?.claudeNative,undefined);
  const result=await broker.dispatch('runtime.retire',{peer_id:id}) as {released:boolean};
  assert.equal(result.released,false);
  assert.deepEqual(life.retirements()[id],queued);
  assert.equal(claude.released.length,0);assert.equal(life.isRetiring(id),false);
});

for(const failure of [true,false])test('宿主回执抵达前恢复原租约，保留退役与额度 '+(failure?'失败':'成功'),async t=>{
  const {broker,store,c,x,codex}=fixture(t),life=lifecycle(broker),id=x.id;
  const member=store.updatePeer(id,{owner:'nxbridge'}),pair=store.pair(c.id,id);
  const lease=new Takeovers(store).begin(member,store.endpoint(id));
  store.unpair(pair.id);const ids=life.queueRetirements([id]),queued=life.retirements()[id];
  store.setSetting('takeover:'+id,null);
  const release=t.mock.method(codex,'releaseRuntime',async()=>{
    store.setSetting('takeover:'+id,lease);
    if(failure)throw Error('旧回收失败');
  });
  await life.releaseOwned(ids);
  assert.equal(release.mock.callCount(),1);assert.deepEqual(life.retirements()[id],queued);
  assert.equal(store.events().some(event=>event.type==='release.failed'),false);
});

test('用户声明后只冻结原会话的预约，换会话时不提交旧停止',async t=>{
  const {broker,store,c,x,codex}=fixture(t),life=lifecycle(broker),id=x.id;
  const member=store.updatePeer(id,{owner:'nxbridge'}),pair=store.pair(c.id,id);
  store.unpair(pair.id);
  store.setSetting('takeoverAsserted:'+id,{id:'旧租约',sessionId:member.sessionId,at:Date.now()});
  await life.releaseOwned(life.queueRetirements([id]));
  assert.ok(life.retirements()[id]);assert.equal(life.retirementHeld(id),true);
  store.updatePeer(id,{sessionId:'后继会话'});
  life.scheduleDueRetirements();await life.waitForRelease(id);
  assert.equal(life.retirementHeld(id),false);assert.equal(life.retirements()[id],undefined);
  assert.equal(codex.released.length,0);assert.equal(codex.runtimeReleased,false);
});

test('旧版暂停成员在等候接管结束后允许回收，仍保持暂停',async t=>{
  const {broker,store,c,x,codex}=fixture(t),life=lifecycle(broker),id=x.id;
  const peer=store.updatePeer(id,{owner:'nxbridge',state:'paused'}),pair=store.pair(c.id,id);
  new Takeovers(store).begin(peer,store.endpoint(id));
  store.unpair(pair.id);life.queueRetirements([id]);store.setSetting('takeover:'+id,null);
  life.scheduleDueRetirements();await life.waitForRelease(id);
  assert.equal(codex.runtimeReleased,true);assert.equal(life.retirements()[id],undefined);
  assert.equal(store.peer(id).state,'paused');
});

test('同错误码的真实失败耗尽后，直接回收也不得重发停止',async t=>{
  const {broker,store,x,codex}=fixture(t),life=lifecycle(broker),id=x.id;
  store.updatePeer(id,{owner:'nxbridge'});
  store.saveEndpoint({...store.endpoint(id)!,pid:null,procStart:null});
  const failed={...oldWait,error:'原生停止请求已提交，结果未知。'};
  store.setSetting(processRetirementsKey,{[id]:failed});
  await life.reconcileRetirementsAtStartup();assert.deepEqual(life.retirements()[id],failed);
  await life.releaseOwned([id]);
  assert.equal(life.retirements()[id]?.attempts,3);assert.equal(life.retirements()[id]?.nextAt,Number.MAX_SAFE_INTEGER);
  assert.equal(codex.released.length,0);assert.equal(codex.runtimeReleased,false);
});
