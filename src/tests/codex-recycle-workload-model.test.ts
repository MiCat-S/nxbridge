import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdirSync,writeFileSync} from 'node:fs';
import path from 'node:path';
import {test,type TestContext} from 'node:test';
import {CodexRecycle,codexRecycleWorkKind,recycleCensusWait,type CodexRecyclePorts} from '../broker/recovery/codex-recycle.js';
import {ManagedRecovery,recycleWaitingStatus} from '../broker/recovery/managed-recovery.js';
import {collectCodexRecycleWork,readCodexRecycleScope,retireCodexRecycleOld} from '../hosts/codex/codex-recycle.js';
import {readSessionProfile} from '../hosts/codex/codex-session-profile.js';
import {Broker,type Adapters} from '../broker/coordinator.js';
import {DEFAULT_CONFIG} from '../config/defaults.js';
import {CodexAdapter} from '../hosts/codex/adapter.js';
import {CodexNativeRpc} from '../hosts/codex/codex-native-rpc.js';
import {runtimeFor,saveManagedRuntime,type ManagedRuntime} from '../hosts/managed-runtimes.js';
import {FakeAdapter} from './support/fake-adapter.js';
import {managedMarker} from '../install/installation.js';
import {RpcClient} from '../ipc/rpc.js';
import type {OwnedProcessRecord} from '../process/owned-processes.js';
import type {ProcessIdentity} from '../process/process.js';
import type {ProcessState} from '../process/process-stop.js';
import type {WorkloadProcesses} from '../process/runtime-workload.js';
import {BridgeError} from '../shared/errors.js';
import {Store} from '../storage/store.js';
import {modelTraces} from './support/model-traces.js';
import {registration} from './support/registration.js';
import {temporaryDirectory} from './support/temporary.js';

interface Frame {
  workload:{kind:string;unattested:number;unresolved:boolean}[];
  recovery:{phase:string;pinned:number;stops:number;launches:number;resumes:number;admitted:number;results:number;step:string;detached:boolean}[];
}
const traces=new Map(modelTraces<Frame>('recycleWorkload'));


