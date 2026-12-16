import test,{type TestContext} from 'node:test';
import assert from 'node:assert/strict';
import {appendFileSync,writeFileSync} from 'node:fs';
import path from 'node:path';
import {TakeoverPermissions,permissionVisibility} from '../broker/recovery/takeover-permission.js';
import type {PartnerProfileCoordination} from '../broker/profiles/coordination.js';
import type {PermissionState} from '../broker/recovery/takeover-permission-state.js';
import {recordManagedAdoption,Takeovers} from '../broker/recovery/takeover.js';
import {DeliveryHealth} from '../broker/health/delivery.js';
import {BridgeError,DeliveryError} from '../shared/errors.js';
import {acceptedTakeoverProfile,captureNamedTakeoverDefinition,readTakeoverPolicy,takeoverRestoreArgs,takeoverRestoreUnavailable} from '../hosts/codex/codex-takeover-permission.js';
import {readSessionProfile,verifyRestartProfileCurrent} from '../hosts/codex/codex-session-profile.js';
import {CodexAdapter} from '../hosts/codex/adapter.js';
import {takeoverPermissionFields,type TakeoverPermissionEvidence} from '../hosts/takeover-permission.js';
import type {RpcClient} from '../ipc/rpc.js';
import {fixture,lifecycle} from './support/broker-fixture.js';
import {registration} from './support/registration.js';
import {returnUnstarted,windowRequest} from './support/takeover-controller.js';
import {claimDirectWindow} from './support/takeover-direct.js';

const gate=()=>({pid:60001,procStart:'foreground'});
const childState=()=>({pid:60002,procStart:'other'});
const oldSandbox={type:'managed',file_system:{type:'restricted',entries:[{path:{type:'special',value:{kind:'root'}},access:'read'}]},network:'restricted'};
function setup(t:TestContext){
  const f=fixture(t),pair=f.store.pair(f.c.id,f.x.id);
  f.store.updatePeer(f.x.id,{owner:'nxbridge',state:'ready'});
  const peer=()=>f.store.peer(f.x.id),endpoint=()=>f.store.endpoint(f.x.id)!;
  const base:TakeoverPermissionEvidence={sessionId:peer().sessionId!,file:path.join(f.broker.home,'history.jsonl'),offset:10,cwd:f.broker.home,roots:[f.broker.home],
    policy:{approval:'on-request',reviewer:'user',sandbox:oldSandbox,active:{id:'before'}},
    modelSettings:{model:'test-model',modelProvider:'test-provider',reasoningEffort:'high',serviceTier:'fast'}};
  const policy=(approval:unknown,offset:number)=>({...base,offset,policy:{...base.policy,approval}});
  let current=base,ready=true,readable=true,preflight:undefined|(()=>void|Promise<void>),writeError:unknown;
  let activeProbe:undefined|(()=>TakeoverPermissionEvidence),probePreflight:(()=>void|Promise<void>)|undefined,probes=0,probeFrames=0,proveOrder=true;
  const receipts:((rejection?:string)=>void)[]=[];
  let references:TakeoverPermissionEvidence[]|undefined,generation:string|undefined='initial';
  const states=new Map<number,'alive'|'dead'|'unknown'>();
  if(endpoint().pid)states.set(endpoint().pid!,'alive');
  const takeovers=new Takeovers(f.store,async values=>values.map(value=>states.get(value.pid)??'dead'),undefined,undefined,()=>false);
  const delivery=new DeliveryHealth(f.store);
  const make=()=>new TakeoverPermissions(f.store,delivery,{codex:{
    observe:async()=>{if(!readable)throw new BridgeError('policy_unverified','记录尚未写完。');return current;},
    unavailable:takeoverRestoreUnavailable,
    references:()=>{if(!references)throw new Error('档案不可用');return references;},
    probeGeneration:()=>generation,
    probe:async(_peer,_endpoint,_before,guard,submitting,readOnly,_intent,ordered)=>{
      guard();probes++;
      await probePreflight?.();guard();
      if(!readOnly){submitting();probeFrames++;}
      if(!activeProbe)throw new DeliveryError('disconnected','后台暂不可达。');
      if(proveOrder)ordered!();
      return activeProbe();
    },
    restore:async(_peer,_endpoint,old,_current,guard,submitting,received,ordered,sending)=>{
      assert.ok(ready);
      guard();
      await preflight?.();
      guard();submitting({at:Date.now(),before:current});sending!();receipts.push(received!);
      if(writeError instanceof DeliveryError&&!writeError.uncertain)received!(writeError.code);
      if(writeError)throw writeError;
      received!();ordered!();
      current={...old,offset:current.offset+1};
      return current;
    },
  }},{
    active:id=>!!takeovers.get(id),available:()=>ready,authorized:()=>true,occupy:()=>()=>{},stopped:()=>false,
  });
  let choices=make();takeovers.permissions=choices;
  let lease:ReturnType<Takeovers['begin']>;
  const open=()=>{
    lease=takeovers.begin(peer(),endpoint(),undefined,undefined,undefined,current);
    claimDirectWindow(f.store,takeovers,lease,gate());return lease;
  };
  const close=async()=>{const result=await takeovers.returned(peer().id,lease.id);await choices.synchronize(peer().id);return result;};
  const notices=()=>delivery.peek(pair.id,f.c.id).flatMap(notice=>notice.message.split('\n').map(message=>({...notice,message})));
  return{...f,pair,peer,endpoint,base,policy,open,close,delivery,notices,states,takeovers,choices:()=>choices,setCurrent:(value:TakeoverPermissionEvidence)=>{current=value;},
    ready:(value:boolean)=>{ready=value;},readable:(value:boolean)=>{readable=value;},preflight:(hook?:()=>void|Promise<void>)=>{preflight=hook;},
    reject:(error:unknown)=>{writeError=error;},ambiguous:()=>{writeError=new DeliveryError('timeout','未收到回执。',true);},
    activeProbe:(hook:()=>TakeoverPermissionEvidence,ordered=true)=>{activeProbe=hook;proveOrder=ordered;},probes:()=>probes,receipts,
    references:(value:TakeoverPermissionEvidence[])=>{references=value;},
    probePreflight:(hook?:()=>void|Promise<void>)=>{probePreflight=hook;},probeFrames:()=>probeFrames,
    generation:(value:string|undefined)=>{generation=value;},
    writes:()=>receipts.length,reopenBroker:()=>{choices=make();takeovers.permissions=choices;}};
}

test('最后一个持有者关闭后接受已核验的权限，重建协调器不追加提醒',async t=>{
  const f=setup(t),first=f.open();
  assert.deepEqual([...f.choices().patrolIds()],[f.peer().id]);
  f.store.setSetting('codexForegroundWindows',[{endpoint:f.endpoint().address,sessionId:f.peer().sessionId,foreground:childState()}]);
  f.states.set(gate().pid,'dead');f.states.set(childState().pid,'unknown');
  f.setCurrent(f.policy('never',20));assert.equal(await f.close(),false);
  assert.equal(f.choices().view(f.peer()),undefined);
  f.states.set(childState().pid,'dead');assert.equal(await f.close(),true);
  assert.equal(f.choices().accepted(f.peer().id)?.final.policy.approval,'never');
  assert.equal(f.choices().holdsDelivery(f.peer().id),false);
  const firstOffer=f.delivery.peek(f.pair.id,f.c.id)[0]!;
  assert.equal(firstOffer.wake,false);assert.equal(firstOffer.source,'takeover_permission_change');assert.ok(firstOffer.message.includes(first.id));
  f.delivery.prepare(f.pair.id,f.c.id,firstOffer.id);
  f.reopenBroker();
  assert.deepEqual([...f.choices().patrolIds()],[f.peer().id],'关窗后仍需发现持久的权限记录');
  await f.choices().synchronize(f.peer().id);
  assert.equal(f.notices().length,0);assert.equal(f.choices().view(f.peer())?.state,'pending');
});

test('后来接管保留最早未回答的原设置，相同差异不重复提醒，回到原值直接结算',async t=>{
  const f=setup(t),first=f.open();
  f.setCurrent(f.policy('never',20));await f.close();
  f.open();assert.equal(f.choices().view(f.peer())?.state,'superseded');
  assert.throws(()=>f.choices().decide(f.peer(),first.id,'restore'),{code:'permission_choice_changed'});
  f.setCurrent(f.policy('never',25));await f.close();
  assert.equal(f.choices().view(f.peer())?.change_id,first.id);
  assert.equal(f.notices().length,1);
  f.open();f.setCurrent(f.policy('on-request',30));await f.close();
  assert.equal(f.choices().view(f.peer()),undefined);
  assert.equal(f.notices().length,0);
});

