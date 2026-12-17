import assert from 'node:assert/strict';
import test,{type TestContext} from 'node:test';
import {randomUUID} from 'node:crypto';
import {createServer} from 'node:net';
import {createRequire} from 'node:module';
import {once} from 'node:events';
import path from 'node:path';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {existsSync,linkSync} from 'node:fs';
import {ensureHome} from '../ipc/home.js';
import {acquireBrokerOwner,brokerEndpointIdentity,readBrokerOwner,remountedBrokerEndpoint} from '../ipc/broker-owner.js';
import {brokerCall,listenServiceBroker} from '../ipc/ipc.js';
import {linuxAddressBound} from '../ipc/unix-socket.js';
import {readBrokerUpgradePending} from '../ipc/broker-upgrade.js';
import {scheduleBrokerUpgradeResume} from '../ipc/broker-upgrade-trigger.js';
import {pendingBrokerRuntime,runtimeManifest} from '../install/runtime-install.js';
import {updateBroker} from '../install/setup-broker.js';
import {clearRemountedEndpoint} from '../broker/broker-legacy-control.js';
import {reserveBrokerStartup} from '../broker/broker-startup.js';
import {processIdentity} from '../process/process.js';
import {currentLinuxBootId} from '../process/owned-processes.js';
import {atomicJson} from '../shared/files.js';
import {ipcAddress} from '../shared/local-paths.js';
import {modelTraces} from './support/model-traces.js';
import {untilUpgrade,upgradeFixture} from './support/broker-upgrade-fixture.js';
import {temporary} from './support/temporary.js';

const linux={skip:process.platform!=='linux'};
const traces=new Map(modelTraces<{boot:string;stage:string}>('brokerRemount'));
async function socketFile(home:string,live=false){
  await ensureHome(home);
  const address=ipcAddress(home),name=path.join(path.dirname(address),'b-'+randomUUID().slice(0,16)+'.s');
  const server=createServer(socket=>socket.destroy()).listen(name);
  await once(server,'listening');
  const close=()=>new Promise<void>(resolve=>server.close(()=>resolve()));
  try{linkSync(name,address);}finally{if(!live)await close();}
  return{address,close,endpoint:brokerEndpointIdentity(address)!};
}

async function remount(home:string,origin:'previous'|'current'|'lost',live=false){
  const fixture=await socketFile(home,live),owner=await acquireBrokerOwner(home);
  owner.release();
  const bootId=origin==='previous'?randomUUID():currentLinuxBootId();
  const endpoint={...fixture.endpoint,dev:String(BigInt(fixture.endpoint.dev)+1n)};
  const failure=origin==='lost'?{code:'broker_legacy_unverified',at:Date.now()-3000,count:1,retryAt:Date.now()-1000}:undefined;
  atomicJson(path.join(home,'run','broker-owner.json'),{...owner.record,bootId,endpoint,failure});
  return{...fixture,bootId};
}

async function runtime(t:TestContext){
  const f=await upgradeFixture(t,true,'0.1.2-bb13def047aa');
  f.publish();
  const cli=async(...args:string[])=>{
    const {stdout}=await promisify(execFile)(process.execPath,['--no-warnings',f.entry,...args,'--json'],{
      env:{...process.env,NXBRIDGE_HOME:f.home},timeout:15000,
    });
    return JSON.parse(stdout);
  };
  return{...f,cli};
}

for(const name of ['startup','repair','update'])test('Quint 回放，Linux 设备号变化后恢复原入口 '+name,linux,async t=>{
  const f=await runtime(t);
  const {bootId,address,endpoint}=await remount(f.home,name==='startup'?'previous':'lost');
  for(const {event,state} of traces.get(name)!){
    if(event==='interrupted'){
      const interrupted=await acquireBrokerOwner(f.home);interrupted.release();
      assert.equal(readBrokerOwner(f.home)?.endpoint?.bootId,bootId);
    }
    if(event==='start'&&state.stage==='kept'){
      await assert.rejects(brokerCall('ping',{}, {home:f.home}),{code:'broker_legacy_unverified'});
      assert.deepEqual(brokerEndpointIdentity(address),endpoint);
    }
    if(event==='preview'){
      const report=await f.cli('repair');
      assert.equal(report.verdict.next_command,'nxbridge repair --apply');
      assert.deepEqual(brokerEndpointIdentity(address),endpoint);
    }
    if(event==='oldUpdate'){
      atomicJson(f.stateFile,{version:1,brokerUpgradePending:{...f.pending,repairLegacy:true}});
      assert.ok(scheduleBrokerUpgradeResume(f.home,id=>pendingBrokerRuntime(f.home,id)));
    }
    if(event==='repair')assert.ok((await f.cli('repair','--apply')).repaired);
    if(state.stage==='restored'){
      if(name==='startup')await brokerCall('ping',{}, {home:f.home});
      const current=await untilUpgrade(()=>f.ping().catch(()=>undefined),'未恢复协调器');
      assert.equal(current.runtime.buildId,f.buildId);
      assert.equal(readBrokerUpgradePending(f.home),undefined);
      const saved=readBrokerOwner(f.home)!;
      assert.equal(saved.pid,current.pid);
      assert.equal(saved.endpoint?.bootId,currentLinuxBootId());
      assert.equal(saved.endpoint?.dev,endpoint.dev);
    }
  }
});

