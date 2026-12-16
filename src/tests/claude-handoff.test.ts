import test from 'node:test';
import assert from 'node:assert/strict';
import {existsSync} from 'node:fs';
import path from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {ensureHome} from '../ipc/home.js';
import {atomicJson} from '../shared/files.js';
import {ipcAddress} from '../shared/local-paths.js';
import { listenBroker } from '../ipc/ipc.js';
import { claudeChild, claudeChildFile, claudeChildGeneration, type ClaudeChildRecord } from '../hosts/claude/claude-child.js';
import {gatedWindow} from '../hosts/window-gate.js';
import type {WindowProcess} from '../hosts/takeover-window.js';
import { Broker, type Adapters } from '../broker/coordinator.js';
import { Store } from '../storage/store.js';
import {DEFAULT_CONFIG} from '../config/defaults.js';
import { FakeAdapter } from './support/fake-adapter.js';
import { registration } from './support/registration.js';
import { temporary } from './support/temporary.js';
import {overrideEnvironment} from './support/environment.js';
import {windowRequest} from './support/takeover-controller.js';
import {claimDirectWindow} from './support/takeover-direct.js';
import { Takeovers } from '../broker/recovery/takeover.js';
import type { ProcessIdentity } from '../process/process.js';
import {containerCompletionFile} from '../process/owned-processes.js';
import { WindowRecovery } from '../broker/recovery/window-recovery.js';
import { fixture,lifecycle } from './support/broker-fixture.js';

test('接管原生后代登记复用原租约，外国代次和配置目录不能借同会话接管',async t=>{
  const store=new Store(':memory:');t.after(()=>store.close());
  const home=temporary(t),prior=registration('claude','leased',{endpoint:{mode:'claude-inbox',address:'old-inbox',epoch:'old',pid:10,procStart:'old',configHome:home}}),c=store.register(prior),x=store.register(registration('codex','sender'));
  const pair=store.pair(c.id,x.id);store.updatePeer(c.id,{owner:'nxbridge'});const message=store.accept(pair,x,'接管期间的原消息','saved');
  let generation='wrapper',chain:ProcessIdentity[]=[];
  const takeovers=new Takeovers(store,undefined,undefined,undefined,undefined,async()=>chain),lease=takeovers.begin(store.peer(c.id),store.endpoint(c.id),'handoff');
  takeovers.claim(c.id,lease.id,{pid:20,procStart:generation});
  const input={...prior,endpoint:{...prior.endpoint,pid:30,procStart:'native',epoch:'new',address:'new-inbox'}};
  chain=[{pid:30,startedAt:'native',name:'claude'},{pid:20,startedAt:'foreign',name:'wrapper'}] as ProcessIdentity[];
  assert.equal(await takeovers.registration(input),undefined);assert.equal(store.endpoint(c.id)?.epoch,'old');
  assert.equal(await takeovers.registration({...input,endpoint:{...input.endpoint,configHome:home+'-other'}}),undefined);
  chain[1]!.startedAt=generation;const restored=await takeovers.registration(input);
  assert.equal(restored?.id,c.id);assert.equal(restored?.owner,'nxbridge');assert.equal(takeovers.get(c.id)?.id,lease.id);assert.equal(takeovers.get(c.id)?.foreground?.pid,20);assert.equal(store.pairFor(c.id)?.id,pair.id);assert.equal(store.message(message.id).attempts,0);assert.equal(store.message(message.id).state,'accepted');
});

