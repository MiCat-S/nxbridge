import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { Store } from '../storage/store.js';
import { WindowRecovery } from '../broker/recovery/window-recovery.js';
import {DEFAULT_CONFIG} from '../config/defaults.js';
import {type Actor,type Host} from '../types.js';
import type { CodexAdapter } from '../hosts/codex/adapter.js';
import { fixture, lifecycle } from './support/broker-fixture.js';
import { registration } from './support/registration.js';
import { temporaryAlias,temporaryDirectory } from './support/temporary.js';
import { pairLoss } from '../broker/pairing/pair-loss.js';
import { normalizedHome,windowKey } from '../integration/hooks/session-bindings.js';
import {registerSchema} from '../broker/requests/contracts.js';
import { writeHosting } from '../broker/recovery/session-hosting.js';
import { registerPendingCodex } from '../broker/pending-windows.js';
import { returnRemoteCustody } from '../broker/recovery/takeover-custody.js';
import type { Takeover } from '../broker/recovery/takeover.js';
import type { PermissionState } from '../broker/recovery/takeover-permission-state.js';
import type { TakeoverRestoreIntent } from '../hosts/takeover-permission.js';
import { permissionReplay } from './support/permission-replay.js';

for(const archived of [false,true])test(`新窗口跨配置目录在应用内恢复历史：接续原成员及${archived?'断开事实':'原配对'}，不悄悄新建搭档`,async t=>{
  const {store,broker,codex}=fixture(t,{implicit:'on-demand'}),c=store.register(window('claude','original-conversation',10,'slot-003')),x=store.register(window('codex','original-partner',11)),pair=store.pair(c.id,x.id);
  if(archived)store.unpair(pair.id,{reason:'broker_shutdown'});
  const recovery=new WindowRecovery(store,async()=>['alive','dead']);(broker as any).windowRecovery=recovery;
  const provisional=await recovery.register(window('claude','new-conversation',20,'slot-017'));
  const resumed=await recovery.register({...window('claude','original-conversation',20,'slot-017'),contextStart:true,contextReason:'switch'});
  assert.equal(resumed.id,c.id);assert.equal(store.peers().some(peer=>peer.id===provisional.id),false);
  assert.equal(store.bindings.current(c.id)!.configHome,path.resolve('/isolated','slot-017','claude'));assert.equal(store.resolve(actor(store,c.id))?.id,c.id);
  if(archived){
    assert.equal(pairLoss(store,resumed)?.pair_id,pair.id);const result=await broker.dispatch('send',{actor:actor(store,resumed.id),message:'先恢复原搭档'}) as any;
    assert.equal(result.reason,'pair_lost');assert.equal(codex.created.length,0);assert.equal(store.messages().length,0);
  }else assert.equal(store.pairFor(c.id)?.id,pair.id);
});

function window(host:Host,id:string,pid:number,home='original',generation='generation-'+pid){
  return registration(host,id,{endpoint:{mode:host==='codex'?'embedded' as const:'claude-inbox' as const,address:host==='codex'?'':'inbox-'+pid,epoch:host+':'+pid+':'+home,pid,procStart:generation,configHome:path.resolve('/isolated',home,host)}});
}
function actor(store:Store,id:string,callId='send'):Actor{
  const peer=store.peer(id),binding=store.bindings.current(id)!;
  return{host:peer.host,memberId:id,sessionId:peer.sessionId!,callId,binding:{key:binding.key,epoch:binding.epoch}};
}

test('Claude 同一租约保留显式登录路径，旧登记缺项时不覆盖，物理目录仍对应原窗口',t=>{
  const store=new Store(':memory:');t.after(()=>store.close());
  const alias=temporaryAlias(t),input=window('claude','original',process.pid);
  input.endpoint.configHome=alias;input.endpoint.configHomeExplicit=true;
  const peer=store.register(registerSchema.parse(input)),binding=store.bindings.current(peer.id)!;
  assert.equal(binding.configHome,alias);
  assert.equal(binding.configHomeExplicit,true);
  assert.equal(binding.key,windowKey({...binding,configHome:normalizedHome(alias)}));
  store.register({...input,endpoint:{...input.endpoint,configHome:normalizedHome(alias),configHomeExplicit:undefined}});
  assert.equal(store.bindings.current(peer.id)?.epoch,binding.epoch);
  assert.equal(store.endpoint(peer.id)?.configHome,alias);
  assert.equal(store.bindings.context(peer.id,binding.epoch)?.configHome,alias);
});

test('MCP 恢复核验时断开，不将原成员迁到已失效的前台',async t=>{
  const {broker,store,c}=fixture(t),old=store.register(window('codex','resume-disconnected',10));
  const pair=store.pair(c.id,old.id),binding=store.bindings.current(old.id)!;
  let connected=true;
  (broker as any).windowRecovery=new WindowRecovery(store,async()=>{connected=false;return['alive'];},undefined,async()=>'dead');
  const input=window('codex',old.sessionId!,20);
  await assert.rejects(broker.dispatch('mcp.register',input,{connected:()=>connected}),{code:'disconnected'});
  assert.equal(store.bindings.current(old.id)?.epoch,binding.epoch);
  assert.equal(store.pairFor(old.id)?.id,pair.id);
  assert.equal(store.peersForSession('codex',old.sessionId!).length,1);
  const rejoined=await broker.dispatch('mcp.register',input,{connected:()=>true}) as {id:string};
  assert.equal(rejoined.id,old.id);
  assert.equal(store.bindings.current(old.id)?.pid,20);
});

test('归属核验只在同次内部调用中复用，外部登记标记和 Claude 登记均不能跳过',async t=>{
  const {broker,store}=fixture(t);let checked=0;
  const recovery=new WindowRecovery(store,async()=>['alive'],undefined,undefined,async()=>{checked++;return undefined;});
  (broker as any).windowRecovery=recovery;
  const input=window('codex','request-local-check',30);
  await recovery.register({...input,managedCodexChecked:true} as typeof input);
  assert.equal(checked,1,'登记载荷里的同名标记不能跳过归属核验');
  await broker.dispatch('mcp.register',{...input,managedCodexChecked:false});
  assert.equal(checked,1,'协调器完成归属预检后复用内部凭据，忽略外部同名字段');
  await recovery.register(input,{managedCodexChecked:true});assert.equal(checked,1);
  await recovery.register(window('claude','claude-check',40),{managedCodexChecked:true});assert.equal(checked,2);
});

