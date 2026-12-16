import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import {homedir} from 'node:os';
import { parse } from 'smol-toml';
import { configurationStatus, ensureConfiguration, loadBridgeConfig, readConfiguration, writeConfiguration } from '../config/configuration.js';
import { configurationCommand, requireConfigurationTerminal } from '../app/commands/config-command.js';
import {loadConfig} from '../config/load.js';
import {assertLaunchArgs,expandHomePath} from '../config/launch-options.js';
import {DEFAULT_CONFIG,DEFAULT_RETENTION} from '../config/defaults.js';
import { temporary } from './support/temporary.js';

test('旧 JSON 只读兼容，明确保存才迁移已知项，原备份保留且不创建用户 TOML',t=>{
  const home=temporary(t),legacy=path.join(home,'config.json'),raw='\ufeff{ "questionTimeoutMs": 42, "codexCommand": ["包装器", ""], "retention": {"maxEvents": 20}, "custom": "秘密" }\r\n';
  writeFileSync(legacy,raw,'utf8');
  assert.equal(loadConfig(home).questionTimeoutMs,42);assert.equal(existsSync(path.join(home,'config.managed.toml')),false);
  const before=configurationStatus(home);assert.equal(before.entries.find(item=>item.key==='questions.timeout_ms')!.source,'legacy-json');assert.doesNotMatch(JSON.stringify(before),/秘密/);
  ensureConfiguration(home);
  assert.equal(readFileSync(legacy,'utf8'),raw);assert.equal(existsSync(path.join(home,'config.toml')),false);
  assert.equal(loadConfig(home).retention!.maxEvents,20);assert.equal(loadConfig(home).retention!.logBackups,DEFAULT_RETENTION.logBackups);
  assert.deepEqual(loadConfig(home).codexCommand,['包装器','']);
  const status=configurationStatus(home);assert.equal(status.source,'toml');assert.equal(status.entries.find(item=>item.key==='questions.timeout_ms')!.source,'managed-toml');assert.equal((status.lastChange as any).migrated,true);
  assert.equal(readConfiguration(home).document.custom,undefined);
  const fresh=temporary(t);ensureConfiguration(fresh);assert.equal(configurationStatus(fresh).entries.find(item=>item.key==='questions.timeout_ms')!.source,'default');assert.equal(loadConfig(fresh).questionTimeoutMs,DEFAULT_CONFIG.questionTimeoutMs);
});

test('用户 TOML 优先，BOM、CRLF、多行字符串和注释原字节保留，覆盖项拒绝自动改写',t=>{
  const home=temporary(t),user=path.join(home,'config.toml');
  writeConfiguration(home,[{key:'questions.timeout_ms',value:100},{key:'retention.max_events',value:15}],'setup');
  const source=Buffer.from('\ufeff# 用户备注\r\nnote = """\r\n# 字符串里的注释\r\n[questions]\r\ntimeout_ms = 999\r\n"""\r\n[questions]\r\n# 超时\r\ntimeout_ms = 25 # 保留尾注\r\n','utf8');writeFileSync(user,source);
  const status=configurationStatus(home),entry=status.entries.find(item=>item.key==='questions.timeout_ms')!;
  assert.equal(loadConfig(home).questionTimeoutMs,25);assert.equal(entry.source,'user-toml');assert.equal(entry.editable,false);assert.equal(entry.shadowed,100);
  for(const value of [50,undefined])assert.throws(()=>writeConfiguration(home,[{key:'questions.timeout_ms',value}],'terminal'),error=>(error as any).code==='config_user_override'&&(error as Error).message.includes('config.toml:9:1'));
  writeConfiguration(home,[{key:'retention.max_events',value:35}],'terminal');assert.equal(loadConfig(home).retention!.maxEvents,35);
  assert.deepEqual(readFileSync(user),source);assert.equal(existsSync(path.join(home,'config.json')),false);
  const mixed=Buffer.from('note="""\n合法多行\n"""\r\n[questions]\ntimeout_ms=12\r\n');writeFileSync(user,mixed);writeConfiguration(home,[{key:'retention.log_backups',value:3}],'terminal');assert.deepEqual(readFileSync(user),mixed);
});

