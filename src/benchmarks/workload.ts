import assert from 'node:assert/strict';
import {mkdirSync,statSync} from 'node:fs';
import path from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {setTimeout as delay} from 'node:timers/promises';
import type {BrokerTraffic} from '../broker/health/broker-traffic.js';
import type {BrokerPerf} from '../broker/health/broker-perf.js';
import {threadRegistration} from '../hosts/codex/adapter.js';
import {CodexModelRequests} from '../hosts/codex/codex-model-request.js';
import {fileWork} from '../shared/workload.js';
import {recordManagedSessionLaunch} from '../hosts/launch-profiles.js';
import {MOD_REVISION} from '../mod-revision.js';
import {VERSION} from '../version.js';
import {Store} from '../storage/store.js';
import type {Actor,Pair} from '../types.js';
import {seedModelLogs} from './io.js';
import {rosterProbe} from './probes.js';
import {coordinator,seed,seedLive} from './roster.js';
import {registration} from '../tests/support/registration.js';
import {processIdentity} from '../process/process.js';

type Fixture=ReturnType<typeof coordinator>;
export async function scheduled(f:Fixture,work:()=>Promise<void>){
  const scheduler=f.broker as unknown as {scheduling:boolean;armSchedulers():void;timer:NodeJS.Timeout};
  scheduler.scheduling=true;
  try{
    scheduler.armSchedulers();
    await work();
    await drain(f);
  }finally{scheduler.scheduling=false;clearTimeout(scheduler.timer);}
}
async function drain(f:Fixture){
  const deadline=performance.now()+15000;
  while(f.pending()){
    assert.ok(performance.now()<deadline,'后台工作未能排空');
    await delay(5);
  }
  assert.deepEqual(f.broker.store.faults.status(),[]);
}

async function roundTrip(f:Fixture,pairs:Pair[],round:number,explicit=false){
  const {broker,codex}=f,{store}=broker;
  const proof=new Map<string,number>(),previous=store.onDeliveryObserved;
  store.onDeliveryObserved=(message,effect)=>{
    if(!proof.has(message.id))proof.set(message.id,performance.now());
    previous?.(message,effect);
  };
  try{
    const requests=pairs.map(pair=>{
      const sender=store.peer(pair.claude),start=performance.now();
      const message=store.accept(pair,sender,'请求 '+round,'request-'+round,undefined,undefined,'explicit',true);
      return{pair,id:message.id,start,eligible:performance.now()};
    });

    if(explicit){
      const scheduler=broker as unknown as {wakeScheduledDelivery(id:string,explicit:boolean):void};
      for(const pair of pairs)scheduler.wakeScheduledDelivery(pair.codex,true);
    }else await broker.pump();
    await drain(f);
    const samples=requests.map(({pair,id,start,eligible})=>{
      const request=store.message(id),dispatch=codex.dispatch.get(id),observed=proof.get(id);
      assert.equal(request.state,'contextObserved',JSON.stringify({request,peer:store.peer(pair.codex),endpoint:store.endpoint(pair.codex)}));
      assert.equal(request.attempts,1);
      assert.ok(dispatch&&observed&&dispatch>=eligible&&observed>=dispatch);
      const reply=store.accept(pair,store.peer(pair.codex),'回执','reply-'+round,id);
      const end=performance.now();
      assert.equal(reply.inReplyTo,id);
      assert.equal(store.message(id).state,'responded');
      return{accept:eligible-start,queue:dispatch-eligible,proof:observed-dispatch,reply:end-observed,total:end-start};
    });
    await broker.pump();
    await drain(f);
    return samples;
  }finally{store.onDeliveryObserved=previous;}
}

