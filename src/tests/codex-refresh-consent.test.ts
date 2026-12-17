import test,{type TestContext} from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {codexRuntimeRoute} from '../hosts/codex/codex-lineage.js';
import {codexWakeScope} from '../hosts/codex/codex-wake.js';
import {restartArguments} from '../hosts/codex/codex-restart.js';
import {assertNoPendingCodexWork} from '../hosts/codex/codex-runtime-work.js';
import type {CodexRestartOptions} from '../hosts/codex/adapter.js';
import type {Peer,Endpoint} from '../types.js';
import {BridgeError} from '../shared/errors.js';
import {RpcClient} from '../ipc/rpc.js';
import {harness,attachRefreshBroker,activeRefreshEndpoint} from './support/codex-refresh.js';
import {withExternalTerminal} from './support/external-terminal.js';
import {modelTraces} from './support/model-traces.js';

async function consentFixture(t:TestContext,inRoom=false){
  t.mock.timers.enable({apis:['Date'],now:Date.now()});
  const f=harness(t),id=f.x.id;

  if(inRoom){
    const pair=f.store.pairFor(id)!;
    f.store.rooms.adoptPair(pair.id,f.store.rooms.room(pair.id)!.revision);
  }
  const room=f.store.cooperationFor(id)!,peer=f.store.peer(id);
  const ep=await activeRefreshEndpoint(f);
  const broker=f.broker as any,production=broker.codexHooks.hooks;
  let epoch=0,queued=false,stops=0;
  const rpc=new RpcClient(message=>queueMicrotask(()=>rpc.receive({id:message.id,result:{
    data:queued&&message.method==='thread/queue/list'?[{id:'queued'}]:[]}})),()=>{});
  t.after(()=>rpc.close());

  t.mock.method(f.broker,'pump',async()=>{});
  Object.assign(f.hooks,{epoch:()=>epoch,risk:production.risk,retire:production.retire,deliveryWait:production.deliveryWait});
  f.hooks.readiness=async()=>queued?{ready:false,blocker:{kind:'queue',threadId:'x'}}:{ready:true};
  attachRefreshBroker(f);
  const wake='codexWake:'+id,direct='codexDirect:'+id;
  const send=(sender:Peer=f.c,unknown=true)=>{
    const message=f.store.rooms.accept({roomId:room.id,senderId:sender.id,expectedRevision:f.store.rooms.room(room.id)!.revision,
      body:'原文不得进入诊断或重发',callId:randomUUID(),addressees:[{peerId:id,replyRequired:false}]}).message;
    const copy=()=>f.store.rooms.deliveryFor(message.id,id)!;
    assert.ok(f.store.rooms.claim(copy(),ep.epoch,0));
    assert.ok(f.store.rooms.transition(copy(),unknown?'unknown':'contextObserved'));
    return message.id;
  };
  const checkQueue=()=>assertNoPendingCodexWork(rpc,peer.sessionId!);
  (f.codex as any).restart=async(target:Peer,endpoint:Endpoint,guard:(stage?:'prepare')=>void,options:CodexRestartOptions)=>{
    assert.equal(options.refreshHooks,true);
    guard('prepare');await checkQueue();await options.beforeStop!();await options.beforeCommit!();
    await options.verifyDelivery!({id:peer.sessionId!,cwd:peer.cwd,turns:[]},[],undefined,new Set(['x']));
    guard();await checkQueue();guard();options.claimStop!();options.onStopSubmitted!();stops++;
    const replacement=f.replace(target,endpoint);
    return{oldPid:ep.pid,pid:replacement.pid,resumed:{model:'gpt-6.1-sol'}};
  };
  const issue=()=>f.controller.runtimeIssues([id],true)[0];
  const observe=async()=>{f.advance(610000);f.progress();await f.sweep();};
  const token=()=>{
    const row=issue()!;
    assert.ok(row.unconfirmed,row.message+' '+row.error);
    const command='nxbridge restart codex --member '+id+' --accept-unconfirmed '+row.unconfirmed.token;
    assert.ok(row.message.includes(command));assert.match(row.message,/可能没被处理完.*不会重发/);
    assert.doesNotMatch(row.message,/原文不得/);
    assert.match(f.controller.runtimeIssues([id])[0]!.message,/Only with explicit user approval/);
    assert.equal(restartArguments(command.split(' ').slice(2)).peer_id,id);
    return row.unconfirmed.token;
  };
  f.mark();
  return{f,ep,room,peer,id,wake,direct,send,issue,observe,token,checkQueue,queue:()=>queued=true,epoch:()=>epoch++,stops:()=>stops};
}