for(const prior of ['未答选择','未读闭窗','未登记前台'] as const)test('静默接续中断权限继承，不把后来的实况当作闭窗结果 '+prior,async t=>{
  const f=setup(t),id=f.peer().id,first=f.open();
  f.setCurrent(f.policy('never',20));f.readable(prior!=='未读闭窗');await f.close();
  if(prior==='未登记前台')f.choices().decide(f.peer(),first.id,'restore');
  const lease=prior==='未登记前台'?f.takeovers.begin(f.peer(),f.endpoint()):f.open();
  f.setCurrent(f.policy('on-failure',30));f.readable(true);
  f.choices().resumed(lease,f.peer());f.store.deleteSetting('takeover:'+id);
  f.reopenBroker();await f.choices().synchronize(id);
  const state=f.store.setting<PermissionState>('takeoverPermission:'+id);
  assert.equal(state?.closing,undefined);assert.equal(state?.carry,undefined);assert.equal(state?.carryOriginal,undefined);
  assert.equal(state?.accepted,undefined);assert.equal(f.notices().length,0);assert.equal(f.writes(),0);
  assert.throws(()=>f.choices().decide(f.peer(),first.id,'restore'),{code:'permission_choice_changed'});
  const next=f.open();f.setCurrent(f.policy('never',40));await f.close();
  const view=f.choices().view(f.peer());
  assert.equal(view?.change_id,next.id);
  assert.deepEqual(view.changed_fields,[{field:'approval_policy',before:'on-failure',after:'never'}]);
});

test('静默接续不替别的租约清理选择，也不结算未核实的写入',async t=>{
  const f=setup(t),id=f.peer().id,first=f.open(),key='takeoverPermission:'+id;
  f.setCurrent(f.policy('never',20));await f.close();
  const second=f.open(),before=f.store.setting<PermissionState>(key);
  assert.equal(before?.carryLease,second.id);
  f.choices().resumed(first,f.peer());
  assert.deepEqual(f.store.setting(key),before);
  f.setCurrent(f.policy('never',25));await f.close();
  f.ambiguous();f.choices().decide(f.peer(),first.id,'restore');await f.choices().synchronize(id);
  const current=f.open(),pending=f.store.setting<PermissionState>(key);
  assert.ok(pending?.inFlight);
  f.choices().resumed(current,f.peer());
  assert.deepEqual(f.store.setting(key),pending);assert.equal(f.writes(),1);
});

test('临时采用的窗口静默归还时清除前次残留的权限选择，不把它转给下一次接管',async t=>{
  const f=setup(t),id=f.peer().id,key='takeoverPermission:'+id;
  f.open();f.setCurrent(f.policy('never',20));await f.close();
  const old=f.open(),state=f.store.setting<PermissionState>(key)!;
  assert.equal(state.carryLease,old.id);assert.ok(state.carry);
  const adopted={...old,id:'后来采用',adopted:{endpoint:f.endpoint()}};
  f.store.setSetting('takeover:'+id,adopted);
  f.choices().resumed(adopted,f.peer());
  const after=f.store.setting<PermissionState>(key);
  assert.equal(after?.carryLease,undefined);assert.equal(after?.carry,undefined);
  assert.equal(after?.accepted,undefined);assert.equal(f.writes(),0);
});

test('前次闭窗记录暂不可读时，重新接管仍保存最早的基线',async t=>{
  const f=setup(t);f.open();
  f.setCurrent(f.policy('never',20));f.readable(false);assert.equal(await f.close(),true);
  assert.equal(f.choices().view(f.peer()),undefined);
  const next=f.open();
  f.setCurrent(f.policy('on-failure',30));f.readable(true);f.reopenBroker();await f.close();
  const choice=f.choices().view(f.peer())!;
  assert.equal(choice.change_id,next.id);
  assert.deepEqual(choice.changed_fields,[{field:'approval_policy',before:'on-request',after:'on-failure'}]);
  assert.deepEqual(f.choices().accepted(f.peer().id)?.previous.map(value=>value.policy.approval),['on-request','never']);
});

for(const edge of ['旧版选择','未读原值','新旧窗口断开','归还时来源不符'])test('已丢失的闭窗不能跨租约复用原值或选择时钟 '+edge,async t=>{
  const f=setup(t),id=f.peer().id,key='takeoverPermission:'+id;
  t.mock.timers.enable({apis:['Date'],now:Date.now()});
  const first=f.open();f.setCurrent(f.policy('never',20));f.readable(edge!=='未读原值');await f.close();
  const prior=f.open(),saved=f.store.setting<PermissionState>(key)!;
  assert.equal(saved.carryLease,prior.id);
  if(edge==='归还时来源不符'){
    saved.carryLease=first.id;f.store.setSetting(key,saved);
    f.setCurrent(f.policy('on-failure',30));await f.close();
    const view=f.choices().view(f.peer());
    assert.equal(view?.change_id,prior.id);assert.equal(view?.changed_fields[0]?.before,'never');
    return;
  }

  if(edge!=='新旧窗口断开'){delete saved.carryLease;f.store.setSetting(key,saved);}
  f.store.deleteSetting('takeover:'+id);f.reopenBroker();f.readable(true);t.mock.timers.tick(3600000);
  const before=edge==='旧版选择'?'on-request':'never',after=edge==='新旧窗口断开'?before:edge==='旧版选择'?'never':'on-failure';
  f.setCurrent(f.policy(before,30));const next=f.open();f.setCurrent(f.policy(after,40));await f.close();
  const view=f.choices().view(f.peer());
  if(before===after){
    assert.equal(view?.state,'superseded');assert.equal(f.notices().length,0);
  }else{
    assert.equal(view?.change_id,next.id);assert.equal(view?.first_seen_at,Date.now());
    assert.deepEqual(view?.changed_fields,[{field:'approval_policy',before,after}]);
    assert.equal(f.notices().length,1);
  }
  assert.throws(()=>f.choices().decide(f.peer(),first.id,'restore'),{code:'permission_choice_changed'});
});

test('恢复选择只在空闲时提交，未知结果跨协调器只读核实并只通知一次',async t=>{
  const f=setup(t),change=f.open();
  f.setCurrent(f.policy('never',20));await f.close();
  f.ready(false);f.ambiguous();
  assert.equal(f.choices().decide(f.peer(),change.id,'restore').state,'restore_pending');
  await f.choices().synchronize(f.peer().id);assert.equal(f.writes(),0);
  assert.equal(f.choices().holdsDelivery(f.peer().id),false);
  f.ready(true);await f.choices().synchronize(f.peer().id);assert.equal(f.writes(),1);
  assert.equal(f.choices().view(f.peer())?.state,'restoring');
  assert.equal(f.choices().holdsDelivery(f.peer().id),true);
  f.reopenBroker();await f.choices().synchronize(f.peer().id);assert.equal(f.writes(),1);
  f.setCurrent(f.policy('on-request',30));await f.choices().synchronize(f.peer().id);
  assert.equal(f.choices().holdsDelivery(f.peer().id),true,'仅看到了新记录，顺序仍未知');
  f.activeProbe(()=>f.policy('on-request',30));await f.choices().prepareOpen(f.peer().id);await f.choices().synchronize(f.peer().id);
  assert.equal(f.writes(),1);assert.equal(f.choices().holdsDelivery(f.peer().id),false);
  assert.equal(f.choices().view(f.peer())?.state,'restored');
  assert.equal(f.notices().length,1);assert.equal(f.notices()[0]?.source,'takeover_permission_result');assert.match(f.notices()[0]!.message,/original restored/);
});

test('原生拒绝或丢失回执都要再核对实况，区分拒绝、未写入和第三种权限',async t=>{
  const f=setup(t);
  for(const [kind,result] of [
    ['native_error','native_error'],['unchanged','restore_not_applied'],['other','restore_mismatch'],
  ] as const){
    const change=f.open(),offset=20+20*f.writes();
    f.setCurrent(f.policy('never',offset));await f.close();
    f.reject(new DeliveryError('-32001','原生拒绝请求。'));
    if(kind!=='native_error')f.ambiguous();
    f.choices().decide(f.peer(),change.id,'restore');
    await f.choices().synchronize(f.peer().id);
    assert.equal(f.choices().holdsDelivery(f.peer().id),true);
    f.activeProbe(()=>f.policy(kind==='other'?'on-failure':'never',offset+5));
    f.reopenBroker();await f.choices().synchronize(f.peer().id);
    const state=f.choices().view(f.peer());
    assert.equal(state?.state,'failed');assert.equal(state?.error_code,result);
    assert.equal(state?.error_phase,'after_write');
    if(kind==='native_error')assert.equal(state?.native_code,'-32001');
    if(kind==='other')assert.deepEqual(state?.actual_policy?.[0],{field:'approval_policy',value:'on-failure'});
    assert.equal(f.choices().holdsDelivery(f.peer().id),false);
    f.setCurrent(f.policy('on-request',offset+8));
  }
  assert.equal(f.writes(),3);assert.equal(f.probes(),3);
});

