import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdirSync,readFileSync,realpathSync,symlinkSync,writeFileSync} from 'node:fs';
import {homedir} from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {DEFAULT_CONFIG} from '../config/defaults.js';
import {readConfiguration} from '../config/configuration.js';
import {loadConfig} from '../config/load.js';
import {classifyHostChannel} from '../hosts/host-image.js';
import {launchDiagnostics,launchMetadata,matchesLaunchExecutable,selectHostLaunch} from '../hosts/host-launch.js';
import {captureDaemonLaunch,captureUserLaunch,launchProfileSource,profileHomeExplicit,profileState,recordManagedSessionLaunch,type LaunchProfile,type ProfileState} from '../hosts/launch-profiles.js';
import {selectNewSessionLaunch,selectSessionLaunch} from '../hosts/session-launch.js';
import {saveUserProfile} from './support/launch-profile.js';
import {managedSessionLaunchAffinity,saveManagedRuntime} from '../hosts/managed-runtimes.js';
import {managedMarker} from '../install/installation.js';
import {HOST_METADATA,type PluginHost} from '../shared/host-metadata.js';
import {commandDiagnostics,redactDiagnosticView} from '../shared/diagnostic-redaction.js';
import type {Peer} from '../types.js';
import {temporary} from './support/temporary.js';

const day=24*60*60*1000;
function image(root:string,...parts:string[]){
  const file=path.join(root,...parts);
  mkdirSync(path.dirname(file),{recursive:true});writeFileSync(file,'隔离入口，不执行');
  return file;
}
function windowRecord(host:PluginHost,exe:string,configHome:string,cwd:string,id:string,capturedAt:number):LaunchProfile{
  return{id,host,exe,version:'1.0.0',configHome,cwd,env:{[HOST_METADATA[host].homeVariable]:configHome,WINDOW:id},
    sourceSession:id,sourcePid:10,sourceGeneration:id,capturedAt,dropped:[]};
}

test('显式配置和诊断隐藏紧贴短参数的凭据与带分隔符的短环境值',()=>{
  const args=['-cmy.env=秘密甲','-c=my.headers=秘密乙','--config=custom.settings = 秘密丙','-c','a.http_headers=秘密丁','-cdisplay=true'];
  const result=commandDiagnostics(args,{A:'x,y',B:'a b',C:'*.',D:'1'},['A','B','C','D']);
  assert.doesNotMatch(result.command.join(' '),/秘密/);
  assert.equal(result.command.at(-1),'-cdisplay=true');
  assert.equal(result.text('x,y; "a b" v=*. 1 101'),'[已隐藏]; "[已隐藏]" v=[已隐藏] [已隐藏] 101');
});

test('诊断字段隐藏独立令牌、地址和配置值，消息正文和原始记录不变',()=>{
  const input={body:'Bearer private-body',error:'bEaReR\tprivate-token',details:['正常消息','token=private-field','API key provided: private-key'],
    command:['工具','--password','private-arg'],nested:{target:'https://example.org/?access_token=private-url',stderr:'Authorization: Basic private-header'}};
  const {body,...diagnostics}=redactDiagnosticView(input);
  assert.equal(body,input.body);assert.equal(diagnostics.details[0],'正常消息');
  assert.doesNotMatch(JSON.stringify(diagnostics),/private-/);
  assert.equal(input.details[1],'token=private-field');assert.equal(input.command[2],'private-arg');
});

test('前台 PATH 为空时从所选终端的用户目录找程序，并原样传递 PATH',t=>{
  const root=temporary(t),user=path.join(root,'terminal'),windows=process.platform==='win32';
  const entry=path.join(user,'.local','bin',windows?'claude.exe':'claude');
  mkdirSync(path.dirname(entry),{recursive:true});writeFileSync(entry,'测试程序',{mode:0o700});
  const current={PATH:'',[windows?'UserProfile':'HOME']:user};
  const selected=selectHostLaunch('claude',DEFAULT_CONFIG,{foreground:true,home:root,cwd:root,current});
  assert.equal(selected.executable.command,entry);assert.equal(selected.env.PATH,'');
  if(windows){
    const shim=image(root,'npm','claude');
    const launch=selectHostLaunch('claude',{...DEFAULT_CONFIG,claudeCommand:['claude']},{home:root,cwd:root,foreground:true,current:{...current,PATH:path.dirname(shim)}});
    assert.equal(launch.executable.command,entry);
  }
});

