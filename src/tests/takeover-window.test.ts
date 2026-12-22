import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {existsSync,linkSync,mkdirSync,symlinkSync,unlinkSync,writeFileSync} from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import {setTimeout as delay} from 'node:timers/promises';
import {openPartner} from '../hosts/launch.js';
import {claimWindow,cleanupWindowCompletion,newTakeoverWindow,observeWindow,prepareWindowScope,registerWindow,type WindowProcess} from '../hosts/takeover-window.js';
import {applyWindowReport,type WindowLease} from '../hosts/window-evidence.js';
import {windowImageArguments} from '../hosts/window-identity.js';
import {gatedWindow,windowMode} from '../hosts/window-gate.js';
import {ensureHome} from '../ipc/home.js';
import {listenBroker} from '../ipc/ipc.js';
import {containerCompletionFile,prepareProcessRegistry} from '../process/owned-processes.js';
import {generationFormat,probeProcesses,processIdentity} from '../process/process.js';
import {compareWindowScope} from '../process/window-scope.js';
import {BridgeError} from '../shared/errors.js';
import {atomicJson} from '../shared/files.js';
import type {Endpoint} from '../types.js';
import {overrideEnvironment} from './support/environment.js';
import {readOnlyNodeFixture,temporary} from './support/temporary.js';

const id=(pid:number):WindowProcess=>({pid,procStart:String(pid+100),generationFormat});
const endpoint:Endpoint={peerId:'成员',epoch:'旧代',mode:'app-server',address:'unix:///tmp/原会话.sock',
  pid:11,procStart:'111',native:id(12),active:true,seenAt:1};
const lease=():WindowLease=>({id:randomUUID(),kind:'remote',sessionId:randomUUID(),controller:id(13),endpoint});

const fixtureEnvironment=(home:string)=>({NXBRIDGE_HOME:home,
  ...(!process.env.NXBRIDGE_TEST_SCOPE||!process.env.NXBRIDGE_PROCESS_REGISTRY?{NXBRIDGE_PROCESS_REGISTRY:path.join(home,'registry')}:{})});

test('原生资格要同时符合映像、前台模式、会话和入口位置',()=>{
  const record=lease(),session=record.sessionId,bin=(name:string)=>path.resolve('程序',name);
  const codex=(args:string[],name='codex')=>windowImageArguments(record,'codex',bin(name),['codex',...args]);
  const remote=['--remote',endpoint.address,'--cd','带 空格','resume',session];
  assert.ok(codex(remote));
  assert.ok(!codex(remote,'node')&&!codex(remote,'shell'));
  assert.ok(!codex(['--config',...remote])&&!codex(['app-server',...remote]));
  assert.ok(!codex(['--remote','其他',...remote])&&!codex([...remote.slice(0,-1),'其他']));
  assert.ok(!codex(['--remote',endpoint.address,'resume','--last',session]));
  const child={...record,kind:'child' as const,endpoint:undefined};
  const claude=(args:string[],handle?:string)=>windowImageArguments({...child,handle},'claude',bin('claude'),['claude',...args]);
  assert.ok(claude(['--settings','{}','--resume',session]));
  assert.ok(claude(['attach','原标识'],'原标识'));
  assert.ok(!claude(['--settings','attach','原标识'],'原标识'));
  assert.ok(!claude(['--session-id','原标识','attach'],'原标识'));
  assert.ok(!claude(['--print','--resume',session])&&!claude(['--bg-pty-host','--resume',session]));
  const agy=(...args:string[])=>windowImageArguments(child,'agy',bin('agy'),['agy',...args]);
  assert.ok(agy('--conversation',session));
  assert.ok(!agy('--project','--conversation='+session));
  assert.ok(!agy('acp','--conversation',session)&&!agy('--prompt','内容','--conversation',session));
});

