import assert from 'node:assert/strict';
import {mkdirSync,readFileSync,realpathSync,writeFileSync} from 'node:fs';
import path from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {configurationCommand} from '../app/commands/config-command.js';
import {diagnoseGeminiHost,doctorLaunchFailure} from '../app/commands/doctor.js';
import {buildDoctorVerdict,buildRepairVerdict} from '../app/commands/doctor-verdict.js';
import {faultCause} from '../broker/health/runtime-incidents.js';
import {inspectLegacyBrokers} from '../broker/broker-legacy.js';
import {brokerOutageNotice,inspectBrokerOutageLedger,observeBrokerReachable} from '../broker/broker-outage.js';
import {DEFAULT_CONFIG} from '../config/defaults.js';
import {configurationStatus,writeConfiguration} from '../config/configuration.js';
import {loadConfig} from '../config/load.js';
import {versionCompatibility} from '../install/compatibility.js';
import {inspectAgyHost} from '../hosts/agy/launch.js';
import {agyPluginDirectory} from '../hosts/agy/plugin.js';
import {launchStatus,selectHostLaunch} from '../hosts/host-launch.js';
import {selectSessionLaunch} from '../hosts/session-launch.js';
import {BridgeError} from '../shared/errors.js';
import {LaunchEntryError,launchEntryText} from '../shared/launch-entry.js';
import {launchFailureText,agyStatusText} from '../integration/room-copy.js';
import {temporary} from './support/temporary.js';

test('明确指定的启动项失效时，诊断和房间均定位实际配置，不改用其他程序或新登录',async t=>{
  const home=temporary(t),file=path.join(home,'config.toml'),bad=path.join(home,'找不到');
  writeFileSync(file,['[hosts.claude]','binary='+JSON.stringify(process.execPath),
    'command='+JSON.stringify([bad,'--token','不能出现']),'[hosts.codex]','home='+JSON.stringify(bad)].join('\n'));
  const config=loadConfig(home),launches=launchStatus(home,config,home);
  const verdict=buildDoctorVerdict({launches,configuration:configurationStatus(home)});
  for(const [host,pattern] of [['claude',/hosts\.claude\.command.*找不到.*config\.toml 第 3 行/],['codex',/hosts\.codex\.home.*找不到.*config\.toml 第 5 行/]] as const){
    const issue=verdict.issues.find(v=>v.code==='launch_selection_'+host)!;
    assert.match(issue.zh,pattern);
    assert.match(issue.zh,/改好后再检查一次启动入口。$/);
    assert.doesNotMatch(JSON.stringify(issue),/不能出现|config set|launch_command_missing/);
    const check=(error:unknown)=>{
      assert.ok(error instanceof LaunchEntryError);
      assert.match(launchFailureText(error.code,'room',{host,launch_failure:{code:error.code,entry:error.entry}})!.zh,pattern);
      assert.match(launchEntryText(error.entry,'selection').zh,/改好后再选一次。$/);
      assert.match(faultCause(error,host).userText,/改好后会自动继续。$/);
      return true;
    };
    assert.throws(()=>selectHostLaunch(host,config,{home}),check);
    await assert.rejects(selectSessionLaunch(host,config,{home,sessionId:'原会话',configHome:home}),check);
  }
  writeFileSync(bad,'普通文件');
  assert.throws(()=>selectHostLaunch('codex',config,{home}),/hosts\.codex\.home.*目录/);
  const failure={code:'agy_unavailable',entry:{key:'hosts.agy.command' as const,value:'wrapper',managed:true},partial:false};
  const row=agyStatusText({state:'offline',code:failure.code,now:1,turnFailure:failure});
  assert.match(row!.zh,/nxbridge config set hosts\.agy\.command.*第一项/);
});