test('旁观唤醒的时间和条数使用现有配置读写，缺省为三十分钟或七条',t=>{
  const home=temporary(t),minutes='collaboration.passive_wake_minutes',messages='collaboration.passive_wake_messages';
  const defaults=loadConfig(home);
  assert.equal(defaults.passiveWakeMinutes,30);
  assert.equal(defaults.passiveWakeMessages,7);
  writeConfiguration(home,[{key:minutes,value:45},{key:messages,value:9}],'terminal');
  const configured=loadConfig(home);
  assert.equal(configured.passiveWakeMinutes,45);
  assert.equal(configured.passiveWakeMessages,9);
  for(const key of [minutes,messages])for(const value of [0,-1,1.5])
    assert.throws(()=>writeConfiguration(home,[{key,value}],'terminal'),{code:'invalid_config'});
});

test('任一 TOML 无效时严格入口不回退、不写入，运行入口也不复活旧 JSON，错误定位但不暴露值',t=>{
  for(const filename of ['config.toml','config.managed.toml']){
    const home=temporary(t),file=path.join(home,filename),legacy=path.join(home,'config.json');
    writeFileSync(legacy,'{"questionTimeoutMs":99}','utf8');
    for(const raw of ['[questions]\ntimeout_ms = "秘密未闭合\n','[questions]\ntimeout_ms = "秘密类型错误"\n']){
      writeFileSync(file,raw,'utf8');
      assert.throws(()=>loadBridgeConfig(home),error=>{assert.match((error as Error).message,/config(?:\.managed)?\.toml:2:\d+/);assert.doesNotMatch((error as Error).message,/秘密/);return(error as any).code==='invalid_config';});
      assert.equal(loadConfig(home).questionTimeoutMs,DEFAULT_CONFIG.questionTimeoutMs);
      const problem=configurationStatus(home).problem!;
      assert.match(problem.zh,/config(?:\.managed)?\.toml 第 2 行.*questions\.timeout_ms/);
      assert.match(problem.en,/config(?:\.managed)?\.toml:2:\d+.*questions\.timeout_ms/);
      assert.doesNotMatch(problem.zh+problem.en,/秘密/);
      assert.throws(()=>writeConfiguration(home,[{key:'retention.max_events',value:5}],'terminal'));
      assert.equal(readFileSync(file,'utf8'),raw);assert.equal(existsSync(path.join(home,'config-last-change.json')),false);
    }
  }
  const home=temporary(t);writeFileSync(path.join(home,'config.json'),'{无效但已被 TOML 取代','utf8');writeFileSync(path.join(home,'config.toml'),'[questions]\ntimeout_ms=8\n','utf8');assert.equal(loadConfig(home).questionTimeoutMs,8);
});

test('新增、扩展和删除嵌套启动命令，展示隐藏常见秘密参数，修改记录不保存值',t=>{
  const home=temporary(t),file=path.join(home,'config.managed.toml'),key='hosts.codex.command';
  writeConfiguration(home,[{key,value:['包装器','参数 空格','']}],'terminal');assert.deepEqual(loadConfig(home).codexCommand,['包装器','参数 空格','']);
  const command=['包装器','参数 空格','','--token','测试秘密','--api-key=另一个秘密','--auth-token','第三个秘密'];writeConfiguration(home,[{key,value:command}],'terminal');assert.deepEqual(loadConfig(home).codexCommand,command);
  const status=configurationStatus(home),shown=JSON.stringify(status);assert.doesNotMatch(shown,/测试秘密|另一个秘密|第三个秘密/);assert.match(shown,/已隐藏/);
  const audit=JSON.parse(readFileSync(path.join(home,'config-last-change.json'),'utf8'));assert.deepEqual(Object.keys(audit).sort(),['at','keys','migrated','origin']);assert.deepEqual(audit.keys,[key]);assert.equal(audit.origin,'terminal');
  const snapshot=readFileSync(file,'utf8');assert.equal(writeConfiguration(home,[{key,value:command}],'terminal').changed,false);assert.equal(readFileSync(file,'utf8'),snapshot);
  writeConfiguration(home,[{key}],'terminal');assert.equal(loadConfig(home).codexCommand,undefined);assert.equal((parse(readFileSync(file,'utf8')) as any).schema_version,1);
});

