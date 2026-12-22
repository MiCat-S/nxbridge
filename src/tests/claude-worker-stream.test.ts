import test,{type TestContext} from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import {existsSync,lstatSync,mkdirSync,readFileSync,writeFileSync,unlinkSync} from 'node:fs';
import childProcess from 'node:child_process';
import {once} from 'node:events';
import {syncBuiltinESMExports} from 'node:module';
import {Store} from '../storage/store.js';
import {DEFAULT_CONFIG} from '../config/defaults.js';
import {writeConfiguration} from '../config/configuration.js';
import {loadConfig} from '../config/load.js';
import {launchProfilesFile} from '../hosts/launch-profiles.js';
import {childCall,claudeChild,claudeChildFile,claudeChildRestoreAffinity,ensureClaudeChild,stopClaudeChild,type ClaudeChildRecord} from '../hosts/claude/claude-child.js';
import {ClaudeAdapter,type ClaudeReleaseGeneration} from '../hosts/claude/adapter.js';
import {modelTraces} from './support/model-traces.js';
import {workerExited} from '../hosts/claude/claude-mode.js';
import {atomicJson} from '../shared/files.js';
import {saveClaudeBackground} from '../hosts/claude/claude-capability.js';
import {NATIVE_RESUME_HANDBACK,nativeOwnership,saveNativeOwnership,type NativeOwnership} from '../process/owned-native.js';
import {ensureHome} from '../ipc/home.js';
import {liveProcess,processIdentity,type ProcessIdentity} from '../process/process.js';
import {delay} from '../shared/time.js';
import type {BridgeConfig} from '../types.js';
import {temporaryDirectory} from './support/temporary.js';


const linux={skip:process.platform!=='linux',timeout:90000};
const LINE_LIMIT=2*1024*1024;
type WorkerStatus=ClaudeChildRecord&{outputDropped?:{count:number;at:number}};




const nativeSource=String.raw`
const fs=require('node:fs'),path=require('node:path'),readline=require('node:readline');
const args=process.argv.slice(2),value=flag=>{const at=args.indexOf(flag);return at<0?undefined:args[at+1];};
if(process.env.FIXTURE_ARGUMENTS)fs.appendFileSync(process.env.FIXTURE_ARGUMENTS,JSON.stringify(args)+'\n');
if(args.includes('--version'))process.stdout.write('2.1.328 (Claude Code)\n');
else if(args.includes('--nxbridge-capability-probe')){process.stderr.write("error: unknown option '--nxbridge-capability-probe'\n");process.exitCode=1;}
else{
  const home=process.env.CLAUDE_CONFIG_DIR,mode=path.join(home,'native-mode'),stat=fs.readFileSync('/proc/self/stat','utf8');
  fs.mkdirSync(path.join(home,'sessions'),{recursive:true});
  const registration=JSON.stringify({sessionId:value('--resume')??value('--session-id'),cwd:process.cwd(),pid:process.pid,procStart:stat.slice(stat.lastIndexOf(')')+2).split(' ')[19],messagingSocketPath:value('--messaging-socket-path')??path.join(home,'inbox.sock')});
  const file=path.join(home,'sessions',process.pid+'.json'),hold=path.join(home,'hold-registration');
  if(fs.existsSync(hold)){
    fs.writeFileSync(file,fs.readFileSync(hold,'utf8')==='empty'?'':registration.slice(0,-1));
    const publishing=setInterval(()=>{if(!fs.existsSync(hold)){fs.writeFileSync(file,registration);clearInterval(publishing);}},10);
  }else fs.writeFileSync(file,registration);
  process.title='claude';
  const reply=(id,response={})=>JSON.stringify({type:'control_response',response:{subtype:'success',request_id:id,response}})+'\n';
  let currentEffort='max';
  readline.createInterface({input:process.stdin}).on('line',line=>{
    const message=JSON.parse(line);if(message.type!=='control_request')return;
    let next='';try{next=fs.readFileSync(mode,'utf8');fs.rmSync(mode);}catch{}
    if(message.request?.subtype==='apply_flag_settings'){
      fs.writeFileSync(path.join(home,'profile-request'),JSON.stringify(message.request.settings));
      if(message.request.settings.effortLevel==='host-rejected'){process.stdout.write(JSON.stringify({type:'control_response',response:{subtype:'error',request_id:message.request_id,error:'unsupported'}})+'\n');return;}
      currentEffort=message.request.settings.effortLevel??currentEffort;
      if(next==='missing-profile-model')fs.writeFileSync(mode,next);
      if(next==='hold-profile'){
        const wait=setInterval(()=>{
          if(!fs.existsSync(mode))return;
          clearInterval(wait);fs.rmSync(mode);process.stdout.write(reply(message.request_id));
        },10);
        return;
      }
      process.stdout.write(reply(message.request_id));return;
    }
    if(message.request?.subtype==='get_settings'){
      const applied=next==='missing-profile-model'?{effort:currentEffort}:{model:'host-actual-model',effort:currentEffort};
      process.stdout.write(reply(message.request_id,{effective:{model:'policy-alias'},sources:[],applied}));return;
    }
    if(next==='close-stdin'){process.stdout.write(reply(message.request_id));setImmediate(()=>{process.stdin.destroy();fs.closeSync(0);});return;}
    const length=Number(/^line:(\d+)$/.exec(next)?.[1]??0);
    if(!length){process.stdout.write(reply(message.request_id));return;}
    const head=JSON.stringify({type:'result',subtype:'success',is_error:false,uuid:'line-'+length,pad:''}).slice(0,-2);
    process.stdout.write(JSON.stringify({type:'keep_alive'})+'\n'+head+'x'.repeat(length-head.length-2)+'"}\n'+reply(message.request_id));
  });
  setInterval(()=>{},60000);
}

`;

