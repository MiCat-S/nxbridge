import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdirSync,writeFileSync} from 'node:fs';
import path from 'node:path';
import {test,type TestContext} from 'node:test';
import {CodexRecycle,codexRecycleWorkKind,recycleCensusWait,type CodexRecyclePorts,type CodexRecycleWork} from '../broker/recovery/codex-recycle.js';
import {ManagedRecovery,recycleWaitingStatus} from '../broker/recovery/managed-recovery.js';
import {checkCodexRecycleHolders,collectCodexRecycleWork,readCodexRecycleScope,retireCodexRecycleOld} from '../hosts/codex/codex-recycle.js';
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
import {groupSnapshot} from '../process/posix/mcp-groups.js';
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
  drain:('wait'|'held'|'clear')[];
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
    reusedPid:[server],mixed,outside:mixed,groupTool:[tool,server,child],preflight:[...clean,processOf(12,7)],lastScan:[...clean,processOf(13,7)],
    activeMoved:[tool,processOf(13,7)],activeParentMoved:[tool],activeSingle:[tool],
    reused:[...clean,{...tool,startedAt:'101'}],group:[server,child],renewed:mixed,missingStart:[{...tool,startedAt:''}],
    unreadable:[server],bridge:[server],bridgeArgs:[server],bridgeHost:[server],wrongVersion:[server],
  };
  const grouped=(value:ProcessIdentity)=>({...value,group:value.pid===native.pid?1:server.pid,session:1});
  const old={runtimeId:'old',pid:native.pid,procStart:native.startedAt,endpoint:'original'};
  let lateMember=false,changedSession=false;
  async function collect(event:string,probe?:Parameters<typeof collectCodexRecycleWork>[0]['probeWork']){
    const busyGroup=event.startsWith('activeGroup'),groupRows=event==='activeGroupMissing'?[server]:[server,child];
    const processes=busyGroup?(event==='activeGroupMixed'?[tool,...groupRows]:groupRows):rows[event]??clean;
    const detached=busyGroup||event==='group'||event==='groupTool',direct=busyGroup||event==='configuredChild';
    const posix=detached||event==='outside'||event.startsWith('active')&&event!=='active';
    const members=detached?processes.filter(row=>row!==server&&row!==child):event==='outside'?clean:processes;
    const runtime:ManagedRuntime={id:'old',createdAt:0,kind:'owned',state:'ready',owner:'test',endpoint:old.endpoint,
      configHome:home,sessionId:'root',launchEnvironment:{path:direct?nodePath:undefined}};
    const record:OwnedProcessRecord={version:1,id:'owner',home,role:'codex-runtime',createdAt:0,identity:owner,native,
      proof:{kind:'spawn',launchId:'old'},...(posix?{posixGroup:true}:{windowsJob:'test-job'})};
    let round=0,snapshots=0;
    if(event==='renewed')finish('child','next');
    const active=(id:string)=>event.startsWith('active')&&id==='root'||id==='child'&&(event==='childStarts'&&round===2||event==='childStops'&&round===1);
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
          return reply({config:{mcp_servers:direct?{direct:busyGroup?{command:process.execPath,args:[script,'--mcp']}:{command:script,args:['--mcp']}}:{},features:{plugins:!direct}}});
        default:assert.fail(request.method);
      }
    }),()=>{},'隔离目录');
    const io:WorkloadProcesses={
      platform:posix?'linux':'win32',ancestors:async()=>[native,owner],identity:async()=>assert.fail('完整快照无需补查'),
      descendants:async()=>{
        if(event==='noCensus')throw new BridgeError('process_census_incomplete','缺少部分进程');
        if(event==='activeMoved')return [native,snapshots++===0?tool:processes[1]!];
        return [native,...members];
      },
      children:async parents=>processes.filter(row=>parents.includes(row.parentPid)).map(row=>event==='activeParentMoved'?grouped(row):row),
      state:async row=>event==='reusedPid'&&row.pid===server.pid?'dead':'alive',
      groups:async()=>[native,...groupRows,...lateMember?[processOf(15,10)]:[],...event==='activeGroupForeign'?[processOf(16,90)]:[]]
        .map(grouped).map(row=>event==='activeGroupSession'||changedSession?{...row,session:2}:row),
      arguments:async row=>{
        if(event==='unreadable'||event==='activeGroupUnreadable')throw Error('无法读取参数');
        if(event==='activeGroupWrong')return [process.execPath,script,'--other'];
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
  return {home,old,owner,native,collect,lateChild:()=>{lateMember=true;},moveGroup:()=>{changedSession=true;},member:grouped(processOf(15,10))};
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

test('同轮补查不沿用已离组的容器归属，仍保留两次快照里的所有工作',async t=>{
  const f=fixture(t);
  const {work}=await f.collect('activeMoved');
  assert.deepEqual(work.unattested?.map(p=>[p.pid,p.inContainer]),[[11,undefined],[13,true]]);
  assert.deepEqual((await f.collect('activeParentMoved')).work.unattested?.map(p=>[p.pid,p.inContainer]),[[11,undefined]]);
});

test('活动轮次仅给匹配配置且整组可核验的独立 MCP 记录等待证明，停止前拒绝新增成员',async t=>{
  const f=fixture(t);
  for(const event of ['activeGroupUnreadable','activeGroupWrong','activeGroupForeign']){
    const {work}=await f.collect(event);
    assert.deepEqual(work.unattested?.map(p=>[p.pid,p.mcpGroup]),[[10,undefined],[12,undefined]],event);
    assert.equal(work.census,event==='activeGroupForeign'?'incomplete':undefined);
  }
  const {work,recheckGroups}=await f.collect('activeGroup');
  const group={pid:10,procStart:'100',session:1};
  assert.equal(codexRecycleWorkKind(work),'active_turn');
  assert.deepEqual(work.roles,[path.basename(process.execPath).toLowerCase()]);
  assert.deepEqual(work.unattested?.map(p=>[p.pid,p.mcpGroup,p.session]),[[10,group,1],[12,group,undefined]]);
  assert.equal(work.detached,undefined);
  assert.ok(recheckGroups);await recheckGroups();
  f.moveGroup();await assert.rejects(recheckGroups(),{code:'codex_recycle_work_changed'});
});

interface HolderSample {
  owner?:ProcessState;container?:OwnedProcessRecord;processes?:Record<number,ProcessState>;
  members?:Awaited<ReturnType<WorkloadProcesses['groups']>>|'unknown';groupMs?:number;
}
function drainProbe(t:TestContext,f:ReturnType<typeof fixture>,work:CodexRecycleWork){
  const runtime:ManagedRuntime={id:f.old.runtimeId,peerId:'member',kind:'owned',state:'ready',dedicated:true,owner:'test',createdAt:0,
    endpoint:f.old.endpoint,pid:f.old.pid,procStart:f.old.procStart,wrapperPid:f.owner.pid,wrapperProcStart:f.owner.startedAt};
  const supervisor:OwnedProcessRecord={version:1,id:'owner',home:f.home,createdAt:0,role:'codex-runtime',peerId:runtime.peerId,
    identity:f.owner,native:f.native,proof:{kind:'spawn',launchId:runtime.id},posixGroup:true,posixControl:'control'};
  const job={...supervisor,posixGroup:undefined,posixControl:undefined,windowsJob:'test-job',windowsHolder:{pid:2,startedAt:'100'}};

  let now=1000;
  const timer=setTimeout,groupBudgets:number[]=[];
  t.mock.method(Date,'now',()=>now);t.mock.method(performance,'now',()=>now);
  t.mock.method(globalThis,'setTimeout',(callback:()=>void,ms=0)=>{now+=ms;return timer(callback,0);});
  const inspect=async(samples:HolderSample[],current=work,budget=5000)=>{
    let round=-1;
    const deadline=now+budget;
    try{
      await checkCodexRecycleHolders(f.home,f.old,()=>{assert.ok(samples[++round],'不应再等待一轮');},current,deadline,{
        inspectOld:async()=>assert.fail('原生代次已经退出'),
        groups:(groups,pinned,until)=>groupSnapshot(groups,pinned,until,{
          platform:'linux',query:async()=>assert.fail('Linux 不启动命令'),
          select:async(_select,limit)=>{
            groupBudgets.push(limit-now);
            const {members,groupMs=0}=samples[round]!;
            now+=groupMs;
            if(members==='unknown')throw Error('组快照不可读');
            return members??[];
          },
        }),
        state:async({pid})=>samples[round]!.processes?.[pid]??'dead',
        owners:(_home,_old,until)=>{
          assert.equal(until,budget?deadline:undefined);
          const {owner,container=supervisor}=samples[round]!;
          return {record:owner?{file:'runtime',value:runtime}:undefined,scope:owner?[container]:[],probes:Promise.resolve(owner?[owner]:[])};
        },
      });
    }finally{assert.equal(round,samples.length-1);}
  };
  return {inspect,supervisor,job,groupBudgets,clock:()=>now};
}

test('组长退出后的复查共用排空期限，迟到的空清单须留待下一次巡检核销',async t=>{
  const f=fixture(t),{work}=await f.collect('activeGroup');
  const {inspect,groupBudgets,clock}=drainProbe(t,f,work),start=clock();
  try{
    const orphan:HolderSample={processes:{12:'alive'},members:[{...f.member,pid:12}]};
    await assert.rejects(inspect([orphan,{groupMs:50}],work,300),{
      code:'codex_recycle_old_holder',leftover:0,cleanupProcesses:[{pid:10,procStart:'100'}],
    });

    assert.deepEqual(groupBudgets,[300,50]);assert.equal(clock()-start,300);
    await inspect([{}],work,0);
    assert.deepEqual(groupBudgets,[300,50,3000]);
  }finally{t.mock.restoreAll();}
});

test('Quint 逐帧核对监督容器和独立 MCP 组的排空结果',async t=>{
  const f=fixture(t),inside=(await f.collect('activePosix')).work,group=(await f.collect('activeGroup')).work;
  const outside=(await f.collect('outside')).work,live:HolderSample={owner:'alive',processes:{10:'alive'}};
  const orphan:HolderSample={...live,owner:'dead'};
  const inputs:Record<string,[CodexRecycleWork,HolderSample,number?]>={
    inside:[inside,live],insideOrphan:[inside,orphan],activeGroup:[group,live],orphanGroup:[group,orphan],
    outside:[outside,{owner:'alive',processes:{11:'alive'}}],unknown:[group,{owner:'alive',processes:{10:'unknown'}}],
    expired:[group,live,0],cleared:[group,{}],
  };
  const frames=traces.get('holderDrain')!;
  assert.deepEqual(frames.map(frame=>frame.event),Object.keys(inputs));
  const {inspect,clock}=drainProbe(t,f,group);
  try{
    for(const {event,state} of frames){
      const [work,snapshot,budget]=inputs[event]!,start=clock();

      const result=inspect(state.drain[0]==='wait'?[snapshot,{}]:[snapshot],work,budget);
      const outcome=await result.then(()=>clock()>start?'wait':'clear',error=>{
        if(!(error instanceof BridgeError)||error.code!=='codex_recycle_old_holder')throw error;
        assert.equal(clock(),start,event);return 'held';
      });
      assert.deepEqual([outcome],state.drain,event);
    }
  }finally{t.mock.restoreAll();}
});

test('活动轮次的容器后代仅在原监督器存活期间共用剩余排空时间',async t=>{
  const f=fixture(t),{work}=await f.collect('activePosix'),jobWork=(await f.collect('active')).work;
  const groupWork=(await f.collect('groupTool')).work;
  for(const sample of [work,jobWork]){
    assert.equal(codexRecycleWorkKind(sample),'active_turn');
    assert.deepEqual(sample.unattested?.map(p=>[p.pid,p.inContainer]),[[9,true],[10,true]]);
  }
  const {inspect,supervisor,job,clock}=drainProbe(t,f,work);
  const live:HolderSample={owner:'alive',processes:{10:'alive'}};
  const blocked={code:'codex_recycle_old_holder',leftover:1};
  try{
    await inspect([live,{}]);
    await inspect([{...live,container:job},{}],jobWork);
    await inspect([{owner:'unknown'},{}]);
    await inspect([{owner:'alive',processes:{10:'alive',11:'alive'}},{processes:{10:'alive'}},{}],groupWork);
    await assert.rejects(inspect([{owner:'alive',processes:{10:'unknown',11:'alive'}}],groupWork),blocked);
    const mixed=structuredClone(work);delete mixed.unattested![0]!.inContainer;
    await inspect([live,{}],mixed);
    await assert.rejects(inspect([{owner:'alive',processes:{9:'alive',10:'alive'}}],mixed),{...blocked,leftover:2});
    await assert.rejects(inspect([live,{processes:live.processes}]),blocked);
    const denied:HolderSample[]=[{...live,owner:'unknown'},{...live,owner:'dead'},{owner:'alive',processes:{9:'unknown',10:'alive'}},
      {...live,container:{...supervisor,native:{...f.native,startedAt:'other'}}}];
    for(const sample of denied)await assert.rejects(inspect([sample]),blocked);
    await assert.rejects(inspect([live],work,0),blocked);
    const start=clock();
    await assert.rejects(inspect([live,live],work,300),blocked);
    assert.equal(clock()-start,300);
  }finally{t.mock.restoreAll();}
});

test('活动轮次的独立组可晚于监督器或组长退出，不能替未知成员或其他容器后代提供证明',async t=>{
  const f=fixture(t),{work}=await f.collect('activeGroup'),mixed=(await f.collect('activeGroupMixed')).work;
  const {inspect}=drainProbe(t,f,work);
  const live:HolderSample={processes:{10:'alive'}},member={...f.member,pid:12};
  const blocked={code:'codex_recycle_old_holder'};
  try{
    await inspect([live,{}]);
    await inspect([{owner:'alive',processes:{10:'alive',11:'alive'}},live,{}],mixed);
    await inspect([{processes:{12:'alive'},members:[member]},{}]);
    await assert.rejects(inspect([{processes:{12:'alive'},members:[member,f.member]}]),blocked);
    await assert.rejects(inspect([{members:'unknown'}]),blocked);
    await assert.rejects(inspect([{processes:{10:'alive',11:'alive'}}],mixed),{...blocked,leftover:2});
    await assert.rejects(inspect([{processes:{10:'unknown'}}]),blocked);
    await assert.rejects(inspect([live],work,0),{...blocked,leftover:1});
  }finally{t.mock.restoreAll();}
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
      case 'observeGroup':await advance(['activeGroup']);await advance(['activeGroup']);assert.ok(revision);break;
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
  assert.deepEqual(f.pins().map(p=>[p.pid,p.procStart,p.inContainer]),[[11,'100',true],[11,'101',true]]);
});

test('任一轮在容器外看到同代次，停止前和重开账本后均不能借容器等候它退出',async t=>{
  for(let index=0;index<3;index++){
    const f=recoveryFixture(t,false);await f.play('observeTool');
    const scans=['mixed','mixed','mixed'];scans[index]='outside';
    await f.approve(scans);await f.play('restart');
    assert.equal(f.projection().stops,1);
    assert.deepEqual(f.pins().map(p=>[p.pid,p.inContainer]),[[11,undefined]]);
  }
  const f=recoveryFixture(t,false);await f.play('observeTool');
  await f.approve(['mixed','groupTool','preflight']);
  assert.deepEqual(f.pins().map(p=>[p.pid,p.inContainer]),[[11,true],[12,undefined]],'独立组成员转入未分类清单仍保留原限制');
});

test('独立组等待证明须跨三轮保持同代同组，缺失仍保留退出核验和组长会话',async t=>{
  for(const [first,middle,last,leader,member] of [
    ['activeGroup','activeGroup','activeGroup',true,true],
    ['activeGroupWrong','activeGroup','activeGroup',false,false],
    ['activeGroup','activeGroupSession','activeGroup',false,false],
    ['activeGroup','activeGroup','activeGroupUnreadable',false,false],
    ['activeGroup','activeGroupMissing','activeGroup',true,false],
    ['activeGroup','activeGroup','activeSingle',false,false],
  ] as const){
    const f=recoveryFixture(t,false);await f.play('observeGroup');
    await f.approve([first,middle,last]);await f.play('restart');
    assert.equal(f.projection().stops,1);
    assert.deepEqual(f.pins().filter(p=>p.pid!==11).map(p=>[p.pid,!!p.mcpGroup,p.session]),
      [[10,leader,1],[12,member,undefined]],[first,middle,last].join(','));
  }
});

test('进程角色相同且子线程仍空闲，完成新一轮后旧确认也不能停止',async t=>{
  const f=recoveryFixture(t,false);await f.play('observeTool');
  await f.approve(['mixed','mixed','renewed']);
  assert.equal(f.projection().stops,0);
});