test('三种宿主分别读取路径、会话参数和环境表，手写表整表覆盖，空表也不继承托管变量',t=>{
  const home=temporary(t),file=path.join(home,'config.toml'),env={SHARED:'托管秘密',EXTRA:'旧秘密'};
  const hosts=['claude','codex','agy'] as const;
  const edits=hosts.map(host=>({key:'hosts.'+host+'.env',value:env}));
  writeConfiguration(home,edits,'terminal');
  assert.equal(writeConfiguration(home,edits,'terminal').changed,false);
  const user=[
    '[hosts.claude]','home = "~/.claude-work"','binary = "~/bin/claude"',
    'command = ["~/bin/runner", "~/按原样传入"]','args = ["--add-dir", "~/保持原样"]',
    '[hosts.claude.env]','SHARED = "用户秘密"','EMPTY = ""',
    '[hosts.codex]','home = "~/.codex-link"','command = ["node", "工具.js"]',
    'args = ["-c", "some_feature=true"]','env = {}',
    '[hosts.agy]','binary = "~/bin/agy"','args = ["--log-file", "含 空格.log"]',
  ].join('\n');
  writeFileSync(file,user,'utf8');
  const config=loadConfig(home),status=configurationStatus(home);
  assert.equal(config.claudeHome,path.join(homedir(),'.claude-work'));
  assert.equal(config.codexHome,path.join(homedir(),'.codex-link'));
  assert.equal(config.claudeBinary,path.join(homedir(),'bin')+'/claude');
  assert.equal(config.agyBinary,path.join(homedir(),'bin')+'/agy');
  assert.deepEqual(config.claudeCommand,[path.join(homedir(),'bin')+'/runner','~/按原样传入']);
  assert.deepEqual(config.codexCommand,['node','工具.js']);
  assert.deepEqual(config.claudeArgs,['--add-dir','~/保持原样']);
  assert.deepEqual(config.codexArgs,['-c','some_feature=true']);
  assert.deepEqual(config.agyArgs,['--log-file','含 空格.log']);
  assert.deepEqual(config.claudeEnv,{SHARED:'用户秘密',EMPTY:''});
  assert.deepEqual(config.codexEnv,{});
  assert.deepEqual(config.agyEnv,env);
  assert.deepEqual(status.warnings,[]);
  assert.doesNotMatch(JSON.stringify(status),/秘密/);
  const entry=status.entries.find(entry=>entry.key==='hosts.claude.env')!;
  assert.deepEqual(entry.value,{SHARED:'[已隐藏]',EMPTY:'[已隐藏]'});
  assert.deepEqual(entry.shadowed,{SHARED:'[已隐藏]',EXTRA:'[已隐藏]'});
  assert.throws(()=>writeConfiguration(home,[{key:'hosts.codex.env'}],'terminal'),{code:'config_user_override'});
  writeConfiguration(home,[{key:'hosts.agy.env'}],'terminal');
  assert.equal(loadConfig(home).agyEnv,undefined);assert.equal(readFileSync(file,'utf8'),user);
});