test('旧代次不补格式，后台原生死亡不能结清前台，重叠和读取不全都阻止归还',async t=>{
  const home=temporary(t),record=lease(),entry=id(20),other=id(21);
  const legacy={...record,foreground:{pid:entry.pid,procStart:entry.procStart}};
  let observed:WindowProcess|undefined;
  const old=await observeWindow(legacy,'codex',{home,probe:async rows=>{
    observed=rows.find(row=>row.pid===entry.pid);
    return rows.map(()=> 'dead' as const);
  }});
  assert.deepEqual(observed,legacy.foreground);
  assert.equal(old.verdict,'unknown');assert.equal(old.reason,'legacy');assert.equal(old.assertAfterMs,300_000);
  record.window=newTakeoverWindow('adopted',entry);
  const read=(state:'alive'|'dead'|'unknown')=>observeWindow(record,'codex',{home,others:[other],
    probe:async rows=>rows.map(row=>row.pid===other.pid?state:'dead')});
  const held=await read('alive');
  assert.equal(held.verdict,'active');assert.equal(held.backendDead,true);assert.equal(held.native,undefined);
  assert.equal(held.assertAfterMs,undefined);
  assert.equal((await read('unknown')).verdict,'unknown');
  assert.equal((await read('dead')).verdict,'exited');
  const partial=await observeWindow(record,'codex',{home,probe:async()=>['dead']});
  assert.equal(partial.verdict,'unknown');
  const wrapper=await observeWindow(record,'codex',{home,probe:async rows=>rows.map(row=>row.pid===12?'alive':'dead')});
  assert.equal(wrapper.backendDead,false,'不能把后台包装入口退出当作原生服务退出');
});

test('只接纳对应控制器和入口的回执，入口登记后迟到的未启动报告无效',()=>{
  const controller=id(50),entry=id(51),ready=newTakeoverWindow('gated');
  assert.equal(ready.live,undefined);
  assert.equal(newTakeoverWindow('adopted',entry).live,true);
  const report={controller,outcome:'not_started' as const};
  assert.ok(!applyWindowReport(ready,id(52),report,'alive','none').noSpawn);
  assert.ok(!applyWindowReport(ready,controller,report,'dead','none').noSpawn);
  const saved={...ready,entry,mode:'sync' as const};
  assert.ok(!applyWindowReport(saved,controller,report,'alive','alive').noSpawn);
  const wait={controller,entry,outcome:'waited' as const};
  assert.ok(!applyWindowReport(saved,controller,wait,'alive','unknown').window.waited);
  assert.ok(!applyWindowReport(saved,controller,{...wait,entry:id(54)},'alive','dead').window.waited);
  assert.ok(applyWindowReport(saved,controller,wait,'alive','dead').window.waited);
});

test('路径中的编译分派程序、链接和宿主本体使用各自的退出证据',{skip:process.platform==='win32'},t=>{
  const home=temporary(t),bin=path.join(home,'bin'),shims=path.join(home,'shims');
  mkdirSync(bin);mkdirSync(shims);
  const command=path.join(bin,'codex'),shim=path.join(shims,'codex');
  writeFileSync(command,Buffer.from([0x7f,0x45,0x4c,0x46]));
  assert.equal(windowMode('codex',command,[]),'direct');
  symlinkSync(command,shim);
  assert.equal(windowMode('codex',shim,[]),'opaque');
  linkSync(command,path.join(bin,'mise'));
  assert.equal(windowMode('codex',command,[]),'opaque');
  const binary=path.join(bin,'claude.exe');
  writeFileSync(binary,Buffer.from([0x7f,0x45,0x4c,0x46]));
  assert.equal(windowMode('claude',binary,[]),'direct');
  assert.equal(windowMode('claude',binary,[],true),'opaque');
});

test('同名编译包装器不能自证原生身份，已登记的原生进程和实际绑定仍可核验',async t=>{
  const home=temporary(t),command=path.join(home,process.platform==='win32'?'codex.exe':'codex');
  readOnlyNodeFixture(command);
  assert.equal(windowMode('codex',command,[],true),'opaque');
  const entry=id(51),child=id(52);
  const record:WindowLease={...lease(),kind:'child',endpoint:undefined,agy:{gated:true,wrapper:true},
    window:{...newTakeoverWindow('gated'),entry,mode:'direct'}};
  const read=(alive:boolean)=>observeWindow(record,'agy',{home,probe:async rows=>rows.map(()=>alive?'alive':'dead'),
    verify:async(_lease,_host,row)=>row});
  const wrapper=await read(true);
  assert.equal(wrapper.verdict,'active');assert.equal(wrapper.native,undefined);assert.equal(wrapper.window?.mode,'opaque');
  assert.equal((await read(false)).verdict,'unknown');
  record.foreground=entry;record.window!.natives=[entry];
  assert.deepEqual((await read(true)).native,entry);
  delete record.agy;record.foreground=child;record.window!.natives=[child];
  const native=await read(true);
  assert.deepEqual(native.native,child);assert.equal(native.window?.mode,'opaque');
  assert.equal((await read(false)).verdict,'unknown');
});

