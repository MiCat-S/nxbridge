import test from 'node:test';
import assert from 'node:assert/strict';
import {writeFileSync,unlinkSync} from 'node:fs';
import fs from 'node:fs';
import {syncBuiltinESMExports} from 'node:module';
import path from 'node:path';
import {ConfigurationReload} from '../config/config-reload.js';
import {configurationCommand} from '../app/commands/config-command.js';
import {InHostConfiguration} from '../config/config-in-host.js';
import {ensureHome} from '../ipc/home.js';
import {listenBroker} from '../ipc/ipc.js';
import {configurationStatus,loadBridgeConfig,writeConfiguration} from '../config/configuration.js';
import {loadConfig} from '../config/load.js';
import {formatGlobalStatus,formatStatus} from '../integration/mcp/presentation.js';
import { temporary } from './support/temporary.js';
import {fixture,lifecycle} from './support/broker-fixture.js';
import {DEFAULT_CONFIG} from '../config/defaults.js';

test('备用配置写入失败时，终端与窗口都明确告知主配置已生效，不误报协调器离线',async t=>{
  const home=temporary(t),snapshot=path.join(home,'config-last-good.json');
  await ensureHome(home);
  const reload=new ConfigurationReload(home);
  let active=reload.load();
  const apply=()=>reload.apply(()=>{active=reload.load();});
  const server=await listenBroker(home,async method=>{assert.equal(method,'reload');apply();return{reloaded:true};});
  const rename=fs.renameSync;
  const failed=t.mock.method(fs,'renameSync',(...args:Parameters<typeof fs.renameSync>)=>{
    if(args[1]===snapshot)throw Object.assign(Error('隔离备用文件故障'),{code:'EIO'});
    return rename(...args);
  });
  syncBuiltinESMExports();
  try{
    const terminal={origin:{pid:7,procStart:'10',tty:true as const},ancestry:async()=>({ancestors:[{pid:7,parentPid:0,name:'xonsh',startedAt:'10'}],complete:true,reason:'root'})};
    const key='questions.timeout_ms';
    const result=await configurationCommand(home,['set',key,'125'],terminal) as {applied:boolean;backupFailed?:boolean;notice:string};
    assert.equal(active.questionTimeoutMs,125);assert.equal(result.applied,true);assert.equal(result.backupFailed,true);
    const service=new InHostConfiguration(home,Date.now,apply);
    const human=service.human({host:'claude',sessionId:'root',memberId:'one',window:'window'},['set',key,'225']) as {text:string};
    assert.equal(active.questionTimeoutMs,225);assert.equal(loadBridgeConfig(home).questionTimeoutMs,225);
    for(const text of [result.notice,human.text]){
      assert.match(text,/保存成功.*已读取.*有效配置的备份.*写入权限.*nxbridge reload/);
      assert.doesNotMatch(text,/未能连接|离线|隔离备用文件故障/);
    }
    assert.equal(reload.status.problem?.backupFailed,true);
  }finally{failed.mock.restore();syncBuiltinESMExports();await server.close();}
  apply();
  assert.equal(reload.status.problem,undefined);assert.ok(fs.existsSync(snapshot));
});