export async function runRoster(home:string,trusted:boolean,platform:Parameters<typeof seed>[2],
  phase:(name:string,work:()=>Promise<void>)=>Promise<void>){
  const file=path.join(home,'nxbridge.db'),store=Store.openBroker(file);
  let fixture:Fixture|undefined;
  try{
    const {pairs,unknown,shape,bytes}=await seed(home,store,platform);
    const f=fixture=coordinator(home,store,trusted);
    const samples:Awaited<ReturnType<typeof roundTrip>>=[];
    await phase('cold',async()=>{await f.broker.pump();await drain(f);});
    await phase('idle',()=>scheduled(f,()=>delay(10000)));
    await phase('warm',async()=>{
      for(let i=0;i<3;i++){
        samples.push(...await roundTrip(f,pairs.slice(1),i));
      }
    });
    const explicit:typeof samples=[];
    await phase('ready',async()=>{
      for(let i=0;i<8;i++)explicit.push(...await roundTrip(f,[pairs[1]!],i+3,true));
    });
    assert.ok(f.trustReads()>0,'未执行信任检查');
    await phase('churn',async()=>{
      const pair=pairs[1]!,target=store.peer(pair.codex),ep=store.endpoint(target.id)!;
      const blocked=store.accept(pair,store.peer(pair.claude),'换代后继续','replace');

      const read=f.codex.injectionState.bind(f.codex);
      let revoked=false;
      f.codex.injectionState=async(peer,endpoint)=>{
        const result=await read(peer,endpoint);
        if(peer.id===target.id&&!revoked){revoked=true;store.updatePeer(peer.id,{enabled:false});}
        return result;
      };
      try{await f.broker.pump();await drain(f);}finally{f.codex.injectionState=read;}
      assert.ok(revoked);
      assert.equal(store.message(blocked.id).attempts,0);
      assert.ok(!f.codex.dispatch.has(blocked.id));
      store.deactivate(target.id,ep.epoch);
      store.saveEndpoint({...ep,epoch:'replacement',active:true});
      store.updatePeer(target.id,{enabled:true});
      await scheduled(f,async()=>{
        const deadline=performance.now()+12000;
        while(store.message(blocked.id).state==='accepted'&&performance.now()<deadline)await delay(50);
      });
      assert.equal(store.message(blocked.id).state,'contextObserved',JSON.stringify({queue:store.pendingFacts(target.id),copy:store.rooms.deliveryFor(blocked.id,target.id),pair:store.pairFor(target.id)}));
      assert.equal(store.message(blocked.id).attempts,1);
    });
    if(trusted){

      const root=store.peer(pairs[0]!.codex),address=store.endpoint(root.id)!.address;
      const threads=[root,...store.peers().filter(peer=>peer.parentId===root.sessionId)];
      assert.equal(threads.length,7);
      await phase('hookBurst',async()=>{
        for(let i=0;i<30;i++){
          const threadId=threads[i%threads.length]!.sessionId;
          f.codex.emit('native',{address,message:{method:'hook/completed',params:{threadId,run:{
            source:'plugin',sourcePath:'nxbridge/hooks',eventName:'postToolUse',status:'failed',
            entries:[{kind:'error',text:'plugin contents changed; hook approval required'}],
          }}}});
          if(i%threads.length===threads.length-1)await drain(f);
        }
        await drain(f);
      });
      assert.equal(store.peer(root.id).state,'busy');
      assert.equal(store.endpoint(root.id)?.address,address);
      assert.ok(f.broker.pairAnomalies.evidence(root).hookError);
    }
    await phase('retention',async()=>{

      const now=Date.now();
      for(let hour=1;hour<=10;hour++){
        const pair=pairs[hour%pairs.length]!;
        const msg=store.accept(pair,store.peer(pair.codex),'休眠间隔','hour-'+hour);
        store.transition(msg.id,'contextObserved','已确认');
        store.maintain({},now+hour*3600000);
      }
    });
    for(const id of unknown){
      assert.equal(store.message(id).state,'unknown');
      assert.ok(store.setting('roomBatch:'+id),'过早清除未决批次');
      assert.ok(!f.codex.dispatch.has(id));
    }
    return{shape,bytes,samples,explicit,trustReads:f.trustReads()};
  }finally{
    try{await fixture?.broker.stop();}finally{store.close();}
  }
}

export function modWindow(broker:Fixture['broker'],claude:string){
  const {store}=broker,endpoint=store.endpoint(claude)!,{key,epoch}=store.bindings.current(claude)!;
  store.saveEndpoint({...endpoint,modVersion:VERSION,modRevision:MOD_REVISION});
  const actor:Actor={host:'claude',sessionId:store.peer(claude).sessionId!,binding:{key,epoch},callId:'mod'};
  const receipt={sessionId:actor.sessionId,native:{pid:endpoint.pid,procStart:endpoint.procStart},revision:MOD_REVISION};
  const port=broker as unknown as {modRead(actor:Actor,operation:string,proof:typeof receipt,epoch:string):Promise<unknown>};
  return(operation:string)=>port.modRead(actor,operation,receipt,endpoint.epoch);
}

interface ModStatus {
  self:{id:string;enabled:boolean};
  paired:boolean;
  room_id?:string;
  members?:{member_id:string;health?:{state:string}}[];
}

type PerfSample=Extract<ReturnType<BrokerPerf['snapshot']>,{totals:unknown}>;

