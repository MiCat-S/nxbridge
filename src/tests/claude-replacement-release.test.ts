import test,{type TestContext} from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import type {ClaudeAdapter} from '../hosts/claude/adapter.js';
import {nativeOwnership,saveNativeOwnership,type NativeOwnership} from '../process/owned-native.js';
import {custody,key,receipt,retirement,stageKey,type Replacement,type ReplacementRelease} from '../broker/profiles/claude-replacement-ledger.js';
import {Broker,type Adapters} from '../broker/coordinator.js';
import {DEFAULT_CONFIG} from '../config/defaults.js';
import {formatGlobalStatus} from '../integration/mcp/presentation.js';
import {fixture,lifecycle} from './support/broker-fixture.js';
import {setup as replacementRoom} from './support/claude-replacement.js';
import {FakeAdapter} from './support/fake-adapter.js';
import {registration} from './support/registration.js';

test('真实生命周期在启动前绑定操作，迟到登记仍须双方完整空闲证据',async t=>{
  const f=replacementRoom(t),{store,home,old}=f,claude=new FakeAdapter();
  const broker=new Broker(store,DEFAULT_CONFIG,{codex:new FakeAdapter(),claude} as unknown as Adapters,home);
  try{
    const manager=lifecycle(broker);
    f.ports.lifecycle=manager;
    const health={nativeHealth:{turnId:'done',state:'ready' as const,tools:[],lastProgressAt:5,lastEventAt:5},
      nativeBackground:{tasks:0,crons:0,observedAt:5}};
    store.saveEndpoint({...store.endpoint(old.id)!,...health});
    const read=()=>store.setting<Replacement>(key(old.id))!;
    const launchId=randomUUID(),create:ClaudeAdapter['create']=async(peer,guard,_permission,mark,authority)=>{
      await guard!();await mark!({runtimeId:launchId});authority!.guard(launchId);
      assert.equal(read().launchId,launchId);
      saveNativeOwnership({version:1,home,configHome:home,id:launchId,peerId:peer.id,createdAt:Date.now(),phase:'intent',
        submission:{stage:'submitted',attempt:1,submittedAt:Date.now(),reservation:authority!.reservation,cwd:peer.cwd}});
      throw Error('已提交，原生回执未到');
    };
    const submitted=t.mock.method(claude,'create',create);
    f.request();f.settle(true);await f.tick();await f.tick();
    assert.equal(read().phase,'submitted');
    const stage=read().stage!,intent=nativeOwnership(home,stage)!;
    saveNativeOwnership({...intent,handle:'new'});
    Object.assign(claude,{manualCopyRegistration:async()=>{
      const input=registration('claude','new',{model:'new',effort:'high'}),pid=process.pid+1;
      Object.assign(input.endpoint,{...health,configHome:home,pid,roomCapability:1,
        nativeBackground:{tasks:0,crons:1,observedAt:5},nativePermission:{mode:'bypassPermissions',permission:'bypass',observedAt:5},
        nativeProfile:{model:'new',effective:{model:'new',effort:'high'},observedAt:5}});
      saveNativeOwnership({...intent,phase:'bound',handle:'new',sessionId:'new',native:{pid,startedAt:'test'}});
      f.session(pid,'new',true);
      return input;
    }});
    await f.tick();await f.tick();await f.tick();
    assert.equal(read().phase,'waiting');
    assert.equal(store.rooms.roomFor(stage),undefined);
    store.saveEndpoint({...store.endpoint(stage)!,...health});
    await f.tick();
    assert.equal(read().phase,'retiring');
    assert.equal(manager.retirements()[old.id]?.takeoverSessionId,old.sessionId);
    assert.equal(submitted.mock.callCount(),1);
  }finally{await broker.stop();}
});

