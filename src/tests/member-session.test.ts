import assert from 'node:assert/strict';
import path from 'node:path';
import test,{type TestContext} from 'node:test';
import {Broker,type Adapters} from '../broker/coordinator.js';
import type {CodexHooks} from '../broker/lifecycle/codex-hooks.js';
import type {CodexDeliveryGate} from '../broker/delivery/codex-delivery-gate.js';
import {closeHostedWindow,SessionTransfers} from '../broker/recovery/session-hosting.js';
import type {Takeovers} from '../broker/recovery/takeover.js';
import {returnRemoteCustody} from '../broker/recovery/takeover-custody.js';
import {WindowRecovery} from '../broker/recovery/window-recovery.js';
import {DEFAULT_CONFIG} from '../config/defaults.js';
import {daemonRegistration} from '../hosts/codex/codex-daemon.js';
import {codexRuntimeRoute} from '../hosts/codex/codex-lineage.js';
import {Store} from '../storage/store.js';
import {WAKE_NOTICE,type Actor,type Peer} from '../types.js';
import {FakeAdapter} from './support/fake-adapter.js';
import {modelTraces} from './support/model-traces.js';
import {registration} from './support/registration.js';
import {claimDirectWindow} from './support/takeover-direct.js';
import {temporaryDirectory} from './support/temporary.js';

function windowInput(home:string,mode:'window'|'embedded'|'app-server'|'daemon'|'agy-foreground',pid=process.pid){
  if(mode==='daemon')return daemonRegistration({id:'A',cwd:process.cwd(),status:{type:'idle'}},
    {pid,procStart:'代次-'+pid,configHome:home,address:'共享'});
  const host=mode==='window'?'claude':mode==='agy-foreground'?'agy':'codex';
  return registration(host,'A',{endpoint:{
    mode:mode==='window'?'claude-inbox':mode,
    epoch:'端点-'+pid,address:'地址-'+pid,pid,procStart:'代次-'+pid,configHome:home,
    ...(mode==='app-server'?{runtimeId:'运行时-'+pid}:{}),
  }});
}

function server(t:TestContext){
  const {directory:home,cleanup}=temporaryDirectory();
  const open=()=>{
    const store=new Store(path.join(home,'nxbridge.db')),codex=new FakeAdapter();
    const broker=new Broker(store,{...DEFAULT_CONFIG,implicit:'never',codexHome:home,claudeHome:home},
      {codex,claude:new FakeAdapter()} as unknown as Adapters,home);
    const recovery=new WindowRecovery(store,async rows=>rows.map((_,i)=>i?'dead':'alive'),undefined,async()=>'dead');
    const services=broker as unknown as {takeovers:Takeovers;transfers:SessionTransfers;codexHooks:CodexHooks;codexDelivery:CodexDeliveryGate};
    return{store,broker,codex,recovery,services,home};
  };
  let active=open();
  const close=async()=>{await active.broker.stop();active.store.close();};
  t.after(async()=>{await close();await cleanup();});
  return{
    initial:active,
    async restart(){
      await close();active=open();
      await active.recovery.reconcileBindingsAtStartup();active.store.recover();
      return active;
    },
  };
}

function actor(store:Store,id:string):Actor{
  const peer=store.peer(id),lease=store.bindings.current(id);
  return{host:peer.host,sessionId:peer.sessionId!,memberId:id,callId:'本轮',
    ...(lease?{binding:{key:lease.key,epoch:lease.epoch}}:{})};
}

type Frame={host:Peer['host'];kind:'room'|'pair';owner:Peer['owner'];peer:Peer['state'];reason:string;session:number;fenced:boolean};
const runs=new Map(modelTraces<Frame>('memberLatches'));

