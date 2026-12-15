import test,{type TestContext} from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {writeFileSync} from 'node:fs';
import path from 'node:path';
import {BridgeError,DeliveryError} from '../shared/errors.js';
import type {Endpoint,Peer} from '../types.js';
import {codexWakeScope,directMemberScope} from '../shared/codex-delivery-scope.js';
import {runtimeFor,saveManagedRuntime} from '../hosts/managed-runtimes.js';
import {AgyAdapter} from '../hosts/agy/adapter.js';
import type {CodexRestartOptions} from '../hosts/codex/adapter.js';
import {restartArguments} from '../hosts/codex/codex-restart.js';
import {CodexDirectDelivery} from '../hosts/codex/codex-direct.js';
import {intactCodexRestartSource} from '../hosts/codex/codex-restart-profile.js';
import {CodexIdentityConsent} from '../broker/lifecycle/codex-identity-consent.js';
import type {CodexIdentities} from '../broker/lifecycle/codex-identity.js';
import {saveRoomBatch} from '../broker/rooms/batch-receipt.js';
import {harness,activeRefreshEndpoint} from './support/codex-refresh.js';
import {lifecycle} from './support/broker-fixture.js';
import {withExternalTerminal} from './support/external-terminal.js';
import {modelTraces} from './support/model-traces.js';