function setup(t:TestContext){
  const {store,broker,claude,c}=fixture(t),home=broker.home,manager=lifecycle(broker);
  const stage=store.placeholder('claude',home),target=stage.id,launchId=randomUUID(),reservation=randomUUID(),id=randomUUID();
  const proof:NativeOwnership={version:1,id:launchId,home,configHome:home,peerId:target,createdAt:Date.now(),phase:'intent',
    submission:{stage:'submitted',attempt:1,submittedAt:Date.now(),reservation,cwd:home}};
  saveNativeOwnership(proof);
  const pending:ReplacementRelease={id,phase:'checkLaunch',old:c.id,session:c.sessionId!,target,since:Date.now(),launchId,reservation};
  store.setSetting('ownedClaudePolicy:'+target,{sessionId:null,inboundAccept:false,reservation,creationRuntimeId:launchId});
  store.setSetting(custody(target),pending);
  const retire=async()=>await broker.dispatch('runtime.retire',{peer_id:target}) as {released:boolean;notes:string[]};
  const bind=()=>{
    const sessionId='confirmed',native={pid:2147483645,startedAt:'stage'};
    saveNativeOwnership({...proof,phase:'bound',handle:'aabbccdd',native,sessionId});
    store.updatePeer(target,{sessionId,state:'ready'});
    store.setSetting('ownedClaudePolicy:'+target,{sessionId,inboundAccept:false,reservation,creationRuntimeId:launchId});
  };
  const stopped:string[]=[];
  const release:ClaudeAdapter['release']=async(_peer,_before,control)=>{
    control!.guard();
    assert.equal(control!.generation?.kind,'native');
    stopped.push(control!.generation!.launchId);
    control!.settled!({recordIds:[]});
  };
  Object.assign(claude,{release,cleanupNativeRetirement:()=>{}});
  return {store,broker,manager,target,id,launchId,pending,proof,retire,bind,stopped,adapter:claude as unknown as ClaudeAdapter};
}

test('独立终端复核只用原预约，空清单或超时不签发退出回执',async t=>{
  const f=setup(t),{store,target,proof}=f;
  assert.equal((await f.retire()).released,false);
  assert.ok(store.setting(custody(target)));
  assert.deepEqual(f.stopped,[]);
  saveNativeOwnership({...proof,phase:'failed',submission:{...proof.submission!,stage:'absent',submittedAt:undefined}});
  assert.equal((await f.retire()).released,true);
  assert.equal(store.setting(custody(target)),undefined);
  assert.deepEqual(f.stopped,[]);
});

test('真实回收队列校验启动编号，重新登记后只结算原后台',async t=>{
  const f=setup(t),{store,target,pending,manager}=f;
  f.bind();
  store.setSetting(custody(target),{...pending,launchId:randomUUID()});
  assert.equal((await f.retire()).released,false);
  assert.deepEqual(f.stopped,[]);
  store.setSetting(custody(target),pending);
  assert.equal((await f.retire()).released,true);
  assert.deepEqual(f.stopped,[f.launchId]);
  assert.equal(store.setting(custody(target)),undefined);
  assert.equal(manager.retirements()[target],undefined);
  assert.equal(store.peer(target).state,'offline');
});

test('回收途中过期改由独立待办核销，不给后来更换签发回执',async t=>{
  const f=setup(t),{store,target,pending,manager}=f;
  f.bind();
  const owner=randomUUID(),operation=f.id,other=randomUUID();
  store.deleteSetting(custody(target));
  store.setSetting(key(owner),{id:operation,phase:'discarding',old:owner,at:Date.now(),stage:target,
    launchId:f.launchId,reservation:pending.reservation,stageSession:'confirmed'});
  store.setSetting(retirement(target),operation);
  store.setSetting(stageKey(target),operation);
  const adapter=f.adapter;
  const stop=adapter.release;
  adapter.release=async(...args)=>{
    store.setSetting(custody(target),{...pending,phase:'releaseStage',targetSession:'confirmed'});
    store.deleteSetting(key(owner));store.deleteSetting(stageKey(target));store.setSetting(retirement(target),other);
    await stop(...args);
  };
  manager.queueRetirements([target]);
  assert.deepEqual(await manager.releaseOwned([target]),[]);
  assert.equal(store.setting<ReplacementRelease>(custody(target))?.receipt,true);
  assert.equal(store.setting(receipt(target)),undefined);
  await manager.releaseOwned([target]);
  assert.equal(manager.retirements()[target],undefined);
  assert.deepEqual(f.stopped,[f.launchId]);
});

test('独立核销全局状态按五分钟显示，命令只指向未入房的候选',t=>{
  const f=setup(t),{store,target,pending}=f;
  const read=()=>f.broker.status() as {problems:{code?:string;en:string}[]};
  assert.ok(!formatGlobalStatus(read()).includes('retire --member '+target));
  store.setSetting(custody(target),{...pending,since:Date.now()-300_000});
  const status=read(),command='nxbridge retire --member '+target;
  assert.equal(formatGlobalStatus(status).split(command).length,2);
  assert.ok(status.problems.find(row=>row.code==='claude_replacement_retirement')?.en.includes(command));
});