test('远程附着不接纳前台窗口，后台重登记与子进程同窗口心跳不查询祖先',async t=>{
  t.mock.timers.enable({apis:['Date'],now:1000000});
  const {store,broker,codex}=fixture(t,{implicit:'on-demand',compatibilityWake:'strict'}),home=temporary(t);
  const other=store.register(registration('codex','other-window',{endpoint:{mode:'embedded',processKind:'foreground',address:'',
    epoch:'other-window',pid:50,procStart:'other-generation',configHome:home}}));
  const input=registration('claude','remote',{endpoint:{mode:'claude-inbox',address:'background',epoch:'background',pid:10,procStart:'background',configHome:home}}),c=store.register(input),x=store.register(registration('codex','sender'));
  const pair=store.pair(c.id,x.id),saved=store.accept(pair,x,'原配对的待发消息','saved');store.updatePeer(c.id,{owner:'nxbridge'});
  let lookups=0;const takeovers=new Takeovers(store,undefined,undefined,undefined,undefined,async()=>{lookups++;return[];}),windows=new WindowRecovery(store,async values=>values.map(()=>'alive'));
  const remote=takeovers.begin(store.peer(c.id),store.endpoint(c.id),undefined,{pid:20,procStart:'attach'});
  assert.equal(await takeovers.registration(input),undefined);assert.equal((await windows.register(input)).id,c.id);
  const attach={...input,endpoint:{...input.endpoint,pid:30,procStart:'attach-native',epoch:'attach',address:'attach'}};
  assert.equal(await takeovers.registration(attach),undefined);
  const foreign=await windows.register(attach);assert.notEqual(foreign.id,c.id);assert.equal((windows.status(foreign.id) as {state:string}).state,'verifying');
  assert.equal(store.bindings.current(c.id)?.pid,10);assert.equal(store.endpoint(c.id)?.epoch,'background');assert.equal(takeovers.get(c.id)?.id,remote.id);
  store.setSetting('takeover:'+c.id,null);const child=takeovers.begin(store.peer(c.id),store.endpoint(c.id),'handoff',{pid:20,procStart:'wrapper'});
  assert.equal(await takeovers.registration(input),undefined);assert.equal(lookups,0);assert.equal(takeovers.get(c.id)?.id,child.id);
  const stoppedBackground=new WindowRecovery(store,async values=>values.map(value=>value.pid===10?'dead':'alive'));
  const resumed={...attach,endpoint:{...attach.endpoint,pid:40,procStart:'foreign-resume',epoch:'foreign-resume',address:'foreign-resume'}};
  Object.assign(broker,{takeovers,windowRecovery:stoppedBackground});
  const fresh=await broker.dispatch('register',resumed) as {id:string;binding:{key:string;epoch:string}};
  assert.notEqual(fresh.id,c.id);assert.equal(lookups,1);
  assert.equal((stoppedBackground.status(fresh.id) as {state:string}).state,'verifying');
  const actor={host:'claude' as const,memberId:fresh.id,sessionId:resumed.sessionId,binding:fresh.binding,callId:'initial-send'};
  const held=await broker.dispatch('send',{actor,message:'待核验的消息'}) as {status:string;selection_id:string;persisted:boolean;proof_deadline:number;allowed_actions:string[]};
  assert.equal(held.status,'lineage_held');assert.equal(held.persisted,true);assert.deepEqual(held.allowed_actions,['cancel']);

  t.mock.timers.tick(held.proof_deadline-Date.now());
  await stoppedBackground.retry(()=>assert.fail('未核验的草稿不得自动发送'));
  const heartbeat=await broker.dispatch('register',resumed) as {id:string};
  assert.equal(heartbeat.id,fresh.id);
  assert.equal((stoppedBackground.status(fresh.id) as {state:string}).state,'needs_choice');
  const sendActor={...actor,callId:'next-send'};
  const choice=await broker.dispatch('send',{actor:sendActor,message:'只按用户选择投递的消息'}) as {status:string;selection_id:string;allowed_actions:string[];candidates:{member_id:string;key:string}[]};
  assert.equal(choice.status,'selection_required');assert.deepEqual(choice.allowed_actions,['choose','create','cancel']);
  assert.deepEqual(choice.candidates.map(candidate=>candidate.member_id),[other.id]);
  assert.deepEqual(await broker.dispatch('pair.selection.resolve',{actor:sendActor,selection_id:choice.selection_id}),choice);
  await assert.rejects(broker.dispatch('pair.selection.commit',{actor,selection_id:held.selection_id,action:'create'}),{code:'lineage_choice'});
  const selected=await broker.dispatch('pair.selection.commit',{actor:sendActor,selection_id:choice.selection_id,key:choice.candidates[0]!.key}) as {message_id:string};
  assert.equal(store.pairFor(fresh.id)?.codex,other.id);assert.equal(store.message(selected.message_id).to,other.id);
  assert.equal((await broker.dispatch('send',{actor:sendActor,message:'只按用户选择投递的消息'}) as {message_id:string}).message_id,selected.message_id);
  await assert.rejects(broker.dispatch('send',{actor,message:'待核验的消息'}),{code:'selection_expired'});
  assert.equal(takeovers.get(c.id)?.id,child.id);assert.equal(store.peer(c.id).owner,'nxbridge');assert.equal(store.pairFor(c.id)?.id,pair.id);
  assert.equal(store.endpoint(c.id)?.epoch,'background');assert.equal(store.setting('managedSessionConflict:'+c.id),undefined);
  assert.deepEqual(store.message(saved.id),saved);assert.equal(store.messages().length,2);assert.equal(codex.created.length,0);
});