test('安装渠道区分远程扩展、桌面应用、共享服务和常规安装',()=>{
  for(const file of [
    "/home/example1/.vscode-server/extensions/anthropic.claude-code-2.1.0/resources/native-binary/claude",
    "/home/example1/.cursor-server/extensions/openai.chatgpt-3.0.0/bin/codex",
    "C:\\Users\\example1\\.windsurf\\extensions\\OpenAI.ChatGPT-1.2.3\\bin\\codex.exe",
    "/Users/example1/.antigravity/extensions/vendor.extension/bin/agy",
  ])assert.equal(classifyHostChannel(file,'codex'),'ide-extension');
  assert.equal(classifyHostChannel('/Applications/ChatGPT.app/Contents/Resources/codex','codex'),'desktop');
  assert.equal(classifyHostChannel("C:\\Users\\example1\\AppData\\Roaming\\Claude\\claude-code\\2.1.0\\claude.exe",'claude'),'desktop');
  assert.equal(classifyHostChannel("/home/example1/.codex/packages/app-server-daemon/current/bin/codex",'codex'),'daemon');
  assert.equal(classifyHostChannel('/opt/homebrew/bin/codex','codex','daemon'),'daemon');
  assert.equal(classifyHostChannel('/opt/homebrew/bin/codex','codex','managed'),'cli');
  assert.equal(classifyHostChannel("/home/example1/.local/share/claude/versions/2.1.0",'claude'),'cli');
});

test('旧配置未填写启动参数和环境时沿用原命令、协作设置和默认值，不改写用户文件',t=>{
  const root=temporary(t),file=path.join(root,'config.toml');
  const raw='\ufeff# 原配置\r\n[hosts.codex]\r\ncommand=["node","原程序.js"]\r\n[collaboration]\r\nimplicit="never"\r\n';
  writeFileSync(file,raw);
  const expected={...DEFAULT_CONFIG,codexCommand:['node','原程序.js'],implicit:'never'};
  assert.deepEqual(readConfiguration(root).config,expected);
  assert.deepEqual(loadConfig(root),expected);
  assert.equal(readFileSync(file,'utf8'),raw);
});