test('Quint 回放，维护保留仍被同目录私有地址占用的连接文件',linux,async t=>{
  const home=temporary(t),f=await remount(home,'previous',true);
  t.after(f.close);
  const updater=await processIdentity(process.pid),startup=await reserveBrokerStartup(home,updater);
  try{
    const clear=()=>clearRemountedEndpoint(home,f.endpoint,startup,updater,performance.now()+3000);
    for(const {event,state} of traces.get('alias')!){
      if(event==='alias')assert.ok(linuxAddressBound(f.address));
      if(event==='commit')await assert.rejects(clear(),{code:'broker_legacy_unverified'});
      if(state.stage==='kept')assert.ok(existsSync(f.address));
    }
  }finally{await startup();}
});

test('Quint 回放，清理后、放行更新前出现新入口时保留新入口及待办',linux,async t=>{
  const f=await upgradeFixture(t,false),{home}=f,{address}=await remount(home,'previous');
  const frames=traces.get('replacement')!;
  const startup=await reserveBrokerStartup(home,await processIdentity(process.pid));
  const check=startup.assertCurrent;
  let changed=false;
  startup.assertCurrent=async deadline=>{
    await check(deadline);
    if(!existsSync(address)){
      assert.equal(frames.find(frame=>frame.event==='commit')?.state.stage,'removed');
      await socketFile(home);changed=true;
    }
  };
  try{
    const result=await updateBroker(home,runtimeManifest(path.dirname(f.entry))!,brokerCall,undefined,undefined,{
      startup,repairLegacy:true,onLegacyCleared:()=>assert.fail('新入口未核验，不得解除启动限制'),
    });
    assert.equal(changed,true);assert.equal(result.failure?.code,'broker_changed');
    assert.equal(frames.at(-1)!.state.stage,'kept');assert.ok(existsSync(address));
  }finally{await startup();}
});

test('Linux 重挂载后仍有账本写入者时，启动与显式维护均不得接管入口',linux,async t=>{
  const home=temporary(t),f=await remount(home,'previous');
  const {DatabaseSync}=createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite');
  const db=new DatabaseSync(path.join(home,'nxbridge.db'));
  const updater=await processIdentity(process.pid),startup=await reserveBrokerStartup(home,updater);
  try{
    db.exec('BEGIN IMMEDIATE');
    const owner=await acquireBrokerOwner(home);
    try{
      await assert.rejects(listenServiceBroker(home,async()=>undefined,owner),{code:'broker_legacy_unverified'});
    }finally{owner.release();}
    await assert.rejects(clearRemountedEndpoint(home,f.endpoint,startup,updater,performance.now()+3000),{code:'broker_legacy_unverified'});
    assert.deepEqual(brokerEndpointIdentity(f.address),f.endpoint);
  }finally{db.close();await startup();}
});

test('同次启动的连接文件、身份不符和维护预约失效均保留原入口',linux,async t=>{
  const home=temporary(t),f=await remount(home,'current'),old=readBrokerOwner(home)!;
  assert.equal(remountedBrokerEndpoint(old,f.endpoint),undefined);
  const previous={...old,bootId:randomUUID()};
  assert.equal(remountedBrokerEndpoint({...previous,endpoint:{...old.endpoint!,bootId:currentLinuxBootId()}},f.endpoint),undefined);
  assert.equal(remountedBrokerEndpoint(previous,{...f.endpoint,ino:'other'}),undefined);
  assert.equal(remountedBrokerEndpoint(previous,{...f.endpoint,uid:'other'}),undefined);
  const updater=await processIdentity(process.pid),startup=await reserveBrokerStartup(home,updater);
  const clear=()=>clearRemountedEndpoint(home,f.endpoint,startup,updater,performance.now()+3000);
  try{await assert.rejects(clear(),{code:'broker_changed'});}finally{await startup();}
  atomicJson(path.join(home,'run','broker-owner.json'),previous);
  await assert.rejects(clear(),{code:'broker_reservation_lost'});
  assert.deepEqual(brokerEndpointIdentity(f.address),f.endpoint);
});