test('受管 home 提供取消固定命令，配置损坏改指实际错误行，不把上一版的路径归到错误项',t=>{
  const home=temporary(t),missing=path.join(home,'上一版目录');
  writeConfiguration(home,[{key:'hosts.claude.home',value:missing}],'terminal');
  const config=loadConfig(home),launch=()=>selectHostLaunch('claude',config,{home,cwd:home,baseline:{}});
  assert.throws(launch,/请运行 nxbridge config set hosts.claude.home <正确的配置目录>；不需要固定目录的话，运行 nxbridge config unset hosts.claude.home，沿用你平时的方式。/);
  for(const value of ['"未闭合的秘密','["非法类型的秘密"]']){
    writeFileSync(path.join(home,'config.toml'),'# 新编辑\n[hosts.codex]\nhome = '+value);
    assert.throws(launch,error=>{
      assert.ok(error instanceof LaunchEntryError);
      assert.equal(error.code,'invalid_config');
      const copy=launchEntryText(error.entry,'selection');
      assert.match(copy.zh,/config\.toml 第 3 行.*hosts\.codex\.home.*改好后再选一次。$/);
      assert.doesNotMatch(JSON.stringify(copy),/秘密|上一版目录|config set/);
      return true;
    });
  }
});

test('无法核验的命令行包装脚本给出各宿主的直接入口，房间、运行事故和诊断各自说明后续动作',async t=>{
  const home=temporary(t),shim=path.join(home,'claude.cmd');
  writeFileSync(shim,'@echo 保留用户包装逻辑');
  writeFileSync(path.join(home,'config.toml'),['[hosts.claude]','binary='+JSON.stringify(shim),
    '[hosts.codex]','command='+JSON.stringify([path.join(home,'codex.bat'),'--token','不可回显']),
    '[hosts.agy]','binary='+JSON.stringify(path.join(home,'agy.ps1'))].join('\n'));
  const config=loadConfig(home),execute=t.mock.fn(async()=>({stdout:'',stderr:''}));
  const geminiHost=await inspectAgyHost(config,home,home,execute);
  assert.equal(execute.mock.callCount(),0);
  const verdict=buildDoctorVerdict({geminiHost,launches:launchStatus(home,config,home),compatibility:{hosts:{claude:{status:'unavailable'}}}});
  assert.match(verdict.issues.find(v=>v.code==='launch_selection_claude')!.zh,/包装脚本.*config\.toml 第 2 行改成 claude\.exe 或 cli\.js 的完整路径.*再检查一次启动入口/);
  assert.match(verdict.issues.find(v=>v.code==='launch_selection_codex')!.zh,/包装脚本.*config\.toml 第 4 行把第一项改成 codex\.exe 或 codex\.js/);
  assert.match(verdict.issues.find(v=>v.code==='agy_unavailable')!.zh,/包装脚本.*config\.toml 第 6 行改成 agy\.exe/);
  assert.doesNotMatch(JSON.stringify(verdict.issues),/不可回显|config set hosts\.claude\.binary/);
  assert.throws(()=>selectHostLaunch('claude',config,{home,baseline:{}}),error=>{
    assert.ok(error instanceof LaunchEntryError);
    const message='hosts.claude.binary 指向的是命令行包装脚本（'+shim+'），后台需要它背后的程序。请在 config.toml 第 2 行改成 claude.exe 或 cli.js 的完整路径，改好后会自动继续。';
    assert.equal(faultCause(error,'claude').userText,message);
    assert.equal(launchFailureText(error.code,'房间',{host:'claude',launch_failure:{code:error.code,entry:error.entry}})!.zh,message);
    return true;
  });
});