for(const host of ['claude','codex'] as const){
  const {homeVariable,homeDirectory,homeKey}=HOST_METADATA[host];
  test(host+' 升级后旧后台两次恢复都显式传回原目录，首次接手和新后台仍沿用前台的未设置状态',async t=>{
    const root=temporary(t),configHome=path.join(root,homeDirectory),file=path.join(root,'launch-profiles.json');
    mkdirSync(configHome);
    const original=windowRecord(host,image(root,'bin',host),configHome,root,'原终端',1);
    original.env={HOME:root,USERPROFILE:root,WINDOW:original.id};
    const other=windowRecord(host,image(root,'other',host),configHome,root,'另一登录',2);
    const raw=JSON.stringify({version:1,profiles:[other,original],observations:[other,original],preferred:{[host]:original.sourceSession}});
    writeFileSync(file,raw);
    const options={home:root,cwd:root,current:{},baseline:{HOME:root,USERPROFILE:root}};
    const probe={writer:'1.0.0',version:async()=> '1.0.0'};
    const fresh=await selectSessionLaunch(host,DEFAULT_CONFIG,options,probe);
    const adopted=await selectSessionLaunch(host,DEFAULT_CONFIG,{...options,sessionId:original.sourceSession,configHome},probe);
    for(const launch of [fresh,adopted]){
      assert.equal(launch.env.WINDOW,original.id);assert.equal(launch.configHomeExplicit,false);
      assert.equal(Object.hasOwn(launch.env,homeVariable),false);
    }
    const saved={...options,sessionId:'旧后台',configHome,executable:original.exe,profileId:original.id};
    const source=launchProfileSource(original);
    for(const [profileSource,configHomeExplicit] of [[undefined,undefined],[source,undefined],[source,true],[source,false]] as const){
      const proof={...saved,profileSource,configHomeExplicit};
      for(const launch of [await selectSessionLaunch(host,DEFAULT_CONFIG,proof,probe),selectHostLaunch(host,DEFAULT_CONFIG,proof)]){
        assert.equal(launch.executable.command,original.exe);assert.equal(launch.env.WINDOW,original.id);
        assert.equal(launch.profile?.id,original.id);assert.equal(launch.configHome,configHome);
        assert.equal(launch.configHomeExplicit,configHomeExplicit??true);
        assert.equal(launch.env[homeVariable],configHomeExplicit===false?undefined:configHome);
      }
    }
    const replaced=await selectSessionLaunch(host,DEFAULT_CONFIG,{...saved,profileSource:launchProfileSource(other),configHomeExplicit:true},probe);
    assert.notEqual(replaced.env.WINDOW,original.id,'别的窗口不能借用未设置变量的原模板');
    assert.equal(readFileSync(file,'utf8'),raw);
  });

  test(host+' 固定目录仅在 Windows 新建时兼容分隔符差异，保留所选登录的原文和环境',async t=>{
    const root=temporary(t),windows=process.platform==='win32',home=path.join(root,homeDirectory);
    mkdirSync(home);
    const literal=windows?home.replaceAll('\\','/'):path.join(root,homeDirectory.toUpperCase());
    if(!windows)mkdirSync(literal,{recursive:true});
    const exe=image(root,'cli',host+'.exe'),fallback=path.join(root,'bin',windows?host+'.exe':host);
    mkdirSync(path.dirname(fallback));writeFileSync(fallback,'隔离入口',{mode:0o700});
    const record=windowRecord(host,exe,literal,root,'显式登录',1);
    saveUserProfile(root,record);
    const implicit=windowRecord(host,exe,home,root,'未设置',2);
    implicit.env={USERPROFILE:root,HOME:root,WINDOW:implicit.id};implicit.configHomeExplicit=false;
    saveUserProfile(root,implicit);
    const options={home:root,cwd:root,baseline:{PATH:path.dirname(fallback)},current:{}},config={...DEFAULT_CONFIG,[homeKey]:home};
    const probe=t.mock.fn(async()=> '2.0.0');
    const result=await selectNewSessionLaunch(host,config,options,probe);
    assert.equal(result.executable.command,windows?exe:fallback);
    assert.equal(result.configHome,windows?literal:home);assert.equal(result.env[homeVariable],result.configHome);
    assert.equal(result.env.WINDOW,windows?record.id:undefined);
    assert.equal(probe.mock.callCount(),windows&&host==='codex'?1:0);
    assert.throws(()=>selectHostLaunch(host,config,{...options,configHome:home,record}),{code:'launch_profile_missing'});
    if(windows){
      const casePin=await selectNewSessionLaunch(host,{...config,[homeKey]:home.toUpperCase()},options,probe);
      assert.equal(casePin.env.WINDOW,record.id);
      assert.equal(casePin.configHome,literal);
      const resumed=selectHostLaunch(host,config,{...options,sessionId:'原会话',configHome:result.configHome,profileId:record.id});
      assert.equal(resumed.env.WINDOW,record.id);assert.equal(resumed.env[homeVariable],literal);
    }
  });

  test(host+' 新会话优先近期终端的整份记录，原会话和固定目录保留精确登录',t=>{
    const root=temporary(t),home=path.join(root,homeDirectory),alias=home+'-per',project=path.join(root,'project');
    mkdirSync(home);mkdirSync(project);symlinkSync(home,alias,process.platform==='win32'?'junction':'dir');
    const extension=host==='claude'?'anthropic.claude-code':'openai.chatgpt';
    const ideRoot=path.join(root,'.vscode-server','extensions');
    const ide=windowRecord(host,path.join(ideRoot,extension+'-1.0.0',host),home,project,'编辑器',10*day);
    const updated=image(ideRoot,extension+'-2.0.0',host);
    writeFileSync(path.join(ideRoot,'extensions.json'),JSON.stringify([{identifier:{id:extension},relativeLocation:extension+'-2.0.0'}]));
    ide.version='99.0.0';
    const cli=windowRecord(host,image(root,'opt','homebrew','bin',host),alias,root,'终端',3*day);
    const state:ProfileState={version:1,profiles:[ide,cli],observations:[ide,cli],preferred:{[host]:ide.sourceSession}};
    const options={home:root,cwd:project,baseline:{[homeVariable]:home},current:{}};
    const selected=selectHostLaunch(host,DEFAULT_CONFIG,options,state);
    assert.equal(selected.executable.command,cli.exe);assert.equal(selected.configHome,alias);
    assert.equal(selected.env[homeVariable],alias);assert.equal(selected.env.WINDOW,cli.id);
    assert.equal(launchMetadata(selected).channel,'cli');
    const fixed=selectHostLaunch(host,{...DEFAULT_CONFIG,[homeKey]:home},options,state);
    assert.equal(fixed.executable.command,updated);assert.equal(fixed.env.WINDOW,ide.id);assert.equal(fixed.env[homeVariable],home);
    const resume=selectHostLaunch(host,{...DEFAULT_CONFIG,[homeKey]:alias},{...options,sessionId:ide.id,configHome:home},state);
    assert.equal(resume.executable.command,updated);assert.equal(resume.env[homeVariable],home);
    cli.capturedAt-=1;
    for(const cwd of [root,project]){
      const fresh=selectHostLaunch(host,DEFAULT_CONFIG,{...options,cwd},{...state,preferred:{}});
      assert.equal(fresh.executable.command,updated);assert.equal(fresh.env.WINDOW,ide.id);
    }
  });

  test(host+' 同程序同项目保留默认、显式默认和链接三份独立登录，旧记录按保存的环境推断',async t=>{
    const root=temporary(t),home=path.join(root,homeDirectory),alias=home+'-per',exe=image(root,'bin',host);
    mkdirSync(home);symlinkSync(home,alias,process.platform==='win32'?'junction':'dir');
    const env={USERPROFILE:root,HOME:root};
    for(const [index,value] of [undefined,home,alias].entries()){
      const id=String(index),native={pid:index+10,parentPid:1,startedAt:id,image:exe,name:host};
      const result=await captureUserLaunch(root,{host,sessionId:id,nativePid:native.pid,nativeGeneration:id,sourcePid:30,sourceGeneration:'来源',
        env:{...env,...(value?{[homeVariable]:value}:{}),WINDOW:id}},
        {host,sessionId:id,cwd:root,owner:'user'} as Peer,native.pid,{
          ancestors:async()=>[{pid:30,name:'node',parentPid:native.pid,startedAt:'来源'},native],version:async()=>index+'.0.0',
        });
      assert.equal(result.profile?.configHomeExplicit,!!value);
    }
    const state=profileState(root);
    assert.equal(new Set(state.profiles.map(p=>p.id)).size,3);
    const options={home:root,cwd:root,baseline:{...env,[homeVariable]:alias},current:{}};
    for(const profile of state.profiles){
      const selected=selectHostLaunch(host,DEFAULT_CONFIG,{...options,configHome:profile.configHome,sessionId:profile.sourceSession},state);
      assert.equal(selected.env[homeVariable],profile.env[homeVariable]);assert.equal(selected.env.WINDOW,profile.sourceSession);
      assert.equal(profileHomeExplicit({...profile,configHomeExplicit:undefined}),profile.configHomeExplicit);
    }
    const fixed=selectHostLaunch(host,{...DEFAULT_CONFIG,[homeKey]:home},options,state);
    assert.equal(fixed.env[homeVariable],home);assert.equal(fixed.env.WINDOW,'1');
    const implicit=selectHostLaunch(host,DEFAULT_CONFIG,options,{...state,preferred:{[host]:'0'}});
    assert.equal(Object.hasOwn(implicit.env,homeVariable),false);assert.equal(launchMetadata(implicit).configHomeExplicit,false);
  });
}