const wrapperSource=(native:string,configHome?:string)=>String.raw`
const {spawn}=require('node:child_process'),fs=require('node:fs'),path=require('node:path');
const args=process.argv.slice(2),configHome=${JSON.stringify(configHome)},child=spawn(process.execPath,[${JSON.stringify(native)},...args],{
  stdio:'inherit',env:configHome?{...process.env,CLAUDE_CONFIG_DIR:configHome}:process.env,
});
if(!args.includes('--input-format'))child.on('exit',code=>{process.exitCode=code??1;});
else{
  const file=path.join(process.env.CLAUDE_CONFIG_DIR,'wrapper-sigterm');let received=0;
  process.on('SIGTERM',()=>{fs.writeFileSync(file,String(++received));if(received===1)setTimeout(()=>process.exit(0),1500);});
  setInterval(()=>{},60000);
}
`;

async function gone(identity?:Pick<ProcessIdentity,'pid'|'startedAt'>):Promise<boolean>{
  if(!identity||!liveProcess(identity.pid))return true;
  try{const current=await processIdentity(identity.pid);return current.startedAt!==identity.startedAt||['Z','X'].includes(current.state??'');}catch{return true;}
}
async function until(check:()=>boolean|Promise<boolean>,label:string,timeout=15000):Promise<void>{
  const end=Date.now()+timeout;while(!await check()){assert.ok(Date.now()<end,label);await delay(50);}
}

async function managedWorker(t:TestContext,wrapped=false,rewriteHome=false){
  const temp=temporaryDirectory(),home=path.join(temp.directory,'bridge'),configHome=path.join(temp.directory,'claude'),store=new Store(':memory:');
  const otherHome=path.join(temp.directory,'另一个 Claude');
  const sessionId='00000000-0000-4000-8000-0000000000b1',native=path.join(temp.directory,'claude.cjs'),wrapper=path.join(temp.directory,'wrapper.cjs');
  await ensureHome(home);writeFileSync(native,nativeSource,'utf8');writeFileSync(wrapper,wrapperSource(native,rewriteHome?otherHome:undefined),'utf8');
  mkdirSync(path.join(configHome,'projects','fixture'),{recursive:true});
  writeFileSync(path.join(configHome,'projects','fixture',sessionId+'.jsonl'),JSON.stringify({type:'user',version:'2.1.328',sessionId})+'\n','utf8');

  const command=[process.execPath,wrapped?wrapper:native];
  writeConfiguration(home,[{key:'hosts.claude.command',value:command},{key:'hosts.claude.home',value:configHome}],'setup');
  const config={...DEFAULT_CONFIG,claudeHome:configHome,claudeCommand:command},peer={...store.placeholder('claude',home),sessionId};
  t.after(async()=>{
    const record=claudeChild(home,peer.id);
    for(const identity of [record?.native,record?.wrapper,record?.worker])if(identity&&!await gone(identity))try{process.kill(identity.pid,'SIGKILL');}catch{}
    store.close();await temp.cleanup();
  });
  return{home,configHome,config,peer,otherHome,
    start:()=>ensureClaudeChild(home,config,peer),
    holdRegistration:(publication:'empty'|'partial'='partial')=>writeFileSync(path.join(configHome,'hold-registration'),publication,'utf8'),
    publishRegistration:()=>unlinkSync(path.join(configHome,'hold-registration')),
    next:(mode:string)=>writeFileSync(path.join(configHome,'native-mode'),mode,'utf8'),
    call:(method:'status'|'interrupt',record:ClaudeChildRecord)=>childCall<WorkerStatus>(home,record,method)};
}