test('权限恢复按原权限和范围结算，宿主调整档位不再误报失败',async t=>{
  const f=setup(t),change=f.open();
  f.setCurrent(f.policy('never',20));await f.close();
  f.ambiguous();f.choices().decide(f.peer(),change.id,'restore');await f.choices().synchronize(f.peer().id);
  t.mock.timers.enable({apis:['Date'],now:Date.now()+11000});
  await f.choices().synchronize(f.peer().id);
  assert.equal(f.notices().length,0);
  assert.equal(f.choices().view(f.peer())?.state,'restoring');
  f.reopenBroker();f.activeProbe(()=>({...f.policy('on-request',30),modelSettings:{...f.base.modelSettings!,serviceTier:'standard'}}));
  await f.choices().prepareOpen(f.peer().id);
  assert.equal(f.choices().view(f.peer())?.error_code,undefined);
  assert.equal(f.choices().view(f.peer())?.state,'restored');
  assert.equal(f.notices().length,1);assert.match(f.notices()[0]!.message,/original restored/);
  assert.equal(f.choices().holdsDelivery(f.peer().id),false);
  assert.equal(f.writes(),1);
});

test('原连接探测达上限后低频只读核对，旧证据、未知写入和用户保留请求都不能误开投递',async t=>{
  const f=setup(t),change=f.open(),id=f.peer().id;
  f.setCurrent(f.policy('never',20));await f.close();
  f.ambiguous();f.choices().decide(f.peer(),change.id,'restore');await f.choices().synchronize(id);
  t.mock.timers.enable({apis:['Date'],now:Date.now()});
  for(const delay of [2000,8000,299999]){
    await f.choices().synchronize(id);t.mock.timers.tick(delay);
  }
  f.reopenBroker();await f.choices().synchronize(id);assert.equal(f.probes(),3);
  assert.throws(()=>f.choices().decide(f.peer(),change.id,'keep'),{code:'permission_choice_changed'});
  f.activeProbe(()=>f.policy('never',20));t.mock.timers.tick(1);await f.choices().synchronize(id);
  assert.equal(f.probes(),4);assert.equal(f.choices().holdsDelivery(id),true);
  f.activeProbe(()=>f.policy('never',30));t.mock.timers.tick(300000);await f.choices().synchronize(id);
  assert.equal(f.choices().holdsDelivery(id),false);
  assert.equal(f.choices().decide(f.peer(),change.id,'keep').state,'kept');
  assert.equal(f.writes(),1);assert.equal(f.probeFrames(),3);
});

test('原生证实未写入后仅在用户重新选择时使用原变更编号提交',async t=>{
  const f=setup(t),change=f.open();
  f.setCurrent(f.policy('never',20));await f.close();
  f.ambiguous();f.choices().decide(f.peer(),change.id,'restore');await f.choices().synchronize(f.peer().id);
  f.activeProbe(()=>f.policy('never',25));
  await f.choices().synchronize(f.peer().id);await f.choices().synchronize(f.peer().id);
  assert.equal(f.choices().view(f.peer())?.error_code,'restore_not_applied');
  assert.equal(f.writes(),1);
  f.reject(undefined);f.setCurrent(f.policy('never',25));
  assert.equal(f.choices().decide(f.peer(),change.id,'restore').state,'restore_pending');
  await f.choices().synchronize(f.peer().id);
  assert.equal(f.choices().view(f.peer())?.state,'restored');assert.equal(f.writes(),2);
});

test('同一变更重试时拒收前次迟到回执，本次入队也须等有序实况才结算',async t=>{
  const f=setup(t),change=f.open(),id=f.peer().id;
  f.setCurrent(f.policy('never',20));await f.close();
  t.mock.timers.enable({apis:['Date'],now:Date.now()});
  f.ambiguous();f.choices().decide(f.peer(),change.id,'restore');await f.choices().synchronize(id);
  f.activeProbe(()=>f.policy('never',25));await f.choices().prepareOpen(id);
  assert.equal(f.choices().view(f.peer())?.error_code,'restore_not_applied');
  f.setCurrent(f.policy('never',25));f.choices().decide(f.peer(),change.id,'restore');await f.choices().synchronize(id);
  const intent=()=>f.store.setting<PermissionState>('takeoverPermission:'+id)?.inFlight?.intent;
  f.receipts[0]!('-32001');
  assert.equal(intent()?.rejected,undefined);
  f.receipts[1]!();assert.equal(intent()?.enqueued,true);
  f.activeProbe(()=>f.policy('on-request',30),false);await f.choices().prepareOpen(id);
  assert.equal(f.choices().view(f.peer())?.state,'restoring');assert.equal(f.choices().holdsDelivery(id),true);
  f.reopenBroker();f.activeProbe(()=>f.policy('on-request',30));await f.choices().prepareOpen(id);
  assert.equal(f.choices().view(f.peer())?.state,'restored');assert.equal(f.choices().holdsDelivery(id),false);
  assert.equal(f.writes(),2);
});

test('提交前断连保留授权，等待取消时不能执行已排队的恢复',async t=>{
  const f=setup(t),change=f.open();
  f.setCurrent(f.policy('never',20));await f.close();
  f.preflight(()=>{throw new DeliveryError('disconnected','后台正在重连。');});
  f.choices().decide(f.peer(),change.id,'restore');
  await f.choices().synchronize(f.peer().id);
  assert.equal(f.choices().view(f.peer())?.state,'restore_pending');
  assert.equal(f.choices().holdsDelivery(f.peer().id),false);
  let entered!:()=>void,resume!:()=>void;
  const started=new Promise<void>(resolve=>{entered=resolve;}),paused=new Promise<void>(resolve=>{resume=resolve;});
  f.preflight(()=>{entered();return paused;});
  const waiting=f.choices().synchronize(f.peer().id);await started;
  assert.equal(f.choices().decide(f.peer(),change.id,'keep').state,'kept');
  resume();await waiting;
  assert.equal(f.choices().view(f.peer())?.state,'kept');
  assert.equal(f.writes(),0);
});

test('提交前的临时权限核验失败只能在用户明确重试时用同一编号恢复',async t=>{
  const f=setup(t),change=f.open();
  f.setCurrent(f.policy('never',20));await f.close();
  f.preflight(()=>{throw new BridgeError('policy_unverified','暂时无法核验原权限。');});f.choices().decide(f.peer(),change.id,'restore');
  await f.choices().synchronize(f.peer().id);
  assert.equal(f.choices().view(f.peer())?.error_code,'policy_unverified');
  assert.equal(f.choices().holdsDelivery(f.peer().id),false);
  f.preflight();await f.choices().synchronize(f.peer().id);assert.equal(f.writes(),0);
  assert.equal(f.choices().decide(f.peer(),change.id,'restore').state,'restore_pending');
  await f.choices().synchronize(f.peer().id);assert.equal(f.writes(),1);
  assert.equal(f.choices().view(f.peer())?.state,'restored');assert.equal(f.notices().length,2);assert.ok(f.notices().every(notice=>notice.source==='takeover_permission_result'));
});

test('版本未核验只阻止本代顺序探测，原写入保持暂缓且不重发',async t=>{
  const f=setup(t),change=f.open(),id=f.peer().id;
  f.setCurrent(f.policy('never',20));await f.close();
  f.ambiguous();f.choices().decide(f.peer(),change.id,'restore');await f.choices().synchronize(id);
  f.probePreflight(()=>{throw new BridgeError('permission_order_unsupported','尚未核验的版本');});
  await f.choices().synchronize(id);f.reopenBroker();await f.choices().prepareOpen(id);
  const hold=f.choices().hold(id);
  assert.equal(hold?.order_unavailable,'permission_order_unsupported');
  assert.equal(f.choices().view(f.peer())?.state,'restoring');assert.equal(f.choices().blocksControl(id),true);
  assert.equal(f.probes(),1);assert.equal(f.probeFrames(),0);assert.equal(f.notices().length,0);
  f.generation('verified');f.probePreflight();f.activeProbe(()=>f.policy('on-request',30));
  await f.choices().synchronize(id);
  assert.equal(f.choices().hold(id),undefined);assert.equal(f.choices().view(f.peer())?.state,'restored');
  assert.equal(f.writes(),1);
});

