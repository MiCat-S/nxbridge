import test,{type TestContext} from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {cpSync,existsSync,mkdirSync,readFileSync,readdirSync,renameSync,rmSync,symlinkSync,writeFileSync} from 'node:fs';
import path from 'node:path';
import {DEFAULT_CONFIG} from '../config/defaults.js';
import {BridgeError} from '../shared/errors.js';
import {diagnoseGeminiHost} from '../app/commands/doctor.js';
import {buildDoctorVerdict} from '../app/commands/doctor-verdict.js';
import {agySyncView,projectStatus} from '../broker/health/status-projection.js';
import {agyDirectoryBusy,configuredAgyDirectory,installAgyPlugin,uninstallAgyPlugin,type AgyPluginControl} from '../install/agy-plugin.js';
import {AgyPluginSync} from '../install/agy-plugin-sync.js';
import {deferAgyPlugin,type AgySyncState} from '../install/agy-plugin-ticket.js';
import {agyPluginInstallCommand,observeAgyListing,preparePrivateAgyPlugin,privateAgyPlugin,stageAgyPlugin} from '../install/agy-plugin-files.js';
import {managedMarker} from '../install/installation.js';
import {assertAgyPluginEnabled} from '../hosts/agy/plugin.js';
import {modelRoomError} from '../integration/mcp/room-error.js';
import {agyPluginText} from '../shared/agy-plugin-text.js';
import {fileHashes} from '../install/runtime-install.js';
import {withSetupRecoveryLock} from '../install/setup-journal.js';
import {atomicJson,readJson} from '../shared/files.js';
import {PACKAGE_ROOT} from '../shared/package-location.js';
import {modelTraces} from './support/model-traces.js';
import {temporary} from './support/temporary.js';


function publication(home:string,index:number){
  const draft=path.join(home,'runtime','draft'),source=path.join(draft,'plugins','agy');
  cpSync(path.join(PACKAGE_ROOT,'publish','plugins','agy'),source,{recursive:true});
  writeFileSync(path.join(source,'bridge.cjs'),'// 隔离入口 '+index);
  for(const filename of ['nxbridge.mjs','question-control.mjs','plugins/claude/bridge.cjs','plugins/codex/bridge.cjs','nxbridge-collaboration.md']){
    const file=path.join(draft,filename);
    mkdirSync(path.dirname(file),{recursive:true});
    writeFileSync(file,'');
  }
  const files=fileHashes(draft),dependencies={},version='1.0.0';
  const buildId=version+'-'+createHash('sha256').update(JSON.stringify({files,dependencies})).digest('hex').slice(0,12);
  const directory=path.join(home,'runtime',buildId),entry=path.join(directory,'nxbridge.mjs'),owner=managedMarker(home);
  renameSync(draft,directory);
  atomicJson(path.join(directory,'publish.json'),{files,dependencies,version,buildId,owner:'nxbridge-publish-v1'});
  atomicJson(path.join(directory,'.nxbridge-runtime.json'),{owner});
  return {buildId,entry,owner,directory};
}

function fixture(t:TestContext,fresh=false){
  t.mock.timers.enable({apis:['Date'],now:0});
  const sandbox=temporary(t),home=path.join(sandbox,'bridge');
  const config={...DEFAULT_CONFIG,agyEnv:{HOME:sandbox,USERPROFILE:sandbox},enabledHosts:{agy:true}};
  const directory=configuredAgyDirectory(config),file=path.join(home,'setup-state.json'),pointer=path.join(home,'bin','runtime.json');
  const state=()=>readJson<AgySyncState>(file);
  const runtime=publication(home,1);
  mkdirSync(path.dirname(pointer),{recursive:true});
  atomicJson(pointer,runtime);
  mkdirSync(directory,{recursive:true});
  if(!fresh){
    stageAgyPlugin(directory,home,runtime.directory);
    writeFileSync(path.join(directory,'bridge.cjs'),'// 旧入口');
  }
  atomicJson(file,fresh?{}:{agyInstalled:true,agyPluginVerified:true,agyDirectory:directory});
  const actual={listed:!fresh,enabled:true,cli:true,busy:false,moved:false,lost:false,reject:false,writes:0,checks:0,removals:0};
  const defer=(build=runtime)=>{
    const next=state();
    deferAgyPlugin(next,directory,build.buildId,actual.listed);
    atomicJson(file,next);
    atomicJson(pointer,build);
  };
  const control:AgyPluginControl={directory,version:'隔离',busy:async()=>actual.busy,run:async(args,guard)=>{
    guard?.();
    switch(args[0]){
      case 'list':
        actual.checks++;
        return JSON.stringify(actual.listed?[{name:'nxbridge',enabled:actual.enabled,path:directory}]:[]);
      case 'validate':assert.ok(existsSync(path.join(args.at(-1)!,'plugin.json')));break;
      case 'install':
        if(actual.moved)throw Object.assign(Error('移动受阻'),{code:1,stderr:'moving the installed plugin: device or resource busy'});
        assert.ok(!actual.busy&&actual.cli);
        assert.equal(state().agySync?.attempted,true);
        if(actual.reject)throw Object.assign(Error('未写入'),{code:1});
        cpSync(args[1]!,directory,{recursive:true});
        actual.writes++;actual.listed=true;
        if(actual.lost)throw Object.assign(Error('未收到确认'),{code:'ETIMEDOUT'});
        break;
      case 'disable':actual.enabled=false;break;
      case 'uninstall':rmSync(directory,{recursive:true});actual.listed=false;break;
      default:assert.fail('未预期的命令 '+args[0]);
    }
    return '';
  }};
  const inspect=async()=>agyDirectoryBusy(home,directory,async()=>actual.busy);
  const native=async()=>actual.cli?control:undefined;
  const start=()=>new AgyPluginSync(home,runtime.buildId,config,native,inspect);
  const diagnose=()=>diagnoseGeminiHost(config,home,home,[],async()=>({state:'available',version:'隔离',executable:'模拟'}),
    async(_exe,args)=>({stdout:args[0]==='plugin'?await control.run(['list','--json']):'',stderr:''}));
  return {home,file,pointer,config,directory,state,runtime,actual,control,defer,start,native,inspect,diagnose};
}