function fixture(t:TestContext,close?:()=>void|Promise<void>){
  const tmp=temporaryDirectory(),home=tmp.directory,file=(id:string)=>path.join(home,id+'.jsonl');
  t.after(async()=>{await close?.();await tmp.cleanup();});
  const line=(type:string,payload:object)=>JSON.stringify({timestamp:'2026-12-16T00:00:00Z',type,payload})+'\n';
  const finish=(id:string,turn_id:string)=>writeFileSync(file(id),line('session_meta',{id,cwd:home})+
    line('event_msg',{type:'task_started',turn_id})+line('event_msg',{type:'task_complete',turn_id}));
  for(const id of ['root','child'])finish(id,id+'-turn');
  const image=(name:string)=>path.join(home,name+(process.platform==='win32'?'.exe':''));
  const helperImage=image('codex-code-mode-host'),outside=path.join(home,'other',path.basename(helperImage));
  mkdirSync(path.dirname(outside));
  for(const name of [helperImage,outside,image('codex')])writeFileSync(name,'隔离映像');
  const script=path.join(home,'plugin-cli'),nodePath=path.dirname(process.execPath);
  writeFileSync(script,'#!/usr/bin/env node\n',{mode:0o755});
  const plugin={name:'sample',version:'1',marketplaceName:'local',enabled:true,installed:true};
  const root=path.join(home,'plugins','cache','local','sample','1','.codex-plugin');
  mkdirSync(root,{recursive:true});
  writeFileSync(path.join(root,'plugin.json'),JSON.stringify({name:'sample',version:'1',mcpServers:{server:{command:script,args:['--mcp']}}}));
  const entry=path.join(home,'mcp-entry.mjs');
  mkdirSync(path.join(home,'run'));
  writeFileSync(path.join(home,'run','runtime-10-100.json'),JSON.stringify({owner:managedMarker(home),pid:10,generation:'100',entry}));
  const processOf=(pid:number,parentPid:number,image=process.execPath,startedAt='100')=>
    ({pid,parentPid,name:path.basename(image),image,startedAt});
  const owner=processOf(1,0),native=processOf(7,1,image('codex')),helper=processOf(9,7,helperImage),server=processOf(10,7);
  const tool=processOf(11,7),child=processOf(12,10),clean=[helper,server],mixed=[...clean,tool];
  const rows:Record<string,ProcessIdentity[]>={
    helper:[helper],helperAlias:[{...helper,image:outside}],helperArgs:[helper],configuredChild:[server,child],
    pluginChild:[...clean,child],pluginDisabled:[server],brokerPath:[server],foreignChild:[server,{...child,parentPid:90}],
    reusedPid:[server],mixed,preflight:[...clean,processOf(12,7)],lastScan:[...clean,processOf(13,7)],
    reused:[...clean,{...tool,startedAt:'101'}],group:[server,child],renewed:mixed,missingStart:[{...tool,startedAt:''}],
    unreadable:[server],bridge:[server],bridgeArgs:[server],bridgeHost:[server],wrongVersion:[server],
  };
  const grouped=(value:ProcessIdentity)=>({...value,group:value.pid===native.pid?1:server.pid,session:1});
  const old={runtimeId:'old',pid:native.pid,procStart:native.startedAt,endpoint:'original'};
  let lateMember=false;
  async function collect(event:string,probe?:Parameters<typeof collectCodexRecycleWork>[0]['probeWork']){
    const processes=rows[event]??clean,detached=event==='group',direct=event==='configuredChild';
    const runtime:ManagedRuntime={id:'old',createdAt:0,kind:'owned',state:'ready',owner:'test',endpoint:old.endpoint,
      configHome:home,sessionId:'root',launchEnvironment:{path:direct?nodePath:undefined}};
    const record:OwnedProcessRecord={version:1,id:'owner',home,role:'codex-runtime',createdAt:0,identity:owner,native,
      proof:{kind:'spawn',launchId:'old'},...(detached?{posixGroup:true}:{windowsJob:'test-job'})};
    let round=0;
    if(event==='renewed')finish('child','next');
    const active=(id:string)=>event==='active'&&id==='root'||id==='child'&&(event==='childStarts'&&round===2||event==='childStops'&&round===1);
    const family=(sample=round)=>event==='childLeaves'&&sample===2?['root']:['root','child'];
    const rpc=new RpcClient(request=>queueMicrotask(()=>{
      const reply=(result:object)=>rpc.receive({id:request.id,result});
      const id=request.params?.threadId;
      switch(request.method){
        case 'thread/loaded/list':return reply({data:family(round+1)});

        case 'thread/list':round++;return reply({data:family().map(id=>({id,cwd:home,path:file(id),status:{type:active(id)?'active':'idle'},
          ...(id==='child'?{parentThreadId:'root'}:{})}))});
        case 'thread/turns/list':return reply({data:[{id:event==='renewed'&&id==='child'?'next':id+'-turn',status:active(id)?'inProgress':'completed'}]});
        case 'config/read':
          if(event==='noConfig')return rpc.receive({id:request.id,error:{code:-32603,message:'取证暂不可用'}});
          return reply({config:{mcp_servers:direct?{direct:{command:script,args:['--mcp']}}:{},features:{plugins:!direct}}});
        default:assert.fail(request.method);
      }
    }),()=>{},'隔离目录');
    const io:WorkloadProcesses={
      platform:detached?'linux':'win32',ancestors:async()=>[native,owner],identity:async()=>assert.fail('完整快照无需补查'),
      descendants:async()=>{
        if(event==='noCensus')throw new BridgeError('process_census_incomplete','缺少部分进程');
        return [native,...(detached?[]:processes)];
      },
      children:async parents=>processes.filter(row=>parents.includes(row.parentPid)),
      state:async row=>event==='reusedPid'&&row.pid===server.pid?'dead':'alive',
      groups:async()=>[native,server,child,...lateMember?[processOf(15,10)]:[]].map(grouped),
      arguments:async row=>{
        if(event==='unreadable')throw Error('无法读取参数');
        if(event.startsWith('bridge'))return [process.execPath,'--no-warnings',entry,'mcp','--host',event==='bridgeHost'?'claude':'codex',...event==='bridgeArgs'?['extra']:[]];
        if(row.pid===helper.pid)return [row.image!,'--listen','grpc+stdio://',...event==='helperArgs'?['--extra']:[]];
        return row.pid===server.pid?[process.execPath,script,'--mcp']:[process.execPath,'--tool'];
      },
    };
    const probes:string[]=[];
    try{
      const scope=await readCodexRecycleScope(rpc,'root'),profile=await readSessionProfile(file('root'),'root',{trackWork:true});
      const result=await collectCodexRecycleWork({home,cwd:home,rpc,runtime,native,records:[record],scope,profile,
        probeWork:async(inspector,id)=>{
          probes.push(round+id);
          if(probe)return probe(inspector,id,runtime);
          if(event==='noHistory')return 'unknown';
          return event==='queueStarts'&&id==='child'&&round===2?'pending':'idle';
        }},{processes:io,path:async()=>event==='brokerPath'||direct?undefined:nodePath,
        inventory:async()=>[{...plugin,enabled:event!=='pluginDisabled',...event==='wrongVersion'?{version:'2',installPath:path.dirname(root)}:{}}]});
      assert.equal(round,2);assert.deepEqual(probes.sort(),['1child','1root',...family().map(id=>'2'+id)].sort());
      return result;
    }finally{rpc.close();}
  }
  return {home,old,collect,lateChild:()=>{lateMember=true;},member:grouped(processOf(15,10))};
}