test('异域进程和回执均不采样，同机同发行版的有效开机代次才能证明重启',async t=>{
  const before={domain:'wsl2' as const,machine:'1'.repeat(64),distro:'发行版甲',bootId:randomUUID()};
  assert.equal(compareWindowScope(before,{...before,bootId:randomUUID()}),'reboot');
  assert.equal(compareWindowScope(before,{...before,machine:'2'.repeat(64),bootId:randomUUID()}),'cross-machine');
  assert.equal(compareWindowScope(before,{...before,distro:'发行版乙',bootId:randomUUID()}),'distro');
  const win={domain:'windows' as const,machine:'2'.repeat(64),uptime:10};
  assert.equal(compareWindowScope(before,win),'cross-machine');assert.equal(compareWindowScope(win,before),'cross-machine');
  assert.equal(compareWindowScope(before,{...before,distro:undefined}),'unknown');
  assert.equal(compareWindowScope(before,{...before,bootId:'无效'}),'unknown');
  assert.equal(compareWindowScope(undefined,before),'unknown');
  let calls=0;
  const result=await observeWindow({...lease(),window:{...newTakeoverWindow('gated'),scope:before,entry:id(30),mode:'direct'}},
    'codex',{home:temporary(t),probe:async()=>{calls++;return['dead'];}});
  assert.equal(calls,0);assert.equal(result.verdict,'unknown');
  assert.equal(result.backendDead,false);assert.equal(result.assertAfterMs,3_600_000);
});

test('原域失联后旧存活位不阻止提示，重叠窗口仍阻止，不能在本机猜测原域的退出或身份',async t=>{
  const home=temporary(t),record=lease(),stale={localBroker:randomUUID(),live:true as const,natives:[]};
  const job={name:randomUUID(),holder:{pid:99,startedAt:'199'}};
  let calls=0;
  const read=(window:NonNullable<WindowLease['window']>,others:WindowProcess[]=[])=>observeWindow({...record,window},'codex',
    {home,others,probe:async()=>{calls++;return[];},verify:async()=>{calls++;return undefined;}});
  for(const window of [
    {...stale,protocol:'gated' as const},
    {...stale,protocol:'gated' as const,entry:id(30),job,mode:'opaque' as const},
    {...stale,protocol:'legacy' as const},
  ]){
    const result=await read(window);
    assert.equal(result.assertAfterMs,300_000,'只在已退出协调器内有效的基线无法再核实');
    assert.equal(result.verdict,'unknown');assert.equal(result.native,undefined);assert.equal(result.backendDead,false);
    assert.equal((await read(window,[id(31)])).assertAfterMs,undefined);
  }
  assert.equal((await read({...stale,protocol:'gated',entry:id(30),mode:'opaque'})).assertAfterMs,300_000);
  assert.equal((await read({protocol:'gated',entry:id(30),mode:'direct',natives:[],
    scope:{domain:'linux',machine:'f'.repeat(64),bootId:randomUUID()}})).assertAfterMs,3_600_000);
  assert.equal(calls,0);
});

test('旧启动器缺失与临时不可读使用不同提示时间，本次核实的活体始终阻止提示',async t=>{
  const home=temporary(t),record=lease();
  const read=(controller:WindowProcess|undefined,state:'alive'|'unknown')=>observeWindow({...record,controller},'codex',
    {home,probe:async rows=>rows.map(()=>state)});
  assert.equal((await read(undefined,'unknown')).assertAfterMs,300_000);
  assert.equal((await read(record.controller,'unknown')).assertAfterMs,3_600_000);
  assert.equal((await read(record.controller,'alive')).assertAfterMs,undefined);
});