test('宿主目录仅接受绝对路径和首段 ~，保留链接后的 ..、分隔符和末尾斜杠',t=>{
  const home=temporary(t),literal=home+path.sep+'link/../account//';
  assert.equal(expandHomePath('~',{HOME:home,USERPROFILE:home}),home);
  assert.equal(expandHomePath('~/link/../account//',{HOME:home,USERPROFILE:home}),literal);
  for(const host of ['claude','codex'] as const){
    const key='hosts.'+host+'.home';
    for(const value of ['.','../login','relative/path','~other','C:relative',...(process.platform==='win32'?['\\relative','/relative']:[])])
      assert.throws(()=>writeConfiguration(home,[{key,value}],'terminal'),error=>{
        assert.match(String(error),/绝对路径/);assert.doesNotMatch(String(error),/managed\.toml/);return true;
      });
    writeConfiguration(home,[{key,value:literal}],'terminal');
    assert.equal(loadConfig(home)[`${host}Home` as const],literal);
    writeConfiguration(home,[{key,value:'~/link/../account//'}],'terminal');
    assert.equal(loadConfig(home)[`${host}Home` as const],homedir()+path.sep+'link/../account//');
  }
});

test('Codex 仅为已知选项识别分开的值，未知选项可用等号传值，保留项指出实际参数',t=>{
  const home=temporary(t),key='hosts.codex.args';
  const args=['--color','never','--add-dir','folder','--future=value','-c','profiles.work.personality="pragmatic"','-c','profiles."a.b".personality="friendly"'];
  writeConfiguration(home,[{key,value:args}],'terminal');assert.deepEqual(loadConfig(home).codexArgs,args);
  for(const [value,expected] of [
    [['--future','秘密'],/--future=<值>/],[['--color'],/--color/],
    [['--listen=秘密'],/--listen/],[['--config','approval_policy=秘密'],/approval_policy/],
  ] as const)assert.throws(()=>writeConfiguration(home,[{key,value}],'terminal'),error=>{
    assert.match(String(error),/hosts\.codex\.args/);assert.match(String(error),expected);
    assert.doesNotMatch(String(error),/launch_args_conflict|managed\.toml|秘密/);return true;
  });
});

test('Codex 会话参数不能用配置档间接改掉托管项，程序前缀仍可用包装器自己的配置档',t=>{
  const home=temporary(t),key='hosts.codex.args';
  const wrapper=['custom-program','--profile','account','-p','wrapper-value'];
  writeConfiguration(home,[{key:'hosts.codex.command',value:wrapper}],'terminal');
  assert.deepEqual(loadConfig(home).codexCommand,wrapper);
  for(const args of [
    ['-p','秘密'],['-p秘密'],['-p=秘密'],['--profile','秘密'],['--profile=秘密'],
    ['-c','profile="秘密"'],['-cprofile=秘密'],['-c=profile=秘密'],['--config',' "profile" = "秘密"'],
    ['--config=profiles.秘密.approval_policy="never"'],['-c','profiles."秘密".sandbox_mode="read-only"'],
    ['-c','profiles."私.密".model="秘密"'],['--config=profiles."秘密=档位".approval_policy="never"'],
    ['-c','profiles.秘密.model="x"'],['-c','profiles.秘密={approval_policy="never"}'],['-c','profiles={秘密={}}'],
  ]){
    assert.throws(()=>assertLaunchArgs('codex',args),{code:'launch_args_conflict'});
    assert.throws(()=>writeConfiguration(home,[{key,value:args}],'terminal'),error=>{
      assert.match(String(error),/hosts\.codex\.args.*(?:-p|profile|approval_policy|sandbox_mode|model)/);
      assert.doesNotMatch(String(error),/秘密/);return (error as any).code==='invalid_config';
    });
  }
  assert.deepEqual(loadConfig(home).codexCommand,wrapper);
  assert.equal(loadConfig(home).codexArgs,undefined);
});