test('Quint 回收取证逐帧核对内置助手、插件、配置命令、后代与线程活动',async t=>{
  const f=fixture(t);
  for(const {event,state} of traces.get('infrastructure')!){
    const {work}=await f.collect(event);
    assert.deepEqual({kind:codexRecycleWorkKind(work),unattested:work.unattested?.length??0,unresolved:!!work.unresolved.length},
      state.workload[0],event+' '+JSON.stringify(work));
  }
  for(const event of ['childLeaves','queueStarts']){
    const {work}=await f.collect(event);
    assert.equal(work.census,'changed');assert.deepEqual(work.unattested?.map(p=>p.pid),[9,10]);
  }
});

test('进程代次完整时，缺少命令证明或声明不符只保留未分类代次，不能豁免',async t=>{
  const f=fixture(t);
  assert.equal(codexRecycleWorkKind((await f.collect('bridge')).work),'idle');
  for(const event of ['bridgeHost','bridgeArgs','wrongVersion','unreadable','noConfig']){
    const {work}=await f.collect(event);
    assert.equal(work.census,undefined,event);
    assert.deepEqual(work.unattested?.map(p=>p.pid),event==='noConfig'?[9,10]:[10],event);
  }
  assert.equal((await f.collect('missingStart')).work.census,'incomplete');
});

test('独立 MCP 组的成员跨原生退出保留，组长消失、成员重挂或新代次复用组号均不扩大权限',async t=>{
  const f=fixture(t),{work,recheckGroups}=await f.collect('group');
  assert.equal(codexRecycleWorkKind(work),'idle');assert.deepEqual(work.detached?.map(holder=>holder.pid),[10,12]);
  assert.ok(recheckGroups);await recheckGroups();
  f.lateChild();await assert.rejects(recheckGroups(),{code:'codex_recycle_work_changed'});
  const retire=(child:ProcessState,groups:WorkloadProcesses['groups'])=>retireCodexRecycleOld(f.home,f.old,()=>{},work,0,undefined,{
    inspectOld:async()=>'dead',state:async identity=>identity.pid===12?child:'dead',groups,
  });
  for(const state of ['alive','unknown'] as const)await assert.rejects(retire(state,async()=>[]),{code:'codex_recycle_old_holder'});
  await assert.rejects(retire('dead',async()=>[f.member]),{code:'codex_recycle_old_holder'});
  await assert.rejects(retire('dead',async()=>{throw Error('复查未完成');}),{code:'codex_recycle_old_holder'});
  await retire('dead',async()=>[{...f.member,pid:10,startedAt:'102'}]);
  await retire('dead',async()=>[]);
});