for(const failure of ['旧协调器','登记失联'] as const)test('接管启动门不降级、不额外打开窗口，'+failure,async t=>{
  const home=temporary(t),file=path.join(home,'启动过'),script=path.join(home,'入口.mjs');
  await ensureHome(home);
  writeFileSync(script,"import{writeFileSync}from'node:fs';writeFileSync("+JSON.stringify(file)+",'启动过')",'utf8');
  atomicJson(path.join(home,'config.json'),{claudeBinary:script,claudeHome:home});
  t.after(overrideEnvironment({...fixtureEnvironment(home),CLAUDE_CONFIG_DIR:home}));
  const record=lease(),calls:string[]=[];
  const messages:string[]=[];
  t.mock.method(process.stderr,'write',(chunk:any)=>{messages.push(String(chunk));return true;});
  let entry:WindowProcess|undefined,returned:any;
  const server=await listenBroker(home,async(method,params:any)=>{
    if(method==='ping')return{pid:process.pid};
    if(method==='shutdown')return{};
    calls.push(method);
    if(method==='open'){
      assert.equal(params.window_gate,true);
      return{peer:{id:'member',name:'搭档',owner:'nxbridge',sessionId:record.sessionId,cwd:home},
        handle:'handle',leaseId:record.id,window_gate:failure==='旧协调器'?undefined:true};
    }
    if(method==='open.claim'){
      entry=params.foreground;
      record.window={...newTakeoverWindow('gated'),entry,job:params.windows_job};
      throw new BridgeError('timeout','没有收到登记回执');
    }
    if(method==='open.return'){returned=params;return{returned:false};}
    throw Error('意外的调用 '+method);
  });t.after(()=>server.close());
  await assert.rejects(openPartner('claude',{peer_id:'member'}),error=>{
    assert.ok(error instanceof BridgeError);
    assert.equal(error.code,failure==='旧协调器'?'window_gate_unavailable':'window_claim_failed');
    if(failure==='登记失联')assert.ok(error.cause instanceof Error,'不能只保留对用户的提示而丢失 IPC 原因');
    return true;
  });
  assert.deepEqual(calls,failure==='旧协调器'?['open','open.return']:['open','open.claim','open.return']);
  assert.equal(messages.some(line=>line.includes('确认步骤')),false);
  assert.equal(returned.lease_id,record.id);
  if(failure==='旧协调器')assert.equal(returned.window_report.outcome,'not_started');
  else{
    assert.equal(returned.foreground_ended,undefined);assert.equal(returned.foreground_outcome,undefined);assert.equal(returned.window_report,undefined);
    assert.ok(entry);
    const until=Date.now()+6000;
    while((await probeProcesses([entry]))[0]!=='dead'){assert.ok(Date.now()<until,'EOF 必须关闭未放行的入口');await delay(30);}
    cleanupWindowCompletion(home,record);
  }
  assert.equal(existsSync(file),false);
});

test('真实门登记时只看见等待进程，包装命令无原生授权，精确等待回执只对应这一代',async t=>{
  const home=temporary(t),file=path.join(home,'回执');
  t.after(overrideEnvironment(fixtureEnvironment(home)));
  await prepareWindowScope();
  const identity=await processIdentity(process.pid),controller={pid:identity.pid,procStart:identity.startedAt,generationFormat};
  const record:WindowLease={...lease(),controller,endpoint:undefined,window:newTakeoverWindow('gated')};
  let waited:WindowProcess|undefined;
  const result=await gatedWindow(process.execPath,['-e',"require('node:fs').writeFileSync(process.argv[1],'已启动')",file],
    home,process.env,home,record.id,async(foreground,windows_job)=>{
      const claim={foreground,windows_job,window_mode:'opaque' as const};
      record.window=await claimWindow(record,claim);
      assert.equal(existsSync(file),false);
      const observed=await observeWindow(record,'codex',{home});
      assert.equal(observed.verdict,'active');assert.equal(observed.native,undefined);assert.equal(observed.assertAfterMs,undefined);
      await assert.rejects(claimWindow(record,claim),{code:'foreground_active'});
    },{spawned:()=>{},waited:value=>{waited=value;}});
  assert.equal(result,0);assert.ok(existsSync(file));assert.deepEqual(waited,record.window!.entry);
  const read=()=>observeWindow(record,'codex',{home,report:{controller,entry:waited,outcome:'waited'}});
  if(process.platform!=='win32'){
    assert.equal((await read()).verdict,'unknown','任意脚本即使正常返回也不能保证子进程没有脱组');
    return;
  }
  const until=Date.now()+6000;
  while((await read()).verdict!=='exited'){assert.ok(Date.now()<until);await delay(40);}
  const fileName=containerCompletionFile(home,record.id);
  while(!existsSync(fileName)){assert.ok(Date.now()<until);await delay(40);}
  cleanupWindowCompletion(home,record);assert.equal(existsSync(fileName),false);
});

