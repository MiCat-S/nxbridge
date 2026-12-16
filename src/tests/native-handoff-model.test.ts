import assert from 'node:assert/strict';
import {setImmediate as flush} from 'node:timers/promises';
import {writeFileSync} from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import type {ParkedCustody} from '../broker/broker-custody.js';
import {ClaudeAdapter} from '../hosts/claude/adapter.js';
import {CodexAdapter} from '../hosts/codex/adapter.js';
import {Broker,type Adapters} from '../broker/coordinator.js';
import {projectStatus} from '../broker/health/status-projection.js';
import type {StartupRoutes} from '../broker/startup-routes.js';
import {UpgradeFence} from '../broker/upgrade-fence.js';
import {DEFAULT_CONFIG} from '../config/defaults.js';
import {QUIET_MS} from '../shared/status-visibility.js';
import {Store} from '../storage/store.js';
import {upgradeFixture} from './support/broker-upgrade-fixture.js';
import {modelTraces} from './support/model-traces.js';
import {registration} from './support/registration.js';

type Frame={phase:string;work:string;other:boolean;aged:boolean;probe:string;blocked:boolean;effect:string};

for(const [name,frames] of modelTraces<Frame>('nativeHandoff'))test('Quint 原生操作交接逐帧回放 '+name,async t=>{
  const f=await upgradeFixture(t,false);
  writeFileSync(f.entry,'');f.record();f.publish();
  const store=new Store(path.join(f.home,'nxbridge.db'));
  let prepareDone:(()=>void)|undefined,ready=true,preflight=false;
  const codex=new CodexAdapter(DEFAULT_CONFIG,f.home),claude=new ClaudeAdapter(DEFAULT_CONFIG,f.home);
  const broker=new Broker(store,DEFAULT_CONFIG,{codex,claude} as Adapters,f.home);
  const a=store.register(registration('codex','a')),b=store.register(registration('claude','b'));
  const controls=broker.adapters.codex.nativeControls;
  const internal=broker as unknown as {startupRoutes:StartupRoutes;upgradeFence:UpgradeFence;handoff?:string;
    requireNativeTarget(peer:typeof a,epoch:number):void};
  const runtime=broker as any;
  t.mock.method(runtime,'handoffRoutes',()=>preflight?[{peer:a,endpoint:store.endpoint(a.id)}]:[]);
  t.mock.method(runtime,'upgradeIdle',()=>ready);
  t.mock.method(codex,'prepareHandoff',()=>new Promise<void>(resolve=>{prepareDone=resolve;}));
  let elapsed=0,wakes=0;
  const fence=internal.upgradeFence=new UpgradeFence(f.home,{handoffReady:()=>ready,drain:()=>{},
    nativeBusy:()=>!!controls.pending},()=>f.pending,()=>{wakes++;},()=>elapsed);
  let abort=new AbortController(),sealing:Promise<ParkedCustody>|undefined;
  let commit:(()=>void)|undefined,done:(()=>void)|undefined,operation:Promise<void>|undefined;
  let other:(()=>void)|undefined,otherWork:Promise<void>|undefined,restoring=false;
  let probe:(()=>boolean)|undefined,late:(()=>boolean)|undefined;
  const finish=async()=>{done?.();await operation;operation=undefined;done=commit=undefined;restoring=false;};
  const attempt=async(direct=false)=>{
    abort=new AbortController();
    const request=broker.sealForHandoff({updateId:name,buildId:direct?undefined:f.buildId,signal:abort.signal,commit:()=>{}});
    if(controls.pending)await assert.rejects(request,{code:'handoff_busy'});
    else sealing=request;
  };
  const seal=async()=>{(await sealing!).close();sealing=undefined;assert.throws(()=>store.setSetting('late',true));};
  const mode=frames.some(row=>row.event==='direct')?'direct':'fenced';
  try{
    for(const {event,state} of frames){
      let effect='none';
      switch(event){
        case 'init':break;
        case 'claim':internal.startupRoutes.reserve([a.id]);controls.claimed(a.id);break;
        case 'release':internal.startupRoutes.finish(a.id);break;
        case 'check':{
          if(internal.startupRoutes.blocked(a.id)){
            assert.throws(()=>internal.requireNativeTarget(a,controls.epoch),{code:'starting'});break;
          }
          internal.requireNativeTarget(a,controls.epoch);
          late=probe;probe=controls.observe(a.id);break;
        }
        case 'late':assert.equal(late?.(),false);break;
        case 'retry':probe=undefined;break;
        case 'readiness':case 'generation':case 'commit':case 'settings':{
          if(!probe?.())break;
          internal.requireNativeTarget(a,controls.epoch);
          if(event==='settings'||event==='commit'){
            operation=(codex as any).changingRuntime({memberId:a.id,operation:event==='settings'?'settings':'restart'},async (begin:()=>void)=>{
              begin();commit=begin;
              await new Promise<void>(resolve=>{done=resolve;});
            });
          }else store.setSetting(event,true);
          probe=undefined;effect=event;break;
        }
        case 'other':
          otherWork=(claude as any).control(b.id,async(begin:()=>void)=>{
            begin();await new Promise<void>(resolve=>{other=resolve;});
          },'launch');break;
        case 'otherDone':other!();await otherWork;other=undefined;break;
        case 'prepare':preflight=true;ready=false;await attempt(mode==='direct');break;
        case 'direct':case 'fenced':preflight=false;prepareDone!();await flush();break;
        case 'ready':
          ready=true;
          if(preflight){preflight=false;prepareDone!();}
          if(controls.pending){await assert.rejects(sealing!,{code:'handoff_busy'});sealing=undefined;}
          else await flush();
          break;
        case 'resume':commit!();restoring=true;break;
        case 'preflight':await attempt();break;
        case 'finish':await finish();break;
        case 'timeout':assert.ok(controls.pending);break;
        case 'missed':{
          const before=wakes;elapsed+=30_000;fence.beforePoll();
          assert.ok(wakes>before,'首次唤醒没有接班时，巡检仍能接续');break;
        }
        case 'tick':elapsed=Math.max(elapsed,QUIET_MS);break;
        case 'abort':
          abort.abort();await assert.rejects(sealing!,{code:'handoff_drain_interrupted'});
          sealing=undefined;ready=true;break;
        case 'seal':await seal();break;
        default:assert.fail(event);
      }
      const since=fence.since;
      const visible=since!==undefined&&!projectStatus({members:[],upgrade:{since}},f.pending.createdAt+elapsed).problems[0]!.quiet;
      const phase:string=internal.handoff==='room_draining'?(preflight?'prepare':mode):internal.handoff??(since===undefined?'live':visible?'visible':'deferred');
      const work:string=controls.pendingFor([a.id])?(restoring?'restoring':'committed'):'none';
      assert.deepEqual({phase,work,other:!!other,aged:visible,probe:probe?probe()?'fresh':'old':'none',
        blocked:internal.startupRoutes.blocked(a.id),effect},state,event);
      if(!controls.current())assert.throws(()=>controls.begin({operation:'launch'}),{code:'handoff_retry'});
    }
  }finally{
    abort.abort();prepareDone?.();await sealing?.catch(()=>{});await finish();other?.();await otherWork;fence.suspend();
    await broker.stop();store.close();
  }
});