type View={build:number;directory:string;enabled:boolean;managed:boolean;removals:number;since:number;stage:string;userStep:string;visible:boolean;writes:number};
const member={member_id:'gemini',name:'Gemini',address:'gemini',host:'agy',state:'ready',enabled:true} as const;

function barrier(){
  let resolve!:()=>void;
  const promise=new Promise<void>(done=>{resolve=done;});
  return {promise,resolve};
}


for(const [name,frames] of modelTraces<View>('agyPluginSync'))test('agyPluginSync 生产回放 '+name,async t=>{
  const f=fixture(t,frames[0]!.event==='fresh');
  const {home,config,directory,state,runtime,actual,control}=f;
  let stage='',viewer='room',hasAgy=true,matching=true,build=runtime,afterPreflight=false,verified=false;
  let arrived=barrier(),released=barrier(),run:Promise<void>|undefined;
  const gate=async(label:string)=>{
    stage=label;arrived.resolve();
    await released.promise;
  };
  const resume=async()=>{
    const ready=arrived=barrier();
    const old=released;
    released=barrier();old.resolve();
    await ready.promise;
  };
  const invoke=control.run;
  control.run=async(args,guard)=>{
    if(args[0]==='validate'){await gate('preflight');afterPreflight=true;}
    if(args[0]==='list'&&afterPreflight){
      if(verified)await gate('verify');
      verified=true;
    }
    return invoke(args,guard);
  };
  control.busy=async()=>{
    await gate(state().agySync?.attempted?'marked':'install');
    verified=false;
    return actual.busy;
  };
  const start=()=>new AgyPluginSync(home,build.buildId,config,async()=>{
    const pending=state().agySync;
    if(!(pending?.attempted&&!pending.installed)&&!(pending&&(pending.failures??0)>=3))await gate('lock');
    return f.native();
  },async()=>{await gate('inspect');return f.inspect();});
  let sync=start();
  const poll=async()=>{
    afterPreflight=verified=false;
    const ready=arrived=barrier();
    run=sync.poll().catch(error=>{
      if(!actual.lost)throw error;
      assert.equal(error.code,'ETIMEDOUT');
    }).finally(()=>{stage='';arrived.resolve();});
    await ready.promise;
    if(!stage)await run;
  };
  const directoryState=()=>{
    if(!existsSync(directory))return 'absent';
    if(!readdirSync(directory).length)return 'empty';
    if(existsSync(path.join(directory,'foreign')))return 'foreign';
    const payload=readFileSync(path.join(directory,'bridge.cjs'),'utf8');
    return payload===readFileSync(path.join(build.directory,'plugins','agy','bridge.cjs'),'utf8')?'current':'owned';
  };
  const uninstall=async()=>{
    afterPreflight=false;
    const opts={directory,configured:matching?directory:path.join(home,'other'),busy:async()=>actual.busy};
    const exists=existsSync(directory);
    try{
      const target=await f.native();
      await uninstallAgyPlugin(target&&{...target,busy:opts.busy},home,opts);
      if(exists)actual.removals++;
      atomicJson(f.file,{agyInstalled:false});
      sync=start();
    }catch(error){
      assert.ok(['agy_plugin_conflict','agy_plugin_unverified','launch_home_changed'].includes((error as {code:string}).code));
    }
  };
  for(const [index,{event,state:expected}] of frames.entries()){
    switch(event){
      case 'fresh':case 'win32':case 'drvfs':break;
      case 'defer':f.defer();break;
      case 'newBuild':build=publication(home,2);f.defer(build);break;
      case 'newBroker':case 'handoff':case 'restart':
        if(stage){

          const snapshot=state();
          atomicJson(f.file,{...snapshot,agySync:{...snapshot.agySync,id:'失效'}});
          await resume();await run;
          atomicJson(f.file,snapshot);
        }
        sync=start();break;
      case 'pulse':await resume();if(!stage)await run;break;
      case 'poll':await poll();break;
      case 'moveBusy':actual.moved=true;await resume();await run;break;
      case 'cleanFailure':actual.reject=true;await resume();await run;actual.reject=false;break;
      case 'lostAck':actual.lost=true;await resume();await run;break;
      case 'uninstall':await uninstall();break;
      case 'userUninstall':case 'userEmpty':
        actual.listed=false;rmSync(directory,{recursive:true});
        if(event==='userEmpty')mkdirSync(directory);
        break;
      case 'listedAgain':actual.listed=true;stageAgyPlugin(directory,home,runtime.directory);break;
      case 'disablePlugin':actual.enabled=false;break;
      case 'setup':case 'finishSetup':atomicJson(f.file,{...state(),pendingSetup:event==='setup'?{}:undefined});break;
      case 'foreign':writeFileSync(path.join(directory,'foreign'),'保留');break;
      case 'cliGone':actual.cli=false;break;
      case 'wrongEnv':case 'correctEnv':matching=event==='correctEnv';break;
      case 'childSharing':case 'rootSharing':actual.busy=true;break;
      case 'free':actual.busy=actual.moved=false;break;
      case 'due':if(!sync.due())t.mock.timers.tick(15_000);break;
      case 'before':case 'ms':case 'quiet':t.mock.timers.tick(event==='before'?299999:event==='ms'?1:300000);break;
      case 'global':case 'unpaired':viewer=event;break;
      case 'withoutAgy':case 'withAgy':hasAgy=event==='withAgy';break;
      default:assert.fail(event);
    }
    const saved=state(),pending=saved.agySync,room=viewer==='room'?{id:'room',paused:false}:undefined;
    if(['userUninstall','listedAgain','lostAck','disablePlugin'].includes(event))
      observeAgyListing(home,directory,actual.listed?{path:directory,enabled:actual.enabled}:undefined);
    const projection={room,members:hasAgy?[member]:[],agySync:sync.status};
    const viewProjection=agySyncView(projection,Date.now()),projected=projectStatus(projection);
    const view:View={
      build:!pending?0:pending.buildId===runtime.buildId?1:2,directory:directoryState(),enabled:actual.enabled,
      managed:!!saved.agyInstalled,removals:actual.removals,since:pending?.since??-1,stage,writes:actual.writes,
      userStep:projected.problems.some(p=>p.code==='agy_plugin_sync_check')?'checkPlugin':
        projected.problems.some(p=>p.code==='agy_plugin_sync_manual')?'manual':'',
      visible:viewProjection?.visible??false,
    };
    assert.deepEqual(view,expected,name+' #'+index+' '+event);
  }
  await run;
});