const changed={code:'refresh_consent_changed'};
async function setup(t:TestContext,room=true,open=false){
  const f=harness(t),{broker,store,codex}=f,id=f.x.id,ports=broker as any;
  const ep=await activeRefreshEndpoint(f),file=path.join(f.home,'identity.jsonl');
  ep.nativeSession={transcriptPath:file};store.saveEndpoint(ep);
  const peer=store.peer(id),group=store.cooperationFor(id)!.id;
  const b=room?store.placeholder('agy',f.home):f.c;
  if(room){
    store.rooms.join(group,b.id);
    Object.assign(broker.adapters,{agy:new AgyAdapter(broker.home,{},async()=>assert.fail('此夹具不启动原生后台'))});
    broker.installRoomSupport();
  }
  const member=store.cooperationFor(id)!;
  t.mock.method(broker,'pump',async()=>{});
  t.mock.method(broker,'codexHookAutoRefresh',()=>true);
  t.mock.method(ports.hookTrust,'snapshot',()=>({trust:'trusted',revision:'current'}));
  codex.connect=async()=>{throw new BridgeError('codex_identity_conflict','原连接身份冲突');};
  const send=(sender:Peer)=>{
    const message=store.rooms.accept({roomId:group,senderId:sender.id,expectedRevision:store.rooms.room(group)!.revision,
      body:'测试原文不可重投',callId:randomUUID(),addressees:[{peerId:id,replyRequired:false}]}).message;
    const copy=()=>store.rooms.deliveryFor(message.id,id)!;
    assert.ok(store.rooms.claim(copy(),ep.epoch,0));assert.ok(store.rooms.transition(copy(),'contextObserved'));
    return message.id;
  };
  const original={wake:send(f.c),wakeB:send(b),continuation:send(f.c),notice:send(b)},at=Date.now()-1000;
  const wakeKey='roomCodexWake:'+id,directKey='codexDirect:'+id,pendingKey='codexIdentityConsent:'+id;
  const scope=codexWakeScope(peer,ep,member),wake=(turnId:'wake'|'wakeB')=>({scope,anchor:original[turnId],attempts:2,at,turnId});
  if(room)store.setSetting(wakeKey,{scope,items:[wake('wake'),wake('wakeB')]});
  const notice=randomUUID(),health=broker.deliveryHealth;
  health.enqueue(group,id,{id:notice,kind:'old',tier:3,state:'pending',message:'测试原通知不可重投',affectedMessageIds:[original.notice]});
  const attempt=health.prepare(group,id,notice)!.attemptId!;
  const token=room?{id:randomUUID(),anchor:notice}:undefined,callId='nxbridge-'+(token?'room-'+token.id:notice);
  if(token)saveRoomBatch(store,{membershipId:member.membershipId!,sessionId:peer.sessionId!,epoch:ep.epoch,
    transport:'codex',noticeAttempts:{[notice]:attempt}},token,[],[notice]);
  if(!open)health.acknowledge(group,id,notice,'unknown',undefined,attempt);
  store.setSetting(directKey,{scope:JSON.stringify([directMemberScope(member),JSON.stringify([peer.sessionId,ep.epoch])]),
    attempts:[{id:notice,notice:true,noticeAttempt:attempt,at,roomReceipt:token,callId}],
    ...(room?{continuation:{anchor:'nxbridge-'+original.continuation,at,attempts:1,uncertain:true,sources:[{id:original.continuation}]}}:{})});
  const consent=():CodexIdentityConsent=>ports.identityConsent;
  const issue=()=>(ports.identities as CodexIdentities).issue(id);
  const check=async()=>{
    lifecycle(broker).clearBackoff(id);
    await ports.checkCodexIdentities();
    assert.deepEqual(store.faults.status(),[]);
  };
  const proveNotice=async()=>{
    const row=(n:number,payload:object,type='response_item',sampled?:number)=>({timestamp:new Date(at+n).toISOString(),type,payload,
      metadata:{history_sequence:n,sampled_through_sequence:sampled}});
    const output=JSON.stringify({notices:[{notice_id:notice}],room_receipt:token});
    writeFileSync(file,[row(0,{id:peer.sessionId},'session_meta'),
      row(1,{type:'function_call',name:'receive_messages',namespace:'nxbridge',call_id:callId}),
      row(2,{type:'function_call_output',call_id:callId,id:'out',output}),
      row(3,{type:'task_started',turn_id:'sampled'},'event_msg'),row(4,{type:'reasoning'},'response_item',2),
      row(5,{type:'task_complete',turn_id:'sampled'},'event_msg')].map(value=>JSON.stringify(value)+'\n').join(''),'utf8');
    await check();
    assert.equal(health.noticeState(group,id,notice),'submitted');
  };
  const show=()=>{
    const row=issue()!;
    assert.ok(row.unconfirmed,row?.human_message??'未展示确认码');
    const command='nxbridge restart codex --member '+id+' --accept-unconfirmed '+row.unconfirmed.token;
    assert.ok(row.human_message.includes(command));assert.match(row.model_message,/Only with explicit user approval/);
    assert.doesNotMatch(row.human_message,/测试原文|测试原通知/);
    assert.equal(restartArguments(command.split(' ').slice(2)).peer_id,id);
    return row.unconfirmed.token;
  };
  let finish!:(result:object)=>void,stop!:(error:Error)=>void,prepared!:()=>void,options!:CodexRestartOptions;
  const ready=new Promise<void>(resolve=>prepared=resolve);
  let automatic=0,submitted=0;
  const turns:{id:string;status:string}[]=[];
  Object.assign(codex,{restart:async(target:Peer,_endpoint:Endpoint,guard:(stage?:'prepare')=>void,opts:CodexRestartOptions)=>{
    guard('prepare');
    assert.equal(opts.identityMigration,true);assert.equal(opts.beforeStop,undefined);
    await opts.verifyDelivery!({id:target.sessionId!,cwd:target.cwd,turns});
    if(!opts.refreshHooks){guard();automatic++;throw new BridgeError('session_busy','测试保留原会话');}
    guard();options=opts;
    return new Promise((resolve,reject)=>{finish=resolve;stop=reject;prepared();});
  }});
  const signal=()=>{options.claimStop!();options.onStopSubmitted!();submitted++;};
  const command=async(token:string,terminal_origin:unknown)=>{
    const proof={peer_id:id,accept_unconfirmed:token,terminal_origin};
    const params={...proof,request_id:randomUUID(),session_id:peer.sessionId,pair_id:member.id,expected_membership_id:member.membershipId};
    await assert.rejects(broker.dispatch('codex.restart.accept',params),changed);
    await broker.dispatch('codex.restart.accept.target',proof);
    return params;
  };
  const execute=async(params:object)=>{
    const result=broker.dispatch('codex.restart.accept',params).then(value=>({value}),error=>({error}));
    assert.equal(await Promise.race([ready,result]),undefined);
    return{result};
  };
  const pending=()=>store.setting<any>(pendingKey);
  const reload=()=>{
    const record=pending()!;
    store.setSetting(pendingKey,{...record,broker:{pid:2147483647,startedAt:'old'}});
    const next=new CodexIdentityConsent(store,f.home,ports.identityConsent.ports);
    ports.identityConsent=ports.identities.consent=next;
  };
  const successor=(related:boolean)=>{
    const replacement=f.replace(peer,ep);
    const runtime=runtimeFor(f.home,{id:replacement.runtimeId})!.value;
    runtime.sessionVerification={sessionId:peer.sessionId!,restartSourceId:related?ep.runtimeId:randomUUID(),
      profile:{sessionId:peer.sessionId,verified:true,complete:true} as any};
    saveManagedRuntime(f.home,runtime);
    return replacement;
  };
  const verify=(sessionId=peer.sessionId)=>{
    const current=store.endpoint(id)!;
    codex.emit('sessionVerified',{memberId:id,membership:member,sessionId,runtimeId:current.runtimeId,endpoint:current.address});
  };
  return{f,peer,member,ep,b,id,group,ports,original,notice,attempt,directKey,scope,turns,check,show,issue,consent,proveNotice,signal,
    execute,command,pending,reload,successor,verify,automatic:()=>automatic,submitted:()=>submitted,stop:(error:Error)=>stop(error),
    finish:()=>{const current=store.endpoint(id)!;finish({oldPid:ep.pid,pid:current.pid,endpoint:current.address,procStart:current.procStart,runtimeId:current.runtimeId,resumed:{}});}};
}