test('门放行后独立核实真正执行的 npm 入口，重复登记保留原容器和入口代次',async t=>{
  const home=temporary(t),folder=path.join(home,'node_modules','@anthropic-ai','claude-code');
  const script=path.join(folder,'cli.js'),ready=path.join(home,'已启动'),done=path.join(home,'可结束');
  t.after(overrideEnvironment(fixtureEnvironment(home)));
  mkdirSync(folder,{recursive:true});
  atomicJson(path.join(folder,'package.json'),{name:'@anthropic-ai/claude-code',bin:{claude:'./cli.js'}});
  writeFileSync(script,"const fs=require('node:fs');fs.writeFileSync('已启动','');"+
    "const timer=setInterval(()=>{if(fs.existsSync('可结束'))clearInterval(timer);},30);setTimeout(()=>process.exit(9),20000).unref();",'utf8');
  await prepareWindowScope();
  const own=await processIdentity(process.pid),controller={pid:own.pid,procStart:own.startedAt,generationFormat};
  const record:WindowLease={...lease(),kind:'child',controller,endpoint:undefined,window:newTakeoverWindow('gated')};
  const mode=windowMode('claude',process.execPath,[script]);
  let exited=false;
  const work=gatedWindow(process.execPath,[script,'--resume',record.sessionId],home,process.env,home,record.id,async(foreground,windows_job)=>{
    record.window=await claimWindow(record,{foreground,windows_job,window_mode:mode});
  });
  void work.then(()=>{exited=true;},()=>{exited=true;});
  try{
    const until=Date.now()+12000;
    while(!existsSync(ready)&&!exited){assert.ok(Date.now()<until);await delay(25);}
    if(exited)assert.fail('入口过早退出，状态码 '+await work);
    const observed=await observeWindow(record,'claude',{home});
    assert.ok(observed.native,'入口在 POSIX 原地执行，Windows 客户端则是 Job 内的子进程');
    assert.equal(observed.native.pid===record.window!.entry?.pid,process.platform!=='win32');
    const bound=await registerWindow(record,'claude',observed.native);
    assert.ok(bound);assert.deepEqual(bound.entry,record.window!.entry);assert.deepEqual(bound.job,record.window!.job);
    record.window=bound;
    assert.deepEqual((await registerWindow(record,'claude',observed.native))?.natives,[observed.native]);
    assert.equal(await registerWindow(record,'claude',controller),undefined);
  }finally{
    writeFileSync(done,'','utf8');await work;cleanupWindowCompletion(home,record);
  }
  assert.equal(await work,0);
  if(process.platform!=='win32')assert.equal((await observeWindow(record,'claude',{home})).verdict,'exited');
});