test('无待办与安装锁只读，临时占用、宿主停用和运行时切换均能恢复',async t=>{
  const {home,actual,pointer,runtime,config,defer,start,state}=fixture(t);
  const sync=start();
  await sync.poll();
  assert.equal(actual.checks,0);
  defer();
  t.mock.timers.tick(15_000);
  await withSetupRecoveryLock(home,()=>sync.poll());
  assert.equal(actual.checks,0);
  config.enabledHosts.agy=false;
  t.mock.timers.tick(15_000);
  await sync.poll();
  assert.equal(sync.since,undefined);
  config.enabledHosts.agy=true;
  atomicJson(pointer,{});
  t.mock.timers.tick(15_000);
  await sync.poll();
  assert.equal(actual.checks,0);
  atomicJson(pointer,runtime);
  t.mock.timers.tick(15_000);
  await Promise.all([sync.poll(),sync.poll()]);
  assert.equal(actual.writes,1);
  assert.equal(state().agySync,undefined);
});

test('子目录联接和额外文件阻止探测、移除与覆盖，同名外部文件保持原样',async t=>{
  const {directory,home,runtime,control}=fixture(t);
  const owned=path.join(directory,'skills'),external=path.join(home,'external');
  renameSync(owned,external);
  symlinkSync(external,owned,process.platform==='win32'?'junction':'dir');
  let calls=0;
  await assert.rejects(agyDirectoryBusy(home,directory,async()=>{calls++;return false;}),{code:'agy_plugin_conflict'});
  await assert.rejects(installAgyPlugin(control,home,runtime.directory),{code:'agy_plugin_conflict'});
  await assert.rejects(uninstallAgyPlugin(control,home),{code:'agy_plugin_conflict'});
  assert.equal(calls,0);
  assert.ok(existsSync(path.join(external,'partner','SKILL.md')));
});

test('已安装后用户留下空目录，连续安装与换构建均不自动装回，重新列出后即时解除旧提示',async t=>{
  const {home,directory,file,state,start,defer,runtime,actual,config,native,inspect:probe,diagnose:inspect}=fixture(t);
  preparePrivateAgyPlugin(home,runtime.directory);
  actual.listed=false;
  rmSync(directory,{recursive:true});mkdirSync(directory);
  defer();
  const sync=start();
  await sync.poll();
  assert.equal(state().agySync,undefined);
  assert.equal(state().agyPluginStatus,'removed');
  const diagnostic=await inspect();
  assert.equal(diagnostic.pluginIssue,'removed');
  assert.equal(diagnostic.pluginInstall,agyPluginInstallCommand(home));
  const view=()=>projectStatus({members:[member],agySync:sync.status});
  assert.match(view().status_bar.info!,/agy plugin install/);
  const stale=view().problems;
  const next=publication(home,2);
  preparePrivateAgyPlugin(home,next.directory);
  assert.equal(readFileSync(path.join(privateAgyPlugin(home),'bridge.cjs'),'utf8'),'// 隔离入口 2');
  defer(next);
  const successor=new AgyPluginSync(home,next.buildId,config,native,probe);
  await successor.poll();
  assert.equal(actual.writes,0);
  const before=readFileSync(file);
  cpSync(privateAgyPlugin(home),directory,{recursive:true});
  actual.listed=true;
  const geminiHost=await inspect();
  assert.equal(geminiHost.pluginIssue,undefined);
  const verdict=buildDoctorVerdict({geminiHost,bridge:{problems:stale}});
  assert.equal(verdict.issues.some(issue=>issue.zh.includes('卸载了')),false);
  assert.equal(view().status_bar.info,undefined);
  actual.enabled=false;
  assert.equal((await inspect()).plugin,'disabled');
  assert.match(view().status_bar.info!,/agy plugin enable nxbridge/);
  assert.deepEqual(readFileSync(file),before);
  actual.enabled=true;
  defer(next);
  await new AgyPluginSync(home,next.buildId,config,native,probe).poll();
  assert.equal(state().agyPluginStatus,undefined);
  assert.equal(actual.writes,0);
});