test('Claude 的内联设置保留普通环境和配置，拒绝保留变量且不回显值',t=>{
  const home=temporary(t),key='hosts.claude.args';
  for(const args of [['--settings','{"env":{"CLAUDE_CONFIG_DIR":"秘密"}}'],['--settings={"env":{"NXBRIDGE_HOME":"秘密"}}']])
    assert.throws(()=>writeConfiguration(home,[{key,value:args}],'terminal'),error=>{
      assert.match(String(error),/hosts\.claude\.args.*--settings.*env.*(?:CLAUDE_CONFIG_DIR|NXBRIDGE_HOME)/);
      assert.doesNotMatch(String(error),/秘密/);return (error as any).code==='invalid_config';
    });
  for(const args of [['--settings','{"env":{"LABEL":"普通值"},"permissions":{"allow":["Read"]}}'],['--settings=relative-settings.json']]){
    writeConfiguration(home,[{key,value:args}],'terminal');
    assert.deepEqual(loadConfig(home).claudeArgs,args);
  }
});

test('启动配置拒绝非法字符串、保留环境变量和会话控制冲突，错误不回显参数值',t=>{
  const home=temporary(t),file=path.join(home,'config.toml');
  const invalid=(key:string,value:unknown)=>assert.throws(()=>writeConfiguration(home,[{key,value}],'terminal'),error=>{
    assert.doesNotMatch(String(error),/秘密/);
    return (error as any).code==='invalid_config'&&String(error).includes(key);
  });
  const env='hosts.agy.env';
  for(const name of ['1BAD','FOO.BAR','bad-name','nxbridge_X','Home','UserProfile','PWD','CodeX_Home','CODEX_MANAGED_PACKAGE_ROOT','codex_managed_by_npm','CLAUDE_CONFIG_DIR','__proto__'])
    invalid(env,{[name]:'秘密'});
  for(const value of ['秘密',[],{A:23},{A:['秘密']},{A:'秘密\0'},{A:{B:'秘密'}}])invalid(env,value);
  if(process.platform==='win32')invalid(env,{EXAMPLE:'秘密',Example:'秘密'});
  invalid('hosts.claude.home','秘密\0');
  invalid('hosts.codex.binary','\0秘密');
  invalid('hosts.agy.command',['runner','秘密\0']);
  invalid('hosts.claude.args',['--add-dir','秘密\0']);
  invalid('hosts.agy.args',Array(65).fill('--verbose'));
  const conflicts={
    claude:[['--resume=秘密'],['--bg'],['-p'],['--model','秘密'],['--fork-session'],['--permission-mode','秘密'],['--settings','--bg']],
    codex:[['app-server'],['--listen=秘密'],['-m秘密'],['-c','approval_policy=秘密'],['--config=features.plugins=秘密'],
      ['-cpermissions.nxbridge_bootstrap.network.enabled=秘密'],['--disable','plugins'],['--config','model_provider=秘密'],['--']],
    agy:[['acp'],['--add-dir=秘密'],['--conversation','秘密'],['--remote-agent'],['--dangerously-skip-permissions'],['--login'],['-r'],['--resume'],['--effort','秘密'],['-i'],['--prompt-interactive']],
  };
  for(const host of ['claude','codex','agy'] as const)for(const args of [...conflicts[host],['秘密']]){
    invalid('hosts.'+host+'.args',args);
    assert.throws(()=>assertLaunchArgs(host,args),error=>{
      assert.doesNotMatch(String(error),/秘密/);
      return (error as NodeJS.ErrnoException).code==='launch_args_conflict';
    });
  }
  assert.equal(existsSync(path.join(home,'config.managed.toml')),false);
  writeFileSync(file,'[hosts.claude.env]\nOK="秘密"\nCODEX_HOME="秘密"\n','utf8');
  assert.throws(()=>loadBridgeConfig(home),error=>{
    assert.match(String(error),/config\.toml:3:1.*hosts\.claude\.env.*CODEX_HOME/);
    assert.doesNotMatch(String(error),/秘密/);return true;
  });
});