interface Frame {phase:string;risk:{'#set':string[]};retired:{'#set':string[]};notified:{'#set':string[]}}
for(const [name,frames] of modelTraces<Frame>('identityConsent'))test('Quint 身份冲突确认 '+name,async t=>{
  const h=await setup(t),{f,id,b,group,scope,ports}=h,{store,broker,codex}=f;
  const request_id=randomUUID(),proof=(token:string)=>({peer_id:id,accept_unconfirmed:token});
  let token='',old='',params:object|undefined,pending:Awaited<ReturnType<typeof h.execute>>|undefined;
  await withExternalTerminal(t,async terminal_origin=>{
    const target=(value:string)=>broker.dispatch('codex.restart.accept.target',{...proof(value),terminal_origin});
    for(const {event,state} of frames){
      switch(event){
        case'init':break;
        case'observed':await h.check();break;
        case'present':old=token;token=h.show();if(old)assert.notEqual(token,old);break;
        case'wrongProof':assert.equal(ports.codexWake.complete(id,scope,'other'),false);assert.equal(h.show(),token);break;
        case'wake':case'wakeB':assert.ok(ports.codexWake.complete(id,scope,event));break;
        case'continuation':ports.continuedCodexImages(h.peer,h.ep,'success');break;
        case'notice':await h.proveNotice();break;
        case'poll':{
          const record=store.setting<any>(h.directKey);
          store.setSetting(h.directKey,{...record,checkedAt:Date.now(),attempts:record.attempts.map((item:object)=>({...item,checks:2}))});
          await h.check();assert.equal(h.show(),token);break;
        }
        case'staleToken':await assert.rejects(target(old||token),changed);break;
        case'hookToken':assert.throws(()=>ports.codexHooks.consent(id,token),changed);await assert.rejects(target('a'.repeat(24)),changed);break;
        case'window':ports.nativeControls.claimed(id);assert.equal(h.issue()?.unconfirmed,undefined);break;
        case'handback':ports.nativeControls.claimed(id);break;
        case'idle':break;
        case'terminal':{
          if(state.phase!=='reserved'){await assert.rejects(target(token),changed);break;}
          const selected=await target(token) as any;
          params={...proof(token),terminal_origin,request_id,session_id:selected.session_id,pair_id:selected.pair_id,expected_membership_id:selected.membership_id};
          break;
        }
        case'commit':if(params)pending=await h.execute(params);break;
        case'oldSubmit':await assert.rejects(broker.dispatch('codex.restart.accept',{...params,request_id:randomUUID()}),changed);break;
        case'signal':if(state.phase==='submitted')h.signal();else if(pending)assert.throws(h.signal,
          error=>error instanceof BridgeError&&['handoff_retry','refresh_consent_changed'].includes(error.code));break;
        case'lost':{
          h.stop(new DeliveryError('disconnected','结果不明',true));
          assert.ok('error'in await pending!.result);break;
        }
        case'restart':{
          if(state.phase==='submitted'){
            h.stop(new DeliveryError('disconnected','原协调器中断',true));await pending!.result;pending=undefined;
          }
          h.reload();break;
        }
        case'abort':ports.nativeControls.tryDrain();ports.nativeControls.rollback();break;
        case'restored':{
          codex.connect=async()=>({request:async()=>({})});
          if(state.phase==='cleared'){await h.check();assert.equal(h.issue(),undefined);}
          else assert.equal(h.consent().pending(id),'restart_incomplete');
          break;
        }
        case'beforeStop':
          store.event('codex.restart.result',{requestId:request_id,error:{code:'session_busy',message:'原进程未停',restartPhase:'before_stop'}});
          await h.consent().recover(id);break;
        case'queued':store.updatePeer(id,{state:'busy'});break;
        case'intact':await h.consent().recover(id);break;
        case'wrongSession':h.verify('other');break;
        case'sameProcess':h.verify();break;
        case'originLeft':store.rooms.leave(group,b.id);break;
        case'originRejoined':store.rooms.join(group,b.id);break;
        case'replaceEndpoint':case'successor':h.successor(event==='successor');break;
        case'verified':{
          h.verify();
          if(pending){
            h.finish();const result=await pending.result;
            if(state.phase==='accepted')assert.ok('value'in result&&(result.value as any).restarted);
            else assert.ok('error'in result);
            pending=undefined;
          }
          break;
        }
        default:assert.fail(event);
      }
      if(state.phase==='automatic'){await h.check();assert.equal(h.automatic(),1);}
      if(state.phase==='shown')assert.equal(h.show(),token);
      if(state.phase!=='accepted'){
        const live=ports.codexDirect.status(id);
        const risk=[...ports.codexWake.refreshReservations(id).map((item:{turnId:string})=>item.turnId),
          ...(live?.continuation?['continuation']:[]),...(live?.attempts.length?['notice']:[])];
        assert.deepEqual(risk.sort(),state.risk['#set'].slice().sort(),event);
      }
      if(['interrupted','committing'].includes(state.phase))assert.equal(h.pending()?.phase,'committing',event);
      if(['submitted','replacing'].includes(state.phase))assert.equal(h.pending()?.phase,'submitted',event);
      if(['waiting','accepted','cleared'].includes(state.phase)||state.phase==='superseded'&&event==='verified')assert.equal(h.pending(),undefined,event);
      assert.equal(h.submitted(),Number(['submitted','replacing','accepted','superseded'].includes(state.phase)),event);
      const settled=store.events(0,500).filter(row=>row.type==='codex.identity.consent_settled');
      const retired=(settled[0]?.data as any)?.retired;
      const actual=retired?[...(retired.continuation?['continuation']:[]),...(retired.notices.includes(h.notice)?['notice']:[]),
        ...(['wake','wakeB'] as const).filter(key=>retired.wakes.includes(h.original[key]))]:[];
      assert.deepEqual(actual.sort(),state.retired['#set'].slice().sort(),event);
      assert.equal(settled.length,Number(state.phase==='accepted'));
      const notified=(['A','B'] as const).filter(key=>broker.deliveryHealth.get(group,key==='A'?f.c.id:b.id,'identity-unconfirmed:'+request_id));
      assert.deepEqual(notified,state.notified['#set'],event);
      assert.deepEqual(codex.injected,[]);assert.deepEqual(codex.woken,[]);assert.deepEqual(codex.delivered,[]);
      assert.equal(broker.deliveryHealth.noticeState(group,id,h.notice),state.risk['#set'].includes('notice')?'unknown':'submitted',event);
    }
  });
});