for(const missingFirst of [false,true])test('旧唤醒缺原端点时停止轮询，补回后只复核仍存活的代次 '+missingFirst,async t=>{
  const {f,ep,room,peer,id,wake,send,observe,token,stops}=await consentFixture(t);
  const live={...ep,epoch:'live',active:false,managedSessionId:peer.sessionId!};
  const missing={...live,epoch:'missing',pid:2147483647,procStart:'1'};
  const reserve=(old:Endpoint)=>({scope:codexWakeScope(peer,old,room),anchor:send(f.c,false),attempts:1,at:1,turnId:old.epoch});
  const common=reserve(missingFirst?missing:live),other=reserve(missingFirst?live:missing);
  f.store.saveEndpoint(live);
  f.store.setSetting(wake,common);
  f.store.setSetting('roomCodexWake:'+id,{scope:other.scope,items:[other]});
  const restart=t.mock.method(f.hooks,'restart');
  await observe();assert.equal(restart.mock.callCount(),1);
  t.mock.timers.tick(300001);
  const original=token();
  await observe();await observe();
  assert.equal(restart.mock.callCount(),1);assert.equal(token(),original);
  f.store.saveEndpoint(missing);
  assert.throws(()=>f.controller.consent(id,original),{code:'refresh_consent_changed'});
  await observe();await observe();
  assert.equal(restart.mock.callCount(),3);assert.equal(stops(),0);
  f.store.saveEndpoint({...live,pid:2147483647,procStart:'1'});
  await observe();assert.equal(stops(),1);
});