test('Quint 回放，安装恢复原生能力时复用存活 worker，确认整组退出后才恢复原生',linux,async t=>{
  const f=await managedWorker(t),{peer,home,config}=f,adapter=new ClaudeAdapter(config,home);
  t.after(()=>adapter.close());
  const frames=new Map(modelTraces<{result:string}>('claudeMode')).get('regain')!;
  const noLaunch=()=>assert.fail('存活 worker 不能被替换');
  let worker:ClaudeChildRecord|undefined;
  const ready=Error('已到达原生提交边界');
  adapter.list=async()=>[];
  for(const {event,state} of frames){
    switch(event){
      case 'child':case 'native':saveClaudeBackground(home,config,{available:event==='native',checkedAt:Date.now()});break;
      case 'worker':worker=await f.start();break;
      case 'create':assert.equal(await adapter.create(peer,noLaunch),peer.sessionId);break;
      case 'closing':

        atomicJson(claudeChildFile(home,peer.id),{...worker,phase:'released'});break;
      case 'gone':
        atomicJson(claudeChildFile(home,peer.id),worker);
        await stopClaudeChild(home,worker!);
        await until(()=>workerExited(worker!),'原进程组仍未退出');break;
      case 'wake':
        if(state.result==='native'){
          await assert.rejects(adapter.wake(peer,undefined,undefined,()=>{throw ready;}),error=>error===ready);
          assert.equal(claudeChild(home,peer.id),undefined);
          const proof=nativeOwnership(home,peer.id)!;
          assert.equal(proof.sessionId,peer.sessionId);assert.equal(proof.configHome,f.configHome);
          assert.equal(proof.submission?.stage,'absent');
        }else if(state.result==='hold')await assert.rejects(adapter.wake(peer,undefined,undefined,noLaunch),{code:'claude_mode_pending'});
        else await adapter.wake(peer,undefined,undefined,noLaunch);
        break;
    }
    if(state.result==='reuseWorker'){
      assert.equal(claudeChild(home,peer.id)?.worker?.pid,worker?.worker?.pid);assert.equal(nativeOwnership(home,peer.id),undefined);
    }
  }
});

test('真实 Claude worker 采用原生回读，支持宿主强度并保留实际拒绝',linux,async t=>{
  const f=await managedWorker(t),active=await f.start();
  const changed=await childCall(f.home,active,'profile',{model:'requested-alias',effort:'max'});
  assert.deepEqual(changed,{model:'host-actual-model',effort:'max'});
  assert.deepEqual(JSON.parse(readFileSync(path.join(f.configHome,'profile-request'),'utf8')),{model:'requested-alias',effortLevel:'max',ultracode:false});
  assert.deepEqual(claudeChild(f.home,f.peer.id)?.modelProfile,{model:'host-actual-model',effort:'max'});
  f.next('missing-profile-model');assert.deepEqual(await childCall(f.home,active,'profile.get'),{effort:'max'});
  f.next('missing-profile-model');
  assert.deepEqual(await childCall(f.home,active,'profile',{model:'unverified-alias',effort:'high'}),{effort:'high'});
  assert.deepEqual(claudeChild(f.home,f.peer.id)?.modelProfile,{model:'host-actual-model',effort:'high'});
  await assert.rejects(childCall(f.home,active,'profile',{effort:'host-rejected'}),{code:'claude_control_rejected'});
  await stopClaudeChild(f.home,claudeChild(f.home,f.peer.id)!);
});

test('Claude 原生写入期间不能抢先回读，交接后的旧 worker 不能再改设置',linux,async t=>{
  const f=await managedWorker(t),active=await f.start();
  const file=claudeChildFile(f.home,f.peer.id),request=path.join(f.configHome,'profile-request');
  f.next('hold-profile');
  const pending=childCall(f.home,active,'profile',{model:'first'});
  await until(()=>existsSync(request),'等待原生进程收到设置');
  await assert.rejects(childCall(f.home,active,'profile.get'),{code:'session_busy'});
  const released={...active,phase:'released' as const};
  atomicJson(file,released);
  try{
    f.next('release-profile');
    await assert.rejects(pending,{code:'session_changed',uncertain:true,phase:'enqueue'});
    await assert.rejects(childCall(f.home,active,'profile',{model:'second'}),{code:'session_busy',uncertain:false,phase:'prepare'});
    assert.deepEqual(JSON.parse(readFileSync(request,'utf8')),{model:'first'});
    assert.deepEqual(claudeChild(f.home,f.peer.id),released);
  }finally{
    atomicJson(file,active);
    await stopClaudeChild(f.home,active);
  }
});