for(const room of [false,true])test('身份确认只接受同批次已结束的未知通知，启动后无新信仍补证 '+room,async t=>{
  const h=await setup(t,room,true),{broker,codex}=h.f,health=broker.deliveryHealth;
  h.ports.startupSubscriptions.set(h.id,{sessionId:h.peer.sessionId,endpoint:h.ep});
  t.mock.method(codex,'hasSubscription',()=>false);
  await h.check();assert.equal(h.issue()?.unconfirmed,undefined);
  health.acknowledge(h.group,h.id,h.notice,'unknown',undefined,randomUUID());
  assert.equal(health.submissionOpen(h.group,h.id),true);
  health.acknowledge(h.group,h.id,h.notice,'unknown',undefined,h.attempt);
  await h.check();const token=h.show();
  await h.proveNotice();
  assert.throws(()=>h.consent().select(h.id,token),changed);
  assert.deepEqual(codex.injected,[]);assert.deepEqual(codex.woken,[]);
});

test('身份确认命令在原连接恢复后不再停止，不签收或重发原文',async t=>{
  const h=await setup(t,false),{broker,codex,store}=h.f;
  await h.check();
  await withExternalTerminal(t,async origin=>{
    const params=await h.command(h.show(),origin);
    await assert.rejects(broker.dispatch('codex.restart.accept',{...params,hooks_refresh:true}));
    await assert.rejects(broker.dispatch('codex.restart.accept',{...params,session_id:'wrong'}),changed);
    codex.connect=async()=>({request:async()=>({})});
    const response=await broker.dispatch('codex.restart.accept',params) as any;
    assert.equal(response.restarted,false);assert.equal(h.issue(),undefined);
    assert.equal(broker.deliveryHealth.noticeState(h.group,h.id,h.notice),'unknown');
    assert.equal(store.setting<any>(h.directKey).attempts.length,1);
    assert.equal(h.submitted(),0);assert.deepEqual(codex.injected,[]);
  });
});