test('冷启动和热更新保留完整的上次有效配置，同时执行新停用和收紧的权限，修好后解除',t=>{
  const home=temporary(t),file=path.join(home,'config.toml'),snapshot=path.join(home,'config-last-good.json');
  const login=home+path.sep+'work/../login/';
  writeFileSync(file,[
    '[hosts.codex]','home='+JSON.stringify(login),'command=["runner","--token","旧参数秘密"]',
    'args=["--add-dir","work"]','env={ LABEL="旧环境秘密" }',
    '[hosts.claude]','binary="pinned"','[questions]','timeout_ms=125',
    '[partners.agy]','model="model-a"','[collaboration]','completion_wake_limit=2',
  ].join('\n'));
  let now=0;
  const reload=new ConfigurationReload(home,()=>now),good=reload.load();
  assert.equal(good.codexHome,login);
  if(process.platform!=='win32')assert.equal(fs.statSync(snapshot).mode&0o777,0o600);
  const bad=[
    '[hosts.codex]','home='+JSON.stringify(home),'command=["other"]','args=["--listen=新参数秘密"]','env={LABEL="新环境秘密"}',
    '[hosts.claude]','enabled=false','[hosts.agy]','rooms=false',
    '[collaboration]','implicit="never"','subagent_send="deny"','compatibility_wake="strict"','completion_wake_limit=1',
  ].join('\n');
  writeFileSync(file,bad);now+=1001;
  let active=good;
  assert.equal(reload.poll(()=>{active=reload.load();}),'failed');
  const expected={...good,implicit:'never',subagentSend:'deny',compatibilityWake:'strict',completionWakeLimit:1,
    agyRooms:false,enabledHosts:{claude:false,agy:false}};
  assert.deepEqual(active,expected);
  assert.deepEqual(loadConfig(home),expected);
  const cold=new ConfigurationReload(home,()=>now);
  assert.deepEqual(cold.load(),expected);
  const status=configurationStatus(home),problem=status.problem!;
  assert.deepEqual(cold.status.problem,problem);assert.deepEqual(reload.status.problem,problem);
  assert.match(problem.zh,/config\.toml 第 4 行.*hosts\.codex\.args.*--listen.*上次有效配置.*保存/);
  assert.match(problem.en,/config\.toml:4:1.*hosts\.codex\.args.*--listen.*Last valid.*save/);
  assert.doesNotMatch(JSON.stringify([reload.status,status]),/秘密|launch_args_conflict/);
  assert.throws(()=>writeConfiguration(home,[{key:'questions.timeout_ms',value:15}],'terminal'),{code:'invalid_config'});
  assert.equal(fs.readFileSync(file,'utf8'),bad);
  writeFileSync(file,'[hosts.claude]\nenabled=true\n[hosts.codex]\nargs="仍然有误"\n');
  assert.deepEqual(new ConfigurationReload(home).load(),expected,'下一次编辑仍有误时，冷启动也不得放宽已生效的限制');
  writeFileSync(file,'[hosts.codex]\ncommand=["corrected"]\n');now+=1001;
  assert.equal(cold.poll(()=>{active=cold.load();}),'applied');assert.equal(cold.status.error,undefined);
  assert.equal(configurationStatus(home).problem,undefined);assert.deepEqual(active.codexCommand,['corrected']);
  assert.equal(active.implicit,'on-demand');assert.equal(active.codexHome,undefined);
  unlinkSync(file);now+=1001;cold.poll(()=>{cold.load();});
  assert.equal(fs.existsSync(snapshot),false);
});

test('其他配置有误时仍可关闭 T3 自动解除，重启后保留关闭状态，修正前不重新开启',t=>{
  const home=temporary(t),file=path.join(home,'config.toml'),reload=new ConfigurationReload(home);
  writeFileSync(file,'[collaboration]\nt3_auto_unpair=true\n');
  assert.equal(reload.load().t3AutoUnpair,true);
  const invalid='[questions]\ntimeout_ms=-1\n';
  writeFileSync(file,invalid);
  assert.equal(reload.load().t3AutoUnpair,true,'未指定时沿用上次有效设置');
  writeFileSync(file,invalid+'[collaboration]\nt3_auto_unpair=false\n');
  assert.equal(reload.load().t3AutoUnpair,false);
  assert.equal(reload.status.problem?.code,'config_error');
  writeFileSync(file,invalid+'[collaboration]\nt3_auto_unpair=true\n');
  const restarted=new ConfigurationReload(home);
  assert.equal(restarted.load().t3AutoUnpair,false);
  writeFileSync(file,'[collaboration]\nt3_auto_unpair=true\n');
  assert.equal(restarted.load().t3AutoUnpair,true);
});