for(const name of ['switch','legacyPause','legacyReplacement','interrupted','takeover','takeoverPause','release','verified'])
test('Quint 成员会话逐帧回放 '+name,async t=>{
  const frames=runs.get(name);assert.ok(frames);
  const fixture=server(t);
  let f=fixture.initial,now=Date.now();
  t.mock.method(Date,'now',()=>now);
  const initial=frames[0]!.state;
  let input=windowInput(f.home,initial.host==='claude'?'window':initial.owner==='user'?'embedded':'app-server');
  const {id}=f.store.register(input);
  if(initial.owner==='nxbridge')f.store.updatePeer(id,{owner:'nxbridge'});
  const other=f.store.register(registration(initial.host==='claude'?'codex':'claude','搭档'));
  if(initial.kind==='room')f.store.rooms.create([other.id,id]);
  else if(initial.host==='claude')f.store.pair(id,other.id);
  else f.store.pair(other.id,id);
  const seat=f.store.cooperationFor(id)!,first=actor(f.store,id),original=f.store.endpoint(id)!;
  const verified={memberId:id,membership:seat,sessionId:'A',runtimeId:original.runtimeId,endpoint:original.address};
  if(name==='release'){

    const {takeovers,transfers}=f.services,native={pid:83002,procStart:'已核实前台'};
    claimDirectWindow(f.store,takeovers,takeovers.begin(f.store.peer(id),original),native);
    t.mock.method(transfers as any,'observe',async()=>({verdict:'active',native,backendDead:false}));
  }
  for(const {event,state} of frames){
    const {store,broker,recovery,services,codex}=f;
    switch(event){
      case'window':case'embedded':case'app-server':break;
      case'begin':case'permission':case'legacyPaused':
        await broker.dispatch('peer.state',{actor:actor(store,id),state:event==='begin'?'busy':event==='permission'?'needsHuman':'paused'});break;
      case'interrupted':store.updatePeer(id,{state:'paused',pauseReason:'interrupted'});break;
      case'restartIncomplete':store.updatePeer(id,{state:'paused',pauseReason:'restart_incomplete'});break;
      case'clear':case'resume':
        input={...input,sessionId:event==='clear'?'B':'A',contextStart:true,contextReason:event==='clear'?'reset':'switch'};
        assert.equal((await recovery.register(input)).id,id);break;
      case'same':assert.equal(store.register(input).id,id);break;
      case'readySnapshot':assert.equal(store.register({...input,state:'ready'}).id,id);break;
      case'lateReady':await assert.rejects(broker.dispatch('peer.state',{actor:first,state:'ready'}),{code:'stale_context'});break;
      case'adapter':codex.emit('interrupted','A',original.address,'轮次',original);break;
      case'verifiedHook':case'synthetic':{
        const e=store.endpoint(id)!;
        const result=await broker.dispatch('hook',{actor:actor(store,id),session_id:'A',context_key:e.pid+':'+e.procStart+':A',
          hook_event_name:event==='synthetic'?'UserPromptSubmit':'Interrupt',turn_id:'轮次',prompt:event==='synthetic'?WAKE_NOTICE:undefined});
        if(event==='synthetic')assert.deepEqual(result,{continue:false});
        break;
      }
      case'offline':closeHostedWindow(store,store.peer(id));break;
      case'replaceWindow':case'takeover':
        input=windowInput(f.home,initial.host==='claude'?'window':'embedded',83001);
        assert.equal((await recovery.register(input)).id,id);break;
      case'release':await services.transfers.release(store.peer(id));break;
      case'brokerRestart':case'handoff':f=await fixture.restart();break;
      case'before':now+=299999;break;
      case'clockBack':now-=10000;break;
      case'ms':now++;break;
      case'sessionVerified':codex.emit('sessionVerified',verified);break;
      default:assert.fail(event);
    }
    const peer=f.store.peer(id),group=f.store.cooperationFor(id)!;
    assert.deepEqual([peer.host,peer.sessionId,peer.owner,peer.state,peer.pauseReason??'',group.kind,group.membershipId],
      [state.host,state.session===1?'A':'B',state.owner,state.peer,state.reason,state.kind,seat.membershipId],event);
    if(initial.owner==='nxbridge')assert.equal(f.services.codexDelivery.hold(peer)?.code==='restart_incomplete',state.fenced,event);
  }
});