test('原生返回结果未明时等待用户，重新延期与换代后保留起点与写前标记',async t=>{
  const {home,directory,actual,runtime,config,native,inspect,start,defer,state}=fixture(t,true);
  preparePrivateAgyPlugin(home,runtime.directory);
  defer();
  actual.lost=true;
  await assert.rejects(start().poll(),{code:'ETIMEDOUT'});
  assert.equal(state().agySync?.attempted,true);
  actual.listed=false;rmSync(directory,{recursive:true});
  const next=publication(home,2);
  t.mock.timers.tick(999_999);
  defer(next);
  const sync=new AgyPluginSync(home,next.buildId,config,native,inspect);
  await sync.poll();
  assert.equal(state().agySync?.since,0);
  assert.equal(state().agySync?.attempted,true);
  assert.equal(sync.status?.userStep,'checkPlugin');
  assert.equal(actual.writes,1);
  assert.match(projectStatus({members:[member],agySync:sync.status}).status_bar.user!,/agy plugin install/);
});

test('同一构建同一时间的后继待办不能被旧调用撤销，标记后临时关停只撤回原标记',async t=>{
  const {actual,control,state,file,start,defer,config}=fixture(t,true);
  let successor='';
  control.busy=async()=>{
    if(!state().agySync?.attempted)return false;
    defer();successor=state().agySync!.id!;return true;
  };
  defer();
  const id=state().agySync!.id;
  await start().poll();
  assert.notEqual(id,successor);
  assert.equal(state().agySync?.id,successor);
  assert.equal(state().agySync?.attempted,true);
  assert.equal(actual.writes,0);

  const next=state();
  delete next.agySync!.attempted;
  atomicJson(file,next);
  control.busy=async()=>{if(state().agySync?.attempted)config.enabledHosts.agy=false;return false;};
  await start().poll();
  assert.equal(state().agySync?.attempted,undefined);
  assert.equal(actual.writes,0);
});

test('Windows 已确认的子资源参与一次只读探测，探测失败与 DrvFs 改名拒绝安全延期',async t=>{
  const {home,directory,runtime,control,actual}=fixture(t);
  let resources:readonly string[]=[];
  assert.equal(await agyDirectoryBusy(home,directory,async files=>{resources=files;return true;}),true);
  assert.ok(resources.includes(path.join(directory,'skills','partner','references','cli-ops.md')));
  assert.ok(resources.includes(path.join(directory,'runtime.json')));
  await assert.rejects(agyDirectoryBusy(home,directory,async()=>{throw Error('未知错误');}),{code:'agy_plugin_probe_failed'});
  const invoke=control.run;
  for(const code of ['EBUSY','EACCES','EPERM']){
    control.run=async args=>{
      if(args[0]==='install')throw Object.assign(Error(code),{code,syscall:'rename'});
      return invoke(args);
    };
    const result=await installAgyPlugin(control,home,runtime.directory);
    assert.ok(result.mode==='deferred'&&result.reason===(code==='EBUSY'?'busy':'denied'));
  }
  assert.equal(actual.writes,0);
});

test('首次安装明确未启动才重试，正常退出却没有文件仍须核对，不能误记为用户卸载',async t=>{
  const {defer,control,state,start}=fixture(t,true);
  let calls=0;
  const previous=control.run;
  control.run=async(args,guard)=>{
    if(args[0]!=='install')return previous(args,guard);
    guard?.();
    if(++calls===1)throw Object.assign(Error('启动失败'),{syscall:'spawn mock',code:'ENOENT'});
    return '';
  };
  defer();
  await start().poll();
  assert.equal(state().agySync?.attempted,undefined);
  await start().poll();
  assert.equal(state().agySync?.attempted,true);
  const resumed=start();
  await resumed.poll();
  assert.equal(calls,2);
  assert.equal(resumed.status?.userStep,'checkPlugin');
  assert.equal(state().agyPluginStatus,undefined);
});