interface Frame {phase:string;kind:string;hard:boolean;notice:number}
for(const [name,frames] of modelTraces<Frame>('refreshConsent'))test('Quint 用户确认未决刷新 '+name,async t=>{
  const inRoom=frames.some(({event})=>event==='join'||event==='leaveA');
  const {f,ep,room,peer,id,wake,direct,send,issue,observe,token,checkQueue,queue,epoch,stops}=await consentFixture(t,inRoom);
  const scope=codexWakeScope(peer,ep,room),unknown:string[]=[];
  let request='',oldRequest='',shown='',oldToken='',hard=false,stopped=false,notified=0;
  let second:Peer|undefined,backlog:string|undefined;
  let autoStarts=0;
  const restart=f.hooks.restart;
  const checks:string[]=[];
  f.hooks.restart=async(...args)=>{
    autoStarts++;
    if(!frames.some(frame=>frame.event==='recheck'))return restart(...args);
    const next=randomUUID();args[2](next);checks.push(next);f.controller.committing(next);
    if(shown){
      assert.equal(f.controller.consent(id,shown).accept_unconfirmed,shown);
      assert.throws(()=>f.controller.consent(id,shown,randomUUID()),{code:'restart_in_progress'});
    }
    f.controller.deliveryFailed(next,(f.broker as any).refreshRisk(peer,ep),'history_read_unverified');
    throw Object.assign(new BridgeError('history_read_unverified','记录暂缺'),{restartPhase:'before_stop',restartMaintenanceResumeSubmitted:true});
  };
  const abort=()=>{
    oldRequest=request;oldToken=shown;
    f.controller.finishConsent(request,Object.assign(new BridgeError('handoff_retry','预检撤销'),{restartPhase:'before_stop'}));
  };
  const stale={code:'refresh_consent_changed'},revoked={code:'handoff_retry'};
  for(const {event,state} of frames){
    switch(event){
      case'init':break;
      case'unknown':unknown.push(send());break;
      case'mixed':{
        second=f.store.placeholder('agy',f.home);f.store.rooms.join(room.id,second.id);
        unknown.push(send(),send(second),send(second));break;
      }
      case'wake':f.store.setSetting(wake,{scope,anchor:send(f.c,false),attempts:1,at:1});break;
      case'continuation':f.store.setSetting(direct,{scope:JSON.stringify([room.id,JSON.stringify([peer.sessionId,ep.epoch])]),attempts:[],
        continuation:{anchor:'nxbridge-'+send(f.c,false),attempts:1,uncertain:true,at:Date.now()}});break;
      case'poll':{
        const record=f.store.setting<any>(direct)!;
        f.store.setSetting(direct,{...record,checkedAt:Date.now(),wait:{since:Date.now()},attempts:record.attempts.map((item:object)=>({...item,checks:2}))});
        assert.equal(issue()?.unconfirmed?.token,shown);break;
      }
      case'backlog':
        backlog=f.store.rooms.accept({roomId:room.id,senderId:f.c.id,expectedRevision:f.store.rooms.room(room.id)!.revision,
          body:'还在等待第一次投递',callId:randomUUID(),addressees:[{peerId:id,replyRequired:false}]}).message.id;break;
      case'recheck':{
        await observe();assert.equal(checks.length,2);assert.notEqual(checks[0],checks[1]);
        assert.equal(token(),shown);break;
      }
      case'patrol':{
        const before=autoStarts;
        await observe();assert.equal(autoStarts,before);assert.equal(issue()?.unconfirmed?.token,shown);break;
      }
      case'queued':queue();hard=true;break;
      case'held':{
        const copy=f.store.rooms.deliveryFor(unknown[0]!,id)!;
        assert.ok(f.store.rooms.transition(copy,'held'));break;
      }
      case'child':f.store.setSetting('subagentCompletions:'+id,{scope,pending:[{key:'child',offered:true,notified:true}]});break;
      case'fail':
        await observe();
        if(!shown)assert.equal(issue()?.unconfirmed,undefined,'尚未满五分钟');
        t.mock.timers.tick(300001);
        assert.equal(stops(),0);
        if(state.hard){
          const current=issue()!;
          assert.ok(['queue','held','child_unverified'].includes(current.refresh_wait!));
          assert.doesNotMatch(current.message,/open codex|restart codex|--accept-unconfirmed/);
          assert.equal(current.unconfirmed,undefined);
        }
        break;
      case'show':
        if(state.phase==='offer')shown=token();
        else assert.equal(issue()?.unconfirmed,undefined);
        break;
      case'user':
        if(state.phase!=='reserved'){assert.throws(()=>f.controller.consent(id,shown||'0'.repeat(24)),stale);break;}
        request=randomUUID();
        f.controller.consent(id,shown,request);
        f.store.event('codex.restart.requested',{requestId:request,hooksRefresh:true,peerId:id,sessionId:peer.sessionId,
          expectedRuntime:codexRuntimeRoute(ep),brokerPid:2147483001,brokerGeneration:'old-broker'});
        f.controller.requested(request);
        assert.throws(()=>f.controller.consent(id,shown),stale);break;
      case'oldUser':
        assert.notEqual(shown,oldToken);
        assert.throws(()=>f.controller.consent(id,oldToken),error=>error instanceof BridgeError&&error.message.includes(shown));break;
      case'oldFailure':f.controller.deliveryFailed(oldRequest,undefined);assert.equal(issue()?.unconfirmed,undefined);break;
      case'oldSubmit':assert.throws(()=>f.controller.checkRequest(oldRequest),revoked);break;
      case'oldComplete':f.controller.verified(peer,randomUUID(),true,randomUUID());assert.equal(f.controller.deliveryHold(id),'restart_incomplete');break;
      case'wrong':assert.throws(()=>f.controller.consent(f.c.id,shown),stale);break;
      case'auto':assert.throws(()=>f.controller.checkRequest(randomUUID()),revoked);break;
      case'partner':{
        const actor={host:'claude',sessionId:'c',callId:'manual'};

        await assert.rejects(f.broker.dispatch('codex.restart.target',{partner:true,actor,accept_unconfirmed:shown}));
        assert.equal(f.store.partnerRestartUnsettled(room.id,id)?.state,'unknown');break;
      }
      case'change':
        f.store.setSetting(wake,{...f.store.setting<object>(wake),at:2});
        assert.throws(()=>f.controller.checkRequest(request),revoked);abort();break;
      case'busy':f.store.updatePeer(id,{state:'busy'});assert.throws(()=>f.controller.checkRequest(request),revoked);abort();break;
      case'idle':f.store.updatePeer(id,{state:'ready'});break;
      case'handoff':epoch();assert.throws(()=>f.controller.checkRequest(request),revoked);abort();break;
      case'commit':f.controller.checkRequest(request);f.controller.committing(request);assert.equal(f.controller.deliveryHold(id),'restart_in_progress');break;
      case'submit':{
        const submit=async()=>{await checkQueue();f.controller.checkRequest(request);f.controller.stopping(request);stopped=true;};
        if(state.phase==='submitted')await submit();
        else{await assert.rejects(submit);if(request)abort();}
        break;
      }
      case'join':case'leaveA':{
        const target=event==='join'?id:f.c.id;
        const old=f.store.rooms.leave(room.id,target)!,current=f.store.rooms.join(room.id,target);
        assert.notEqual(current.id,old.id);
        if(target===id){
          assert.deepEqual(f.store.refreshCopies(peer),[]);
          assert.equal(issue()?.unconfirmed,undefined);
          if(shown)assert.throws(()=>f.controller.consent(id,shown),stale);
        }
        break;
      }
      case'lost':
        f.controller.finishConsent(request,new BridgeError('restart_incomplete','连接关闭'));
        assert.equal(f.controller.deliveryHold(id),'restart_incomplete');break;
      case'beforeStop':assert.equal(f.controller.deliveryHold(id),undefined);break;
      case'restart':oldRequest=request;epoch();f.reload();assert.equal(f.controller.deliveryHold(id),'restart_incomplete');break;
      case'intact':f.hooks.autoRefresh=()=>false;await f.controller.refresh();assert.equal(f.controller.deliveryHold(id),undefined);break;
      case'verified':{
        f.requests.add(request);
        if(state.phase==='accepted'&&f.controller.deliveryHold(id)){
          assert.throws(()=>f.store.transaction(()=>{
            f.controller.verified(peer,randomUUID(),true,ep.runtimeId);
            throw Error('模拟核验结算回滚');
          }),/模拟核验/);
          assert.ok(f.controller.deliveryHold(id));
        }
        f.store.transaction(()=>f.controller.verified(peer,randomUUID(),true,ep.runtimeId));
        f.requests.delete(request);
        assert.equal(f.controller.deliveryHold(id),undefined);
        const notice=(sender:Peer)=>f.broker.deliveryHealth.get(room.id,sender.id,'refresh-unconfirmed:'+request);
        notified=(notice(f.c)?1:0)+(second&&notice(second)?2:0);
        if(state.phase==='accepted'){
          assert.equal(f.store.refreshCopies(peer).length,0);
          assert.equal(f.store.setting(wake)??null,null);
          assert.equal(f.store.events().filter(e=>e.type==='codex.hooks.consent_settled').length,1);
          if(second)assert.ok(unknown.slice(1).every(message=>notice(second!)!.message.includes(message)));
        }
        break;
      }
      default:assert.fail(event);
    }
    assert.equal(notified,state.notice,event);
    assert.equal(stopped,['submitted','accepted','superseded'].includes(state.phase),event);
    assert.equal(stops(),0,'自动路径永远不能代替用户接受');
    if(hard)assert.ok(!stopped);
  }
  for(const messageId of unknown){
    const original=f.store.rooms.delivery({messageId,membershipId:room.membershipId!})!;
    assert.equal(original.peerId,id);
    assert.ok(['unknown','held'].includes(original.state));
  }
  if(backlog){
    assert.equal(f.store.message(backlog).state,'accepted');assert.equal(f.store.message(backlog).attempts,0);
    assert.equal(f.store.setting(direct)??null,null);
  }
  assert.equal(f.codex.injected.length,0);
});