test('接管核验等待期间归还后回到普通登记，换租约或换持有者不能借用旧证明',async t=>{
  const store=new Store(':memory:');t.after(()=>store.close());const home=temporary(t),input=registration('claude','race',{endpoint:{mode:'claude-inbox',address:'background',epoch:'background',pid:10,procStart:'background',configHome:home}}),c=store.register(input),x=store.register(registration('codex','sender'));
  store.pair(c.id,x.id);store.updatePeer(c.id,{owner:'nxbridge'});
  let during=()=>{};const takeovers=new Takeovers(store,undefined,undefined,undefined,undefined,async()=>{during();return[{pid:30,startedAt:'native'},{pid:20,startedAt:'wrapper'}] as ProcessIdentity[];});
  const native={...input,endpoint:{...input.endpoint,pid:30,procStart:'native',epoch:'foreground',address:'foreground'}};
  let lease=takeovers.begin(store.peer(c.id),store.endpoint(c.id),'handoff',{pid:20,procStart:'wrapper'});
  const options:{afterReturn?:()=>void}={};
  during=()=>store.setSetting('takeover:'+c.id,null);assert.equal(await takeovers.registration(native,options),undefined);
  assert.ok(options.afterReturn);
  const recovery=new WindowRecovery(store,async rows=>{
    store.setSetting('takeoverAsserted:'+c.id,{sessionId:c.sessionId,id:lease.id});
    return rows.map(row=>row.pid===30?'alive':'dead');
  });
  await assert.rejects(recovery.register(native,options),{code:'session_changed'});
  store.setSetting('takeoverAsserted:'+c.id,null);
  lease=takeovers.begin(store.peer(c.id),store.endpoint(c.id),'handoff',{pid:20,procStart:'wrapper'});
  assert.throws(options.afterReturn,{code:'session_changed'});
  during=()=>store.setSetting('takeover:'+c.id,{...lease,id:'replacement'});await assert.rejects(takeovers.registration(native),{code:'session_changed'});
  store.setSetting('takeover:'+c.id,lease);during=()=>takeovers.claim(c.id,lease.id,{pid:40,procStart:'other'});await assert.rejects(takeovers.registration(native),{code:'foreground_active'});
  assert.equal(store.bindings.current(c.id)?.pid,10);assert.equal(store.peer(c.id).owner,'nxbridge');
});