test('没有完整快照时独立保留两层的有效项，损坏字段不阻止后续停用设置',t=>{
  const home=temporary(t),user=path.join(home,'config.toml'),managed=path.join(home,'config.managed.toml');
  writeFileSync(managed,'[hosts.claude]\nbinary="managed"\n[questions]\ntimeout_ms=72\n');
  writeFileSync(user,[
    '\ufeff[hosts.codex]','command=["pinned"]','args=[','enabled=false',
    '[hosts.claude.env]','CODEX_HOME="环境秘密"','[hosts.agy]','enabled=false',
    '[collaboration]','implicit="never"','[questions]','timeout_ms=-1',
  ].join('\r\n'));
  const reload=new ConfigurationReload(home),active=reload.load();
  assert.deepEqual(active.codexCommand,['pinned']);assert.equal(active.codexArgs,undefined);
  assert.deepEqual(active.enabledHosts,{codex:false,agy:false});assert.equal(active.implicit,'never');
  assert.equal(active.claudeBinary,'managed');assert.equal(active.claudeEnv,undefined);
  assert.equal(active.questionTimeoutMs,72);assert.equal(fs.existsSync(path.join(home,'config-last-good.json')),false);
  const status=configurationStatus(home);assert.match(status.problem!.zh,/config\.toml 第 3 行.*hosts\.codex\.args.*默认值/);
  assert.match(status.problem!.en,/Valid settings.*defaults/);assert.doesNotMatch(JSON.stringify(status),/环境秘密/);
  writeFileSync(path.join(home,'config-last-good.json'),JSON.stringify({version:1,config:{version:1,codexCommand:['incomplete']}}));
  assert.deepEqual(loadConfig(home),active,'不完整的快照不能覆盖有效的启动入口');
  writeFileSync(user,'[hosts.claude.env]\nOK="秘密"\nCLAUDE_CONFIG_DIR="秘密"\n');
  const next=configurationStatus(home).problem!;
  for(const text of [next.zh,next.en]){
    assert.match(text,/config\.toml(?: 第 3 行|:3:1).*hosts\.claude\.env.*CLAUDE_CONFIG_DIR.*hosts\.claude\.home/);
    assert.doesNotMatch(text,/秘密/);
  }
});

test('用户状态立即给出一行可操作的配置错误，修好后不再出现',async t=>{
  const {broker}=fixture(t),file=path.join(broker.home,'config.toml');
  t.mock.method(broker,'pump',async()=>{});
  const actor={host:'codex' as const,sessionId:'x',callId:'status'};
  writeFileSync(file,'[hosts.claude]\nargs=["--resume=秘密"]\n');
  await assert.rejects(broker.dispatch('reload',{}),{code:'invalid_config'});
  const raw=broker.status(actor) as {problems:{owner:string;code:string;quiet?:boolean;en:string}[];status_bar:{user?:string}};
  const problems=raw.problems.filter(row=>row.code==='config_error');
  assert.equal(problems.length,1);assert.equal(problems[0]!.owner,'user');assert.notEqual(problems[0]!.quiet,true);
  assert.match(problems[0]!.en,/--resume/);assert.match(raw.status_bar.user!,/--resume/);
  for(const shown of [formatStatus(raw),formatGlobalStatus(broker.status())]){
    assert.equal(shown.split('hosts.claude.args').length,2);
    assert.match(shown,/config\.toml 第 2 行.*--resume/);assert.doesNotMatch(shown,/秘密|launch_args_conflict/);
  }
  writeFileSync(file,'[hosts.claude]\nargs=[]\n');await broker.dispatch('reload',{});
  assert.doesNotMatch(formatStatus(broker.status(actor)),/hosts\.claude\.args/);
  assert.doesNotMatch(formatGlobalStatus(broker.status()),/hosts\.claude\.args/);
});