function recoveryFixture(t:TestContext,room:boolean){
  let broker:Broker|undefined;
  const f=fixture(t,async()=>{await broker?.stop();store.close();}),database=path.join(f.home,'incident.db');
  let store=new Store(database),now=1000000;
  const peer=store.register(registration('codex','root',{cwd:f.home})),owner=store.register(registration('claude','sender'));
  store.updatePeer(peer.id,{owner:'nxbridge',state:'ready'});
  const pair=store.pair(owner.id,peer.id);
  if(room)store.rooms.promotePair(pair.id,store.register(registration('agy','third')).id,store.rooms.room(pair.id)!.revision);
  const create=()=>new ManagedRecovery(store,()=>now,()=>now);
  let recovery=create(),engine=new CodexRecycle(recovery,()=>now);
  let incident=recovery.observe(store.peer(peer.id),store.cooperationFor(peer.id)!);
  const effects={stops:0,launches:0,resumes:0,admitted:0,results:0},fresh={runtimeId:'new',endpoint:'replacement',pid:2,procStart:'200'};
  const ordinary={runtimeId:'ordinary',endpoint:'third',pid:3,procStart:'300'};
  let revision='',event='',scans:string[]=[],dead=false,ack=false,connection=false,exited=false;
  let subscription:typeof fresh|undefined;
  let staleRead:(()=>Promise<void>)|undefined;
  const gone=new Set<number>();
  const current=()=>recovery.get(peer.id)!.recycle;

  const bindSubscription=()=>{
    const adapter=new CodexAdapter(DEFAULT_CONFIG,f.home);
    broker=new Broker(store,DEFAULT_CONFIG,{codex:adapter,claude:new FakeAdapter()} as unknown as Adapters,f.home);
    const member=store.peer(peer.id),endpoint=store.endpoint(peer.id)!;
    Object.assign(endpoint,{runtimeId:randomUUID(),pid:f.old.pid,procStart:f.old.procStart});
    store.saveEndpoint(endpoint);
    const runtime:ManagedRuntime={id:endpoint.runtimeId!,peerId:peer.id,sessionId:'root',kind:'owned',state:'ready',
      endpoint:endpoint.address,pid:f.old.pid,procStart:f.old.procStart,configHome:f.home,owner:managedMarker(f.home),createdAt:now};
    saveManagedRuntime(f.home,runtime);
    const calls:string[]=[];
    const rpc=new CodexNativeRpc(message=>{
      calls.push(message.params.threadId+' '+message.method);
      queueMicrotask(()=>rpc.receive({id:message.id,result:{data:[]}}));
    },()=>{},endpoint.address);
    const internal=adapter as any,route={peer:member,endpoint};
    internal.installPool(endpoint.address,rpc,runtime);
    return (renew=true)=>{
      if(renew)internal.ownedRoutes.subscribed(route,rpc);
      const queue=internal.recycleQueueProbe(route),receipt=internal.ownedRoutes.recycleReadLease(route,rpc);
      return async(checkOperation:()=>void)=>{
        const phase=current()!.phase;
        const read=(inspector:RpcClient,id:string)=>queue.probeWork(inspector,id,runtime,checkOperation);
        if(event==='promoteDuringRead'){

          store.rooms.adoptPair(pair.id,store.rooms.room(pair.id)!.revision);
          staleRead=async()=>{
            assert.equal(store.cooperationFor(peer.id)?.kind,'room');
            assert.ok(receipt);
            assert.equal(internal.ownedRoutes.recycleReadLease(route,rpc),receipt);
            const count=calls.length;
            await assert.rejects(f.collect('clean',read),{code:'incident_changed'});
            assert.equal(calls.length,count);
            assert.equal(runtimeFor(f.home,{id:runtime.id})!.value.childControlChecks,undefined);
          };
          checkOperation();
          assert.fail('升房后旧回收仍获准取证');
        }
        if(event==='freshObserver')await staleRead!();
        const revoke=event==='midRevoke'&&phase==='preflight'||event==='lastRevoke'&&phase==='stop_requested';
        assert.equal(adapter.hasSubscription(member,endpoint),phase==='observing');
        if(revoke){
          if(event==='midRevoke')internal.ownedRoutes.revoke(endpoint.address,'root');
          else internal.ownedRoutes.subscribed(route,rpc);
        }
        calls.length=0;
        const result=await f.collect('clean',read);
        const expected=['root','child'].flatMap(id=>['thread/queue/list','thread/backgroundTerminals/list'].map(method=>id+' '+method));
        assert.deepEqual(calls.sort(),revoke?[]:[...expected,...expected].sort(),phase);
        if(revoke)assert.throws(queue.guard,{code:'codex_recycle_work_changed'});
        else queue.guard();
        return result;
      };
    };
  };
  let subscribed:ReturnType<typeof bindSubscription>|undefined,observeSubscription:ReturnType<ReturnType<typeof bindSubscription>>|undefined;
  const stage=()=>{
    const value=current();
    if(value?.phase==='held'&&value.paused)return value.paused;
    return value;
  };
  const pins=()=>{
    const value=stage();
    return value&&'attempt' in value?value.attempt.decision.work.unattested??[]:[];
  };
  const ports:CodexRecyclePorts={
    async observe(_trigger,{guard}){
      const scan=scans.shift()??assert.fail('超出本帧的独立采样次数：'+event);
      if(scan==='timeout')throw new BridgeError('timeout','等待线程清单超时');
      const {work}=observeSubscription?await observeSubscription(guard):await f.collect(scan==='partialRole'?'noCensus':scan);
      if(scan==='partialRole')work.roles=['git'];
      return {kind:'available',old:f.old,work,profile:{sourceId:'old',sessionId:'root',file:'root.jsonl',settingsKey:scan==='profile'||event==='changedJob'?'changed':'original'}};
    },
    guard(){},partnerReachable:()=>true,deliveredTurnCompletedSince:()=>false,
    ledger:()=>({held:['message'],uncertain:[]}),notify:(_incident,basis)=>{revision=basis.decision.revision;},
    persistProfile(){},inspectOld:async old=>old.runtimeId===fresh.runtimeId?exited?'dead':'alive':
      event==='unknownOld'?'unknown':dead?'dead':'alive',
    async stop(_old,_deadline,_guard,markSignal){
      if(event==='expireAtSignal')now++;
      markSignal();effects.stops++;
      throw new BridgeError('process_stop_pending','退出尚未确认');
    },
    async retireOld(old,guard,work){
      if(event==='unknownOwner')throw new BridgeError('codex_recycle_old_holder','原容器未确认退出');
      await retireCodexRecycleOld(f.home,old,guard,work,0,undefined,{
        inspectOld:(_home,generation)=>ports.inspectOld(generation),state:async identity=>gone.has(identity.pid)?'dead':'alive',
        groups:async()=>assert.fail('没有独立进程组'),
      });
    },
    prepareLaunch:async()=>({runtimeId:fresh.runtimeId}),launch:async()=>{effects.launches++;},
    inspectLaunch:async()=>!effects.launches?{kind:'unstarted'}:exited?{kind:'absent'}:
      event==='cleared'||event==='unknownLaunch'?{kind:'unknown'}:
      {kind:'matched',fresh:event==='wrongGeneration'?{...fresh,pid:f.old.pid,procStart:f.old.procStart}:fresh},
    async verify(_fresh,_source,permit){
      if(!permit.resumeSubmitted){permit.markSubmitted();effects.resumes++;connection=true;}
      if(!connection&&event==='missingAck')throw new BridgeError('codex_recycle_ack_missing','原连接缺失');
      if(!ack||!connection)throw new BridgeError('codex_recycle_verify_unknown','接续回执尚未到达');
    },
    prepareUnsubscribed:async value=>assert.deepEqual(value,fresh),
    admitUnsubscribed:()=>{subscription=undefined;},
    recoveredSubscription:()=>subscription,
    admit:(_incident,admitted)=>{effects.admitted=admitted.pid;},
    finish(){
      if(event!=='finish')throw Error('事务中止');
      effects.results++;
    },
  };
  const advance=(samples:string[]=[],consent?:string)=>{
    scans=[...samples];
    return engine.advance(incident,'native_thread_wedged',ports,consent?
      {incidentId:incident.id,evidenceRevision:consent,reason:'接受已核实范围内的中断'}:undefined);
  };
  async function play(next:string){
    event=next;
    switch(next){
      case 'initPair':case 'initRoom':break;
      case 'promoteDuringRead':
        subscribed=bindSubscription();
        observeSubscription=subscribed();
        assert.equal((await advance(['clean'])).kind,'stale');

        await staleRead!();
        break;
      case 'freshObserver':case 'afterClose':{

        const previous=recovery.get(peer.id)!;
        if(next==='afterClose')recovery.closeRecycle(previous);
        const closed=recovery.get(peer.id)!;
        assert.ok(closed.state==='closed'&&closed.recycle);
        observeSubscription=subscribed!(next==='afterClose');
        incident=recovery.observe(store.peer(peer.id),store.cooperationFor(peer.id)!);
        assert.notEqual(incident.id,previous.id);
        await advance(['clean','clean','clean']);
        break;
      }
      case 'midRevoke':case 'lastRevoke':case 'stableLease':
        subscribed??=bindSubscription();
        observeSubscription=subscribed();
        await advance(event==='midRevoke'?['clean','clean']:['clean','clean','clean']);
        break;
      case 'midWork':await advance(['clean','mixed']);break;
      case 'midProfile':await advance(['clean','profile']);break;
      case 'missingCensus':{
        const value=current();
        const expired=recycleCensusWait(value,now)?.expired&&!value?.observationGap?.exhausted;
        await advance(expired?[]:['noCensus']);break;
      }
      case 'approveCensus':await advance(['noCensus'],revision||'invalid');break;
      case 'midCensus':await advance(['mixed','noCensus'],revision);break;
      case 'lastCensus':await advance(['mixed','mixed','noCensus'],revision);break;
      case 'ordinaryGap':await advance(['timeout']);break;
      case 'approveOrdinaryGap':await advance(['timeout'],revision);break;
      case 'changedJob':await advance(['mixed']);break;
      case 'partialRole':await advance(['partialRole']);break;
      case 'expireAtSignal':await advance(['mixed','mixed','mixed']);break;
      case 'auto':await advance(['clean','clean','clean']);break;
      case 'lateTool':await advance(['clean','clean','mixed']);break;
      case 'observeTool':{
        const prior=current();
        if(prior&&(prior.phase==='awaiting_partner'||prior.phase==='observing')&&prior.basis?.acceptance)
          await advance(prior.retrySample?['mixed','mixed','mixed']:['mixed']);
        else if(prior?.phase!=='awaiting_partner'){
          await advance(['mixed']);await advance(['mixed']);assert.ok(revision);
        }else await advance(['mixed']);
        break;
      }
      case 'staleConsent':await advance(['mixed'],'stale');break;
      case 'consentRotated':
        await advance(['mixed','preflight','lastScan'],revision);
        assert.deepEqual(pins().map(p=>p.pid),[11,12,13]);break;
      case 'firstGone':dead=true;gone.add(11);await advance();break;
      case 'middleAlive':gone.add(13);await advance();break;
      case 'cleared':dead=true;gone.add(12);await advance();break;
      case 'unknownOld':case 'unknownLaunch':case 'wrongGeneration':case 'wrongAck':case 'missingAck':await advance();break;
      case 'unknownOwner':dead=true;await advance();break;
      case 'absent':exited=true;subscription=undefined;await advance();break;
      case 'thirdGeneration':case 'subscribed':
        subscription=next==='subscribed'?fresh:ordinary;
        if(subscription===fresh&&exited||subscription===ordinary&&effects.resumes&&!exited)await advance();
        else await assert.rejects(advance(),/事务中止/);
        break;
      case 'patrol':case 'matched':case 'finish':await advance();break;
      case 'exactAck':ack=true;if(connection)await assert.rejects(advance(),/事务中止/);else await advance();break;
      case 'finishCrash':await assert.rejects(advance(),/事务中止/);break;
      case 'promote':store.rooms.adoptPair(pair.id,store.rooms.room(pair.id)!.revision);break;
      case 'restore':

        store.rooms.leave(pair.id,peer.id);
        if(store.cooperationFor(owner.id))store.rooms.leave(pair.id,owner.id);
        store.pair(owner.id,peer.id);
        break;
      case 'before':now+=299999;break;
      case 'ms':now++;break;
      case 'delay':
        now+=300000;
        if(recycleCensusWait(current(),now))await advance(['noCensus']);
        break;
      case 'almostExpired':now+=1800000-1;break;
      case 'endWait':now+=1800000;break;
      case 'rewind':now-=600000;break;
      case 'restart':
        connection=false;subscription=undefined;
        store.close();store=new Store(database);recovery=create();engine=new CodexRecycle(recovery,()=>now);break;
      default:assert.fail(next);
    }
    assert.deepEqual(scans,[],next);
  }
  function projection(){
    const value=stage();
    const wait=recycleCensusWait(current(),now);
    const phase=wait?.expired?'lapsed':value?.phase==='held'&&value.code==='process_census_incomplete'?'census':
      value&&(value.phase==='awaiting_partner'||value.phase==='observing')&&value.basis?.acceptance?
        (value.retrySample?'sampled':'checking')+(wait?'Census':'Gap'):value?.phase??'observing';
    const saved=recovery.get(peer.id)!,status=recycleWaitingStatus(store,saved,peer.name,ports.ledger().held.length,now);
    const exit=status?.user_step?.match(/nxbridge (?:room leave --room \S+|unpair) --member [a-z0-9-]+/i)?.[0];
    const step=wait?.expired?'open':wait&&!wait.quiet?'rechecking':exit?.replace(pair.id,'R').replace(peer.id,'X')??'';
    const admitted=value?.phase==='ready'?value.fresh.pid:effects.admitted;
    return {phase,pinned:pins().length,step,detached:!!saved.detached,...effects,admitted};
  }
  return {play,projection,approve:(samples:string[])=>advance(samples,revision),pins};
}

