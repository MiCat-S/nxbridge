import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import test,{type TestContext} from 'node:test';
import {buildDoctorVerdict} from '../app/commands/doctor-verdict.js';
import {projectStatus} from '../broker/health/status-projection.js';
import {ManagedRecovery,managedRecoveryKey} from '../broker/recovery/managed-recovery.js';
import {AgyAdapter} from '../hosts/agy/adapter.js';
import {modelRecoveryResult,modelStatus} from '../integration/mcp/model-output.js';
import {formatGlobalStatus,formatStatus} from '../integration/mcp/presentation.js';
import type {StatusProblem} from '../integration/room-copy.js';
import {BridgeError} from '../shared/errors.js';
import {QUIET_MS} from '../shared/status-visibility.js';
import type {Actor,Peer} from '../types.js';
import {fixture,lifecycle} from './support/broker-fixture.js';
import {registration} from './support/registration.js';

function setup(t:TestContext,kind:'pair'|'room'){
  let now=Date.now();
  t.mock.method(Date,'now',()=>now);
  const f=fixture(t),{store,c,x,broker}=f,life=lifecycle(broker),engine=broker.managedRecovery;
  broker.adapters.agy=new AgyAdapter(broker.home,{},async()=>{throw Error('测试不应启动宿主');});
  Object.assign(f.claude,{restartStopOffer:()=>undefined,restartStopChanged:()=>false});
  broker.installRoomSupport();
  const input=registration('codex','x');
  store.adopt(x.id,{...input,endpoint:{...input.endpoint,configHome:x.cwd,mode:'embedded',processKind:'foreground',mcpForm:true,nativeSession:{interactive:true}}});
  const caller=store.updatePeer(x.id,{owner:'user'}),binding=store.bindings.current(x.id);
  const actor:Actor={host:'codex',memberId:x.id,sessionId:x.sessionId!,callId:'查看恢复',
    ...(binding?{binding:{key:binding.key,epoch:binding.epoch}}:{})};
  const group=kind==='room'?store.rooms.create([c.id,x.id]):store.pair(c.id,x.id);
  const peer=store.updatePeer(c.id,{owner:'nxbridge',state:'offline'});
  const scope=store.cooperationFor(c.id)!;
  engine.observe(peer,scope,store.endpoint(c.id));
  store.deactivate(c.id);
  if(kind==='room')store.rooms.accept({roomId:group.id,senderId:caller.id,expectedRevision:store.rooms.room(group.id)!.revision,
    callId:'等待',body:'原消息',addressees:[{peerId:c.id,replyRequired:false}]});
  else store.accept(store.pairFor(c.id)!,caller,'原消息','等待');
  const since=now+=10*60_000;
  const at=(elapsed:number)=>{now=since+elapsed;};
  const status=()=>broker.status(actor) as {problems:StatusProblem[];status_bar:{user?:string;info?:string};native_requests?:{request_id:string}[]};
  const notices=()=>broker.deliveryHealth.recordedForSource(group.id,x.id,'managed_recovery').filter(row=>row.state==='pending');
  const current=()=>engine.get(c.id)!;
  const recovery=()=>life.recoveryStatus(store.peer(c.id))!;
  const rows=()=>status().problems.filter(row=>row.member_id===c.id);
  const preview=()=>broker.dispatch('partner.recover',{actor,target_member_id:c.id}) as Promise<any>;
  return{...f,peer,actor,life,group,engine,scope,at,since,status,notices,current,recovery,rows,preview};
}