test('托管 Claude 仅在 -p 会话应用一次附加参数，命令前缀和成员设置按层合并',linux,async t=>{
  const f=await managedWorker(t,true),trace=path.join(f.configHome,'arguments.jsonl');
  const claudeCommand=[...f.config.claudeCommand,'--settings','{"command":true,"merged":"前缀"}'];
  const claudeArgs=['--add-dir',f.home,'--settings','{"merged":"会话","model":"自定义"}'];
  const claudeEnv={FIXTURE_ARGUMENTS:trace};
  writeConfiguration(f.home,[{key:'hosts.claude.command',value:claudeCommand},{key:'hosts.claude.args',value:claudeArgs},
    {key:'hosts.claude.env',value:claudeEnv}],'setup');
  const active=await ensureClaudeChild(f.home,{...f.config,claudeCommand,claudeArgs,claudeEnv},f.peer,undefined,undefined,undefined,{modelProfile:{model:'成员选择'}});
  try{
    const calls=readFileSync(trace,'utf8').trim().split('\n').map(line=>JSON.parse(line) as string[]);
    const sessions=calls.filter(args=>args.includes('-p'));
    assert.equal(sessions.length,1);assert.ok(calls.length>1);
    for(const args of calls)assert.equal(args.filter(arg=>arg==='--add-dir').length,args.includes('-p')?1:0);
    const args=sessions[0]!;
    assert.equal(args.filter(arg=>arg==='--settings').length,1);
    assert.deepEqual(JSON.parse(args[args.indexOf('--settings')+1]!),{command:true,merged:'会话',model:'成员选择'});
    assert.equal(active.configHomeExplicit,true);assert.equal(active.registration?.endpoint.configHomeExplicit,true);
    assert.equal(active.executable,claudeCommand[1]);
    assert.ok(!JSON.stringify(active).includes(trace));
  }finally{await stopClaudeChild(f.home,active);}
});

test('worker 预约后配置改指同一 Node 的另一脚本，不能探测或启动新入口',linux,async t=>{
  const {home,configHome,config,peer}=await managedWorker(t);
  const other=path.join(configHome,'other.cjs'),trace=path.join(configHome,'other.jsonl');
  writeFileSync(other,nativeSource,'utf8');
  let claimed:string|undefined;
  await assert.rejects(ensureClaudeChild(home,config,peer,(_cause,id,_begin,selection)=>{
    claimed=id;assert.deepEqual(selection,{workerExecutable:config.claudeCommand[1],workerProfile:null});
    writeConfiguration(home,[{key:'hosts.claude.command',value:[process.execPath,other]},
      {key:'hosts.claude.env',value:{FIXTURE_ARGUMENTS:trace}}],'setup');
  }),{code:'claude_child_failed',message:/入口或登录/});
  const failed=claudeChild(home,peer.id)!;
  assert.equal(failed.launchId,claimed);assert.equal(failed.executable,config.claudeCommand[1]);
  assert.equal(failed.hostUnsubmitted,true);assert.equal(existsSync(trace),false);
});

for(const change of ['取消固定命令','原窗口更换模板'])test('worker 预约后'+change+'，确认未提交后以新编号接回原登录的最新模板',linux,async t=>{
  const {home,configHome,peer,config}=await managedWorker(t);
  const original=path.join(configHome,'original.cjs'),trace=path.join(configHome,'arguments.jsonl');
  writeFileSync(original,nativeSource,'utf8');
  const source={sessionId:'原窗口',kind:'captured'} as const;
  const affinity={configHome,configHomeExplicit:true,executable:original,profileId:'原模板',profileSource:source};
  const publish=(id:string)=>atomicJson(launchProfilesFile(home),{version:1,preferred:{},profiles:[{
    id,host:'claude',exe:original,version:'2.1.328',cwd:peer.cwd,configHome,configHomeExplicit:true,env:{},
    sourceSession:source.sessionId,sourcePid:11,sourceGeneration:'代次',capturedAt:Date.now(),dropped:[]}]});
  publish(affinity.profileId);
  const pinned=change==='取消固定命令';
  writeConfiguration(home,[{key:'hosts.claude.command',value:pinned?config.claudeCommand:undefined},
    {key:'hosts.claude.env',value:{FIXTURE_ARGUMENTS:trace}}],'setup');
  let before='';
  await assert.rejects(ensureClaudeChild(home,loadConfig(home),peer,(_cause,_id,_begin,selection)=>{
    assert.equal(selection?.workerExecutable,pinned?config.claudeCommand[1]:original);
    before=readFileSync(trace,'utf8');
    if(pinned)writeConfiguration(home,[{key:'hosts.claude.command'}],'setup');
    publish('新模板');
  },undefined,undefined,affinity),{code:'claude_child_failed',message:/入口或登录/});
  const failed=claudeChild(home,peer.id)!;
  assert.equal(failed.hostUnsubmitted,true);assert.equal(readFileSync(trace,'utf8'),before);
  if(pinned){
    assert.equal(claudeChildRestoreAffinity(failed,{configHome}).executable,failed.executable);
    assert.equal(claudeChildRestoreAffinity(failed,{...affinity,configHomeExplicit:false}).executable,failed.executable);
    assert.equal(claudeChildRestoreAffinity({...failed,hostUnsubmitted:undefined},affinity).executable,failed.executable);
  }
  await until(()=>workerExited(failed),'未提交的 worker 尚未退出');
  const latest=loadConfig(home),adapter=new ClaudeAdapter(latest,home);
  t.after(()=>adapter.close());
  saveClaudeBackground(home,latest,{available:false,checkedAt:Date.now()});
  let claimed:string|undefined;
  await adapter.wake(peer,undefined,undefined,(_cause,id,_begin,selection)=>{
    claimed=id;
    assert.deepEqual(selection,{workerExecutable:original,workerProfile:{id:'新模板',source}});
  },affinity);
  const active=claudeChild(home,peer.id)!;
  try{
    assert.ok(claimed);assert.notEqual(claimed,failed.launchId);assert.equal(active.launchId,claimed);
    assert.equal(active.phase,'active');assert.equal(active.sessionId,peer.sessionId);
    assert.equal(active.configHome,configHome);assert.equal(active.configHomeExplicit,true);
    assert.equal(active.profileId,'新模板');assert.deepEqual(active.profileSource,source);
    const sessions=readFileSync(trace,'utf8').trim().split('\n').map(line=>JSON.parse(line) as string[]).filter(args=>args.includes('-p'));
    assert.equal(sessions.length,1);
    const args=sessions[0]!;
    assert.equal(args[args.indexOf('--resume')+1],peer.sessionId);
  }finally{await stopClaudeChild(home,active);}
});