for(const mode of ['信任','预约','升房','接管','正文','忙碌'] as const)test('身份确认在停止信号边界重新核对 '+mode,async t=>{
  const h=await setup(t,mode!=='升房'),{store,c}=h.f;
  await h.check();
  await withExternalTerminal(t,async origin=>{
    const params=await h.command(h.show(),origin),{result}=await h.execute(params);
    if(mode==='信任')t.mock.method(h.ports.hookTrust,'snapshot',()=>({trust:'required'}));
    if(mode==='预约')h.ports.codexWake.complete(h.id,h.scope,'wakeB');
    if(mode==='升房')store.rooms.adoptPair(h.group,store.rooms.room(h.group)!.revision);
    if(mode==='接管')h.ports.nativeControls.claimed(h.id);
    if(mode==='忙碌')store.updatePeer(h.id,{state:'busy'});
    if(mode==='正文'){
      const message=store.rooms.accept({roomId:h.group,senderId:c.id,expectedRevision:store.rooms.room(h.group)!.revision,
        body:'正在写入的消息',callId:randomUUID(),addressees:[{peerId:h.id,replyRequired:false}]}).message;
      assert.ok(store.rooms.claim(store.rooms.deliveryFor(message.id,h.id)!,h.ep.epoch,0));
    }
    assert.throws(h.signal,changed);
    h.stop(Object.assign(new BridgeError('refresh_consent_changed','未提交'),{restartPhase:'before_stop'}));
    assert.ok('error'in await result);
    assert.equal(h.pending(),undefined);assert.equal(h.submitted(),0);
    assert.equal(store.events().filter(row=>row.type==='codex.identity.consent_accepted').length,0);
    assert.deepEqual(h.f.codex.injected,[]);
  });
});

test('身份确认后同类风险逐项补证，未结算来源各收到一次通知',async t=>{
  const h=await setup(t),{store,broker,c}=h.f;
  await h.check();
  await withExternalTerminal(t,async origin=>{
    const params=await h.command(h.show(),origin),{result}=await h.execute(params);
    h.signal();

    assert.ok(h.ports.codexWake.complete(h.id,h.scope,'wakeB'));
    assert.equal(broker.deliveryHealth.noticeState(h.group,h.id,h.notice),'unknown');
    h.successor(true);assert.equal(h.pending()?.phase,'submitted');
    h.verify();h.finish();
    assert.ok('value'in await result);
    const get=(peer:Peer)=>broker.deliveryHealth.get(h.group,peer.id,'identity-unconfirmed:'+params.request_id)!;
    assert.ok(get(c).message.includes(h.original.wake)&&get(c).message.includes(h.original.continuation));
    assert.ok(get(h.b).message.includes(h.original.notice)&&!get(h.b).message.includes(h.original.wakeB));
    assert.equal(broker.deliveryHealth.noticeState(h.group,h.id,h.notice),'unknown');
    for(const message of Object.values(h.original))assert.equal(store.rooms.deliveryFor(message,h.id)?.attempts,1);
    assert.equal(store.events().filter(row=>row.type==='codex.identity.consent_settled').length,1);
  });
});

