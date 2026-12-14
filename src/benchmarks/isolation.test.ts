import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import {temporary} from '../tests/support/temporary.js';
import {prepareIO} from './io.js';
import {measure,percentiles} from './metrics.js';
import {handoffs,runRoster} from './workload.js';
import {withWindowsIdentitySession} from '../process/windows/windows-identity-session.js';
import {probeProcesses} from '../process/process.js';


test('隔离协调器与文件负载',async t=>{
  const instrumented=process.env.NXBRIDGE_BENCH==='profile';
  const platform=process.platform==='win32'?'win':'wsl';
  const report=(data:object)=>t.diagnostic(JSON.stringify({platform,os:process.platform,node:process.version,instrumented,...data}));
  for(const trusted of [true,false]){
    const home=temporary(t);
    const result=await withWindowsIdentitySession(home,()=>runRoster(home,trusted,platform,async(phase,work)=>{
      const utc=new Date().toISOString();
      const metrics=await measure(home,instrumented,work);
      report({trusted,phase,utc,metrics});
    }));
    const {samples,explicit,...fixture}=result;
    const latencyMs=Object.fromEntries((['accept','queue','proof','reply','total'] as const).map(key=>
      [key,percentiles(samples.map(sample=>sample[key]))]));
    report({trusted,fixture,latencyMs,readyQueueMs:percentiles(explicit.map(sample=>sample.queue))});
  }
  const root=temporary(t);
  let sealMs:object|undefined;
  const metrics=await measure(root,instrumented,async()=>{sealMs=percentiles(await handoffs(root));});
  report({phase:'handoff',sealMs,metrics});

  if(platform==='win'){
    const service=temporary(t);
    await withWindowsIdentitySession(service,async()=>{
      await probeProcesses([{pid:process.pid,procStart:'0'}]);
      const metrics=await measure(service,instrumented,async()=>{sealMs=percentiles(await handoffs(service));});
      report({phase:'handoffService',sealMs,metrics});
    });
  }
  const home=temporary(t),registry=process.env.NXBRIDGE_PROCESS_REGISTRY;
  assert.ok(registry,'请通过 tools/run-tests.mjs 运行');
  try{
    process.env.NXBRIDGE_PROCESS_REGISTRY=path.join(home,'processes');
    const work=await prepareIO(home);
    for(const phase of ['filesCold','filesWarm'])report({phase,metrics:await measure(home,instrumented,work)});
  }finally{process.env.NXBRIDGE_PROCESS_REGISTRY=registry;}
});