for(const host of ['claude'] as Host[])test(host+' 崩溃后跨配置目录恢复原成员，保留原搭档、队列及回复链接',async t=>{
  const store=new Store(':memory:');t.after(()=>store.close());
  const original=store.register(window(host,'resumed',process.pid)),partner=store.register(window(host==='claude'?'codex':'claude','partner',11));
  const pair=store.pair(host==='claude'?original.id:partner.id,host==='codex'?original.id:partner.id);
  const pending=store.accept(pair,partner,'崩溃前已排队','pending'),seen=store.accept(pair,partner,'恢复后需关联回复','seen');store.transition(seen.id,'contextObserved');
  const sending=store.accept(pair,original,'旧代次提交结果未知','sending');store.claim(sending.id);store.recover();store.updatePeer(original.id,{state:'paused'});
  const recovery=new WindowRecovery(store,async()=>['alive','dead']);
  const restored=await recovery.register(window(host,'resumed',process.pid,'replacement','new-generation'));
  assert.equal(restored.id,original.id);assert.equal(restored.state,'ready');assert.equal(store.pairFor(restored.id)?.id,pair.id);
  assert.equal(store.message(pending.id).state,'accepted');assert.equal(store.message(sending.id).state,'unknown');
  const reply=store.accept(pair,restored,'继续原任务','reply',seen.id);assert.equal(reply.inReplyTo,seen.id);assert.equal(store.message(seen.id).state,'responded');
  assert.equal(store.rooms.deliveryFor(seen.id,restored.id)?.replyMessageId,reply.id);
  assert.equal(store.endpoints(original.id).filter(e=>e.active).length,1,'PID 复用不能留下旧前台端点');
  assert.equal(store.bindings.current(original.id)?.configHome,path.resolve('/isolated/replacement',host));
  assert.equal(store.peers().length,2);assert.equal(store.pairs().length,1);
});

test('原生代次暂时未知时草稿持久保留，重建恢复器后只向原配对恢复一次',async t=>{
  t.mock.timers.enable({apis:['Date'],now:1000000});
  const temp=temporaryDirectory(),filename=path.join(temp.directory,'recovery.db');let store=new Store(filename);t.after(async()=>{store.close();await temp.cleanup();});
  const c=store.register(window('claude','resumed',10)),x=store.register(window('codex','partner',11)),pair=store.pair(c.id,x.id),prior=store.accept(pair,x,'原搭档任务','prior');
  let recovery=new WindowRecovery(store,async()=>['alive','unknown']);const input=window('claude','resumed',20,'new-home'),fresh=await recovery.register(input);
  const draft={actor:actor(store,fresh.id),message:'恢复后的关联回复',in_reply_to:prior.id};
  const held=recovery.hold(draft,{...DEFAULT_CONFIG,implicit:'on-demand'}) as any;
  assert.equal(held.status,'lineage_held');assert.equal(held.persisted,true);assert.deepEqual(held.allowed_actions,['cancel']);
  assert.equal(store.messages().length,1);assert.equal(store.pairFor(fresh.id),undefined);
  store.close();store=new Store(filename);recovery=new WindowRecovery(store,async()=>['alive','dead']);t.mock.timers.tick(5000);
  const send=(intent:typeof draft)=>{const peer=store.resolve(intent.actor)!;return{message_id:store.accept(store.pairFor(peer.id)!,peer,intent.message,intent.actor.sessionId+':'+intent.actor.callId,intent.in_reply_to).id};};
  await recovery.retry(send as any);await recovery.retry(send as any);
  assert.equal(store.peers().length,2);assert.equal(store.messages().length,2);assert.equal(store.messages()[1]!.from,c.id);assert.equal(store.messages()[1]!.pairId,pair.id);
  assert.equal(store.message(prior.id).state,'accepted');assert.equal(store.rooms.deliveryFor(prior.id,c.id)?.replyMessageId,store.messages()[1]!.id);
  assert.equal(store.resolve({...draft.actor,memberId:c.id})?.id,c.id);
});

for(const state of ['alive','unknown'] as const)test('旧窗口 '+state+' 时不隐式创建陌生搭档，持续不明才要求选择',async t=>{
  t.mock.timers.enable({apis:['Date'],now:1000000});
  const {store,broker,codex}=fixture(t,{implicit:'on-demand'}),c=store.register(window('claude','resumed',10)),x=store.register(window('codex','old-partner',11));store.pair(c.id,x.id);
  const recovery=new WindowRecovery(store,async()=>['alive',state]);(broker as any).windowRecovery=recovery;
  const fresh=await recovery.register(window('claude','resumed',20)),input={actor:actor(store,fresh.id),message:'不要发给陌生搭档'};
  const held=await broker.dispatch('send',input) as any;
  assert.equal(held.status,state==='unknown'?'lineage_held':'selection_required');assert.equal(codex.created.length,0);assert.equal(store.messages().length,0);
  assert.throws(()=>broker.send(input),{code:'lineage_choice'});
  if(state==='unknown'){
    await assert.rejects(broker.dispatch('pair.selection.commit',{actor:input.actor,selection_id:held.selection_id,action:'create'}),{code:'lineage_unverified'});
    t.mock.timers.tick(60001);await recovery.retry(intent=>broker.send(intent,false));
    assert.equal((await broker.dispatch('pair.selection.get',{actor:input.actor,selection_id:held.selection_id}) as any).status,'selection_required');
    const heartbeat=await broker.dispatch('register',window('claude','resumed',20)) as {id:string};
    assert.equal(heartbeat.id,fresh.id);assert.equal((recovery.status(fresh.id) as {state:string}).state,'needs_choice');
    assert.throws(()=>recovery.assertUnbound(fresh),{code:'lineage_choice'});
    assert.equal(codex.created.length,0);assert.equal(store.messages().length,0);
  }
});