test('Codex 只补齐缺失的认证变量，配置覆盖终端环境且诊断隐藏自定义变量值',t=>{
  const root=temporary(t),entry=windowRecord('codex',image(root,'bin','codex'),root,root,'终端',0);
  writeFileSync(path.join(root,'config.toml'),'[model_providers.custom]\nenv_key="PROVIDER_VALUE"\n');
  const privateValue='自定义保密值';
  entry.env.OPENAI_API_KEY='原窗口';entry.env.TERM='旧终端';entry.version+='\n'+privateValue;
  const codexArgs=['-c','custom.api_key="参数秘密"'];
  const selected=selectHostLaunch('codex',{...DEFAULT_CONFIG,codexArgs,codexAuthTokenEnv:'MY_AUTH',codexEnv:{TERM:'固定终端',CUSTOM_VARIABLE:privateValue}},
    {home:root,cwd:root,current:{MY_AUTH:'临时凭据'},baseline:{OPENAI_API_KEY:'其他窗口',PROVIDER_VALUE:'持久凭据',OTHER:'无关环境'}},
    {version:1,profiles:[entry],preferred:{}});
  assert.equal(selected.env.OPENAI_API_KEY,'原窗口');assert.equal(selected.env.PROVIDER_VALUE,'持久凭据');
  assert.equal(selected.env.MY_AUTH,'临时凭据');assert.equal(selected.env.OTHER,undefined);
  assert.equal(selected.env.TERM,'固定终端');assert.equal(selected.env.CUSTOM_VARIABLE,privateValue);
  assert.equal(entry.env.TERM,'旧终端');
  assert.deepEqual(selected.executable.prefix,[]);assert.deepEqual(selected.sessionArgs,codexArgs);
  const metadata=launchMetadata(selected),output=JSON.stringify(metadata);
  assert.deepEqual(metadata.command,[entry.exe]);assert.equal(metadata.sessionArgs?.[0],'-c');
  assert.match(output,/CUSTOM_VARIABLE/);assert.doesNotMatch(output,/固定终端|自定义保密值|临时凭据|持久凭据|参数秘密/);
  assert.doesNotMatch(launchDiagnostics(selected).text('包装器输出 '+privateValue),/自定义保密值/);
});