test('执行前最后一次复核能挡住新目录、宿主变化和用户移除',async t=>{
  const {control,directory,home,config,defer,state,start,actual}=fixture(t);
  await assert.rejects(uninstallAgyPlugin(control,home,{directory,configured:home}),{code:'launch_home_changed'});
  const previous=control.run;
  control.run=async(args,guard)=>{
    if(args[0]==='install')config.enabledHosts.agy=false;
    return previous(args,guard);
  };
  defer();
  await start().poll();
  assert.equal(actual.writes,0);
  assert.equal(state().agySync?.attempted,undefined);
  config.enabledHosts.agy=true;
  control.run=previous;
  control.busy=async()=>{actual.listed=false;rmSync(directory,{recursive:true});return false;};
  await start().poll();
  assert.equal(actual.writes,0);
  assert.equal(state().agyPluginStatus,'removed');
});

test('历史安装写前中断且没有清单证据，仅提醒核对，跨重启和再次延期仍不自动安装',async t=>{
  const {home,directory,file,state,start,defer,runtime,actual,diagnose}=fixture(t,true);
  preparePrivateAgyPlugin(home,runtime.directory);
  atomicJson(file,{agyInstalled:true,agyDirectory:directory});
  const sync=start(),before=readFileSync(file);
  await Promise.all([sync.inspectStatus(),sync.inspectStatus()]);
  assert.equal(actual.checks,1);
  assert.equal(sync.status?.userStep,'checkPlugin');
  const diagnostic=await diagnose();
  assert.equal(diagnostic.pluginIssue,'checkPlugin');
  assert.match(projectStatus({members:[member],agySync:sync.status}).status_bar.user!,/没能确认装上.*agy plugin install/);
  assert.deepEqual(readFileSync(file),before);
  assert.equal(existsSync(path.join(home,'setup-recovery.db')),false);
  for(let attempt=0;attempt<2;attempt++){
    defer();await start().poll();
    assert.equal(state().agySync?.attempted,true);
    assert.equal(state().agyPluginStatus,undefined);
    assert.equal(actual.writes,0);
  }
  cpSync(privateAgyPlugin(home),directory,{recursive:true});actual.listed=true;
  await start().poll();
  assert.equal(state().agyPluginVerified,true);
  assert.equal(state().agySync,undefined);
  assert.equal(actual.writes,0);
});

test('升级时只有旧登记且插件缺失，每四分钟只读清单，重新列出后才允许更新旧版',async t=>{
  const {home,directory,file,state,config,native,control,actual,defer,runtime}=fixture(t,true);
  atomicJson(file,{agyInstalled:true,agyDirectory:directory});
  defer();
  let probes=0,validations=0;
  const run=control.run;
  control.run=async(args,guard)=>{
    if(args[0]==='validate')validations++;
    return run(args,guard);
  };
  const sync=new AgyPluginSync(home,runtime.buildId,config,native,async()=>{probes++;return false;});
  const before=readFileSync(file);
  for(let i=0;i<32;i++){
    await sync.poll();
    assert.equal(actual.checks,1+Math.floor(i/16));
    t.mock.timers.tick(15000);
  }
  assert.deepEqual(readFileSync(file),before);
  assert.equal(sync.status?.userStep,'checkPlugin');
  actual.listed=true;
  stageAgyPlugin(directory,home,runtime.directory);
  writeFileSync(path.join(directory,'bridge.cjs'),'// 旧版');
  await sync.poll();
  assert.equal(state().agyPluginVerified,true);
  assert.equal(state().agySync?.attempted,undefined);
  assert.deepEqual({probes,validations,writes:actual.writes},{probes:0,validations:0,writes:0});
  t.mock.timers.tick(15000);await sync.poll();
  assert.equal(actual.writes,1);assert.equal(state().agySync,undefined);
});

test('仅首次预检确认的未列出自有残留可修复，命令失败后重启继续，安装后用户移除则不重装',async t=>{
  const {home,file,directory,runtime,state,start,actual}=fixture(t,true);
  stageAgyPlugin(directory,home,runtime.directory);
  rmSync(path.join(directory,'plugin.json'));
  const schedule=()=>{
    const saved=state();
    deferAgyPlugin(saved,directory,runtime.buildId,false,true);
    atomicJson(file,saved);
  };
  schedule();
  assert.equal(state().agySync?.repair,true);
  actual.reject=true;
  await start().poll();
  assert.equal(state().agySync?.failures,1);
  actual.reject=false;
  await start().poll();
  assert.equal(actual.writes,1);assert.equal(state().agySync,undefined);
  actual.listed=false;
  rmSync(path.join(directory,'plugin.json'));
  schedule();await start().poll();
  assert.equal(actual.writes,1);assert.equal(state().agyPluginStatus,'removed');
});

test('外层可移动性探测异常累计三次，保留权限和换代边界，状态与诊断均不误报窗口占用',async t=>{
  const {home,directory,state,config,actual,defer,runtime,native,diagnose}=fixture(t);
  preparePrivateAgyPlugin(home,runtime.directory);defer();
  let probes=0;
  const start=()=>new AgyPluginSync(home,runtime.buildId,config,native,()=>
    agyDirectoryBusy(home,directory,async()=>{
      if(!probes++)defer();
      throw new BridgeError('agy_plugin_unverified','原生私密内容');
    }));
  await start().poll();
  assert.equal(state().agySync?.failures,undefined);
  t.mock.timers.tick(300000);
  for(let i=1;i<=3;i++){
    const sync=start();await sync.poll();
    assert.equal(state().agySync?.failures,i);
    const {problems,status_bar}=projectStatus({members:[member],agySync:sync.status});
    if(i<3)assert.match(status_bar.info!,/这次没装上.*自动再试/);
    else{
      assert.match(status_bar.user!,/无法核实能否移动插件目录.*agy plugin install/);
      const report=buildDoctorVerdict({geminiHost:await diagnose(),bridge:{problems}});
      assert.equal(report.issues.filter(issue=>issue.zh.includes('无法核实能否移动插件目录')).length,1);
    }
    assert.doesNotMatch(JSON.stringify(status_bar),/原生私密内容|窗口占用|关掉/);
  }
  await start().poll();
  assert.equal(probes,4);assert.equal(actual.writes,0);
});