test('托管接管拒绝忙碌轮并保留消息，陈旧 SessionEnd 不归还活窗口，核验退出后归还原成员',async t=>{
  const home=temporary(t);await ensureHome(home);const store=new Store(':memory:'),codex=new FakeAdapter(),claude=new FakeAdapter();
  t.after(overrideEnvironment({NXBRIDGE_HOME:home,
    ...(!process.env.NXBRIDGE_TEST_SCOPE||!process.env.NXBRIDGE_PROCESS_REGISTRY?{NXBRIDGE_PROCESS_REGISTRY:path.join(home,'registry')}:{})}));
  claude.discover=async id=>({...registration('claude',id),state:undefined});
  const broker=new Broker(store,DEFAULT_CONFIG,{codex,claude} as unknown as Adapters,home);
  const takeovers=(broker as unknown as {takeovers:Takeovers}).takeovers;
  const c=store.register(registration('claude','child')),x=store.register(registration('codex','sender'));store.pair(c.id,x.id);store.updatePeer(c.id,{owner:'nxbridge',state:'busy'});
  const record:ClaudeChildRecord={version:1,peerId:c.id,sessionId:'child',cwd:c.cwd,address:ipcAddress(home),phase:'active',hasSession:true,updatedAt:Date.now(),health:{turnId:'old',lastProgressAt:1,lastEventAt:1,state:'ready',tools:[]}};
  atomicJson(claudeChildFile(home,c.id),record);const server=await listenBroker(home,async()=>record);t.after(async()=>{await broker.stop();await server.close();store.close();});
  const request={host:'claude',...await windowRequest()};
  await assert.rejects(broker.dispatch('open',{host:'claude',interrupt:true}),{code:'window_gate_unavailable'});
  await assert.rejects(broker.dispatch('open',request),{code:'claude_turn_busy'});
  const handoff=await broker.dispatch('open',{...request,interrupt:true}) as {mode:string;window_gate:boolean;handoffId:string;leaseId:string};
  assert.equal(handoff.mode,'child');assert.equal(handoff.window_gate,true);assert.equal(claudeChild(home,c.id)?.phase,'handoff');
  const target={peer_id:c.id,session_id:'child',handoff_id:handoff.handoffId,lease_id:handoff.leaseId};
  assert.deepEqual(await broker.dispatch('open.return',{...target,foreground_outcome:'not_started'}),{returned:false});
  const actor={host:'codex' as const,sessionId:'sender',callId:'held'},sent=broker.send({actor,message:'接管期间保留'}) as any;await broker.pump();
  assert.equal(store.message(sent.message_id).state,'accepted');assert.equal(store.message(sent.message_id).attempts,0);assert.equal(claude.woken.length,0);
  await assert.rejects(broker.dispatch('open',request),{code:'foreground_active'});
  await assert.rejects(broker.dispatch('open.claim',{...target,foreground:request.controller,window_mode:'direct'}),{code:'foreground_active'});

  const code=await gatedWindow(process.execPath,['-e',''],home,process.env,home,handoff.leaseId,async(foreground,windows_job)=>{
    await broker.dispatch('open.claim',{...target,foreground,windows_job,window_mode:process.platform==='win32'?'opaque':'direct'});
    assert.equal(store.peer(c.id).owner,'nxbridge');
    await broker.dispatch('peer.state',{actor:{host:'claude',sessionId:'child',callId:'end'},state:'offline'});
    assert.deepEqual(await broker.dispatch('open.return',{...target,foreground_outcome:'ended'}),{returned:false});
    assert.deepEqual(await broker.dispatch('open.return',{...target,window_report:{controller:request.controller,outcome:'not_started'}}),{returned:false});
    assert.equal(takeovers.get(c.id)?.id,handoff.leaseId);assert.equal(claudeChild(home,c.id)?.phase,'user');
  });
  assert.equal(code,0);
  if(process.platform==='win32'){
    const done=containerCompletionFile(home,handoff.leaseId),until=Date.now()+6000;
    while(!existsSync(done)){assert.ok(Date.now()<until,'接管窗口所属 Job 未完成');await delay(40);}
  }
  const original=claudeChild(home,c.id)!,changed={...original,launchId:'another-generation'};
  atomicJson(claudeChildFile(home,c.id),changed);
  await assert.rejects(broker.dispatch('open.return',target),{code:'handoff_changed'});
  assert.deepEqual(claudeChild(home,c.id),changed);
  assert.equal(takeovers.get(c.id)?.id,handoff.leaseId);
  assert.equal(takeovers.get(c.id)?.wait?.reason,'settleFailed');
  atomicJson(claudeChildFile(home,c.id),original);
  assert.deepEqual(await broker.dispatch('open.return',target),{returned:true});assert.equal(store.currentPair()?.paused,false);assert.equal(claudeChild(home,c.id)?.phase,'stopped');
  assert.equal(takeovers.get(c.id),undefined);
  assert.equal(store.currentPair()?.claude,c.id);assert.equal(store.peer(c.id).sessionId,'child');
});