test('原生 Gemini 只运行受限的版本读取，包装入口不执行',async t=>{
  const home=realpathSync.native(temporary(t)),exe=path.join(home,process.platform==='win32'?'agy.exe':'agy');
  const exeConfig={...DEFAULT_CONFIG,agyBinary:exe};
  const execute=t.mock.fn(async(_program:string,_args:string[],_options:unknown)=>({stdout:'agy 1.2.3\n',stderr:''}));
  assert.deepEqual(await inspectAgyHost(exeConfig,home,home,execute),
    {state:'not_installed',source:'binary',reason:'configured_entry_missing',executable:exe});
  assert.equal(execute.mock.callCount(),0);
  writeFileSync(exe,'仅文件存在，执行由测试桩控制',{mode:0o755});
  assert.deepEqual(await inspectAgyHost(exeConfig,home,home,execute),{state:'available',version:'agy 1.2.3',executable:exe});
  assert.deepEqual(execute.mock.calls[0]?.arguments.slice(0,2),[exe,['--version']]);
  const script=path.join(home,'custom.mjs');
  writeFileSync(script,'export {};','utf8');
  assert.equal((await inspectAgyHost({...exeConfig,agyCommand:[script]},home,home,execute)).state,'unverified');
  assert.equal(execute.mock.callCount(),1);
});

test('失效的 Gemini 包装命令优先处理覆盖项，手写和自动保存配置各走可用入口',async t=>{
  const home=temporary(t),script=path.join(home,'missing.mjs'),native=path.join(home,process.platform==='win32'?'agy.exe':'agy');
  writeFileSync(native,'隔离的版本入口',{mode:0o755});
  writeConfiguration(home,[{key:'hosts.agy.binary',value:native},{key:'hosts.agy.command',value:[script]}],'terminal');
  const execute=t.mock.fn(async()=>({stdout:'agy 1.2.3',stderr:''}));
  const geminiHost=await inspectAgyHost(loadConfig(home),home,home,execute);
  assert.deepEqual(geminiHost,{state:'not_installed',source:'command',reason:'configured_entry_missing',executable:script});
  assert.equal(execute.mock.callCount(),0);
  const step=(configuration=configurationStatus(home))=>buildDoctorVerdict({geminiHost,configuration}).issues[0]?.step_zh??'';
  assert.match(step(),/nxbridge config unset hosts\.agy\.command/);

  await configurationCommand(home,['unset','hosts.agy.command']);
  assert.equal((await inspectAgyHost(loadConfig(home),home,home,execute)).state,'available');

  const userFile=path.join(home,'config.toml');
  writeFileSync(userFile,'[hosts.agy]\ncommand = '+JSON.stringify([script])+'\n','utf8');
  assert.match(step(),/config\.toml.*hosts\.agy\.command/);
  assert.doesNotMatch(step(),/config unset/);
  await assert.rejects(configurationCommand(home,['unset','hosts.agy.command']),{code:'config_user_override'});
});

test('Gemini 启用或有成员时才探测；缺少入口、未核验和版本可读各自有结论',async t=>{
  const home=temporary(t),disabled={...DEFAULT_CONFIG,enabledHosts:{agy:false}};
  const inspect=t.mock.fn(async()=>({state:'not_installed' as const}));
  assert.deepEqual(await diagnoseGeminiHost(disabled,home,home,[],inspect),{state:'disabled',enabled:false});
  const unknown=await diagnoseGeminiHost(disabled,home,home,undefined,inspect);
  assert.deepEqual(unknown,{state:'unverified',reason:'roster_unavailable',enabled:false});
  assert.match(buildDoctorVerdict({geminiHost:unknown}).unchecked[0]?.zh??'',/房间成员名单/);
  const roster=[{kind:'room' as const,id:'r',paused:false,members:[{host:'agy' as const,member_id:'g',enabled:false}]}];
  const attached=await diagnoseGeminiHost(disabled,home,home,roster,inspect);
  const enabled=await diagnoseGeminiHost(DEFAULT_CONFIG,home,home,undefined,inspect);
  assert.equal(inspect.mock.callCount(),2);
  for(const geminiHost of [attached,enabled]){
    const verdict=buildDoctorVerdict({geminiHost});
    assert.equal(verdict.issues[0]?.code,'agy_unavailable');
    assert.match(verdict.issues[0]?.step_zh??'',/hosts\.agy\.binary/);
    assert.equal(verdict.unchecked.length,0);
  }
  assert.equal(buildDoctorVerdict({geminiHost:{enabled:true,state:'available',version:'agy 1.2.3'}}).status,'ok');
  assert.equal(buildDoctorVerdict({geminiHost:{enabled:true,state:'unverified',reason:'version_failed'}}).unchecked[0]?.section,'gemini');
});