for(const [name,frames] of traces)if(frames[0]?.state.recovery?.length)
test('Quint 逐帧回放回收、重开账本与后代退休 '+name,async t=>{
  const f=recoveryFixture(t,frames[0]!.event==='initRoom');
  for(const {event,state} of frames){
    await f.play(event);
    const {phase,pinned,stops,launches,resumes,admitted,results,step,detached}=state.recovery[0]!;
    assert.deepEqual(f.projection(),{phase,pinned,stops,launches,resumes,admitted,results,step,detached},event);
  }
});

test('确认不能跨过任意一轮的部分清单、子线程切换或待决队列变化',async t=>{
  for(const sample of ['noCensus','childStarts','childLeaves','queueStarts'])for(let index=0;index<3;index++){
    const f=recoveryFixture(t,false);await f.play('observeTool');
    const scans=['mixed','mixed','mixed'];scans[index]=sample;
    await f.approve(scans);
    assert.equal(f.projection().stops,0);
    assert.equal(f.projection().phase,sample==='noCensus'?'checkingCensus':'observing');
  }
});

test('同一 PID 换代保留两个身份，重复的旧代次只登记一次',async t=>{
  const f=recoveryFixture(t,false);await f.play('observeTool');
  await f.approve(['mixed','reused','mixed']);
  assert.deepEqual(f.pins().map(p=>[p.pid,p.procStart]),[[11,'100'],[11,'101']]);
});

test('进程角色相同且子线程仍空闲，完成新一轮后旧确认也不能停止',async t=>{
  const f=recoveryFixture(t,false);await f.play('observeTool');
  await f.approve(['mixed','mixed','renewed']);
  assert.equal(f.projection().stops,0);
});