test('同一窗口更新默认目录的显式性，接续仍按原模板或原证明区分登录',t=>{
  const root=temporary(t),home=path.join(root,'.claude'),exe=image(root,'bin','claude');mkdirSync(home);
  const original=windowRecord('claude',exe,home,root,'原登录',1);
  original.env={HOME:root,USERPROFILE:root,WINDOW:original.id};original.configHomeExplicit=false;
  const refreshed=windowRecord('claude',exe,home,root,'新登录',2);
  refreshed.sourceSession=original.sourceSession;refreshed.configHomeExplicit=true;
  const state:ProfileState={version:1,profiles:[original,refreshed],observations:[refreshed],preferred:{}};
  for(const proof of [{profileId:original.id},{configHomeExplicit:false}]){
    const selected=selectHostLaunch('claude',DEFAULT_CONFIG,{home:root,cwd:root,baseline:{},current:{},configHome:home,sessionId:'后台',
      profileSource:launchProfileSource(original),...proof},state);
    assert.equal(selected.env.WINDOW,original.id);assert.equal(Object.hasOwn(selected.env,'CLAUDE_CONFIG_DIR'),false);
  }
});

test('相同物理目录的不同绝对写法不可替换登录，原会话保留初始写法',t=>{
  const home=temporary(t),name=['上级','..','配置',''].join(path.sep),literal=home+path.sep+name;
  mkdirSync(path.join(home,'上级'));mkdirSync(path.join(home,'配置'));
  const baseline={CLAUDE_CONFIG_DIR:literal,PATH:''},config={...DEFAULT_CONFIG,claudeBinary:process.execPath};
  const launch=selectHostLaunch('claude',config,{home,baseline,current:{},cwd:home});
  assert.equal(launch.configHome,literal);assert.equal(launch.env.CLAUDE_CONFIG_DIR,literal);
  const restored=selectHostLaunch('claude',{...config,claudeHome:path.join(home,'配置')},
    {home,baseline,sessionId:'原会话',configHome:literal,configHomeExplicit:true});
  assert.equal(restored.env.CLAUDE_CONFIG_DIR,literal);
  const legacy=managedSessionLaunchAffinity('成员','原会话',{id:'代次',peerId:'成员',sessionId:'原会话',owner:'私有',
    kind:'owned',state:'ready',endpoint:'unix://isolated',createdAt:1,configHomeExplicit:false,configHomeKey:'原目录'});
  assert.equal(legacy.configHomeKey,'原目录');assert.equal(legacy.configHomeExplicit,false);
});