test('历史复查在请求登记前等待或失败时保留原凭据和已展示命令，新的阻挡仍会撤销',async t=>{
  const {f,id,ep,peer,send,observe,token,queue,issue}=await consentFixture(t);
  const message=send(),request=randomUUID();
  f.hooks.restart=async(_peer,_endpoint,onRequest)=>{
    onRequest(request);f.controller.committing(request);
    f.controller.deliveryFailed(request,(f.broker as any).refreshRisk(peer,ep),'history_read_unverified');
    throw Object.assign(new BridgeError('history_read_unverified','记录暂缺'),{restartPhase:'before_stop'});
  };
  await observe();t.mock.timers.tick(300001);
  const shown=token(),saved=f.store.rawSetting('codexHookRestarts');
  let entered!:()=>void,release!:()=>void;
  const started=new Promise<void>(resolve=>entered=resolve),pending=new Promise<void>(resolve=>release=resolve);
  f.hooks.restart=async()=>{
    entered();await pending;
    throw Object.assign(new BridgeError('timeout','尚未登记请求'),{restartPhase:'before_stop'});
  };
  const checking=observe();
  try{
    assert.equal(await Promise.race([started.then(()=>true),checking.then(()=>false)]),true,'没有复查原风险');
    assert.equal(f.controller.consent(id,shown).accept_unconfirmed,shown);
    assert.throws(()=>f.controller.consent(id,shown,randomUUID()),{code:'restart_in_progress'});
    assert.equal(token(),shown);
  }finally{release();await checking;}
  assert.equal(f.controller.consent(id,shown).accept_unconfirmed,shown);
  const read=f.hooks.readiness;
  f.hooks.readiness=async()=>{throw new BridgeError('timeout','未取得新的就绪证据');};
  await observe();assert.equal(token(),shown);
  assert.equal(f.store.rawSetting('codexHookRestarts'),saved);
  f.hooks.readiness=read;queue();await observe();
  assert.equal(issue()?.unconfirmed,undefined);
  assert.throws(()=>f.controller.consent(id,shown),{code:'refresh_consent_changed'});
  assert.equal(f.store.message(message).state,'unknown');assert.equal(f.codex.injected.length,0);
});

