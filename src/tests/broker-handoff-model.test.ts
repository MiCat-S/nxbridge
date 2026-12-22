import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import {setImmediate as flush} from 'node:timers/promises';
import {Broker,type Adapters} from '../broker/coordinator.js';
import {releaseSealedBroker,type CustodyAcquisition,type ParkedCustody} from '../broker/broker-custody.js';
import {acquireBrokerOwner,probeBrokerOwner} from '../broker/broker-owner.js';
import type {StartupRoutes} from '../broker/startup-routes.js';
import type {CodexAdapter} from '../hosts/codex/adapter.js';
import {processIdentity} from '../process/process.js';
import {DEFAULT_CONFIG} from '../config/defaults.js';
import {acquireCodexGroups,parkCodexGroups} from '../hosts/codex/codex-handoff.js';
import {CodexOwnedRoutes,ownedCodexLease,type OwnedCodexRoute} from '../hosts/codex/codex-owned-routes.js';
import {RpcClient} from '../ipc/rpc.js';
import {Store} from '../storage/store.js';
import {FakeAdapter} from './support/fake-adapter.js';
import {modelTraces} from './support/model-traces.js';
import {registration} from './support/registration.js';
import {temporaryDirectory} from './support/temporary.js';

type State={phase:string;lock:string;oldWriter:boolean;newWriter:boolean;a:string;b:string};


function gate(){
  let resolve!:()=>void;
  const promise=new Promise<void>(done=>{resolve=done;});
  return{promise,resolve};
}

function connection(){
  let id:string|number|undefined;
  const rpc=new RpcClient(message=>{id=message.id;},()=>{});
  return{rpc,reply:()=>rpc.receive({id,result:{}}),requested:()=>id!==undefined&&!rpc.closed};
}