test('含 Node 选项的命令只变更包装器参数，worker 在版本探测前拒绝且预约不记录参数',linux,async t=>{
  const {home,configHome,config,peer}=await managedWorker(t);
  const trace=path.join(configHome,'arguments.jsonl'),claudeEnv={FIXTURE_ARGUMENTS:trace};
  const prefix=[process.execPath,'--no-warnings',config.claudeCommand[1]!,'--settings'];
  const marker='仅供测试的私有参数',claudeCommand=[...prefix,JSON.stringify({marker})];
  writeConfiguration(home,[{key:'hosts.claude.command',value:claudeCommand},{key:'hosts.claude.env',value:claudeEnv}],'setup');
  let original='';
  await assert.rejects(ensureClaudeChild(home,{...config,claudeCommand,claudeEnv},peer,()=>{
    original=readFileSync(trace,'utf8');assert.match(original,/--version/);
    writeConfiguration(home,[{key:'hosts.claude.command',value:[...prefix,'{}']}],'setup');
  }),{code:'claude_child_failed',message:/入口或登录/});
  assert.equal(readFileSync(trace,'utf8'),original);
  const failed=claudeChild(home,peer.id)!;
  assert.equal(failed.hostUnsubmitted,true);assert.equal(JSON.stringify(failed).includes(marker),false);
});

test('恢复包装器改写原生配置目录时，不认领其中同一会话的登记',linux,async t=>{
  const {home,config,configHome,otherHome,peer}=await managedWorker(t,true,true),adapter=new ClaudeAdapter(config,home);
  t.after(()=>adapter.close());
  const relativeHistory=path.join('projects','fixture',peer.sessionId+'.jsonl');
  mkdirSync(path.join(otherHome,'projects','fixture'),{recursive:true});
  const history=readFileSync(path.join(configHome,relativeHistory),'utf8');
  writeFileSync(path.join(otherHome,relativeHistory),history,'utf8');
  const observation={version:1 as const,id:'原生恢复回执',home,peerId:peer.id,configHome,sessionId:peer.sessionId,
    phase:'failed' as const,failure:NATIVE_RESUME_HANDBACK+'测试交接',handle:'fedcba98',createdAt:Date.now()};
  saveNativeOwnership(observation);
  saveClaudeBackground(home,config,{available:false,checkedAt:Date.now()});
  await assert.rejects(adapter.wake(peer,undefined,undefined,undefined,{configHome}),{code:'original_home_changed'});
  const failed=claudeChild(home,peer.id);
  assert.equal(failed?.phase,'failed');assert.equal(failed.sessionId,peer.sessionId);assert.equal(failed.configHome,configHome);
  assert.equal(failed.registration,undefined);assert.equal(nativeOwnership(home,peer.id),undefined);
  assert.ok(failed.native);
  const rejectedRegistration=JSON.parse(readFileSync(path.join(otherHome,'sessions',failed.native.pid+'.json'),'utf8'));
  assert.equal(rejectedRegistration.sessionId,peer.sessionId);
  await until(async()=>await gone(failed.native)&&await gone(failed.wrapper)&&await gone(failed.worker),'应回收本次启动的 worker、包装器和原生子进程');
  assert.equal(readFileSync(path.join(configHome,relativeHistory),'utf8'),history);
  assert.equal(readFileSync(path.join(otherHome,relativeHistory),'utf8'),history);
});