for(const mode of ['window','embedded','agy-foreground'] as const)
test('新会话不沿用登记快照、活动时间或上一轮结果 '+mode,t=>{
  const {home,store}=server(t).initial,input=windowInput(home,mode);
  const peer=store.register(input),partner=store.register(registration(mode==='window'?'codex':'claude','搭档'));
  const group=store.rooms.create([peer.id,partner.id]);
  store.rooms.setPaused(group.id,true);
  for(const state of ['busy','needsHuman','paused'] as const){
    store.updatePeer(peer.id,{state,activityAt:123,...(state==='paused'?{pauseReason:'interrupted'}:{})});
    const changed=store.register({...input,state,sessionId:'新-'+state,contextStart:true});
    assert.equal(changed.id,peer.id);assert.equal(changed.state,'ready');
    assert.equal(changed.pauseReason,undefined);assert.equal(changed.activityAt,undefined);
    assert.equal(store.cooperationFor(peer.id)?.paused,true);
    assert.equal(store.register({...input,contextStart:true}).state,'ready');
  }
});

for(const state of ['busy','needsHuman','paused','interrupted'] as const)
test('临时窗口等待核验时发生的实际工作随租约归并，不发布中间就绪 '+state,async t=>{
  const {home,store,recovery}=server(t).initial;
  const source=store.register(windowInput(home,'app-server',93001)),partner=store.register(registration('claude','搭档'));
  store.pair(partner.id,source.id);
  store.updatePeer(source.id,{owner:'nxbridge',state:'paused',pauseReason:'restart_incomplete'});
  const input=windowInput(home,'embedded'),fresh=store.register(input);
  store.updatePeer(fresh.id,state==='interrupted'?{state:'paused',pauseReason:'interrupted'}:{state});
  const ready=t.mock.fn();store.onPeerReady=ready;
  const current=await recovery.register({...input,state:'ready'});
  assert.equal(current.id,source.id);assert.equal(current.owner,'user');assert.equal(store.getPeer(fresh.id),undefined);
  assert.equal(current.state,state==='interrupted'?'paused':state);
  assert.equal(current.pauseReason,state==='interrupted'?'interrupted':undefined);
  assert.equal(ready.mock.callCount(),0);
});

test('跨会话续接只接收合并窗口自己的中断与轮序，旧目标不提供轮次依据',t=>{
  const {home,store}=server(t).initial;
  const source=store.register(windowInput(home,'window',93002)),input=windowInput(home,'window');
  input.sessionId='B';
  const fresh=store.register(input);
  store.updatePeer(fresh.id,{state:'paused',pauseReason:'interrupted'});
  store.saveEndpoint({...store.endpoint(fresh.id)!,claudeTurnFloor:8});
  store.updatePeer(source.id,{state:'needsHuman'});
  const ready=t.mock.fn();store.onPeerReady=ready;
  const joined=store.adopt(source.id,input,fresh.id,{continuation:true});
  assert.equal(joined.state,'paused');assert.equal(joined.pauseReason,'interrupted');
  assert.equal(store.endpoint(joined.id)?.claudeTurnFloor,8);assert.equal(ready.mock.callCount(),0);
});

test('迟到的登记不得提交半次合并，新的登记仍能接续临时窗口工作',t=>{
  const {home,store}=server(t).initial;
  const old=store.register(windowInput(home,'app-server',93005)),input=windowInput(home,'embedded');
  store.deactivate(old.id);store.updatePeer(old.id,{state:'offline'});
  const now=Date.now(),fresh=store.register({...input,boundaryStartedAt:now});
  store.updatePeer(fresh.id,{state:'needsHuman'});
  const original=store.bindings.current(fresh.id)!;
  assert.throws(()=>store.adopt(old.id,{...input,boundaryStartedAt:now-1},fresh.id),{code:'stale_context'});
  assert.equal(store.peer(old.id).state,'offline');assert.equal(store.peer(fresh.id).state,'needsHuman');
  assert.deepEqual(store.bindings.current(fresh.id),original);assert.equal(store.bindings.current(old.id),undefined);
  assert.equal(store.adopt(old.id,{...input,boundaryStartedAt:now},fresh.id).state,'needsHuman');
  assert.equal(store.bindings.current(old.id)?.epoch,original.epoch);
});