function perfDelta(before:PerfSample,after:PerfSample,cycles:number){
  const stages=(['ipc','patrol'] as const).flatMap(kind=>Object.entries(after.totals[kind]).map(([name,row])=>{
    const old=before.totals[kind][name];
    return{name,kind,calls:row.count-(old?.count??0),cpuUs:row.syncCpuUs-(old?.syncCpuUs??0),
      syncMs:row.syncWallMs-(old?.syncWallMs??0)};
  })).filter(row=>row.calls);
  for(const operation of ['modRead:status','modRead:monitor'])
    assert.equal(stages.find(row=>row.name===operation)?.calls,6*cycles);
  return{snapshotBytes:Buffer.byteLength(JSON.stringify(after)),syncCpuSource:after.syncCpuSource,
    syncCpuUs:stages.reduce((n,row)=>n+row.cpuUs,0),topSync:stages.sort((a,b)=>b.syncMs-a.syncMs).slice(0,8)};
}


export async function runOfflineRoster(home:string,offline:number,advance:(ms:number)=>void,
  measure:(work:()=>Promise<void>)=>Promise<object>){
  const store=Store.openBroker(path.join(home,'nxbridge.db')),cycles=5;
  let fixture:Fixture|undefined;
  try{
    const {shape,pollers,busy,retired,checkQueue}=await seedLive(home,store,offline);
    const f=fixture=coordinator(home,store,true),{broker,codex}=f;
    const windows=pollers.map(id=>{
      const {key,epoch}=store.bindings.current(id)!;
      const member={host:'claude' as const,memberId:id,sessionId:store.peer(id).sessionId!,binding:{key,epoch}};
      return{id,member,group:store.cooperationFor(id)!,read:modWindow(broker,id)};
    });

    await broker.pump();
    await Promise.all(windows.map(window=>window.read('status')));
    await drain(f);
    const active=()=>new Set(store.activeEndpoints().map(route=>route.peerId));
    const initial=active();
    assert.equal(initial.size,37);
    assert.equal(windows.filter(window=>window.group.kind==='room').length,4);
    const changeTurns=(cycle:number,event:'started'|'completed')=>{
      let observed=0;
      for(const {id,threadId,turnId,sender} of busy){
        const turn=turnId+'-'+cycle,start=event==='started';
        codex.notifyTurn(threadId,turn,sender,event);
        const health=broker.health.get(sender.address,threadId);
        if(health?.turnId===turn&&health.state===(start?'running':'ready')&&store.peer(id).state===(start?'busy':'ready'))observed++;
      }
      return observed;
    };

    const registerThreads=(cycle:number)=>{
      for(const {threadId,runtime} of busy){
        const input=threadRegistration({id:threadId,cwd:home,name:threadId+'-'+cycle,status:{type:'active'}},runtime.endpoint)!;
        recordManagedSessionLaunch(home,threadId,home,runtime);
        input.endpoint={...input.endpoint,configHome:runtime.configHome,configHomeExplicit:runtime.configHomeExplicit,
          runtimeId:runtime.id,pid:runtime.pid??null,procStart:runtime.procStart??null,generationFormat:runtime.generationFormat,
          managedSessionId:threadId};
        codex.emit('register',input);
      }
    };
    const sample=()=>broker.dispatch('perf.snapshot',{}) as Promise<PerfSample>;
    const poll=async(step:number,probe:ReturnType<typeof rosterProbe>)=>{
      await Promise.all(windows.map(async({id,member,group,read})=>{
        const [status,monitor,mod,signals]=await Promise.all([
          probe.source.run('status',()=>broker.dispatch('status',{actor:{...member,callId:'status-'+step}})),
          probe.source.run('monitor',()=>broker.dispatch('health.monitor',{actor:{...member,callId:'monitor-'+step},
            admit:false,mod_version:VERSION,mod_revision:MOD_REVISION})),
          probe.source.run('mod_status',()=>read('status')),
          probe.source.run('mod_monitor',()=>read('monitor')),
        ]);
        assert.equal((status as ModStatus).self.id,id);
        const view=mod as ModStatus;
        assert.equal(view.self.id,id);
        if(group.kind==='room')assert.equal(view.room_id,group.id);
        else assert.ok(view.paired);
        for(const value of [monitor,signals])assert.ok(Array.isArray((value as {notices:unknown[]}).notices));
      }));
    };
    const phases=[];
    let cycle=0;
    for(const phase of ['offlineRoster','offlineRosterTurns','offlineRosterRegister']){
      const changing=phase!=='offlineRoster',registering=phase==='offlineRosterRegister';
      const before=await sample(),probe=rosterProbe(store,retired);
      const turns={started:0,completed:0};
      let registrations=0;
      let metrics:object,reads:ReturnType<typeof probe.stop>;
      try{
        metrics=await measure(async()=>{
          for(let step=1;step<=3*cycles;step++){
            advance(5000);

            if(changing&&step%3===2){
              cycle++;
              turns.started+=probe.source.run('turn_started',()=>changeTurns(cycle,'started'));
              if(registering)probe.source.run('register',()=>registerThreads(cycle));
            }
            await Promise.all([broker.pump(),step%3===0?poll(step,probe):undefined]);
            if(changing&&step%3===0)turns.completed+=probe.source.run('turn_completed',()=>changeTurns(cycle,'completed'));
            await drain(f);

            if(registering&&step%3===2)registrations+=busy.filter(({id,threadId})=>store.peer(id).name===threadId+'-'+cycle).length;
          }
        });
      }finally{reads=probe.stop();}
      const after=await sample(),perf=perfDelta(before,after,cycles);
      const calls=(kind:'ipc'|'patrol',name:string)=>(after.totals[kind][name]?.count??0)-(before.totals[kind][name]?.count??0);
      const patrols=calls('patrol','pump'),reconciles=calls('patrol','reconcile');
      assert.ok(patrols>=3*cycles&&reconciles>=2&&after.currentMinute>before.currentMinute,'未跨过周期核对和分钟轮换');
      for(const name of ['status:actor','health.monitor'])assert.equal(calls('ipc',name),6*cycles);
      assert.ok(reads.decoded.peer&&reads.decoded.endpoint,'未观察到活动成员和端点读取');
      assert.deepEqual(active(),initial);
      assert.equal(store.peers().filter(peer=>peer.state==='offline').length,offline);
      assert.equal(codex.dispatch.size,0);
      checkQueue();
      const storage=Object.fromEntries(Object.entries(after.totals.store).map(([key,n])=>[key,n-before.totals.store[key]!]));
      phases.push({phase,shape,offline,retired:retired.size,active:initial.size,
        logicalMs:cycles*15000,turns,registrations,patrols,reconciles,pollsPerOperation:cycles*windows.length,reads,storage,perf,metrics});
    }
    return phases;
  }finally{
    try{await fixture?.broker.stop();}finally{store.close();}
  }
}