for(const action of ['create','wake'] as const)test(`已交还的原生回执让位于新 worker，${action} 后可以按 worker 归属释放`,linux,async t=>{
  const f=await managedWorker(t),{home,config,configHome,peer}=f,adapter=new ClaudeAdapter(config,home);
  t.after(()=>adapter.close());
  saveClaudeBackground(home,config,{available:false,checkedAt:Date.now()});
  const observation={version:1 as const,id:'原生恢复回执',home,peerId:peer.id,configHome,sessionId:peer.sessionId,
    phase:'failed' as const,failure:NATIVE_RESUME_HANDBACK+'测试交接',handle:'fedcba98',createdAt:Date.now()};
  saveNativeOwnership(observation);
  t.mock.method(adapter,'list',async()=>assert.fail('未核验的原生句柄不能参与 worker 释放'));
  const refused=Error('成员资格已变化');
  const launch=(beforeLaunch?:()=>void)=>action==='create'?adapter.create(peer,beforeLaunch):adapter.wake(peer,undefined,undefined,beforeLaunch);
  await assert.rejects(launch(()=>{throw refused;}),error=>error===refused);
  assert.deepEqual(nativeOwnership(home,peer.id),observation);
  assert.equal(claudeChild(home,peer.id),undefined);
  await launch();
  const active=claudeChild(home,peer.id);
  assert.equal(active?.phase,'active');assert.equal(active.sessionId,peer.sessionId);
  assert.equal(nativeOwnership(home,peer.id),undefined);
  if(action==='wake')saveNativeOwnership(observation);
  await adapter.release(peer);
  assert.equal(claudeChild(home,peer.id)?.phase,'released');
  assert.equal(await gone(active.native),true);
});

test('切换 worker 时拒绝未交还、创建预约和不属于原会话的回执',linux,async t=>{
  const {home,config,configHome,peer}=await managedWorker(t),adapter=new ClaudeAdapter(config,home);
  t.after(()=>adapter.close());
  saveClaudeBackground(home,config,{available:false,checkedAt:Date.now()});
  const receipt:NativeOwnership={version:1,id:'原生恢复回执',home,peerId:peer.id,configHome,sessionId:peer.sessionId,
    phase:'failed',failure:NATIVE_RESUME_HANDBACK+'测试交接',handle:'fedcba98',createdAt:Date.now()};
  const blocked:NativeOwnership[]=[
    {...receipt,failure:'启动器退出'},
    {...receipt,sessionId:'其他会话'},
    {...receipt,submission:{stage:'prepared',attempt:1,cwd:peer.cwd}},
    {...receipt,submission:{stage:'submitted',attempt:1,reservation:'新建预约',cwd:peer.cwd}},
  ];
  for(const value of blocked){
    saveNativeOwnership(value);
    await assert.rejects(adapter.create(peer),{code:'creation_evidence_missing'});
    assert.deepEqual(nativeOwnership(home,peer.id),value);
  }
  saveNativeOwnership(receipt);
  await assert.rejects(adapter.create({...peer,sessionId:null}),{code:'creation_evidence_missing'});
  saveNativeOwnership({...receipt,phase:'unproven'});
  await assert.rejects(adapter.create(peer),{code:'resume_identity_mismatch'});
  assert.equal(claudeChild(home,peer.id),undefined);
});

test('worker 创建期间出现新的原生启动时保留新记录，未提交子进程',linux,async t=>{
  const {home,config,configHome,peer}=await managedWorker(t),adapter=new ClaudeAdapter(config,home);
  t.after(()=>adapter.close());
  saveClaudeBackground(home,config,{available:false,checkedAt:Date.now()});
  const receipt:NativeOwnership={version:1,id:'原生恢复回执',home,peerId:peer.id,configHome,sessionId:peer.sessionId,
    phase:'failed',failure:NATIVE_RESUME_HANDBACK+'测试交接',handle:'fedcba98',createdAt:Date.now()};
  const successor:NativeOwnership={version:1,id:'后继启动',home,peerId:peer.id,configHome,phase:'intent',createdAt:Date.now()};
  const replace=()=>saveNativeOwnership(successor);
  await assert.rejects(adapter.create(peer,replace),{code:'process_record_changed'});
  assert.deepEqual(nativeOwnership(home,peer.id),successor);assert.equal(claudeChild(home,peer.id),undefined);
  saveNativeOwnership({...receipt,submission:{stage:'submitted',attempt:1,cwd:peer.cwd,submittedAt:Date.now()}});
  await assert.rejects(adapter.create(peer,undefined,'unknown',replace),{code:'process_record_changed'});
  assert.deepEqual(nativeOwnership(home,peer.id),successor);
  const failed=claudeChild(home,peer.id);
  assert.equal(failed?.phase,'failed');assert.equal(failed.worker,undefined);
});