function pendingRestart(t:TestContext){
  const fixture=server(t),{home,store}=fixture.initial,input=windowInput(home,'app-server',93003);
  const {id}=store.register(input),sender=store.register(registration('claude','搭档')),pair=store.pair(sender.id,id);
  const old=store.endpoint(id)!,source=codexRuntimeRoute(old);
  store.updatePeer(id,{owner:'nxbridge',state:'paused',pauseReason:'restart_incomplete'});
  const entry={peerId:id,sessionId:'A',source,held:true,phase:'stopping',submitted:true,requestId:'已提交',configHome:home,progress:'停止中'};
  store.setSetting('codexHookRestarts',{version:1,entries:[[JSON.stringify(source),entry]]});
  const pending=store.accept(pair,sender,'待投递','待投递'),uncertain=store.accept(pair,sender,'提交中','提交中');
  store.claim(uncertain.id);
  return{fixture,id,pending,uncertain,old};
}

for(const mode of ['embedded','daemon','app-server'] as const)
test('核实的用户窗口可以实际取件，旧重启请求与不明投递仍由原代次保管 '+mode,async t=>{
  const {fixture,id,pending,uncertain,old}=pendingRestart(t);
  let f=await fixture.restart();
  const current=()=>f.store.peer(id),hooks=()=>f.services.codexHooks;
  assert.equal(hooks().deliveryHold(id),'restart_incomplete');
  f.store.updatePeer(id,{owner:'user'});
  assert.equal(hooks().deliveryHold(id),'restart_incomplete','只有归属字段不证明用户窗口已就绪');
  f.store.updatePeer(id,{owner:'nxbridge'});
  const input=windowInput(f.home,mode),joined=await f.recovery.register(input);
  assert.equal(joined.id,id);assert.equal(joined.state,'ready');assert.equal(joined.owner,'user');

  f.store.updatePeer(id,{state:'paused',pauseReason:'restart_incomplete'});
  f=await fixture.restart();
  const {store,broker,services}=f,lease=services.takeovers.get(id)!;
  assert.equal(current().state,'ready');assert.equal(hooks().deliveryHold(id),undefined);
  assert.equal(services.codexDelivery.hold(current()),undefined);
  const active=store.endpoint(id)!;
  assert.notEqual(hooks().formationRuleHold(current(),false,active,true).code,'rules_restart_incomplete');
  assert.equal(hooks().formationRuleHold(current(),false,{...active,configHome:path.join(f.home,'另一个配置')},true).code,'rules_restart_incomplete');
  assert.equal(hooks().formationRuleHold(current(),false,old,true).code,'rules_restart_incomplete');
  assert.equal(store.message(uncertain.id).state,'unknown');
  const result=broker.receive(actor(store,id)) as {messages:{message_id:string}[]};
  assert.deepEqual(result.messages.map(value=>value.message_id),[pending.id]);
  assert.equal(store.message(uncertain.id).attempts,1);
  const before=current();assert.ok(returnRemoteCustody(store,lease,before));
  assert.equal(current().owner,'nxbridge');assert.equal(hooks().deliveryHold(id),'restart_incomplete');
  assert.equal(hooks().formationRuleHold(before,false,active,true).code,'rules_restart_incomplete');
});

test('同一后台换会话不沿用旧暂停，等待中的停止凭据只约束原会话',async t=>{
  const {fixture,id}=pendingRestart(t);
  const f=await fixture.restart();
  const other=f.store.updatePeer(id,{sessionId:'B'});
  assert.equal(other.state,'ready');assert.equal(other.pauseReason,undefined);
  await f.services.codexHooks.refresh();
  assert.equal(f.services.codexHooks.deliveryHold(id),undefined);
  assert.deepEqual(f.services.codexHooks.runtimeIssues([id]),[]);
  const next=await fixture.restart();
  next.store.updatePeer(id,{sessionId:'A'});
  assert.equal(next.services.codexHooks.deliveryHold(id),'restart_incomplete');
});