test('草稿表单过期后仍保留；后续已核验登记可恢复原配对并接受原消息',async t=>{
  t.mock.timers.enable({apis:['Date'],now:1000000});
  const {store,broker}=fixture(t),c=store.register(window('claude','resumed',10)),x=store.register(window('codex','old-partner',11)),pair=store.pair(c.id,x.id);
  let oldState:'unknown'|'dead'='unknown',probes=0;
  const recovery=new WindowRecovery(store,async()=>{probes++;return['alive',oldState];});(broker as any).windowRecovery=recovery;
  const input=window('claude','resumed',20),fresh=await recovery.register(input),draft={actor:actor(store,fresh.id),message:'表单过期也不丢草稿'};
  recovery.hold(draft,DEFAULT_CONFIG);t.mock.timers.tick(600001);store.selections.maintain();
  await recovery.retry(()=>assert.fail('等待到期后不再自动发送'));assert.equal(probes,1);oldState='dead';
  assert.equal((await broker.dispatch('register',input) as any).id,c.id);assert.equal(store.messages().length,1);assert.equal(store.messages()[0]!.pairId,pair.id);
  await broker.dispatch('register',input);assert.equal(store.messages().length,1);
});

for(const implicit of ['never','on-demand'] as const)test('续接选择取消后只结算该调用，后台须显式确认：'+implicit,async t=>{
  const {store,broker,codex}=fixture(t,{implicit}),old=store.register(window('claude','续开会话',10));
  const original=store.register(window('codex','原搭档',11)),pair=store.pair(old.id,original.id);
  const recovery=new WindowRecovery(store,async identities=>identities.map(()=>'alive'));
  (broker as unknown as {windowRecovery:WindowRecovery}).windowRecovery=recovery;
  const live=await recovery.register(window('claude','续开会话',20,'new-home'));
  const request={actor:actor(store,live.id,'首次新发信'),message:'只结算本次选择'};
  const selection=await broker.dispatch('send',request) as {selection_id:string;allowed_actions:string[]};
  assert.deepEqual(selection.allowed_actions,implicit==='never'?['choose','cancel']:['choose','create','cancel']);
  const cancel={actor:request.actor,selection_id:selection.selection_id,action:'cancel'};
  const cancelled=await broker.dispatch('pair.selection.commit',cancel);
  assert.deepEqual(await broker.dispatch('send',request),cancelled);
  assert.equal(recovery.status(live.id)?.state,'needs_choice');
  const next={actor:actor(store,live.id,'再次发送'),message:'由用户确认后才发送'};
  const chosen=await broker.dispatch('send',next) as {selection_id:string};
  assert.notEqual(chosen.selection_id,selection.selection_id);
  assert.deepEqual(await broker.dispatch('pair.selection.resolve',{actor:next.actor,selection_id:chosen.selection_id}),chosen);
  assert.equal(codex.created.length,0);
  assert.equal(store.messages().length,0);
  const create={actor:next.actor,selection_id:chosen.selection_id,action:'create'};
  if(implicit==='never')await assert.rejects(broker.dispatch('pair.selection.commit',create),{code:'partner_missing'});
  else{
    const result=await broker.dispatch('pair.selection.commit',create) as {message_id:string};
    assert.ok(result.message_id);
    assert.equal((await broker.dispatch('pair.selection.commit',create) as {message_id:string}).message_id,result.message_id);
    assert.equal((await broker.dispatch('send',next) as {message_id:string}).message_id,result.message_id);
    assert.equal(store.messages().length,1);
    assert.equal(codex.created.length,1);
  }
  assert.equal(store.pairFor(old.id)?.id,pair.id);
});

for(const phase of ['first','fallback'] as const)test('明确选择后台后停用发起成员，阻止下一次原生创建：'+phase,async t=>{
  const {store,broker,codex}=fixture(t,{implicit:'on-demand'}),old=store.register(window('claude','原会话',10));
  const original=store.register(window('codex','原成员',11));
  store.pair(old.id,original.id);
  const recovery=new WindowRecovery(store,async identities=>identities.map(()=>'alive'));
  (broker as unknown as {windowRecovery:WindowRecovery}).windowRecovery=recovery;
  const live=await recovery.register(window('claude','原会话',20,'new-home'));
  const request={actor:actor(store,live.id,'选择后台'),message:'原稿仅保存一次'};
  const selection=await broker.dispatch('send',request) as {selection_id:string};
  let attempts=0;
  t.mock.method(codex,'create',async(...args:Parameters<typeof codex.create>)=>{
    const beforeCreate=args[4]!;
    if(phase==='fallback'){await beforeCreate();attempts++;}
    await broker.dispatch('member.switch',{actor:request.actor,target:'self',enabled:false,user_requested:true});
    await assert.rejects(async()=>beforeCreate(),{code:'member_disabled'});
    throw new Error('创建已被发起成员停用阻止');
  });
  const choice={actor:request.actor,selection_id:selection.selection_id,action:'create'};
  await broker.dispatch('pair.selection.commit',choice);
  assert.equal(attempts,phase==='fallback'?1:0);
  assert.ok(store.pairFor(live.id));
  assert.equal(store.messages().length,1);
});

test('用户另选搭档后，旧沿袭草稿不能被后续登记误发给新搭档',async t=>{
  const {store,broker}=fixture(t),c=store.register(window('claude','resumed',10)),x=store.register(window('codex','old-partner',11));store.pair(c.id,x.id);
  const recovery=new WindowRecovery(store,async()=>['alive','unknown']);(broker as any).windowRecovery=recovery;
  const input=window('claude','resumed',20),fresh=await recovery.register(input);recovery.hold({actor:actor(store,fresh.id),message:'只能恢复给原搭档'},DEFAULT_CONFIG);
  const other=store.register(window('codex','new-partner',30)),chosen=store.pair(fresh.id,other.id);
  await broker.dispatch('register',input);assert.equal(store.pairFor(fresh.id)?.id,chosen.id);assert.equal(store.messages().length,0);
});

