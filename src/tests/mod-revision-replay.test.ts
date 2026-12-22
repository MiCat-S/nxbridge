import assert from 'node:assert/strict';
import path from 'node:path';
import {test} from 'node:test';
import {Broker,type Adapters} from '../broker/coordinator.js';
import {deliveryHealthKey,roomNoticeScope,type RuntimeNotice} from '../broker/health/contracts.js';
import {GroupHealthNotices} from '../broker/health/group-health-notices.js';
import type {IntegrationEvidence} from '../broker/pairing/pair-anomalies.js';
import {DEFAULT_CONFIG} from '../config/defaults.js';
import {modStaleNotice,recordReloadAttempt,reloadAction,type ReloadUpdate} from '../integration/mod/mod-reload.js';
import {ownedModRefresh,pendingOwnedModLaunch,pendingOwnedModStop,writeOwnedModRefresh,type OwnedModRefresh} from '../integration/mod/owned-mod-refresh.js';
import type {StatusProblem} from '../integration/room-copy.js';
import {MOD_REVISION} from '../mod-revision.js';
import {reconcileHealthMembership} from '../storage/effect-scope.js';
import {Store} from '../storage/store.js';
import type {Actor,Endpoint,Pair,Peer} from '../types.js';
import {VERSION} from '../version.js';
import {fixture,seedPairIssues} from './support/broker-fixture.js';
import {FakeAdapter} from './support/fake-adapter.js';
import {modelTraces} from './support/model-traces.js';
import {registration} from './support/registration.js';
import {temporaryDirectory} from './support/temporary.js';

type Version={pkg:number;rev:number};
type Copy={zh:string;en:string};
type Frame={
  endpoint:Version;loaded:Version;target:Version;verified:number;composer:boolean;fast:boolean;
  since:number;eligible:boolean;phase:string;tool:string;candidate:0|3;tier:0|3;pairIssue:boolean;
  pairNotice:''|'status_text';roomNotice:''|'status_text';modReadView:Copy;statusSnapshot:Copy;pluginFallback:string;
  refresh:string;tracked:boolean;continuous:boolean;
  row:{code:string;kind:string;since:number;visible:boolean;timed:boolean;userStep:string};
};
type Issue={peerId:string;code:string;since:number;quiet:boolean;state?:string;user_step?:string;retrying?:boolean;
  status_text?:Copy;human_message?:string;model_message?:string};
