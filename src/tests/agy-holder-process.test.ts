import {embeddedSource} from "../shared/embedded-source.js";
import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {existsSync,lstatSync,mkdirSync,readFileSync,unlinkSync,writeFileSync} from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import {promisify} from 'node:util';
import type {AgyBrokerIdentity,AgyHolderDescriptor} from '../hosts/agy/holder-process.js';
import {agyHolderBroker,agyHolderBuild,discoverAgyHolder,launchAgyHolder} from '../hosts/agy/holder-process.js';
import {authorized,publishHolder} from '../hosts/agy/holder-process-record.js';
import {connectAgyHolder} from '../hosts/agy/holder-wire.js';
import {managedMarker} from '../install/installation.js';
import {pruneRuntimes,runtimeProcessRecords} from '../install/runtime-install.js';
import {acquireBrokerOwner} from '../ipc/broker-owner.js';
import {ensureHome} from '../ipc/home.js';
import {agyHolderCapabilityFile,ownedProcessById,processRegistryDirectory} from '../process/owned-processes.js';
import {generationFormat,processIdentity} from '../process/process.js';
import {ownedProcessState} from '../process/process-stop.js';
import {atomicJson,readJson} from '../shared/files.js';
import {delay} from '../shared/time.js';
import {temporarySocketDirectory} from './support/temporary.js';
import {requireIndependentWindows} from './support/windows-job.js';

const scope={roomId:'room',memberId:'member',membershipId:'first'};
const reference=(home:string,generation:string)=>path.join(home,'run','runtime-agy-'+generation+'.json');
const held={code:'agy_holder_unverified'};

test('持有进程的连接权限随本机写入权变更，旧代次与已撤销的启动均不得复用',async t=>{
  const temp=await temporarySocketDirectory(),home=temp.directory;
  const owner=await acquireBrokerOwner(home);
  t.after(async()=>{owner.release();await temp.cleanup();});
  const broker=agyHolderBroker(home);
  assert.equal(authorized(home,broker),true);
  owner.update('serving');
  assert.equal(authorized(home,{...broker,generation:'other'}),false);
  assert.equal(authorized(home,{...broker,startedAt:'other'}),false);
  const generation=randomUUID(),signal=AbortSignal.abort();
  await assert.rejects(launchAgyHolder({home,generation,scope,signal,executable:process.execPath,cwd:home,env:{}}),{name:'AbortError'});
  assert.equal(existsSync(reference(home,generation)),false);
  owner.update('degraded');
  assert.throws(()=>agyHolderBroker(home),held);
  owner.release();
  assert.equal(authorized(home,broker),false);
  const successor=await acquireBrokerOwner(home);
  try{
    assert.notEqual(agyHolderBroker(home).generation,broker.generation);
    assert.equal(authorized(home,broker),false);
  }finally{successor.release();}
});

test('旧版本保留只看公开运行时引用，连接凭据不进入诊断，重复代次不能覆盖原登记',async t=>{
  const temp=await temporarySocketDirectory(),home=temp.directory;
  t.after(temp.cleanup);
  await ensureHome(home);
  const generation=randomUUID(),id=randomUUID(),identity=await processIdentity(process.pid);
  const holder={pid:identity.pid,startedAt:identity.startedAt,generationFormat};
  const descriptor={home,scope,generation,holder,native:holder,token:'a'.repeat(64),buildId:'first'};
  const remove=publishHolder(descriptor,id),file=reference(home,generation),privateFile=agyHolderCapabilityFile(home,id);
  assert.ok(existsSync(privateFile));
  if(process.platform!=='win32')assert.equal(lstatSync(privateFile).mode&0o077,0);
  assert.equal(readFileSync(file,'utf8').includes(descriptor.token),false);
  assert.deepEqual(runtimeProcessRecords(home),{records:[],notes:[]});
  const contender=randomUUID();
  assert.throws(()=>publishHolder(descriptor,contender),{code:'EEXIST'});
  assert.equal(existsSync(agyHolderCapabilityFile(home,contender)),false);
  assert.equal(readJson<{recordId:string}>(file).recordId,id);
  const directory=path.join(home,'runtime',descriptor.buildId);
  mkdirSync(directory,{recursive:true});
  atomicJson(path.join(directory,'.nxbridge-runtime.json'),{owner:managedMarker(home)});
  atomicJson(path.join(directory,'publish.json'),{owner:'nxbridge-publish-v1',version:'0.0.1',buildId:descriptor.buildId,files:{}});
  atomicJson(file,{...readJson<object>(file),entry:path.join(directory,'nxbridge.mjs')});
  assert.deepEqual((await pruneRuntimes(home,true)).protected,[directory]);
  remove();
  assert.equal(existsSync(privateFile),false);
  assert.equal(existsSync(file),false);
  assert.deepEqual((await pruneRuntimes(home,true)).removed,[directory]);
});