test('同一会话更换进程后，旧草稿不阻塞登记、有效草稿恢复和新消息发送',async t=>{
  t.mock.timers.enable({apis:['Date'],now:1000000});
  const {store,broker}=fixture(t),original=store.register(window('claude','resumed',10)),partner=store.register(window('codex','partner',11));
  store.pair(original.id,partner.id);
  let oldState:'unknown'|'dead'='unknown';
  const recovery=new WindowRecovery(store,async()=>['alive',oldState]);(broker as any).windowRecovery=recovery;
  const paired=await recovery.register(window('claude','resumed',20)),staleActor=actor(store,paired.id,'old-draft');
  const staleDraft={actor:staleActor,message:'旧进程草稿'};
  assert.equal((await broker.dispatch('send',staleDraft) as {status:string}).status,'lineage_held');
  // 上游起终端 pair 在沿袭未核实时被拦下，这里直接建立用户明确选择的配对。
  const chosen=store.pair(paired.id,partner.id,true);

  const input=window('claude','resumed',30),provisional=await recovery.register(input);
  const currentDraft={actor:actor(store,provisional.id,'current-draft'),message:'当前进程草稿'};
  assert.equal((await broker.dispatch('send',currentDraft) as {status:string}).status,'lineage_held');
  t.mock.timers.tick(5000);oldState='dead';
  const registered=await broker.dispatch('register',input) as {id:string;binding:Actor['binding']};
  assert.equal(registered.id,paired.id);
  assert.notEqual(registered.binding?.epoch,staleActor.binding?.epoch);
  assert.deepEqual(registered.binding,currentDraft.actor.binding);
  assert.deepEqual(store.messages().map(message=>[message.body,message.pairId]),[[currentDraft.message,chosen.id]]);

  await broker.dispatch('register',input);
  await assert.rejects(broker.dispatch('send',staleDraft),{code:'stale_context'});
  const sent=await broker.dispatch('send',{actor:{host:'claude',sessionId:input.sessionId,memberId:registered.id,callId:'new-send',binding:registered.binding},message:'重新登记后发送'}) as {message_id:string};
  assert.equal(store.message(sent.message_id).to,partner.id);
  assert.deepEqual(store.messages().map(message=>message.body),[currentDraft.message,'重新登记后发送']);
});

for(const pending of ['无','预登记','核验中'])test(`同代次 Codex 并发恢复只接续一次且不回写旧权限，临时窗口：${pending}`,async t=>{
  const store=new Store(':memory:');t.after(()=>store.close());
  const session='00000000-0000-7000-8000-000000000013',old=store.register(window('codex',session,10));
  const partner=store.register(window('claude','partner',11)),pair=store.pair(partner.id,old.id);
  const input=window('codex',session,20),{configHome,pid,procStart}=input.endpoint;
  input.boundaryStartedAt=Date.now()-10;input.hookContextKey=pid+':'+procStart+':'+session;
  const create=()=>registerPendingCodex(store,{window:{host:'codex',pid:pid!,procStart:procStart!,configHome:configHome!},cwd:input.cwd,sessionId:session,bridge:{pid:21,procStart:'bridge'}});
  let provisional=pending==='预登记'?create():undefined;
  const probes:Array<()=>void>=[];
  const recovery=new WindowRecovery(store,()=>new Promise(resolve=>probes.push(()=>resolve(['alive']))),undefined,async()=>'dead');
  const first=recovery.register(input),second=recovery.register({...input,name:'旧登记',permission:'unknown'});
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(probes.length,2);
  if(pending==='核验中')provisional=create();
  probes[0]!();assert.equal((await first).id,old.id);
  const binding=store.bindings.current(old.id)!;
  probes[1]!();assert.equal((await second).id,old.id);
  assert.equal(store.bindings.current(old.id)?.epoch,binding.epoch);assert.equal(store.peer(old.id).name,input.name);
  assert.equal((await recovery.register(input)).id,old.id,'同一窗口的较慢回调在接续提交后才开始登记');
  assert.equal(store.activeEndpoints(old.id).length,1);
  assert.equal(store.setting('hookContext:'+input.hookContextKey),session);
  assert.equal(store.events().filter(event=>event.type==='context.rejoined').length,1);
  assert.equal(store.pairFor(old.id)?.id,pair.id);assert.equal(store.peers().length,2);
  if(provisional){
    assert.equal(store.getPeer(provisional.id),undefined);
    assert.equal(store.setting<any>('pendingCodex:'+binding.key).peerId,old.id);
  }
});

for(const change of ['保留','停用','改配'])test('原窗口仍存活，临时成员确认后并发回调核对成员状态：'+change,async t=>{
  const store=new Store(':memory:');t.after(()=>store.close());
  const original=store.register(window('codex','shared',10)),partner=store.register(window('claude','partner',11));
  store.pair(partner.id,original.id);
  const input=window('codex','shared',20);
  const temporary=registerPendingCodex(store,{window:{host:'codex',pid:20,procStart:'generation-20',configHome:input.endpoint.configHome!},cwd:input.cwd,bridge:{pid:21,procStart:'bridge'}});
  let unblock!:()=>void,firstProbe=true;
  const recovery=new WindowRecovery(store,async()=>{
    if(firstProbe)firstProbe=false;
    else await new Promise<void>(resolve=>unblock=resolve);
    return ['alive'];
  },undefined,async()=>'alive');
  const first=recovery.register(input),second=recovery.register(input);
  assert.equal((await first).id,temporary.id);
  if(change==='停用')store.updatePeer(temporary.id,{enabled:false});
  if(change==='改配')store.pair(store.register(window('claude','other',12)).id,temporary.id);
  unblock();
  if(change==='保留')assert.equal((await second).id,temporary.id);
  else await assert.rejects(second,{code:'context_changed'});
  assert.equal(store.bindings.current(original.id)?.pid,10);
});

test('恢复核验期间同一窗口切换到其他会话，旧登记不得覆盖',async t=>{
  const store=new Store(':memory:');t.after(()=>store.close());
  const original=store.register(window('codex','old-session',10));
  let release!:()=>void;
  const recovery=new WindowRecovery(store,()=>new Promise(resolve=>release=()=>resolve(['alive'])));
  const pending=recovery.register(window('codex','old-session',20));
  const changed=store.register(window('codex','new-session',20));
  release();await assert.rejects(pending,{code:'context_changed'});
  assert.equal(store.bindings.current(original.id)?.pid,10);assert.equal(store.bindings.current(changed.id)?.sessionId,'new-session');
});