type View={
  integrationIssues:Issue[];integrationAction?:unknown;integrationReloadOutcome?:{kind:string};
  problems?:StatusProblem[];status_bar:{user?:string;info?:string};
};
type Port={
  handoff?:'draining'|'sealed';
  requireComposer(actor:Actor,credential:undefined):void;
  modReadPeer(actor:Actor,receipt:unknown,epoch:string):unknown;
  modRead(actor:Actor,operation:'status',receipt:unknown,epoch:string):Promise<unknown>;
  modReadView(actor:Actor,operation:'status',peer:Peer,endpoint:Endpoint,pair:Pair|undefined,write:false):View;
};
type Ledger={targetRevision:string;scope:string;attemptId:string;eligibility?:{firstCleanAt?:number};attemptedAt?:number;blocked?:unknown;progress?:{kind:string;unknowns?:number}};
type Refresh=OwnedModRefresh&{continuousSince?:number};
const START=1_000_000,OLD='0.0.1',REV='f'.repeat(16);
const elapsed=(at?:number)=>at===undefined?-1:at-START;
const samples:Record<string,[string?,string?]>={
  registerCurrent:[VERSION,MOD_REVISION],registerOld:[OLD,REV],oldPackage:[OLD,MOD_REVISION],
  revisionOnly:[undefined,MOD_REVISION],versionOnly:[VERSION],oldVersionOnly:[OLD],oldRevisionOnly:[undefined,REV],partial:[],
};
const version=(value:Pick<IntegrationEvidence,'modVersion'|'modRevision'>,target:Version)=>({
  pkg:value.modVersion===undefined?-1:value.modVersion===OLD?0:value.modVersion===VERSION?target.pkg:NaN,
  rev:value.modRevision===undefined?-1:value.modRevision===REV?0:value.modRevision===MOD_REVISION?target.rev:NaN,
});
function phase(record?:Ledger){
  if(!record)return'';
  if(record.attemptedAt!==undefined)return'legacy';
  if(record.blocked)return'blocked';
  const progress=record.progress;
  if(progress?.kind==='unknown'&&progress.unknowns===3)return'unconfirmed_limit';
  if(progress?.kind==='auto_refused')return'retry';
  if(progress?.kind==='force_required')return'forced';
  return progress?.kind??'offered';
}
function report(event:string,submit:(update?:ReloadUpdate)=>void){
  if(event==='legacy')return submit();
  if(event==='waiting')return submit({kind:'waiting'});
  if(event==='blocked')return submit({kind:'blocked',blocker:'subagent',completed_at:Date.now()});
  const kind={unknown:'unknown',unconfirmed_limit:'unknown',executed:'executed',unavailable:'unavailable',
    retry:'auto_refused',forced:'force_required'}[event];
  assert.ok(kind,'未知回执 '+event);
  for(let i=event==='unconfirmed_limit'?2:0;i>=0;i--){
    const completed_at=Date.now()-i;
    submit({kind:'reserve',completed_at});
    submit({kind,completed_at,trigger:'turn'} as ReloadUpdate);
  }
}
function refreshFields(event:string):Partial<OwnedModRefresh>{
  switch(event){
    case'waitingBg':return{phase:'waiting'};
    case'stopping':case'launching':return{phase:event,committed:true};
    case'failed':return{phase:'failed',code:'session_not_found',failureSource:'not_stopped'};
    case'retrying':return{phase:'waiting',code:'claude_mod_sync_pending'};
    case'userStep':return{phase:'failed',code:'cli_missing',failureSource:'exited'};
    case'restartedOld':case'syncFailed':return{phase:'failed',code:'claude_mod_sync_unavailable',failureSource:'not_stopped'};
    default:throw Error('未知后台阶段 '+event);
  }
}
const modCode=(code?:string)=>code==='mod_stale'||code==='mod_missing'||code==='claude_mod_restart';
function compareView(view:View,id:string,frame:Frame,fast:boolean,step:string,cleanBoundary=false){
  const {row}=frame,copy=fast?frame.modReadView:frame.statusSnapshot;
  const issues=view.integrationIssues.filter(issue=>issue.peerId===id&&modCode(issue.code));

  const expected=fast&&row.code==='mod_missing'&&!row.visible?'':row.code;
  assert.deepEqual(issues.map(issue=>issue.code),expected?[expected]:[],step);
  const issue=issues[0],outcome=view.integrationReloadOutcome;
  const tool=!outcome?'noEvidence':['pending','unknown'].includes(outcome.kind)?'pending':'terminal';
  assert.equal(tool,frame.tool,step);
  assert.equal(view.integrationAction,undefined,step);
  assert.equal(!!issue?.status_text,!!copy.zh,step);
  assert.equal(!!issue?.model_message,!!copy.en,step);
  assert.equal(!!issue?.human_message,!!frame.pluginFallback,step);
  if(issue){
    assert.equal(elapsed(issue.since),row.since,step);
    assert.equal(!issue.quiet,row.visible,step);
    const kind=issue.user_step||issue.state==='user'?'user':issue.state==='failed'&&!issue.retrying?'standing':'auto';
    assert.equal(kind,row.kind,step);
    if(row.userStep==='nxbridge update')assert.match(issue.user_step!,/nxbridge update/,step);
    else if(!row.userStep)assert.equal(issue.user_step,undefined,step);
    if(issue.status_text){
      const {zh,en}=issue.status_text;
      assert.equal(issue.human_message,zh,step);
      assert.equal(issue.model_message,en,step);
      assert.match(zh,/[\u4e00-\u9fff]/,step);
      assert.doesNotMatch(en,/[\u4e00-\u9fff]/,step);
      assert.equal(/已持续 \d+ 分钟/.test(zh),row.timed,step);
      assert.equal(/ongoing for \d+ min/.test(en),row.timed,step);
    }
  }
  if(!fast){
    const problems=view.problems?.filter(p=>p.member_id===id&&modCode(p.code))??[];

    const projected=row.code==='mod_stale'&&!row.visible&&!cleanBoundary?'':row.code;
    assert.deepEqual(problems.map(p=>p.code),projected?[projected]:[],step);
    const p=problems[0];
    if(p){
      assert.equal(p.quiet!==true,row.visible,step);
      assert.equal(p.owner,row.kind==='user'?'user':'auto',step);
      if(row.visible)assert.deepEqual({zh:p.zh,en:p.en},issue?.status_text,step);
      else assert.ok(!Object.values(view.status_bar).some(line=>line.includes(p.zh)),step);
    }
  }
  return issue?.status_text;
}