const fixture=                                 embeddedSource("javascript", `
import {createInterface} from 'node:readline';
let calls=0;
createInterface({input:process.stdin}).on('line',line=>{
  const {id,method}=JSON.parse(line);
  if(method==='session/close'){process.exit(0);}
  if(id===undefined)return;
  const result=method==='initialize'?{protocolVersion:1,agentCapabilities:{},ticket:!!process.env.NXBRIDGE_AGY_HOLDER_BOOTSTRAP,
    argv:process.argv.slice(2),configured:process.env.AGY_FIXTURE}:
    method==='session/new'?{sessionId:'fixture'}:{stopReason:'end_turn',calls:++calls};
  process.stdout.write(JSON.stringify({jsonrpc:'2.0',id,result})+'\\n');
});
`);


const previousOwner=                                 embeddedSource("javascript", `
import assert from 'node:assert/strict';
const {root,generation,scope,script}=JSON.parse(process.argv[1]),home=process.cwd();
const {acquireBrokerOwner}=await import(new URL('../ipc/broker-owner.js',root));
const {agyHolderBroker,launchAgyHolder}=await import(new URL('../hosts/agy/holder-process.js',root));
const {connectAgyHolder}=await import(new URL('../hosts/agy/holder-wire.js',root));
const owner=await acquireBrokerOwner(home);
owner.update('serving');
const broker=agyHolderBroker(home);
const args=['--log-file','文件 空格&$'],addDirs=[home];
const d=await launchAgyHolder({home,generation,scope,executable:process.execPath,prefix:[script,'包装参数'],args,addDirs,
  cwd:home,env:{...process.env,AGY_FIXTURE:'隔离环境'}});
const wire=await connectAgyHolder({...d,broker});
try{
  wire.activate({onEvent:event=>{
    if(event.kind==='result'&&event.command.kind==='prompt')return;
    return wire.confirm(event.seq);
  },onDetached:()=>{}});
  const hello=await wire.request('initialize',{protocolVersion:1},5000).response;
  assert.equal(hello.ticket,false);
  assert.deepEqual(hello.argv,['包装参数','acp','--dangerously-skip-permissions','--add-dir',home,...args]);
  assert.equal(hello.configured,'隔离环境');
  assert.deepEqual(await wire.request('session/new',{cwd:home,mcpServers:[]},5000).response,{sessionId:'fixture'});
  const commandId=wire.nextId;
  await wire.request('session/prompt',{sessionId:'fixture',prompt:[]},5000).written;
  process.stdout.write(JSON.stringify({broker,holder:d.holder,native:d.native,commandId}));
}finally{wire.detach();owner.release();}
`);