for(const copiedHistory of [false,true])test(`worker 恢复沿用交接目录（${copiedHistory?'另一个目录也有相同会话':'只有原目录有会话'}）`,linux,async t=>{
  const {home,config,configHome,peer}=await managedWorker(t),otherHome=path.join(path.dirname(configHome),'另一个 Claude');
  mkdirSync(path.join(otherHome,'projects','fixture'),{recursive:true});
  const history=path.join(otherHome,'projects','fixture',peer.sessionId+'.jsonl'),copy='另一份会话历史\n';
  if(copiedHistory)writeFileSync(history,copy,'utf8');
  const observation={version:1 as const,id:'原生恢复回执',home,peerId:peer.id,configHome,sessionId:peer.sessionId,
    phase:'failed' as const,failure:NATIVE_RESUME_HANDBACK+'测试交接',handle:'fedcba98',createdAt:Date.now()};
  saveNativeOwnership(observation);
  const adapterConfig:BridgeConfig={...config,claudeHome:otherHome},adapter=new ClaudeAdapter(adapterConfig,home);
  t.after(()=>adapter.close());
  saveClaudeBackground(home,adapterConfig,{available:false,checkedAt:Date.now()});
  const affinity={configHome,executable:process.execPath};
  const wake=()=>adapter.wake(peer,undefined,undefined,undefined,affinity);
  await assert.rejects(wake(),{code:'original_home_changed'});
  assert.deepEqual(nativeOwnership(home,peer.id),observation);
  assert.equal(claudeChild(home,peer.id),undefined);
  if(copiedHistory){

    await assert.rejects(adapter.create(peer),{code:'original_home_changed'});
    assert.deepEqual(nativeOwnership(home,peer.id),observation);
    assert.equal(claudeChild(home,peer.id),undefined);
  }
  assert.equal(existsSync(path.join(otherHome,'sessions')),false);

  const previousHome=process.env.CLAUDE_CONFIG_DIR;
  t.after(()=>{if(previousHome===undefined)delete process.env.CLAUDE_CONFIG_DIR;else process.env.CLAUDE_CONFIG_DIR=previousHome;});
  process.env.CLAUDE_CONFIG_DIR=otherHome;
  adapterConfig.claudeHome=undefined;
  writeConfiguration(home,[{key:'hosts.claude.home'}],'setup');
  saveClaudeBackground(home,adapterConfig,{available:false,checkedAt:Date.now()});
  await wake();
  const active=claudeChild(home,peer.id);
  assert.equal(active?.phase,'active');assert.equal(active.sessionId,peer.sessionId);
  assert.equal(active.configHome,configHome);assert.equal(active.registration?.endpoint.configHome,configHome);
  assert.equal(nativeOwnership(home,peer.id),undefined);
  assert.equal(existsSync(path.join(otherHome,'sessions')),false);
  if(copiedHistory)assert.equal(readFileSync(history,'utf8'),copy);
  await adapter.release(peer);
  assert.equal(await gone(active.native),true);
});

for(const publication of ['empty','partial'] as const)test('原生登记先截断后补完时保留同一启动中的进程，完整后才采用：'+publication,linux,async t=>{
  const f=await managedWorker(t);f.holdRegistration(publication);
  const starting=f.start();let rejected:unknown;void starting.catch(error=>{rejected=error;});
  await until(()=>!!claudeChild(f.home,f.peer.id)?.native,'worker 未观察到原生身份');
  const before=claudeChild(f.home,f.peer.id)!;await delay(300);
  assert.equal(rejected,undefined);assert.equal(await gone(before.native),false);assert.equal(claudeChild(f.home,f.peer.id)?.phase,'starting');
  f.publishRegistration();const active=await starting;
  assert.equal(active.phase,'active');assert.equal(active.worker?.startedAt,before.worker?.startedAt);assert.equal(active.native?.startedAt,before.native?.startedAt);
  assert.equal((await stopClaudeChild(f.home,active)).phase,'released');
});

test('原生登记一直未写完时只等待原十八秒预算，随后明确失败并回收本次启动',linux,async t=>{
  const f=await managedWorker(t);f.holdRegistration();
  const starting=f.start().then(()=>undefined,error=>error as {code?:string});
  await until(()=>!!claudeChild(f.home,f.peer.id)?.native,'worker 未观察到原生身份');
  const before=claudeChild(f.home,f.peer.id)!,began=performance.now(),error=await starting;
  assert.ok(error&&['claude_child_failed','claude_child_pending'].includes(error.code??''));
  assert.ok(performance.now()-began>=15000,'一次半条登记不能直接终止原生进程');
  await until(()=>claudeChild(f.home,f.peer.id)?.phase==='failed','登记超时后未发布明确失败',10000);
  assert.ok(claudeChild(f.home,f.peer.id)?.error?.includes('完整的会话登记'));
  await until(()=>gone(before.native),'超时失败后未回收本次原生进程');
});

test('等待原生登记时仍能接管停止，迟到读取不能覆盖 handoff 或拖住 worker',linux,async t=>{
  const f=await managedWorker(t);f.holdRegistration('empty');
  const starting=f.start().then(()=>undefined,error=>error as {code?:string});
  await until(()=>!!claudeChild(f.home,f.peer.id)?.native,'worker 未观察到原生身份');
  const before=claudeChild(f.home,f.peer.id)!,handoff='startup-handoff';
  assert.equal((await stopClaudeChild(f.home,before,handoff)).phase,'handoff');
  assert.equal(await gone(before.worker),true);assert.equal(await gone(before.native),true);
  const result=await starting;assert.equal(result?.code,'claude_child_pending');
  const after=claudeChild(f.home,f.peer.id)!;assert.equal(after.phase,'handoff');assert.equal(after.handoffId,handoff);
});