test('已有清单证据的更新中断时用户卸载，留在旧目录的文件不能触发自动重装',async t=>{
  const {directory,state,start,actual,defer}=fixture(t);
  defer();actual.lost=true;
  await assert.rejects(start().poll(),{code:'ETIMEDOUT'});
  assert.equal(state().agySync?.installed,true);
  const asset=path.join(directory,'bridge.cjs'),before=readFileSync(asset);
  actual.listed=false;
  const sync=start();await sync.poll();
  assert.equal(state().agySync,undefined);
  assert.equal(state().agyPluginStatus,'removed');
  assert.equal(sync.status?.userStep,undefined);
  assert.equal(actual.writes,1);assert.deepEqual(readFileSync(asset),before);
});

test('停用后从清单消失按卸载处理，诊断只读，巡检低频结清已重新安装的本安装副本',async t=>{
  const {home,directory,file,state,start,actual,diagnose}=fixture(t);
  atomicJson(file,{...state(),agyPluginStatus:'disabled'});
  const sync=start(),before=readFileSync(file),asset=path.join(directory,'bridge.cjs'),bytes=readFileSync(asset);
  actual.listed=false;
  await sync.inspectStatus();
  assert.equal(sync.status?.plugin,'removed');
  assert.equal((await diagnose()).pluginIssue,'removed');
  assert.deepEqual(readFileSync(file),before);
  await sync.poll();
  assert.equal(state().agyPluginStatus,'removed');
  const polls=actual.checks;
  actual.listed=true;
  for(let i=0;i<12;i++){t.mock.timers.tick(15000);await sync.poll();void sync.status;}
  assert.equal(actual.checks,polls);
  await sync.inspectStatus();
  assert.equal(sync.status?.plugin,undefined);
  assert.equal(state().agyPluginStatus,'removed');
  t.mock.timers.tick(60000);await sync.poll();
  assert.equal(state().agyPluginStatus,undefined);
  assert.equal(actual.writes,0);assert.deepEqual(readFileSync(asset),bytes);
  assert.equal(existsSync(path.join(home,'agy-plugin')),false);
});

test('外部文件、陈旧清单或更换安装计划不能清除持久停用记录或建议覆盖',async t=>{
  const {file,state,start,directory,control,home,runtime}=fixture(t);
  atomicJson(file,{...state(),agyPluginStatus:'disabled'});
  preparePrivateAgyPlugin(home,runtime.directory);
  const sync=start(),extra=path.join(directory,'extra');
  writeFileSync(extra,'保留');
  await sync.poll();
  assert.equal(sync.status?.plugin,'disabled');assert.equal(sync.status?.repair,undefined);
  assert.equal(state().agyPluginStatus,'disabled');
  rmSync(extra);
  const arrived=barrier(),release=barrier(),run=control.run;
  control.run=async args=>{arrived.resolve();await release.promise;return run(args);};
  t.mock.timers.tick(240000);
  const checking=sync.poll();
  await arrived.promise;
  atomicJson(file,{...state(),pendingSetup:{buildId:'后继安装'}});
  release.resolve();await checking;
  assert.equal(state().agyPluginStatus,'disabled');assert.equal(sync.status?.plugin,'disabled');
});

test('首次未安装不产生插件提示，只有前台操作缺件才给经核验的安装命令',async t=>{
  const {home,config,start,runtime,diagnose}=fixture(t,true);
  preparePrivateAgyPlugin(home,runtime.directory);
  const sync=start(),geminiHost=await diagnose();
  assert.equal(geminiHost.plugin,'absent');
  assert.equal(geminiHost.pluginIssue,undefined);assert.equal(sync.status?.plugin,undefined);
  assert.equal(buildDoctorVerdict({geminiHost}).issues.some(issue=>issue.code==='agy_plugin_missing'),false);
  const open=(required:boolean)=>assertAgyPluginEnabled({expectedNativeImage:'模拟',customLaunch:false},home,home,
    required,config.agyEnv,5000,async()=>({stdout:'[]',stderr:''}));
  await open(false);
  await assert.rejects(open(true),error=>{
    const view=modelRoomError(error);
    assert.equal(view.code,'agy_plugin_missing');
    assert.match(view.user_text!,/前台窗口和后台转前台.*agy plugin install/);
    assert.ok(view.message.includes(agyPluginInstallCommand(home)!));return true;
  });
  writeFileSync(path.join(privateAgyPlugin(home),'extra'),'保留');
  await assert.rejects(open(true),error=>{
    assert.doesNotMatch(JSON.stringify(modelRoomError(error)),/agy plugin install/);
    return true;
  });
});