for(const host of ['claude','codex'] as const)test(`Gemini 与另一宿主可用时，doctor 只略过自动查找不到且未安装、未使用的 ${host}`,async t=>{
  const home=temporary(t),other=host==='claude'?'codex':'claude';
  const state={version:1,hostHomes:{[other]:home},[`${other}Installed`]:true,[`${host}Installed`]:false};
  const save=(patch:object)=>writeFileSync(path.join(home,'setup-state.json'),JSON.stringify({...state,...patch}),'utf8');
  save({});
  const error=new BridgeError('cli_missing','自动查找不到程序'),failure={error:error.message};
  const absent=doctorLaunchFailure(home,host,error),available={status:'tested',version:'1.0.0'};
  const geminiHost={state:'available',enabled:true,plugin:'absent'};
  const report={
    configuration:configurationStatus(home),geminiHost,launches:{selections:{[host]:failure}},
    compatibility:{hosts:{[host]:absent,[other]:available}},[`${host}Version`]:failure,
    ...(host==='claude'?{claudePlugin:failure,claudeBackground:{...failure,available:false,mode:'unsupported'}}:{codexCapabilities:failure}),
  };
  const enabled=report.configuration.entries.find(field=>field.key===`hosts.${other}.enabled`);
  assert.equal(enabled?.value,true);
  assert.equal(enabled?.source,'default');
  const verdict=buildDoctorVerdict(report);
  assert.equal(verdict.status,'ok');
  assert.deepEqual(verdict.unchecked,[]);
  assert.equal(buildDoctorVerdict({...report,geminiHost:{...geminiHost,plugin:'enabled'},bridge:{peers:[{host,state:'offline'}]}}).status,'ok');
  const disabled={...report,configuration:{entries:report.configuration.entries.map(field=>
    field.key===`hosts.${host}.enabled`?{...field,source:'file',value:false}:field)}};
  assert.equal(buildDoctorVerdict(disabled).status,'ok');
  assert.ok(buildDoctorVerdict({...disabled,bridge:{rooms:[{members:[{host}]}]}}).issues.some(row=>row.code===`host_compat_${host}`));
  const wrapper=buildDoctorVerdict({...report,compatibility:{hosts:{[host]:absent,[other]:versionCompatibility(other,'自定义包装命令的版本输出')}}});
  assert.deepEqual(wrapper.issues.map(issue=>issue.code),[`host_compat_${other}`]);
  assert.deepEqual(wrapper.unchecked,[]);

  const config={...DEFAULT_CONFIG,agyEnv:{HOME:home,USERPROFILE:home,SystemRoot:home,PATH:path.join(home,'System32')}};
  const inspect=()=>diagnoseGeminiHost(config,home,home,[],async()=>({state:'available',version:'agy 1.2.3',executable:'模拟'}),
    async(_exe,args)=>{
      if(args[0]==='plugin')throw Error('宿主不支持插件清单');
      return{stdout:'',stderr:''};
    });
  const acp=await inspect();
  assert.equal(acp.plugin,'unverified');
  assert.equal(acp.pluginDirectoryAbsent,true);
  const inline=buildDoctorVerdict({...report,geminiHost:acp});
  assert.deepEqual(inline.issues,[]);
  assert.deepEqual(inline.unchecked.map(item=>item.section),['gemini']);
  mkdirSync(agyPluginDirectory(config.agyEnv),{recursive:true});
  const unknown=await inspect();
  assert.equal(unknown.pluginDirectoryAbsent,undefined);
  const unavailable={status:'unavailable'};
  for(const patch of [
    {geminiHost:unknown},
    {compatibility:{hosts:{[host]:unavailable,[other]:available}}},
    {compatibility:{hosts:{[host]:absent,[other]:unavailable}}},
    {geminiHost:{...geminiHost,enabled:false}},{geminiHost:{...geminiHost,plugin:'disabled'}},{geminiHost:{state:'not_installed'}},
    {geminiHost:{enabled:true,state:'unverified',reason:'custom_command'}},
    {bridge:{rooms:[{members:[{host}]}]}},{bridge:{peers:[{host,state:'ready'}]}},{bridge:{pairs:[{[host]:'p'}]}},
    ...(host==='codex'?[{broker:{state:'offline'},managedRuntimes:[{state:'ready',processState:'alive'}]}]:[]),
    {pluginCaches:[{host}]},{processes:{records:[{role:host==='claude'?'claude-child':'codex-runtime',state:'alive'}]}},
    {configuration:{entries:report.configuration.entries.map(field=>field.key===`hosts.${other}.enabled`?{...field,value:false}:field)}},
  ]){
    const broken=buildDoctorVerdict({...report,...patch});
    assert.ok(broken.issues.some(issue=>issue.code===`launch_selection_${host}`));
    assert.ok(broken.issues.some(issue=>issue.code===`host_compat_${host}`));
    assert.ok(broken.unchecked.some(item=>item.section===`${host}Version`));
  }
  writeFileSync(path.join(home,'config.toml'),`[hosts.${host}]\nhome = ${JSON.stringify(home)}\n`,'utf8');
  assert.ok(buildDoctorVerdict({...report,configuration:configurationStatus(home)}).issues.some(issue=>issue.code===`host_compat_${host}`));
  assert.deepEqual(doctorLaunchFailure(home,host,new BridgeError('launch_command_missing',error.message)),unavailable);
  for(const patch of [{hostHomes:undefined},{hostHomes:{...state.hostHomes,[host]:home}},{pendingSetup:{}},{[`${host}Installed`]:true},{[`${host}Marketplace`]:true}]){
    save(patch);
    assert.deepEqual(doctorLaunchFailure(home,host,error),unavailable);
  }
});