test('手写配置新增、半写、修正和删除可热读取；解析失败保留最后有效配置且不重复报错',t=>{
  const home=temporary(t),file=path.join(home,'config.toml');let now=0,config=loadBridgeConfig(home),applies=0;
  const reload=new ConfigurationReload(home,()=>now),poll=()=>{now+=1001;return reload.poll(()=>{const latest=loadBridgeConfig(home);config=latest;applies++;});};
  assert.equal(poll(),'unchanged');writeFileSync(file,'[hosts.codex]\nbinary="/first"\n','utf8');assert.equal(poll(),'applied');assert.equal(config.codexBinary,'/first');
  writeFileSync(file,'[hosts.codex]\nbinary="','utf8');assert.equal(poll(),'failed');assert.equal(config.codexBinary,'/first');assert.ok(reload.status.error);assert.equal(poll(),'unchanged');assert.equal(applies,1);
  writeFileSync(file,'[hosts.codex]\nbinary="/second-newer"\n','utf8');assert.equal(poll(),'applied');assert.equal(config.codexBinary,'/second-newer');assert.equal(reload.status.error,undefined);
  unlinkSync(file);assert.equal(poll(),'applied');assert.equal(config.codexBinary,undefined);assert.equal(applies,3);
  now-=60_000;writeFileSync(file,'[hosts.codex]\nbinary="/after-clock-change"\n','utf8');
  assert.equal(poll(),'applied');assert.equal(config.codexBinary,'/after-clock-change');
});

test('配置签名暂时不可读时保留状态，构造和主动应用也可等待探测恢复',t=>{
  const home=temporary(t),file=path.join(home,'config.toml'),stat=fs.statSync;
  let blocked=true,now=0;
  t.mock.method(fs,'statSync',(...args:Parameters<typeof fs.statSync>)=>{
    if(blocked&&args[0]===file)throw Object.assign(new Error('暂时无法读取配置元数据'),{code:'EACCES'});
    return stat(...args);
  });
  syncBuiltinESMExports();t.after(()=>{t.mock.reset();syncBuiltinESMExports();});
  const reload=new ConfigurationReload(home,()=>now),poll=(apply:()=>void)=>{now+=1001;return reload.poll(apply);};
  assert.match(reload.status.error!,/读取配置元数据/);
  assert.equal(poll(()=>assert.fail('签名不可读期间不应用配置')),'unchanged');
  blocked=false;assert.equal(poll(()=>{}),'applied');assert.equal(reload.status.error,undefined);
  blocked=true;assert.equal(poll(()=>assert.fail('签名不可读期间不应用配置')),'failed');
  assert.equal(poll(()=>assert.fail('签名不可读期间不应用配置')),'unchanged');
  assert.throws(()=>reload.apply(()=>{throw Error('直接应用失败');}),/直接应用失败/);
  reload.apply(()=>{});assert.equal(reload.status.appliedAt,now);assert.match(reload.status.error!,/读取配置元数据/);
  blocked=false;assert.equal(poll(()=>{}),'applied');assert.equal(reload.status.error,undefined);
});

test('热重载仅在两个 TOML 都不存在时观察旧 JSON',t=>{
  const home=temporary(t),file=path.join(home,'config.toml'),legacy=path.join(home,'config.json');let now=0,current:string|undefined;
  writeFileSync(file,'[hosts.codex]\nbinary="/toml"\n','utf8');
  const reload=new ConfigurationReload(home,()=>now),poll=()=>{now+=1001;return reload.poll(()=>{current=loadBridgeConfig(home).codexBinary;});};
  writeFileSync(legacy,JSON.stringify({codexBinary:'/legacy'}),'utf8');
  assert.equal(poll(),'unchanged');
  unlinkSync(file);assert.equal(poll(),'applied');assert.equal(current,'/legacy');
});

test('配置正文暂时不可读时同一版本可重试，读取期间写入的新版本也会在下一轮应用',t=>{
  const home=temporary(t),file=path.join(home,'config.toml');let now=0,current:string|undefined;
  const reload=new ConfigurationReload(home,()=>now),poll=(apply:()=>void)=>{now+=1001;return reload.poll(apply);};
  const unavailable=()=>{throw Object.assign(new Error('配置暂时不可读'),{code:'EBUSY'});};
  writeFileSync(file,'[hosts.codex]\nbinary="/first"\n','utf8');
  assert.equal(poll(unavailable),'failed');assert.equal(poll(unavailable),'unchanged');
  assert.equal(poll(()=>{
    current=loadBridgeConfig(home).codexBinary;
    writeFileSync(file,'[hosts.codex]\nbinary="/second-new-version"\n','utf8');
  }),'applied');
  assert.equal(current,'/first');
  assert.equal(poll(()=>{current=loadBridgeConfig(home).codexBinary;}),'applied');
  assert.equal(current,'/second-new-version');assert.equal(reload.status.error,undefined);
  reload.apply(()=>{
    current=loadBridgeConfig(home).codexBinary;
    writeFileSync(file,'[hosts.codex]\nbinary="/third"\n','utf8');
  });
  assert.equal(current,'/second-new-version');
  assert.equal(poll(()=>{current=loadBridgeConfig(home).codexBinary;}),'applied');
  assert.equal(current,'/third');
});