test('用户确认后仍有进程时撤销旧命令并保留消息，维护进度不能自动重提',async t=>{
  const {f,id,ep,send,observe,token,issue,stops}=await consentFixture(t);
  const message=send(),request=randomUUID();
  let work=0;Object.assign(f.hooks,{workProgress:()=>work});
  await observe();t.mock.timers.tick(300001);
  const shown=token();work++;
  f.controller.consent(id,shown,request);
  f.controller.finishConsent(request,Object.assign(new BridgeError('runtime_workload_active','原进程仍在运行'),{
    restartPhase:'before_stop',restartBlocker:{pid:ep.pid,procStart:ep.procStart}}));
  assert.equal(issue()?.blocker?.pid,ep.pid);
  assert.equal(issue()?.retry_command,undefined);assert.equal(issue()?.unconfirmed,undefined);
  assert.throws(()=>f.controller.consent(id,shown),{code:'refresh_consent_changed'});
  const reads=t.mock.method(f.hooks,'readiness',async()=>({ready:false}));
  f.reload();await observe();assert.equal(reads.mock.callCount(),0);
  work++;await f.sweep();assert.equal(reads.mock.callCount(),1);
  assert.equal(f.store.message(message).state,'unknown');assert.equal(stops(),0);
});

test('历史缺口复查不重复扣维护次数，同一风险沿用原令牌，历史补全后自动继续',async t=>{
  const {f,id,ep,peer,send,observe,token}=await consentFixture(t);
  send();
  const broker=f.broker as any,normal=f.hooks.restart;
  let checks=0;
  f.hooks.restart=async(target,endpoint,onRequest)=>{
    checks++;
    if(checks===4){
      f.replace(target,endpoint);f.controller.completed(peer);
      return{restarted:true};
    }
    const request=randomUUID();onRequest(request);f.controller.committing(request);
    f.controller.deliveryFailed(request,broker.refreshRisk(peer,ep),'history_read_unverified');
    throw Object.assign(new BridgeError('history_read_unverified','记录暂缺'),{restartPhase:'before_stop',restartMaintenanceResumeSubmitted:true});
  };
  await observe();t.mock.timers.tick(300001);
  const first=token();
  await observe();await observe();
  assert.equal(checks,3);assert.equal(f.controller.consent(id,first).accept_unconfirmed,first);
  assert.equal(token(),first);
  await observe();assert.equal(checks,4);assert.equal(f.controller.deliveryHold(id),undefined);
  f.hooks.restart=normal;
});