function refreshNotices(broker:Broker,peer:Peer){
  const {store,pairAnomalies,deliveryHealth}=broker,member=store.cooperationFor(peer.id)!;
  const {id,kind}=member;
  if(kind==='pair')pairAnomalies.observe(store.pairFor(peer.id)!,peer);
  else new GroupHealthNotices(store,deliveryHealth).refresh({id,kind,subject:peer,membershipId:member.membershipId,
    issues:pairAnomalies.roomIssues(store.rooms.room(id)!,peer),peers:()=>store.rooms.members(id).map(m=>{
      const other=store.peer(m.peerId);
      return{peer:other,scope:roomNoticeScope(id,m.id,other,store.endpoint(other.id)?.epoch,store.bindings.current(other.id)?.epoch)};
    })});
  return store.setting<{notices:RuntimeNotice[]}>(deliveryHealthKey(id,peer.id))?.notices.filter(n=>n.state==='pending')??[];
}
function compareNotices(broker:Broker,peer:Peer,frame:Frame,visible:Copy|undefined,step:string){
  const member=broker.store.cooperationFor(peer.id);
  if(!member){assert.equal(frame.tier,0,step);return;}
  const {kind}=member,notices=refreshNotices(broker,peer).filter(n=>n.kind?.endsWith(':mod_stale'));
  assert.deepEqual(notices.map(n=>n.tier),frame.tier?[frame.tier]:[],step);
  const notice=notices[0];
  if(notice){
    assert.equal(peer.owner,'user',step);
    assert.equal(notice.tier,3,step);assert.notEqual(notice.wake,true,step);
    assert.ok(visible?.en&&notice.message.includes(visible.en),step+' 提醒应沿用当前英文状态');
    assert.doesNotMatch(notice.message,/Call reload_plugins/i,step);
  }
  const hint=notice?'status_text':'';
  assert.equal(kind==='pair'?hint:'',frame.pairNotice,step);
  assert.equal(kind==='room'?hint:'',frame.roomNotice,step);
}