test('未知项逻辑保留，带点的字面键不会冒充已知路径，诊断只输出键名',t=>{
  const home=temporary(t),managed=path.join(home,'config.managed.toml'),user=path.join(home,'config.toml');
  writeFileSync(managed,'"questions.timeout_ms" = "未知秘密"\ncustom = { value = "附加秘密" }\nlarge = 9223372036854775807\n[questions]\ntimeout_ms=9\n','utf8');
  writeFileSync(user,'"questions.timeout_ms" = "用户秘密"\n','utf8');
  assert.equal(loadConfig(home).questionTimeoutMs,9);const status=configurationStatus(home);assert.equal(status.warnings.length,4);assert.doesNotMatch(JSON.stringify(status),/未知秘密|附加秘密|用户秘密|9223372036854775807/);assert.match(status.warnings.join('\n'),/"questions.timeout_ms"/);
  writeConfiguration(home,[{key:'questions.timeout_ms',value:20}],'terminal');const document=parse(readFileSync(managed,'utf8'),{integersAsBigInt:'asNeeded'});assert.equal(document['questions.timeout_ms'],'未知秘密');assert.equal(document.large,9223372036854775807n);assert.equal((document.custom as any).value,'附加秘密');assert.equal(loadConfig(home).questionTimeoutMs,20);
});

test('端点与启动参数脱敏只影响展示，用户覆盖和托管原值继续用于启动',t=>{
  const home=temporary(t),user=path.join(home,'config.toml'),key='hosts.codex.endpoint';
  const managed='wss://hide-managed:hide-pass@managed.invalid/rpc?Token=hide-query&region=east';
  const endpoint='wss://hide-user:hide-user-pass@active.invalid/rpc?%61ccess_token=hide-active&region=west';
  const command=['env','CUSTOM=hide-env','wrapper','-H','Authorization: Bearer hide-header','-HX-Api-Key: hide-inline',
    '--header=Cookie: session=hide-cookie','--proxy','http://proxy:hide-proxy@proxy.invalid:8080',
    '--client-secret=hide-client','--apikey=hide-compact','-c','http_headers={"X-Custom":"hide-config"}','-c','model=keep-model',
    '--settings','{"env":{"NAME":"hide-settings"}}','--flag','keep-value'];
  writeConfiguration(home,[{key,value:managed},{key:'hosts.codex.command',value:command}],'terminal');
  writeFileSync(user,'[hosts.codex]\nendpoint='+JSON.stringify(endpoint)+'\n','utf8');
  assert.equal(loadConfig(home).codexEndpoint,endpoint);assert.deepEqual(loadConfig(home).codexCommand,command);
  const entries=configurationStatus(home).entries,display=JSON.stringify(entries);
  assert.doesNotMatch(display,/hide-/);
  for(const visible of ['active.invalid/rpc','managed.invalid/rpc','region=west','region=east','model=keep-model','keep-value'])assert.ok(display.includes(visible),visible);
});

test('非法值、未知键、批内无效项与版本修改在迁移前拒绝，旧 retention 形状保持严格验证',t=>{
  const home=temporary(t),legacy=path.join(home,'config.json'),raw='{"questionTimeoutMs":100}';writeFileSync(legacy,raw,'utf8');
  for(const edit of [{key:'questions.timeout_ms',value:0},{key:'questions.timeout_ms',value:2147483648},{key:'retention.log_backups',value:11},{key:'hosts.codex.command',value:[]},{key:'hosts.codex.home',value:4},{key:'questions.typo',value:1},{key:'schema_version',value:1}])assert.throws(()=>writeConfiguration(home,[{key:'retention.max_events',value:5},edit],'terminal'));
  assert.equal(readFileSync(legacy,'utf8'),raw);assert.equal(existsSync(path.join(home,'config.managed.toml')),false);assert.equal(existsSync(path.join(home,'config-last-change.json')),false);
  for(const value of [5,null,[]]){writeFileSync(legacy,JSON.stringify({retention:value}),'utf8');assert.throws(()=>loadBridgeConfig(home),/retention/);}
  writeFileSync(path.join(home,'config.toml'),'questions=2026-11-01\n','utf8');assert.throws(()=>loadBridgeConfig(home),/questions 必须是 TOML 表/);
});