test('已提交停止后，临时接管和旧回执仍须等待，永久转交核实后可取件',async t=>{
  const {fixture,id,pending,old}=pendingRestart(t),f=await fixture.restart();
  const {store,services:{takeovers,transfers,codexHooks},codex}=f,native={pid:83006,procStart:'前台代次'};
  const peer=()=>store.peer(id);
  store.updatePeer(id,{state:'ready'});
  claimDirectWindow(store,takeovers,takeovers.begin(peer(),old),native);
  store.updatePeer(id,{state:'paused',pauseReason:'restart_incomplete'});
  const receipt={memberId:id,membership:store.cooperationFor(id),sessionId:'A',runtimeId:old.runtimeId,endpoint:old.address};
  codex.emit('sessionVerified',receipt);
  assert.equal(peer().pauseReason,'restart_incomplete');assert.equal(codexHooks.deliveryHold(id),'restart_incomplete');
  let verified=false;
  t.mock.method(transfers as any,'observe',async()=>verified?{verdict:'active',native,backendDead:false}:{verdict:'unknown'});
  await assert.rejects(transfers.release(peer()),{code:'holder_unknown'});
  verified=true;store.updatePeer(id,{state:'paused',pauseReason:'interrupted'});
  await assert.rejects(transfers.release(peer()),{code:'holder_unknown'});
  assert.equal(peer().owner,'nxbridge');assert.equal(peer().pauseReason,'interrupted');
  store.updatePeer(id,{state:'paused',pauseReason:'restart_incomplete'});
  await transfers.release(peer());
  assert.equal(peer().owner,'user');assert.equal(peer().state,'ready');assert.equal(codexHooks.deliveryHold(id),undefined);

  store.setSetting('takeover:'+id,null);
  const next=await fixture.restart();
  next.codex.emit('sessionVerified',receipt);
  assert.equal(next.services.codexDelivery.hold(next.store.peer(id)),undefined);
  const result=next.broker.receive(actor(next.store,id)) as {messages:{message_id:string}[]};
  assert.deepEqual(result.messages.map(value=>value.message_id),[pending.id]);
  next.store.saveEndpoint({...old,procStart:'同一 PID 的新代次'});
  assert.equal(next.services.codexHooks.deliveryHold(id),'restart_incomplete');
});

test('旧桥接进程退出而原生进程仍然存活时，不能夺取原成员',async t=>{
  const {fixture,id,old}=pendingRestart(t),f=await fixture.restart();
  f.store.saveEndpoint({...old,native:{pid:93006,procStart:'在用'}});
  const recovery=new WindowRecovery(f.store,async rows=>rows.map(row=>row.pid===old.pid?'dead':'alive'));
  const fresh=await recovery.register(windowInput(f.home,'embedded'));
  assert.notEqual(fresh.id,id);assert.equal(f.store.peer(id).owner,'nxbridge');
  assert.equal(f.store.peer(id).pauseReason,'restart_incomplete');
});

test('接管探测遗漏持有者时保留原资格，不以空缺当作进程已退出',async t=>{
  const {fixture,id,old}=pendingRestart(t),f=await fixture.restart();
  f.store.saveEndpoint({...old,epoch:'旧观察',pid:93004,procStart:'另一代',active:false});
  const recovery=new WindowRecovery(f.store,async()=>['alive','dead']);
  const fresh=await recovery.register(windowInput(f.home,'embedded'));
  assert.notEqual(fresh.id,id);assert.equal(f.store.peer(id).owner,'nxbridge');
  assert.equal(f.store.peer(id).pauseReason,'restart_incomplete');
  assert.equal(f.services.codexHooks.deliveryHold(id),'restart_incomplete');
});