test('确认前只按原线程的同次已终结唤醒缩小风险，旧许可立即失效',async t=>{
  const h=await setup(t),{broker}=h.f;
  await h.check();
  await withExternalTerminal(t,async origin=>{
    const old=h.show(),params=await h.command(old,origin);
    h.turns.push({id:'wake',status:'completed'},{id:'other',status:'completed'},{id:'wakeB',status:'inProgress'});
    await assert.rejects(broker.dispatch('codex.restart.accept',params),changed);
    assert.equal(h.pending(),undefined);assert.equal(h.submitted(),0);
    assert.deepEqual(h.ports.codexWake.pendingTurnIds(h.id,h.scope),['wakeB']);
    await h.check();assert.notEqual(h.show(),old);
    assert.equal(h.issue()?.unconfirmed?.wake,1);
  });
});

for(const mode of ['升房','替换预约','迟到通知'] as const)test('身份确认在停机提交后区分'+mode,async t=>{
  const h=await setup(t,mode!=='升房'),{store,broker}=h.f;
  await h.check();
  await withExternalTerminal(t,async origin=>{
    const params=await h.command(h.show(),origin),{result}=await h.execute(params);
    h.signal();
    if(mode==='升房')store.rooms.adoptPair(h.group,store.rooms.room(h.group)!.revision);
    else if(mode==='替换预约'){
      const key='roomCodexWake:'+h.id,record=store.setting<any>(key);
      record.items[0].turnId='replacement';store.setSetting(key,record);
    }else{
      assert.ok(h.ports.codexWake.complete(h.id,h.scope,'wakeB'));
      broker.deliveryHealth.acknowledge(h.group,h.id,h.notice,'submitted',undefined,h.attempt);
    }
    const promoted=mode==='升房'?h.pending():undefined;
    h.successor(true);h.verify();h.finish();const response=await result;
    assert.equal(promoted,undefined);
    assert.equal(h.pending(),undefined);
    const settled=store.events().filter(row=>row.type==='codex.identity.consent_settled');
    if(mode==='迟到通知'){
      assert.ok('value'in response);assert.equal(settled.length,1);
      assert.deepEqual((settled[0]!.data as any).retired.notices,[]);
      assert.equal(broker.deliveryHealth.noticeState(h.group,h.id,h.notice),'submitted');
      assert.equal(h.ports.codexDirect.status(h.id)?.attempts.length??0,0);
    }else{
      assert.equal(settled.length,0);
      if(mode==='替换预约')assert.deepEqual(h.ports.codexWake.pendingTurnIds(h.id,h.scope),['replacement','wakeB']);
      assert.equal(broker.deliveryHealth.get(h.group,h.f.c.id,'identity-unconfirmed:'+params.request_id),undefined);
    }
    assert.equal(broker.deliveryHealth.get(h.group,h.b.id,'identity-unconfirmed:'+params.request_id),undefined);
  });
});

for(const submitted of [false,true])test('核实独立替代进程只撤销身份预约，不推断投递或重放，停机回执='+submitted,async t=>{
  const h=await setup(t),{store,broker,codex}=h.f;
  await h.check();
  await withExternalTerminal(t,async origin=>{
    const params=await h.command(h.show(),origin),{result}=await h.execute(params);
    if(submitted)h.signal();
    h.stop(new DeliveryError('disconnected','原协调器中断',true));
    assert.ok('error'in await result);
    h.reload();h.verify();
    assert.ok(h.pending(),'原进程核验不能解除停机未知的预约');
    if(submitted)h.f.replace(h.peer,h.ep);
    else h.successor(true);
    h.verify('other');assert.ok(h.pending());
    h.verify();assert.equal(h.pending(),undefined);
    assert.equal(store.events().filter(row=>row.type==='codex.identity.consent_superseded').length,1);
    assert.equal(broker.deliveryHealth.noticeState(h.group,h.id,h.notice),'unknown');
    assert.deepEqual(h.ports.codexWake.pendingTurnIds(h.id,h.scope),['wake','wakeB']);
    assert.equal(store.setting<any>(h.directKey).attempts.length,1);
    assert.deepEqual(codex.injected,[]);
  });
});