for(const [name,trace] of modelTraces<Frame>('modRevision'))test('Claude 插件修订回放 '+name,async t=>{
  t.mock.timers.enable({apis:['Date'],now:START});
  const tmp=temporaryDirectory(),home=tmp.directory,db=path.join(home,'revision.db');
  function open(){
    const broker=new Broker(new Store(db),{...DEFAULT_CONFIG,implicit:'never',codexHome:home,claudeHome:home,
      claudeBinary:process.execPath,codexBinary:process.execPath},
    {codex:new FakeAdapter(),claude:new FakeAdapter()} as unknown as Adapters,home);
    broker.enableRooms();
    return broker;
  }
  let broker=open(),store=broker.store;
  t.after(async()=>{await broker.stop();store.close();await tmp.cleanup();});
  const input=registration('claude','c');
  input.endpoint.configHome=home;
  const {id}=store.register(input),other=store.register(registration('codex','x'));
  store.pair(id,other.id);
  broker.pairAnomalies.evidence(store.peer(id));
  const integration='integration:'+id,ticket='modReload:'+id,restart='modReloadRestart:'+id,issues='pairIssues:'+id;
  const peer=()=>store.peer(id),endpoint=()=>store.endpoint(id)!,port=()=>broker as unknown as Port;
  const actor=():Actor=>{
    const {key,epoch}=store.bindings.current(id)!;
    return{host:'claude',sessionId:peer().sessionId!,memberId:id,binding:{key,epoch},callId:'replay'};
  };
  const receipt=()=>({native:{pid:endpoint().pid,procStart:endpoint().procStart},revision:MOD_REVISION,sessionId:peer().sessionId});
  const register=(modVersion?:string,modRevision?:string)=>({...input,endpoint:{...input.endpoint,questionSupport:true,modVersion,modRevision}});
  const snapshot=()=>[integration,ticket,restart,issues].map(key=>store.rawSetting(key));
  const stale=()=>broker.pairAnomalies.modStale(peer())?.evidence;
  const refresh=()=>store.setting<Refresh>(restart);
  const track=()=>pendingOwnedModStop(store,id)??pendingOwnedModLaunch(store,id);
  const ledger=()=>store.setting<Ledger>(ticket);
  const initialBinding=actor().binding;
  let previousAttempt:string|undefined;
  async function reopen(repair:boolean){
    await broker.stop();
    store.seal();
    broker=open();store=broker.store;
    if(repair)await broker.pairAnomalies.reconcileAtStartup();
  }
  async function advance(event:string){
    if(/^ms\d+$/.test(event))return t.mock.timers.tick(Number(event.slice(2)));
    if(Object.hasOwn(samples,event)){
      const payload=register(...samples[event]!);
      if(port().handoff)return assert.rejects(broker.dispatch('register',payload),{code:'handoff_retry'});
      assert.equal(store.register(payload).id,id);
      return;
    }
    switch(event){
      case'init':case'read':break;
      case'mcp':broker.pairAnomalies.integration(peer(),{mcp:true});break;
      case'monitorOld':broker.pairAnomalies.integration(peer(),{mod:true,modVersion:OLD,modRevision:REV});break;
      case'fastCurrent':{
        const read=port().modRead(actor(),'status',receipt(),endpoint().epoch);
        if(endpoint().modRevision===MOD_REVISION)await read;
        else await assert.rejects(read,{code:'mod_read_unavailable'});
        break;
      }
      case'rebind':case'pidReuse':case'session':{
        if(event==='session')input.sessionId='new';
        else{
          if(event==='pidReuse')input.endpoint.procStart='reused';
          store.bindings.activate({host:'claude',configHome:home,pid:input.endpoint.pid!,procStart:input.endpoint.procStart!},id,input.sessionId,'reset');
        }
        assert.equal(store.register({...input,contextStart:true}).id,id);
        broker.pairAnomalies.evidence(peer());
        break;
      }
      case'lateForeign':assert.throws(()=>store.register({...register(VERSION,MOD_REVISION),expectedBinding:initialBinding}),{code:'stale_context'});break;
      case'drain':store.modPulses.flush();port().handoff='draining';break;
      case'seal':port().handoff='sealed';break;
      case'restart':await reopen(true);break;
      case'offline':case'online':case'busy':case'idle':store.updatePeer(id,{state:event==='online'||event==='idle'?'ready':event});break;
      case'managed':case'adopt':store.updatePeer(id,{owner:event==='managed'?'nxbridge':'user'});break;
      case'unscopedIssue':store.setSetting(issues,{issues:[{kind:'sentinel'}],notices:[]});break;
      case'pairIssue':seedPairIssues(store,id,[{kind:'sentinel',message:'仅属于原配对'}]);break;
      case'promote':{
        const pair=store.pairFor(id)!;
        store.rooms.adoptPair(pair.id,store.rooms.room(pair.id)!.revision);break;
      }
      case'leave':store.unpair(store.pairFor(id)!.id);break;
      case'rejoin':{
        const current=store.cooperationFor(id);
        if(current)store.rooms.archive(current.id);
        store.pair(id,other.id);break;
      }
      case'repair':{
        reconcileHealthMembership(store,id);
        await broker.pairAnomalies.reconcileAtStartup();
        break;
      }
      case'offer':reloadAction(store,id,stale(),MOD_REVISION);break;
      case'wrongLegacy':store.setSetting(ticket,{scope:'prior',attemptId:'prior',targetRevision:MOD_REVISION,offeredAt:Date.now(),attemptedAt:Date.now()});break;
      case'upgrade':case'packageUpgrade':{

        const old=broker.pairAnomalies.evidence(peer()),previous=ledger(),owned=refresh();
        previousAttempt=previous?.attemptId;
        const targetRevision=event==='upgrade'?'a'.repeat(16):MOD_REVISION;
        old.modStale!.targetRevision=targetRevision;
        if(event==='packageUpgrade')old.modStale!.targetVersion='0.0.2';
        store.setSetting(integration,old);
        if(previous)store.setSetting(ticket,{...previous,targetRevision});
        if(owned)writeOwnedModRefresh(store,id,{...owned,targetRevision});
        await reopen(false);
        break;
      }
      case'lateReport':assert.throws(()=>recordReloadAttempt(store,id,previousAttempt!,MOD_REVISION,stale(),Date.now(),{kind:'waiting'}),{code:'reload_attempt_stale'});break;
      case'waitingBg':case'stopping':case'launching':case'failed':case'retrying':case'userStep':case'syncFailed':case'restartedOld':{
        const member=store.cooperationFor(id)!,{pid,procStart,epoch,bindingEpoch}=endpoint(),evidence=stale()!;
        const value:Refresh={roomId:member.id,membershipId:member.membershipId,sessionId:peer().sessionId!,
          targetRevision:MOD_REVISION,source:{pid:pid!,procStart:procStart!,epoch,bindingEpoch},
          scope:evidence.scope,continuousSince:evidence.continuousSince,at:Date.now(),startedAt:Date.now(),
          phase:'waiting',...(event==='restartedOld'||event==='syncFailed'?refresh():{}),...refreshFields(event)};
        writeOwnedModRefresh(store,id,value);
        break;
      }
      case'settleOriginal':assert.ok(track());writeOwnedModRefresh(store,id,null);break;
      default:report(event,update=>assert.ok(recordReloadAttempt(store,id,ledger()!.attemptId,MOD_REVISION,stale(),Date.now(),update).recorded));
    }
  }
  for(const [index,{event,state}] of trace.entries()){
    const step=name+'['+index+'] '+event;
    await advance(event);
    const saved=snapshot(),member=store.cooperationFor(id),anomalies=broker.pairAnomalies,p=peer(),ep=endpoint();
    const evidence=anomalies.evidence(p,false),key=anomalies.modEvidence(p),current=stale(),record=ledger();
    assert.deepEqual(version(ep,state.target),state.endpoint,step);
    assert.deepEqual(version(evidence,state.target),state.loaded,step);
    assert.equal(elapsed(evidence.currentModAt),state.verified,step);
    assert.equal(elapsed(key?.since),state.since,step);
    const composer=()=>port().requireComposer(actor(),undefined);
    if(state.composer)assert.throws(composer,{code:'composer_unverified'},step);
    else assert.doesNotThrow(composer,step);
    const fast=()=>port().modReadPeer(actor(),receipt(),ep.epoch);
    if(state.fast)assert.doesNotThrow(fast,step);
    else assert.throws(fast,{code:'mod_read_unavailable'},step);
    assert.equal(phase(record?.targetRevision===MOD_REVISION&&record.scope===key?.scope?record:undefined),state.phase,step);
    const dry={setting:store.setting.bind(store),setSetting:()=>{}};
    assert.equal(!port().handoff&&!!reloadAction(dry,id,current,MOD_REVISION),state.eligible,step);
    assert.equal(current&&member?modStaleNotice(store,p,current.since,MOD_REVISION,Date.now(),current.scope)?.tier??0:0,state.candidate,step);
    assert.equal(anomalies.issues(id).some(issue=>issue.kind==='sentinel'),state.pairIssue,step);
    if(event==='repair'&&!state.pairIssue)
      assert.ok(!store.setting<{issues:{kind:string}[]}>(issues)?.issues.some(issue=>issue.kind==='sentinel'),step);
    const owned=ownedModRefresh(store,p,member) as Refresh|undefined;
    assert.equal(!!track(),state.tracked,step);
    assert.equal(!!owned&&!!current&&owned.scope===current.scope&&owned.continuousSince===current.continuousSince,state.continuous,step);
    const full=broker.status(actor()) as View,quick=port().modReadView(actor(),'status',p,ep,store.pairFor(id),false);
    const cleanBoundary=!!current&&record?.targetRevision===MOD_REVISION&&record.scope===current.scope&&
      record.eligibility?.firstCleanAt!==undefined&&member?.paused!==true&&p.state==='ready'&&
      !anomalies.reloadGate?.(p,Date.now(),current.legacyOnly);
    const visible=compareView(full,id,state,false,step,cleanBoundary);
    assert.deepEqual(compareView(quick,id,state,true,step),visible,step);
    const bg=full.integrationIssues.find(issue=>issue.peerId===id&&issue.code==='claude_mod_restart');
    assert.equal(!!bg,state.row.code==='claude_mod_restart',step);
    if(bg)assert.equal(bg.state,state.refresh?refreshFields(state.refresh==='update'?'syncFailed':state.refresh).phase:'detached',step);
    assert.deepEqual(snapshot(),saved,step+' 只读投影不能写账本');
    if(name!=='promoted')compareNotices(broker,p,state,visible,step);
  }
});