test('双市场安装只略过未登记、未配置且未使用的 Gemini，保留临时缺席和版本故障',async t=>{
  const home=temporary(t),setup={version:1,hostHomes:{claude:home,codex:home},claudeInstalled:true,codexInstalled:true};
  const inspect=async(patch:object)=>{
    writeFileSync(path.join(home,'setup-state.json'),JSON.stringify({...setup,...patch}),'utf8');
    return diagnoseGeminiHost(DEFAULT_CONFIG,home,home,[],async()=>({state:'not_installed',source:'path'}));
  };
  const hosts={claude:versionCompatibility('claude','2.1.332 (Claude Code)'),codex:versionCompatibility('codex','codex-cli 0.166.0')};
  const report={configuration:configurationStatus(home),compatibility:{hosts},geminiHost:await inspect({}),geminiInUse:false};
  assert.equal(report.geminiHost.installed,false);
  assert.equal(buildDoctorVerdict(report).status,'ok');
  const warns=(patch:object)=>buildDoctorVerdict({...report,...patch}).issues.some(issue=>issue.code==='agy_unavailable');
  for(const patch of [{pendingSetup:{}},{disabled:true},{hostHomes:undefined},{codexInstalled:false},
    {agyInstalled:true},{agyDirectory:home},{agyPluginVerified:true},{agyPluginStatus:'removed'},{agySync:{}}])
    assert.ok(warns({geminiHost:await inspect(patch)}));
  assert.ok(warns({geminiInUse:true}));
  assert.ok(warns({bridge:{rooms:[{members:[{host:'agy',enabled:false}]}]}}));
  assert.ok(warns({compatibility:{hosts:{...hosts,claude:{status:'unavailable'}}}}));
  const unverified=buildDoctorVerdict({...report,geminiHost:{enabled:true,state:'unverified',reason:'version_failed'}});
  assert.deepEqual(unverified.unchecked.map(item=>item.section),['gemini']);
  writeConfiguration(home,[{key:'partners.agy.model',value:'gemini-custom'}],'terminal');
  assert.ok(warns({configuration:configurationStatus(home)}));
});