test('原生操作取消本身不作为停机前失败的证据',async t=>{
  const h=await setup(t),{store}=h.f;
  await h.check();
  await withExternalTerminal(t,async origin=>{
    const params=await h.command(h.show(),origin),{result}=await h.execute(params);
    h.stop(new BridgeError('cancelled','操作取消'));assert.ok('error'in await result);
    const record=store.restartRequest(params.request_id);
    assert.equal(record?.type==='codex.restart.result'&&record.error?.restartPhase,undefined);
    assert.equal(h.pending()?.phase,'committing');
    await h.consent().recover(h.id);assert.equal(h.pending(),undefined);
    assert.equal(h.submitted(),0);
  });
});

test('临时订阅只允许为身份迁移证明原代次仍完整，普通刷新维持原限制',async t=>{
  const h=await setup(t),{home}=h.f;
  const runtime=runtimeFor(home,{id:h.ep.runtimeId})!.value;
  runtime.sessionVerification={sessionId:h.peer.sessionId!,profile:{sessionId:h.peer.sessionId} as any};
  saveManagedRuntime(home,runtime);
  const args=[home,h.id,h.peer.sessionId!,h.ep] as const;
  assert.equal(await intactCodexRestartSource(...args),false);
  assert.equal(await intactCodexRestartSource(...args,true),true);
  runtime.sessionVerification.restartSourceId=randomUUID();saveManagedRuntime(home,runtime);
  assert.equal(await intactCodexRestartSource(...args,true),false);
});

for(const room of [false,true])for(const unknown of [false,true])
test('通知写入遇到身份拒绝只收束同次尝试，房间='+room+'，结果不明='+unknown,async t=>{
  const h=await setup(t,room,true),{store,codex,broker,c}=h.f,health=broker.deliveryHealth;
  store.setSetting(h.directKey,null);
  const direct=new CodexDirectDelivery(store,codex,room?{
    scope:()=>directMemberScope(h.member),message:()=>assert.fail(),claim:()=>assert.fail(),transition:()=>assert.fail(),
    batch:(token,claims,notices,noticeAttempts)=>saveRoomBatch(store,{membershipId:h.member.membershipId!,epoch:h.ep.epoch,
      sessionId:h.peer.sessionId!,transport:'codex',noticeAttempts},token,claims,notices),
  }:undefined,room);
  const message={id:h.notice,pairId:h.group,from:c.id,to:h.id,body:'测试通知',callId:h.notice,state:'accepted' as const,createdAt:1,
    updatedAt:1,attempts:0,inReplyTo:null,via:null,evidence:null,error:null,notice:true};
  codex.inject=async()=>{
    assert.equal(health.submissionOpen(h.group,h.id),true);
    assert.equal(health.noticeProof(h.group,h.id,h.notice,h.attempt),undefined);
    throw new DeliveryError('codex_identity_conflict','旧身份',unknown);
  };
  await assert.rejects(direct.deliver(h.peer,h.ep,[message],async()=>({wire:'{}',noticeIds:[h.notice],noticeAttempts:{[h.notice]:h.attempt}}),
    ()=>true,()=>assert.fail(),()=>true,undefined,
    (id,attempt)=>health.acknowledge(h.group,h.id,id,'pending',undefined,attempt),
    (id,attempt)=>health.submissionCurrent(h.group,h.id,id,attempt),
    (id,attempt)=>health.acknowledge(h.group,h.id,id,'unknown',undefined,attempt)),{code:'codex_identity_conflict'});
  assert.equal(health.submissionOpen(h.group,h.id),false);
  assert.equal(health.noticeState(h.group,h.id,h.notice),unknown?'unknown':'pending');
  assert.equal(direct.status(h.id)?.attempts.length,Number(unknown));
  assert.equal(!!health.noticeProof(h.group,h.id,h.notice,h.attempt),unknown);
});