test('异步代次核验期间原配对改变，旧结果不能接管成员',async t=>{
  const store=new Store(':memory:');t.after(()=>store.close());const c=store.register(window('claude','resumed',10)),x=store.register(window('codex','partner',11));store.pair(c.id,x.id);
  let release!:(states:('alive'|'dead')[])=>void;
  const recovery=new WindowRecovery(store,()=>new Promise(resolve=>release=resolve)),pending=recovery.register(window('claude','resumed',20));
  const other=store.register(window('codex','other',30)),changed=store.pair(c.id,other.id,true);release(['alive','dead']);
  await assert.rejects(pending,{code:'context_changed'});assert.equal(store.pairFor(c.id)?.id,changed.id);assert.equal(store.bindings.current(c.id)?.pid,10);
});

test('已有窗口切换他人历史，或临时成员已有归档关系时，保留自己的成员与历史',async t=>{
  const {store,broker}=fixture(t),original=store.register(window('claude','old-history',10)),x=store.register(window('codex','original-partner',11)),pair=store.pair(original.id,x.id);
  let previousState:'unknown'|'dead'='unknown';
  const current=store.register(window('claude','current-history',20)),recovery=new WindowRecovery(store,async()=>['alive',previousState]);(broker as any).windowRecovery=recovery;
  const switched=await recovery.register(window('claude','old-history',20));assert.equal(switched.id,current.id);assert.equal(store.pairFor(original.id)?.id,pair.id);
  const temporary=await recovery.register(window('claude','old-history',30)),other=store.register(window('codex','explicit-partner',31)),archived=store.pair(temporary.id,other.id);store.unpair(archived.id);
  previousState='dead';
  const repeated=await recovery.register(window('claude','old-history',30));assert.equal(repeated.id,temporary.id);assert.ok(store.pairById(archived.id)?.archived);
  const held=await broker.dispatch('send',{actor:actor(store,repeated.id),message:'保留全部旧配对历史'}) as any;assert.equal(held.status,'selection_required');assert.equal(store.messages().length,0);
});

for(const mode of ['embedded','app-server'] as const)test(`托管死亡后 ${mode} 同 home 恢复接续原配对、未发送及未知消息`,async t=>{
  const {store}=fixture(t),home=path.resolve('/isolated/managed-codex'),original=store.register(registration('codex','managed-history',{endpoint:{mode:'app-server',address:'unix://old',epoch:'old',pid:90101,procStart:'old',configHome:home,runtimeId:'old-runtime'}}));
  store.updatePeer(original.id,{owner:'nxbridge',state:'offline'});const partner=store.register(window('claude','continuity-partner',90102)),pair=store.pair(partner.id,original.id),pending=store.accept(pair,partner,'未提交','pending'),unknown=store.accept(pair,partner,'不明结果','unknown');store.claim(unknown.id);store.recover();
  store.saveEndpoint({...store.endpoints(original.id)[0]!,epoch:'historical-missing-pid',active:false,pid:null,procStart:null});
  const recovery=new WindowRecovery(store,async identities=>{assert.equal(identities.length,2);return['alive','dead'];}),fresh=await recovery.register(registration('codex','managed-history',{endpoint:{mode,address:mode==='app-server'?'unix://user':'',epoch:'user',pid:90103,procStart:'user',configHome:home}}));
  assert.equal(fresh.id,original.id);assert.equal(fresh.owner,'user');assert.equal(store.pairFor(fresh.id)!.id,pair.id);assert.equal(store.message(pending.id).state,'accepted');assert.equal(store.message(unknown.id).state,'unknown');
});

for(const host of ['codex','claude'] as const)test(host+' 临时采用只允许原窗口续租，第二个前台不影响交还托管',async t=>{
  const {store,c,x}=fixture(t),background=window(host,'adopted',90101);
  if(host==='codex')background.endpoint={...background.endpoint,mode:'app-server',address:'unix://old',runtimeId:'old'};
  const {id}=store.register(background);
  store.updatePeer(id,{owner:'nxbridge'});
  const pair=host==='codex'?store.pair(c.id,id):store.pair(id,x.id);
  const recovery=new WindowRecovery(store,async rows=>rows.map((_,i)=>i===0?'alive':'dead'),async()=>assert.fail('不得拆线'),async()=>'dead');
  const first=window(host,'adopted',90102);
  assert.equal((await recovery.register(first)).id,id);
  const key='takeover:'+id,issued=store.setting<Takeover>(key)!,marker=store.setting('managedAdopted:'+id);
  assert.ok(issued.adopted&&marker);
  const renewed={...first,endpoint:{...first.endpoint,epoch:'reloaded',address:host==='claude'?'reloaded-inbox':''}};
  assert.equal((await recovery.register(renewed)).id,id);
  const lease=store.setting<Takeover>(key)!;
  assert.equal(lease.id,issued.id);assert.equal(lease.endpoint?.epoch,'reloaded');
  const foreign=window(host,'adopted',90102,'original','reused-pid'),second=await recovery.register(foreign);
  assert.notEqual(second.id,id);assert.equal(recovery.status(second.id)?.state,'verifying');
  assert.throws(()=>store.adopt(id,foreign,second.id),{code:'foreground_active'});
  assert.throws(()=>store.register({...renewed,sessionId:'changed'}),{code:'foreground_active'});
  assert.equal(store.bindings.current(id)?.epoch,issued.endpoint?.bindingEpoch);
  assert.deepEqual(store.setting('managedAdopted:'+id),marker);assert.deepEqual(store.setting(key),lease);
  assert.equal(store.setting('managedSessionConflict:'+id),undefined);
  assert.equal(returnRemoteCustody(store,lease,store.peer(id)),true);
  assert.equal(store.peer(id).owner,'nxbridge');assert.equal(store.pairFor(id)?.id,pair.id);
  assert.equal(store.setting('managedAdopted:'+id),undefined);assert.equal(store.bindings.current(second.id)?.procStart,'reused-pid');
});