test('中断记录不可读时保留原文件，已核验离线只提供启动协调器的路径',async t=>{
  const home=temporary(t),run=path.join(home,'run'),file=path.join(run,'broker-outage.db');
  mkdirSync(run);
  assert.equal(inspectBrokerOutageLedger(home),undefined);
  writeFileSync(file,'不完整的原始中断记录','utf8');
  const outageLedgerIssue=inspectBrokerOutageLedger(home);
  assert.equal(outageLedgerIssue?.file,file);
  assert.equal(outageLedgerIssue?.kind,'invalid');
  assert.equal(await brokerOutageNotice(home,{host:'codex',peerId:'p',sessionId:'s',pid:100,procStart:'a'}),undefined);
  observeBrokerReachable(home);
  assert.equal(readFileSync(file,'utf8'),'不完整的原始中断记录');
  const offline=buildDoctorVerdict({outageLedgerIssue,broker:{state:'offline'}});
  assert.equal(offline.issues[0]?.command,'nxbridge bootstrap');
  assert.match(offline.issues[0]?.step_zh??'',/不会修复这份中断记录/);
  const serving=buildDoctorVerdict({outageLedgerIssue,broker:{state:'serving',serving:{pid:1}}});
  assert.equal(serving.issues[0]?.command,undefined);
  assert.match(serving.issues[0]?.step_zh??'',/不要删除这个文件/);
});

test('修复只读到不可核验的登记时列出原记录，不给出重复诊断或停止指令',async t=>{
  const home=temporary(t),run=path.join(home,'run'),file=path.join(run,'runtime-100-a.json');
  mkdirSync(run);
  writeFileSync(file,'损坏的运行记录','utf8');
  const legacy=await inspectLegacyBrokers(home,{resources:false});
  assert.equal(legacy.unverified[0]?.record_file,file);
  const result={preview:true,broker:{state:'conflict',lock:{state:'unknown'}},legacy};
  for(const fromDoctor of [false,true]){
    const verdict=buildRepairVerdict(result,{fromDoctor});
    assert.equal(verdict.ok,false);
    assert.equal(verdict.next_command,undefined);
    assert.doesNotMatch(JSON.stringify(verdict),/nxbridge repair|nxbridge doctor|taskkill/);
    assert.ok(verdict.items.some(item=>item.zh.includes(file)));
  }
  const unavailableResource=buildRepairVerdict({...result,legacy:{verified:[],unverified:[{reason:'broker_resource_unverified'}]}});
  assert.doesNotMatch(JSON.stringify(unavailableResource),/归属记录|读取权限/);
});

test('不完整的现存恢复领取不参与准入，普通恢复观测也保留原始记录',async t=>{
  const home=temporary(t),run=path.join(home,'run');
  mkdirSync(run);
  const actor={host:'codex' as const,peerId:'p',sessionId:'s',pid:100,procStart:'generation'};
  await brokerOutageNotice(home,actor,{now:1000});
  const db=new DatabaseSync(path.join(run,'broker-outage.db'));
  try{
    const write=db.prepare('UPDATE outage SET data=? WHERE slot=1'),read=db.prepare('SELECT data FROM outage WHERE slot=1');
    const value=JSON.parse(String(read.get()!.data));
    for(const bad of [{state:undefined},{state:'new_state'},{procStart:''},{pid:0},{at:null}]){
      const raw=JSON.stringify({...value,claim:{...actor,state:'reserved',at:121001,...bad}});
      write.run(raw);
      assert.equal(inspectBrokerOutageLedger(home)?.kind,'invalid');
      observeBrokerReachable(home,122000);
      assert.equal(await brokerOutageNotice(home,actor,{now:123000}),undefined);
      assert.equal(await brokerOutageNotice(home,{...actor,pid:200},{now:123000}),undefined);
      assert.equal(read.get()!.data,raw);
    }
  }finally{db.close();}
});