for(const phase of ['排队前','提交前','提交后'])test('权限未决时保留模型选择，已提交的模型只回读 '+phase,async t=>{
  const f=setup(t),change=f.open(),id=f.peer().id;
  f.setCurrent(f.policy('never',20));await f.close();
  const coordination=(f.broker as unknown as {profileCoordination:PartnerProfileCoordination}).profileCoordination;
  const hold=async()=>{
    f.ambiguous();f.choices().decide(f.peer(),change.id,'restore');await f.choices().synchronize(id);
    assert.equal(f.choices().holdsDelivery(id),true);
  };
  const selected={model:'new-model'};
  let entered=0,sent=0;
  Object.assign(f.codex,{
    setProfile:async(_peer:unknown,_endpoint:unknown,_profile:unknown,guard:()=>void)=>{
      entered++;
      if(entered===1&&phase==='提交前')await hold();
      guard();sent++;
      if(entered===1&&phase==='提交后')await hold();
      return selected;
    },
    readProfile:async()=>selected,
  });
  const profiles=coordination.profiles;
  if(phase==='排队前')await hold();
  profiles.set(f.peer(),selected,false,f.c);
  await coordination.apply(f.peer());
  assert.equal(entered,phase==='排队前'?0:1);assert.equal(sent,phase==='提交后'?1:0);
  assert.equal(profiles.intent(f.peer())?.status,'pending');
  await coordination.synchronize(id);
  assert.equal(sent,phase==='提交后'?1:0);
  f.activeProbe(()=>f.policy('on-request',30));await f.choices().prepareOpen(id);
  await coordination.synchronize(id);await coordination.synchronize(id);
  assert.equal(profiles.intent(f.peer())?.status,'applied');assert.equal(sent,1);assert.equal(f.writes(),1);
});

test('重新打开前的主动核对一旦证实恢复，后续窗口无差异时保留结果',async t=>{
  const f=setup(t),change=f.open();
  f.setCurrent(f.policy('never',20));await f.close();
  f.ambiguous();f.choices().decide(f.peer(),change.id,'restore');
  await f.choices().synchronize(f.peer().id);
  t.mock.timers.enable({apis:['Date'],now:Date.now()+11000});
  await f.choices().synchronize(f.peer().id);
  assert.equal(f.notices().length,0);
  assert.equal(f.choices().holdsDelivery(f.peer().id),true);
  f.store.updatePeer(f.c.id,{sessionId:'current-permission-recipient'});
  f.activeProbe(()=>f.policy('on-request',30));f.reopenBroker();
  await f.choices().prepareOpen(f.peer().id);
  assert.equal(f.choices().holdsDelivery(f.peer().id),false);
  assert.equal(f.choices().view(f.peer())?.state,'restored');
  f.setCurrent(f.policy('on-request',30));f.open();await f.close();
  assert.equal(f.choices().view(f.peer())?.change_id,change.id);
  assert.equal(f.notices().length,1);assert.equal(f.notices()[0]?.source,'takeover_permission_result');
  assert.equal(f.writes(),1);
});

test('未取得顺序证明就开窗，关闭时即使恰好恢复原值也不提示反向改动',async t=>{
  const f=setup(t),change=f.open();
  f.setCurrent(f.policy('never',20));await f.close();
  f.ambiguous();f.choices().decide(f.peer(),change.id,'restore');await f.choices().synchronize(f.peer().id);
  await f.choices().prepareOpen(f.peer().id);
  f.open();f.reopenBroker();
  f.setCurrent(f.policy('on-request',30));await f.close();
  assert.equal(f.choices().holdsDelivery(f.peer().id),true);
  assert.equal(f.choices().view(f.peer())?.restore_available,false);
  assert.equal(f.notices().length,0);
  f.activeProbe(()=>f.policy('on-request',30));await f.choices().prepareOpen(f.peer().id);
  const after=f.choices().view(f.peer());
  assert.equal(after?.state,'failed');assert.equal(after?.change_id,change.id);
  assert.equal(after?.error_code,'restore_attribution_unconfirmed');assert.equal(after?.restore_available,false);
  assert.equal(f.choices().holdsDelivery(f.peer().id),false);
  assert.equal(f.notices().length,1);assert.doesNotMatch(f.notices()[0]!.message,/original restored|ask once|retry restore/);
  assert.equal(f.writes(),1);
});

for(const edge of ['连续','连接换代','配对更换','发起成员离房','范围改变','偏移未前进'] as const)test('开窗基线仅能继承同一次写入的有效顺序证明：'+edge,async t=>{
  const f=setup(t),id=f.peer().id,rooms=f.store.rooms;
  if(edge==='发起成员离房')rooms.adoptPair(f.pair.id,rooms.room(f.pair.id)!.revision);
  const change=f.open();
  f.setCurrent(f.policy('never',20));await f.close();
  f.ambiguous();f.choices().decide(f.peer(),change.id,'restore');await f.choices().synchronize(id);

  f.activeProbe(()=>{throw new BridgeError('policy_unverified','尚无可核对的追加事件。');});
  await f.choices().prepareOpen(id);
  if(edge==='连接换代')f.generation('later');
  if(edge==='配对更换'){f.store.unpair(f.pair.id);f.store.pair(f.c.id,id);}
  if(edge==='发起成员离房')rooms.leave(f.pair.id,f.c.id);
  const opened=edge==='偏移未前进'?f.policy('never',20):f.policy('on-request',30);
  if(edge==='范围改变')opened.roots=[path.join(f.base.cwd,'another-root')];
  f.setCurrent(opened);const next=f.open(),independent=edge==='连续';
  assert.equal(!!next.permissionBaseline?.orderedAttempt,independent);
  f.reopenBroker();
  const final={...f.policy('on-failure',40),roots:opened.roots};
  f.setCurrent(final);assert.equal(await f.close(),true);
  assert.equal(f.choices().hold(id)?.overlap,!independent);
  f.activeProbe(()=>final);await f.choices().prepareOpen(id);
  const view=f.choices().view(f.peer());
  if(independent){
    assert.equal(view?.state,'pending');assert.equal(view?.change_id,next.id);
    assert.deepEqual(view?.changed_fields,[{field:'approval_policy',before:'on-request',after:'on-failure'}]);
    assert.equal(f.choices().accepted(id)?.final.offset,40);
  }else if(edge==='发起成员离房'){
    assert.equal(view,undefined);
  }else{
    assert.equal(view?.change_id,change.id);assert.equal(view?.error_code,'restore_attribution_unconfirmed');
    assert.equal(view?.restore_available,false);
  }
  assert.equal(f.choices().holdsDelivery(id),false);assert.equal(f.writes(),1);
  assert.equal(f.probeFrames(),1,'开窗后核对旧写入只能读取，不再提交快照');
});

test('启动失败且从未登记前台的接手预约不影响迟到的恢复证明',async t=>{
  const f=setup(t),change=f.open();
  f.setCurrent(f.policy('never',20));await f.close();
  f.ambiguous();f.choices().decide(f.peer(),change.id,'restore');await f.choices().synchronize(f.peer().id);
  t.mock.timers.enable({apis:['Date'],now:Date.now()+11000});
  await f.choices().prepareOpen(f.peer().id);
  Object.assign(f.codex,{takeoverProbeGeneration:()=>undefined,captureTakeoverPermission:async()=>f.policy('never',20)});
  const aborted=await f.broker.dispatch('open',{host:'codex',peer_id:f.peer().id,...await windowRequest()}) as {leaseId:string};
  assert.deepEqual(await f.broker.dispatch('open.return',{peer_id:f.peer().id,session_id:f.peer().sessionId,lease_id:aborted.leaseId,
    foreground_ended:true,foreground_outcome:'not_started'}),{returned:false});
  assert.equal(f.takeovers.get(f.peer().id)?.id,aborted.leaseId);
  await returnUnstarted(f.broker,f.peer(),aborted.leaseId);
  assert.equal(f.choices().hold(f.peer().id)?.overlap,false);
  f.reopenBroker();f.activeProbe(()=>f.policy('on-request',30));
  await f.choices().prepareOpen(f.peer().id);
  const result=f.choices().view(f.peer());
  assert.equal(result?.change_id,change.id);assert.equal(result?.state,'restored');
  assert.equal(f.writes(),1);
});

test('放行入口后未收到原生登记，待退出核实后也不能用窗口改动确认原写入',async t=>{
  const f=setup(t),change=f.open();
  f.setCurrent(f.policy('never',20));await f.close();
  f.ambiguous();f.choices().decide(f.peer(),change.id,'restore');await f.choices().synchronize(f.peer().id);
  await f.choices().prepareOpen(f.peer().id);
  const claimed=f.open();
  f.reopenBroker();f.setCurrent(f.policy('on-request',30));
  f.states.set(gate().pid,'unknown');
  assert.equal(await f.takeovers.returned(f.peer().id,claimed.id,'ended'),false);
  assert.equal(f.choices().hold(f.peer().id)?.overlap,true);
  f.states.set(gate().pid,'dead');assert.equal(await f.close(),true);
  assert.equal(f.choices().holdsDelivery(f.peer().id),true);
  f.activeProbe(()=>f.policy('on-request',30));await f.choices().prepareOpen(f.peer().id);
  const result=f.choices().view(f.peer()),notices=f.delivery.peek(f.pair.id,f.c.id)[0]!;
  assert.equal(result?.change_id,change.id);assert.equal(result?.error_code,'restore_attribution_unconfirmed');
  assert.equal(result?.restore_available,false);
  assert.doesNotMatch(notices.message,/original restored|ask once/);
  assert.equal(f.choices().holdsDelivery(f.peer().id),false);
  assert.equal(f.writes(),1);
});