for(const [name,frames] of modelTraces<State>('brokerHandoff'))test('Quint 协调器交接逐帧回放 '+name,async()=>{
  const temp=temporaryDirectory(),home=temp.directory,file=path.join(home,'broker.db');
  const claim=()=>acquireBrokerOwner(home,{pid:process.pid,startedAt:'交接夹具'});
  const writer=await claim(),old=new Store(file),routes=new CodexOwnedRoutes();
  writer.update('serving');
  let next:Store|undefined,owner:typeof writer|undefined,parked:ParkedCustody|undefined;
  const native=await processIdentity(process.pid);
  const member=(label:string)=>{
    const c=old.register(registration('claude','sender-'+label));
    const x=old.register(registration('codex',label,{state:'ready'}));
    old.updatePeer(x.id,{owner:'nxbridge'});
    old.saveEndpoint({...old.endpoint(x.id)!,address:'unix://'+label,runtimeId:'runtime-'+label,pid:native.pid,procStart:native.startedAt});
    const pair=old.pair(c.id,x.id),message=old.accept(pair,c,'交接期间的原文','send-'+label);
    return{id:x.id,label,pair,c,message,old:connection(),incoming:connection(),retry:connection(),
      history:gate()};
  };
  const a=member('a'),b=member('b'),members=[a,b];
  const byId=(id:string)=>members.find(m=>m.id===id)!;
  const route=(id:string)=>({peer:next!.peer(id),endpoint:next!.endpoint(id)!});
  routes.bind(route);
  let startup!:StartupRoutes,successor:Broker|undefined,crashed=false,again:ParkedCustody|undefined;
  const control=()=>successor as unknown as {startupRoutes:StartupRoutes;startupCatchups:Map<string,Promise<void>>;
    handoff?:string;startupBlocked(id:string):boolean;runtimeHealth:{probeTurnHealth(peer:{id:string}):Promise<void>}};
  const draining=gate();
  let awaitingCommit=false;
  let releaseRead!:()=>void,reading:Promise<boolean>|undefined;
  const readGate=new Promise<void>(resolve=>{releaseRead=resolve;});
  const codex=Object.assign(new FakeAdapter(),{
    pauseHandoff:()=>({pending:()=>false,resume:()=>{}}),
    prepareHandoff:async()=>{},
    parkHandoff:(current:OwnedCodexRoute[])=>parkCodexGroups(current.map(row=>{
      const lease=ownedCodexLease(row)!;
      return{rpc:byId(lease.memberId).old.rpc,offer:{...lease,id:lease.memberId,groupId:lease.address,
        profile:{sessionId:lease.sessionId,offset:1,complete:true,verified:true,meta:{},settings:{}}}};
    })),
  });
  const broker=new Broker(old,DEFAULT_CONFIG,{codex,claude:new FakeAdapter()} as unknown as Adapters,home);
  const internal=broker as unknown as {handoff?:string;reconciling:Map<string,unknown>};
  let seal:Promise<ParkedCustody>|undefined,abort=new AbortController(),acquisition:Promise<unknown>|undefined;
  let budget=new AbortController();
  async function serve(){

    const custody:CustodyAcquisition|undefined=crashed?undefined:{
      offers:parked!.offers,signal:budget.signal,verify:async id=>parked!.live(id),
      resolve:async ids=>ids.forEach(id=>parked!.release(id)),close:()=>budget.abort(),
    };
    const adapter=Object.assign(new FakeAdapter(),{
      prepareHandoff:async()=>{},
      pauseHandoff:()=>{awaitingCommit=true;draining.resolve();return{pending:()=>awaitingCommit,resume:()=>{awaitingCommit=false;}};},
      parkHandoff:()=>parkCodexGroups([]),
      acquireHandoff:(client:CustodyAcquisition,_trace:unknown,settled:Parameters<CodexAdapter['acquireHandoff']>[2])=>{
        const work=acquireCodexGroups(client,async offers=>{
          const id=offers[0]!.memberId,{rpc}=byId(id).incoming;
          return{acquire:async()=>{await rpc.request('thread/resume');},validate:()=>assert.ok(!rpc.closed),
            promote:()=>routes.subscribed(route(id),rpc),close:async()=>rpc.close()};
        },undefined,undefined,undefined,settled);
        acquisition=work;return work;
      },
    });
    adapter.hasSubscription=(peer,endpoint)=>routes.permits({peer,endpoint});
    successor=new Broker(next!,DEFAULT_CONFIG,{codex:adapter,claude:new FakeAdapter()} as unknown as Adapters,home);

    successor.pump=async()=>{};
    startup=control().startupRoutes;
    control().runtimeHealth.probeTurnHealth=(peer,...rest:unknown[])=>{
      assert.notEqual(rest[1],'patrol','交接启动必须核验完整状态');
      return byId(peer.id).history.promise;
    };
    await successor.start(custody,undefined,()=>owner!.update('serving'));
    await flush();
  }


  function observe(m:typeof a,serving:boolean){
    if(crashed&&!serving)return 'held';
    if(!serving){
      if(m.old.rpc.closed)return 'held';
      if(internal.reconciling.has(m.id))return 'observer';
      const health=broker.health.get('unix://'+m.label,m.label);
      return health?.state==='needsHuman'?'approval':health?.state==='running'?'turn':'idle';
    }
    if(control().handoff==='sealed'){
      assert.equal(startup.incomplete(m.id),false);
      assert.ok(budget.signal.aborted);
      return 'closed';
    }
    const active=route(m.id);
    if(startup.claiming(m.id)){
      if(control().handoff==='draining'){
        if(routes.permits(active))return 'promotedLater';
        if(m.incoming.rpc.closed)return 'heldLater';
      }
      return 'attaching';
    }
    if(routes.permits(active)){
      routes.require(active,routes.permits(active,m.retry.rpc)?m.retry.rpc:m.incoming.rpc);
      if(next!.message(m.message.id).state==='runtimeQueued')return 'delivered';
      if(startup.blocked(m.id))return 'catchup';
      return startup.incomplete(m.id)?'degraded':'ready';
    }
    assert.throws(()=>routes.require(active,m.incoming.rpc),{code:'owned_subscription_waiting'});

    return routes.pendingWork&&m.retry.requested()?'retrying':'held';
  }
  function check(i:number,committing=false){
    const {event,state}=frames[i]!,probe=probeBrokerOwner(home);
    const lock=probe.state==='available'?'free':probe.owner?.generation===writer.record.generation?'old':'new';
    const serving=lock==='new'&&probe.owner?.state==='serving';
    const phase=lock==='free'?'released':lock==='new'?!serving?'acquired':
      control().handoff==='sealed'?'resealed':control().handoff==='draining'?'draining':'serving':
      committing?'committed':internal.handoff==='sealed'?'sealed':internal.handoff?'preparing':'live';
    const writable=(store?:Store)=>{
      if(!store)return false;
      try{store.setSetting('quint-frame',i);return true;}
      catch(error){assert.match(String(error),/closed|not open|finalized/i);return false;}
    };
    assert.deepEqual({phase,lock,oldWriter:writable(old),newWriter:writable(next),
      a:observe(a,serving),b:observe(b,serving)},state,name+'['+i+'] '+event);
  }
  try{
    let i=0;
    for(;i<frames.length;i++){
      const {event}=frames[i]!;
      switch(event){
        case 'init':break;
        case 'prepare':{
          abort=new AbortController();
          if(successor){
            seal=successor.sealForHandoff({updateId:name,signal:abort.signal,commit:()=>{}});
            await draining.promise;break;
          }
          seal=broker.sealForHandoff({updateId:name,signal:abort.signal,commit:()=>{

            check(i,true);
            if(frames[i+1]?.event==='abort'){abort.abort();check(++i,true);}
            assert.equal(frames[++i]!.event,'tick');
          }});
          await Promise.resolve();break;
        }
        case 'abort':
          abort.abort();await assert.rejects(seal!,{code:'handoff_drain_interrupted'});
          await (successor??broker).dispatch('ping',{});break;
        case 'contender':
          await assert.rejects(claim(),{code:'broker_owner_busy'});break;
        case 'tick':
          if(!parked)parked=await seal!;
          else if(writer.record.state==='serving'){
            await releaseSealedBroker(parked,{close:async()=>{
              assert.equal(probeBrokerOwner(home).owner?.generation,writer.record.generation);
              assert.throws(()=>old.setSetting('late','blocked'));
            }},writer);
          }else if(!owner){
            owner=await claim();next=new Store(file);next.recover();
          }else if(owner.record.state==='starting')await serve();
          else if(control().handoff==='draining'){
            awaitingCommit=false;again=await seal!;
          }else{
            for(const m of members)startup.fail(m.id);
            budget.abort();await acquisition;await flush();
          }
          break;
        case 'crash':

          if(acquisition){budget.abort();await acquisition;routes.clear();budget=new AbortController();}
          crashed=true;
          for(const m of members){m.incoming.rpc.close();m.history.resolve();}
          await successor?.stop();successor=undefined;parked?.close();
          next!.close();owner!.release();owner=undefined;break;
        case 'aturn':
          broker.health.observe('unix://a',{method:'turn/started',params:{threadId:'a',turn:{id:'busy'}}});break;
        case 'bapproval':
          broker.health.observe('unix://b',{method:'item/commandExecution/requestApproval',id:'approval',params:{threadId:'b',turnId:'tool'}});break;
        case 'aobserver':{
          const previous=old.accept(a.pair,a.c,'等待历史读取','prior');assert.ok(old.claim(previous.id));

          old.transition(previous.id,'unknown');
          codex.reconcile=async()=>{await readGate;return[{messageId:previous.id,turnId:'old',itemId:'late'}];};
          reading=broker.reconcile(a.id);await flush();break;
        }
        default:{
          const m=event[0]==='a'?a:b;
          switch(event.slice(1)){
            case 'overflow':case 'lost':
              (next?m.incoming:m.old).rpc.close();break;
            case 'history':
              m.history.resolve();await control().startupCatchups.get(m.id);break;
            case 'ceiling':
              startup.fail(m.id);break;
            case 'connected':case 'late':
              m.incoming.reply();break;
            case 'retry':{
              const current=route(m.id),{rpc}=m.retry;
              const work=routes.reconcile(current,async()=>{
                await rpc.request('thread/resume');routes.subscribed(current,rpc);
              });
              assert.ok(work);void work.catch(error=>assert.equal(error.code,'disconnected'));break;
            }
            case 'timeout':
              (startup.claiming(m.id)?m.incoming:m.retry).rpc.close();break;
            case 'verified':
              m.retry.reply();break;
            case 'deliver':{
              const target=route(m.id),rpc=routes.permits(target,m.retry.rpc)?m.retry.rpc:m.incoming.rpc;
              if(control().startupBlocked(m.id)||!routes.permits(target)){
                if(!routes.permits(target))assert.throws(()=>routes.require(target,rpc),{code:'owned_subscription_waiting'});
                assert.equal(next!.message(m.message.id).attempts,0);
                break;
              }
              routes.require(target,rpc);
              const claim=next!.claimPair(m.message.id,0,target.endpoint);assert.ok(claim);
              assert.ok(next!.settlePairAttempt(m.message.id,claim,'runtimeQueued','已提交'));
              assert.equal(next!.claimPair(m.message.id),false);assert.equal(next!.message(m.message.id).attempts,1);
              break;
            }
            default:assert.fail('未回放的成员事件 '+event);
          }
          await flush();
        }
      }
      check(i);
    }
  }finally{
    releaseRead();await reading;abort.abort();budget.abort();
    for(const m of members){m.old.rpc.close();m.incoming.rpc.close();m.retry.rpc.close();}
    for(const m of members)m.history.resolve();
    await acquisition;again?.close();parked?.close();await successor?.stop();await broker.stop();old.close();next?.close();
    writer.release();owner?.release();await temp.cleanup();
  }
});
