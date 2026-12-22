import assert from 'node:assert/strict';
import path from 'node:path';
import {test} from 'node:test';
import {setImmediate as settle} from 'node:timers/promises';
import {pathToFileURL} from 'node:url';
import {DeliveryHealth} from '../broker/health/delivery.js';
import {holdMarkerWrite,inboxWrites} from '../broker/health/mod-inbox.js';
import {ModOperations} from '../broker/mod-operations.js';
import {PairAnomalies} from '../broker/pairing/pair-anomalies.js';
import {reloadCommand,reloadOutcome,RELOAD_RESULTS,type ReloadCommand,type ReloadUpdate} from '../integration/mod/mod-reload.js';
import type {ModReloadRecord} from '../integration/mod/mod-reload-ledger.js';
import {MOD_REVISION} from '../mod-revision.js';
import {PACKAGE_ROOT} from '../shared/package-location.js';
import type {RoomDelivery} from '../shared/room-model.js';
import {Store} from '../storage/store.js';
import {VERSION} from '../version.js';
import {harness} from './support/mod-harness.js';
import {modelTraces} from './support/model-traces.js';
import {registration} from './support/registration.js';

type Frame={
  phase:string;used:number;localUsed:number;unknowns:number;blocked:number;force:boolean;retry:string;
  leased:boolean;active:boolean;runs:number;inbox:string;localCompact:boolean;compact:boolean;deliverable:boolean;
  current:boolean;row:{code:string;since:number;visible:boolean;timed:boolean};
};
type Request={attempt_id:string;target_revision:string;update:ReloadUpdate};
type Pending=Request&{resolve:(result:unknown)=>void};
type Agent={id:string;kind:string;taskStatus:string};
type Result=typeof RELOAD_RESULTS[number];
function deferred<T>(){
  let resolve!:(value:T)=>void,reject!:(error:Error)=>void;
  const promise=new Promise<T>((ok,fail)=>{resolve=ok;reject=fail;});
  return{promise,resolve,reject};
}
const hook=(file:string)=>import(pathToFileURL(path.join(PACKAGE_ROOT,'plugins/claude/hooks',file+'.js')).href);
const {serviceReload,deferReload}=await hook('reload'),{currentContext}=await hook('mod-control');
const start=1_000_000,old={modVersion:'0.0.1',modRevision:'f'.repeat(16)};
const results:Record<Result,string|Error>={
  deferred:new Error('the turn was interrupted before the command ran'),
  auto_refused:'Skipped the scheduled /reload-plugins, because it may not run on its own.',
  manual_required:new Error('the command left the queue as text for the model; it did not run'),
  force_required:'This reload changes MCP tools. Run /reload-plugins --force to apply.',
  executed:'Reloaded: 1 plugin',unavailable:"/reload-plugins isn't available in this session.",unknown:'',
};
const outcome=(event:string):event is Result=>Object.hasOwn(results,event);