test('旧启动器无法证明全部后代退出时，退出和未启动标志都不释放租约或结算写入',async t=>{
  const f=setup(t),change=f.open(),id=f.peer().id;
  f.setCurrent(f.policy('never',20));await f.close();
  f.ambiguous();f.choices().decide(f.peer(),change.id,'restore');await f.choices().synchronize(id);
  const legacy=f.takeovers.begin(f.peer(),f.endpoint(),undefined,undefined,undefined,f.policy('never',20));
  f.takeovers.claim(id,legacy.id,gate());f.states.set(gate().pid,'dead');
  for(const report of ['ended','not_started'] as const)assert.equal(await f.takeovers.returned(id,legacy.id,report),false);
  f.reopenBroker();f.activeProbe(()=>f.policy('on-request',30));await f.choices().prepareOpen(id);
  assert.equal(f.takeovers.get(id)?.id,legacy.id);
  assert.equal(f.choices().hold(id)?.overlap,true);
  assert.equal(f.choices().view(f.peer())?.state,'restoring');
  assert.equal(f.writes(),1);assert.equal(f.notices().length,0);
});

test('等待旧核对的多个打开请求保持串行，后台核对复用正在运行的请求',async t=>{
  const f=setup(t),change=f.open();
  f.setCurrent(f.policy('never',20));await f.close();
  f.ambiguous();f.choices().decide(f.peer(),change.id,'restore');await f.choices().synchronize(f.peer().id);
  const steps=Array.from({length:3},()=>{
    let entered!:()=>void,release!:()=>void;
    const started=new Promise<void>(resolve=>{entered=resolve;}),paused=new Promise<void>(resolve=>{release=resolve;});
    return {entered,release,started,paused};
  });
  let count=0;
  f.probePreflight(()=>{const next=steps[count++]!;next.entered();return next.paused;});
  const background=f.choices().synchronize(f.peer().id);
  await steps[0]!.started;
  const first=f.choices().prepareOpen(f.peer().id),second=f.choices().prepareOpen(f.peer().id);
  steps[0]!.release();await background;await steps[1]!.started;
  const joined=f.choices().synchronize(f.peer().id);
  await new Promise(resolve=>setImmediate(resolve));assert.equal(count,2);
  steps[1]!.release();await first;await joined;await steps[2]!.started;
  assert.equal(count,3);
  steps[2]!.release();await second;
  assert.equal(f.probeFrames(),3);assert.equal(f.writes(),1);
});

test('读线程超时或忙碌后退避，不提前报告失败，仍保留发帧额度',async t=>{
  const f=setup(t),change=f.open();
  f.setCurrent(f.policy('never',20));await f.close();
  f.ambiguous();f.choices().decide(f.peer(),change.id,'restore');await f.choices().synchronize(f.peer().id);
  t.mock.timers.enable({apis:['Date'],now:Date.now()});
  for(const [code,delay] of [['timeout',2000],['session_busy',8000],['owned_subscription_waiting',0]] as const){
    f.probePreflight(()=>{throw new BridgeError(code,'模型重报尚未发送。');});
    await f.choices().synchronize(f.peer().id);await f.choices().synchronize(f.peer().id);
    t.mock.timers.tick(delay);
  }
  assert.equal(f.probes(),3);assert.equal(f.probeFrames(),0);
  assert.equal(f.choices().view(f.peer())?.state,'restoring');
  assert.equal(f.notices().length,0);
  t.mock.timers.tick(59000);await f.choices().synchronize(f.peer().id);
  assert.equal(f.probes(),3);
  f.reopenBroker();f.probePreflight();
  f.activeProbe(()=>f.policy('on-request',30));await f.choices().synchronize(f.peer().id);
  assert.equal(f.probeFrames(),0);
  await f.choices().prepareOpen(f.peer().id);
  assert.equal(f.probeFrames(),1);assert.equal(f.choices().view(f.peer())?.state,'restored');
});

test('原生路由尚未就绪时保留未决请求，等待期间不发探测帧',async t=>{
  const f=setup(t),change=f.open();
  f.setCurrent(f.policy('never',20));await f.close();
  f.ambiguous();f.choices().decide(f.peer(),change.id,'restore');await f.choices().synchronize(f.peer().id);
  t.mock.timers.enable({apis:['Date'],now:Date.now()});
  f.generation(undefined);f.ready(false);
  for(const delay of [2000,8000,0]){
    await f.choices().synchronize(f.peer().id);t.mock.timers.tick(delay);
  }
  assert.equal(f.probes(),0);
  assert.equal(f.choices().view(f.peer())?.state,'restoring');
  assert.equal(f.notices().length,0);
  assert.equal(f.choices().holdsDelivery(f.peer().id),true);
});

test('探测尊重配对暂停，耗尽当前连接的预算后只用新连接或被动证据核对',async t=>{
  const f=setup(t),change=f.open();
  f.setCurrent(f.policy('never',20));await f.close();
  f.ambiguous();f.choices().decide(f.peer(),change.id,'restore');await f.choices().synchronize(f.peer().id);
  t.mock.timers.enable({apis:['Date'],now:Date.now()});
  f.store.setPaused(true,f.pair.id);
  await f.choices().synchronize(f.peer().id);assert.equal(f.probes(),1);assert.equal(f.probeFrames(),0);
  f.store.setPaused(false,f.pair.id);
  for(let attempt=1;attempt<=5;attempt++){
    await f.choices().synchronize(f.peer().id);t.mock.timers.tick(31000);
    assert.equal(f.probeFrames(),Math.min(attempt,3));
  }
  assert.equal(f.choices().holdsDelivery(f.peer().id),true);
  assert.equal(f.choices().view(f.peer())?.state,'restoring');
  assert.equal(f.notices().length,0);
  f.reopenBroker();await f.choices().synchronize(f.peer().id);assert.equal(f.probes(),4);
  f.generation('reconnected');
  await f.choices().synchronize(f.peer().id);assert.equal(f.probes(),5);
  for(let attempt=0;attempt<3;attempt++){t.mock.timers.tick(31000);await f.choices().synchronize(f.peer().id);}
  assert.equal(f.probes(),7);assert.equal(f.probeFrames(),6);
  const relocated={...f.policy('never',2),file:path.join(f.base.cwd,'relocated.jsonl'),roots:['changed']};
  let openProbes=0;
  Object.assign(f.codex,{
    takeoverProbeGeneration:()=> 'reconnected',
    observeTakeoverPermission:async()=>f.policy('never',20),
    probeTakeoverPermission:async(_peer:unknown,_endpoint:unknown,_baseline:unknown,guard:()=>void,submitting:()=>void,_readOnly:boolean,_intent:unknown,ordered:()=>void)=>{
      guard();assert.equal(lifecycle(f.broker).isRestarting(f.peer().id),true);submitting();openProbes++;ordered();return relocated;
    },
    captureTakeoverPermission:async()=>relocated,
  });
  const opened=await f.broker.dispatch('open',{host:'codex',peer_id:f.peer().id,...await windowRequest()}) as {leaseId?:string};
  assert.ok(opened.leaseId);
  await f.choices().synchronize(f.peer().id);
  assert.equal(openProbes,1);assert.equal(f.probes(),7);assert.equal(f.writes(),1);
  assert.equal(f.choices().holdsDelivery(f.peer().id),false);
  const result=f.choices().view(f.peer());
  assert.equal(result?.error_code,'restore_verification_mismatch');
  assert.deepEqual(result?.actual_policy?.[0],{field:'approval_policy',value:'never'});
  await returnUnstarted(f.broker,f.peer(),opened.leaseId);
});