for(const outcome of ['不透明窗口','前台退出','前台换代','释放异常'] as const)
test('Codex 临时接管回收旧后台时，同租约重报和巡检不得提前归还窗口（'+outcome+'）',async t=>{
  const {store,broker,c,codex}=fixture(t),life=lifecycle(broker),input=window('codex','adopted-release',90102);

  if(outcome==='不透明窗口')input.endpoint={...input.endpoint,mode:'app-server',address:'unix://user'};
  const {id}=store.register(registration('codex',input.sessionId,{endpoint:{
    mode:'app-server',address:'unix://old',epoch:'old',runtimeId:'old-runtime',pid:90101,procStart:'old',configHome:input.endpoint.configHome,
  }}));
  store.updatePeer(id,{owner:'nxbridge'});store.pair(c.id,id);
  const lease=()=>store.setting<Takeover>('takeover:'+id),takeovers=(broker as any).takeovers;
  (broker as any).windowRecovery=new WindowRecovery(store,async()=>['alive','dead']);
  let exited=false;
  const probe=t.mock.method(takeovers,'probe',async(rows:{pid:number}[])=>rows.map(row=>
    row.pid===input.endpoint.pid&&!exited?'alive':'dead'));
  t.mock.method(takeovers,'verify',async()=>undefined);
  const release:CodexAdapter['releaseRuntime']=async(_refs,address,_retired,options)=>{
    const saved=lease()!;
    assert.ok(saved.adopted?.retirementChecked);
    assert.equal(address,'unix://old');assert.equal(options?.runtimeId,'old-runtime');assert.ok(options?.guard);

    const next=outcome==='前台换代'?{...input,endpoint:{...input.endpoint,epoch:'reloaded'}}:input;
    const duplicate=await broker.dispatch('register',next) as {id:string};
    assert.equal(duplicate.id,id);assert.equal(lease()?.id,saved.id);
    assert.equal(lease()?.endpoint?.epoch,next.endpoint.epoch);

    exited=true;
    assert.equal(await life.returnTakeover(id,saved.id),false);
    assert.equal(probe.mock.callCount(),0);assert.equal(lease()?.wait,undefined);
    assert.equal(store.peer(id).owner,'user');
    if(outcome==='释放异常')throw new Error('模拟回收异常');
    options.guard();
    return undefined;
  };
  const releasing=t.mock.method(codex,'releaseRuntime',release);
  const pending=broker.dispatch('register',input);
  if(outcome==='释放异常'){
    await assert.rejects(pending,/模拟回收异常/);
    const saved=lease()!;
    assert.ok(saved.adopted?.retirementChecked);assert.equal(probe.mock.callCount(),0);
    assert.equal(await life.returnTakeover(id,saved.id),true);
  }else await pending;
  assert.equal(releasing.mock.callCount(),1);
  assert.equal(store.events().some(event=>event.type==='takeover.old_runtime_retained'),outcome==='前台换代');
  if(outcome==='不透明窗口'){
    assert.equal(lease()?.wait?.reason,'opaque');assert.equal(store.peer(id).owner,'user');
  }else{
    assert.ok(probe.mock.callCount()>0,'归还托管权前应重新核实前台退出');
    assert.equal(lease(),undefined);assert.equal(store.peer(id).owner,'nxbridge');
  }
});

for(const outcome of ['原窗口接续','原进程仍活','新窗口退出','资格变更','其他窗口活跃','等待到期'] as const)
test('权限写入在途时不拆线，结清后仅复核原请求：'+outcome,async t=>{
  const f=permissionReplay(t),{store,id}=f,input=window('codex',f.peer().sessionId!,90201);
  store.saveEndpoint({...store.endpoint(id)!,configHome:input.endpoint.configHome});
  await f.change();f.decide('restore');await f.submit();assert.ok(f.saved()?.inFlight);
  let oldAlive=true,clientAlive=true,detached=0;
  const recovery=new WindowRecovery(store,async rows=>rows.map((_,i)=>(i===0?clientAlive:oldAlive)?'alive':'dead'),async()=>{detached++;});
  const fresh=await recovery.register(input);
  assert.notEqual(fresh.id,id);assert.equal(recovery.status(fresh.id)?.state,'verifying');
  assert.equal(store.selections.candidates(f.caller()).some(candidate=>candidate.member_id===fresh.id),false);
  assert.throws(()=>store.adopt(id,input,fresh.id),{code:'restore_unconfirmed'});
  oldAlive=false;t.mock.timers.tick(5001);await recovery.retry(()=>assert.fail('写入仍在途'));
  assert.equal(f.peer().owner,'nxbridge');assert.equal(store.setting('managedSessionConflict:'+id),undefined);
  await f.writerExited();assert.equal(f.saved()?.inFlight,undefined);
  if(outcome==='原进程仍活')oldAlive=true;
  if(outcome==='新窗口退出')clientAlive=false;
  if(outcome==='资格变更')f.promote();
  if(outcome==='其他窗口活跃')store.register(window('codex',input.sessionId,90202));
  t.mock.timers.tick(outcome==='等待到期'?60001:5001);
  await recovery.retry(()=>assert.fail('没有待发送草稿'));
  assert.equal(detached,0);assert.equal(f.writes(),1);
  if(outcome==='原窗口接续'){
    assert.equal(f.peer().owner,'user');assert.equal(store.bindings.current(id)?.pid,90201);
    assert.equal(store.getPeer(fresh.id),undefined);assert.ok(store.setting<Takeover>('takeover:'+id)?.adopted);
  }else{
    assert.equal(f.peer().owner,'nxbridge');assert.equal(store.bindings.current(fresh.id)?.pid,90201);
    assert.equal(store.setting('takeover:'+id),undefined);
  }
});

