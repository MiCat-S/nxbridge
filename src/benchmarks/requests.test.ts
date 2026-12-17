import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import {setTimeout as delay} from 'node:timers/promises';
import {temporary} from '../tests/support/temporary.js';
import {withWindowsIdentitySession} from '../process/windows/windows-identity-session.js';
import {Store} from '../storage/store.js';
import {coordinator,seed} from './roster.js';
import {measure} from './metrics.js';
import {modWindow,runLiveShape} from './workload.js';





test('live-shape 空闲巡检与两台持续工作的 Codex',async t=>{
  assert.ok(process.env.NXBRIDGE_PROCESS_REGISTRY,'请通过 tools/run-tests.mjs 运行');
  const home=temporary(t),instrumented=process.env.NXBRIDGE_BENCH==='profile';
  const key=process.platform==='win32'?'USERPROFILE':'HOME',prior=process.env[key];
  try{
    process.env[key]=home;

    const rates=!instrumented&&['win32','linux'].includes(process.platform);
    const {shape,phases}=await withWindowsIdentitySession(home,()=>runLiveShape(home,work=>measure(home,instrumented,work,rates)));
    for(const phase of phases)t.diagnostic(JSON.stringify({os:process.platform,node:process.version,shape,...phase}));
  }finally{
    if(prior===undefined)delete process.env[key];else process.env[key]=prior;
  }
});

test('隔离测量巡检与前台各类请求的单位开销',async t=>{
  const home=temporary(t);
  await withWindowsIdentitySession(home,async()=>{
    const store=Store.openBroker(path.join(home,'nxbridge.db'));
    const {pairs}=await seed(home,store,'win',319);
    const {broker}=coordinator(home,store,true);
    const actors=pairs.map(({claude})=>({host:'claude' as const,sessionId:store.peer(claude).sessionId!}));
    const run=async(phase:string,count:number,fn:(i:number)=>Promise<unknown>)=>{
      const metrics=await measure(home,false,async()=>{
        for(let i=0;i<count;i++)await fn(i);
      });
      t.diagnostic(JSON.stringify({phase,count,metrics}));
    };
    try{
      await broker.pump();
      const stages=new Map<string,{ms:number;calls:number}>();
      const port=broker as any;
      const stage=port.pumpStage.bind(port);
      port.pumpStage=(key:string,fn:()=>unknown)=>stage(key,()=>{
        const name=key.split(':')[0]!,start=performance.now();
        try{return fn();}finally{
          const row=stages.get(name)??{ms:0,calls:0};
          row.calls++;row.ms+=performance.now()-start;stages.set(name,row);
        }
      });
      await run('patrol',8,()=>broker.pump());
      t.diagnostic(JSON.stringify({sync:Object.fromEntries(stages)}));
      for(const [phase,method,params] of [['heartbeat','status',{heartbeat:true}],['model','status',{model_view:true}],
        ['monitor','health.monitor',{admit:false}],['hint','messages.pending-hint',{}]] as const){
        await run(phase,140,i=>{
          const actor={...actors[i%actors.length],callId:'r'+i};
          return broker.dispatch(method,method==='messages.pending-hint'?actor:{actor,...params});
        });
      }
      const windows=pairs.map(({claude})=>modWindow(broker,claude));
      for(const operation of ['status','monitor'])await run('mod-'+operation,140,i=>windows[i%windows.length]!(operation));
      const scheduler=port.scheduling;
      port.scheduling=true;
      try{
        port.armSchedulers();
        await run('idle',1,()=>delay(15000));
      }finally{port.scheduling=scheduler;clearTimeout(port.timer);}
      assert.deepEqual(store.faults.status(),[]);
    }finally{
      try{await broker.stop();}finally{store.close();}
    }
  });
});