test('托管进程和共享 daemon 只记录登录证明，MCP 传回实际路径时仍保留启动时的目录写法',async t=>{
  const root=temporary(t),home=path.join(root,'.codex'),target=path.join(root,'actual'),exe=image(root,'bin','codex');
  mkdirSync(target);symlinkSync(target,home,process.platform==='win32'?'junction':'dir');
  const native={pid:112,parentPid:1,name:'codex',startedAt:'进程代次',image:exe};
  const runtime={id:randomUUID(),owner:managedMarker(root),kind:'owned',state:'ready',dedicated:true,endpoint:'ws://127.0.0.1:12345',
    createdAt:1,pid:native.pid,procStart:native.startedAt,executable:exe,configHome:home,configHomeExplicit:false} as const;
  saveManagedRuntime(root,runtime);recordManagedSessionLaunch(root,'后台',root,runtime);
  const peer={host:'codex',sessionId:'后台',cwd:root,owner:'nxbridge'} as Peer;
  await captureUserLaunch(root,{host:'codex',sessionId:'后台',nativePid:native.pid,nativeGeneration:native.startedAt,sourcePid:113,
    sourceGeneration:'MCP',env:{CODEX_HOME:target},force:true},peer,native.pid,{
      ancestors:async()=>[{pid:113,parentPid:native.pid,name:'node',startedAt:'MCP'},native],version:async()=> '1.0.0',
    });
  const managed=profileState(root).observations?.[0];
  assert.equal(managed?.configHome,home);assert.equal(managed?.configHomeExplicit,false);assert.deepEqual(managed?.env,{});
  assert.equal(profileHomeExplicit({...managed!,configHomeExplicit:undefined,configHome:path.join(homedir(),'.codex')}),true);
  const daemon={...native,pid:123};
  for(const configHomeExplicit of [false,true]){
    const record=await captureDaemonLaunch(root,{sessionId:'共享',cwd:root},
      {daemon:{address:'unix://isolated'},pid:daemon.pid,procStart:daemon.startedAt,configHome:home,configHomeExplicit},
      {identity:async()=>daemon,daemon:async()=>true,version:async()=> '1.0.0'});
    assert.equal(record?.configHomeExplicit,configHomeExplicit);
  }
  assert.deepEqual(profileState(root).profiles,[]);
});

test('POSIX Claude 识别独立版本映像和 npm 真实入口，拒绝其他 Node 脚本和参数中的伪入口',{skip:process.platform==='win32'},async t=>{
  const root=temporary(t),standalone=image(root,'.local','share','claude','versions','2.1.3');
  const cli=image(root,'node_modules','@anthropic-ai','claude-code','cli.js'),link=path.join(root,'claude');
  symlinkSync(cli,link);
  const capture=(id:string,exe:string,args?:string[])=>captureUserLaunch(root,{
    host:'claude',sessionId:id,nativePid:10,nativeGeneration:id,sourcePid:11,sourceGeneration:'来源',env:{CLAUDE_CONFIG_DIR:root},
  },{host:'claude',sessionId:id,cwd:root,owner:'user'} as Peer,10,{
    ancestors:async()=>[{pid:11,parentPid:10,name:'node',startedAt:'来源'},{pid:10,parentPid:1,name:path.basename(exe),image:exe,startedAt:id}],
    argsFor:async()=>args??[],version:async()=> '2.1.3',
  });
  assert.equal((await capture('独立版',standalone)).profile?.exe,standalone);
  const npm=await capture('npm',process.execPath,['node',link,'私有参数']);
  assert.equal(npm.profile?.exe,realpathSync.native(cli));
  const launch=selectHostLaunch('claude',DEFAULT_CONFIG,{home:root,cwd:root,current:{},baseline:{},record:npm.profile});
  assert.deepEqual(launch.executable,{command:process.execPath,prefix:[realpathSync.native(cli)]});assert.equal(launch.updatedFrom,undefined);
  const restored=selectHostLaunch('claude',DEFAULT_CONFIG,{home:root,cwd:root,current:{},baseline:{},sessionId:'接续',
    configHome:root,executable:process.execPath,profileId:npm.profile!.id,profileSource:launchProfileSource(npm.profile)});
  assert.deepEqual(restored.executable,launch.executable);
  assert.equal(matchesLaunchExecutable(npm.profile!,process.execPath,'其他模板'),false);
  for(const args of [['node',image(root,'other','cli.js'),cli],['node','--eval',cli]]){
    await assert.rejects(capture('未知脚本',process.execPath,args),{code:'launch_capture_unverified'});
  }
});