test('权限写入开始后，两个方向已签发的续接选择均失效，不能降格成换绑',async t=>{
  const f=permissionReplay(t),{store,id}=f,input=window('codex',f.peer().sessionId!,90301);
  store.saveEndpoint({...store.endpoint(id)!,configHome:input.endpoint.configHome});
  await f.change();
  const recovery=new WindowRecovery(store,async rows=>rows.map(()=>'alive'),async()=>{});
  const fresh=await recovery.register(input);
  const choices=[fresh,f.caller()].map(source=>{
    const caller=source.id===fresh.id?actor(store,source.id):{host:source.host,memberId:source.id,sessionId:source.sessionId!,callId:'pick'};
    const selection=store.selections.create(source,caller,DEFAULT_CONFIG) as {selection_id:string;candidates:{key:string;member_id:string;continuation_of?:string}[]};
    const target=selection.candidates.find(candidate=>candidate.continuation_of===id);assert.ok(target);
    return{source,caller,selection_id:selection.selection_id,target};
  });
  f.decide('restore');await f.submit();assert.ok(f.saved()?.inFlight);
  for(const {source,caller,selection_id,target} of choices){
    assert.equal(store.selections.candidates(source).some(candidate=>candidate.member_id===target.member_id),false);
    assert.throws(()=>store.selections.commit(caller,{selection_id,key:target.key},DEFAULT_CONFIG,()=>{}),{code:'selection_expired'});
  }
  assert.equal(f.peer().owner,'nxbridge');assert.equal(store.pairFor(id)?.id,f.pair.id);assert.equal(f.writes(),1);
});

test('巡检仍按原写入意图结清历史上已切到用户窗口的权限记录，不改写当前窗口',async t=>{
  const {store,broker,x,codex}=fixture(t),key='takeoverPermission:'+x.id;
  const before={sessionId:x.sessionId!,file:'original.jsonl',offset:1,cwd:x.cwd,roots:[],
    policy:{approval:'on-request',reviewer:'user',sandbox:{type:'managed'},active:null}};
  const intent={before,at:Date.now(),writer:{runtimeId:'old',pid:90401,procStart:'old',connection:'original'}};
  const saved:PermissionState={sessionId:before.sessionId,inFlight:{intent,choice:{id:'old-change',original:before,final:before,state:'restoring',at:intent.at}}};
  store.setSetting(key,saved);
  const probes:TakeoverRestoreIntent[]=[];
  Object.assign(codex,{takeoverWriterExited:async(value:TakeoverRestoreIntent)=>{probes.push(value);return true;},
    restoreTakeoverPermission:async()=>assert.fail('用户窗口不得重放写入')});
  await broker.pump();await new Promise(resolve=>setImmediate(resolve));
  assert.deepEqual(probes,[intent]);assert.equal(store.setting(key),undefined);assert.equal(store.peer(x.id).owner,'user');
});

for(const fromPartner of [false,true])test(`托管仍活时暂停路由，${fromPartner?'原搭档':'恢复窗口'}显式选择后保留同一配对与消息`,async t=>{
  const {store,broker}=fixture(t),home=path.resolve('/isolated/conflict-codex'),original=store.register(registration('codex','managed-live',{endpoint:{mode:'app-server',address:'unix://old',epoch:'old',pid:90101,procStart:'old',configHome:home,runtimeId:'old-runtime'}}));store.updatePeer(original.id,{owner:'nxbridge'});
  const partner=store.register(window('claude','live-partner',90102)),pair=store.pair(partner.id,original.id),pending=store.accept(pair,partner,'原队列','pending');let detached=0;

  const takeovers=(broker as any).takeovers;
  t.mock.method(takeovers,'probe',async(identities:unknown[])=>identities.map(()=> 'alive'));
  t.mock.method(takeovers,'observe',async()=>undefined);
  t.mock.method(takeovers,'verify',async(_lease:unknown,_host:unknown,identity:{pid:number})=>identity.pid===90103?identity:undefined);
  const recovery=new WindowRecovery(store,async()=>['alive','alive'],async peer=>{assert.equal(peer.id,original.id);detached++;store.deactivate(peer.id);});(broker as any).windowRecovery=recovery;
  const fresh=await recovery.register(registration('codex','managed-live',{endpoint:{mode:'app-server',address:'unix://user',epoch:'user',pid:90103,procStart:'user',configHome:home}}));assert.notEqual(fresh.id,original.id);assert.equal(detached,1);
  await recovery.register(registration('codex','managed-live',{endpoint:{mode:'app-server',address:'unix://user',epoch:'user',pid:90103,procStart:'user',configHome:home}}));
  assert.equal(detached,1,'同一窗口的心跳不能重复拆除已经停用的旧观察通道');
  store.setSetting('modReload:'+fresh.id,{attemptedAt:1});
  const source=fromPartner?partner:fresh,sourceActor=fromPartner?actor(store,source.id):{host:'codex' as const,memberId:source.id,sessionId:source.sessionId!,callId:'pick'},selection=store.selections.create(source,sourceActor,{...DEFAULT_CONFIG,implicit:'never'}) as any;
  const candidate=selection.candidates.find((value:any)=>value.member_id===(fromPartner?fresh.id:partner.id));assert.ok(candidate?.continuation_of);
  const result=await broker.dispatch('pair.selection.commit',{actor:sourceActor,selection_id:selection.selection_id,key:candidate.key,action:'choose'}) as any;
  assert.equal(result.partner_name,fromPartner?store.peer(original.id).name:partner.name);
  assert.equal(result.continued_same_session,true);assert.equal(store.pairFor(original.id)!.id,pair.id);assert.equal(store.peer(original.id).owner,'user');assert.equal(store.message(pending.id).state,'accepted');assert.equal(store.setting('managedSessionConflict:'+original.id),undefined);assert.equal(store.peers().some(peer=>peer.id===fresh.id),false);
  assert.equal(store.setting<Record<string,unknown>>('windowRecoveryPending')?.[fresh.id],undefined);
  assert.equal(store.rawSetting('modReload:'+fresh.id),undefined);
  await recovery.retry(()=>{});assert.equal(store.message(pending.id).state,'accepted');
});

