import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {existsSync} from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import {promisify} from 'node:util';
import {CustodyHolder} from '../broker/custody-holder.js';
import {CUSTODY_PROTOCOL} from '../broker/custody-protocol.js';
import {registerRuntimeProcess} from '../install/runtime-install.js';
import {probeBrokerOwner} from '../ipc/broker-owner.js';
import {brokerCall,listenServiceBroker} from '../ipc/ipc.js';
import {forgetOwnedProcess,ownedProcesses,processRegistryDirectory,registerCurrentProcess} from '../process/owned-processes.js';
import {windowsHookIdentityHelper} from '../process/windows/windows-hook-identity.js';
import {atomicJson} from '../shared/files.js';
import {Store} from '../storage/store.js';
import {upgradeFixture} from './support/broker-upgrade-fixture.js';
import {requireIndependentWindows} from './support/windows-job.js';

for(const conflict of [false,true])test(conflict
  ?'旧版封存后出现同一 PID 的未知代次，启动者仍拒绝接班'
  :'旧版封存后保留两份存活登记，接班服务完成私有认领并响应普通客户端',async t=>{
  if(!await requireIndependentWindows(t))return;
  const f=await upgradeFixture(t,true,'0.1.2-abcdef012345'),{home}=f;
  f.publish();
  if(!process.env.NXBRIDGE_PROCESS_REGISTRY){
    process.env.NXBRIDGE_PROCESS_REGISTRY=path.join(f.root,'registry');
    t.after(()=>{delete process.env.NXBRIDGE_PROCESS_REGISTRY;});
  }
  if(process.platform==='win32')await windowsHookIdentityHelper(home);

  const old=await registerCurrentProcess(home,'broker'),{pid,startedAt}=old.identity;
  try{

    const runtime=await registerRuntimeProcess(home),buildId='0.1.2-123456789abc';
    const legacy={...runtime.record,buildId,generationFormat:undefined};
    atomicJson(runtime.file,legacy);
    atomicJson(path.join(processRegistryDirectory(home),old.id+'.json'),{...old,identity:{...old.identity,generationFormat:undefined}});
    const store=Store.openLegacyFixture(path.join(home,'nxbridge.db'));
    let listener:Awaited<ReturnType<typeof listenServiceBroker>>|undefined;
    const holder=new CustodyHolder(home,old.identity,async({commit})=>{
      commit();store.seal();await listener!.close();

      if(conflict)atomicJson(path.join(home,'run',`runtime-${pid}-unknown.json`),{...legacy,generation:'unknown'});
      return{offers:[],live:()=>false,release:()=>{},close:()=>{}};
    },()=>{});
    try{
      listener=await listenServiceBroker(home,async(method,params)=>{
        if(method==='broker.handoff.prepare')return holder.prepare(params);
        assert.equal(method,'ping');
        return{pid,runtime:{generation:startedAt,buildId},handoff:{protocol:CUSTODY_PROTOCOL}};
      });
      const restart=promisify(execFile)(process.execPath,[f.entry,'broker','restart'],{
        env:{...process.env,NXBRIDGE_HOME:home},windowsHide:true,timeout:75000,
      });
      if(conflict){
        await assert.rejects(restart,(error:{code:number;stdout:string})=>{
          assert.equal(error.code,1);
          const {failure}=JSON.parse(error.stdout);
          assert.equal(failure.phase,'wait_ready');
          assert.equal(failure.code,'broker_legacy_unverified');
          return true;
        });
        assert.equal(probeBrokerOwner(home).state,'missing');
        return;
      }
      const result=JSON.parse((await restart).stdout);
      assert.equal(result.restarted,true);
      assert.deepEqual(result.handoff,{supported:true,used:true,transferred:0,held:0});
      const after=await brokerCall('ping',{}, {home});
      assert.notEqual(after.pid,pid);
      assert.equal(after.runtime.buildId,f.buildId);
      assert.deepEqual(result.servingGeneration,{pid:after.pid,generation:after.runtime.generation,buildId:f.buildId});
      assert.equal(probeBrokerOwner(home).owner?.pid,after.pid);
      assert.ok(existsSync(runtime.file)&&ownedProcesses(home).records.some(record=>record.id===old.id));
    }finally{holder.close();store.close();await listener?.close();}
  }finally{forgetOwnedProcess(old);}
});