export async function runLiveShape(home:string,measure:(work:()=>Promise<void>)=>Promise<object>){
  const cycles=process.env.NXBRIDGE_BENCH==='steady'?4:1,slots=30*cycles;
  const store=Store.openBroker(path.join(home,'nxbridge.db')),logsFile=path.join(home,'logs_2.sqlite');
  let fixture:Fixture|undefined,logs:DatabaseSync|undefined;
  try{
    const {shape,pollers,busy,checkQueue}=await seedLive(home,store);
    const f=fixture=coordinator(home,store,true),{broker,codex}=f;
    const {traffic}=broker as unknown as {traffic:BrokerTraffic};
    const windows=pollers.map(id=>({id,read:modWindow(broker,id)}));
    const phases=[];
    await broker.pump();

    for(const {read} of windows)await read('status');
    await drain(f);
    checkQueue();
    for(const active of [false,true]){
      const phase=active?'liveBusyCodex':'liveIdle';
      if(active)logs=new DatabaseSync(logsFile);
      const log=logs&&seedModelLogs(logs);
      const walBytes=()=>statSync(logsFile+'-wal').size;
      const before=traffic.snapshot(),initialWal=active?walBytes():0,queries=fileWork.codexLogQueries;
      const rooms=new Set<string>(),running=new Set<string>();
      let pairPolls=0,deltas=0,turnStartedAt=0;
      const progress=(started=false)=>{
        if(started)turnStartedAt=Date.now();
        for(const {threadId,turnId,runtime,sender} of busy){
          const {address}=sender;
          if(started){
            codex.notifyTurn(threadId,turnId,sender,'started');

            recordManagedSessionLaunch(home,threadId,home,runtime);
          }
          log!(threadId,turnId,started);
          codex.emit('native',{address,sender,message:{method:'item/agentMessage/delta',params:{threadId,turnId,delta:'继续'}}});
          deltas++;
        }
      };
      const sample=()=>broker.dispatch('perf.snapshot',{}) as Promise<PerfSample>;
      const baseline=await sample(),utc=new Date().toISOString();
      const metrics=await measure(async()=>{
        const start=performance.now();
        if(active)progress(true);
        await scheduled(f,async()=>{

          for(let slot=1;slot<=slots;slot++){
            const poll=slot%5===1;
            if(!poll&&slot!==slots&&(!active||slot%2))continue;
            const wait=start+slot*500-performance.now();
            if(wait>0)await delay(wait);
            if(active&&slot<slots&&slot%2===0)progress();
            if(!poll)continue;

            if(active&&cycles>1&&slot%15===1){
              const member=busy[Math.floor(slot/15)%busy.length]!;
              await broker.dispatch('hook',{session_id:member.threadId,hook_event_name:'PostToolUse',
                turn_id:member.turnId,tool_use_id:'bench-'+slot,tool_name:'functions.exec',tool_response:'完成'});
            }
            const {id,read}=windows[Math.floor(slot/5)%windows.length]!;
            const status=await read('status') as ModStatus;
            assert.equal(status.self.id,id);
            assert.ok(status.self.enabled);
            if(status.room_id){
              rooms.add(status.room_id);
              for(const member of status.members!)if(member.health?.state==='running')running.add(member.member_id);
            }else{assert.ok(status.paired);pairPolls++;}
            const monitor=await read('monitor') as {notices:unknown[]};
            assert.ok(Array.isArray(monitor.notices));
          }
        });
      });
      const perf=perfDelta(baseline,await sample(),cycles);
      checkQueue();
      const after=traffic.snapshot(),patrols=after.patrols-before.patrols;
      const calls=(key:'mod_status'|'mod_monitor'|'hook')=>(after.totals[key]??0)-(before.totals[key]??0);
      assert.ok(patrols>=3*cycles-1,'未执行定时巡检');
      assert.equal(calls('hook'),active&&cycles>1?2*cycles:0);
      assert.deepEqual([rooms.size,pairPolls,calls('mod_status'),calls('mod_monitor')],[4,2*cycles,6*cycles,6*cycles]);
      assert.deepEqual(running,new Set(active?busy.map(member=>member.id):[]));
      const finalWal=active?walBytes():0,logQueries=fileWork.codexLogQueries-queries;
      if(active){
        assert.equal(deltas,slots);
        assert.ok(initialWal>=40_000_000&&finalWal>initialWal,'日志 WAL 未达到规模或未持续写入');

        for(const {id,threadId,turnId,runtime} of busy){
          const health=broker.health.get(runtime.endpoint,threadId)!;
          assert.equal(store.peer(id).state,'busy');
          assert.equal(health.turnId,turnId);
          assert.ok(health.progressEvidence&&health.state==='running'&&health.lastProgressAt>turnStartedAt);
          assert.equal(new CodexModelRequests().read(runtime.configHome!,threadId,turnId,runtime.pid!)?.statusCode,200);
        }
      }
      phases.push({phase,utc,metrics,perf,patrols,roomPolls:rooms.size*cycles,hooks:calls('hook'),pairPolls,busyCodex:running.size,deltas,
        modelLogs:active?{index:'none',initialWalBytes:initialWal,finalWalBytes:finalWal,queries:logQueries}:null});
    }
    return{shape,phases};
  }finally{
    try{await fixture?.broker.stop();}finally{try{logs?.close();}finally{store.close();}}
  }
}