test('旧版本遗留的悬空恢复和冲突记录被遗忘，仍存在的禁用成员记录保留',async t=>{
  const {store,c,x}=fixture(t),pair=store.pair(c.id,x.id),disabled=store.register(window('claude','disabled',40));store.updatePeer(disabled.id,{enabled:false});
  const pending={peerId:'deleted-peer',input:window('claude','gone',30),state:'unverified',deadline:Date.now()+60000,nextAt:0};
  store.setSetting('windowRecoveryPending',{'deleted-peer':pending,[disabled.id]:{...pending,peerId:disabled.id,input:window('claude','disabled',40)}});
  store.setSetting('managedSessionConflict:'+x.id,{memberId:'deleted-peer',pairId:pair.id});
  const recovery=new WindowRecovery(store,async()=>{throw Error('悬空记录不得触发原生查询');},undefined,async()=>{throw Error('悬空成员不得解引用');});
  await recovery.retry(()=>{});await recovery.retry(()=>{});
  assert.equal(store.setting<Record<string,unknown>>('windowRecoveryPending')?.['deleted-peer'],undefined);
  assert.ok(store.setting<Record<string,unknown>>('windowRecoveryPending')?.[disabled.id]);assert.equal(store.setting('managedSessionConflict:'+x.id),undefined);
  assert.equal(store.peer(x.id).state,x.state);assert.equal(store.pairFor(c.id)?.id,pair.id);
});

test('单个冲突核验失败不阻止其他成员恢复，失败留下可定位事件',async t=>{
  const {store,c,x}=fixture(t),pair=store.pair(c.id,x.id),c2=store.register(window('claude','second',50)),x2=store.register(window('codex','second-partner',51)),pair2=store.pair(c2.id,x2.id);
  store.setSetting('managedSessionConflict:'+x.id,{memberId:c.id,pairId:pair.id});store.setSetting('managedSessionConflict:'+x2.id,{memberId:c2.id,pairId:pair2.id});
  const recovery=new WindowRecovery(store,async()=>[],undefined,async peer=>{if(peer.id===c.id)throw Error('隔离的代次查询失败');return'dead';});
  await recovery.retry(()=>{});
  assert.ok(store.setting('managedSessionConflict:'+x.id));assert.equal(store.setting('managedSessionConflict:'+x2.id),undefined);
  assert.ok(store.events().some(event=>event.type==='pump.failed'&&(event.data as any).stage==='managed_conflict:'+x.id));
  store.setSetting('managedSessionConflict:'+x.id,null);
  await recovery.retry(()=>{});
  assert.equal(store.faults.status().some(value=>value.stage==='managed_conflict:'+x.id),false);
});

test('正在启动的后台保持原生命周期，新窗口的发送等待明确的同会话归属',async t=>{
  const {store}=fixture(t),home=path.resolve('/isolated/launching-codex'),old=store.register(registration('codex','launching',{endpoint:{mode:'app-server',address:'unix://old',epoch:'old',pid:90101,procStart:'old',configHome:home,runtimeId:'old-runtime'}})),partner=store.register(window('claude','launching-partner',90102));store.updatePeer(old.id,{owner:'nxbridge'});store.pair(partner.id,old.id);store.setSetting('managedRecovery:'+old.id,{state:'recovering'});
  const recovery=new WindowRecovery(store,async()=>['alive','dead'],async()=>assert.fail('启动中的后台通道不能停用')),fresh=await recovery.register(registration('codex','launching',{endpoint:{mode:'app-server',address:'unix://user',epoch:'user',pid:90103,procStart:'user',configHome:home}}));
  assert.notEqual(fresh.id,old.id);assert.equal(store.setting('managedSessionConflict:'+old.id),undefined);
  assert.equal(store.peer(old.id).state,'ready');assert.equal(store.peer(old.id).owner,'nxbridge');
  assert.throws(()=>recovery.assertUnbound(fresh),{code:'lineage_choice'});
});

test('托管窗口核验期间的归属、回收栅栏及接手阶段变化阻止旧证明接续',async t=>{
  for(const change of ['owner','recycle','adopt'] as const){
    const {store,c}=fixture(t),home=path.resolve('/isolated/stale-native'),input=registration('codex','guarded-history',{endpoint:{mode:'app-server',address:'unix://old',epoch:'old',pid:90101,procStart:'old',configHome:home}});
    const old=store.register(input);store.updatePeer(old.id,{owner:'nxbridge'});const pair=store.pair(c.id,old.id);
    let finish!:(value:('alive'|'dead')[])=>void;
    const recovery=new WindowRecovery(store,()=>new Promise(resolve=>{finish=resolve;}),async()=>assert.fail('保留当前通道'));
    const pending=recovery.register({...input,endpoint:{...input.endpoint,address:'unix://new',epoch:'new',pid:90102,procStart:'new'}});
    if(change==='owner')store.updatePeer(old.id,{owner:'user'});
    else if(change==='recycle')store.setSetting('managedRecovery:'+old.id,{state:'ready',recycle:{phase:'ready',finalized:false}});
    else writeHosting(store,store.peer(old.id),{phase:'adopting'},home);
    finish(['alive','dead']);
    if(change==='owner')await assert.rejects(pending,{code:'context_changed'});
    else{const fresh=await pending;assert.notEqual(fresh.id,old.id);assert.throws(()=>recovery.assertUnbound(fresh),{code:'lineage_choice'});}
    assert.equal(store.pairFor(old.id)?.id,pair.id);assert.equal(store.endpoint(old.id)?.epoch,'old');
    assert.equal(store.setting('managedSessionConflict:'+old.id),undefined);
  }
});

test('共享 app-server 仍活但原生线程卸载后解除冲突，不等共享后台退出',async t=>{
  const {store}=fixture(t),home=path.resolve('/isolated/shared-codex'),old=store.register(registration('codex','shared-session',{endpoint:{mode:'app-server',address:'unix://old',epoch:'old',pid:90101,procStart:'old',configHome:home}})),partner=store.register(window('claude','shared-partner',90102));store.updatePeer(old.id,{owner:'nxbridge'});store.pair(partner.id,old.id);
  let state:'alive'|'dead'|'unknown'='alive';const recovery=new WindowRecovery(store,async()=>['alive','alive'],async()=>{},async()=>state);
  await recovery.register(registration('codex','shared-session',{endpoint:{mode:'app-server',address:'unix://shared',epoch:'shared',pid:90103,procStart:'shared',configHome:home}}));
  state='unknown';await recovery.retry(()=>{});assert.ok(store.setting('managedSessionConflict:'+old.id));
  state='dead';await recovery.retry(()=>{});assert.equal(store.setting('managedSessionConflict:'+old.id),undefined);assert.equal(store.peer(old.id).state,'offline');
});