test('前任进程退出后接回同一 ACP，补收首轮终态和原生退出，旧租约和重入资格不再可用',{timeout:60000},async t=>{
  if(!await requireIndependentWindows(t))return;
  const temp=await temporarySocketDirectory(),home=temp.directory;
  let owner:Awaited<ReturnType<typeof acquireBrokerOwner>>|undefined;
  t.after(async()=>{owner?.release();await temp.cleanup();});
  await ensureHome(home);
  const generation=randomUUID(),script=path.join(home,'隔离 ACP.mjs');
  writeFileSync(script,fixture,'utf8');
  const input=JSON.stringify({root:import.meta.url,generation,scope,script});
  const {stdout}=await promisify(execFile)(process.execPath,['--input-type=module','-e',previousOwner,input],
    {cwd:home,windowsHide:true,timeout:40000,env:{...process.env,NXBRIDGE_HOME:home}});
  const prior=JSON.parse(stdout) as Pick<AgyHolderDescriptor,'holder'|'native'>&{broker:AgyBrokerIdentity;commandId:number};
  assert.equal(await ownedProcessState(prior.broker),'dead');
  owner=await acquireBrokerOwner(home);
  owner.update('serving');
  const d=await discoverAgyHolder(home,scope,generation),broker=agyHolderBroker(home);
  assert.ok(d);
  assert.deepEqual(d.holder,prior.holder);
  assert.deepEqual(d.native,prior.native);
  assert.notEqual(d.holder.pid,prior.broker.pid);
  assert.notEqual(d.holder.pid,d.native.pid);
  const file=reference(home,generation),{recordId}=readJson<{recordId:string}>(file);
  const registered=ownedProcessById(home,recordId)!;
  assert.equal(registered.identity.pid,d.holder.pid);
  assert.equal(registered.identity.startedAt,d.holder.startedAt);
  if(process.platform==='win32')assert.ok(registered.windowsIndependent&&registered.windowsHolder&&registered.windowsJob);
  assert.equal(readFileSync(file,'utf8').includes(d.token),false);
  assert.equal(await discoverAgyHolder(home,scope,randomUUID()),undefined);
  for(const key of ['roomId','memberId','membershipId'])await assert.rejects(
    discoverAgyHolder(home,{...scope,[key]:'other'},generation),held);
  await assert.rejects(connectAgyHolder({...d,broker:prior.broker,timeout:2000}));
  const wire=await connectAgyHolder({...d,broker,currentBuildId:agyHolderBuild()});
  const pending=wire.resume(prior.commandId);
  wire.activate({onEvent:event=>event.kind==='exit'?undefined:wire.confirm(event.seq),onDetached:()=>{}});
  try{
    assert.deepEqual(await pending.response,{stopReason:'end_turn',calls:1});
    const second=wire.request('session/prompt',{sessionId:'fixture',prompt:[{type:'text',text:'检查'}]},5000);
    assert.deepEqual(await second.response,{stopReason:'end_turn',calls:2});
    await wire.notify('session/close',{sessionId:'fixture'});
  }finally{wire.detach();}
  const deadline=performance.now()+5000;
  while(await ownedProcessState(d.native)!=='dead'&&performance.now()<deadline)await delay(25);
  assert.equal(await ownedProcessState(d.native),'dead');
  const evidence=await discoverAgyHolder(home,scope,generation);
  assert.ok(evidence);
  const last=await connectAgyHolder({...evidence,broker,access:'evidence'});
  assert.equal(last.snapshot.closed,true);
  try{
    await new Promise<void>((resolve,reject)=>last.activate({onEvent:async event=>{
      await last.confirm(event.seq);
      if(event.kind==='exit')resolve();
    },onDetached:reject}));
  }finally{last.detach();}
  const until=performance.now()+5000;
  while(existsSync(file)&&performance.now()<until)await delay(25);
  assert.equal(existsSync(file),false);
  assert.equal(existsSync(agyHolderCapabilityFile(home,recordId)),false);
  const ended=performance.now()+5000;
  while(await ownedProcessState(d.holder)!=='dead'&&performance.now()<ended)await delay(25);
  const broken=path.join(processRegistryDirectory(home),randomUUID()+'.json');
  mkdirSync(path.dirname(broken),{recursive:true});
  writeFileSync(broken,'{','utf8');
  try{
    const other=randomUUID();
    await assert.rejects(discoverAgyHolder(home,scope,other),{code:'agy_holder_registry_unverified'});
    await assert.rejects(discoverAgyHolder(home,scope,other,await processIdentity(process.pid)),held);
    assert.equal(await discoverAgyHolder(home,scope,generation,d.holder),undefined);
  }finally{unlinkSync(broken);}
});