test('原生关闭输入管道后控制写入只让本次请求失败，worker 继续服务并能停止原生进程',linux,async t=>{
  const f=await managedWorker(t),record=await f.start();
  assert.equal(record.phase,'active');
  f.next('close-stdin');await f.call('interrupt',record);
  await until(()=>{try{lstatSync(`/proc/${record.native!.pid}/fd/0`);return false;}catch{return true;}},'原生替身未关闭输入管道');

  await assert.rejects(f.call('interrupt',record));
  const status=await f.call('status',record);
  assert.equal(status.phase,'active');assert.equal(await gone(record.native),false);
  const stopped=await stopClaudeChild(f.home,status);
  assert.equal(stopped.phase,'released');assert.equal(await gone(record.native),true);assert.equal(await gone(record.worker),true);
});

test('精确退役请求由真实 worker 核验启动与进程代次，再确认原生子进程完整退出',linux,async t=>{
  const f=await managedWorker(t),record=await f.start(),adapter=new ClaudeAdapter(f.config,f.home);
  t.after(()=>adapter.close());
  const generation:ClaudeReleaseGeneration={kind:'child',peerId:f.peer.id,sessionId:record.sessionId,configHome:record.configHome!,
    address:record.address,launchId:record.launchId!,bootId:record.bootId,worker:record.worker!,native:record.native!,wrapper:record.wrapper};
  for(const expected of [{...generation,launchId:'obsolete-launch'},{...generation,native:{...generation.native,startedAt:'obsolete-generation'}}]){
    await assert.rejects(childCall(f.home,record,'stop',{expected}),{code:'process_record_changed'});
    assert.equal((await f.call('status',record)).phase,'active');
    assert.equal(await gone(record.native),false);
  }
  let settled=0;
  await adapter.release(f.peer,undefined,{generation,guard:()=>{},settled:()=>{settled++;}});
  assert.equal(settled,1);assert.equal(claudeChild(f.home,f.peer.id)?.phase,'released');
  assert.equal(await gone(record.native),true);assert.equal(await gone(record.worker),true);
});

test('超过上限的原生输出行只丢弃该行，同一分块里紧随的控制回执和后续流照常处理',linux,async t=>{
  const f=await managedWorker(t),record=await f.start();
  const emit=async(length:number)=>{f.next('line:'+length);await f.call('interrupt',record);return f.call('status',record);};

  for(const length of [LINE_LIMIT-16,LINE_LIMIT])assert.equal((await emit(length)).health?.turnId,'line-'+length);
  for(const [index,length] of [LINE_LIMIT+1,3*LINE_LIMIT].entries()){
    const status=await emit(length);
    assert.equal(status.health?.turnId,'line-'+LINE_LIMIT,'超限行不能被部分解析');
    assert.equal(status.outputDropped?.count,index+1);assert.equal(status.error,undefined,'丢弃记录不能变成常驻错误');
  }
  await f.call('interrupt',record);
  assert.equal((await stopClaudeChild(f.home,await f.call('status',record))).phase,'released');
});

test('原生进程先退出时由巡检独占回收，拒绝并发接管并保留失败退出码',linux,async t=>{
  const spawn=childProcess.spawn;let workerExit:ReturnType<typeof once>|undefined;
  t.mock.method(childProcess,'spawn',(...args:any[])=>{
    const child=Reflect.apply(spawn,childProcess,args) as ReturnType<typeof spawn>;
    if(Array.isArray(args[1])&&args[1].includes('claude-worker'))workerExit=once(child,'close');
    return child;
  });syncBuiltinESMExports();
  t.after(()=>{t.mock.restoreAll();syncBuiltinESMExports();});
  const f=await managedWorker(t,true),record=await f.start();
  assert.ok(record.wrapper&&record.native&&record.wrapper.pid!==record.native.pid&&workerExit);
  f.next('line:1000');await f.call('interrupt',record);
  const {health}=await f.call('status',record);assert.ok(health);
  process.kill(record.native!.pid,'SIGKILL');
  const signals=path.join(f.configHome,'wrapper-sigterm');
  await until(()=>{try{return readFileSync(signals,'utf8')==='1';}catch{return false;}},'巡检未开始回收原生包装器');
  await assert.rejects(childCall(f.home,record,'stop',{handoffId:'concurrent-stop',idle:{native:record.native,lastEventAt:health.lastEventAt}}),{code:'claude_child_stopping'});
  await until(()=>gone(record.worker),'worker 未在原生退出后结束',20000);
  assert.deepEqual(await workerExit,[1,null]);
  assert.equal(readFileSync(signals,'utf8'),'1');
  assert.equal(claudeChild(f.home,f.peer.id)?.phase,'failed');
});