test('核对额度耗尽不发失败通知，状态在五分钟后说明暂缓，迟到证明只产生一次结果',async t=>{
  const f=setup(t),change=f.open(),id=f.peer().id;
  f.setCurrent(f.policy('never',20));await f.close();
  f.ambiguous();f.choices().decide(f.peer(),change.id,'restore');await f.choices().synchronize(id);
  const at=f.choices().hold(id)!.at;
  t.mock.timers.enable({apis:['Date'],now:at});
  const status=()=>permissionVisibility(f.choices().view(f.peer()),f.choices().hold(id),Date.now());
  for(const delay of [2000,8000,289999]){
    await f.choices().synchronize(id);t.mock.timers.tick(delay);
  }
  assert.equal(f.probeFrames(),3);assert.equal(status().bar,'');
  f.reopenBroker();t.mock.timers.tick(1);
  assert.equal(status().bar,'user');assert.equal(status().hint,'order');assert.equal(status().since,at);
  assert.equal(f.choices().decide(f.peer(),change.id,'restore').state,'restoring');
  assert.equal(f.notices().length,0);
  f.activeProbe(()=>f.policy('on-request',30));t.mock.timers.tick(10000);
  await f.choices().synchronize(id);await f.choices().synchronize(id);
  assert.equal(f.probeFrames(),3);assert.equal(f.probes(),4);assert.equal(f.writes(),1);
  assert.equal(status().bar,'');assert.equal(f.notices().length,1);
  assert.match(f.notices()[0]!.message,/original restored/);
});

for(const admitted of [false,true])test('升级前的失败通知在核验后结清，只有已领取的才需要更正 '+admitted,async t=>{
  const f=setup(t),change=f.open(),id=f.peer().id,key='takeoverPermission:'+id;
  f.setCurrent(f.policy('never',20));await f.close();
  f.ambiguous();f.choices().decide(f.peer(),change.id,'restore');await f.choices().synchronize(id);
  const state=f.store.setting<PermissionState>(key)!,flight=state.inFlight!,noticeId='old-failure';
  flight.choice.state='failed';flight.choice.error='restore_unconfirmed';
  flight.reported={pairId:f.pair.id,id:f.c.id,sessionId:f.c.sessionId!,noticeId};
  f.store.setSetting(key,state);
  f.delivery.enqueue(f.pair.id,f.c.id,{id:noticeId,source:'takeover_permission_result',state:'pending',message:'旧版提示',wake:false,
    subjectSession:{id,sessionId:f.peer().sessionId!},retainUntilReconciled:true});
  if(admitted)assert.ok(f.delivery.prepare(f.pair.id,f.c.id,noticeId));
  f.reopenBroker();assert.equal(f.choices().view(f.peer())?.state,'restoring');
  assert.equal(f.choices().view(f.peer())?.error_code,undefined);
  f.activeProbe(()=>f.policy('on-request',30));await f.choices().synchronize(id);
  assert.equal(f.delivery.get(f.pair.id,f.c.id,noticeId),undefined);
  assert.equal(f.choices().view(f.peer())?.correction,admitted?true:undefined);
  assert.equal(f.notices().length,1);assert.match(f.notices()[0]!.message,/original restored/);
});

for(const outcome of ['restored','restore_mismatch','restore_not_applied','native_error'] as const)
test('提交后换搭档按核对结果结算，仅未生效才向现任重新询问 '+outcome,async t=>{
  const f=setup(t),change=f.open();
  f.setCurrent(f.policy('never',20));await f.close();
  f.ambiguous();f.choices().decide(f.peer(),change.id,'restore');await f.choices().synchronize(f.peer().id);
  if(outcome==='native_error')f.receipts[0]!('-32001');
  f.store.unpair(f.pair.id);
  const replacement=f.store.register(registration('claude','new-permission-partner',{cwd:f.base.cwd}));
  const pair=f.store.pair(replacement.id,f.peer().id);
  await f.choices().synchronize(f.peer().id);
  assert.equal(f.delivery.peek(pair.id,replacement.id).length,0);
  f.activeProbe(()=>f.policy(outcome==='restored'?'on-request':outcome==='restore_mismatch'?'on-failure':'never',30));
  await f.choices().prepareOpen(f.peer().id);
  const notices=f.delivery.peek(pair.id,replacement.id),choice=f.choices().view(f.peer());
  assert.equal(choice?.change_id,change.id);
  assert.equal(f.choices().holdsDelivery(f.peer().id),false);
  if(outcome==='restore_not_applied'){
    assert.equal(notices.length,1);
    const result=notices[0]!;
    assert.equal(choice?.state,'pending');assert.equal(choice.error_code,undefined);
    assert.equal(result.source,'takeover_permission_change');assert.deepEqual(result.componentIds,[result.id]);
    assert.ok(result.id.endsWith(':new-permission-partner'));
    assert.ok(f.delivery.prepare(pair.id,replacement.id,result.id));
    await f.choices().synchronize(f.peer().id);
    assert.equal(f.delivery.peek(pair.id,replacement.id).length,0);
  }else{
    assert.equal(notices.length,0);
    assert.equal(choice?.state,outcome==='restored'?'restored':'failed');
    assert.equal(choice?.error_code,outcome==='restored'?undefined:outcome);
    if(outcome==='native_error')assert.equal(choice?.native_code,'-32001');
  }
  assert.equal(f.probeFrames(),0);assert.equal(f.writes(),1);
});

test('忙碌时可以取消尚未提交的权限恢复，保留现在的设置',async t=>{
  const f=setup(t),change=f.open();
  f.setCurrent(f.policy('never',20));await f.close();
  f.ready(false);f.choices().decide(f.peer(),change.id,'restore');
  assert.equal(f.choices().decide(f.peer(),change.id,'keep').state,'kept');
  f.ready(true);await f.choices().synchronize(f.peer().id);
  assert.equal(f.writes(),0);assert.equal(f.choices().holdsDelivery(f.peer().id),false);
});

test('失去原配对后保留闭窗选择给下一搭档，旧搭档排队的恢复不会写入',async t=>{
  const f=setup(t),change=f.open();
  f.store.unpair(f.pair.id);f.setCurrent(f.policy('never',20));await f.close();
  assert.equal(f.choices().view(f.peer())?.change_id,change.id);
  const next=f.store.pair(f.c.id,f.x.id);
  await f.choices().synchronize(f.peer().id);
  assert.equal(f.delivery.peek(next.id,f.c.id).length,1);
  let entered!:()=>void,resume!:()=>void;
  const started=new Promise<void>(resolve=>{entered=resolve;}),paused=new Promise<void>(resolve=>{resume=resolve;});
  f.preflight(()=>{entered();return paused;});
  f.choices().decide(f.peer(),change.id,'restore');
  const waiting=f.choices().synchronize(f.peer().id);await started;
  f.store.unpair(next.id);
  const replacement=f.store.pair(f.c.id,f.x.id);
  resume();await waiting;
  assert.equal(f.writes(),0);assert.equal(f.choices().view(f.peer())?.state,'pending');
  assert.equal(f.delivery.peek(replacement.id,f.c.id)[0]?.source,'takeover_permission_change');
});

test('同一配对换接收会话保留排队授权，未领取结果交给现任会话',async t=>{
  const f=setup(t),change=f.open();
  f.setCurrent(f.policy('never',20));await f.close();
  f.choices().decide(f.peer(),change.id,'restore');
  f.store.updatePeer(f.c.id,{sessionId:'next-permission-recipient'});
  f.reopenBroker();await f.choices().synchronize(f.peer().id);
  assert.equal(f.writes(),1);assert.equal(f.choices().view(f.peer())?.state,'restored');
  f.store.updatePeer(f.c.id,{sessionId:'later-permission-recipient'});
  const offer=f.delivery.peek(f.pair.id,f.c.id)[0]!;
  assert.equal(offer.source,'takeover_permission_result');
  assert.ok(f.delivery.prepare(f.pair.id,f.c.id,offer.id));
  assert.equal(f.delivery.peek(f.pair.id,f.c.id).length,0);
});

test('搭档换会话后同一差异仅重新提醒一次，作用范围改变时只可保留',async t=>{
  const f=setup(t),change=f.open();
  f.setCurrent({...f.policy('never',20),roots:[...f.base.roots,'added-root']});await f.close();
  const first=f.delivery.peek(f.pair.id,f.c.id)[0]!;
  assert.equal(f.choices().view(f.peer())?.restore_available,false);
  assert.equal(f.choices().view(f.peer())?.restore_unavailable_reason,'policy_changed');
  assert.throws(()=>f.choices().decide(f.peer(),change.id,'restore'),{code:'policy_changed'});
  f.store.updatePeer(f.c.id,{sessionId:'replacement-permission-recipient'});
  assert.equal(f.delivery.peek(f.pair.id,f.c.id).length,0);
  await f.choices().synchronize(f.peer().id);await f.choices().synchronize(f.peer().id);
  const offered=f.delivery.peek(f.pair.id,f.c.id);
  assert.equal(offered.length,1);assert.notEqual(offered[0]?.id,first.id);
  assert.equal(f.choices().view(f.peer())?.change_id,change.id);
});