test('已列出的自有插件缺件时查询只读，巡检重新核实后补装，前五分钟静默',async t=>{
  const {home,directory,diagnose,runtime,start,actual,file,state}=fixture(t);
  preparePrivateAgyPlugin(home,runtime.directory);
  rmSync(path.join(directory,'bridge.cjs'));
  const sync=start(),before=readFileSync(file);
  const view=()=>projectStatus({members:[member],agySync:sync.status}).status_bar;
  await sync.inspectStatus();
  assert.equal(sync.status?.plugin,'incomplete');
  const geminiHost=await diagnose();
  assert.equal(geminiHost.pluginIssue,'incomplete');
  assert.deepEqual(readFileSync(file),before);
  assert.equal(view().user,undefined);assert.equal(view().info,undefined);
  actual.busy=true;
  await sync.poll();
  assert.equal(state().agySync?.repair,true);
  t.mock.timers.tick(299999);assert.equal(view().info,undefined);
  t.mock.timers.tick(1);assert.match(view().info!,/自动补装.*已等 5 分钟/);
  actual.busy=false;
  await sync.poll();
  assert.equal(actual.writes,1);assert.equal(state().agySync,undefined);
  assert.equal(view().info,undefined);
  assert.equal(readFileSync(path.join(directory,'bridge.cjs'),'utf8'),'// 隔离入口 1');
  rmSync(path.join(privateAgyPlugin(home),'skills','partner','references','cli-ops.md'));
  assert.equal((await diagnose()).pluginInstall,undefined);
});

test('正常安装与无记录的未列出插件不触发定期原生命令或常驻提示',async t=>{
  const {actual,start,home,directory,file}=fixture(t);
  const sync=start();
  for(let i=0;i<4;i++){t.mock.timers.tick(300000);await sync.poll();}
  assert.equal(actual.checks,0);
  atomicJson(file,{});
  const fresh=start();
  observeAgyListing(home,directory);
  await fresh.poll();
  assert.equal(projectStatus({members:[member],agySync:fresh.status}).problems.length,0);
  assert.equal(actual.checks,0);
});

for(const change of ['停用','卸载','自行修好'] as const)
test('巡检不能照搬补装前的清单，用户已'+change,async t=>{
  const {directory,start,actual,state}=fixture(t);
  const file=path.join(directory,'bridge.cjs');
  rmSync(file);
  const sync=start();await sync.inspectStatus();
  actual.busy=true;await sync.poll();
  if(change==='停用')actual.enabled=false;
  if(change==='卸载')actual.listed=false;
  if(change==='自行修好')writeFileSync(file,'自行修复');
  actual.busy=false;await start().poll();
  assert.equal(state().agySync,undefined);
  assert.equal(state().agyPluginStatus,change==='停用'?'disabled':change==='卸载'?'removed':undefined);
  assert.equal(actual.writes,0);
});

for(const first of [false,true])test('安装失败在重启间累计到三次，之后只核对用户操作，首次安装='+first,async t=>{
  const {home,directory,start,state,actual,runtime,defer,control}=fixture(t,first);
  preparePrivateAgyPlugin(home,runtime.directory);
  if(first){rmSync(directory,{recursive:true});defer();}
  else rmSync(path.join(directory,'bridge.cjs'));
  const invoke=control.run;
  let attempts=0;
  control.run=async(args,guard)=>{
    if(args[0]==='install'){guard?.();attempts++;throw Object.assign(Error('原生私密内容'),{code:'ETIMEDOUT',killed:true});}
    return invoke(args,guard);
  };
  const initial=start();
  if(!first)await initial.inspectStatus();
  for(let i=1;i<=3;i++){
    const sync=i===1?initial:start();await sync.poll();
    assert.equal(state().agySync?.failures,i);
    assert.equal(state().agySync?.attempted,undefined);
    const bar=projectStatus({members:[member],agySync:sync.status}).status_bar;
    if(i===3)assert.match(bar.user!,/试了 3 次.*超时.*agy plugin install/);
    else assert.equal(bar.user,undefined);
    assert.doesNotMatch(JSON.stringify(bar),/原生私密内容/);
  }
  const stopped=start();await stopped.poll();
  assert.equal(attempts,3);
  if(first){cpSync(privateAgyPlugin(home),directory,{recursive:true});actual.listed=true;}
  else actual.listed=false;
  t.mock.timers.tick(300000);await stopped.poll();
  assert.equal(state().agySync,undefined);assert.equal(attempts,3);
  assert.equal(state().agyPluginStatus,first?undefined:'removed');
});