for(const kind of ['pair','room'] as const){
  test('恢复前已有未核验的 worker，沿用启动等待起点且不领取新额度 '+kind,async t=>{
    const f=setup(t,kind),{claude,life,peer,since}=f;
    Object.assign(claude,{wake:async()=>{
      throw Object.assign(new BridgeError('claude_child_pending','上次启动尚未核实'),{claudeWaitSince:since});
    }});
    f.at(90_000);
    if(kind==='room')await assert.rejects(life.prepareRoomMember(peer),{code:'claude_child_pending'});
    else await life.recover(peer);
    assert.equal(f.current().state,'blocked');
    assert.equal(f.current().claudeWaitSince,since);
    f.at(QUIET_MS-1);
    assert.equal(f.rows()[0]?.quiet,true);
    f.at(QUIET_MS);
    await life.recover(peer);
    assert.equal(f.rows()[0]?.since,since);
    assert.equal(f.rows()[0]?.quiet,false);
    assert.equal(f.current().attempts.length,0);
  });

  test('后台 Claude 原生等待从同一预约起算，满五分钟才发布停止建议，主动预览仍可用 '+kind,async t=>{
    const f=setup(t,kind),{claude,life,peer,since}=f;
    let onset=since;
    const elapsed=()=>Date.now()-onset;
    Object.assign(claude,{restartStopOffer:()=>elapsed()>=60_000?{minutes:Math.floor(elapsed()/60_000),evidence_revision:'当前证据'}:undefined,
      wake:async()=>{throw Object.assign(new BridgeError(elapsed()<60_000?'claude_start_pending':'claude_native_recovery_waiting','原生预约'),{claudeWaitSince:onset});}});
    if(kind==='room')await assert.rejects(life.prepareRoomMember(peer),{code:'claude_start_pending'});
    else await life.recover(peer);
    f.at(60_000);await life.recover(peer);
    assert.equal((await f.preview()).recovery.confirmed_stop.evidence_revision,'当前证据');
    f.at(QUIET_MS-1);
    assert.equal(f.current().claudeWaitSince,since);
    assert.equal(f.rows().length,1);assert.equal(f.rows()[0]!.quiet,true);
    assert.doesNotMatch(JSON.stringify(f.recovery()),/当前证据|confirm_stop|user_step/);
    assert.deepEqual(f.notices(),[]);
    f.at(QUIET_MS);await life.recover(peer);
    const [row]=f.rows(),[notice]=f.notices();
    assert.equal(row?.owner,'auto');assert.equal(row?.since,since);assert.equal(row?.quiet,false);
    assert.match(row!.zh,/继续核对.*已持续 5 分钟/);
    assert.ok(notice?.wake);assert.equal(f.notices().length,1);
    assert.ok(notice.recovery?.ai_action?.includes('action=confirm_stop, target_member_id='+peer.id));
    assert.doesNotMatch(notice.message,/user_step|原生预约/);
    f.at(QUIET_MS+31_000);onset=Date.now();await life.recover(peer);
    assert.equal(f.rows()[0]?.quiet,true);assert.equal(f.rows()[0]?.since,onset);
    assert.deepEqual(f.notices(),[]);assert.equal(f.current().attempts.length,0);
  });

  test('已有会话的 worker 未核验时保留消息，状态和通知满五分钟只给该成员的退出命令 '+kind,async t=>{
    const f=setup(t,kind),{broker,life,peer,group,store,claude,since}=f;
    const command=kind==='room'?'nxbridge room leave --room '+group.id+' --member '+peer.id:'nxbridge unpair --member '+peer.id;
    const work=store.incomingDeliveryCounts(peer.id);
    let submitted=false;
    Object.assign(claude,{wake:async(_peer:Peer,_endpoint:unknown,_signal:unknown,claim:(_:undefined,id:string)=>Promise<void>)=>{
      if(!submitted){await claim(undefined,randomUUID());submitted=true;f.at(25_000);}
      throw new BridgeError('claude_child_pending','私有路径，不能把旧的 doctor 或转前台建议交给用户');
    }});
    if(kind==='room')await assert.rejects(life.prepareRoomMember(peer),{code:'claude_child_pending'});
    else await life.recover(peer);
    f.at(120_000);
    const reopened=new ManagedRecovery(store).observe(peer,f.scope,store.endpoints(peer.id)[0]);
    assert.equal(reopened.state,'unknown');assert.equal(reopened.claudeWaitSince,since);
    assert.throws(()=>f.engine.claim(reopened),{code:'recovery_uncertain'});
    await life.recover(peer);
    f.at(QUIET_MS-1);
    const quiet=f.status();
    assert.equal(f.rows().length,1);assert.equal(f.rows()[0]?.quiet,true);
    assert.equal(f.recovery().user_step,undefined);
    for(const output of [formatStatus(quiet),formatGlobalStatus(broker.status()),JSON.stringify(modelStatus(quiet))])
      assert.doesNotMatch(output,/nxbridge (?:unpair|room leave|open claude)|私有路径|为免同一段对话/);
    assert.deepEqual(f.notices(),[]);
    f.at(QUIET_MS);await life.schedulePairedRecovery(peer.id,false);
    const [row]=f.rows(),[notice]=f.notices();
    assert.equal(row?.owner,'auto');assert.equal(row?.quiet,false);assert.equal(row?.since,since);
    assert.equal(f.rows().length,1);assert.equal(f.notices().length,1);
    const preview=f.recovery(),result=modelRecoveryResult({recovery:preview});
    assert.ok('status_text' in preview&&preview.status_text?.en);
    assert.equal(result.recovery?.user_step,preview.status_text.en);
    assert.equal(result.recovery?.status_text,undefined);
    assert.ok(row?.zh.includes('后台 Claude「'+peer.name+'」'));assert.match(row!.zh,/自动继续.*消息会作废.*聊天记录保留/);
    assert.equal(f.recovery().user_step,notice?.recovery?.user_step);assert.equal(notice?.wake,false);
    for(const text of [row!.zh,row!.en,notice!.message,formatStatus(f.status()),formatGlobalStatus(broker.status())]){
      assert.equal(text.split(command).length,2,text);
      assert.doesNotMatch(text,/私有路径|nxbridge (?:doctor|open claude)/);
    }
    assert.equal(buildDoctorVerdict({bridge:{problems:[row]}}).issues.filter(issue=>issue.code==='member_problem').length,1);
    assert.equal(f.current().attempts.length,1);
    assert.deepEqual(store.incomingDeliveryCounts(peer.id),work);
  });
}