test('登记事务回滚后保留未刷新的心跳，交接后按最后一次真实确认保护当前修订',async t=>{
  t.mock.timers.enable({apis:['Date'],now:START});
  const {broker,store,c}=fixture(t),{pairAnomalies}=broker;
  const input=registration('claude','c');
  input.endpoint.configHome=broker.home;
  const beat=(modVersion:string,modRevision:string)=>({...input,endpoint:{...input.endpoint,questionSupport:true,modVersion,modRevision}});
  await broker.dispatch('register',beat(VERSION,MOD_REVISION));
  t.mock.timers.tick(15_000);
  store.transaction(()=>pairAnomalies.integration(c,{mod:true,modVersion:VERSION,modRevision:MOD_REVISION}));
  const key='integration:'+c.id;
  assert.equal(store.setting<IntegrationEvidence>(key)?.currentModAt,START);
  assert.equal(pairAnomalies.evidence(c,false).currentModAt,Date.now());
  t.mock.timers.tick(120_000);
  const rollback=Error('测试回滚');
  assert.throws(()=>store.transaction(()=>{
    store.register(beat(OLD,REV));
    assert.equal(store.endpoint(c.id)?.modRevision,MOD_REVISION);
    throw rollback;
  }),rollback);
  store.modPulses.flush();
  assert.equal(store.setting<IntegrationEvidence>(key)?.currentModAt,START+15_000);
  await broker.dispatch('register',beat(OLD,MOD_REVISION));
  assert.equal(store.endpoint(c.id)?.modVersion,VERSION);
  t.mock.timers.tick(1);
  await broker.dispatch('register',beat(OLD,REV));
  assert.equal(store.endpoint(c.id)?.modRevision,REV);
  assert.equal(pairAnomalies.modStale(c)?.evidence.since,Date.now());
  assert.equal(pairAnomalies.requiresComposer(c),true);
});

test('托管 Claude 失去心跳后，配对和升房都只被动提示连接状态',t=>{
  t.mock.timers.enable({apis:['Date'],now:START});
  const {broker,store,c,x}=fixture(t),pair=store.pair(c.id,x.id);
  const peer=store.updatePeer(c.id,{owner:'nxbridge'});
  broker.pairAnomalies.integration(peer,{mcp:true});
  t.mock.timers.tick(300_000);
  for(const kind of ['pair','room']){
    if(kind==='room')store.rooms.adoptPair(pair.id,store.rooms.room(pair.id)!.revision);
    const notices=refreshNotices(broker,peer).filter(n=>n.kind?.endsWith(':mod_missing'));
    assert.deepEqual(notices.map(n=>n.tier),[3],kind);
    assert.doesNotMatch(notices[0]!.message,/reload[_-]plugins/,kind);
  }
});