test('旧版文件齐全不能核销更新失败，诊断和巡检只认可本次发布',async t=>{
  const {home,directory,file,start,state,actual,runtime,defer,diagnose}=fixture(t);
  preparePrivateAgyPlugin(home,runtime.directory);
  defer();actual.reject=true;
  for(let i=0;i<3;i++)await start().poll();
  const sync=start(),before=readFileSync(file);
  const manual=async()=>{
    const {problems}=projectStatus({members:[member],agySync:sync.status});
    const report=buildDoctorVerdict({geminiHost:await diagnose(),bridge:{problems}});
    return report.issues.filter(issue=>issue.zh.includes('试了 3 次'));
  };
  await sync.inspectStatus();
  assert.equal(sync.status?.exhausted,true);
  const issues=await manual();
  assert.equal(issues.length,1);
  assert.equal(issues[0]!.severity,'error');
  assert.match(issues[0]!.zh,/Antigravity CLI 返回错误.*agy plugin install/);
  t.mock.timers.tick(300000);await sync.poll();
  assert.deepEqual(readFileSync(file),before);
  assert.equal(actual.writes,0);
  cpSync(privateAgyPlugin(home),directory,{recursive:true});
  await sync.inspectStatus();
  assert.equal(sync.status,undefined);assert.deepEqual(await manual(),[]);
  assert.deepEqual(readFileSync(file),before);
  t.mock.timers.tick(300000);await sync.poll();
  assert.equal(state().agySync,undefined);assert.equal(actual.writes,0);
});

test('拒绝访问不能误报目录占用，解除后继续同一待办',async t=>{
  const {defer,control,state,start,actual,diagnose}=fixture(t);
  defer();
  control.busy=async()=>{throw new BridgeError('agy_plugin_access_denied','拒绝访问');};
  const sync=start();await sync.poll();
  const {problems,status_bar}=projectStatus({members:[member],agySync:sync.status});
  assert.match(status_bar.user!,/没有权限改动.*自动重试/);
  const report=buildDoctorVerdict({geminiHost:await diagnose(),bridge:{problems}});
  assert.equal(report.issues.filter(issue=>issue.zh.includes('没有权限改动')).length,1);
  assert.equal(state().agySync?.failures,undefined);
  control.busy=async()=>false;
  await start().poll();
  assert.equal(actual.writes,1);assert.equal(state().agySync,undefined);
});

test('私有插件路径中的中文、空格和符号使用目标终端的字面量',t=>{
  const root=temporary(t),plain=path.join(root,"中文 目录 (A)&B's"),runtime=publication(root,1);
  mkdirSync(plain);preparePrivateAgyPlugin(plain,runtime.directory);
  const command=agyPluginInstallCommand(plain)!;
  if(process.platform==='win32')assert.equal(command,'agy plugin install "'+privateAgyPlugin(plain)+'"');
  else assert.match(command,/^agy plugin install '/);
  const special=path.join(root,"有'$x`%flag%!");
  mkdirSync(special);preparePrivateAgyPlugin(special,runtime.directory);
  const escaped=agyPluginInstallCommand(special)!;
  const copy=agyPluginText('checkPlugin',escaped);
  if(process.platform==='win32'){
    assert.equal(escaped,"agy plugin install '"+privateAgyPlugin(special).replaceAll("'","''")+"'");
    assert.match(copy.zh,/PowerShell/);assert.match(copy.en,/PowerShell/);
  }
  assert.ok(copy.zh.includes(escaped));assert.ok(copy.en.includes(escaped));
});

test('私有命令引用路径并拒绝缺件、额外文件和异属标记，不能借重建私有副本覆盖它们',t=>{
  const root=temporary(t),home=path.join(root,"a b'$x"),runtime=publication(home,1);
  assert.equal(agyPluginInstallCommand(home),undefined);
  preparePrivateAgyPlugin(home,runtime.directory);
  const target=privateAgyPlugin(home),extra=path.join(target,'extra');
  assert.equal(agyPluginInstallCommand(home),"agy plugin install '"+target.replaceAll("'",process.platform==='win32'?"''":"'\\''")+"'");
  writeFileSync(extra,'保留');
  assert.equal(agyPluginInstallCommand(home),undefined);
  assert.throws(()=>preparePrivateAgyPlugin(home,runtime.directory),{code:'agy_plugin_conflict'});
  assert.equal(readFileSync(extra,'utf8'),'保留');
  rmSync(extra);rmSync(path.join(target,'plugin.json'));
  assert.equal(agyPluginInstallCommand(home),undefined);
  atomicJson(path.join(target,'runtime.json'),{owner:managedMarker(root)});
  assert.throws(()=>preparePrivateAgyPlugin(home,runtime.directory),{code:'agy_plugin_conflict'});
});

test('配对、房间、未配对与全局投影仅对启用范围显示一次等待，不泄漏到其他成员',()=>{
  for(const room of [undefined,{id:'room',kind:'room',paused:false} as const,{id:'pair',kind:'pair',paused:false} as const]){
    const agySync={since:0},members=[member,{...member,member_id:'other'}];
    assert.equal(projectStatus({room,members,agySync},299999).status_bar.info,undefined);
    const view=projectStatus({room,members,agySync},300000);
    assert.match(view.status_bar.info!,/已等 5 分钟/);
    assert.equal(view.problems.filter(p=>p.code==='agy_plugin_sync_pending').length,1);

    const pending=view.problems.find(p=>p.code==='agy_plugin_sync_pending')!;
    assert.match(pending.zh,/可能是插件文件夹正被使用.*自动重试/);
    assert.doesNotMatch(pending.zh+pending.en,/仍被占用|暂时被占用|still in use|once its folder is free/);
    assert.equal(projectStatus({room,members:[],agySync},300000).status_bar.info,undefined);
    assert.equal(projectStatus({room,members:[{...member,enabled:false}],agySync},300000).problems.some(p=>p.code==='agy_plugin_sync_pending'),false);
  }
});