test('自动等待期间，主动申请的原生确认立即显示，拒绝后不再提示用户',async t=>{
  const f=setup(t,'room'),{peer,actor,broker}=f;
  f.engine.blocked(f.current(),new BridgeError('claude_native_recovery_waiting','原生预约'));
  Object.assign(f.claude,{restartStopOffer:()=>({minutes:2,evidence_revision:'当前证据'})});
  const preview=await f.preview();
  const {confirmed_stop:{request_id}}=await broker.dispatch('partner.recover',{actor,target_member_id:peer.id,
    action:'confirm_stop',incident_id:f.current().id,evidence_revision:preview.recovery.confirmed_stop.evidence_revision}) as any;
  assert.ok(request_id);assert.equal(f.status().native_requests?.[0]?.request_id,request_id);
  assert.equal(f.rows()[0]?.owner,'user');assert.match(f.status().status_bar.user!,/原窗口确认/);
  const {lease}=await broker.dispatch('native-user.claim',{actor,request_id}) as any;
  await broker.dispatch('native-user.answer',{actor,request_id,lease,action:'accept',content:{choice:'no'}});
  assert.equal(f.current().claudeStop,'declined');assert.equal(f.rows()[0]?.quiet,true);
  f.at(QUIET_MS);
  assert.equal(f.rows()[0]?.owner,'auto');assert.doesNotMatch(f.rows()[0]!.zh,/确认停止|正在等你/);
});

test('旧的原生预约没有可靠起点时仍静默，已确认的新建失败照常说明',t=>{
  const f=setup(t,'room'),{peer,store}=f;
  store.setSetting(managedRecoveryKey(peer.id),{...f.current(),state:'blocked',preconditionCode:'claude_native_recovery_waiting'});
  assert.equal(f.rows()[0]?.quiet,true);assert.equal(f.rows()[0]?.since,undefined);
  const member={member_id:peer.id,host:peer.host,state:peer.state,owner:peer.owner,address:peer.id,name:peer.name,enabled:true};
  const creation=projectStatus({room:{kind:'room',id:f.group.id,paused:false},members:[{...member,launch_failure:{code:'claude_creation_exhausted'}}]});
  assert.match(creation.status_bar.user!,/连着两次没能启动起来/);
  assert.doesNotMatch(creation.status_bar.user!,/电脑重启后/);
});

test('提前领取恢复额度不算作 worker 等待，提交中断后仍保留实际启动时间',t=>{
  const f=setup(t,'room'),{engine,peer,store}=f;
  const incident=f.current();engine.claim(incident);
  f.at(QUIET_MS);
  const started=Date.now();engine.bindWorker(incident,randomUUID());
  assert.equal(f.rows()[0]?.since,started);assert.equal(f.rows()[0]?.quiet,true);
  f.at(2*QUIET_MS-1);
  const next=new ManagedRecovery(store).observe(peer,f.scope,store.endpoints(peer.id)[0]);
  assert.equal(next.state,'unknown');
  assert.equal(f.rows()[0]?.since,started);assert.equal(f.rows()[0]?.quiet,true);
  engine.absent(next);assert.equal(f.current().attempts.at(-1)?.state,'failed');
  assert.notEqual(f.recovery().precondition,'claude_child_pending');
});