for(const replay of [false,true])test('停止提交后协调器重启，等原代次确认交接才结清未发给启动器的租约：'+(replay?'补交退出证据':'无原生代次'),async t=>{
  const home=temporary(t);await ensureHome(home);
  const store=new Store(':memory:'),c=store.register(registration('claude','child')),x=store.register(registration('codex','sender'));
  const pair=store.pair(c.id,x.id),peer=store.updatePeer(c.id,{owner:'nxbridge'});
  const native={pid:2147483647,startedAt:'1',parentPid:1,name:'原后台'};
  const endpoint={...store.endpoint(c.id)!,pid:native.pid,procStart:native.startedAt};
  store.saveEndpoint(endpoint);
  const copy=store.rooms.deliveryFor(store.accept(pair,x,'交接前的消息','交接前').id,c.id)!;
  assert.ok(store.rooms.claim(copy,endpoint.epoch));store.transition(copy.messageId,'unknown');
  const record:ClaudeChildRecord={version:1,peerId:c.id,sessionId:'child',cwd:c.cwd,address:ipcAddress(home),phase:'active',hasSession:true,native:replay?native:undefined,updatedAt:Date.now()};
  const file=claudeChildFile(home,c.id);atomicJson(file,record);
  const takeovers=new Takeovers(store),lease=takeovers.beginClaude(peer,'stop',undefined,claudeChildGeneration(record));
  const broker=new Broker(store,DEFAULT_CONFIG,{codex:new FakeAdapter(),claude:new FakeAdapter()} as unknown as Adapters,home);
  t.after(async()=>{await broker.stop();store.close();});
  const check=()=>broker.dispatch('open.return',{peer_id:c.id,session_id:'child',lease_id:lease.id,foreground_outcome:'ended'});
  assert.throws(()=>takeovers.claim(peer.id,lease.id,{pid:1,procStart:'early'}),{code:'foreground_active'});
  assert.deepEqual(await check(),{returned:false});
  assert.equal(takeovers.get(peer.id)?.wait?.reason,'stopping');
  assert.equal(claudeChild(home,c.id)?.phase,'active');
  atomicJson(file,{...record,phase:'handoff',handoffId:'stop'});
  let stopped:ClaudeChildRecord|undefined;
  if(replay){
    store.deactivate(c.id);
    const fail=t.mock.method(store.rooms,'recordClosedGeneration',()=>{throw Error('模拟文件提交后数据库写入失败');});
    await assert.rejects(check(),/模拟文件提交后数据库写入失败/);
    stopped=claudeChild(home,c.id);assert.equal(stopped?.phase,'stopped');
    assert.equal(takeovers.get(peer.id)?.id,lease.id);assert.equal(takeovers.get(peer.id)?.wait?.reason,'settleFailed');
    assert.equal(store.pairPendingCount(pair.id),1);
    fail.mock.restore();
  }
  assert.deepEqual(await check(),{returned:true});
  assert.equal(takeovers.get(peer.id),undefined);
  if(stopped)assert.deepEqual(claudeChild(home,c.id),stopped);
  assert.equal(store.pairPendingCount(pair.id),replay?0:1);
  assert.equal(store.message(copy.messageId).state,'unknown');
  assert.equal(claudeChild(home,c.id)?.phase,'stopped');
  assert.equal(store.peer(c.id).state,'offline');
});