for(const [name,steps] of modelTraces<Frame>('modReload').filter(([,run])=>!run.some(s=>s.event==='managed')))
test('Claude 用户窗口重载回放 '+name,async t=>{
  t.mock.timers.enable({apis:['Date'],now:start});

  t.mock.method(performance,'now',()=>Date.now()-start);
  const store=new Store(':memory:');t.after(()=>store.close());
  const input=registration('claude','session'),native={pid:process.pid,procStart:'test'};
  input.endpoint.configHome=process.cwd();
  const {id}=store.register(input),sender=store.register(registration('codex','other')),group=store.pair(id,sender.id);
  const peer=()=>store.peer(id),endpoint=()=>store.endpoint(id)!;
  store.saveEndpoint({...endpoint(),questionSupport:true,manualReload:true});
  const key='modReload:'+id,ledger=()=>store.setting<ModReloadRecord>(key);
  const actor=()=>{
    const {key,epoch}=store.bindings.current(id)!;
    return{host:'claude',memberId:id,sessionId:input.sessionId,callId:'reload',binding:{key,epoch}};
  };
  const notices=new DeliveryHealth(store);
  let version=VERSION,live=true,exited=false;
  let evidence=new PairAnomalies(store,notices,version);
  const open=()=>new ModOperations(store,evidence,notices,{
    live:()=>live,actor:peer,enabled:()=>true,restarting:()=>false,refreshing:()=>false,compacted:()=>{},wake:()=>{},
  },async records=>records.map(()=>exited?'dead':'alive'));
  let ops=open();
  store.onDeliveryChange=member=>ops.changed(member);
  const post=(request:Request)=>ops.reload({...request,actor:actor(),native});
  const compact=(phase:'enter'|'finish')=>ops.compaction({actor:actor(),native,phase,compact_id:'root'});
  const beat=()=>evidence.integration(peer(),{mod:true,...(loaded?{modVersion:version,modRevision:MOD_REVISION}:old)});
  let loaded=false,boundary=0,completedAt=0,clean=false,localCompact=false,busy=false,localUsed=0,previousRuns=0;
  let route='',copy:RoomDelivery|undefined,checking:ReloadCommand|undefined;
  let request:Pending|undefined,prior:Request|undefined,legacy:Omit<Request,'update'>|undefined;
  let reporting=false,releaseWrite:(()=>void)|undefined,releaseOther:(()=>void)|undefined;
  let queued:RoomDelivery|undefined,oldRequest:Request|undefined;
  let grant:ReturnType<typeof post>|undefined,work:Promise<void>|undefined;
  let verify:ReturnType<typeof deferred<Agent[]>>|undefined,command:ReturnType<typeof deferred<{text:string}>>|undefined;
  const h=await harness();
  const launch=()=>h.run('session.start',{});
  await launch();
  h.response('reload-attempt',(payload:Request)=>{
    const {kind}=payload.update;
    if(kind==='waiting'||kind==='blocked'||kind==='returned'||kind==='invoke')return post(payload);
    const reply=deferred<unknown>();
    request={...payload,resolve:reply.resolve};
    return reply.promise;
  });
  h.response('reload-plugins',()=>{
    command=deferred<{text:string}>();
    return command.promise;
  });
  const offer=()=>{
    const view=ops.status(peer(),true);
    if(releaseWrite||releaseOther||queued||inboxWrites(store).held(id,endpoint())||
      notices.submissionOpen(group.id,id)||store.incomingDeliveryCounts(id).sending)
      assert.equal(view.integrationAction,undefined,'写入或待投递期间不应反复下发预约');
    return view;
  };
  const service=(trigger:string)=>serviceReload(h.$,currentContext(),{
    completedAt:boundary,current:()=>clean&&!busy&&!localCompact,sameTurn:()=>clean&&!localCompact,
  },()=>undefined,offer(),trigger,()=>!busy&&!localCompact);
  async function probe(event:string){
    let first=true;
    h.$.agent.list=async()=>{
      if(!first){
        localUsed=boundary;
        verify=deferred<Agent[]>();
        return verify.promise;
      }
      first=false;
      if(event==='probeError')throw Error('原生探测失败');
      return event==='probeBusy'?[{id:'child',kind:'local_agent',taskStatus:'running'}]:[];
    };
    work=service(event==='probeTurn'?'turn':'status');
    await settle();
  }
  function reply(result:unknown){
    assert.ok(request);
    request.resolve(result);request=undefined;
  }

  async function loseResult(){
    assert.ok(command);
    command.resolve({text:''});command=undefined;
    await settle();reply({recorded:false});await work;
  }
  function inbox(){
    if(notices.submissionOpen(group.id,id))return 'notice';
    if(notices.pendingNoticeReceipts(group.id,id).size)return 'unknown';
    const message=store.restartUnsettled(id);
    return message?.state==='unknown'?'unknown':message?store.cooperationFor(id)!.kind:'';
  }
  const deliverable=()=>live&&!localCompact&&!ops.blocksDelivery(peer())&&!inbox()&&!inboxWrites(store).held(id,endpoint());
  function submit(){
    if(!route||!deliverable())return;
    if(route==='notice'){
      assert.ok(notices.enqueue(group.id,id,{id:'notice',kind:'explicit_recovery',state:'pending',message:'通知'}));
      assert.ok(notices.prepare(group.id,id,'notice'));
    }else{
      const room=store.rooms.room(group.id)!;
      if(route==='room')store.rooms.adoptPair(group.id,room.revision);
      copy=store.rooms.accept({roomId:group.id,expectedRevision:store.rooms.room(group.id)!.revision,
        senderId:sender.id,callId:'delivery',body:'消息',addressees:[{peerId:id,replyRequired:false}]}).deliveries[0]!;
      assert.ok(store.rooms.claim(copy,endpoint().epoch));
    }
    route='';
  }
  async function advance(event:string){
    if(/^ms\d+$/.test(event)){
      t.mock.timers.tick(Number(event.slice(2)));
      return ops.patrol();
    }
    if(event.startsWith('probe'))return probe(event);
    if(event.startsWith('oldReserved')){

      const n=Number(event.at(-1));
      const offer=ops.status(peer(),true).integrationAction!;
      store.setSetting(key,{...ledger(),progress:{kind:'reserved',at:Date.now(),completedAt:n,unknowns:n}});
      previousRuns=boundary=n;live=false;
      legacy={attempt_id:offer.attemptId,target_revision:offer.targetRevision};
      return;
    }
    if(outcome(event)){
      if(legacy){request={...legacy,update:{kind:event,completed_at:boundary},resolve:()=>{}};legacy=undefined;}
      else{
        assert.ok(command);
        const result=results[event];
        if(result instanceof Error)command.reject(result);else command.resolve({text:result});
        command=undefined;
        await settle();
      }
      assert.equal(request?.update.kind,event);
      reporting=true;
      return;
    }
    switch(event){
      case'init':case'beat':beat();break;
      case'read':break;
      case'cleanTurn':case'repeatEnd':

        if(event==='cleanTurn'){boundary++;completedAt=Date.now();clean=true;busy=false;}
        ops.completed(peer(),'turn-'+boundary,completedAt);
        break;
      case'pause':case'unpause':store.setPaused(event==='pause',group.id);break;
      case'turn':clean=false;break;
      case'form':case'tool':case'agent':busy=true;break;
      case'idle':busy=false;break;
      case'compact':localCompact=true;compact('enter');break;
      case'compactGrant':compact('enter');break;
      case'compactEnd':
        localCompact=false;
        if(live)compact('finish');else assert.throws(()=>compact('finish'),{code:'handoff_retry'});
        break;
      case'pair':case'room':case'notice':route=event;break;
      case'submit':submit();break;
      case'write':releaseWrite=inboxWrites(store).submit(endpoint());break;
      case'samePid':releaseOther=inboxWrites(store).submit({...endpoint(),peerId:sender.id});break;
      case'endWrite':assert.ok(releaseWrite);releaseWrite();releaseWrite=undefined;break;
      case'endOther':assert.ok(releaseOther);releaseOther();releaseOther=undefined;break;
      case'marker':holdMarkerWrite(store,sender.id,performance.now()+19_800,endpoint());break;
      case'queue':
        queued=store.rooms.accept({roomId:group.id,expectedRevision:store.rooms.room(group.id)!.revision,
          senderId:sender.id,callId:'queue-'+store.pendingCount()+'-'+localUsed,body:'待投递',addressees:[{peerId:id,replyRequired:false}]}).deliveries[0]!;
        break;
      case'dequeue':assert.ok(queued&&store.rooms.transition(queued,'expired'));queued=undefined;break;
      case'deliveryUnknown':
        if(copy)assert.ok(store.rooms.transition(copy,'unknown'));
        else assert.equal(notices.outcome(group.id,id,'notice','unknown').length,1);
        break;
      case'observed':
        if(copy){assert.ok(store.rooms.transition(copy,'contextObserved'));copy=undefined;}
        else notices.outcome(group.id,id,'notice','submitted');
        break;
      case'waiting':await service('status');assert.equal(ledger()?.progress?.kind,'waiting');break;
      case'oldProbe':{

        const action=offer().integrationAction;
        oldRequest=action&&clean&&!busy&&!localCompact&&boundary>localUsed&&boundary>(action.completedAfter??-1)&&
          (!action.retryTrigger||action.retryTrigger==='status')?
          {attempt_id:action.attemptId,target_revision:action.targetRevision,update:{kind:'reserve',completed_at:boundary}}:undefined;
        break;
      }
      case'oldReserve':
        if(oldRequest&&post(oldRequest).recorded){
          legacy={attempt_id:oldRequest.attempt_id,target_revision:oldRequest.target_revision};
          localUsed=boundary;previousRuns++;
        }
        oldRequest=undefined;break;
      case'reserve':
        if(!request)break;
        assert.equal(request.update.kind,'reserve');
        if(!live){assert.throws(()=>post(request!),{code:'handoff_retry'});reply({recorded:false});await work;break;}
        grant=post(request);
        if(!grant.recorded){reply(grant);await work;grant=undefined;}
        break;
      case'accepted':
        assert.ok(grant);
        reply(live?grant:{recorded:false});grant=undefined;
        await settle();
        break;
      case'invoke':{
        verify?.resolve([]);verify=undefined;await settle();
        const progress=ledger()?.progress;
        if(command)assert.equal(h.commandRuns.at(-1).args,progress&&progress.kind!=='waiting'&&progress.force?'--force':undefined);
        break;
      }
      case'cancel':case'report':
        if(event==='cancel'&&!request){work=deferReload(h.$,currentContext());await settle();}
        assert.ok(request);
        if(!live){assert.throws(()=>post(request!),{code:'handoff_retry'});break;}
        prior=request;reply(post(request));await work;reporting=false;
        break;
      case'lateReport':assert.ok(prior);assert.throws(()=>post(prior!),{code:'reload_attempt_stale'});break;
      case'drain':case'seal':case'acquire':
        live=false;ops.gatesChanged();
        if(event==='seal')ops.close();
        break;
      case'resume':
        live=true;ops=open();ops.gatesChanged();await ops.patrol();
        if(!localCompact&&ops.status(peer(),false).integrationCompact)compact('finish');
        break;
      case'crash':localUsed=0;clean=false;await launch();break;
      case'hostReturned':
        if(legacy){
          h.$.session.info=async()=>({transcriptPath:'/current-transcript.jsonl',state:{status:'idle'}});
          legacy=undefined;
        }else await loseResult();
        await service('status');break;
      case'checkCommand':checking=reloadCommand(store,id);assert.ok(checking);break;
      case'commandEnded':
        assert.ok(checking);
        assert.ok(post({attempt_id:checking.attemptId,target_revision:checking.targetRevision,
          update:{kind:'returned',completed_at:checking.completedAt,lease_id:checking.leaseId}}).recorded);
        legacy=undefined;reporting=false;
        if(command)await loseResult();
        break;
      case'sourceExited':
        assert.deepEqual(reloadCommand(store,id),checking);
        exited=true;await open().patrol();legacy=undefined;reporting=false;
        if(command)await loseResult();
        break;
      case'newVersion':
        loaded=true;localUsed=0;store.saveEndpoint({...endpoint(),modVersion:version,modRevision:MOD_REVISION});beat();break;
      case'upgrade':

        version+='-next';localUsed=0;
        evidence=new PairAnomalies(store,notices,version);ops=open();beat();await ops.patrol();
        break;
      case'rebind':
        store.bindings.activate({host:'claude',configHome:process.cwd(),...native},id,input.sessionId,'reset');
        store.register({...input,contextStart:true,endpoint:{...input.endpoint,questionSupport:true,manualReload:true,...old}});
        clean=false;localUsed=0;beat();break;
      default:assert.fail('未处理的重载事件 '+event);
    }
  }
  for(const [index,{event,state}] of steps.entries()){
    const step=name+'['+index+'] '+event;
    await advance(event);
    const snapshot=store.rawSetting(key),raw=ledger(),identity=evidence.modEvidence(peer());
    const current=identity&&raw?.scope===identity.scope&&raw.targetRevision===MOD_REVISION?raw:undefined;
    const progress=current?.progress,phase=progress?.kind==='waiting'?undefined:progress;
    const kind=phase?.kind==='unknown'?reloadOutcome(store,id,MOD_REVISION,identity)?.kind:phase?.kind;
    assert.equal(kind??'',state.phase,step);
    assert.equal(phase?.completedAt??0,state.used,step);
    assert.equal(phase?.unknowns??0,state.unknowns,step);
    assert.equal(current?.blocked?.turns??0,state.blocked,step);
    assert.equal(phase?.force??false,state.force,step);
    assert.equal(phase?.retryTrigger??'',state.retry,step);
    assert.equal(localUsed,state.localUsed,step);
    assert.equal(raw?.progress?.kind==='reserved',state.leased,step);
    assert.equal(h.commandRuns.length+previousRuns,state.runs,step);

    const active=reloadCommand(store,id),view=ops.status(peer(),false);
    assert.equal(!!command||!!legacy,state.active,step);
    assert.equal(!!active,state.active||reporting,step);
    const address=view.integrationReloadCommand;
    assert.equal(address?.leaseId,active?.legacy&&!loaded?undefined:active?.leaseId,step);
    if(address){
      assert.equal(address.legacy,active!.legacy,step);
      assert.equal(address.attemptId,active!.attemptId,step);
      assert.equal(address.completedAt,active!.completedAt,step);
      assert.equal(address.targetRevision,active!.targetRevision,step);
    }
    assert.equal(!!identity,!state.current,step);
    assert.equal(localCompact,state.localCompact,step);
    assert.equal(!!view.integrationCompact,state.compact,step);
    assert.equal(inbox(),state.inbox,step);
    if(state.inbox==='unknown')assert.ok(ops.busy(peer()),step+' 未结算的原生回执仍然阻止停止进程');
    assert.equal(deliverable(),state.deliverable,step);
    if(live){
      const issue=evidence.modStatus(peer(),true);
      if(!state.row.visible)assert.equal(view.integrationReloadOutcome?.user_step,undefined,step+' 静默时不通过插件返回手动步骤');
      if(state.row.code==='userStep'&&state.phase===''){
        assert.match(issue?.status_text?.zh??'',/已等 5 分钟.*空闲时输入 \/reload-plugins/,step);
        assert.match(issue?.status_text?.en??'',/5 min.*\/reload-plugins/,step);
        assert.equal(issue?.user_step,'/reload-plugins',step);
        assert.equal(view.integrationReloadOutcome?.human_message,issue?.human_message,step);
        assert.equal(view.integrationReloadOutcome?.model_message,issue?.model_message,step);
      }
      const code=issue?.code==='claude_mod_reload_pending'?'commandPending':issue?.state==='user'?'userStep':issue?.code??'';
      assert.deepEqual({code,since:issue?.since===undefined?-1:issue.since-start,visible:!!issue?.status_text,
        timed:/已持续 \d+ 分钟/.test(issue?.status_text?.zh??'')},state.row,step);
    }
    assert.equal(store.rawSetting(key),snapshot,step+' 状态读取不写入账本');
  }
});