test('元数据变化只刷新观察，原时间戳下的正文改动仍重载，主动重载不受内容相等限制',async t=>{
  let now=0;t.mock.method(Date,'now',()=>now);
  const f=fixture(t),file=path.join(f.broker.home,'config.json');
  const initial={...DEFAULT_CONFIG,implicit:'never',codexBinary:'/first',claudeBinary:process.execPath};
  writeFileSync(file,JSON.stringify(initial),'utf8');
  const pump=t.mock.method(f.broker,'pump',async()=>{}),inputs=t.mock.method(lifecycle(f.broker),'launchInputsChanged');
  await f.broker.dispatch('reload',{});await Promise.resolve();
  const baselineInputs=inputs.mock.callCount(),baselinePumps=pump.mock.callCount(),stat=fs.statSync,modified=stat(file).mtimeMs;
  let ctime=0;
  t.mock.method(fs,'statSync',(...args:Parameters<typeof fs.statSync>)=>{
    const value=stat(...args);
    if(value&&args[0]===file&&typeof value.ctimeMs==='number'&&typeof value.mtimeMs==='number'){
      value.ctimeMs+=ctime;value.mtimeMs=modified;
    }
    return value;
  });
  syncBuiltinESMExports();t.after(()=>{t.mock.reset();syncBuiltinESMExports();});
  const poll=async()=>{now+=1001;(f.broker as unknown as {schedulePairedRecoveries():unknown}).schedulePairedRecoveries();await Promise.resolve();};
  ctime++;await poll();
  assert.equal(inputs.mock.callCount(),baselineInputs);assert.equal(pump.mock.callCount(),baselinePumps);
  assert.equal(f.store.events().filter(event=>event.type==='configuration.reload.applied').length,0);
  writeFileSync(file,JSON.stringify({...initial,codexBinary:'/other'}),'utf8');ctime++;await poll();
  assert.equal(inputs.mock.callCount(),baselineInputs+1);assert.equal(pump.mock.callCount(),baselinePumps+1);
  assert.equal(f.store.events().filter(event=>event.type==='configuration.reload.applied').length,1);
  await f.broker.dispatch('reload',{});await Promise.resolve();
  assert.equal(inputs.mock.callCount(),baselineInputs+2);assert.equal(pump.mock.callCount(),baselinePumps+2);
  writeFileSync(file,'{','utf8');ctime++;await poll();
  assert.equal(f.store.events().filter(event=>event.type==='configuration.reload.failed').length,1);
  writeFileSync(file,JSON.stringify({...initial,codexBinary:'/other'}),'utf8');ctime++;await poll();
  assert.equal(inputs.mock.callCount(),baselineInputs+2);assert.equal(pump.mock.callCount(),baselinePumps+2);
  assert.equal(f.store.events().filter(event=>event.type==='configuration.reload.recovered').length,1);
});

test('无内容变化的观察清除已恢复的解析错误，但不伪造新的应用时间',t=>{
  const home=temporary(t),file=path.join(home,'config.toml');let now=0;
  const reload=new ConfigurationReload(home,()=>now),poll=(apply:()=>void|boolean)=>{now+=1001;return reload.poll(apply);};
  writeFileSync(file,'implicit="never"\n','utf8');assert.equal(poll(()=>{}),'applied');const appliedAt=reload.status.appliedAt;
  writeFileSync(file,'implicit="','utf8');assert.equal(poll(()=>{loadBridgeConfig(home);}),'failed');assert.ok(reload.status.error);
  writeFileSync(file,'implicit="never"\n','utf8');assert.equal(poll(()=>false),'unchanged');
  assert.equal(reload.status.error,undefined);assert.equal(reload.status.appliedAt,appliedAt);
});