for(const mode of ['原地执行','同名入口','错误会话','脱组','多代'] as const)
test('远程 Claude 仅凭原组内的官方 attach 认定退出，永不据此授权 '+mode,{skip:process.platform==='win32'},async t=>{
  const home=temporary(t),root=path.join(home,'node_modules','@anthropic-ai','claude-code');
  const command=path.join(mode==='同名入口'?home:path.join(root,'bin'),'claude.exe');
  mkdirSync(path.join(root,'bin'),{recursive:true});
  atomicJson(path.join(root,'package.json'),{name:'@anthropic-ai/claude-code',bin:{claude:'bin/claude.exe'}});
  readOnlyNodeFixture(command);
  const ready=path.join(home,'就绪'),done=path.join(home,'退出');
  writeFileSync(path.join(home,'attach'),"const fs=require('node:fs');fs.writeFileSync('就绪','');"+
    "const timer=setInterval(()=>{if(fs.existsSync('退出'))clearInterval(timer)},10);setTimeout(()=>process.exit(9),15000).unref()");
  const own=await processIdentity(process.pid),controller={pid:own.pid,procStart:own.startedAt,generationFormat};
  const record:WindowLease={...lease(),handle:'原标识',controller,endpoint:undefined,window:newTakeoverWindow('gated')};
  const args=['attach',mode==='错误会话'?'另一标识':record.handle!];

  const multi=mode==='多代';
  const launcher=multi?process.execPath:command;
  const argv=multi?['-e',"for(let i=0;i<2;i++)require('node:child_process').spawn(process.argv[1],process.argv.slice(2),{stdio:'inherit'})",command,...args]:args;
  const work=gatedWindow(launcher,argv,home,process.env,home,record.id,async foreground=>{
    record.window=await claimWindow(record,{foreground,window_mode:'opaque'});
  });
  try{
    const deadline=performance.now()+10000;
    while(!existsSync(ready)){assert.ok(performance.now()<deadline);await delay(20);}
    for(let pass=0;pass<2;pass++){
      const observed=await observeWindow(record,'claude',{home});
      assert.equal(observed.verdict,'active');
      assert.equal(observed.missingExitProof,undefined);
      record.window=observed.window!;
      if(multi){
        while((record.window.remoteExit?.length??0)<2){
          assert.ok(performance.now()<deadline);await delay(20);
          record.window=(await observeWindow(record,'claude',{home})).window!;
        }
        assert.equal(record.window.remoteExit?.length,2);
        continue;
      }
      assert.equal(observed.native,undefined);
      assert.deepEqual(record.window.natives,[]);
      const proved=mode==='原地执行'||mode==='脱组';
      assert.deepEqual(record.window.remoteExit,proved?[record.window.entry]:undefined);
      if(mode==='脱组'&&pass===0)record.window.lostAnchor=true;
    }
  }finally{writeFileSync(done,'');await work;}
  const check=await observeWindow(record,'claude',{home,report:{controller,entry:record.window!.entry,outcome:'waited'}});
  assert.equal(check.verdict,mode==='原地执行'?'exited':'unknown');
  assert.equal(!!check.missingExitProof,mode!=='原地执行');
});

test('Windows 回执只授权原 Job 与原持有者，转交路径和其他代次的文件保留',{skip:process.platform!=='win32'},async t=>{
  const home=temporary(t);
  t.after(overrideEnvironment(fixtureEnvironment(home)));
  await prepareProcessRegistry(home);await prepareWindowScope();
  const record=lease(),job={name:'Global\\nxbridge-job-'+randomUUID().replaceAll('-',''),holder:{pid:60,startedAt:'123'}};
  record.window={...newTakeoverWindow('gated'),entry:id(61),job};
  const file=containerCompletionFile(home,record.id);
  const read=()=>observeWindow(record,'codex',{home,probe:async rows=>rows.map(()=> 'dead' as const)});
  const completion={version:2,activeProcesses:0,job:job.name,holderPid:60,holderStartedAt:'123'};
  atomicJson(file,{...completion,holderStartedAt:'124'});
  assert.equal((await read()).verdict,'unknown');cleanupWindowCompletion(home,record);assert.ok(existsSync(file));
  atomicJson(file,completion);
  assert.equal((await read()).verdict,'exited');
  const owner=randomUUID(),ownerFile=path.join(path.dirname(file),owner+'.json');
  atomicJson(ownerFile,{version:1,id:owner,home,completionFile:file});
  try{assert.equal((await read()).verdict,'unknown');cleanupWindowCompletion(home,record);assert.ok(existsSync(file));}
  finally{unlinkSync(ownerFile);cleanupWindowCompletion(home,record);}
});