test('重启只继承连续且仍有档案引用的权限证明，旧或收养租约不会生成新差异',async t=>{
  const f=setup(t);f.references([f.base]);
  f.open();f.setCurrent(f.policy('never',20));await f.close();
  f.open();f.setCurrent(f.policy('on-failure',30));await f.close();
  assert.deepEqual(f.choices().accepted(f.peer().id)?.previous.map(value=>value.policy.approval),['on-request','never']);
  const change=f.choices().view(f.peer())?.change_id;
  const legacy=f.takeovers.begin(f.peer(),f.endpoint());
  claimDirectWindow(f.store,f.takeovers,legacy,gate());
  f.setCurrent(f.policy('unknown-external',35));assert.equal(await f.takeovers.returned(f.peer().id,legacy.id),true);
  const original=f.endpoint(),peer=f.store.updatePeer(f.peer().id,{owner:'user'});
  const input=registration('codex',f.base.sessionId,{cwd:f.base.cwd,endpoint:{mode:'embedded',address:'',epoch:'user',configHome:f.base.cwd,pid:2147483647,procStart:'1'}});
  f.store.saveEndpoint({...input.endpoint,peerId:peer.id,active:true,seenAt:Date.now()});
  recordManagedAdoption(f.store,peer,input,original);
  const adopted=f.takeovers.get(f.peer().id)!;
  assert.equal(adopted.foreground?.pid,input.endpoint.pid);
  assert.equal(await lifecycle(f.broker).returnTakeover(peer.id,adopted.id),true);
  assert.equal(f.peer().owner,'nxbridge');
  await f.choices().synchronize(f.peer().id);
  assert.equal(f.choices().view(f.peer())?.change_id,change);
  assert.equal(f.choices().view(f.peer())?.state,'superseded');assert.equal(f.notices().length,0);
  f.open();f.setCurrent(f.policy('never',40));await f.close();
  assert.deepEqual(f.choices().accepted(f.peer().id)?.previous.map(value=>value.policy.approval),['unknown-external']);
});

test('搭档工具只让有效配对的独立窗口按变更编号结算原权限',async t=>{
  const f=setup(t),change=f.open();
  f.setCurrent(f.policy('never',20));await f.close();
  const binding=f.store.bindings.current(f.c.id),actor={host:'claude' as const,memberId:f.c.id,sessionId:f.c.sessionId!,callId:'permission-change',
    ...(binding?{binding:{key:binding.key,epoch:binding.epoch}}:{})};
  const invoke=(raw:object)=>f.broker.dispatch('partner.profile',raw) as Promise<{permission_change?:{change_id:string;state:string}}>;
  assert.equal((await invoke({actor})).permission_change?.change_id,change.id);
  await assert.rejects(invoke({host:'codex',change_id:change.id,action:'keep'}),{code:'invalid_arguments'});
  await assert.rejects(invoke({actor,change_id:change.id,action:'restore',model:'other'}),{code:'invalid_arguments'});
  await assert.rejects(invoke({actor:{...actor,via:'child'},change_id:change.id,action:'keep'}),{code:'subagent_denied'});
  assert.equal((await invoke({actor,change_id:change.id,action:'keep'})).permission_change?.state,'kept');
  assert.equal(f.notices().length,0);
  assert.equal(f.writes(),0);
});

for(const phase of ['open','closing','legacy','queued','submitted'] as const)test('配对权限不得传入升级后的房间 '+phase,async t=>{
  const f=setup(t),id=f.peer().id,change=f.open(),key='takeoverPermission:'+id;
  f.setCurrent(f.policy('never',20));
  if(phase!=='open'){
    f.readable(phase!=='closing');await f.close();
    if(phase==='legacy'){
      const state=f.store.setting<{choice:{subject?:unknown}}>(key)!;
      delete state.choice.subject;f.store.setSetting(key,state);
    }else if(phase!=='closing'){
      f.choices().decide(f.peer(),change.id,'restore',f.c);
      if(phase==='submitted'){f.ambiguous();await f.choices().synchronize(id);}
    }
  }
  const other=f.store.register(registration('agy','other'));
  f.store.rooms.promotePair(f.pair.id,other.id,f.store.rooms.room(f.pair.id)!.revision);
  if(phase==='open')await f.close();
  f.reopenBroker();f.readable(true);await f.choices().synchronize(id);
  assert.equal(f.choices().accepted(id)?.final.policy.approval,'never');
  assert.equal(f.choices().view(f.peer()),undefined);
  assert.throws(()=>f.choices().decide(f.peer(),change.id,'restore',other),{code:'permission_choice_changed'});
  if(phase==='submitted'){
    assert.ok(f.choices().holdsDelivery(id));
    f.activeProbe(()=>f.policy('on-request',30));await f.choices().prepareOpen(id);
    assert.equal(f.choices().holdsDelivery(id),false);
    assert.equal(f.choices().view(f.peer()),undefined);
  }
  assert.equal(f.writes(),phase==='submitted'?1:0);assert.equal(f.probeFrames(),0);
});

test('多成员房间的权限恢复跟随指定发起成员，重入后需要当前请求',async t=>{
  const f=setup(t),agy=f.store.register(registration('agy','room-agy'));
  f.store.rooms.promotePair(f.pair.id,agy.id,f.store.rooms.room(f.pair.id)!.revision);
  const change=f.open();
  f.setCurrent(f.policy('never',20));await f.close();
  assert.throws(()=>f.choices().decide(f.peer(),change.id,'restore'),{code:'permission_choice_changed'});
  f.ready(false);
  assert.equal(f.choices().decide(f.peer(),change.id,'restore',agy).state,'restore_pending');
  f.store.rooms.leave(f.pair.id,agy.id);
  f.store.rooms.join(f.pair.id,agy.id);
  f.ready(true);
  await f.choices().synchronize(f.peer().id);
  assert.equal(f.choices().view(f.peer())?.state,'pending');
  assert.equal(f.writes(),0);
  f.choices().decide(f.peer(),change.id,'restore',agy);
  await f.choices().synchronize(f.peer().id);
  assert.equal(f.choices().view(f.peer())?.state,'restored');
  assert.equal(f.writes(),1);
});

for(const phase of ['closing','queued','submitted'] as const)test('房间成员重入后只结清旧权限证据，不再次提出恢复选择 '+phase,async t=>{
  const f=setup(t),rooms=f.store.rooms;
  rooms.adoptPair(f.pair.id,rooms.room(f.pair.id)!.revision);
  const change=f.open(),id=f.peer().id;
  f.setCurrent(f.policy('never',20));f.readable(phase!=='closing');await f.close();
  if(phase!=='closing'){
    f.choices().decide(f.peer(),change.id,'restore',f.c);
    if(phase==='submitted'){f.ambiguous();await f.choices().synchronize(id);}
  }
  rooms.leave(f.pair.id,id);rooms.join(f.pair.id,id);
  f.reopenBroker();f.readable(true);await f.choices().synchronize(id);
  assert.equal(f.choices().accepted(id)?.final.policy.approval,'never');
  assert.equal(f.choices().view(f.peer()),undefined);
  assert.throws(()=>f.choices().decide(f.peer(),change.id,'restore',f.c),{code:'permission_choice_changed'});
  if(phase==='submitted'){
    assert.equal(f.choices().holdsDelivery(id),true);
    f.activeProbe(()=>f.policy('on-request',30));await f.choices().prepareOpen(id);
    assert.equal(f.choices().holdsDelivery(id),false);
    assert.equal(f.choices().view(f.peer()),undefined);
  }
  assert.equal(f.writes(),phase==='submitted'?1:0);assert.equal(f.probeFrames(),0);
});

for(const edge of ['目标离房','请求者离房后暂停','归属改变','会话改变','核对期间重入'])test('原资格丢失后巡检只核对旧意图 '+edge,async t=>{
  const f=setup(t),id=f.peer().id,rooms=f.store.rooms;
  rooms.adoptPair(f.pair.id,rooms.room(f.pair.id)!.revision);
  const change=f.open();
  f.setCurrent(f.policy('never',20));await f.close();
  f.ambiguous();f.choices().decide(f.peer(),change.id,'restore',f.c);await f.choices().synchronize(id);
  if(edge==='请求者离房后暂停'){rooms.leave(f.pair.id,f.c.id);rooms.setPaused(f.pair.id,true);}
  else if(edge==='归属改变')f.store.updatePeer(id,{owner:'user'});
  else if(edge==='会话改变')f.store.updatePeer(id,{sessionId:'new-session'});
  else rooms.leave(f.pair.id,id);
  const service=(f.broker as unknown as {takeoverPermissions:TakeoverPermissions}).takeoverPermissions;
  const reads:unknown[]=[];
  const probe:CodexAdapter['probeTakeoverPermission']=async(target,_endpoint,before,guard,_submit,readOnly,intent,ordered,detached)=>{
    guard();reads.push([target.sessionId,before.sessionId,intent?.before.offset,readOnly,detached]);
    if(edge==='核对期间重入'&&reads.length===1)rooms.join(f.pair.id,id);
    ordered!();return f.policy('on-request',30);
  };
  Object.assign(f.codex,{takeoverWriterExited:async()=>false,takeoverProbeGeneration:()=> 'original',probeTakeoverPermission:probe});
  assert.equal(service.hold(id)?.detached,true);
  await service.synchronize(id);
  if(edge==='核对期间重入'){
    assert.equal(service.holdsDelivery(id),true);
    await service.prepareOpen(id);
  }
  assert.deepEqual(reads,Array(edge==='核对期间重入'?2:1).fill([f.base.sessionId,f.base.sessionId,20,true,true]));
  assert.equal(service.view(f.peer()),undefined);assert.equal(service.holdsDelivery(id),false);assert.equal(f.writes(),1);
});