export async function handoffs(root:string){
  const native=await processIdentity(process.pid);
  const fixtures=Array.from({length:12},(_,i)=>{
    const home=path.join(root,'seal-'+i);
    mkdirSync(home);
    const file=path.join(home,'nxbridge.db'),store=Store.openBroker(file);
    const f=coordinator(home,store,true);
    if(i){
      const input=registration('codex','single-'+i,{cwd:home,state:'ready'});
      Object.assign(input.endpoint,{configHome:home,procStart:native.startedAt});
      store.register(input);
    }
    return{...f,store,file};
  });
  try{
    const times:number[]=[];
    const results=await Promise.allSettled(fixtures.map(async({broker,store,file},i)=>{
      assert.equal(store.activeEndpoints().length,i?1:0);
      const start=performance.now();
      let commits=0;
      const active=broker.pump();
      const parked=await broker.sealForHandoff({updateId:'bench-'+i,signal:AbortSignal.timeout(15000),commit:()=>{commits++;}});
      parked.close();await active;
      times.push(performance.now()-start);
      assert.equal(commits,1);
      const reopened=Store.openBroker(file);
      try{assert.equal(reopened.activeEndpoints().length,i?1:0);}finally{reopened.close();}
    }));
    for(const result of results)if(result.status==='rejected')throw result.reason;
    return times;
  }finally{
    for(const {broker,store} of fixtures){await broker.stop();store.close();}
  }
}