test('配置写入口复用终端来源校验，允许自定义 shell，拒绝非交互、宿主父链和查询失败',async()=>{
  const caller={pid:7,parentPid:6,name:'node.exe',startedAt:'10'},shell={pid:6,parentPid:0,name:'xonsh',startedAt:'1'};
  const terminal={origin:{pid:caller.pid,procStart:caller.startedAt,tty:true as const},ancestry:async()=>({ancestors:[caller,shell],complete:true,reason:'root'})};
  await requireConfigurationTerminal(terminal);
  await assert.rejects(requireConfigurationTerminal({...terminal,origin:undefined}),{code:'config_terminal_required'});
  await assert.rejects(requireConfigurationTerminal({...terminal,ancestry:async()=>({ancestors:[caller,{...shell,name:'codex.exe'}],complete:true,reason:'root'})}),{code:'config_terminal_required'});
  await assert.rejects(requireConfigurationTerminal({...terminal,ancestry:async()=>{throw Error('进程查询失败');}}),{code:'config_terminal_required'});
});

test('CLI 读入口返回来源与隐藏值，非法语法或宿主写入不生成配置文件',async t=>{
  const home=temporary(t);
  assert.equal((await configurationCommand(home,['get','questions.timeout_ms']) as any).source,'default');
  assert.ok((await configurationCommand(home,['list']) as any).entries.length>10);
  for(const args of [[],['list','多余'],['set','questions.timeout_ms'],['get','typo'],['unset','schema_version','多余']])await assert.rejects(configurationCommand(home,args));
  const terminal={origin:{pid:7,procStart:'10',tty:true as const},ancestry:async()=>({ancestors:[{pid:7,parentPid:0,name:'xonsh',startedAt:'10'}],complete:true,reason:'root'})};
  await assert.rejects(configurationCommand(home,['set','questions.timeout_ms','30'],{...terminal,origin:undefined}),{code:'config_terminal_required'});assert.equal(existsSync(path.join(home,'config.managed.toml')),false);
  const saved=await configurationCommand(home,['set','questions.timeout_ms','30'],terminal) as any;
  assert.equal(saved.entry.value,30);assert.equal(saved.applied,false);assert.equal(existsSync(path.join(home,'run')),false,'离线保存不依赖或另起协调器');
  await configurationCommand(home,['set','collaboration.implicit','never'],terminal);assert.equal(loadConfig(home).implicit,'never');
  const command=['包装器','参数 空格','','--token','CLI秘密'];await configurationCommand(home,['set','hosts.codex.command',JSON.stringify(command)],terminal);assert.deepEqual(loadConfig(home).codexCommand,command);assert.doesNotMatch(JSON.stringify(await configurationCommand(home,['get','hosts.codex.command'])),/CLI秘密/);
  await configurationCommand(home,['unset','hosts.codex.command'],terminal);assert.equal(loadConfig(home).codexCommand,undefined);
  const env={LABEL:'CLI秘密',EMPTY:''},envKey='hosts.agy.env';
  const changed=await configurationCommand(home,['set',envKey,JSON.stringify(env)],terminal);
  assert.deepEqual(loadConfig(home).agyEnv,env);
  assert.doesNotMatch(JSON.stringify([changed,await configurationCommand(home,['get',envKey])]),/CLI秘密/);
  await configurationCommand(home,['unset',envKey],terminal);assert.equal(loadConfig(home).agyEnv,undefined);
  await configurationCommand(home,['unset','questions.timeout_ms'],terminal);assert.equal(loadConfig(home).questionTimeoutMs,DEFAULT_CONFIG.questionTimeoutMs);
});