for(const edge of ['房间','成员','离房的成员'])test(edge+'暂停后沿用原订阅只读核对在途权限，未取得顺序证据前不结算',async t=>{
  const f=setup(t),id=f.peer().id,rooms=f.store.rooms;
  rooms.adoptPair(f.pair.id,rooms.room(f.pair.id)!.revision);
  const change=f.open();
  f.setCurrent(f.policy('never',20));await f.close();
  f.ambiguous();f.choices().decide(f.peer(),change.id,'restore',f.c);await f.choices().synchronize(id);
  if(edge==='房间')rooms.setPaused(f.pair.id,true);
  else{
    if(edge==='离房的成员')rooms.leave(f.pair.id,id);
    f.store.updatePeer(id,{state:'paused'});
  }
  const service=(f.broker as unknown as {takeoverPermissions:TakeoverPermissions}).takeoverPermissions;
  let reads=0;
  const probe:CodexAdapter['probeTakeoverPermission']=async(target,_,before,guard,_submit,readOnly,intent,ordered,original)=>{
    guard();reads++;assert.equal(target.sessionId,before.sessionId);assert.equal(intent?.before.offset,20);
    assert.equal(readOnly,true);assert.equal(original,true);
    if(reads===2)ordered!();
    return f.policy('on-request',30);
  };
  Object.assign(f.codex,{takeoverWriterExited:async()=>false,takeoverProbeGeneration:()=> 'original',probeTakeoverPermission:probe});
  t.mock.timers.enable({apis:['Date'],now:Date.now()});
  await service.synchronize(id);await service.synchronize(id);
  assert.equal(reads,1);assert.equal(service.holdsDelivery(id),true);
  t.mock.timers.tick(300_000);await service.synchronize(id);
  assert.equal(reads,2);assert.equal(service.holdsDelivery(id),false);assert.equal(f.writes(),1);
});

test('只读探测按宿主报告的原会话路径核对更新回执，不提交模型或权限设置',async t=>{
  const f=setup(t),id=f.base.sessionId,file=f.base.file,adapter=new CodexAdapter(f.broker.config,f.broker.home);
  t.after(()=>adapter.close());
  const row=(type:string,payload:unknown)=>JSON.stringify({type,payload})+'\n';
  const applied=(policy:string)=>row('event_msg',{type:'thread_settings_applied',thread_id:id,thread_settings:{
    approval_policy:policy,approvals_reviewer:'user',cwd:f.base.cwd,runtime_workspace_roots:f.base.roots,permission_profile:oldSandbox,
  }});
  writeFileSync(file,row('session_meta',{id})+applied('never'),'utf8');
  const before=(await readTakeoverPolicy(file,id)).evidence;
  let pathNow=file;
  t.mock.method(adapter as any,'idleTakeoverThread',async()=>({thread:{path:pathNow},id,beforeSend:()=>{},
    rpc:{request:()=>assert.fail('只读核对不应发送设置')}}));
  const probe=()=>adapter.probeTakeoverPermission(f.peer(),f.endpoint(),before,()=>{},()=>assert.fail('不应登记写入'),true);
  await assert.rejects(probe(),{code:'policy_unverified'});
  appendFileSync(file,applied('on-request'),'utf8');
  assert.equal((await probe()).policy.approval,'on-request');
  pathNow=path.join(f.broker.home,'other.jsonl');await assert.rejects(probe(),{code:'policy_unverified'});
});

test('命名权限跨原生代次核验实际定义，更新的轮次上下文使旧权限证据失效',async t=>{
  const f=setup(t),file=f.base.file,id=f.base.sessionId;
  const row=(type:string,payload:unknown)=>JSON.stringify({type,payload})+'\n';
  const applied=(model:string,approval:string)=>row('event_msg',{type:'thread_settings_applied',thread_id:id,thread_settings:{
    model,approval_policy:approval,approvals_reviewer:'user',cwd:f.base.cwd,runtime_workspace_roots:f.base.roots,active_permission_profile:{id:'before'},permission_profile:oldSandbox,
  }});
  writeFileSync(file,row('session_meta',{id})+applied('latest','on-request'),'utf8');
  const {evidence,profile}=await readTakeoverPolicy(file,id);

  appendFileSync(file,row('turn_context',{model:'latest',approval_policy:'never'}),'utf8');
  await assert.rejects(readTakeoverPolicy(file,id),{code:'policy_unverified'});
  appendFileSync(file,row('turn_context',{approval_policy:'on-request'}),'utf8');
  await assert.rejects(readTakeoverPolicy(file,id),{code:'policy_unverified'});
  appendFileSync(file,applied('latest','on-request'),'utf8');
  assert.ok((await readTakeoverPolicy(file,id)).evidence.offset>evidence.offset);
  let configured={description:null,extends:null,filesystem:{':root':'read',glob_scan_max_depth:null},network:{enabled:false,mode:null}};
  const rpc={request:async()=>({config:{permissions:{before:configured}}})} as unknown as RpcClient;
  evidence.named=await captureNamedTakeoverDefinition(rpc,evidence,profile);
  assert.ok(evidence.named);
  const changed={...evidence,policy:{...evidence.policy,active:null,sandbox:{type:'disabled'},approval:'never'}};
  assert.deepEqual(await takeoverRestoreArgs(rpc,evidence,changed),{approvalPolicy:'on-request',permissions:'before'});
  configured={...configured,filesystem:{...configured.filesystem,':root':'write'}};
  await assert.rejects(takeoverRestoreArgs(rpc,evidence,changed),{code:'policy_not_representable'});
  const inherited={...evidence,policy:{...evidence.policy,active:{id:':read-only',extends:'base'}}};
  await assert.rejects(takeoverRestoreArgs(rpc,inherited,changed),{code:'policy_not_representable'});
  assert.deepEqual(await takeoverRestoreArgs(rpc,inherited,{...inherited,policy:{...inherited.policy,approval:'never'}}),{approvalPolicy:'on-request'});
  const detail=takeoverPermissionFields(evidence.policy,{...evidence.policy,sandbox:{...oldSandbox,file_system:{type:'restricted',entries:[]}}});
  assert.equal(detail[0]?.detail_only,true);
});

test('闭窗已接受的降级只替换重启权限证明，仍检查不相关的会话设置',async t=>{
  const f=setup(t),file=f.base.file,id=f.base.sessionId;
  const row=(type:string,payload:unknown)=>JSON.stringify({type,payload})+'\n';
  const applied=(model:string,approvals:string)=>row('event_msg',{type:'thread_settings_applied',thread_id:id,thread_settings:{
    model,approval_policy:approvals,approvals_reviewer:'user',cwd:f.base.cwd,runtime_workspace_roots:f.base.roots,active_permission_profile:{id:'before'},permission_profile:oldSandbox,
  }});
  writeFileSync(file,row('session_meta',{id})+applied('saved','on-request'),'utf8');
  const original=await readTakeoverPolicy(file,id);
  appendFileSync(file,applied('saved','never'),'utf8');
  const {evidence:final}=await readTakeoverPolicy(file,id);
  await assert.rejects(verifyRestartProfileCurrent(original.profile,{exact:true}),{code:'restart_profile_changed'});
  const accepted={previous:[original.evidence],final};
  const adopted=await acceptedTakeoverProfile(original.profile,accepted);
  assert.equal(adopted.settings.approvalPolicy,'never');
  await verifyRestartProfileCurrent(adopted,{exact:true});
  appendFileSync(file,row('turn_context',{disabled_plugin_ids:['different']}),'utf8');
  await assert.rejects(verifyRestartProfileCurrent(await acceptedTakeoverProfile(original.profile,accepted),{exact:true,current:await readSessionProfile(file,id)}),{code:'restart_profile_changed'});
});