test('独立终端接受一次未确认结果，按原会话恢复后另一次刷新不受阻，旧令牌返回当前提示',async t=>{
  const {f,id,peer,room,send,observe,token,stops}=await consentFixture(t);
  const message=send();
  await observe();t.mock.timers.tick(300001);
  const shown=token();
  await withExternalTerminal(t,async terminal_origin=>{
    const proof={peer_id:id,accept_unconfirmed:shown,terminal_origin};
    const preflight=()=>f.broker.dispatch('codex.restart.accept.target',proof);
    const stale={code:'refresh_consent_changed'};
    await assert.rejects(f.broker.dispatch('codex.restart.accept.target',{...proof,peer_id:f.c.id}),stale);
    await assert.rejects(f.broker.dispatch('codex.restart.accept.target',{...proof,accept_unconfirmed:'f'.repeat(24)}),
      error=>error instanceof BridgeError&&error.message.includes(shown)&&!error.message.includes('nxbridge status'));
    const target=await preflight() as any;
    const request_id=randomUUID(),params={...proof,pair_id:target.pair_id,expected_membership_id:target.membership_id,session_id:target.session_id,request_id};
    await assert.rejects(f.broker.dispatch('codex.restart.accept',{...params,session_id:'other'}),stale);
    const result=await f.broker.dispatch('codex.restart.accept',params) as any;
    assert.ok(result.restarted);assert.equal(result.session_id,peer.sessionId);assert.equal(stops(),1);
    assert.equal(f.store.message(message).state,'unknown');assert.deepEqual(f.store.refreshCopies(peer),[]);
    assert.ok(f.broker.deliveryHealth.get(room.id,f.c.id,'refresh-unconfirmed:'+request_id)?.message.includes(message));
    assert.equal(f.store.events().filter(e=>e.type==='codex.hooks.consent_accepted').length,1);
    await assert.rejects(preflight(),/这条命令已经失效.*没有需要你确认的操作/);
    assert.equal(stops(),1);assert.equal(f.codex.injected.length,0);
  });
  f.mark();await observe();assert.equal(stops(),2);
  assert.equal(f.store.message(message).state,'unknown');
});