test('前台归还前原端点已停用，确认原代次退出只结算原窗口的未知消息',async t=>{
  const {store,c,x,broker}=fixture(t),pair=store.pair(c.id,x.id),peer=store.updatePeer(c.id,{owner:'nxbridge'});
  await ensureHome(broker.home);
  const original=store.endpoint(c.id)!,binding=store.bindings.current(c.id)!;
  const foreground={pid:2147483647,startedAt:'1'},handoffId='已交接的窗口';
  store.saveEndpoint({...original,pid:foreground.pid,procStart:foreground.startedAt});
  store.bindings.save({...binding,pid:foreground.pid,procStart:foreground.startedAt});
  const takeovers=new Takeovers(store),lease=takeovers.begin(peer,undefined,handoffId);
  claimDirectWindow(store,takeovers,lease,{pid:foreground.pid,procStart:foreground.startedAt});
  atomicJson(claudeChildFile(broker.home,c.id),{version:1,peerId:c.id,sessionId:c.sessionId!,cwd:c.cwd,
    address:'child',phase:'stopped',hasSession:true,updatedAt:Date.now(),foreground,handoffId} satisfies ClaudeChildRecord);
  const message=store.accept(pair,x,'接管前已提交','前台归还');
  assert.ok(store.claim(message.id));store.transition(message.id,'unknown');
  store.deactivate(c.id,original.epoch);
  const next=store.bindings.activate({host:'claude',configHome:broker.home,pid:process.pid,procStart:'新窗口'},c.id,c.sessionId!,'新窗口');
  store.saveEndpoint({...original,epoch:'新端点',bindingEpoch:next.epoch,pid:next.pid,procStart:next.procStart});
  assert.equal(store.pairPendingCount(pair.id),1);
  assert.equal(await lifecycle(broker).returnTakeover(c.id,lease.id),true);
  assert.equal(store.endpoint(c.id)?.epoch,'新端点');
  assert.equal(store.bindings.current(c.id)?.epoch,next.epoch);
  assert.equal(store.pairPendingCount(pair.id),0);
  assert.equal(store.message(message.id).state,'unknown');
});

test('只关接管窗口不能结清后台，确认后台退出时保留共用绑定的另一端点',async t=>{
  const {store,c,x,broker}=fixture(t),pair=store.pair(c.id,x.id),peer=store.updatePeer(c.id,{owner:'nxbridge'});
  const original=store.endpoint(c.id)!,binding=store.bindings.current(c.id)!;
  const takeovers=(broker as unknown as {takeovers:Takeovers}).takeovers;
  const claim=(epoch:string)=>{
    const message=store.accept(pair,x,'接管期间的消息',epoch),copy=store.rooms.deliveryFor(message.id,c.id)!;
    assert.ok(store.rooms.claim(copy,epoch));store.transition(copy.messageId,'unknown');return message.id;
  };
  const first=claim(original.epoch),shared=claim(binding.epoch);
  const foreground={pid:20,procStart:'接管窗口'};
  let server:'alive'|'dead'='alive',windowState:'unknown'|'dead'='unknown';
  t.mock.method(takeovers as any,'probe',async(values:WindowProcess[])=>values.map(({pid,procStart})=>
    pid===original.pid&&procStart===original.procStart?server:
    pid===foreground.pid&&procStart===foreground.procStart?windowState:'unknown'));
  const open=()=>{
    const lease=takeovers.begin(peer,original);
    claimDirectWindow(store,takeovers,lease,foreground);return lease;
  };
  const pending=open();
  assert.equal(await lifecycle(broker).returnTakeover(c.id,pending.id,'ended'),false);
  assert.equal(takeovers.get(c.id)?.id,pending.id);
  windowState='dead';
  assert.equal(await lifecycle(broker).returnTakeover(c.id,pending.id),true);
  assert.equal(store.pairPendingCount(pair.id),2);
  const lease=open();
  store.deactivate(c.id,original.epoch);
  store.saveEndpoint({...original,epoch:'共享绑定的端点'});
  server='dead';
  assert.equal(await lifecycle(broker).returnTakeover(c.id,lease.id),true);
  assert.equal(store.endpoint(c.id)?.epoch,'共享绑定的端点');
  assert.equal(store.bindings.current(c.id)?.epoch,binding.epoch);
  assert.equal(store.pairPendingCount(pair.id),1);
  assert.equal(store.oldestOutgoing(x.id,Date.now())?.id,shared);
  assert.equal(store.message(first).state,'unknown');
});
